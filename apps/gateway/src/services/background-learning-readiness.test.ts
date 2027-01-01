import { expect, it, vi } from "vitest";
import { DEFAULT_AUTOMATIC_BACKGROUND_DAILY_USD } from "./automatic-background-budget.js";
import { estimateBackgroundReviewReservation } from "./background-review-service.js";
import {
  BackgroundLearningReadinessRuntime,
  learningCanWait,
  resolveBackgroundLearningReadiness,
  type BackgroundLearningReadinessDeps,
} from "./background-learning-readiness.js";

function fixture(): BackgroundLearningReadinessDeps {
  return {
    readConfiguration: async () => ({
      autonomyEnabled: true,
      memoryEnabled: true,
      memoryAdministrationEnabled: true,
      skillDraftsEnabled: false,
      maintenanceEnabled: false,
    }),
    sourceEligible: async () => true,
    providerReady: async () => true,
    budgetReady: async () => ({ ready: true }),
  };
}
it("checks the source during coalescing without probing a provider or reserving a budget", async () => {
  const deps = fixture();
  const provider = vi.spyOn(deps, "providerReady");
  const budget = vi.spyOn(deps, "budgetReady");
  const input = { workspaceId: "A", sessionId: "s" };
  const check = () => resolveBackgroundLearningReadiness(deps, input, { sourceOnly: true });
  expect(await check()).toMatchObject({
    source: { state: "ready" },
    provider: { reasonCode: "not_checked" },
    budget: { reasonCode: "not_checked" },
    canExtractMemory: false,
  });
  deps.sourceEligible = async () => false;
  expect((await check()).source.reasonCode).toBe("source_ineligible");
  expect(provider).not.toHaveBeenCalled();
  expect(budget).not.toHaveBeenCalled();
});

it("disables extraction when no learning destination is ready", async () => {
  const deps = fixture();
  deps.readConfiguration = async () => ({
    autonomyEnabled: true,
    memoryEnabled: false,
    memoryAdministrationEnabled: false,
    skillDraftsEnabled: false,
    maintenanceEnabled: false,
  });
  const provider = vi.fn(async () => true);
  deps.providerReady = provider;
  expect(await resolveBackgroundLearningReadiness(deps, { workspaceId: "A", sessionId: "s" })).toMatchObject({
    canExtractMemory: false,
    canDraftSkill: false,
    canEvaluateMaintenance: false,
    memory: { state: "disabled" },
  });
  expect(provider).not.toHaveBeenCalled();
});
it("fails closed on storage, source, provider and unknown budget failures", async () => {
  for (const key of ["readConfiguration", "sourceEligible", "providerReady", "budgetReady"] as const) {
    const deps = fixture();
    deps[key] = vi.fn(async () => {
      throw new Error("sensitive backend error");
    }) as never;
    const result = await resolveBackgroundLearningReadiness(deps, { workspaceId: "A", sessionId: "s" });
    expect(result.canExtractMemory).toBe(false);
    expect(JSON.stringify(result)).not.toContain("sensitive");
  }
  const deps = fixture();
  deps.budgetReady = async () => ({ ready: false, reasonCode: "usage_unknown" });
  expect(await resolveBackgroundLearningReadiness(deps, { workspaceId: "A", sessionId: "s" })).toMatchObject({
    budget: { state: "blocked", reasonCode: "usage_unknown" },
    canExtractMemory: false,
  });
});
it("rechecks readiness after configuration changes and selects only available destinations", async () => {
  const deps = fixture();
  expect(await resolveBackgroundLearningReadiness(deps, { workspaceId: "A", sessionId: "s" })).toMatchObject({
    canExtractMemory: true,
    canDraftSkill: false,
  });
  deps.readConfiguration = async () => ({
    autonomyEnabled: true,
    memoryEnabled: false,
    memoryAdministrationEnabled: false,
    skillDraftsEnabled: true,
    maintenanceEnabled: false,
  });
  expect(await resolveBackgroundLearningReadiness(deps, { workspaceId: "A", sessionId: "s" })).toMatchObject({
    canExtractMemory: false,
    canDraftSkill: true,
  });
  deps.sourceEligible = async () => false;
  expect(await resolveBackgroundLearningReadiness(deps, { workspaceId: "A", sessionId: "s" })).toMatchObject({
    source: { state: "blocked" },
    canDraftSkill: false,
  });
});

type RuntimeDeps = ConstructorParameters<typeof BackgroundLearningReadinessRuntime>[0];
function runtime(input: {
  model: { providerId: string; model: string };
  installationCostKnown?: boolean;
  allowance?: { limitUsd: number; spentUsd: number };
  sessionTokensKnown?: boolean;
  sessionTokenHardCap?: number;
  dailyUsdHardCap?: number;
  spendingStop?: string;
}) {
  const known = { complete: input.sessionTokensKnown ?? true };
  return new BackgroundLearningReadinessRuntime({
    storage: {
      chatSessionPrefs: { get: async () => ({ memoryMode: "auto" }) },
      sessions: { getBySessionId: async () => ({ kind: "dm" }) },
      chatSessionMeta: { get: async () => ({ workspaceId: "A", origin: "operator", lifecycleStatus: "active" }) },
      costLedger: {
        summary: async () => [{ costUsd: 1 }],
        usageAvailability: async () => ({
          totalAgentEvents: 3,
          metricAvailability: { costUsd: { complete: input.installationCostKnown ?? true } },
        }),
      },
      modelUsageEvents: {
        list: async () => ({
          summary: {
            attemptCount: 1,
            uncertainDispatchCount: 0,
            inputTokens: 100,
            outputTokens: 100,
            metricAvailability: { inputTokens: known, outputTokens: known },
          },
        }),
      },
      backgroundLearningJobs: {
        readBudgetSnapshot: async () => ({ spentCostUsd: 0, reservedCostUsd: 0, unsettledOperations: 0 }),
      },
    } as unknown as RuntimeDeps["storage"],
    readFeatureFlags: async () => ({
      autonomyV1Disabled: false,
      memoryLifecycleAdminV1Enabled: true,
      backgroundSkillDraftsV1Enabled: true,
      memoryMaintenanceV1Enabled: false,
    }),
    memoryEnabled: () => true,
    readDailySpendingStop: async () => input.spendingStop,
    readBudgets: () => ({
      dailyUsdHardCap: input.dailyUsdHardCap ?? 50,
      sessionTokenHardCap: input.sessionTokenHardCap ?? 1_000_000,
    }),
    readAutomaticBudget: async () => ({
      utcDay: "2026-12-22",
      reservedUsd: 0,
      pendingCount: 0,
      ...(input.allowance ?? { limitUsd: 0.25, spentUsd: 0 }),
    }),
    resolveModel: async () => input.model,
    isReplayScratchSession: async () => false,
  });
}
const LOCAL = { providerId: "llamacpp", model: "local" };
const PRICED = { providerId: "openai", model: "gpt-4.1-mini" };
const CHATGPT = { providerId: "openai-codex", model: "gpt-6-sol" };
const CHATGPT_55 = { providerId: "openai-codex", model: "gpt-5.5" };
const CLAUDE = { providerId: "claude-code", model: "claude-sonnet-5-5" };
const CLAUDE_CLI = { providerId: "claude-code-cli", model: "claude-opus-5-5" };
const chat = { workspaceId: "A", sessionId: "s" };
/** The automatic allowance a new installation starts with, all of it left. */
const DEFAULT_ALLOWANCE = { limitUsd: DEFAULT_AUTOMATIC_BACKGROUND_DAILY_USD, spentUsd: 0 };

it.each([
  ["a free local model", LOCAL],
  ["a priced model", PRICED],
])("keeps learning with %s after another call that day had no known cost", async (_label, model) => {
  expect(await runtime({ model, installationCostKnown: false }).resolve(chat)).toMatchObject({
    budget: { state: "ready" },
    canExtractMemory: true,
    canDraftSkill: true,
  });
});
it.each([
  ["ChatGPT", CHATGPT],
  ["ChatGPT (gpt-5.5)", CHATGPT_55],
  ["Claude", CLAUDE],
  ["Claude Code CLI", CLAUDE_CLI],
])("learns on a %s subscription inside the same daily allowance", async (_label, model) => {
  expect(await runtime({ model }).resolve(chat)).toMatchObject({ budget: { state: "ready" }, canExtractMemory: true });
  const usedUp = await runtime({ model, allowance: { limitUsd: 0.25, spentUsd: 0.25 } }).resolve(chat);
  expect(usedUp.budget).toEqual({ state: "blocked", reasonCode: "background_budget_exhausted" });
  expect(learningCanWait(usedUp)).toBe(true);
});
it.each([
  ["claude-haiku-5-5", { state: "ready" }],
  ["claude-sonnet-5-6", { state: "ready" }],
  ["claude-opus-5-6", { state: "ready" }],
  ["claude-opus-5", { state: "ready" }],
  ["claude-fable-5-2", { state: "blocked", reasonCode: "budget_exhausted" }],
])("fits a review by %s on the Anthropic API to the default daily allowance", async (model, budget) => {
  const api = { model: { providerId: "anthropic", model }, allowance: DEFAULT_ALLOWANCE };
  expect((await runtime(api).resolve(chat)).budget).toEqual(budget);
});
it("is ready only when the largest review would also pass the allowance check", async () => {
  const largest = ["memory", "skill"].map((stage) => {
    const review = estimateBackgroundReviewReservation({
      stage: stage as "memory" | "skill",
      userText: "\u4e00".repeat(20_000),
      assistantText: "",
      ...CLAUDE,
      dailyCostCeilingUsd: 50,
    })!;
    expect(review.reservedCostUsd).toBe(0);
    return review.allowanceUsd;
  });
  const short = estimateBackgroundReviewReservation({
    stage: "memory",
    userText: "",
    assistantText: "",
    ...CLAUDE,
    dailyCostCeilingUsd: 50,
  })!;
  expect(short.allowanceUsd).toBe(Math.max(...largest));
  // 8,000 characters of three bytes each, plus the output allowance.
  expect(short.allowanceUsd).toBeGreaterThan((24_000 * 2 + 3_000 * 10) / 1_000_000);
  const left = short.allowanceUsd - 0.001;
  const blocked = await runtime({ model: CLAUDE, allowance: { limitUsd: 0.25, spentUsd: 0.25 - left } }).resolve(chat);
  expect(blocked.budget).toEqual({ state: "blocked", reasonCode: "background_budget_exhausted" });
});
it("still refuses a subscription model with no listed API price", async () => {
  const unlisted = { providerId: "claude-code", model: "claude-unlisted" };
  expect((await runtime({ model: unlisted }).resolve(chat)).budget).toEqual({
    state: "blocked",
    reasonCode: "pricing_unavailable",
  });
});
it("still needs known token use for the chat's own token limit", async () => {
  expect((await runtime({ model: LOCAL, sessionTokensKnown: false }).resolve(chat)).budget).toEqual({
    state: "blocked",
    reasonCode: "usage_unknown",
  });
});
it("tells an allowance that is used up for today from one that can never cover a review", async () => {
  const usedUp = await runtime({ model: PRICED, allowance: { limitUsd: 0.25, spentUsd: 0.25 } }).resolve(chat);
  expect(usedUp.budget).toEqual({ state: "blocked", reasonCode: "background_budget_exhausted" });
  expect(learningCanWait(usedUp)).toBe(true);
  const none = await runtime({ model: PRICED, allowance: { limitUsd: 0, spentUsd: 0 } }).resolve(chat);
  expect(none.budget).toEqual({ state: "blocked", reasonCode: "budget_exhausted" });
  expect(learningCanWait(none)).toBe(false);
});
it("distinguishes spent daily funds from a reservation larger than the entire daily cap", async () => {
  const used = await runtime({ model: PRICED, dailyUsdHardCap: 1 }).resolve(chat, { passive: true });
  expect(used.budget.reasonCode).toBe("background_budget_exhausted");
  expect(learningCanWait(used)).toBe(true);
  const impossible = await runtime({ model: PRICED, dailyUsdHardCap: 0.00000001 }).resolve(chat, { passive: true });
  expect(impossible.budget.reasonCode).toBe("budget_exhausted");
  expect(learningCanWait(impossible)).toBe(false);
});

it("waits for tomorrow, and says why in Settings, once the daily spending limit is reached", async () => {
  const stopped = runtime({ model: PRICED, spendingStop: "Today's spending limit is reached." });
  const readiness = await stopped.resolve(chat);
  expect(readiness.budget).toEqual({ state: "blocked", reasonCode: "background_budget_exhausted" });
  expect(learningCanWait(readiness)).toBe(true);
  await expect(stopped.readSettings()).resolves.toMatchObject({ reason: "installation_budget_exhausted" });
});
it("does not hold a turn for tomorrow's allowance when the chat's own limit blocks it anyway", async () => {
  const usedUp = { model: PRICED, allowance: { limitUsd: 0.25, spentUsd: 0.25 } };
  const full = await runtime({ ...usedUp, sessionTokenHardCap: 1_000 }).resolve(chat);
  expect(full.budget).toEqual({ state: "blocked", reasonCode: "budget_exhausted" });
  expect(learningCanWait(full)).toBe(false);
  const unknown = await runtime({ ...usedUp, sessionTokensKnown: false }).resolve(chat);
  expect(unknown.budget).toEqual({ state: "blocked", reasonCode: "usage_unknown" });
  expect(learningCanWait(unknown)).toBe(false);
});
