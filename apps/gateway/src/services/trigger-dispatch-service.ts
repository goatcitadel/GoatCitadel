import { randomUUID } from "node:crypto";
import {
  canonicalJsonString,
  ConflictError,
  hasCurrentCronCreatorAuthority,
  redactStructuredSecrets,
  TRIGGER_DAILY_RUN_CAP,
  TRIGGER_DISPATCH_PENDING,
  TRIGGER_FIELD_PATH_PATTERN,
  triggerEventType,
  type CronEventSource,
  type CronJobRecord,
  type CronRunRecord,
  isInboundTriggerEventType,
  type TriggerDeliveryRecord,
  type TriggerRecord,
} from "@goatcitadel/contracts";
import { logger } from "@goatcitadel/gateway-core";
import { DEFAULT_SESSION_AUTONOMY_PREFS, type AsyncStorage } from "@goatcitadel/storage";
import { startBackgroundInterval, trackBackgroundTask, type BackgroundIntervalHandle } from "./background-scheduler.js";
import { triggerFailureDiagnostic } from "./trigger-failure-diagnostic.js";
import { EvidenceEnvelopeService } from "./evidence-envelope-service.js";
import type { CronAutomationService } from "./gateway/cron-automation-service.js";
import { isWithinActiveHours } from "./gateway/commitment-sweep-service.js";

export { renderTriggeredCronPrompt } from "@goatcitadel/contracts";

const log = logger.child("trigger-dispatch");
const batchSize = 20;
const evidenceLimit = 64 * 1024;
const quoteLimit = 4096;

type Dependencies = {
  storage: AsyncStorage;
  cronAutomationService: Pick<CronAutomationService, "runCronJobNow">;
  isFeatureEnabled(flag: string): Promise<boolean>;
};
export type TriggerDispatchService = ReturnType<typeof createTriggerDispatchService>;
export type TriggerDeliveryAcceptor = TriggerDispatchService["accept"];

export function createTriggerDispatchService(deps: Dependencies, now: () => Date = () => new Date()) {
  const { storage, cronAutomationService } = deps;
  const { triggers, cronJobs, cronRuns, evidenceEnvelopes, sessionAutonomyPrefs, sessionMutationAdmissions } = storage;
  // Realtime notifications are intentionally outside receipt and evidence admission.
  const evidence = new EvidenceEnvelopeService({ storage });
  const tasks = new Set<Promise<void>>();
  let timer: BackgroundIntervalHandle | undefined;
  let closed = false;
  let after = "";

  const enabled = () => deps.isFeatureEnabled("inboundTriggersV1Enabled");
  return { accept, sweep, start, close, enabled };

  async function accept(
    trigger: TriggerRecord,
    eventId: string,
    payload: unknown,
    receivedAtMs: number,
    rejectionReason?: "gmail_message_too_large",
  ) {
    if (!(await enabled())) return { outcome: "not_found" as const };
    const receivedAt = new Date(receivedAtMs).toISOString();
    const bounded = redactStructuredSecrets(boundUntrustedJson(payload), { marker: "[redacted]" }).value;
    const serialized = canonicalJsonString(bounded);
    const quotedFields = selectReviewedFields(bounded, trigger.includeFields ?? []);
    return await storage.runImmediateTransaction(async () => {
      const job = await cronJobs.get(trigger.jobId);
      const approved = rejectionReason === undefined && matchesReviewedJob(trigger, job, receivedAt);
      const deliveryId = randomUUID();
      const receipt = await triggers.recordDelivery(
        {
          workspaceId: trigger.workspaceId,
          triggerId: trigger.triggerId,
          deliveryId,
          eventId,
          receivedAt,
          outcome: approved ? "accepted" : "rejected",
          reason: rejectionReason ?? (approved ? TRIGGER_DISPATCH_PENDING : "reviewed_job_unavailable"),
          evidenceArtifactId: deliveryId,
        },
        trigger.revision,
        trigger.kind,
        trigger.kind === "webhook" && !eventId.startsWith("operator test "),
      );
      if (receipt.outcome !== "inserted") return receipt;
      await evidence.createEnvelope({
        envelopeId: deliveryId,
        eventKind: "trigger_delivery",
        workspaceId: trigger.workspaceId,
        ...(approved ? { sessionId: job?.actionConfig?.agentTurn?.sessionId } : {}),
        createdAt: receivedAt,
        metadata: {
          trustLevel: "untrusted_external",
          triggerId: trigger.triggerId,
          triggerRevision: trigger.revision,
          eventType: triggerEventType(trigger.kind),
          jobId: trigger.jobId,
          jobRevision: job?.revision,
          ...(quotedFields ? { quotedFields } : {}),
          payload:
            Buffer.byteLength(serialized) <= evidenceLimit
              ? bounded
              : { excerpt: serialized.slice(0, 12_000), truncated: true },
        },
      });
      return receipt;
    });
  }

  async function sweep(): Promise<void> {
    if (
      closed ||
      !(await enabled()) ||
      !(await deps.isFeatureEnabled("scheduledChatTurnsV1Enabled")) ||
      !(await deps.isFeatureEnabled("durableKernelV1Enabled")) ||
      (await deps.isFeatureEnabled("autonomyV1Disabled"))
    )
      return;
    let pending = await triggers.listPendingDispatch(after, batchSize);
    if (!pending.length && after) {
      after = "";
      pending = await triggers.listPendingDispatch("", batchSize);
    }
    for (const delivery of pending) {
      if (closed || !(await enabled())) break;
      after = delivery.deliveryId;
      try {
        await dispatch(delivery);
      } catch (error) {
        log.warn("Trigger occurrence remains pending", {
          deliveryId: delivery.deliveryId,
          ...triggerFailureDiagnostic(error),
        });
      }
    }
    if (pending.length < batchSize) after = "";
  }

  async function dispatch(delivery: TriggerDeliveryRecord) {
    const artifact = delivery.evidenceArtifactId ? await evidenceEnvelopes.get(delivery.evidenceArtifactId) : undefined;
    const reject = (reason: string) => triggers.settlePendingDispatch(delivery.triggerId, delivery.deliveryId, reason);
    const workspaceId = artifact?.workspaceId;
    if (
      !workspaceId ||
      artifact.eventKind !== "trigger_delivery" ||
      artifact.metadata.triggerId !== delivery.triggerId
    ) {
      await reject("evidence_unavailable");
      return;
    }
    const trigger = await triggers.get({ workspaceId, triggerId: delivery.triggerId });
    const job = trigger ? await cronJobs.get(trigger.jobId) : undefined;
    if (
      !trigger?.enabled ||
      !job ||
      !matchesReviewedJob(trigger, job, delivery.receivedAt) ||
      artifact.metadata.triggerRevision !== trigger.revision ||
      artifact.metadata.jobRevision !== job.revision
    ) {
      await reject("reviewed_job_changed");
      return;
    }
    if (job.endAt && Date.parse(job.endAt) < now().getTime()) {
      await reject("reviewed_job_ended");
      return;
    }

    const source: CronEventSource = {
      eventId: delivery.deliveryId,
      eventType: triggerEventType(trigger.kind),
      workspaceId,
      sourceConnectionId: trigger.triggerId,
      payloadHash: artifact.payloadHash,
      evidenceArtifactId: artifact.envelopeId,
      triggerRevision: trigger.revision,
      ...(typeof artifact.metadata.quotedFields === "string" ? { quotedFields: artifact.metadata.quotedFields } : {}),
    };
    const admissionKey = "event:" + delivery.deliveryId;
    if (!(await triggers.validateCronDispatchSource(source, job.jobId, job.revision))) {
      await reject("evidence_binding_changed");
      return;
    }
    if (!(await cronRuns.getByAdmission(job.jobId, admissionKey))) {
      const config = job.actionConfig!.agentTurn!.eventWake!;
      const prefs = await sessionAutonomyPrefs.get(config.sourceSessionId);
      const hours = prefs?.activeHours ?? DEFAULT_SESSION_AUTONOMY_PREFS.activeHours;
      if (!isWithinActiveHours(now(), { startHour: hours.start, endHour: hours.end, tz: hours.tz ?? config.timezone }))
        return;
      const active = await sessionMutationAdmissions.listActive(workspaceId, config.sourceSessionId);
      if (active.some((item) => item.admissionKind === "turn_write")) return;
      try {
        await cronAutomationService.runCronJobNow(job.jobId, {
          expectedRevision: job.revision,
          reason: "verified_event",
          admissionKey,
          scheduledFor: delivery.receivedAt,
          eventSource: source,
        });
      } catch (error) {
        if (
          error instanceof ConflictError &&
          (error.details as { reason?: unknown })?.reason === TRIGGER_DAILY_RUN_CAP
        ) {
          return;
        }
        throw error;
      }
    }
    const admitted = await cronRuns.getByAdmission(job.jobId, admissionKey);
    if (admitted && canonicalJsonString(admitted.actionSnapshot.eventSource) === canonicalJsonString(source)) {
      await triggers.settlePendingDispatch(delivery.triggerId, delivery.deliveryId);
    }
  }

  function start() {
    if (timer || closed) return;
    timer = startBackgroundInterval({
      label: "Trigger dispatch",
      intervalMs: 5_000,
      bootDelayMs: 1_000,
      isClosing: () => closed,
      registerInflight: (task) => trackBackgroundTask(tasks, task),
      task: sweep,
      onError: (error) => log.warn("Trigger dispatch sweep failed", triggerFailureDiagnostic(error)),
    });
  }

  async function close() {
    closed = true;
    timer?.stop();
    await Promise.allSettled(tasks);
  }
}

export async function assertTriggerOccurrenceEvidence(
  host: { storage: Partial<Pick<AsyncStorage, "triggers">> },
  run: CronRunRecord,
): Promise<void> {
  const source = run.actionSnapshot.eventSource;
  if (
    source &&
    isInboundTriggerEventType(source.eventType) &&
    !(await host.storage.triggers?.validateCronDispatchSource(source, run.jobId, run.jobRevision))
  ) {
    throw new ConflictError({ message: "Scheduled trigger evidence no longer matches the reviewed occurrence." });
  }
}

function matchesReviewedJob(trigger: TriggerRecord, job: CronJobRecord | undefined, receivedAt: string): boolean {
  const config = job?.actionConfig?.agentTurn;
  const source = config?.eventWake;
  return Boolean(
    job?.enabled &&
    job.action === "agent_turn" &&
    hasCurrentCronCreatorAuthority(job) &&
    config?.workspaceId === trigger.workspaceId &&
    config.sessionId &&
    !config.oneShot &&
    !config.commitment &&
    !config.inertInboxFallback &&
    !config.createdBy?.createdByJobId &&
    (config.createdBy?.depth ?? 0) === 0 &&
    source?.version === 1 &&
    source.workspaceId === trigger.workspaceId &&
    source.hookId === trigger.triggerId &&
    source.eventType === triggerEventType(trigger.kind) &&
    source.sourceSessionId === config.sessionId &&
    Date.parse(receivedAt) >= Date.parse(source.notBefore),
  );
}

function boundUntrustedJson(value: unknown, depth = 0, budget = { nodes: 512 }): unknown {
  if (depth > 12 || --budget.nodes < 0) return "[truncated]";
  if (typeof value === "string") return value.slice(0, 24_000);
  if (value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)))
    return value;
  if (Array.isArray(value)) return value.slice(0, 64).map((entry) => boundUntrustedJson(entry, depth + 1, budget));
  if (!value || typeof value !== "object") return null;
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, 64)
      .filter(([key]) => key.length <= 200 && !["__proto__", "constructor", "prototype"].includes(key))
      .map(([key, entry]) => [key, boundUntrustedJson(entry, depth + 1, budget)]),
  );
}

function selectReviewedFields(payload: unknown, paths: readonly string[]): string | undefined {
  const entries: Array<[string, unknown]> = [];
  for (const path of paths.slice(0, 20)) {
    if (path.length > 200) continue;
    const segments = TRIGGER_FIELD_PATH_PATTERN.test(path)
      ? path.split(".")
      : /^\$(?:\.[\w-]+|\[\d+\])+$/u.test(path)
        ? (path.slice(1).match(/[\w-]+/gu) ?? [])
        : [];
    if (!segments.length) continue;
    let value = payload;
    for (const segment of segments) {
      value =
        value && typeof value === "object" && Object.hasOwn(value, segment)
          ? (value as Record<string, unknown>)[segment]
          : undefined;
    }
    if (value === undefined) continue;
    const next: [string, unknown] = [path, value];
    if (Buffer.byteLength(canonicalJsonString(Object.fromEntries([...entries, next]))) <= quoteLimit)
      entries.push(next);
  }
  return entries.length ? canonicalJsonString(Object.fromEntries(entries)) : undefined;
}
