import { expect, it, vi } from "vitest";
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
    readBudgets: () => ({ dailyUsdHardCap: 50, sessionTokenHardCap: input.sessionTokenHardCap ?? 1_000_000 }),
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
const chat = { workspaceId: "A", sessionId: "s" };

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
it("does not hold a turn for tomorrow's allowance when the chat's own limit blocks it anyway", async () => {
  const usedUp = { model: PRICED, allowance: { limitUsd: 0.25, spentUsd: 0.25 } };
  const full = await runtime({ ...usedUp, sessionTokenHardCap: 1_000 }).resolve(chat);
  expect(full.budget).toEqual({ state: "blocked", reasonCode: "budget_exhausted" });
  expect(learningCanWait(full)).toBe(false);
  const unknown = await runtime({ ...usedUp, sessionTokensKnown: false }).resolve(chat);
  expect(unknown.budget).toEqual({ state: "blocked", reasonCode: "usage_unknown" });
  expect(learningCanWait(unknown)).toBe(false);
});
