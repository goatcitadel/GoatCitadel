import { describe, expect, it, vi } from "vitest";
import { DAILY_SPENDING_RESET_NOTE } from "@goatcitadel/contracts";
import type { BeginModelUsageDispatchInput } from "@goatcitadel/gateway-core";
import { resolveDailyUsdLimit } from "../daily-usd-limit.js";
import { DailySpendingLimit, DailySpendingLimitError, readDailySpendingRefusal } from "./daily-spending-limit.js";
import { LlmDispatchGuardRejectedError } from "./llm-dispatch-guard.js";

type Billing = Pick<BeginModelUsageDispatchInput, "credential" | "pricing">;
const billing = (usagePool: Billing["credential"]["usagePool"], rate?: number): Billing => ({
  credential: { credentialType: "api_key", usagePool, credentialSource: "env" },
  ...(rate === undefined
    ? {}
    : {
        pricing: {
          catalogVersion: "v",
          catalogHash: "h",
          inputRateUsdPerMillion: rate,
          outputRateUsdPerMillion: rate,
          cachedInputRateUsdPerMillion: rate,
        },
      }),
});
const PAID = billing("standard", 8);

function fixture(options: { limitUsd?: number; spentUsd?: number[]; now?: string } = {}) {
  const state = { limitUsd: options.limitUsd, now: options.now ?? "2026-12-24T12:00:00.000Z" };
  const summary = vi.fn(async (_scope: "day", _from: string, _to: string) =>
    (options.spentUsd ?? [0]).map((costUsd) => ({ costUsd })),
  );
  const countUnpricedMeteredCalls = vi.fn(async () => 2);
  const describeCallBilling = vi.fn(() => PAID);
  const limit = new DailySpendingLimit(
    { costLedger: { summary, countUnpricedMeteredCalls } },
    { describeCallBilling },
    () => ({ dailyUsdLimit: state.limitUsd }),
    () => new Date(state.now),
  );
  return { limit, state, summary, describeCallBilling };
}

describe("resolveDailyUsdLimit", () => {
  it.each([
    ["nothing configured", undefined, undefined],
    ["the shipped amount nobody chose", { dailyUsdHardCap: 50 }, undefined],
    ["an amount written by hand", { dailyUsdHardCap: 20 }, 20],
    ["a saved limit", { dailyUsdLimit: 5, dailyUsdHardCap: 20 }, 5],
    ["a saved limit that equals the shipped amount", { dailyUsdLimit: 50, dailyUsdHardCap: 50 }, 50],
    ["a saved zero", { dailyUsdLimit: 0, dailyUsdHardCap: 50 }, 0],
    ["a saved choice of no limit", { dailyUsdLimit: null, dailyUsdHardCap: 20 }, undefined],
    ["an unusable amount", { dailyUsdHardCap: -1 }, undefined],
  ])("reads %s", (_label, budgets, expected) => {
    expect(resolveDailyUsdLimit(budgets)).toBe(expected);
  });
});

describe("DailySpendingLimit", () => {
  it("reads no costs and stops nothing without a limit", async () => {
    const { limit, summary } = fixture({ spentUsd: [1_000] });
    await expect(limit.authorize(PAID)).resolves.toBeUndefined();
    expect(summary).not.toHaveBeenCalled();
  });

  it("lets a paid call run below the limit and refuses it from the limit on", async () => {
    await expect(fixture({ limitUsd: 10, spentUsd: [9.99] }).limit.authorize(PAID)).resolves.toBeUndefined();
    const { limit, summary } = fixture({ limitUsd: 10, spentUsd: [4, 6.04] });
    const refusal = await limit.authorize(PAID).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(LlmDispatchGuardRejectedError);
    expect(readDailySpendingRefusal(refusal)).toBeInstanceOf(DailySpendingLimitError);
    expect((refusal as Error).message).toContain("$10.04 of $10.00 used");
    expect(summary).toHaveBeenCalledWith("day", "2026-12-24T00:00:00.000Z", "2026-12-24T12:00:00.000Z");
    await expect(fixture({ limitUsd: 10, spentUsd: [10] }).limit.authorize(PAID)).rejects.toThrow(/limit is reached/u);
  });

  it("treats a limit of zero as no paid calls", async () => {
    const reason = await fixture({ limitUsd: 0 }).limit.readStop(PAID);
    expect(reason).toContain("Your daily spending limit is $0");
    expect(reason).not.toContain(DAILY_SPENDING_RESET_NOTE);
  });

  it("looks up a model only when there is a limit, and leaves an unknown one to its own call", async () => {
    const none = fixture({ spentUsd: [5] });
    await expect(none.limit.readStopFor("p", "m")).resolves.toBeUndefined();
    expect(none.describeCallBilling).not.toHaveBeenCalled();
    const reached = fixture({ limitUsd: 1, spentUsd: [5] });
    await expect(reached.limit.readStopFor("p", "m")).resolves.toContain(DAILY_SPENDING_RESET_NOTE);
    reached.describeCallBilling.mockImplementation(() => {
      throw new Error("Unknown provider");
    });
    await expect(reached.limit.readStopFor("gone", "m")).resolves.toBeUndefined();
  });

  it.each([
    ["a subscription", billing("subscription", 8), true],
    ["a local model", billing("local"), true],
    ["a model that costs nothing", billing("standard", 0), true],
    ["a paid model with no known price", billing("standard"), false],
    ["a call billed in an unknown way", billing("unknown"), false],
  ])("past the limit, %s keeps working: %#", async (_label, call, runs) => {
    const outcome = fixture({ limitUsd: 1, spentUsd: [5] }).limit.authorize(call);
    if (runs) await expect(outcome).resolves.toBeUndefined();
    else await expect(outcome).rejects.toBeInstanceOf(LlmDispatchGuardRejectedError);
  });

  it("refuses paid calls, and only those, when today's cost can't be read", async () => {
    const { limit, summary } = fixture({ limitUsd: 10 });
    summary.mockRejectedValue(new Error("database is closed: secret detail"));
    const reason = await limit.readStop(PAID);
    expect(reason).toMatch(/could not be read/u);
    expect(reason).not.toContain("secret detail");
    await expect(limit.authorize(billing("subscription"))).resolves.toBeUndefined();
  });

  it("applies a changed limit to the next call", async () => {
    const { limit, state } = fixture({ limitUsd: 1, spentUsd: [5] });
    await expect(limit.authorize(PAID)).rejects.toThrow();
    state.limitUsd = 6;
    await expect(limit.authorize(PAID)).resolves.toBeUndefined();
    state.limitUsd = undefined;
    await expect(limit.authorize(PAID)).resolves.toBeUndefined();
  });

  it("counts a new UTC day from its own midnight", async () => {
    const { limit, state, summary } = fixture({ limitUsd: 1, now: "2026-12-24T23:59:59.999Z" });
    await limit.authorize(PAID);
    state.now = "2026-12-25T00:00:00.000Z";
    await limit.authorize(PAID);
    expect(summary.mock.calls.map(([, from]) => from)).toEqual([
      "2026-12-24T00:00:00.000Z",
      "2026-12-25T00:00:00.000Z",
    ]);
  });

  it("lets only one call of the closing answer run past the limit", async () => {
    const { limit } = fixture({ limitUsd: 1, spentUsd: [5] });
    const elsewhere = Promise.withResolvers<void>();
    const closing = limit.runClosingAnswer(async () => {
      await elsewhere.promise;
      await limit.authorize(PAID);
      // A retry or a move to another model is a second paid call.
      await expect(limit.authorize(PAID)).rejects.toThrow(/limit is reached/u);
      return "written up";
    });
    await expect(limit.authorize(PAID)).rejects.toThrow(/limit is reached/u);
    elsewhere.resolve();
    await expect(closing).resolves.toBe("written up");
    await expect(limit.authorize(PAID)).rejects.toThrow(/limit is reached/u);
  });

  it("reports today for Settings", async () => {
    await expect(fixture({ limitUsd: 10, spentUsd: [1.5, 1.7] }).limit.readStatus()).resolves.toEqual({
      limitUsd: 10,
      spentUsd: 3.2,
      unpricedCalls: 2,
      resetsAt: "2026-12-25T00:00:00.000Z",
    });
    await expect(fixture().limit.readStatus()).resolves.toMatchObject({ limitUsd: null });
  });
});
