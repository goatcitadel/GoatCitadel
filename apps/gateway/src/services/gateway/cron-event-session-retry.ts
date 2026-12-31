import {
  NotFoundError,
  ValidationError,
  isInboundTriggerEventType,
  type CronEventSource,
  type CronJobRecord,
  type CronRunRecord,
  type HookRunRecord,
} from "@goatcitadel/contracts";
import { logger } from "@goatcitadel/gateway-core";
import { ChatAgentUnavailableError } from "../agent-runtime-resolver.js";
import { ScheduledChatProviderRouteError } from "../chat-feature-admission-service.js";
import { validateFollowThroughEventSource } from "../follow-through-event-runtime.js";
import { AgentTurnCronConfigurationError } from "./cron-agent-turn-support.js";

const log = logger.child("cron-event-session-retry");

/** First wait after a busy session refuses an event occurrence's child turn. */
export const EVENT_SESSION_RETRY_INITIAL_DELAY_MS = 5_000;
/** Longest wait between retries while the session stays busy. */
export const EVENT_SESSION_RETRY_MAX_DELAY_MS = 5 * 60_000;
/** Measured from the occurrence's durable admission time, so it holds across restarts. */
export const EVENT_SESSION_RETRY_DEADLINE_MS = 24 * 60 * 60_000;
export const EVENT_SESSION_BUSY_DEADLINE_MESSAGE = "The Chat session stayed busy, so this follow-up didn't run.";
export const EVENT_SOURCE_UNAVAILABLE_MESSAGE =
  "The event that woke this follow-up is no longer available, so this follow-up didn't run.";
/** Failure message when a non-busy error keeps an occurrence from starting until the deadline. */
export const eventRetryDeadlineMessage = (lastError: string) => `This follow-up kept failing to start: ${lastError}`;
/**
 * The only refusals that settle an event occurrence at once, because a later attempt fails the same way:
 * the session or a record it needs is gone, the scheduled provider route cannot be verified, the
 * chat's agent cannot be used, or the admitted action is misconfigured. A closed, archived or deleted source session fails the source
 * re-check that precedes every retry. Every other error (lease, stale, denied, busy or unknown) backs
 * off until the deadline.
 */
export const EVENT_RETRY_LASTING_REFUSALS = [
  NotFoundError,
  ScheduledChatProviderRouteError,
  ChatAgentUnavailableError,
  AgentTurnCronConfigurationError,
] as const;

export function isLastingEventRefusal(error: unknown): boolean {
  return EVENT_RETRY_LASTING_REFUSALS.some((refusal) => error instanceof refusal);
}

/** Why an attempt was deferred: a bounded, redacted message and a class used to spot a change of cause. */
export interface EventRetryDeferral {
  message: string;
  errorClass: string;
  busy: boolean;
}

export function describeDeferralClass(error: unknown): string {
  const name = error instanceof Error ? error.name || error.constructor.name : typeof error;
  const code = (error as { details?: { sessionMutationAdmissionCode?: unknown } } | undefined)?.details
    ?.sessionMutationAdmissionCode;
  return typeof code === "string" ? `${name}:${code}` : name;
}

interface EventSessionRetry {
  firstRefusedAt: number;
  attempts: number;
  nextAttemptAt: number;
  lastError: string;
  lastErrorClass: string;
}

/**
 * In-process retry schedule for event occurrences whose child turn could not start. An event
 * occurrence owns its only admission key, so it is retried rather than settled. Boot recovery
 * re-drives unmarked admitting runs.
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

  /** Keep a paused occurrence eligible for the next cadence without spending a retry. */
  public pause(runId: string, previous = this.retries.get(runId), now = Date.now()): void {
    this.retries.set(runId, {
      firstRefusedAt: previous?.firstRefusedAt ?? now,
      attempts: previous?.attempts ?? 0,
      nextAttemptAt: now + EVENT_SESSION_RETRY_INITIAL_DELAY_MS,
      lastError: previous?.lastError ?? "Inbound triggers are paused.",
      lastErrorClass: previous?.lastErrorClass ?? "trigger_paused",
    });
  }

  /**
   * Records a deferred attempt with its reason. Returns "deadline" once the occurrence is older than
   * the ceiling. Logs the first deferral and any change of cause at warn; busy refusals only at debug.
   */
  public refuse(
    run: CronRunRecord,
    previous: EventSessionRetry | undefined,
    deferral: EventRetryDeferral,
    now = Date.now(),
  ): "retry" | "deadline" {
    const fields = {
      runId: run.runId,
      jobId: run.jobId,
      attempts: (previous?.attempts ?? 0) + 1,
      errorClass: deferral.errorClass,
      error: deferral.message,
    };
    if (deferral.busy) log.debug("event follow-up deferred: Chat session busy", fields);
    else if (previous?.lastErrorClass !== deferral.errorClass) log.warn("event follow-up deferred", fields);
    if (now - Date.parse(run.createdAt) >= EVENT_SESSION_RETRY_DEADLINE_MS) return "deadline";
    const delay = Math.min(
      EVENT_SESSION_RETRY_INITIAL_DELAY_MS * 2 ** (fields.attempts - 1),
      EVENT_SESSION_RETRY_MAX_DELAY_MS,
    );
    this.retries.set(run.runId, {
      firstRefusedAt: previous?.firstRefusedAt ?? now,
      attempts: fields.attempts,
      nextAttemptAt: now + delay,
      lastError: deferral.message,
      lastErrorClass: deferral.errorClass,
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
  validateTrigger?: (source: CronEventSource, jobId: string, revision: number) => Promise<boolean>,
): Promise<boolean> {
  const source = run.actionSnapshot.eventSource;
  if (source && isInboundTriggerEventType(source.eventType)) {
    return (await validateTrigger?.(source, job.jobId, run.jobRevision)) ?? false;
  }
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
