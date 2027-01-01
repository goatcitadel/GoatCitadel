import { NotFoundError } from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import type { AutomaticBackgroundBudget } from "./automatic-background-budget.js";
import { estimateBackgroundReviewReservation } from "./background-review-service.js";
import type { RuntimeSettings } from "./gateway/runtime-settings.js";
import type { BackgroundLearningDestination, BackgroundLearningReadiness } from "@goatcitadel/contracts";

/** The day's paid allowance comes back at midnight UTC, so a finished turn can be queued and reviewed then. */
const ALLOWANCE_USED_TODAY = "background_budget_exhausted";

/** Waiting for midnight cannot free a session cap or make an oversized reservation fit. */
export function learningBudgetExhausted(readiness: BackgroundLearningReadiness): boolean {
  return readiness.budget.state === "blocked" && readiness.budget.reasonCode === "budget_exhausted";
}

/** True when only today's used-up allowance stands between a turn and its review. */
export function learningCanWait(readiness: BackgroundLearningReadiness): boolean {
  return (
    readiness.source.state === "ready" &&
    readiness.provider.state === "ready" &&
    readiness.budget.reasonCode === ALLOWANCE_USED_TODAY &&
    [readiness.memory, readiness.skill].some((destination) => destination.state === "ready")
  );
}

export interface BackgroundLearningReadinessDeps {
  readConfiguration(): Promise<{
    autonomyEnabled: boolean;
    memoryEnabled: boolean;
    memoryAdministrationEnabled: boolean;
    skillDraftsEnabled: boolean;
    maintenanceEnabled: boolean;
    memoryReasonCode?: string;
    skillReasonCode?: string;
  }>;
  sourceEligible(input: { workspaceId: string; sessionId: string }): Promise<boolean>;
  providerReady(): Promise<boolean>;
  budgetReady(input: { workspaceId: string; sessionId: string }): Promise<{ ready: boolean; reasonCode?: string }>;
}
const ready: BackgroundLearningDestination = { state: "ready" };
export async function resolveBackgroundLearningReadiness(
  deps: BackgroundLearningReadinessDeps,
  input: { workspaceId: string; sessionId: string },
  options?: { sourceOnly?: boolean },
): Promise<BackgroundLearningReadiness> {
  const disabled: BackgroundLearningDestination = { state: "disabled", reasonCode: "feature_disabled" };
  const result: BackgroundLearningReadiness = {
    source: { state: "unavailable", reasonCode: "not_checked" },
    provider: { state: "unavailable", reasonCode: "not_checked" },
    budget: { state: "unavailable", reasonCode: "not_checked" },
    memory: disabled,
    skill: disabled,
    maintenance: disabled,
    canExtractMemory: false,
    canDraftSkill: false,
    canEvaluateMaintenance: false,
  };
  try {
    const config = await deps.readConfiguration();
    result.memory =
      config.memoryEnabled && config.memoryAdministrationEnabled
        ? ready
        : { ...disabled, ...(config.memoryReasonCode ? { reasonCode: config.memoryReasonCode } : {}) };
    result.skill = config.skillDraftsEnabled
      ? ready
      : { ...disabled, ...(config.skillReasonCode ? { reasonCode: config.skillReasonCode } : {}) };
    result.maintenance =
      config.memoryEnabled && config.memoryAdministrationEnabled && config.maintenanceEnabled ? ready : disabled;
    if (!config.autonomyEnabled) return { ...result, source: { state: "blocked", reasonCode: "autonomy_disabled" } };
    if (![result.memory, result.skill, result.maintenance].some((destination) => destination.state === "ready"))
      return result;
    result.source =
      input.workspaceId.trim() && input.sessionId.trim() && (await deps.sourceEligible(input))
        ? ready
        : { state: "blocked", reasonCode: "source_ineligible" };
    if (result.source.state !== "ready" || options?.sourceOnly) return result;
    result.provider = (await deps.providerReady())
      ? ready
      : { state: "unavailable", reasonCode: "provider_unavailable" };
    if (result.provider.state !== "ready") return result;
    const budget = await deps.budgetReady(input);
    result.budget = budget.ready ? ready : { state: "blocked", reasonCode: budget.reasonCode ?? "budget_unavailable" };
    if (!budget.ready) return result;
    return {
      ...result,
      canExtractMemory: result.memory.state === "ready",
      canDraftSkill: result.skill.state === "ready",
      canEvaluateMaintenance: result.maintenance.state === "ready",
    };
  } catch {
    return {
      ...result,
      source: { state: "unavailable", reasonCode: "readiness_unavailable" },
      canExtractMemory: false,
      canDraftSkill: false,
      canEvaluateMaintenance: false,
    };
  }
}

interface BackgroundLearningRuntimeDeps {
  storage: Pick<
    AsyncStorage,
    "chatSessionPrefs" | "sessions" | "chatSessionMeta" | "costLedger" | "modelUsageEvents" | "backgroundLearningJobs"
  >;
  readFeatureFlags(): Promise<
    Pick<
      RuntimeSettings["features"],
      | "autonomyV1Disabled"
      | "memoryLifecycleAdminV1Enabled"
      | "backgroundSkillDraftsV1Enabled"
      | "memoryMaintenanceV1Enabled"
    >
  >;
  memoryEnabled(): boolean;
  readBudgets(): { dailyUsdHardCap: number; sessionTokenHardCap: number };
  readAutomaticBudget: AutomaticBackgroundBudget["snapshot"];
  /** Why the operator's daily spending limit would refuse this model now. */
  readDailySpendingStop(model: { providerId: string; model: string }): Promise<string | undefined>;
  resolveModel(passive: boolean): Promise<{ providerId: string; model: string } | undefined>;
  isReplayScratchSession(sessionId: string): Promise<boolean>;
}

export class BackgroundLearningReadinessRuntime {
  public constructor(private readonly deps: BackgroundLearningRuntimeDeps) {}

  public async readDestinations(input: { sessionId: string }) {
    const [flags, prefs] = await Promise.all([
      this.deps.readFeatureFlags(),
      this.deps.storage.chatSessionPrefs.get(input.sessionId),
    ]);
    const allowed = !flags.autonomyV1Disabled && prefs?.memoryMode !== "off";
    const memoryEnabled = this.deps.memoryEnabled();
    const memory = allowed && memoryEnabled && flags.memoryLifecycleAdminV1Enabled;
    return {
      memory,
      skill: allowed && flags.backgroundSkillDraftsV1Enabled === true,
      maintenance: memory && flags.memoryMaintenanceV1Enabled,
      memoryReasonCode:
        prefs?.memoryMode === "off"
          ? "session_memory_off"
          : !memoryEnabled
            ? "memory_disabled"
            : !flags.memoryLifecycleAdminV1Enabled
              ? "memory_administration_disabled"
              : undefined,
      skillReasonCode: prefs?.memoryMode === "off" ? "session_memory_off" : undefined,
    };
  }

  public async readSettings() {
    const [budget, model, disabled] = await Promise.all([
      this.deps.readAutomaticBudget(),
      this.deps.resolveModel(true),
      this.deps.readFeatureFlags().then((flags) => flags.autonomyV1Disabled),
    ]);
    const spendingStopped = Boolean(model && (await this.deps.readDailySpendingStop(model)));
    const paidAllowanceUsed = budget.spentUsd + budget.reservedUsd >= budget.limitUsd;
    return {
      ...budget,
      model,
      reason: disabled
        ? "autonomy_disabled"
        : !model
          ? "provider_unavailable"
          : spendingStopped
            ? "installation_budget_exhausted"
            : paidAllowanceUsed
              ? ALLOWANCE_USED_TODAY
              : undefined,
    };
  }

  public async resolve(
    input: { workspaceId: string; sessionId: string },
    options?: { passive?: boolean; sourceOnly?: boolean },
  ) {
    const resolveModel = () => this.deps.resolveModel(options?.passive === true);
    return await resolveBackgroundLearningReadiness(
      {
        readConfiguration: async () => {
          const flags = await this.deps.readFeatureFlags();
          const destination = await this.readDestinations(input);
          return {
            autonomyEnabled: !flags.autonomyV1Disabled,
            memoryEnabled: destination.memory,
            memoryAdministrationEnabled: flags.memoryLifecycleAdminV1Enabled,
            skillDraftsEnabled: destination.skill,
            maintenanceEnabled: destination.maintenance,
            memoryReasonCode: destination.memoryReasonCode,
            skillReasonCode: destination.skillReasonCode,
          };
        },
        sourceEligible: async ({ workspaceId, sessionId }) => {
          try {
            const [session, meta] = await Promise.all([
              this.deps.storage.sessions.getBySessionId(sessionId),
              this.deps.storage.chatSessionMeta.get(sessionId),
            ]);
            return (
              session.kind === "dm" &&
              meta?.workspaceId === workspaceId &&
              meta.origin === "operator" &&
              meta.lifecycleStatus === "active" &&
              !(await this.deps.isReplayScratchSession(sessionId))
            );
          } catch (error) {
            if (error instanceof NotFoundError) return false;
            throw error;
          }
        },
        providerReady: async () => Boolean(await resolveModel()),
        budgetReady: async ({ sessionId }) => {
          const cap = this.deps.readBudgets();
          if (!(cap.dailyUsdHardCap > 0) || !(cap.sessionTokenHardCap > 0))
            return { ready: false, reasonCode: "budget_exhausted" };
          const defaults = await resolveModel();
          const price = defaults
            ? estimateBackgroundReviewReservation({
                stage: "memory",
                userText: "",
                assistantText: "",
                ...defaults,
                dailyCostCeilingUsd: cap.dailyUsdHardCap,
              })
            : undefined;
          if (!price) return { ready: false, reasonCode: "pricing_unavailable" };
          const now = new Date().toISOString(),
            from = `${now.slice(0, 10)}T00:00:00.000Z`;
          const [days, session, reservations, automatic] = await Promise.all([
            this.deps.storage.costLedger.summary("day", from, now),
            this.deps.storage.modelUsageEvents.list({ sessionId, limit: 1 }),
            this.deps.storage.backgroundLearningJobs.readBudgetSnapshot(now),
            this.deps.readAutomaticBudget(),
          ]);
          const usage = session.summary;
          // Other calls may have no known cost (a subscription, or a model with no listed price). Learning is held to
          // its own allowance, which is always metered, so those calls count at their known cost here.
          if (
            usage.uncertainDispatchCount > 0 ||
            (usage.attemptCount > 0 &&
              (!usage.metricAvailability.inputTokens.complete || !usage.metricAvailability.outputTokens.complete))
          )
            return { ready: false, reasonCode: "usage_unknown" };
          const tokens = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
          // The chat's own limit does not come back with the allowance, so it is checked first.
          if (tokens + 6400 > cap.sessionTokenHardCap || price.reservedCostUsd > cap.dailyUsdHardCap)
            return { ready: false, reasonCode: "budget_exhausted" };
          if (
            price.allowanceUsd > 0 &&
            automatic.spentUsd + automatic.reservedUsd + price.allowanceUsd > automatic.limitUsd
          ) {
            const neverFits = price.allowanceUsd > automatic.limitUsd;
            return { ready: false, reasonCode: neverFits ? "budget_exhausted" : ALLOWANCE_USED_TODAY };
          }
          // The daily spending limit comes back at midnight UTC too, so the review waits instead of using up attempts.
          if (defaults && (await this.deps.readDailySpendingStop(defaults)))
            return { ready: false, reasonCode: ALLOWANCE_USED_TODAY };
          const spent = days.reduce((total, day) => total + day.costUsd, 0);
          return Math.max(spent, reservations.spentCostUsd) + reservations.reservedCostUsd + price.reservedCostUsd <=
            cap.dailyUsdHardCap
            ? { ready: true }
            : {
                ready: false,
                reasonCode: reservations.unsettledOperations > 0 ? "budget_reserved" : ALLOWANCE_USED_TODAY,
              };
        },
      },
      input,
      options,
    );
  }
}
