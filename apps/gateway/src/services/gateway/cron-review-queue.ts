import { randomUUID } from "node:crypto";
import {
  ConflictError,
  PolicyViolationError,
  isCronRunTerminalStatus,
  redactSecretText,
  type CronJobRecord,
  type CronReviewItem,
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

  public constructor(private readonly deps: CronReviewQueueDeps) {}

  public async list(limit: number): Promise<CronReviewItem[]> {
    const { requireFeatureEnabled, storage } = this.deps;
    await requireFeatureEnabled(FLAG);
    const items = await storage.cronReviews.list(Math.max(1, Math.min(1_000, Math.floor(limit))));
    const jobs = new Map((await storage.cronJobs.list()).map((job) => [job.jobId, job]));
    return await Promise.all(items.map((item) => this.present(item, jobs.get(item.jobId))));
  }

  public async getRunDiff(runId: string): Promise<CronRunDiff> {
    const { requireFeatureEnabled, storage } = this.deps;
    await requireFeatureEnabled(FLAG);
    const diff = await storage.cronReviews.getRunDiff(runId);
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
      await this.releaseHold(item, "Retried from the review queue.", actorId);
      let refusal: unknown;
      try {
        await this.deps.runNow(item.jobId, { runId, reason: "review_retry", ignoreBackoff: true });
      } catch (error) {
        refusal = error;
      }
      const run = await cronRuns.get(runId);
      if (!run) {
        await cronReviews.replace(claimed, item);
        // Where the schedule belongs is checked before a run is saved. It says nothing about who asked for the retry.
        if (refusal instanceof PolicyViolationError) throw new ConflictError({ message: NO_SCOPE });
        throw refusal ?? new ConflictError({ message: BUSY });
      }
      // Its turn was refused. The run may still be tried again after a restart, and `runEnded` then has the last word.
      if (refusal && !isCronRunTerminalStatus(run.status)) {
        await this.settle(claimed, { outcome: "failed", message: describeError(refusal) });
      }
      return await this.read(itemId);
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

  /**
   * A finding joins the retry that caused it, or refreshes the open item of its kind: a schedule that keeps failing is
   * one thing to look at, not one per run.
   */
  private async save({ jobId, runId, status, severity, summary, diff }: CronReviewEntry): Promise<void> {
    const { cronReviews } = this.deps.storage;
    const unsettled = (await cronReviews.listUnsettled()).filter((item) => item.jobId === jobId);
    const retried = unsettled.find((item) => item.status === "retrying" && item.runId === runId);
    const now = new Date().toISOString();
    if (status === "open") {
      if (retried) return await this.settle(retried, { outcome: "flagged", finding: { severity, summary, diff } });
      const same = unsettled.find((item) => item.status === "open" && item.diff?.type === diff?.type);
      const refreshed =
        same && (await cronReviews.replace(same, { ...same, runId, severity, summary, diff, updatedAt: now }));
      if (refreshed) return await this.announce("cron_review_item_opened", refreshed);
    } else if (retried) {
      // Nothing found. The item is resolved when its run is saved as completed.
      return;
    }
    const added = await cronReviews.add({
      itemId: randomUUID(),
      jobId,
      runId,
      severity,
      status,
      summary,
      diff,
      createdAt: now,
      updatedAt: now,
      ...(status === "resolved" ? { resolvedAt: now } : {}),
    });
    if (status === "open") await this.announce("cron_review_item_opened", added);
  }

  /** Called once a run's end is saved. Trouble here never changes how that run ended: `catchUp` finishes a retry. */
  public async runEnded(run: CronRunRecord, summary: Record<string, unknown> = {}): Promise<void> {
    const { isFeatureEnabled, storage } = this.deps;
    try {
      if (!(await isFeatureEnabled(FLAG))) return;
      const { jobId, runId } = run;
      const known = (await storage.cronReviews.listUnsettled()).find(
        (item) => item.jobId === jobId && item.runId === runId,
      );
      const refusedRetry = known?.lastRetry?.runId === runId && known.lastRetry.outcome === "failed";
      if (known?.status === "retrying" || (known && refusedRetry)) return await this.settle(known, endOf(run));
      if (known) return;
      const finding = findingOf(run);
      if (finding) return await this.save({ jobId, runId, status: "open", ...finding });
      if (run.status !== "completed") return;
      if (REPORTS_ITSELF.has(run.action) && run.outcome?.result !== "skipped") return;
      const type = summary.trigger === "force_run" ? "manual_run" : summary.trigger;
      await this.save({ jobId, runId, severity: "low", status: "resolved", summary, diff: { type, changed: false } });
    } catch (error) {
      log.error("could not update the schedule review queue", { runId: run.runId, error: describeError(error) });
    }
  }

  /** Follows up what nobody was there for: retries whose run ended or never began, and runs nobody can confirm. */
  public async catchUp(): Promise<void> {
    const { isFeatureEnabled, storage } = this.deps;
    try {
      if (!(await isFeatureEnabled(FLAG))) return;
      const jobs = await storage.cronJobs.list();
      for (const item of await storage.cronReviews.listUnsettled()) {
        if (item.status !== "retrying" || this.starting.has(item.runId)) continue;
        const run = await storage.cronRuns.get(item.runId);
        if (!run) await this.settle(item, { outcome: "not_started" });
        else if (isCronRunTerminalStatus(run.status)) await this.settle(item, endOf(run));
        // A deleted schedule's run is never saved as ended.
        else if (!jobs.some((job) => job.jobId === item.jobId)) await this.settle(item, { outcome: "unconfirmed" });
      }
      for (const job of jobs) {
        const run = job.activeRunId ? await storage.cronRuns.get(job.activeRunId) : undefined;
        if (run && isUnconfirmed(run)) await this.runEnded(run);
      }
    } catch (error) {
      log.error("could not follow up the schedule review queue", { error: describeError(error) });
    }
  }

  /** Ends a retry. Only a completed one resolves the item. */
  private async settle(
    item: CronReviewItem,
    end: { outcome: CronReviewRetryOutcome; message?: string; finding?: CronReviewFinding },
  ): Promise<void> {
    const { cronReviews } = this.deps.storage;
    // Older versions marked an item as retrying and saved only the link between its runs.
    const retry = item.lastRetry ?? {
      runId: item.runId,
      previousRunId: (await cronReviews.getRunDiff(item.runId))?.previousRunId ?? item.runId,
      startedAt: item.updatedAt,
    };
    const now = new Date().toISOString();
    const { outcome, message, finding } = end;
    const started = outcome !== "not_started";
    const settled = await cronReviews.replace(
      item,
      {
        ...item,
        ...finding,
        runId: started ? item.runId : retry.previousRunId,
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

  private async requireOpen(itemId: string, orStatus?: CronReviewItem["status"]): Promise<CronReviewItem> {
    const { requireFeatureEnabled, storage } = this.deps;
    await requireFeatureEnabled(FLAG);
    const item = await storage.cronReviews.get(itemId);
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
      return {
        ...item,
        lastRetry: {
          ...item.lastRetry,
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

  private async announce(type: string, item: CronReviewItem): Promise<void> {
    const { itemId, jobId, runId, status } = item;
    await this.deps.publishRealtime("system", "cron", { type, itemId, jobId, runId, status });
  }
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
