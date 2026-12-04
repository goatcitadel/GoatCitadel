import {
  NotFoundError,
  ValidationError,
  type CronJobRecord,
  type CronRunRecord,
  type HookRunRecord,
} from "@goatcitadel/contracts";
import { validateFollowThroughEventSource } from "../follow-through-event-runtime.js";

/** First wait after a busy session refuses an event occurrence's child turn. */
export const EVENT_SESSION_RETRY_INITIAL_DELAY_MS = 5_000;
/** Longest wait between retries while the session stays busy. */
export const EVENT_SESSION_RETRY_MAX_DELAY_MS = 5 * 60_000;
/** Measured from the occurrence's durable admission time, so it holds across restarts. */
export const EVENT_SESSION_RETRY_DEADLINE_MS = 24 * 60 * 60_000;
export const EVENT_SESSION_BUSY_DEADLINE_MESSAGE = "The Chat session stayed busy, so this follow-up didn't run.";
export const EVENT_RETRY_DEADLINE_MESSAGE = "This follow-up kept failing to start, so it didn't run.";
/**
 * The only refusals that settle an event occurrence at once: the session or a record it needs is gone.
 * A closed, archived or deleted source session fails the source re-check that precedes every retry.
 * Every other error (lease, stale, denied, busy or unknown) backs off until the deadline.
 */
export const EVENT_RETRY_LASTING_REFUSALS = [NotFoundError] as const;

export function isLastingEventRefusal(error: unknown): boolean {
  return EVENT_RETRY_LASTING_REFUSALS.some((refusal) => error instanceof refusal);
}
export const EVENT_SOURCE_UNAVAILABLE_MESSAGE =
  "The event that woke this follow-up is no longer available, so this follow-up didn't run.";

interface EventSessionRetry {
  firstRefusedAt: number;
  attempts: number;
  nextAttemptAt: number;
}

/**
 * In-process retry schedule for event occurrences whose child turn a busy Chat
 * session refused. An event occurrence owns its only admission key, so it is
 * retried rather than settled. Boot recovery re-drives unmarked admitting runs.
 */
export class CronEventSessionRetries {
  private readonly retries = new Map<string, EventSessionRetry>();

  /** Marked and its backoff has not elapsed: the owner must not attempt it yet. */
  public isWaiting(runId: string, now = Date.now()): boolean {
    const retry = this.retries.get(runId);
    return retry !== undefined && now < retry.nextAttemptAt;
  }

  public isMarked(runId: string): boolean {
    return this.retries.has(runId);
  }

  /** Removes and returns the schedule before an attempt; an unexpected failure leaves the run unmarked. */
  public take(runId: string): EventSessionRetry | undefined {
    const retry = this.retries.get(runId);
    this.retries.delete(runId);
    return retry;
  }

  /** Records a busy refusal. Returns "deadline" once the occurrence is older than the ceiling. */
  public refuse(run: CronRunRecord, previous: EventSessionRetry | undefined, now = Date.now()): "retry" | "deadline" {
    if (now - Date.parse(run.createdAt) >= EVENT_SESSION_RETRY_DEADLINE_MS) return "deadline";
    const attempts = (previous?.attempts ?? 0) + 1;
    const delay = Math.min(
      EVENT_SESSION_RETRY_INITIAL_DELAY_MS * 2 ** (attempts - 1),
      EVENT_SESSION_RETRY_MAX_DELAY_MS,
    );
    this.retries.set(run.runId, {
      firstRefusedAt: previous?.firstRefusedAt ?? now,
      attempts,
      nextAttemptAt: now + delay,
    });
    return "retry";
  }
}

/** Re-checks, before a retry, that the event and its canonical source still authorize this occurrence. */
export async function isEventOccurrenceSourceAvailable(
  storage: Parameters<typeof validateFollowThroughEventSource>[0],
  run: CronRunRecord,
  job: CronJobRecord,
  readEvent: (eventId: string) => Promise<HookRunRecord>,
): Promise<boolean> {
  const eventId = (run.actionSnapshot.eventSource as { eventId?: unknown } | undefined)?.eventId;
  if (typeof eventId !== "string") return false;
  try {
    return await validateFollowThroughEventSource(storage, job, await readEvent(eventId));
  } catch (error) {
    // A missing event or a deleted hook (its repository throws ValidationError) means the source is gone.
    if (error instanceof NotFoundError || error instanceof ValidationError) return false;
    throw error;
  }
}
