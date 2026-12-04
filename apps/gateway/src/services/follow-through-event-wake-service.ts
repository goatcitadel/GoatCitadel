import { createHash } from "node:crypto";
import {
  canonicalJsonString,
  hasCurrentCronCreatorAuthority,
  type CronEventSource,
  type CronJobRecord,
  type CronRunRecord,
  type HookRunRecord,
} from "@goatcitadel/contracts";
import type { CronRunOptions, CronRunResult } from "./gateway/cron-automation-service.js";
export interface FollowThroughEventWakeInput extends CronEventSource {
  jobId: string;
  expectedRevision: number;
}
export interface FollowThroughEventWakeResult {
  runId?: string;
  disposition: "queued" | "duplicate" | "blocked";
  reason?: string;
  retryable?: boolean;
}
export type FollowThroughEventDeferral = "quiet_hours" | "session_busy";
export interface FollowThroughEventWakeDeps {
  readJob(jobId: string): Promise<CronJobRecord | undefined>;
  readEvent(eventId: string): Promise<HookRunRecord | undefined>;
  /** Checks the persisted hook registration, canonical delegation/step, root user turn and current private scope. */
  validateCanonicalSource(job: CronJobRecord, event: HookRunRecord): Promise<boolean>;
  isEnabled(): Promise<boolean>;
  /** Why the job must wait and retry later: quiet hours, or a source Chat session still holding its one active turn. */
  readDeferral(job: CronJobRecord): Promise<FollowThroughEventDeferral | undefined>;
  readAdmission(jobId: string, admissionKey: string): Promise<CronRunRecord | undefined>;
  runCronJobNow(jobId: string, options: CronRunOptions): Promise<CronRunResult>;
}
const payloadHash = (payload: unknown) => createHash("sha256").update(canonicalJsonString(payload)).digest("hex");
/** Admitted, but the session refused its child turn; the cron owner retries it, so the event is not consumed yet. */
const awaitingChild = (run: CronRunRecord) => run.status === "admitting" && !run.childDurableRunId;
const blocked = (reason: string, retryable = false): FollowThroughEventWakeResult => ({
  disposition: "blocked",
  reason,
  retryable,
});
/** Internal adapter only. Events can wake a reviewed job; they cannot choose its prompt, policy, grants or delivery. */
export class FollowThroughEventWakeService {
  public constructor(private readonly deps: FollowThroughEventWakeDeps) {}
  public async wakeFollowThroughJob(input: FollowThroughEventWakeInput): Promise<FollowThroughEventWakeResult> {
    const [job, event] = await Promise.all([this.deps.readJob(input.jobId), this.deps.readEvent(input.eventId)]);
    const config = job?.actionConfig?.agentTurn?.eventWake,
      creator = job?.actionConfig?.agentTurn?.createdBy;
    if (
      !job ||
      job.action !== "agent_turn" ||
      !job.enabled ||
      job.revision !== input.expectedRevision ||
      !config ||
      config.version !== 1 ||
      config.eventType !== input.eventType ||
      config.workspaceId !== input.workspaceId ||
      config.hookId !== input.sourceConnectionId ||
      config.sourceSessionId !== job.actionConfig?.agentTurn?.sessionId ||
      !hasCurrentCronCreatorAuthority(job) ||
      creator?.createdByJobId ||
      (creator?.depth ?? 0) > 0
    )
      return blocked("job_binding_changed");
    if (
      !event ||
      event.runId !== input.eventId ||
      event.hookId !== config.hookId ||
      event.workspaceId !== config.workspaceId ||
      event.trigger !== "subagent.end" ||
      event.mode !== "observe" ||
      event.status !== "completed" ||
      event.entityType !== "chat_subagent" ||
      !event.completedAt ||
      !Number.isFinite(Date.parse(event.completedAt)) ||
      !Number.isFinite(Date.parse(config.notBefore)) ||
      Date.parse(event.createdAt) < Date.parse(config.notBefore) ||
      !/^[a-f0-9]{64}$/u.test(input.payloadHash) ||
      payloadHash(event.requestPayload) !== input.payloadHash
    )
      return blocked("event_binding_changed");
    const eventSource: CronEventSource = {
        eventId: input.eventId,
        eventType: input.eventType,
        workspaceId: input.workspaceId,
        sourceConnectionId: input.sourceConnectionId,
        payloadHash: input.payloadHash,
      },
      admissionKey = `event:${input.eventId}`;
    const previous = await this.deps.readAdmission(job.jobId, admissionKey);
    const sameEvent = (run: CronRunRecord) =>
      canonicalJsonString(run.actionSnapshot.eventSource ?? null) === canonicalJsonString(eventSource);
    // An occurrence still waiting for its child turn is judged by its own admitted revision, so a later
    // edit does not read as a reused event; the owner runs it from its admitted snapshot.
    const pending = previous && awaitingChild(previous) && sameEvent(previous) ? previous : undefined;
    if (previous && !pending)
      return previous.jobRevision === input.expectedRevision && sameEvent(previous)
        ? { disposition: "duplicate", runId: previous.runId }
        : blocked("event_identity_reused");
    if (!(await this.deps.validateCanonicalSource(job, event))) return blocked("source_authority_unavailable");
    if (!(await this.deps.isEnabled())) return blocked("autonomy_disabled", true);
    const deferral = await this.deps.readDeferral(job);
    if (deferral) return blocked(deferral, true);
    const expectedRevision = pending?.jobRevision ?? input.expectedRevision;
    let result: CronRunResult;
    try {
      // For a pending occurrence the same key re-enters it through its owner, which honours its retry backoff.
      result = await this.deps.runCronJobNow(job.jobId, {
        expectedRevision,
        reason: "verified_event",
        admissionKey,
        scheduledFor: event.completedAt,
        eventSource,
      });
    } catch (error) {
      if (!pending) throw error;
      return blocked("occurrence_needs_recovery");
    }
    const admitted = await this.deps.readAdmission(job.jobId, admissionKey);
    if (!admitted || admitted.runId !== result.runId) return blocked("another_occurrence_active", true);
    if (admitted.jobRevision !== expectedRevision || !sameEvent(admitted)) return blocked("event_identity_reused");
    // Hold the cursor only while the owner is retrying; anything else is left to boot recovery.
    if (awaitingChild(admitted))
      return result.awaitingSessionRetry ? blocked("occurrence_pending", true) : blocked("occurrence_needs_recovery");
    return { disposition: "queued", runId: admitted.runId };
  }
}
