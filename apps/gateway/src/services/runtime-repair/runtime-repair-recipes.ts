/**
 * Runtime Repair Sweep recipes (Phase 1: Tier A only).
 *
 * One recipe ships: `durable.dead-letter.recover-once` recovers a dead-lettered
 * run whose failure looks temporary, through the same durable owner call the
 * operator's Recover button uses. Each attempt follows the recipe model in
 * docs/RUNTIME_REPAIR_SWEEP.md:
 *
 * 1. Precondition: re-read the dead letter and the run at apply time; stop if
 *    either changed, the workflow is not on the list, the run is too old, or the
 *    run's own history already holds `maxPerRun` recoveries (anyone's).
 * 2. Action: one `recoverDeadLetter` call, recorded beforehand. The owner checks
 *    the run's version and the workflow's own recoverability again.
 * 3. Verify: re-read both and confirm the run left `dead_lettered`.
 * 4. Budget: the per-run count lives in the owner's history, so it survives
 *    restarts and holds across processes; the hourly cap pauses every recipe.
 *
 * The runner never resolves approvals and never writes to storage itself.
 */
import {
  RUNTIME_REPAIR_ACTOR_ID,
  redactSecretText,
  type DurableDeadLetterRecord,
  type DurableRunRecord,
  type RuntimeRepairAttempt,
  type RuntimeRepairAutomaticBlock,
  type RuntimeRepairAutomaticStatus,
  type RuntimeRepairFinding,
  type RuntimeRepairFindingState,
  type RuntimeRepairRecipeId,
} from "@goatcitadel/contracts";
import { classifyTransientFailure } from "./runtime-repair-detectors.js";
import type { RuntimeRepairSettings } from "./runtime-repair-settings.js";

export const DEAD_LETTER_RECIPE_ID: RuntimeRepairRecipeId = "durable.dead-letter.recover-once";
export const RUNTIME_REPAIR_AUDIT_SCHEMA_VERSION = 1;
const HOUR_MS = 60 * 60_000;
const DETAIL_CHARACTERS = 200;

export type RuntimeRepairGate = { allowed: true } | { allowed: false; blockedBy: "flag_off" | "remote_hardened" };

/** The owner calls a recipe may make. Reads resolve `null` when the record no longer exists. */
export interface RuntimeRepairActionPort {
  /** Whether automatic repairs may run now: the flag is on and the deployment profile allows it. */
  automaticRepairGate(): Promise<RuntimeRepairGate>;
  getDeadLetter(deadLetterId: string): Promise<DurableDeadLetterRecord | null>;
  getRun(runId: string): Promise<DurableRunRecord | null>;
  /** Every `dead_letter_recovered` event in the run's whole history, the operator's included. */
  countDeadLetterRecoveries(runId: string): Promise<number>;
  /**
   * The owner recovers only while the run is still at `expectedRunVersion`, the version the recipe checked; a run that
   * changed since (recovered and failed again, for example) is refused inside the owner's own transaction.
   */
  recoverDeadLetter(deadLetterId: string, actorId: string, expectedRunVersion: number): Promise<DurableRunRecord>;
}

export interface RuntimeRepairRecipeAudit {
  append(payload: Record<string, unknown>): Promise<void>;
}

export interface RuntimeRepairUpdate {
  state: RuntimeRepairFindingState;
  repair: RuntimeRepairAttempt;
}

export type DeadLetterRecoveryDecision =
  | { kind: "recover" }
  /** The dead letter or run changed since detection; the next tick sees the new state. */
  | { kind: "drifted" }
  | { kind: "not_eligible"; detail: string };

export interface DeadLetterRecoveryInput {
  deadLetter: DurableDeadLetterRecord | null;
  run: DurableRunRecord | null;
  recoveries: number;
  settings: RuntimeRepairSettings;
  nowMs: number;
}

const times = (count: number) => (count === 1 ? "once" : `${count} times`);

/** Pure precondition check for the dead-letter recipe. */
export function decideDeadLetterRecovery(input: DeadLetterRecoveryInput): DeadLetterRecoveryDecision {
  const { deadLetter, run, settings } = input;
  if (!deadLetter || deadLetter.resolvedAt || !run || run.runId !== deadLetter.runId) return { kind: "drifted" };
  if (run.status !== "dead_lettered") return { kind: "drifted" };
  const recovery = settings.automaticRecovery;
  if (!classifyTransientFailure(deadLetter.reason, settings.extraTransientMarkers)) {
    return { kind: "not_eligible", detail: "The failure doesn't look temporary, so retrying it needs your decision." };
  }
  if (!recovery.workflows.includes(run.workflowKey)) {
    return { kind: "not_eligible", detail: "Runs of this kind are never retried automatically." };
  }
  // Storage keeps one dead-letter row per run and keeps its first creation time, so a later failure of the same run
  // shows in the run's own update time instead.
  const stoppedAt = Math.max(Date.parse(deadLetter.createdAt) || 0, Date.parse(run.updatedAt) || 0) || Number.NaN;
  if (!Number.isFinite(stoppedAt) || input.nowMs - stoppedAt > recovery.maxAgeHours * HOUR_MS) {
    return {
      kind: "not_eligible",
      detail: `It stopped more than ${recovery.maxAgeHours} hours ago, so a retry now could surprise you.`,
    };
  }
  if (input.recoveries >= recovery.maxPerRun) {
    return {
      kind: "not_eligible",
      detail: `This run was already recovered ${times(input.recoveries)}, so another try needs you.`,
    };
  }
  return { kind: "recover" };
}

function boundedDetail(text: string): string {
  const redacted = redactSecretText(text).value.replace(/\s+/g, " ").trim();
  return redacted.length <= DETAIL_CHARACTERS ? redacted : `${redacted.slice(0, DETAIL_CHARACTERS - 1)}…`;
}

const RUN_STATUS_WORDS: Partial<Record<DurableRunRecord["status"], string>> = {
  queued: "queued to run again",
  running: "running again",
  waiting: "waiting again",
  completed: "finished",
};

export interface RuntimeRepairRecipeRunnerOptions {
  actions: RuntimeRepairActionPort;
  audit: RuntimeRepairRecipeAudit;
  now: () => number;
  onError?: (message: string, error: unknown) => void;
}

const RECORD_TIME_FIELDS = ["startedAt", "finishedAt", "observedAt", "clearedAt", "pausedAt"] as const;

/** When an audit record was written, from whichever of its time fields it carries. */
function recordTime(record: Record<string, unknown>): number {
  for (const field of RECORD_TIME_FIELDS) {
    const value = record[field];
    if (typeof value === "string") return Date.parse(value);
  }
  return Number.NaN;
}

export class RuntimeRepairRecipeRunner {
  /** Start times of automatic repairs, for the rolling hourly cap. */
  private attemptTimes: number[] = [];
  private blockedBy: RuntimeRepairAutomaticBlock | undefined = "flag_off";
  private pausedUntilMs: number | undefined;
  private recordedPauseUntilMs: number | undefined;
  /** Set after a restart whose audit read could not reach back a full hour; repairs wait until then. */
  private historyGapUntilMs: number | undefined;

  public constructor(private readonly options: RuntimeRepairRecipeRunnerOptions) {}

  /**
   * Restores the hourly count from the audit history, so a restart does not reset the cap. `windowFull` says the read
   * hit its limit: if the oldest record it returned is less than an hour old, earlier starts may be missing, so every
   * automatic repair stays paused until that record is an hour old rather than trusting a short count.
   */
  public rebuild(records: readonly Record<string, unknown>[], options: { windowFull?: boolean } = {}): void {
    const now = this.options.now();
    const since = now - HOUR_MS;
    this.attemptTimes = records
      .filter((record) => record.event === "repair_started" && typeof record.startedAt === "string")
      .map((record) => Date.parse(record.startedAt as string))
      .filter((at) => Number.isFinite(at) && at > since)
      .sort((a, b) => a - b);
    this.historyGapUntilMs = undefined;
    if (options.windowFull) {
      const times = records.map(recordTime).filter((at) => Number.isFinite(at));
      const oldest = times.length ? Math.min(...times) : now;
      if (oldest > since) this.historyGapUntilMs = oldest + HOUR_MS;
    }
  }

  public status(settings: RuntimeRepairSettings): RuntimeRepairAutomaticStatus {
    this.pruneAttempts();
    const recovery = settings.automaticRecovery;
    return {
      enabled: this.blockedBy === undefined,
      ...(this.blockedBy ? { blockedBy: this.blockedBy } : {}),
      ...((this.blockedBy === "hourly_cap" || this.blockedBy === "history_unknown") && this.pausedUntilMs
        ? { pausedUntil: new Date(this.pausedUntilMs).toISOString() }
        : {}),
      attemptsLastHour: this.attemptTimes.length,
      maxPerHour: recovery.maxPerHour,
      maxPerRun: recovery.maxPerRun,
      maxAgeHours: recovery.maxAgeHours,
      workflows: [...recovery.workflows],
    };
  }

  /**
   * Runs every applicable recipe once over the open findings. Returns the new state of each finding it decided on;
   * findings it skipped (not applicable, drifted, or paused) are not in the map. Never throws.
   */
  public async run(
    findings: readonly RuntimeRepairFinding[],
    settings: RuntimeRepairSettings,
  ): Promise<Map<string, RuntimeRepairUpdate>> {
    const updates = new Map<string, RuntimeRepairUpdate>();
    let gate: RuntimeRepairGate;
    try {
      gate = await this.options.actions.automaticRepairGate();
    } catch (error) {
      this.options.onError?.("runtime repair sweep could not check whether automatic repairs are on", error);
      this.blockedBy = "flag_off";
      return updates;
    }
    this.blockedBy = gate.allowed ? undefined : gate.blockedBy;
    if (!gate.allowed) return updates;
    for (const finding of findings) {
      if (!this.applies(finding)) continue;
      if (this.capReached(settings)) {
        await this.recordPause(settings);
        break;
      }
      try {
        const update = await this.recoverDeadLetter(finding, settings);
        if (update) updates.set(finding.fingerprint, update);
      } catch (error) {
        this.options.onError?.("runtime repair recipe failed unexpectedly", error);
      }
    }
    // Leaves the status paused while the hour is still full, even when no finding needed a repair this tick.
    this.capReached(settings);
    return updates;
  }

  private applies(finding: RuntimeRepairFinding): boolean {
    return (
      finding.detectorId === "durable.dead-letter" &&
      finding.proposedTier === "automatic" &&
      finding.state === "observed" &&
      Boolean(finding.subject.deadLetterId && finding.subject.runId)
    );
  }

  private pruneAttempts(): void {
    const since = this.options.now() - HOUR_MS;
    this.attemptTimes = this.attemptTimes.filter((at) => at > since);
    if (this.pausedUntilMs !== undefined && this.options.now() >= this.pausedUntilMs) {
      this.pausedUntilMs = undefined;
      if (this.blockedBy === "hourly_cap" || this.blockedBy === "history_unknown") this.blockedBy = undefined;
    }
  }

  private capReached(settings: RuntimeRepairSettings): boolean {
    this.pruneAttempts();
    if (this.historyGapUntilMs !== undefined) {
      if (this.options.now() < this.historyGapUntilMs) {
        this.blockedBy = "history_unknown";
        this.pausedUntilMs = this.historyGapUntilMs;
        return true;
      }
      this.historyGapUntilMs = undefined;
    }
    const maxPerHour = settings.automaticRecovery.maxPerHour;
    if (this.attemptTimes.length < maxPerHour) return false;
    this.blockedBy = "hourly_cap";
    // Repairs resume once enough starts age out of the hour to bring the count below the cap. With a lowered cap,
    // that is a later start than the oldest one.
    this.pausedUntilMs = this.attemptTimes[this.attemptTimes.length - maxPerHour]! + HOUR_MS;
    return true;
  }

  /** One audit record per pause, so a long pause does not repeat itself every tick. */
  private async recordPause(settings: RuntimeRepairSettings): Promise<void> {
    if (this.pausedUntilMs === undefined || this.recordedPauseUntilMs === this.pausedUntilMs) return;
    try {
      await this.options.audit.append({
        event: "automatic_repairs_paused",
        schemaVersion: RUNTIME_REPAIR_AUDIT_SCHEMA_VERSION,
        pausedAt: new Date(this.options.now()).toISOString(),
        pausedUntil: new Date(this.pausedUntilMs).toISOString(),
        attemptsLastHour: this.attemptTimes.length,
        maxPerHour: settings.automaticRecovery.maxPerHour,
      });
      this.recordedPauseUntilMs = this.pausedUntilMs;
    } catch (error) {
      this.options.onError?.("runtime repair sweep could not record the hourly pause", error);
    }
  }

  private async recoverDeadLetter(
    finding: RuntimeRepairFinding,
    settings: RuntimeRepairSettings,
  ): Promise<RuntimeRepairUpdate | undefined> {
    const { actions } = this.options;
    const deadLetterId = finding.subject.deadLetterId!;
    const runId = finding.subject.runId!;
    // The dead letter and the recovery count are read between two reads of the run, so the failure being classified
    // and the version handed to the owner belong to the same run generation. Any change in between waits a tick.
    const before = await actions.getRun(runId);
    const [deadLetter, recoveries] = await Promise.all([
      actions.getDeadLetter(deadLetterId),
      actions.countDeadLetterRecoveries(runId),
    ]);
    const run = await actions.getRun(runId);
    if (!before || !run || before.version !== run.version) return undefined;
    const decision = decideDeadLetterRecovery({ deadLetter, run, recoveries, settings, nowMs: this.options.now() });
    if (decision.kind === "drifted") return undefined;
    if (decision.kind === "not_eligible") {
      return await this.finish(finding, "not_eligible", decision.detail, { recoveries });
    }

    const startedAt = new Date(this.options.now()).toISOString();
    try {
      await this.options.audit.append({
        event: "repair_started",
        schemaVersion: RUNTIME_REPAIR_AUDIT_SCHEMA_VERSION,
        findingId: finding.findingId,
        fingerprint: finding.fingerprint,
        recipeId: DEAD_LETTER_RECIPE_ID,
        actorId: RUNTIME_REPAIR_ACTOR_ID,
        subject: { deadLetterId, runId },
        checked: { runStatus: run!.status, runVersion: run!.version, workflowKey: run!.workflowKey, recoveries },
        startedAt,
      });
    } catch (error) {
      // No evidence, no action: the next tick tries again.
      this.options.onError?.("runtime repair sweep could not record a repair before starting it", error);
      return undefined;
    }
    this.attemptTimes.push(Date.parse(startedAt));

    let actionError: string | undefined;
    try {
      await actions.recoverDeadLetter(deadLetterId, RUNTIME_REPAIR_ACTOR_ID, run!.version);
    } catch (error) {
      actionError = error instanceof Error ? error.message : String(error);
    }
    // Verify from the owner in every case: a call that threw may still have committed.
    const [afterDeadLetter, afterRun] = await Promise.all([actions.getDeadLetter(deadLetterId), actions.getRun(runId)]);
    const recovered = Boolean(afterDeadLetter?.resolvedAt) && afterRun !== null && afterRun.status !== "dead_lettered";
    if (recovered) {
      const words = RUN_STATUS_WORDS[afterRun!.status] ?? `now ${afterRun!.status}`;
      return await this.finish(finding, "succeeded", `Retried once automatically. The run is ${words}.`, {
        runStatus: afterRun!.status,
      });
    }
    const reason = actionError ? boundedDetail(actionError) : "the run is still stopped";
    return await this.finish(finding, "failed", `The automatic retry didn't go through: ${reason}`, {
      runStatus: afterRun?.status ?? "missing",
    });
  }

  private async finish(
    finding: RuntimeRepairFinding,
    outcome: RuntimeRepairAttempt["outcome"],
    detail: string,
    verify: Record<string, string | number>,
  ): Promise<RuntimeRepairUpdate | undefined> {
    const at = new Date(this.options.now()).toISOString();
    const repair: RuntimeRepairAttempt = { recipeId: DEAD_LETTER_RECIPE_ID, outcome, at, detail };
    const state: RuntimeRepairFindingState = outcome === "succeeded" ? "repaired" : "manual_required";
    try {
      await this.options.audit.append({
        event: "repair_finished",
        schemaVersion: RUNTIME_REPAIR_AUDIT_SCHEMA_VERSION,
        findingId: finding.findingId,
        fingerprint: finding.fingerprint,
        recipeId: DEAD_LETTER_RECIPE_ID,
        actorId: RUNTIME_REPAIR_ACTOR_ID,
        outcome,
        state,
        detail,
        verify,
        finishedAt: at,
      });
    } catch (error) {
      // The owner already holds the truth (the run's history); the finding still shows what happened here.
      this.options.onError?.("runtime repair sweep could not record a repair result", error);
    }
    return { state, repair };
  }
}
