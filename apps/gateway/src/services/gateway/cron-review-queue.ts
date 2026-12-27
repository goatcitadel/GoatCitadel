import { randomUUID } from "node:crypto";
import {
  ConflictError,
  PolicyViolationError,
  ServiceUnavailableError,
  isCronRunTerminalStatus,
  redactSecretText,
  type CronJobRecord,
  type CronReviewItem,
  type CronReviewRetry,
  type CronReviewRetryOutcome,
  type CronRunDiff,
  type CronRunRecord,
} from "@goatcitadel/contracts";
import { logger } from "@goatcitadel/gateway-core";
import type { AsyncStorage } from "@goatcitadel/storage";
import type { CronAutomationServiceDeps, CronRunOptions } from "./cron-automation-service.js";

const log = logger.child("cron-review-queue");

const FLAG = "cronReviewQueueV1Enabled";
const RETRYING = "A retry of this item is already running.";
const SETTLED = "This item is already settled.";
const BUSY = "This schedule already has a run under way. Retry when that one has ended.";
const NO_SCOPE =
  "This schedule belongs to a Citadel, workspace or Chat that is no longer active, so it can't run again. Dismiss this item instead.";
/** These actions report what they find themselves, so a clean run adds no finished row. */
const REPORTS_ITSELF: ReadonlySet<CronJobRecord["action"]> = new Set(["watchdog", "update_review"]);

type CronReviewFinding = Pick<CronReviewItem, "severity" | "summary" | "diff">;
export type CronReviewEntry = CronReviewFinding & Pick<CronReviewItem, "jobId" | "runId" | "status">;

/** The schedule may have run, so the request that asked for it must not be repeated. */
class CronRetryResultUnreadableError extends ServiceUnavailableError {
  readonly mutationCommitted = true;
  constructor(cause: unknown) {
    super("The retry was started, but its result couldn't be read. Check this item before you retry it again.", {
      mutationCommitted: true,
    });
    this.cause = cause;
  }
}

interface CronReviewQueueDeps extends Pick<
  CronAutomationServiceDeps,
  "isFeatureEnabled" | "publishRealtime" | "requireFeatureEnabled"
> {
  storage: Pick<AsyncStorage, "cronJobs" | "cronReviews" | "cronRuns">;
  runNow: (jobId: string, options: CronRunOptions) => Promise<unknown>;
}

/**
 * The scheduler's review queue. An item is resolved only by the saved, completed run of a retry; everything else
 * leaves it open until a person retries or dismisses it.
 */
export class CronReviewQueue {
  /** Runs being started for a retry in this process. A claimed item whose run is in neither here nor storage is stale. */
  private readonly starting = new Set<string>();
  /** Each schedule's last run, once the queue is known to have dealt with its end. */
  private readonly followedUp = new Map<string, string>();

  public constructor(private readonly deps: CronReviewQueueDeps) {}

  public async list(limit: number): Promise<CronReviewItem[]> {
    const { cronJobs, cronReviews } = await this.storageWhenOn();
    const items = await cronReviews.list(Math.max(1, Math.min(1_000, Math.floor(limit))));
    const jobs = new Map((await cronJobs.list()).map((job) => [job.jobId, job]));
    return await Promise.all(items.map((item) => this.present(item, jobs.get(item.jobId))));
  }

  public async getRunDiff(runId: string): Promise<CronRunDiff> {
    const { cronReviews } = await this.storageWhenOn();
    const diff = await cronReviews.getRunDiff(runId);
    if (!diff) throw new Error(`Cron run diff not found for run ${runId}`);
    return diff;
  }

  /** Runs the item's schedule now. Answers with the item as that run left it: a failed run is an answer, not an error. */
  public async retry(itemId: string, actorId?: string): Promise<CronReviewItem> {
    const { cronJobs, cronReviews, cronRuns } = this.deps.storage;
    const item = await this.requireOpen(itemId);
    const { retryBlocked } = await this.present(item, await cronJobs.get(item.jobId));
    if (retryBlocked) throw new ConflictError({ message: retryBlocked });

    const runId = randomUUID();
    const startedAt = new Date().toISOString();
    this.starting.add(runId);
    try {
      const claimed = await cronReviews.replace(item, {
        ...item,
        status: "retrying",
        runId,
        lastRetry: { runId, previousRunId: item.runId, startedAt, ...(actorId ? { startedBy: actorId } : {}) },
        updatedAt: startedAt,
      });
      if (!claimed) return await this.refuseChanged(itemId);
      await this.announce("cron_review_item_retried", claimed);
      let refusal: unknown;
      try {
        await this.releaseHold(item, "Retried from the review queue.", actorId);
        await this.deps.runNow(item.jobId, { runId, reason: "review_retry", ignoreBackoff: true });
      } catch (error) {
        refusal = error;
      }
      try {
        const run = await cronRuns.get(runId);
        // Its turn was refused. The run may still be tried again after a restart, and `runEnded` then has the last word.
        if (run && refusal && !isCronRunTerminalStatus(run.status)) {
          await this.settle(claimed, { outcome: "failed", message: describeError(refusal) });
        }
        if (run) return await this.read(itemId);
      } catch (error) {
        throw new CronRetryResultUnreadableError(error);
      }
      await cronReviews.replace(claimed, item);
      // Where the schedule belongs is checked before a run is saved. It says nothing about who asked for the retry.
      if (refusal instanceof PolicyViolationError) throw new ConflictError({ message: NO_SCOPE });
      throw refusal ?? new ConflictError({ message: BUSY });
    } finally {
      this.starting.delete(runId);
    }
  }

  public async dismiss(itemId: string, actorId?: string): Promise<CronReviewItem> {
    const { cronReviews } = this.deps.storage;
    const item = await this.requireOpen(itemId, "ignored");
    if (item.status === "ignored") return item;
    await this.releaseHold(item, "Dismissed in the review queue.", actorId);
    const dismissedAt = new Date().toISOString();
    const dismissed = await cronReviews.replace(item, {
      ...item,
      status: "ignored",
      dismissedAt,
      ...(actorId ? { dismissedBy: actorId } : {}),
      updatedAt: dismissedAt,
    });
    if (!dismissed) return await this.refuseChanged(itemId);
    await this.announce("cron_review_item_dismissed", dismissed);
    return dismissed;
  }

  /** Saves what a schedule's work reports while its run is still going. */
  public async record(entry: CronReviewEntry): Promise<void> {
    // The update review names a run id of its own; the schedule's active run is the one a retry knows.
    const job = await this.deps.storage.cronJobs.get(entry.jobId);
    await this.save({ ...entry, runId: job?.activeRunId ?? entry.runId });
  }

  private async save(
    { jobId, runId, status, severity, summary, diff }: CronReviewEntry,
    recordedAt = new Date().toISOString(),
  ): Promise<void> {
    const { cronReviews } = this.deps.storage;
    const finding = { severity, summary, diff };
    const retried = (await cronReviews.listUnsettled()).find(
      (item) => item.jobId === jobId && item.status === "retrying" && item.runId === runId,
    );
    if (retried) {
      // The run goes on and may still fail, so only its saved end settles the item.
      if (status !== "open") return;
      const lastRetry = { ...(await this.retryOf(retried)), outcome: "flagged" as const };
      await cronReviews.replace(retried, { ...retried, ...finding, lastRetry, updatedAt: recordedAt });
      return;
    }
    const item = {
      itemId: randomUUID(),
      jobId,
      runId,
      status,
      ...finding,
      createdAt: recordedAt,
      updatedAt: recordedAt,
    };
    if (status === "resolved") {
      await cronReviews.add({ ...item, resolvedAt: recordedAt });
      return;
    }
    // A schedule that keeps failing is one thing to look at, not one per run.
    await this.announce("cron_review_item_opened", await cronReviews.addOrRefresh(item));
  }

  /** Called once a run's end is saved. Trouble here never changes how that run ended: `catchUp` follows it up. */
  public async runEnded(run: CronRunRecord, summary: Record<string, unknown> = {}): Promise<void> {
    await this.attempt("could not update the schedule review queue", { runId: run.runId }, async () => {
      if (await this.deps.isFeatureEnabled(FLAG)) await this.saveEnd(run, summary);
    });
  }

  private async saveEnd(run: CronRunRecord, summary: Record<string, unknown> = {}): Promise<void> {
    const { jobId, runId } = run;
    const unsettled = (await this.deps.storage.cronReviews.listUnsettled()).filter((item) => item.jobId === jobId);
    const retried = unsettled.find((item) => awaits(item, runId));
    if (retried) return await this.settle(retried, endOf(run));
    const finding = findingOf(run);
    // The item a run retried tells how it ended. What a run reported itself doesn't say that it then failed.
    const listed = unsettled.some(
      (item) =>
        item.lastRetry?.runId === runId ||
        (item.runId === runId && (!finding || item.diff?.type === finding.diff?.type)),
    );
    if (listed) return;
    const recordedAt = run.settledAt ?? run.updatedAt;
    if (finding) return await this.save({ jobId, runId, status: "open", ...finding }, recordedAt);
    if (run.status !== "completed") return;
    if (REPORTS_ITSELF.has(run.action) && run.outcome?.result !== "skipped") return;
    const type = summary.trigger === "force_run" ? "manual_run" : summary.trigger;
    await this.save(
      { jobId, runId, severity: "low", status: "resolved", summary, diff: { type, changed: false } },
      recordedAt,
    );
  }

  /** Follows up what the queue missed, because GoatCitadel stopped just then or storage had trouble. */
  public async catchUp(): Promise<void> {
    const { isFeatureEnabled, storage } = this.deps;
    const problem = "could not follow up the schedule review queue";
    await this.attempt(problem, {}, async () => {
      if (!(await isFeatureEnabled(FLAG))) return;
      const jobs = await storage.cronJobs.list();
      for (const item of await storage.cronReviews.listUnsettled()) {
        if (item.status !== "retrying" || this.starting.has(item.runId)) continue;
        const deleted = !jobs.some((job) => job.jobId === item.jobId);
        await this.attempt(problem, { itemId: item.itemId }, () => this.followUpRetry(item, deleted));
      }
      for (const job of jobs) await this.attempt(problem, { jobId: job.jobId }, () => this.followUpSchedule(job));
    });
  }

  private async followUpRetry(item: CronReviewItem, deleted: boolean): Promise<void> {
    const run = await this.deps.storage.cronRuns.get(item.runId);
    if (!run) await this.settle(item, { outcome: "not_started" });
    else if (isCronRunTerminalStatus(run.status)) await this.settle(item, endOf(run));
    // A deleted schedule's run is never saved as ended.
    else if (deleted) await this.settle(item, { outcome: "unconfirmed" });
  }

  /** A run that nobody can confirm holds its schedule, so it stays listed. Otherwise the last run counts, once. */
  private async followUpSchedule({ jobId, enabled, activeRunId, lastRunId }: CronJobRecord): Promise<void> {
    const { cronReviews, cronRuns } = this.deps.storage;
    const active = activeRunId ? await cronRuns.get(activeRunId) : undefined;
    if (active && isUnconfirmed(active)) return await this.saveEnd(active);
    // Whoever pauses a schedule knows about it.
    if (!enabled || !lastRunId || this.followedUp.get(jobId) === lastRunId) return;
    const last = await cronRuns.get(lastRunId);
    if (last && !isCronRunTerminalStatus(last.status)) return;
    if (last && findingOf(last)) {
      const { runId, settledAt = last.updatedAt } = last;
      if (!(await cronReviews.knowsEnd({ jobId, runId, settledAt }))) await this.saveEnd(last);
    }
    this.followedUp.set(jobId, lastRunId);
  }

  /** Trouble with the queue must not reach the scheduler, or the next schedule. */
  private async attempt(problem: string, about: Record<string, string>, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      log.error(problem, { ...about, error: describeError(error) });
    }
  }

  /** Older versions marked an item as retrying and saved only the link between its runs. */
  private async retryOf({ runId, lastRetry, updatedAt }: CronReviewItem): Promise<CronReviewRetry> {
    if (lastRetry) return lastRetry;
    const link = await this.deps.storage.cronReviews.getRunDiff(runId);
    return { runId, previousRunId: link?.previousRunId ?? runId, startedAt: updatedAt };
  }

  /** Ends a retry. Only a completed one resolves the item. */
  private async settle(
    item: CronReviewItem,
    end: { outcome: CronReviewRetryOutcome; message?: string; finding?: CronReviewFinding },
  ): Promise<void> {
    const retry = await this.retryOf(item);
    const now = new Date().toISOString();
    const { message, finding } = end;
    // The run finished, but had reported something on its way.
    const outcome = end.outcome === "completed" && retry.outcome === "flagged" ? "flagged" : end.outcome;
    const started = outcome !== "not_started";
    const settled = await this.deps.storage.cronReviews.replace(
      item,
      {
        ...item,
        ...finding,
        runId: started ? retry.runId : retry.previousRunId,
        status: outcome === "completed" ? "resolved" : "open",
        lastRetry: { ...retry, settledAt: now, outcome, message },
        updatedAt: now,
        ...(outcome === "completed" ? { resolvedAt: now } : {}),
      },
      started ? { retryOf: retry.previousRunId } : {},
    );
    if (settled) await this.announce("cron_review_item_settled", settled);
  }

  /** A run nobody can confirm keeps its schedule from running. A person has now decided about it. */
  private async releaseHold(item: CronReviewItem, resolution: string, actorId = "operator"): Promise<void> {
    const { cronRuns } = this.deps.storage;
    const run = await cronRuns.get(item.runId);
    if (!run || !isUnconfirmed(run)) return;
    const { runId, jobId, executionGeneration, failure } = run;
    await cronRuns.recordReconciliation(
      { runId, jobId, executionGeneration },
      { status: "failed", resolution, reconciledBy: actorId, failure },
    );
  }

  private async storageWhenOn(): Promise<CronReviewQueueDeps["storage"]> {
    const { requireFeatureEnabled, storage } = this.deps;
    await requireFeatureEnabled(FLAG);
    return storage;
  }

  private async requireOpen(itemId: string, orStatus?: CronReviewItem["status"]): Promise<CronReviewItem> {
    const { cronReviews } = await this.storageWhenOn();
    const item = await cronReviews.get(itemId);
    if (!item) throw new Error(`Cron review item not found: ${itemId}`);
    if (item.status !== "open" && item.status !== orStatus) {
      throw new ConflictError({ message: item.status === "retrying" ? RETRYING : SETTLED });
    }
    return item;
  }

  /** Something else changed the item first: say what it is now. */
  private async refuseChanged(itemId: string): Promise<never> {
    await this.requireOpen(itemId);
    throw new ConflictError({ message: "This item changed just now. Check it, then try again." });
  }

  private async read(itemId: string): Promise<CronReviewItem> {
    const { cronJobs, cronReviews } = this.deps.storage;
    const item = (await cronReviews.get(itemId))!;
    return await this.present(item, await cronJobs.get(item.jobId));
  }

  /** Adds what only the schedule and its run can tell now. */
  private async present(item: CronReviewItem, job: CronJobRecord | undefined): Promise<CronReviewItem> {
    const { cronRuns } = this.deps.storage;
    if (item.status === "retrying" && item.lastRetry) {
      const run = await cronRuns.get(item.runId);
      const childDurableRunId = run?.childDurableRunId;
      // What its work has reported so far isn't how the run ended.
      const { outcome: _reported, ...lastRetry } = item.lastRetry;
      return {
        ...item,
        lastRetry: {
          ...lastRetry,
          ...(childDurableRunId ? { childDurableRunId } : {}),
          ...(run?.status === "waiting" ? { waiting: true } : {}),
        },
      };
    }
    if (item.status !== "open") return item;
    const active = job?.activeRunId ? await cronRuns.get(job.activeRunId) : undefined;
    const holdsSchedule = active?.runId === item.runId && isUnconfirmed(active);
    const retryBlocked = whyNotNow(job, holdsSchedule ? undefined : active);
    return { ...item, ...(holdsSchedule ? { holdsSchedule } : {}), ...(retryBlocked ? { retryBlocked } : {}) };
  }

  /** The change is saved by now. An event that can't be sent doesn't undo it. */
  private async announce(type: string, item: CronReviewItem): Promise<void> {
    const { itemId, jobId, runId, status } = item;
    await this.attempt("could not announce a change in the schedule review queue", { type, itemId }, async () => {
      await this.deps.publishRealtime("system", "cron", { type, itemId, jobId, runId, status });
    });
  }
}

/** Whether an item's retry still needs this run's end: it goes on, or was called off before the run got its turn. */
function awaits({ status, runId, lastRetry }: CronReviewItem, endedRunId: string): boolean {
  if (status === "retrying") return runId === endedRunId;
  const calledOff = lastRetry?.outcome === "failed" || lastRetry?.outcome === "not_started";
  return calledOff && lastRetry.runId === endedRunId;
}

function whyNotNow(job: CronJobRecord | undefined, active: CronRunRecord | undefined): string | undefined {
  if (!job) return "This schedule was deleted, so it can't run again. Dismiss this item instead.";
  const { oneShot, commitment, eventWake } = job.actionConfig?.agentTurn ?? {};
  if (oneShot || commitment) return "This schedule runs only once. Create a new one to run it again.";
  if (eventWake) {
    return "This schedule runs when its event arrives, and a retry can't bring that event back. Dismiss this item instead.";
  }
  if (!job.enabled) return "This schedule is paused. Resume it, then retry.";
  if (job.endAt && Date.parse(job.endAt) < Date.now()) {
    return "This schedule has ended. Give it a later end date, then retry.";
  }
  if (!active) return undefined;
  return isUnconfirmed(active)
    ? "This schedule is on hold because of another item. Retry or dismiss that one first."
    : BUSY;
}

function isUnconfirmed(run: CronRunRecord): boolean {
  return run.status === "manual_reconciliation_required";
}

function endOf(run: CronRunRecord): {
  outcome: CronReviewRetryOutcome;
  message?: string;
  finding?: CronReviewFinding;
} {
  if (isUnconfirmed(run)) return { outcome: "unconfirmed" };
  if (run.status !== "completed") {
    return { outcome: run.status === "cancelled" ? "cancelled" : "failed", message: readString(run.failure?.message) };
  }
  if (run.outcome?.result === "skipped") return { outcome: "skipped", message: readString(run.outcome.skipReason) };
  if (run.outcome?.result === "partial") return { outcome: "partial", message: readString(run.outcome.partialReason) };
  const finding = findingOf(run);
  return finding ? { outcome: "flagged", finding } : { outcome: "completed" };
}

/** What a run's saved end leaves for a person to look at. Somebody stopped a cancelled run on purpose. */
function findingOf(run: CronRunRecord): CronReviewFinding | undefined {
  const report = (severity: CronReviewItem["severity"], trigger: string, details: Record<string, unknown>) => ({
    severity,
    summary: { ...run.outcome, ...details, trigger },
    diff: { type: trigger, changed: false },
  });
  const message = readString(run.failure?.message) ?? "The run failed without saying why.";
  if (isUnconfirmed(run)) return report("high", "run_unconfirmed", { message, reason: run.reconciliationReason });
  if (run.status === "failed" || run.status === "dead_lettered") return report("medium", "run_failed", { message });
  if (run.status !== "completed" || run.outcome?.cronReviewWarning !== true) return undefined;
  return report("medium", "agent_turn_profile_warning", {
    warning: readString(run.outcome.profileWarning) ?? "Cron run accepted but recorded a scheduler review warning.",
  });
}

function describeError(error: unknown): string {
  return redactSecretText(error instanceof Error ? error.message : String(error)).value;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
