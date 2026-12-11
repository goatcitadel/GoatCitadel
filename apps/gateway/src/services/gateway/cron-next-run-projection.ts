import type { CronJobRecord } from "@goatcitadel/contracts";

type ComputeNextRunAt = (job: CronJobRecord, from: Date) => string | undefined;

/** A stored next run further in the past than one due window, which the job has since run past, is stale. */
const STALE_NEXT_RUN_MS = 5 * 60_000;

/**
 * An enabled job the scheduler has not run yet has no recorded next run, and one whose recorded next run is long past
 * is stale. The list works one out from the schedule with
 * the same rule the scheduler applies after each run, and flags it so the screen can say where the time came from.
 * Read-only: nothing is stored. The rule is passed in because it lives in the cron service that calls this.
 */
export function withProjectedNextRun(job: CronJobRecord, now: Date, computeNextRunAt: ComputeNextRunAt): CronJobRecord {
  if (job.actionConfig?.agentTurn?.eventWake || job.actionConfig?.agentTurn?.oneShot) {
    const nextRunAt = job.enabled ? computeNextRunAt(job, now) : undefined;
    return {
      ...job,
      nextRunAt,
      nextRunProjected: nextRunAt && nextRunAt !== job.nextRunAt ? true : undefined,
    };
  }
  if (!job.enabled || !job.schedule) return job;
  const storedMs = job.nextRunAt ? Date.parse(job.nextRunAt) : Number.NaN;
  if (Number.isFinite(storedMs) && storedMs >= now.getTime() - STALE_NEXT_RUN_MS) return job;
  // Only a value the job ran in or after (a run in that same window counts) is out of date. A next run that came and
  // went with no run is real news ("Overdue"), so it stays as stored.
  const lastRunMs = job.lastRunAt ? Date.parse(job.lastRunAt) : Number.NaN;
  if (Number.isFinite(storedMs) && !(lastRunMs >= storedMs - STALE_NEXT_RUN_MS)) return job;
  const nextRunAt = computeNextRunAt(job, now);
  return nextRunAt ? { ...job, nextRunAt, nextRunProjected: true } : job;
}

/**
 * A Task schedule's current destination, read fresh from its citadel with the rule a run uses. A schedule whose
 * destination cannot be read is returned unchanged, so the screen says so instead of guessing. Never stored.
 */
export async function withTaskDestination(
  job: CronJobRecord,
  resolveWorkspaceId: (job: CronJobRecord) => Promise<string>,
): Promise<CronJobRecord> {
  if (job.action !== "task") return job;
  try {
    return { ...job, taskDestinationWorkspaceId: await resolveWorkspaceId(job) };
  } catch {
    return job;
  }
}
