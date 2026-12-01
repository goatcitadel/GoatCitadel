/**
 * Runtime Repair Sweep service.
 *
 * Each tick reads a bounded slice of durable-run and approval state, runs the
 * pure detectors, and records finding transitions (observed, cleared) in the
 * `runtime_repairs` audit stream. When automatic repairs are allowed, the recipe
 * runner then acts on eligible findings through the owners' own APIs (Phase 1:
 * one recipe, see runtime-repair-recipes.ts). The sweep itself never writes to
 * an owner. Open findings and their repair state are rebuilt from the audit
 * stream on the first tick after a restart. See docs/RUNTIME_REPAIR_SWEEP.md.
 */
import {
  RUNTIME_REPAIR_DETECTOR_IDS,
  RUNTIME_REPAIR_RECIPE_IDS,
  type ApprovalRequest,
  type DurableRunRecord,
  type RuntimeRepairDetectorId,
  type RuntimeRepairDetectorStatus,
  type RuntimeRepairAttempt,
  type RuntimeRepairFinding,
  type RuntimeRepairFindingState,
  type RuntimeRepairSweepSnapshot,
} from "@goatcitadel/contracts";
import {
  detectRuntimeRepairFindings,
  type RuntimeRepairApprovalWait,
  type RuntimeRepairDeadLetter,
  type RuntimeRepairFindingCandidate,
  type RuntimeRepairObservation,
} from "./runtime-repair-detectors.js";
import {
  RUNTIME_REPAIR_AUDIT_SCHEMA_VERSION,
  RuntimeRepairRecipeRunner,
  type RuntimeRepairActionPort,
} from "./runtime-repair-recipes.js";
import { resolveRuntimeRepairSettings, type ResolvedRuntimeRepairSettings } from "./runtime-repair-settings.js";

export const RUNTIME_REPAIR_READ_LIMITS = {
  waitingRuns: 500,
  approvalWaits: 200,
  pendingApprovals: 200,
  expiredPendingApprovals: 100,
  deadLetters: 200,
  crashLoopedRuns: 200,
  auditRebuild: 1_000,
  recentlyCleared: 50,
} as const;

const AUDIT_SCHEMA_VERSION = RUNTIME_REPAIR_AUDIT_SCHEMA_VERSION;
const APPROVAL_WAIT_WORKFLOW_KEY = "approval.wait";

/** Narrow read-only view of the owners the sweep inspects. */
export interface RuntimeRepairReadPort {
  listWaitingRunIds(limit: number): Promise<string[]>;
  getRunsByIds(runIds: string[]): Promise<Map<string, DurableRunRecord>>;
  /** Resolves `null` when the approval does not exist. */
  getApproval(approvalId: string): Promise<ApprovalRequest | null>;
  listPendingApprovals(limit: number): Promise<ApprovalRequest[]>;
  listExpiredPendingApprovals(nowIso: string, limit: number): Promise<ApprovalRequest[]>;
  /** Each dead letter carries which Inbox lists its run, when that could be read (see the composition read port). */
  listDeadLetters(limit: number): Promise<RuntimeRepairDeadLetter[]>;
  listCrashLoopedRuns(limit: number): Promise<DurableRunRecord[]>;
}

export interface RuntimeRepairAuditPort {
  append(payload: Record<string, unknown>): Promise<void>;
  listRecent(limit: number): Promise<Record<string, unknown>[]>;
}

/** What the read-only Ops route needs from the sweep. */
export interface RuntimeRepairsRouteService {
  snapshot(): RuntimeRepairSweepSnapshot | Promise<RuntimeRepairSweepSnapshot>;
}

export interface RuntimeRepairSweepServiceOptions {
  reads: RuntimeRepairReadPort;
  audit: RuntimeRepairAuditPort;
  now?: () => number;
  newId: () => string;
  onError?: (message: string, error: unknown) => void;
  /** Reads `assistant.runtimeRepair` as configured; validated on every tick. */
  readSettings?: () => unknown;
  /** Owner calls for automatic repairs. Without it the sweep stays detect-only. */
  actions?: RuntimeRepairActionPort;
}

type SourceKey = keyof Omit<RuntimeRepairObservation, "nowMs">;

/** Which detectors depend on which source; a failed source leaves its detectors' findings untouched. */
const DETECTORS_BY_SOURCE: Record<SourceKey, RuntimeRepairDetectorId[]> = {
  approvalWaits: ["approval.resolved-wait-not-woken", "approval.wait-orphaned"],
  pendingApprovals: ["approval.no-inbox"],
  expiredPendingApprovals: ["approval.expiry-lagging"],
  deadLetters: ["durable.dead-letter"],
  crashLoopedRuns: ["durable.reclaim-exhausted"],
};

interface SourceResult<T> {
  value: T;
  truncated: boolean;
  error?: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const isDetectorId = (value: unknown): value is RuntimeRepairDetectorId =>
  typeof value === "string" && (RUNTIME_REPAIR_DETECTOR_IDS as readonly string[]).includes(value);

const isString = (value: unknown): value is string => typeof value === "string" && value.length > 0;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Rebuilds a finding from an untrusted audit record, or returns undefined when the record is not a valid one. */
function findingFromObservedEvent(record: Record<string, unknown>): RuntimeRepairFinding | undefined {
  if (record.event !== "finding_observed" || record.schemaVersion !== AUDIT_SCHEMA_VERSION) return undefined;
  const { findingId, fingerprint, detectorId, observedAt, summary, proposedTier } = record;
  if (!isString(findingId) || !isString(fingerprint) || !isDetectorId(detectorId) || !isString(observedAt)) {
    return undefined;
  }
  if (!isString(summary) || !["automatic", "proposed", "report"].includes(String(proposedTier))) return undefined;
  const subject = isPlainRecord(record.subject) ? record.subject : {};
  const facts = isPlainRecord(record.facts) ? record.facts : {};
  return {
    findingId,
    detectorId,
    detectorVersion: typeof record.detectorVersion === "number" ? record.detectorVersion : 0,
    fingerprint,
    subject: Object.fromEntries(Object.entries(subject).filter(([, value]) => isString(value))),
    summary,
    proposedTier: proposedTier as RuntimeRepairFinding["proposedTier"],
    facts: Object.fromEntries(
      Object.entries(facts).filter(([, value]) => ["string", "number", "boolean"].includes(typeof value)),
    ) as RuntimeRepairFinding["facts"],
    state: "observed",
    firstSeenAt: observedAt,
    lastSeenAt: observedAt,
    // Rebuilt from history, not seen yet in this process; the next tick that sees it counts 1.
    seenCount: 0,
  };
}

const REPAIR_OUTCOMES: readonly RuntimeRepairAttempt["outcome"][] = ["succeeded", "failed", "not_eligible"];
const REPAIRED_STATES: readonly RuntimeRepairFindingState[] = ["repaired", "manual_required"];

/** Reads a repair result back from an untrusted audit record. */
function repairFromFinishedEvent(
  record: Record<string, unknown>,
): { fingerprint: string; state: RuntimeRepairFindingState; repair: RuntimeRepairAttempt } | undefined {
  if (record.event !== "repair_finished" || record.schemaVersion !== AUDIT_SCHEMA_VERSION) return undefined;
  const { fingerprint, recipeId, outcome, state, detail, finishedAt } = record;
  if (!isString(fingerprint) || !isString(detail) || !isString(finishedAt)) return undefined;
  if (!(RUNTIME_REPAIR_RECIPE_IDS as readonly unknown[]).includes(recipeId)) return undefined;
  if (!(REPAIR_OUTCOMES as readonly unknown[]).includes(outcome)) return undefined;
  if (!(REPAIRED_STATES as readonly unknown[]).includes(state)) return undefined;
  return {
    fingerprint,
    state: state as RuntimeRepairFindingState,
    repair: {
      recipeId: recipeId as RuntimeRepairAttempt["recipeId"],
      outcome: outcome as RuntimeRepairAttempt["outcome"],
      at: finishedAt,
      detail,
    },
  };
}

export class RuntimeRepairSweepService {
  private readonly now: () => number;
  private readonly open = new Map<string, RuntimeRepairFinding>();
  private recentlyCleared: RuntimeRepairFinding[] = [];
  private readonly detectorStatus = new Map<RuntimeRepairDetectorId, RuntimeRepairDetectorStatus>(
    RUNTIME_REPAIR_DETECTOR_IDS.map((detectorId) => [detectorId, { detectorId, truncated: false }]),
  );
  private rebuilt = false;
  private ticking = false;
  private lastTickAt: string | undefined;
  private readonly recipes: RuntimeRepairRecipeRunner | undefined;
  private resolvedSettings: ResolvedRuntimeRepairSettings = resolveRuntimeRepairSettings(undefined);

  public constructor(private readonly options: RuntimeRepairSweepServiceOptions) {
    this.now = options.now ?? Date.now;
    this.recipes = options.actions
      ? new RuntimeRepairRecipeRunner({
          actions: options.actions,
          audit: options.audit,
          now: this.now,
          onError: options.onError,
        })
      : undefined;
  }

  /** Runs one pass: detect, then repair what is allowed. Overlapping calls return immediately. Never throws. */
  public async runTick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.resolvedSettings = resolveRuntimeRepairSettings(this.options.readSettings?.());
      const { settings } = this.resolvedSettings;
      if (!this.rebuilt) await this.rebuildFromAudit();
      const nowMs = this.now();
      const nowIso = new Date(nowMs).toISOString();
      const sources = await this.readSources(nowIso);
      const observation = Object.fromEntries([
        ["nowMs", nowMs],
        ...Object.entries(sources).map(([key, result]) => [key, result.value]),
      ]) as unknown as RuntimeRepairObservation;
      const { healthy, complete } = this.recordDetectorStatus(sources, nowIso);
      const candidates = detectRuntimeRepairFindings(observation, settings).filter((item) =>
        healthy.has(item.detectorId),
      );
      await this.applyCandidates(candidates, complete, nowIso);
      await this.runRecipes();
      this.lastTickAt = nowIso;
    } catch (error) {
      this.options.onError?.("runtime repair sweep tick failed", error);
    } finally {
      this.ticking = false;
    }
  }

  public snapshot(): RuntimeRepairSweepSnapshot {
    const newestFirst = (a: RuntimeRepairFinding, b: RuntimeRepairFinding) =>
      b.firstSeenAt.localeCompare(a.firstSeenAt);
    const { settings, problems } = this.resolvedSettings;
    const automatic = this.recipes?.status(settings) ?? {
      enabled: false,
      blockedBy: "flag_off" as const,
      attemptsLastHour: 0,
      maxPerHour: settings.automaticRecovery.maxPerHour,
      maxPerRun: settings.automaticRecovery.maxPerRun,
      maxAgeHours: settings.automaticRecovery.maxAgeHours,
      workflows: [...settings.automaticRecovery.workflows],
    };
    return {
      mode: automatic.enabled ? "automatic" : "detect_only",
      ready: this.lastTickAt !== undefined,
      ...(this.lastTickAt ? { lastTickAt: this.lastTickAt } : {}),
      automatic,
      settingsProblems: [...problems],
      detectors: [...this.detectorStatus.values()].map((status) => ({ ...status })),
      open: [...this.open.values()].map((finding) => ({ ...finding })).sort(newestFirst),
      recentlyCleared: this.recentlyCleared.map((finding) => ({ ...finding })),
    };
  }

  private async rebuildFromAudit(): Promise<void> {
    let records: Record<string, unknown>[];
    try {
      records = await this.options.audit.listRecent(RUNTIME_REPAIR_READ_LIMITS.auditRebuild);
    } catch (error) {
      // Without the history, a known finding would be logged again; retry next tick instead.
      this.options.onError?.("runtime repair sweep could not read its audit history", error);
      throw error;
    }
    const valid = records.filter(isPlainRecord);
    for (const record of valid) {
      const observed = findingFromObservedEvent(record);
      if (observed) {
        this.open.set(observed.fingerprint, observed);
        continue;
      }
      if (record.event === "finding_cleared" && isString(record.fingerprint)) {
        this.open.delete(record.fingerprint);
        continue;
      }
      const finished = repairFromFinishedEvent(record);
      const finding = finished ? this.open.get(finished.fingerprint) : undefined;
      // A start with no finish leaves the finding observed: the recipe re-checks the owner before acting again.
      if (finished && finding && finding.findingId === record.findingId) {
        this.open.set(finished.fingerprint, { ...finding, state: finished.state, repair: finished.repair });
      }
    }
    this.recipes?.rebuild(valid, { windowFull: records.length >= RUNTIME_REPAIR_READ_LIMITS.auditRebuild });
    this.rebuilt = true;
  }

  /** Runs the recipes over open findings, oldest first, and records the state each one leaves. */
  private async runRecipes(): Promise<void> {
    if (!this.recipes) return;
    const oldestFirst = [...this.open.values()].sort((a, b) => a.firstSeenAt.localeCompare(b.firstSeenAt));
    const updates = await this.recipes.run(oldestFirst, this.resolvedSettings.settings);
    for (const [fingerprint, update] of updates) {
      const finding = this.open.get(fingerprint);
      if (finding) this.open.set(fingerprint, { ...finding, state: update.state, repair: update.repair });
    }
  }

  private async readSources(
    nowIso: string,
  ): Promise<{ [Key in SourceKey]: SourceResult<RuntimeRepairObservation[Key]> }> {
    const limits = RUNTIME_REPAIR_READ_LIMITS;
    const { reads } = this.options;
    const [approvalWaits, pendingApprovals, expiredPendingApprovals, deadLetters, crashLoopedRuns] = await Promise.all([
      this.readSource(() => this.readApprovalWaits(), []),
      this.readSource(async () => {
        const items = await reads.listPendingApprovals(limits.pendingApprovals);
        return { value: items, truncated: items.length >= limits.pendingApprovals };
      }, []),
      this.readSource(async () => {
        const items = await reads.listExpiredPendingApprovals(nowIso, limits.expiredPendingApprovals);
        return { value: items, truncated: items.length >= limits.expiredPendingApprovals };
      }, []),
      this.readSource(async () => {
        const items = await reads.listDeadLetters(limits.deadLetters);
        return { value: items, truncated: items.length >= limits.deadLetters };
      }, []),
      this.readSource(async () => {
        const items = await reads.listCrashLoopedRuns(limits.crashLoopedRuns);
        return { value: items, truncated: items.length >= limits.crashLoopedRuns };
      }, []),
    ]);
    return { approvalWaits, pendingApprovals, expiredPendingApprovals, deadLetters, crashLoopedRuns };
  }

  private async readSource<T>(
    read: () => Promise<{ value: T; truncated: boolean }>,
    fallback: T,
  ): Promise<SourceResult<T>> {
    try {
      return await read();
    } catch (error) {
      return { value: fallback, truncated: false, error: errorText(error) };
    }
  }

  private async readApprovalWaits(): Promise<{ value: RuntimeRepairApprovalWait[]; truncated: boolean }> {
    const limits = RUNTIME_REPAIR_READ_LIMITS;
    const { reads } = this.options;
    const runIds = await reads.listWaitingRunIds(limits.waitingRuns);
    const runs = await reads.getRunsByIds(runIds);
    const waits = [...runs.values()].filter((run) => run.workflowKey === APPROVAL_WAIT_WORKFLOW_KEY);
    const checked = waits.slice(0, limits.approvalWaits);
    const value = await Promise.all(
      checked.map(async (run): Promise<RuntimeRepairApprovalWait> => {
        const approvalId = isString(run.payload.approvalId) ? run.payload.approvalId : undefined;
        return { run, approvalId, approval: approvalId ? await reads.getApproval(approvalId) : null };
      }),
    );
    return { value, truncated: runIds.length >= limits.waitingRuns || waits.length > checked.length };
  }

  /**
   * Records per-detector status. `healthy`: the source was read, so its findings can be recorded. `complete`: it was
   * read without hitting its limit, so a finding it no longer reports really went away and can be cleared.
   */
  private recordDetectorStatus(
    sources: { [Key in SourceKey]: SourceResult<unknown> },
    nowIso: string,
  ): { healthy: Set<RuntimeRepairDetectorId>; complete: Set<RuntimeRepairDetectorId> } {
    const healthy = new Set<RuntimeRepairDetectorId>();
    const complete = new Set<RuntimeRepairDetectorId>();
    for (const [source, detectorIds] of Object.entries(DETECTORS_BY_SOURCE) as [
      SourceKey,
      RuntimeRepairDetectorId[],
    ][]) {
      const result = sources[source];
      for (const detectorId of detectorIds) {
        this.detectorStatus.set(detectorId, {
          detectorId,
          lastRunAt: nowIso,
          truncated: result.truncated,
          ...(result.error ? { lastError: result.error } : {}),
        });
        if (!result.error) healthy.add(detectorId);
        if (!result.error && !result.truncated) complete.add(detectorId);
      }
    }
    return { healthy, complete };
  }

  private async applyCandidates(
    candidates: RuntimeRepairFindingCandidate[],
    /** Only these detectors may clear a finding they did not report: an unread or truncated source proves nothing. */
    completeDetectors: Set<RuntimeRepairDetectorId>,
    nowIso: string,
  ): Promise<void> {
    const seen = new Set<string>();
    for (const item of candidates) {
      if (seen.has(item.fingerprint)) continue;
      seen.add(item.fingerprint);
      const existing = this.open.get(item.fingerprint);
      if (existing) {
        // A repaired run's dead letter is resolved, so seeing it again means the run failed again (storage keeps
        // one dead-letter row per run and reuses its id). Decide afresh; the run's recovery count stops a loop.
        const recurred = existing.state === "repaired";
        this.open.set(item.fingerprint, {
          ...existing,
          ...(recurred ? { state: "observed" as const, repair: undefined } : {}),
          detectorVersion: item.detectorVersion,
          summary: item.summary,
          proposedTier: item.proposedTier,
          facts: item.facts,
          lastSeenAt: nowIso,
          seenCount: existing.seenCount + 1,
        });
        continue;
      }
      await this.recordObserved(item, nowIso);
    }
    for (const finding of [...this.open.values()]) {
      if (seen.has(finding.fingerprint) || !completeDetectors.has(finding.detectorId)) continue;
      await this.recordCleared(finding, nowIso);
    }
  }

  private async recordObserved(item: RuntimeRepairFindingCandidate, nowIso: string): Promise<void> {
    const finding: RuntimeRepairFinding = {
      findingId: this.options.newId(),
      detectorId: item.detectorId,
      detectorVersion: item.detectorVersion,
      fingerprint: item.fingerprint,
      subject: item.subject,
      summary: item.summary,
      proposedTier: item.proposedTier,
      facts: item.facts,
      state: "observed",
      firstSeenAt: nowIso,
      lastSeenAt: nowIso,
      seenCount: 1,
    };
    try {
      await this.options.audit.append({
        event: "finding_observed",
        schemaVersion: AUDIT_SCHEMA_VERSION,
        findingId: finding.findingId,
        fingerprint: finding.fingerprint,
        detectorId: finding.detectorId,
        detectorVersion: finding.detectorVersion,
        subject: finding.subject,
        summary: finding.summary,
        proposedTier: finding.proposedTier,
        facts: finding.facts,
        observedAt: nowIso,
      });
    } catch (error) {
      // Not recorded, so not open: the next tick sees it again and retries the write.
      this.options.onError?.("runtime repair sweep could not record a finding", error);
      return;
    }
    this.open.set(finding.fingerprint, finding);
  }

  private async recordCleared(finding: RuntimeRepairFinding, nowIso: string): Promise<void> {
    try {
      await this.options.audit.append({
        event: "finding_cleared",
        schemaVersion: AUDIT_SCHEMA_VERSION,
        findingId: finding.findingId,
        fingerprint: finding.fingerprint,
        detectorId: finding.detectorId,
        clearedAt: nowIso,
        seenCount: finding.seenCount,
      });
    } catch (error) {
      // Still open on disk; keep it open here so the clear is retried next tick.
      this.options.onError?.("runtime repair sweep could not record a cleared finding", error);
      return;
    }
    this.open.delete(finding.fingerprint);
    const cleared: RuntimeRepairFinding = { ...finding, state: "cleared", clearedAt: nowIso };
    this.recentlyCleared = [cleared, ...this.recentlyCleared].slice(0, RUNTIME_REPAIR_READ_LIMITS.recentlyCleared);
  }
}
