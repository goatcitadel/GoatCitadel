import { describe, expect, it, vi } from "vitest";
import type { ModelUsageEventRecord } from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import { AutomaticBackgroundBudget, estimateAutomaticDispatchUsd } from "./automatic-background-budget.js";
import type { LlmDispatchGuard, LlmDispatchGuardInput } from "./llm-dispatch-guard.js";
import { resolveModelPricingLineage } from "./llm-pricing.js";

function dispatch(usageEventId: string): LlmDispatchGuardInput {
  return {
    usageEventId,
    attribution: {},
    transportAttemptIndex: 0,
    effectiveOutputTokenCap: 1000,
    requestInputBytes: 10_976,
    route: {
      providerId: "primary",
      modelId: "priced",
      apiStyle: "openai-completions",
      configuredContextWindowTokens: 128_000,
      credential: { credentialType: "api_key", credentialSource: "env", usagePool: "standard" },
      pricing: { inputRateUsdPerMillion: 10, outputRateUsdPerMillion: 20 },
    },
  };
}

function fixture() {
  const records = new Map<string, ModelUsageEventRecord>();
  const settings = new Map<string, { key: string; value: unknown; updatedAt: string }>();
  let now = new Date("2026-11-20T23:59:00.000Z");
  const installation = { costUsd: 1, costComplete: true };
  const guardByCall = new Map<() => Promise<unknown>, LlmDispatchGuard>();
  const storage = {
    systemSettings: {
      get: async (key: string) => settings.get(key),
      compareAndSet: async (key: string, previous: unknown, value: unknown) => {
        if (settings.get(key) !== previous) return undefined;
        const saved = { key, value, updatedAt: now.toISOString() };
        settings.set(key, saved);
        return saved;
      },
    },
    modelUsageEvents: { findByEventId: async (eventId: string) => records.get(eventId) },
    costLedger: {
      summary: async () => [{ costUsd: installation.costUsd }],
      usageAvailability: async () => ({
        totalAgentEvents: 1,
        metricAvailability: { costUsd: { complete: installation.costComplete } },
      }),
    },
  } as unknown as Pick<AsyncStorage, "systemSettings" | "modelUsageEvents" | "costLedger">;
  const bookkeepingFailures: [string, unknown][] = [];
  const budget = new AutomaticBackgroundBudget({
    storage,
    now: () => now,
    onBookkeepingFailure: (task, error) => bookkeepingFailures.push([task, error]),
    getLimits: () => ({ automaticUsd: 0.25, totalUsd: 50 }),
    runWithDispatchGuard: async (guard, operation) => {
      guardByCall.set(operation, guard);
      return await operation();
    },
  });
  return {
    budget,
    installation,
    bookkeepingFailures,
    guardFor: (operation: () => Promise<unknown>) => guardByCall.get(operation)!,
    advance: (value: string) => {
      now = new Date(value);
    },
    run: async (id: string, afterAdmission?: () => Promise<void> | void, authorize?: () => Promise<void>) => {
      const operation = async () => {
        await guardByCall.get(operation)!(dispatch(id));
        await afterAdmission?.();
      };
      await budget.run(operation, authorize);
    },
    record: (record: Partial<ModelUsageEventRecord> & { eventId: string }) =>
      records.set(record.eventId, record as ModelUsageEventRecord),
    settle: (eventId: string, costUsd: number) =>
      records.set(eventId, {
        eventId,
        transportStatus: "accepted",
        terminalOutcome: "succeeded",
        costUsd,
      } as ModelUsageEventRecord),
  };
}

function subscriptionDispatch(usageEventId: string, route: Partial<LlmDispatchGuardInput["route"]> = {}) {
  const base = dispatch(usageEventId);
  return {
    ...base,
    // ChatGPT sign-in rejects an output limit, so none is ever sent.
    effectiveOutputTokenCap: undefined,
    route: {
      ...base.route,
      providerId: "openai-codex",
      modelId: "gpt-6-sol",
      credential: { credentialType: "oauth", credentialSource: "oauth", usagePool: "subscription" },
      pricing: undefined,
      ...route,
    },
  } satisfies LlmDispatchGuardInput;
}
const apiPrice = resolveModelPricingLineage("openai", "gpt-6-sol")!;
const atApiPrice = (inputTokens: number, outputTokens: number) =>
  (inputTokens * apiPrice.inputRateUsdPerMillion + outputTokens * apiPrice.outputRateUsdPerMillion) / 1_000_000;

describe("subscription calls in the automatic allowance", () => {
  const run = async (f: ReturnType<typeof fixture>, input: LlmDispatchGuardInput, after?: () => void) => {
    const operation = async () => {
      await f.guardFor(operation)(input);
      after?.();
    };
    await f.budget.run(operation, undefined, undefined, { meterSubscriptions: true });
  };

  it("reserves at the matching API price, then keeps only what the tokens used are worth", async () => {
    const f = fixture();
    await run(f, subscriptionDispatch("held"));
    expect((await f.budget.snapshot()).reservedUsd).toBeCloseTo(atApiPrice(12_000, 3_000), 10);
    f.record({
      eventId: "held",
      transportStatus: "accepted",
      terminalOutcome: "succeeded",
      usagePool: "subscription",
      effectiveProviderId: "openai-codex",
      dispatchedModelId: "gpt-6-sol",
      inputTokens: 2_000,
      outputTokens: 300,
    });
    const settled = await f.budget.snapshot();
    expect(settled).toMatchObject({ reservedUsd: 0, pendingCount: 0 });
    expect(settled.spentUsd).toBeCloseTo(atApiPrice(2_000, 300), 10);
  });

  it.each([
    ["failed_before_usage", "claude_cli_usage_limited", 0],
    ["failed_before_usage", "claude_cli_logged_out", 0],
    ["failed_before_usage", "provider_http_402", 0],
    ["failed_before_usage", "provider_http_429", 0],
    ["failed_before_usage", "provider_http_500", 1],
    ["failed_before_usage", "claude_cli_timeout", 1],
    ["failed_before_usage", "claude_cli_failed", 1],
    ["failed_before_usage", undefined, 1],
    ["cancelled", "cancelled", 1],
  ] as const)(
    "after a %s call (%s), still holds %i reservation(s)",
    async (terminalOutcome, errorCode, pendingCount) => {
      const f = fixture();
      await run(f, subscriptionDispatch("ended"));
      f.record({
        eventId: "ended",
        transportStatus: "accepted",
        terminalOutcome,
        errorCode,
        usagePool: "subscription",
      });
      expect(await f.budget.snapshot()).toMatchObject({ pendingCount, spentUsd: 0 });
    },
  );

  it("stops at the daily allowance", async () => {
    const f = fixture();
    const calls = Array.from({ length: 40 }, (_, index) => run(f, subscriptionDispatch(`call-${index}`)));
    const results = await Promise.allSettled(calls);
    expect(results).toContainEqual({
      status: "rejected",
      reason: expect.objectContaining({ reason: "background_budget_exhausted" }),
    });
    expect((await f.budget.snapshot()).reservedUsd).toBeLessThanOrEqual(0.25);
  });

  it("keeps refusing subscriptions for work that did not ask to meter them", async () => {
    const f = fixture();
    const operation = async () => {
      await f.guardFor(operation)(subscriptionDispatch("heartbeat"));
    };
    await expect(f.budget.run(operation)).rejects.toMatchObject({ reason: "pricing_unavailable" });
  });

  it("refuses a subscription model with no listed API price, and an API key borrowing the price", async () => {
    const f = fixture();
    await expect(run(f, subscriptionDispatch("unlisted", { modelId: "unlisted" }))).rejects.toMatchObject({
      reason: "pricing_unavailable",
    });
    const apiKey = { credentialType: "api_key", credentialSource: "env", usagePool: "standard" } as const;
    await expect(run(f, subscriptionDispatch("api-key", { credential: apiKey }))).rejects.toMatchObject({
      reason: "pricing_unavailable",
    });
  });
});

describe("automatic background dispatch budget", () => {
  it("reserves only automatic spend against its cap even after foreground usage", async () => {
    const f = fixture();
    await f.run("learning", () => {
      f.settle("learning", 0.04);
    });
    expect(await f.budget.snapshot()).toEqual({
      utcDay: "2026-11-20",
      limitUsd: 0.25,
      spentUsd: 0.04,
      reservedUsd: 0,
      pendingCount: 0,
    });
  });

  it("shares the cap across simultaneous callers and keeps unknown usage held", async () => {
    const f = fixture();
    const results = await Promise.allSettled([f.run("heartbeat"), f.run("learning")]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results).toContainEqual({
      status: "rejected",
      reason: expect.objectContaining({ reason: "background_budget_exhausted" }),
    });
    expect(await f.budget.snapshot()).toMatchObject({ pendingCount: 1, spentUsd: 0, reservedUsd: 0.14 });
  });

  it("keeps working within its own allowance when another call that day has no known cost", async () => {
    const f = fixture();
    f.installation.costComplete = false;
    await f.run("learning");
    expect(await f.budget.snapshot()).toMatchObject({ reservedUsd: 0.14 });
    await expect(f.run("heartbeat")).rejects.toMatchObject({ reason: "background_budget_exhausted" });
  });

  it("still stops at the installation total when some costs are unknown", async () => {
    const f = fixture();
    Object.assign(f.installation, { costUsd: 49.95, costComplete: false });
    await expect(f.run("learning")).rejects.toMatchObject({ reason: "installation_budget_exhausted" });
  });

  it("settles usage on its dispatch day when completion crosses midnight", async () => {
    const f = fixture();
    await f.run("heartbeat", () => {
      f.advance("2026-11-21T00:00:01.000Z");
      f.settle("heartbeat", 0.08);
    });
    expect(await f.budget.snapshot()).toMatchObject({ utcDay: "2026-11-21", spentUsd: 0, pendingCount: 0 });
    f.advance("2026-11-20T23:59:45.000Z");
    expect(await f.budget.snapshot()).toMatchObject({ utcDay: "2026-11-20", spentUsd: 0.08, pendingCount: 0 });
  });

  it("projects canonical late settlement even when the previous worker did not reconcile", async () => {
    const f = fixture();
    await f.run("heartbeat");
    expect(await f.budget.snapshot()).toMatchObject({ spentUsd: 0, pendingCount: 1 });
    f.settle("heartbeat", 0.08);
    expect(await f.budget.snapshot()).toMatchObject({ spentUsd: 0.08, pendingCount: 0 });
    await f.run("learning");
    expect(await f.budget.snapshot()).toMatchObject({ spentUsd: 0.08, pendingCount: 1 });
  });

  it("rechecks enrollment before any provider attempt and treats local inference as unbilled", async () => {
    const f = fixture();
    const work = vi.fn();
    await expect(
      f.run("paused", work, async () => {
        throw new Error("paused");
      }),
    ).rejects.toThrow("paused");
    expect(work).not.toHaveBeenCalled();
    expect(await f.budget.snapshot()).toMatchObject({ pendingCount: 0, reservedUsd: 0 });
    const local = dispatch("local");
    expect(
      estimateAutomaticDispatchUsd({
        ...local,
        localTransport: true,
        route: {
          ...local.route,
          credential: { ...local.route.credential, usagePool: "local" },
          pricing: { ...local.route.pricing!, inputRateUsdPerMillion: 0, outputRateUsdPerMillion: 0 },
        },
      }),
    ).toBe(0);
    // A server on this computer with no known price may forward to a paid model.
    expect(() =>
      estimateAutomaticDispatchUsd({
        ...local,
        localTransport: true,
        route: {
          ...local.route,
          credential: { ...local.route.credential, usagePool: "local" },
          pricing: undefined,
        },
      }),
    ).toThrow("verified pricing");
    expect(() =>
      estimateAutomaticDispatchUsd({
        ...local,
        localTransport: false,
        route: { ...local.route, credential: { ...local.route.credential, usagePool: "local" } },
      }),
    ).toThrow("verified pricing");
  });

  it("reports a pricing refusal to the caller before any provider attempt", async () => {
    const f = fixture();
    const refusals: string[] = [];
    const unpriced = dispatch("subscription");
    const work = vi.fn();
    const operation = async () => {
      await f.guardFor(operation)({ ...unpriced, route: { ...unpriced.route, pricing: undefined } });
      work();
    };
    await expect(
      f.budget.run(operation, undefined, async (refusal) => {
        refusals.push(refusal.reason);
      }),
    ).rejects.toThrow("priced model");
    expect(refusals).toEqual(["pricing_unavailable"]);
    expect(work).not.toHaveBeenCalled();
  });

  it("reserves at the long-prompt price when the prompt may pass the model's limit", () => {
    const base = dispatch("long-prompt");
    const estimate = (requestInputBytes: number) =>
      estimateAutomaticDispatchUsd({
        ...base,
        requestInputBytes,
        route: {
          ...base.route,
          providerId: "anthropic",
          modelId: "claude-haiku-5-5",
          configuredContextWindowTokens: 1_000_000,
          pricing: { inputRateUsdPerMillion: 0.1, outputRateUsdPerMillion: 0.5 },
        },
      });
    // Every prompt token may be written to the cache, which costs more than reading it in.
    expect(estimate(98_976)).toBeCloseTo((100_000 * 0.125 + 1000 * 0.5) / 1_000_000, 10);
    expect(estimate(198_976)).toBeCloseTo((200_000 * 0.625 + 1000 * 2.5) / 1_000_000, 10);
  });

  it("reserves enough for a prompt written entirely to Claude's cache", () => {
    const base = dispatch("cache-write");
    const reserved = estimateAutomaticDispatchUsd({
      ...base,
      requestInputBytes: 98_976,
      route: {
        ...base.route,
        providerId: "anthropic",
        modelId: "claude-sonnet-5-5",
        configuredContextWindowTokens: 1_000_000,
        pricing: { inputRateUsdPerMillion: 2, outputRateUsdPerMillion: 10 },
      },
    });
    expect(reserved).toBeCloseTo((100_000 * 2.5 + 1000 * 10) / 1_000_000, 10);
  });

  it("keeps the refusal as the reported error and reports a failed record as a diagnostic", async () => {
    const f = fixture();
    const unpriced = dispatch("subscription");
    const operation = async () => {
      await f.guardFor(operation)({ ...unpriced, route: { ...unpriced.route, pricing: undefined } });
    };
    await expect(
      f.budget.run(operation, undefined, async () => {
        throw new Error("storage down");
      }),
    ).rejects.toThrow("priced model");
    expect(f.bookkeepingFailures).toEqual([["refusal_record", new Error("storage down")]]);
  });

  it("keeps the refusal when a synchronous refusal callback throws", async () => {
    const f = fixture();
    const unpriced = dispatch("subscription-sync");
    const operation = async () => {
      await f.guardFor(operation)({ ...unpriced, route: { ...unpriced.route, pricing: undefined } });
    };
    await expect(
      f.budget.run(operation, undefined, () => {
        throw new Error("storage down");
      }),
    ).rejects.toThrow("priced model");
    expect(f.bookkeepingFailures).toEqual([["refusal_record", new Error("storage down")]]);
  });
});
