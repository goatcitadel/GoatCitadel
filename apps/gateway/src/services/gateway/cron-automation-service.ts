/* eslint-disable max-lines -- Cron automation keeps scheduling, run lookup, failure metadata, and operator actions co-located while gateway ownership is still centralized. */
import { observeActiveCronAgentRun, reconcileCompletedCronChannelDelivery } from "./cron-channel-reconciliation.js";
import { resolveCronAgentWorkspaceScope } from "./cron-agent-workspace-scope.js";
import { requireClaimedCommitmentOccurrence } from "../scheduled-cron-storage-guards.js";
import { ScheduledChatProviderRouteError } from "../chat-feature-admission-service.js";
import { createHash, randomUUID } from "node:crypto";
import {
  CRON_DUE_WINDOW_MS,
  ConflictError,
  canReadCitadel,
  isCronRunTerminalStatus,
  isInboundTriggerEventType,
  NotFoundError,
  PolicyViolationError,
  redactSecretText,
  type CitadelAccessScope,
  type CronJobRecord,
  type CronReviewItem,
  type CronRunDiff,
  type CronRunExecutionToken,
  type CronRunRecord,
  type CronRunTerminalStatus,
  type DurableRunRecord,
  type CronWatchdogCheckId,
  type CronWatchdogRunResult,
} from "@goatcitadel/contracts";
import type { EvidenceEnvelopeCreateRequest } from "../evidence-envelope-service.js";
import type { CronSpecMutationOwner } from "../cron-config-generation-owner.js";
import type { AsyncStorage as Storage, CronJobRuntimeTelemetryPatch } from "@goatcitadel/storage";
import {
  SharedHostAdmissionClosedError,
  type SharedHostLifecycleAdmissionPort,
} from "../shared-host-lifecycle-service.js";
import {
  CronEventSessionRetries,
  describeDeferralClass,
  EVENT_SESSION_BUSY_DEADLINE_MESSAGE,
  EVENT_SOURCE_UNAVAILABLE_MESSAGE,
  eventRetryDeadlineMessage,
  isEventOccurrenceSourceAvailable,
  isLastingEventRefusal,
} from "./cron-event-session-retry.js";
import { buildCronChatAdmissionIdentity } from "../scheduled-chat-authority.js";
import {
  type AgentTurnCronRunHandler,
  isAgentTurnSessionBusyConflict,
  normalizeAgentTurnCronActionConfig,
  runAgentTurnCronJob,
} from "./cron-agent-turn-support.js";
import {
  cronTaskDestinationWorkspaceId,
  normalizeCronJobCitadelId,
  resolveCronJobCitadelScope,
  type CronCitadelReader,
} from "./cron-citadel-scope.js";
import { withProjectedNextRun, withTaskDestination } from "./cron-next-run-projection.js";
import { normalizeNoAgentCronActionConfig, runNoAgentCronJob } from "./cron-no-agent-support.js";
import {
  COST_REPORT_HOURLY_JOB_ID,
  IMPROVEMENT_WEEKLY_JOB_ID,
  MEMORY_CONSOLIDATION_WEEKLY_JOB_ID,
  MEMORY_FLUSH_DAILY_JOB_ID,
  PRIVATE_BETA_BACKUP_JOB_ID,
  UPDATE_REVIEW_DAILY_JOB_ID,
} from "./cron-job-ids.js";

export {
  COST_REPORT_HOURLY_JOB_ID,
  IMPROVEMENT_WEEKLY_JOB_ID,
  MEMORY_CONSOLIDATION_WEEKLY_JOB_ID,
  MEMORY_FLUSH_DAILY_JOB_ID,
  PRIVATE_BETA_BACKUP_JOB_ID,
  UPDATE_REVIEW_DAILY_JOB_ID,
} from "./cron-job-ids.js";

interface CronReviewRow {
  item_id: string;
  job_id: string;
  run_id: string;
  severity: CronReviewItem["severity"];
  status: CronReviewItem["status"];
  summary_json: string;
  diff_json: string | null;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
}

export interface CronRunSnapshot {
  runId: string;
  jobId: string;
  status: "ok" | "failed" | "skipped" | "unknown";
  /** Present only for a retained canonical occurrence; legacy telemetry cannot supply it. */
  canonical?: Pick<
    CronRunRecord,
    | "runId"
    | "jobId"
    | "trigger"
    | "scheduledFor"
    | "jobRevision"
    | "executionGeneration"
    | "status"
    | "phase"
    | "childSessionId"
    | "childTurnId"
    | "childDurableRunId"
    | "deliveryRunId"
  >;
  finishedAt?: string;
  output?: string;
  childDurableRunId?: string;
  childDurableStatus?: string;
  childTurnId?: string;
  profilePosture?: string;
  /** Signed evidence envelope for this run (present when cronEvidenceV1Enabled). */
  evidenceEnvelopeId?: string;
  failure?: CronJobRecord["lastFailure"];
  failureCount?: number;
  backoffUntil?: string;
}

interface CronRunDiffRow {
  diff_id: string;
  run_id: string;
  previous_run_id: string | null;
  diff_json: string;
  created_at: string;
}

const PROTECTED_BUILTIN_CRON_JOB_IDS = new Set([
  IMPROVEMENT_WEEKLY_JOB_ID,
  PRIVATE_BETA_BACKUP_JOB_ID,
  MEMORY_FLUSH_DAILY_JOB_ID,
  MEMORY_CONSOLIDATION_WEEKLY_JOB_ID,
  COST_REPORT_HOURLY_JOB_ID,
  UPDATE_REVIEW_DAILY_JOB_ID,
]);

const CRON_FAILURE_MESSAGE_MAX_LENGTH = 500;
const CRON_BACKOFF_BASE_MS = 60_000;
const CRON_BACKOFF_MAX_MS = 60 * 60_000;

export interface CronRunOptions {
  expectedRevision?: number;
  expectedExecutionGeneration?: number;
  operatorAction?: import("@goatcitadel/contracts").CronOperatorAction;
  force?: boolean;
  reason?: string;
  /** Stable occurrence timestamp supplied by the due scheduler. */
  scheduledFor?: string;
  /** Optional caller-owned idempotency key for this occurrence. */
  admissionKey?: string;
  eventSource?: import("@goatcitadel/contracts").CronEventSource;
}

export interface CronRunResult {
  jobId: string;
  runId: string;
  status: "ok" | "pending";
  force?: boolean;
  childDurableRunId?: string;
  childDurableStatus?: string;
  childTurnId?: string;
  profilePosture?: string;
  /** Present when the handler ran but reported it did no work (e.g. a flag-gated system job). */
  skipReason?: string;
  /** An event occurrence admitted but waiting, with backoff, for its busy Chat session. */
  awaitingSessionRetry?: boolean;
}

/**
 * What a system cron handler actually did. `void` counts as `completed` for
 * handlers without a skip path. A `skipped` outcome settles the run cleanly
 * (no failure backoff) but records `result: "skipped"` wherever the run is
 * surfaced, so Ops never reports work that did not happen. A `completed`
 * outcome with `partial` did some work before being stopped; it is recorded
 * as `result: "partial"` with its reason rather than as a full success.
 */
export type CronSystemHandlerOutcome =
  | { status: "completed"; summary?: Record<string, unknown>; partial?: { reason: string } }
  | { status: "skipped"; reason: string; detail?: Record<string, unknown> };

/** Why an inline cron run happened, as recorded in review items. */
export type CronRunTrigger = "scheduled_run" | "manual_run" | "force_run";

/** Passed to system handlers, whose schedulers always run forced and cannot tell a sweep from Run now. */
export interface CronSystemRunContext {
  trigger: CronRunTrigger;
}

export interface CronDueRunItem {
  jobId: string;
  status: "ran" | "pending" | "settled" | "failed" | "backoff";
  runId?: string;
  error?: string;
  failureCount?: number;
  backoffUntil?: string;
}

export interface CronDueRunSummary {
  checkedAt: string;
  dueCount: number;
  ranCount: number;
  settledCount: number;
  pendingCount: number;
  failedCount: number;
  backoffCount: number;
  items: CronDueRunItem[];
}

export interface CronSettlementRecoverySummary {
  checkedAt: string;
  checkedCount: number;
  launchedCount: number;
  advancedCount: number;
  settledCount: number;
  reconciliationCount: number;
  staleCount: number;
  errors: Array<{ runId: string; error: string }>;
}

export interface CronAutomationServiceDeps {
  storage: Storage;
  specOwner: CronSpecMutationOwner;
  publishRealtime: (eventType: string, source: string, payload?: Record<string, unknown>) => Promise<unknown>;
  requireFeatureEnabled: (flag: "cronReviewQueueV1Enabled") => Promise<void>;
  isFeatureEnabled: (
    flag: "cronReviewQueueV1Enabled" | "cronEvidenceV1Enabled" | "inboundTriggersV1Enabled",
  ) => Promise<boolean>;
  /**
   * Records a signed evidence envelope for a completed/failed cron run.
   * Optional and best-effort: envelope failure must never fail the run
   * (the gateway wiring wraps createEnvelope in a diagnostic try/catch).
   */
  recordEvidenceEnvelope?: (input: EvidenceEnvelopeCreateRequest) => Promise<{ envelopeId: string } | undefined>;
  sharedHostLifecycle?: SharedHostLifecycleAdmissionPort;
  runHandlers: {
    task: (
      job: CronJobRecord,
      context?: { contextFrom?: string; contextOutput?: string },
      scope?: { workspaceId?: string },
    ) => Promise<{ taskId?: string } | void>;
    improvement: (context?: CronSystemRunContext) => Promise<CronSystemHandlerOutcome | void>;
    backup: (context?: CronSystemRunContext) => Promise<CronSystemHandlerOutcome | void>;
    memoryFlush: (context?: CronSystemRunContext) => Promise<CronSystemHandlerOutcome | void>;
    memoryConsolidation: (context?: CronSystemRunContext) => Promise<CronSystemHandlerOutcome | void>;
    costReport: (context?: CronSystemRunContext) => Promise<CronSystemHandlerOutcome | void>;
    updateReview: (context?: CronSystemRunContext) => Promise<CronSystemHandlerOutcome | void>;
    curator: (context?: CronSystemRunContext) => Promise<CronSystemHandlerOutcome | void>;
    watchdog: (job: CronJobRecord) => Promise<CronWatchdogRunResult>;
    noAgent: (input: {
      command: string;
      args?: string[];
      workdir?: string;
      timeoutMs?: number;
    }) => Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean }>;
    agentTurn: AgentTurnCronRunHandler;
  };
}

export class CronAutomationService {
  private readonly agentTurnAdmissionsInFlight = new Map<string, Promise<CronRunResult>>();
  /** Event occurrences whose child turn admission found the session busy; retried with backoff. */
  private readonly eventSessionRetries = new CronEventSessionRetries();

  public constructor(private readonly deps: CronAutomationServiceDeps) {}

  private citadelReader(): CronCitadelReader {
    return this.deps.storage.citadels;
  }

  /**
   * Lists cron jobs. With a `citadel` request the listing is Watchtower scope-checked: the
   * access scope is built here, on the server (only the local operator access class may read
   * every citadel; any other caller gets an empty readable set) and never from request input.
   * Throws `PolicyViolationError` when outside scope (checked first, so an unreadable citadel's
   * existence is not disclosed) and `NotFoundError` for an unknown citadel the caller may read.
   */
  public async listCronJobs(citadel?: {
    citadelId: string;
    accessClass: string | undefined;
  }): Promise<CronJobRecord[]> {
    const { citadels, cronJobs } = this.deps.storage;
    if (!citadel) {
      return await this.projectCronJobs(await cronJobs.list());
    }
    const scope: CitadelAccessScope = {
      citadelId: citadel.citadelId,
      readableCitadelIds: citadel.accessClass === "operator" ? "all" : [],
    };
    // Scope first: a caller who may not read the citadel learns nothing about whether it exists.
    if (!canReadCitadel(scope)) {
      throw new PolicyViolationError({
        message: `Citadel ${citadel.citadelId} is outside your Watchtower access scope.`,
      });
    }
    if (!(await citadels.getCitadel(citadel.citadelId))) {
      throw new NotFoundError(`Citadel ${citadel.citadelId} not found.`);
    }
    return await this.projectCronJobs(await cronJobs.listByCitadel(scope));
  }

  /** Read-only list projections: a next run worked out from the schedule and a Task schedule's current destination. */
  private async projectCronJobs(jobs: CronJobRecord[]): Promise<CronJobRecord[]> {
    const now = new Date();
    const reader = this.citadelReader();
    return await Promise.all(
      jobs.map(async (job) => {
        const occurred = await this.findOneShotOccurrence(job);
        const projected = occurred
          ? { ...job, nextRunAt: undefined, nextRunProjected: undefined }
          : withProjectedNextRun(job, now, computeNextCronJobRunAt);
        return withTaskDestination(projected, async (target) =>
          cronTaskDestinationWorkspaceId(await resolveCronJobCitadelScope(reader, target)),
        );
      }),
    );
  }

  private async findOneShotOccurrence(job: CronJobRecord): Promise<CronRunRecord | undefined> {
    const once = job.actionConfig?.agentTurn?.oneShot;
    return once ? await this.deps.storage.cronRuns.getByAdmission(job.jobId, `one-shot:${once.at}`) : undefined;
  }

  /** One job as an operator reads it: the stored record plus the same read-only projections as the list. */
  public async getCronJobView(jobId: string): Promise<CronJobRecord> {
    const [job] = await this.projectCronJobs([await this.getCronJob(jobId)]);
    return job!;
  }

  public async getCronJob(jobId: string): Promise<CronJobRecord> {
    const normalizedJobId = normalizeCronJobId(jobId);
    const job = await this.deps.storage.cronJobs.get(normalizedJobId);
    if (!job) {
      throw new Error(`Cron job not found: ${normalizedJobId}`);
    }
    return job;
  }

  public async createCronJob(
    input: {
      jobId: string;
      name: string;
      action?: CronJobRecord["action"];
      description?: string;
      schedule: string;
      enabled?: boolean;
      endAt?: string;
      actionConfig?: unknown;
      workdir?: string;
      contextFrom?: string;
      citadelId?: string;
    },
    creatorAuthority?: import("@goatcitadel/contracts").CronJobCreatorAuthorityInput,
  ): Promise<CronJobRecord> {
    const jobId = normalizeCronJobId(input.jobId);
    if (await this.deps.storage.cronJobs.get(jobId)) {
      throw new Error(`Cron job already exists: ${jobId}`);
    }
    const action = normalizeCronJobAction(input.action);
    const job: CronJobRecord = {
      jobId,
      revision: 1,
      name: normalizeCronJobName(input.name),
      action,
      actionConfig: normalizeCronJobActionConfig(input.actionConfig, action),
      description: normalizeCronJobDescription(input.description),
      schedule: normalizeCronSchedule(input.schedule),
      enabled: input.enabled ?? true,
      endAt: normalizeCronEndAt(input.endAt),
      lastRunAt: undefined,
      nextRunAt: undefined,
      workdir: normalizeCronWorkdir(input.workdir),
      contextFrom: normalizeCronContextFrom(input.contextFrom),
    };
    const citadelId = await normalizeCronJobCitadelId(this.citadelReader(), input.citadelId);
    if (citadelId) {
      job.citadelId = citadelId;
    }
    if (isScheduledCronAction(job.action)) {
      job.nextRunAt = computeNextCronJobRunAt(job, new Date());
    }
    const saved = await this.deps.specOwner.createSpec(
      job,
      {
        nextRunAt: job.nextRunAt ?? null,
      },
      job.action === "agent_turn" && job.actionConfig?.agentTurn?.createdBy?.permissionProfileId
        ? creatorAuthority
        : undefined,
    );
    await this.deps.publishRealtime("system", "cron", {
      type: "cron_job_created",
      jobId: saved.jobId,
      name: saved.name,
      action: saved.action,
      schedule: saved.schedule,
      enabled: saved.enabled,
    });
    return saved;
  }

  public async updateCronJob(
    jobId: string,
    input: {
      name?: string;
      action?: CronJobRecord["action"];
      description?: string;
      schedule?: string;
      enabled?: boolean;
      endAt?: string | null;
      actionConfig?: unknown;
      workdir?: string | null;
      contextFrom?: string | null;
      /** null or blank clears the scope (a global job). */
      citadelId?: string | null;
    },
    expectedRevision: number,
    creatorAuthority?: import("@goatcitadel/contracts").CronJobCreatorAuthorityInput,
  ): Promise<CronJobRecord> {
    const current = await this.getCronJob(jobId);
    const action = input.action !== undefined ? normalizeCronJobAction(input.action) : current.action;
    const updated: CronJobRecord = {
      ...current,
      name: input.name !== undefined ? normalizeCronJobName(input.name) : current.name,
      action,
      actionConfig:
        input.actionConfig !== undefined
          ? normalizeCronJobActionConfig(input.actionConfig, action)
          : action === current.action
            ? current.actionConfig
            : undefined,
      description:
        input.description !== undefined ? normalizeCronJobDescription(input.description) : current.description,
      schedule: input.schedule !== undefined ? normalizeCronSchedule(input.schedule) : current.schedule,
      enabled: input.enabled ?? current.enabled,
      endAt: input.endAt !== undefined ? normalizeCronEndAt(input.endAt) : current.endAt,
      workdir: input.workdir !== undefined ? normalizeCronWorkdir(input.workdir) : current.workdir,
      contextFrom: input.contextFrom !== undefined ? normalizeCronContextFrom(input.contextFrom) : current.contextFrom,
      citadelId:
        input.citadelId !== undefined
          ? await normalizeCronJobCitadelId(this.citadelReader(), input.citadelId)
          : current.citadelId,
    };
    if (isScheduledCronAction(updated.action)) {
      updated.nextRunAt = computeNextCronJobRunAt(updated, new Date());
    }
    const saved = await this.deps.specOwner.updateSpec(
      updated,
      expectedRevision,
      {
        nextRunAt: updated.nextRunAt ?? null,
      },
      input.actionConfig !== undefined &&
        updated.action === "agent_turn" &&
        updated.actionConfig?.agentTurn?.createdBy?.permissionProfileId
        ? creatorAuthority
        : undefined,
    );
    await this.deps.publishRealtime("system", "cron", {
      type: "cron_job_updated",
      jobId: saved.jobId,
      name: saved.name,
      action: saved.action,
      schedule: saved.schedule,
      enabled: saved.enabled,
    });
    return saved;
  }

  public async setCronJobEnabled(jobId: string, enabled: boolean, expectedRevision: number): Promise<CronJobRecord> {
    return await this.updateCronJob(jobId, { enabled }, expectedRevision);
  }

  public async deleteCronJob(jobId: string, expectedRevision: number): Promise<{ deleted: boolean; jobId: string }> {
    const normalizedJobId = normalizeCronJobId(jobId);
    if (PROTECTED_BUILTIN_CRON_JOB_IDS.has(normalizedJobId)) {
      throw new Error(`System cron job cannot be deleted: ${normalizedJobId}`);
    }
    const deleted = await this.deps.specOwner.deleteSpec(normalizedJobId, expectedRevision);
    if (deleted) {
      await this.deps.publishRealtime("system", "cron", {
        type: "cron_job_deleted",
        jobId: normalizedJobId,
      });
    }
    return {
      deleted,
      jobId: normalizedJobId,
    };
  }

  public async runCronJobNow(jobId: string, options: CronRunOptions = {}): Promise<CronRunResult> {
    const normalizedJobId = normalizeCronJobId(jobId);
    const job = await this.getCronJob(normalizedJobId);
    const force = options.force === true;
    if (!force && !job.enabled) {
      throw new Error(`Cron job is paused: ${normalizedJobId}`);
    }
    if (!force && job.endAt && Date.parse(job.endAt) < Date.now()) {
      throw new Error(`Cron job has ended: ${normalizedJobId}`);
    }
    if (!force && isCronJobBackedOff(job, new Date())) {
      throw new Error(`Cron job is in backoff until ${job.backoffUntil}: ${normalizedJobId}`);
    }
    // Citadel scope is enforced for every trigger (due sweep, manual, forced): a job whose
    // citadel is gone or archived is refused rather than run as a global job.
    const citadelScope = await resolveCronAgentWorkspaceScope(
      this.deps.storage,
      job,
      await resolveCronJobCitadelScope(this.citadelReader(), job),
    );
    const lifecycleAdmission = this.deps.sharedHostLifecycle?.tryReserve(
      "cron",
      `cron:${normalizedJobId}:${options.admissionKey?.trim() || randomUUID()}`,
    );
    if (lifecycleAdmission && !lifecycleAdmission.admitted) {
      throw new SharedHostAdmissionClosedError(lifecycleAdmission.state, lifecycleAdmission.reason);
    }
    try {
      if (job.action === "agent_turn") {
        return await this.runCanonicalAgentTurnCronJob(job, options);
      }
      const canonical = await this.beginCanonicalInlineCronRun(job, options);
      if (canonical.outcome === "existing") return canonical.result;
      const { runId, token } = canonical;
      let runSummary: Record<string, unknown> = { result: "ok" };
      let watchdogReviewRecorded = false;
      try {
        if (job.action === "task") {
          const context = await this.resolveCronJobContext(job);
          const taskResult = await this.deps.runHandlers.task(job, context, {
            workspaceId: cronTaskDestinationWorkspaceId(citadelScope),
          });
          const finishedAt = new Date().toISOString();
          const saved = await this.recordCronRunSuccess(job, runId, finishedAt, { slot: dueSlot(options) });
          runSummary = {
            ...runSummary,
            action: job.action,
            taskId: taskResult?.taskId,
            nextRunAt: saved.nextRunAt,
            contextFrom: context?.contextFrom,
            force,
            reason: options.reason,
          };
          await this.deps.publishRealtime("cron_job_run", "cron", {
            type: "scheduled_task_created",
            jobId: saved.jobId,
            taskId: taskResult?.taskId,
            name: saved.name,
            contextFrom: context?.contextFrom,
            force,
          });
        } else if (job.action === "watchdog") {
          const watchdogResult = await this.deps.runHandlers.watchdog(job);
          const finishedAt = new Date().toISOString();
          const saved = await this.recordCronRunSuccess(job, runId, finishedAt);
          runSummary = {
            ...runSummary,
            action: job.action,
            watchdogStatus: watchdogResult.status,
            checkId: watchdogResult.checkId,
            summary: watchdogResult.summary,
            nextRunAt: saved.nextRunAt,
            force,
            reason: options.reason,
          };
          if (watchdogResult.status !== "ok") {
            await this.deps.publishRealtime("cron_job_run", "cron", {
              type: "watchdog_check_attention_required",
              jobId: saved.jobId,
              name: saved.name,
              checkId: watchdogResult.checkId,
              status: watchdogResult.status,
              summary: watchdogResult.summary,
              force,
            });
            if (
              (await this.deps.isFeatureEnabled("cronReviewQueueV1Enabled")) &&
              shouldRecordWatchdogReview(job, watchdogResult)
            ) {
              await this.recordCronReviewItem({
                jobId: normalizedJobId,
                runId,
                severity: watchdogResult.status === "error" ? "high" : "medium",
                status: "open",
                summary: {
                  trigger: "watchdog",
                  checkId: watchdogResult.checkId,
                  status: watchdogResult.status,
                  summary: watchdogResult.summary,
                  notifyHomeChannel: watchdogResult.notifyHomeChannel,
                  ...(watchdogResult.details ? { details: watchdogResult.details } : {}),
                },
                diff: {
                  type: "watchdog",
                  changed: false,
                },
              });
              watchdogReviewRecorded = true;
            }
          }
        } else if (isSystemHandlerAction(job.action)) {
          const outcome = await this.deps.runHandlers[SYSTEM_HANDLER_BY_ACTION[job.action]]({
            trigger: cronRunTrigger(force, options.reason),
          });
          const finishedAt = new Date().toISOString();
          const outputSummary = summarizeSystemHandlerOutcome(outcome, job.action, force, options.reason);
          // Written on every path so a later run never inherits a stale skip or partial output.
          const saved = await this.recordCronRunSuccess(job, runId, finishedAt, {
            lastRunOutput: JSON.stringify(outputSummary),
            lastRunStatus: outcome?.status === "skipped" ? "skipped" : "ok",
          });
          runSummary = { ...outputSummary, nextRunAt: saved.nextRunAt };
        } else if (job.action === "no_agent") {
          runSummary = await runNoAgentCronJob({
            job,
            normalizedJobId,
            runId,
            runHandler: this.deps.runHandlers.noAgent,
            mergeCronJobRuntimeTelemetry: async (runtimeJobId, patch, updatedAt) =>
              await this.deps.storage.cronJobs.mergeRuntimeTelemetry(runtimeJobId, patch, updatedAt),
            publishRealtime: this.deps.publishRealtime,
            nextRunAfterFinishPatch: async (finishedAt) =>
              await this.nextRunAfterFinishPatch(job, finishedAt, dueSlot(options)),
          });
          runSummary = { ...runSummary, force, reason: options.reason };
        } else {
          throw new Error(`Cron job has no runnable handler: ${normalizedJobId}`);
        }
        if (
          (await this.deps.isFeatureEnabled("cronReviewQueueV1Enabled")) &&
          job.action !== "watchdog" &&
          !watchdogReviewRecorded
        ) {
          const warning = readCronReviewWarning(runSummary);
          if (warning) {
            await this.recordCronReviewItem({
              jobId: normalizedJobId,
              runId,
              severity: "medium",
              status: "open",
              summary: {
                trigger: "agent_turn_profile_warning",
                ...runSummary,
                warning,
              },
              diff: { type: "agent_turn_profile_warning", changed: false },
            });
            watchdogReviewRecorded = true;
          }
        }
        if (
          (await this.deps.isFeatureEnabled("cronReviewQueueV1Enabled")) &&
          job.action !== "watchdog" &&
          !watchdogReviewRecorded
        ) {
          const trigger = cronRunTrigger(force, options.reason);
          await this.recordCronReviewItem({
            jobId: normalizedJobId,
            runId,
            severity: "low",
            status: "resolved",
            summary: {
              trigger,
              ...runSummary,
            },
            diff: { type: trigger === "scheduled_run" ? "scheduled_run" : "manual_run", changed: false },
          });
        }
        const evidenceEnvelopeId = await this.finalizeCronRunEvidenceOnSuccess(normalizedJobId, runId, runSummary);
        const skipReason = runSummary.result === "skipped" ? readString(runSummary.skipReason) : undefined;
        const terminal = await this.deps.storage.cronRuns.terminalize(token, {
          status: "completed",
          outcome: canonicalCronOutcomeFromRunSummary(runSummary, job.action),
          ...(evidenceEnvelopeId ? { evidenceEnvelopeId } : {}),
        });
        if (!terminal) throw new Error(`Canonical cron run ${runId} lost ownership before success settlement.`);
        const childRun = await this.resolveCronChildRunSummary(runSummary);
        return {
          jobId: normalizedJobId,
          runId,
          status: "ok",
          ...(force ? { force: true } : {}),
          ...(skipReason ? { skipReason } : {}),
          ...childRun,
        };
      } catch (error) {
        const latest = (await this.deps.storage.cronJobs.get(normalizedJobId)) ?? job;
        const failed = await this.recordCronRunFailure(latest, job, runId, error, new Date(), options);
        const evidenceEnvelopeId =
          typeof failed.lastRunEvidenceEnvelopeId === "string" ? failed.lastRunEvidenceEnvelopeId : undefined;
        const settled = await this.deps.storage.cronRuns.terminalize(token, {
          status: "failed",
          failure: { message: normalizeCronFailureMessage(error) },
          ...(evidenceEnvelopeId ? { evidenceEnvelopeId } : {}),
        });
        if (!settled) {
          throw new Error(`Canonical cron run ${runId} lost ownership before failure settlement.`, { cause: error });
        }
        throw error;
      }
    } finally {
      if (lifecycleAdmission?.admitted) lifecycleAdmission.reservation.release();
    }
  }

  /** Internal maintenance entry: only resume an occurrence already atomically claimed by its commitment owner. */
  public async processCommitmentOccurrence(runId: string): Promise<CronRunResult> {
    const run = await requireClaimedCommitmentOccurrence(this.deps, runId);
    return await this.processCanonicalAgentTurnCronRun(run);
  }

  private async beginCanonicalInlineCronRun(
    job: CronJobRecord,
    options: CronRunOptions,
  ): Promise<
    | { outcome: "admitted"; runId: string; token: CronRunExecutionToken }
    | { outcome: "existing"; result: CronRunResult }
  > {
    const requestedRunId = randomUUID();
    const trigger = options.force === true ? "forced" : options.reason === "scheduled_due" ? "scheduled_due" : "manual";
    const scheduledFor = normalizeCronOccurrenceTimestamp(options.scheduledFor ?? new Date().toISOString());
    const admissionKey =
      options.admissionKey?.trim() ||
      (trigger === "scheduled_due" ? `scheduled:${scheduledFor}` : `${trigger}:${requestedRunId}`);
    const admission = await this.deps.storage.cronRuns.beginAdmission({
      runId: requestedRunId,
      jobId: job.jobId,
      admissionKey,
      scheduledFor,
      trigger,
      expectedJobRevision: options.expectedRevision,
      expectedExecutionGeneration: options.expectedExecutionGeneration,
      operatorAction: options.operatorAction,
      eventSource: options.eventSource,
    });
    if (admission.outcome === "blocked") {
      return { outcome: "existing", result: await this.toCanonicalCronRunResult(admission.activeRun) };
    }
    if (admission.outcome === "duplicate") {
      return { outcome: "existing", result: await this.toCanonicalCronRunResult(admission.run) };
    }
    const token = toCronRunExecutionToken(admission.run);
    const admitted = await this.deps.storage.cronRuns.admitInlineExecution(token);
    if (!admitted) throw new Error(`Canonical cron run ${admission.run.runId} lost ownership before inline admission.`);
    return { outcome: "admitted", runId: admission.run.runId, token };
  }

  private async runCanonicalAgentTurnCronJob(job: CronJobRecord, options: CronRunOptions): Promise<CronRunResult> {
    const once = job.actionConfig?.agentTurn?.oneShot;
    if (once) {
      const existing = await this.findOneShotOccurrence(job);
      if (existing) return this.toCanonicalCronRunResult(existing);
      options = { ...options, scheduledFor: once.at, admissionKey: `one-shot:${once.at}` };
    }
    const requestedRunId = randomUUID();
    const trigger = options.force === true ? "forced" : options.reason === "scheduled_due" ? "scheduled_due" : "manual";
    const scheduledFor = normalizeCronOccurrenceTimestamp(options.scheduledFor ?? new Date().toISOString());
    const admissionKey =
      options.admissionKey?.trim() ||
      (trigger === "scheduled_due" ? `scheduled:${scheduledFor}` : `${trigger}:${requestedRunId}`);
    const admission = await this.deps.storage.cronRuns.beginAdmission({
      runId: requestedRunId,
      jobId: job.jobId,
      admissionKey,
      scheduledFor,
      trigger,
      expectedJobRevision: options.expectedRevision,
      expectedExecutionGeneration: options.expectedExecutionGeneration,
      operatorAction: options.operatorAction,
      eventSource: options.eventSource,
    });
    if (admission.outcome === "blocked") {
      return await this.toCanonicalCronRunResult(admission.activeRun);
    }
    if (isCronRunTerminalStatus(admission.run.status)) {
      return await this.toCanonicalCronRunResult(admission.run);
    }
    return await this.processCanonicalAgentTurnCronRun(admission.run);
  }

  /**
   * Startup/maintenance reconciliation for canonically admitted cron
   * occurrences. Agent turns resume through their durable child. Inline work
   * is never replayed after a process loss because its side-effect outcome is
   * ambiguous; it is held for explicit reconciliation instead.
   */
  public async recoverPendingAgentTurnCronRuns(limit = 100): Promise<CronSettlementRecoverySummary> {
    const summary: CronSettlementRecoverySummary = {
      checkedAt: new Date().toISOString(),
      checkedCount: 0,
      launchedCount: 0,
      advancedCount: 0,
      settledCount: 0,
      reconciliationCount: 0,
      staleCount: 0,
      errors: [],
    };
    const cronRuns = this.deps.storage.cronRuns;
    if (!cronRuns) {
      return summary;
    }
    const lifecycleAdmission = this.deps.sharedHostLifecycle?.tryReserve("cron", `cron-recovery:${randomUUID()}`);
    if (lifecycleAdmission && !lifecycleAdmission.admitted) {
      summary.errors.push({ runId: "shared-host-admission", error: lifecycleAdmission.reason });
      return summary;
    }
    try {
      const pending = await cronRuns.listPendingSettlement(limit);
      for (const observed of pending) {
        summary.checkedCount += 1;
        const beforeStatus = observed.status;
        const beforePhase = observed.phase;
        try {
          if (observed.action !== "agent_turn") {
            const reconciled = await cronRuns.requireReconciliation(toCronRunExecutionToken(observed), {
              reason:
                "Gateway restarted after canonical inline cron admission; the side-effect outcome is unknown and will not be replayed automatically.",
              error: "restart_after_inline_admission",
            });
            if (reconciled?.status === "manual_reconciliation_required") {
              summary.settledCount += 1;
              summary.reconciliationCount += 1;
            } else {
              summary.staleCount += 1;
            }
            continue;
          }
          await this.processCanonicalAgentTurnCronRun(observed);
          const current = await this.deps.storage.cronRuns.get(observed.runId);
          if (!current) {
            summary.staleCount += 1;
            continue;
          }
          if (beforeStatus === "admitting") {
            summary.launchedCount += 1;
          }
          if (isCronRunTerminalStatus(current.status)) {
            summary.settledCount += 1;
            if (current.status === "manual_reconciliation_required") {
              summary.reconciliationCount += 1;
            }
          } else if (current.status !== beforeStatus || current.phase !== beforePhase) {
            summary.advancedCount += 1;
          }
        } catch (error) {
          summary.errors.push({ runId: observed.runId, error: normalizeCronFailureMessage(error) });
        }
      }
      return summary;
    } finally {
      if (lifecycleAdmission?.admitted) lifecycleAdmission.reservation.release();
    }
  }

  private async processCanonicalAgentTurnCronRun(run: CronRunRecord): Promise<CronRunResult> {
    const existing = this.agentTurnAdmissionsInFlight.get(run.runId);
    if (existing) {
      return existing;
    }
    const task = this.processCanonicalAgentTurnCronRunOwned(run).finally(() => {
      if (this.agentTurnAdmissionsInFlight.get(run.runId) === task) {
        this.agentTurnAdmissionsInFlight.delete(run.runId);
      }
    });
    this.agentTurnAdmissionsInFlight.set(run.runId, task);
    return task;
  }

  private async processCanonicalAgentTurnCronRunOwned(observed: CronRunRecord): Promise<CronRunResult> {
    const current = await this.readCronRun(observed.runId);
    if (!current) {
      throw new Error(`Canonical cron run disappeared before processing: ${observed.runId}`);
    }
    // A terminal or already-admitted run needs no session retry.
    if (current.status !== "admitting") this.eventSessionRetries.take(current.runId);
    if (isCronRunTerminalStatus(current.status)) {
      return await this.toCanonicalCronRunResult(current);
    }
    if (current.action !== "agent_turn") {
      throw new Error(`Canonical cron run ${current.runId} is not an agent_turn occurrence.`);
    }
    if (current.status !== "admitting") {
      return await this.reconcileCanonicalAgentTurnChild(current);
    }
    if (this.eventSessionRetries.isWaiting(current.runId) || (await this.pauseTriggerChildIfDisabled(current))) {
      return { ...(await this.toCanonicalCronRunResult(current)), awaitingSessionRetry: true };
    }

    const storage = this.deps.storage;
    let job: CronJobRecord;
    let workspaceId: string | undefined;
    try {
      job = await this.buildCanonicalAgentTurnSnapshotJob(current);
      workspaceId = (
        await resolveCronAgentWorkspaceScope(storage, job, await resolveCronJobCitadelScope(this.citadelReader(), job))
      ).workspaceId;
    } catch (error) {
      this.eventSessionRetries.take(current.runId);
      return await this.settleCanonicalAgentTurnCronRun(current, "manual_reconciliation_required", {
        failureMessage: normalizeCronFailureMessage(error),
        reconciliationReason: "The admitted cron action snapshot is invalid and cannot be replayed safely.",
      });
    }
    const token = toCronRunExecutionToken(current);
    if (
      !(await this.recordCanonicalCronPendingTelemetry(current, {
        action: "agent_turn",
        runId: current.runId,
        status: "admitting",
        executionGeneration: current.executionGeneration,
      }))
    ) {
      throw new Error(`Cron run ${current.runId} lost execution ownership before child launch.`);
    }
    const eventSourced = Boolean(current.actionSnapshot.eventSource);
    const retrying = eventSourced ? this.eventSessionRetries.take(current.runId) : undefined;
    if (retrying) {
      let available: boolean;
      try {
        available = await isEventOccurrenceSourceAvailable(
          storage,
          current,
          job,
          (eventId) => storage.hookRuns.get(eventId),
          (source, jobId, revision) => storage.triggers.validateCronDispatchSource(source, jobId, revision),
        );
      } catch (error) {
        return await this.deferEventOccurrence(current, retrying, error);
      }
      if (!available) {
        const child = await this.readEventOccurrenceChild(current);
        // A committed child may still run and deliver: let the replay below attach it instead.
        if (child === "unknown")
          return await this.deferEventOccurrence(current, retrying, new Error(EVENT_SOURCE_UNAVAILABLE_MESSAGE));
        if (child === "absent")
          return await this.settleCanonicalAgentTurnCronRun(current, "failed", {
            failureMessage: EVENT_SOURCE_UNAVAILABLE_MESSAGE,
          });
      }
    }
    if (await this.pauseTriggerChildIfDisabled(current, retrying)) {
      return { ...(await this.toCanonicalCronRunResult(current)), awaitingSessionRetry: true };
    }
    let admittedSummary;
    try {
      admittedSummary = await runAgentTurnCronJob({
        job,
        workspaceId,
        normalizedJobId: current.jobId,
        runId: current.runId,
        cronRun: token,
        runHandler: this.deps.runHandlers.agentTurn,
        attachDeterministicChild: async (executionToken, linkage, attachedAt) =>
          await this.deps.storage.cronRuns.attachDeterministicChild(executionToken, linkage, attachedAt),
        publishRealtime: this.deps.publishRealtime,
      });
    } catch (error) {
      // An event occurrence owns its only admission key (event:<id>), so settling it would spend the event.
      if (eventSourced) return await this.deferEventOccurrence(current, retrying, error);
      // Both refusals happen before a durable child exists (the enqueue owner cancels any turn admission it made);
      // settle so the job keeps no active run.
      if (!(error instanceof ScheduledChatProviderRouteError) && !isAgentTurnSessionBusyConflict(error)) throw error;
      await this.settleCanonicalAgentTurnCronRun(current, "failed", {
        failureMessage: error.message,
      });
      throw error;
    }
    if (admittedSummary.mode === "inbox") {
      return await this.settleCanonicalAgentTurnCronRun(current, "completed", { outcome: admittedSummary });
    }
    const attached = await this.deps.storage.cronRuns.get(current.runId);
    if (!attached || isCronRunTerminalStatus(attached.status)) {
      return attached ? await this.toCanonicalCronRunResult(attached) : await this.toCanonicalCronRunResult(current);
    }
    await this.recordCanonicalCronPendingTelemetry(attached, admittedSummary);
    const reconciled = await this.reconcileCanonicalAgentTurnChild(attached);
    return {
      ...reconciled,
      ...(readString(admittedSummary.profilePosture)
        ? { profilePosture: readString(admittedSummary.profilePosture) }
        : {}),
    };
  }

  /**
   * An event occurrence whose attempt failed stays admitting and retries with backoff until the deadline.
   * Only a lasting refusal settles it at once. If its deterministic child already exists the turn may run
   * and deliver, so it is never settled failed: the error propagates and recovery attaches the child.
   */
  private async deferEventOccurrence(
    current: CronRunRecord,
    previous: Parameters<CronEventSessionRetries["refuse"]>[1],
    error: unknown,
  ): Promise<CronRunResult> {
    const child = await this.readEventOccurrenceChild(current);
    if (child === "exists") throw error;
    // Settle at once only when no child was observed; if the read failed, back off instead.
    if (child === "absent" && isLastingEventRefusal(error))
      return await this.settleCanonicalAgentTurnCronRun(current, "failed", {
        failureMessage: normalizeCronFailureMessage(error),
      });
    const busy = isAgentTurnSessionBusyConflict(error);
    const deferral = { message: normalizeCronFailureMessage(error), errorClass: describeDeferralClass(error), busy };
    if (this.eventSessionRetries.refuse(current, previous, deferral) === "retry") {
      // Ops sees why the occurrence is waiting.
      await this.recordCanonicalCronPendingTelemetry(current, {
        action: "agent_turn",
        runId: current.runId,
        status: "admitting",
        executionGeneration: current.executionGeneration,
        deferredReason: deferral.message,
      });
      return { ...(await this.toCanonicalCronRunResult(current)), awaitingSessionRetry: true };
    }
    if (child === "unknown") throw error;
    return await this.settleCanonicalAgentTurnCronRun(current, "failed", {
      failureMessage: busy ? EVENT_SESSION_BUSY_DEADLINE_MESSAGE : eventRetryDeadlineMessage(deferral.message),
    });
  }

  private async pauseTriggerChildIfDisabled(
    current: CronRunRecord,
    retrying?: Parameters<CronEventSessionRetries["pause"]>[1],
  ): Promise<boolean> {
    if (
      !isInboundTriggerEventType(current.actionSnapshot.eventSource?.eventType) ||
      (await this.deps.isFeatureEnabled("inboundTriggersV1Enabled")) ||
      (await this.readEventOccurrenceChild(current)) === "exists"
    )
      return false;
    this.eventSessionRetries.pause(current.runId, retrying);
    return true;
  }

  /** Whether the occurrence's deterministic durable child was committed; "unknown" if it could not be read. */
  private async readEventOccurrenceChild(current: CronRunRecord): Promise<"exists" | "absent" | "unknown"> {
    try {
      const childRunId = buildCronChatAdmissionIdentity(toCronRunExecutionToken(current)).durableRunId;
      return (await this.readDurableRun(childRunId)) ? "exists" : "absent";
    } catch {
      return "unknown";
    }
  }

  private async buildCanonicalAgentTurnSnapshotJob(run: CronRunRecord): Promise<CronJobRecord> {
    const liveJob = await this.deps.storage.cronJobs.get(run.jobId);
    if (!liveJob) {
      throw new Error(`Cron job ${run.jobId} no longer exists.`);
    }
    const snapshotAction = readString(run.actionSnapshot.action);
    const snapshotConfig = readRecord(run.actionSnapshot.actionConfig);
    if (snapshotAction !== "agent_turn" || !snapshotConfig) {
      throw new Error(`Cron run ${run.runId} does not contain a valid agent_turn action snapshot.`);
    }
    // The run executes in the citadel it was admitted under; a scope change after admission fails closed.
    const snapshotCitadelId = readString(run.actionSnapshot.citadelId);
    if ((liveJob.citadelId ?? undefined) !== snapshotCitadelId) {
      throw new Error(`Cron job ${run.jobId} changed citadel scope after run ${run.runId} was admitted.`);
    }
    return {
      ...liveJob,
      action: "agent_turn",
      actionConfig: normalizeAgentTurnCronActionConfig(snapshotConfig),
      ...(snapshotCitadelId ? { citadelId: snapshotCitadelId } : {}),
    };
  }

  /** Notification after Chat's canonical finalizers settle. Reconciliation only:
   * this path cannot launch a child or repeat a delivery. Periodic recovery is
   * retained for a lost notification or a process restart. */
  public async reconcileFinalizedChatChild(child: DurableRunRecord): Promise<CronRunResult | undefined> {
    const binding = child.metadata?.cronAdmission as
      | { cronRunId?: unknown; jobId?: unknown; executionGeneration?: unknown }
      | undefined;
    if (!binding) return undefined;
    if (
      typeof binding.cronRunId !== "string" ||
      typeof binding.jobId !== "string" ||
      !Number.isSafeInteger(binding.executionGeneration)
    )
      throw new ConflictError({ message: "The finalized Chat child has invalid cron linkage." });
    const observed = await this.deps.storage.cronRuns.get(binding.cronRunId);
    if (
      !observed ||
      observed.action !== "agent_turn" ||
      observed.childDurableRunId !== child.runId ||
      observed.jobId !== binding.jobId ||
      observed.executionGeneration !== binding.executionGeneration
    )
      throw new ConflictError({ message: "The finalized Chat child no longer matches its exact cron occurrence." });
    return this.reconcileCanonicalAgentTurnChild(observed);
  }

  private async reconcileCanonicalAgentTurnChild(observed: CronRunRecord): Promise<CronRunResult> {
    let current = await this.readCronRun(observed.runId);
    if (!current) {
      throw new Error(`Canonical cron run disappeared during settlement: ${observed.runId}`);
    }
    if (isCronRunTerminalStatus(current.status)) {
      return await this.toCanonicalCronRunResult(current);
    }
    const childRunId = current.childDurableRunId;
    if (!childRunId) {
      return await this.settleCanonicalAgentTurnCronRun(current, "manual_reconciliation_required", {
        failureMessage: "The admitted cron run has no deterministic durable child linkage.",
        reconciliationReason: "Durable child linkage is missing after cron admission.",
      });
    }
    const child = await this.readDurableRun(childRunId);
    if (!child) {
      return await this.settleCanonicalAgentTurnCronRun(current, "manual_reconciliation_required", {
        failureMessage: `Durable child ${childRunId} is missing.`,
        reconciliationReason: "The linked durable Chat child cannot be found.",
      });
    }
    const ownershipError = validateCanonicalCronDurableChild(current, child);
    if (ownershipError) {
      return await this.settleCanonicalAgentTurnCronRun(current, "manual_reconciliation_required", {
        failureMessage: ownershipError,
        reconciliationReason: "The linked durable child is owned by a different cron admission.",
      });
    }

    if (
      child.status === "queued" ||
      child.status === "running" ||
      child.status === "waiting" ||
      child.status === "paused"
    ) {
      const targetStatus = child.status === "queued" ? "admitted" : child.status === "running" ? "running" : "waiting";
      const advanced = await this.deps.storage.cronRuns.advancePhase(toCronRunExecutionToken(current), {
        status: targetStatus,
        phase: current.phase,
      });
      return await this.toCanonicalCronRunResult(advanced ?? current);
    }
    if (child.status === "failed" || child.status === "cancelled" || child.status === "dead_lettered") {
      return await this.settleCanonicalAgentTurnCronRun(current, child.status, {
        failureMessage: child.lastError ?? `Durable Chat child settled as ${child.status}.`,
        outcome: buildCanonicalChildOutcome(current, child),
      });
    }

    const metadata = child.metadata ?? {};
    if (metadata.autonomousChatPostCommitPending || metadata.generalChatPostCommitPending) {
      const advanced = await this.deps.storage.cronRuns.advancePhase(toCronRunExecutionToken(current), {
        status: "running",
        phase: "autonomous_post_commit",
      });
      return await this.toCanonicalCronRunResult(advanced ?? current);
    }
    const autonomousPostCommit = readRecord(metadata.autonomousChatPostCommit);
    const delivery = readRecord(autonomousPostCommit?.delivery);
    if (delivery?.status === "skipped") {
      return await this.settleCanonicalAgentTurnCronRun(current, "completed", {
        outcome: {
          ...buildCanonicalChildOutcome(current, child),
          deliveryStatus: "skipped",
          deliveryReason: readString(delivery.reason),
        },
      });
    }
    const deliveryRunId = delivery?.status === "enqueued" ? readString(delivery.runId) : undefined;
    if (!deliveryRunId) {
      return await this.settleCanonicalAgentTurnCronRun(current, "manual_reconciliation_required", {
        failureMessage: "The completed Chat child has no canonical autonomous delivery receipt.",
        reconciliationReason: "Autonomous post-commit delivery truth is missing or malformed.",
      });
    }
    current =
      (await this.deps.storage.cronRuns.advancePhase(toCronRunExecutionToken(current), {
        status: "running",
        phase: "delivery",
        linkage: { deliveryRunId },
      })) ?? current;
    const deliveryRun = await this.readDurableRun(deliveryRunId);
    if (!deliveryRun) {
      return await this.settleCanonicalAgentTurnCronRun(current, "manual_reconciliation_required", {
        failureMessage: `Delivery durable run ${deliveryRunId} is missing.`,
        reconciliationReason: "The autonomous delivery receipt references a missing durable run.",
      });
    }
    const deliveryOwnershipError = validateCanonicalCronDeliveryChild(child, deliveryRun);
    if (deliveryOwnershipError) {
      return await this.settleCanonicalAgentTurnCronRun(current, "manual_reconciliation_required", {
        failureMessage: deliveryOwnershipError,
        reconciliationReason: "The linked delivery durable run is owned by a different handoff.",
      });
    }
    if (
      deliveryRun.status === "queued" ||
      deliveryRun.status === "running" ||
      deliveryRun.status === "waiting" ||
      deliveryRun.status === "paused"
    ) {
      const targetStatus =
        deliveryRun.status === "queued" ? "admitted" : deliveryRun.status === "running" ? "running" : "waiting";
      const advanced = await this.deps.storage.cronRuns.advancePhase(toCronRunExecutionToken(current), {
        status: targetStatus,
        phase: "delivery",
      });
      return await this.toCanonicalCronRunResult(advanced ?? current);
    }
    if (deliveryRun.status === "completed") {
      return await this.reconcileCompletedChannelDelivery(current, child, deliveryRun);
    }
    if (
      hasAmbiguousExternalDeliveryOutcome(
        deliveryRun,
        await this.deps.storage.durableRuns.listCheckpoints(deliveryRunId),
      )
    ) {
      return await this.settleCanonicalAgentTurnCronRun(current, "manual_reconciliation_required", {
        failureMessage: deliveryRun.lastError ?? "Delivery may have crossed the external provider boundary.",
        reconciliationReason: "Delivery has an unknown external outcome and must not be retried automatically.",
      });
    }
    return await this.settleCanonicalAgentTurnCronRun(current, deliveryRun.status, {
      failureMessage: deliveryRun.lastError ?? `Delivery child settled as ${deliveryRun.status}.`,
      outcome: {
        ...buildCanonicalChildOutcome(current, child),
        deliveryRunId,
        deliveryStatus: deliveryRun.status,
      },
    });
  }

  private async reconcileCompletedChannelDelivery(
    current: CronRunRecord,
    child: DurableRunRecord,
    deliveryRun: DurableRunRecord,
  ): Promise<CronRunResult> {
    return reconcileCompletedCronChannelDelivery(
      this.deps,
      {
        settle: (run, status, details) => this.settleCanonicalAgentTurnCronRun(run, status, details),
        project: (run) => this.toCanonicalCronRunResult(run),
        childOutcome: () => buildCanonicalChildOutcome(current, child),
      },
      current,
      child,
      deliveryRun,
      toCronRunExecutionToken(current),
    );
  }

  private async settleCanonicalAgentTurnCronRun(
    observed: CronRunRecord,
    status: CronRunTerminalStatus,
    details: {
      outcome?: Record<string, unknown>;
      failureMessage?: string;
      reconciliationReason?: string;
    } = {},
  ): Promise<CronRunResult> {
    const current = await this.deps.storage.cronRuns.get(observed.runId);
    if (!current) {
      return await this.toCanonicalCronRunResult(observed);
    }
    if (isCronRunTerminalStatus(current.status)) {
      return await this.toCanonicalCronRunResult(current);
    }
    const token = toCronRunExecutionToken(current);
    const fenced = await this.deps.storage.cronRuns.advancePhase(token, {
      status: current.status,
      phase: current.phase,
    });
    if (!fenced) {
      return await this.toCanonicalCronRunResult(current);
    }
    const job = await this.deps.storage.cronJobs.get(current.jobId);
    if (!job) {
      return await this.toCanonicalCronRunResult(current);
    }
    const settledAt = new Date().toISOString();
    const summary = details.outcome ?? {
      action: current.action,
      runId: current.runId,
      canonicalStatus: status,
      ...(current.childDurableRunId ? { childDurableRunId: current.childDurableRunId } : {}),
      ...(current.deliveryRunId ? { deliveryRunId: current.deliveryRunId } : {}),
    };
    const evidenceEnvelopeId = await this.recordCronRunEvidence(
      job,
      current.runId,
      status === "completed" ? "ok" : "failed",
      settledAt,
      status === "completed"
        ? { summary }
        : { summary, failureMessage: details.failureMessage ?? `Cron run settled as ${status}.` },
    );
    const terminal = await this.deps.storage.cronRuns.terminalize(token, {
      status,
      outcome: summary,
      ...(status === "completed"
        ? {}
        : { failure: { message: details.failureMessage ?? `Cron run settled as ${status}.` } }),
      ...(status === "manual_reconciliation_required"
        ? {
            reconciliationReason:
              details.reconciliationReason ?? "Canonical cron settlement requires operator reconciliation.",
          }
        : {}),
      ...(evidenceEnvelopeId ? { evidenceEnvelopeId } : {}),
      now: settledAt,
    });
    if (!terminal) {
      return await this.toCanonicalCronRunResult(current);
    }
    await this.recordCanonicalCronTerminalTelemetry(job, terminal, summary, details.failureMessage, settledAt);
    if (await this.deps.isFeatureEnabled("cronReviewQueueV1Enabled")) {
      const warning = readCronReviewWarning(summary);
      await this.recordCronReviewItem({
        jobId: terminal.jobId,
        runId: terminal.runId,
        severity: warning ? "medium" : "low",
        status: warning ? "open" : "resolved",
        summary: warning
          ? { trigger: "agent_turn_profile_warning", ...summary, warning }
          : { trigger: "canonical_agent_turn_settlement", ...summary },
        diff: { type: warning ? "agent_turn_profile_warning" : "canonical_agent_turn_settlement", changed: false },
      });
    }
    await this.deps.publishRealtime("cron_job_run", "cron", {
      type: status === "completed" ? "cron_agent_turn_completed" : "cron_agent_turn_terminal",
      jobId: terminal.jobId,
      runId: terminal.runId,
      executionGeneration: terminal.executionGeneration,
      status: terminal.status,
      childDurableRunId: terminal.childDurableRunId,
      deliveryRunId: terminal.deliveryRunId,
      evidenceEnvelopeId: terminal.evidenceEnvelopeId,
      reconciliationReason: terminal.reconciliationReason,
    });
    return await this.toCanonicalCronRunResult(terminal);
  }

  private async recordCanonicalCronPendingTelemetry(
    run: CronRunRecord,
    summary: Record<string, unknown>,
  ): Promise<boolean> {
    const job = await this.deps.storage.cronJobs.get(run.jobId);
    if (!job) {
      return false;
    }
    return Boolean(
      await this.deps.storage.cronJobs.mergeRuntimeTelemetryForExecutionGeneration(run.jobId, run.executionGeneration, {
        lastRunAt: null,
        lastRunId: run.runId,
        lastRunStatus: null,
        lastRunOutput: JSON.stringify(summary),
        lastRunEvidenceEnvelopeId: null,
        nextRunAt: computeNextCronRunAfterOccurrence(job, run.scheduledFor) ?? null,
      }),
    );
  }

  private async recordCanonicalCronTerminalTelemetry(
    job: CronJobRecord,
    run: CronRunRecord,
    summary: Record<string, unknown>,
    failureMessage: string | undefined,
    settledAt: string,
  ): Promise<void> {
    const succeeded = run.status === "completed";
    const failureCount = succeeded ? 0 : Math.max(0, job.failureCount ?? 0) + 1;
    await this.deps.storage.cronJobs.mergeRuntimeTelemetryForExecutionGeneration(
      job.jobId,
      run.executionGeneration,
      {
        lastRunAt: settledAt,
        lastRunId: run.runId,
        lastRunStatus: succeeded ? "ok" : "failed",
        lastRunOutput: JSON.stringify(summary),
        lastRunEvidenceEnvelopeId: run.evidenceEnvelopeId ?? null,
        lastFailureAt: succeeded ? null : settledAt,
        lastFailure: succeeded
          ? null
          : { message: failureMessage ?? `Cron run settled as ${run.status}.`, code: run.status },
        failureCount,
        backoffUntil: succeeded ? null : computeCronBackoffUntil(new Date(settledAt), failureCount),
        nextRunAt: computeNextCronRunAfterOccurrence(job, run.scheduledFor) ?? null,
      },
      settledAt,
    );
  }

  private async readDurableRun(runId: string): Promise<DurableRunRecord | undefined> {
    try {
      return await this.deps.storage.durableRuns.getRun(runId);
    } catch (error) {
      if (error instanceof NotFoundError) {
        return undefined;
      }
      throw error;
    }
  }

  private async toCanonicalCronRunResult(run: CronRunRecord): Promise<CronRunResult> {
    return {
      jobId: run.jobId,
      runId: run.runId,
      status: run.status === "completed" ? "ok" : "pending",
      ...(run.childDurableRunId ? { childDurableRunId: run.childDurableRunId } : {}),
      ...(run.childTurnId ? { childTurnId: run.childTurnId } : {}),
      ...(run.childDurableRunId
        ? { childDurableStatus: (await this.readDurableRun(run.childDurableRunId))?.status }
        : {}),
    };
  }

  private async readCronRun(runId: string): Promise<CronRunRecord | undefined> {
    return await this.deps.storage.cronRuns.get(runId);
  }

  /**
   * The slot an operator schedule's last run was for. A catch-up can finish shortly before the next slot, and must not
   * count as that slot. Maintenance keeps using the time it ran, so one run a day is enough. So does a schedule that
   * repeats within a day when its run ended inside a later due window, so that run is not followed by another at once.
   */
  private async lastCoveredAt(job: CronJobRecord, now: Date, dueNow: boolean): Promise<string | undefined> {
    if (!CRON_OPERATOR_CATCH_UP_ACTIONS.has(job.action) || !job.lastRunId) return job.lastRunAt;
    if (!dueNow && job.nextRunAt && Date.parse(job.nextRunAt) > now.getTime()) return job.lastRunAt;
    const run = await this.readCronRun(job.lastRunId);
    if (run?.trigger !== "scheduled_due") return job.lastRunAt;
    const parsed = parseSimpleCronSchedule(job.schedule);
    const endedInDueWindow =
      parsed && parsed.hour === undefined && job.lastRunAt && doesCronScheduleMatch(parsed, new Date(job.lastRunAt));
    return endedInDueWindow ? job.lastRunAt : run.scheduledFor;
  }

  public async runDueTaskCronJobs(now = new Date()): Promise<CronDueRunSummary> {
    // Restart reconciliation is an explicit startup phase. Running it inside
    // every cadence sweep can misclassify an inline occurrence that is still
    // active in this process as a crash-ambiguous orphan when two sweep calls
    // overlap.
    const summary: CronDueRunSummary = {
      checkedAt: now.toISOString(),
      dueCount: 0,
      ranCount: 0,
      settledCount: 0,
      pendingCount: 0,
      failedCount: 0,
      backoffCount: 0,
      items: [],
    };
    const jobs = await this.deps.storage.cronJobs.list();
    for (const job of jobs) {
      if (job.activeRunId) {
        try {
          // Observe attached children even when paused, without new admission.
          const current = await observeActiveCronAgentRun(
            this.deps,
            job.activeRunId,
            (active) => this.processCanonicalAgentTurnCronRun(active),
            (active) => this.eventSessionRetries.isMarked(active.runId),
          );
          if (current && isCronRunTerminalStatus(current.status)) {
            summary.settledCount += 1;
            const failed = current.status !== "completed";
            if (failed) summary.failedCount += 1;
            summary.items.push({
              jobId: job.jobId,
              runId: current.runId,
              status: failed ? "failed" : "settled",
              ...(failed
                ? { error: readString(current.failure?.message) ?? `Cron run settled as ${current.status}.` }
                : {}),
            });
          }
        } catch (error) {
          summary.failedCount += 1;
          summary.items.push({
            jobId: job.jobId,
            runId: job.activeRunId,
            status: "failed",
            error: normalizeCronFailureMessage(error),
          });
        }
        continue;
      }
      if (!isScheduledCronAction(job.action) || !job.enabled) {
        continue;
      }
      if (!isCronJobActive(job, now)) {
        continue;
      }
      const dueNow = isExplicitCronJobDueNow(job, now);
      const coveredAt = await this.lastCoveredAt(job, now, dueNow);
      const missedOccurrence = dueNow ? undefined : findMissedCronOccurrence(job, now, { coveredAt });
      if (!missedOccurrence && !dueNow) {
        continue;
      }
      if (job.actionConfig?.agentTurn?.oneShot && (await this.findOneShotOccurrence(job))) continue;
      if (!missedOccurrence && didCronJobRunInCurrentWindow(job, now, coveredAt)) {
        continue;
      }
      summary.dueCount += 1;
      if (isCronJobBackedOff(job, now)) {
        summary.backoffCount += 1;
        summary.items.push({
          jobId: job.jobId,
          status: "backoff",
          failureCount: job.failureCount,
          backoffUntil: job.backoffUntil,
        });
        continue;
      }
      try {
        const scheduledFor = missedOccurrence ?? computeCronOccurrenceScheduledFor(job, now);
        const result = await this.runCronJobNow(job.jobId, {
          reason: "scheduled_due",
          scheduledFor,
          admissionKey: `scheduled:${scheduledFor}`,
          expectedRevision: job.revision,
        });
        if (result.status === "pending") {
          summary.pendingCount += 1;
          summary.items.push({ jobId: job.jobId, status: "pending", runId: result.runId });
        } else {
          summary.ranCount += 1;
          summary.items.push({ jobId: job.jobId, status: "ran", runId: result.runId });
        }
      } catch (error) {
        if (error instanceof SharedHostAdmissionClosedError) {
          summary.pendingCount += 1;
          summary.items.push({ jobId: job.jobId, status: "pending" });
          continue;
        }
        const latest = (await this.deps.storage.cronJobs.get(job.jobId)) ?? job;
        summary.failedCount += 1;
        summary.items.push({
          jobId: job.jobId,
          status: "failed",
          error: normalizeCronFailureMessage(error),
          failureCount: latest.failureCount,
          backoffUntil: latest.backoffUntil,
          runId: latest.lastRunId,
        });
      }
    }
    return summary;
  }

  public async findCronRunById(runId: string): Promise<CronRunSnapshot | undefined> {
    const normalized = runId.trim();
    if (!normalized) {
      return undefined;
    }
    const canonical = await this.deps.storage.cronRuns?.get(normalized);
    if (canonical) {
      const latestJobTelemetry = await this.deps.storage.cronJobs.get(canonical.jobId);
      const matchingTelemetry = latestJobTelemetry?.lastRunId === canonical.runId ? latestJobTelemetry : undefined;
      const childDurableStatus = canonical.childDurableRunId
        ? (await this.readDurableRun(canonical.childDurableRunId))?.status
        : undefined;
      const failureMessage = readString(canonical.failure?.message);
      return {
        runId: canonical.runId,
        jobId: canonical.jobId,
        canonical: {
          runId: canonical.runId,
          jobId: canonical.jobId,
          trigger: canonical.trigger,
          scheduledFor: canonical.scheduledFor,
          jobRevision: canonical.jobRevision,
          executionGeneration: canonical.executionGeneration,
          status: canonical.status,
          phase: canonical.phase,
          childSessionId: canonical.childSessionId,
          childTurnId: canonical.childTurnId,
          childDurableRunId: canonical.childDurableRunId,
          deliveryRunId: canonical.deliveryRunId,
        },
        status: !isCronRunTerminalStatus(canonical.status)
          ? "unknown"
          : canonical.status === "completed"
            ? canonical.outcome?.result === "skipped"
              ? "skipped"
              : "ok"
            : "failed",
        finishedAt: canonical.settledAt,
        output:
          matchingTelemetry?.lastRunOutput ??
          JSON.stringify({
            status: canonical.status,
            phase: canonical.phase,
            executionGeneration: canonical.executionGeneration,
            linkage: {
              childSessionId: canonical.childSessionId,
              childMessageId: canonical.childMessageId,
              childTurnId: canonical.childTurnId,
              childAssistantMessageId: canonical.childAssistantMessageId,
              childDurableRunId: canonical.childDurableRunId,
              deliveryRunId: canonical.deliveryRunId,
            },
            outcome: canonical.outcome,
            failure: canonical.failure,
            reconciliationReason: canonical.reconciliationReason,
          }),
        ...(canonical.childDurableRunId ? { childDurableRunId: canonical.childDurableRunId } : {}),
        ...(childDurableStatus ? { childDurableStatus } : {}),
        ...(canonical.childTurnId ? { childTurnId: canonical.childTurnId } : {}),
        evidenceEnvelopeId: canonical.evidenceEnvelopeId,
        ...(matchingTelemetry?.lastFailure
          ? { failure: matchingTelemetry.lastFailure }
          : failureMessage
            ? { failure: { message: failureMessage, code: canonical.status } }
            : {}),
        failureCount: matchingTelemetry?.failureCount,
        backoffUntil: matchingTelemetry?.backoffUntil,
      };
    }
    const match = await (await this.deps.storage.cronJobs.list()).find((job) => job.lastRunId === normalized);
    if (!match) {
      return undefined;
    }
    const summary = parseJsonRecord(match.lastRunOutput ?? "{}");
    const childRun = await this.resolveCronChildRunSummary(summary);
    return {
      runId: normalized,
      jobId: match.jobId,
      status: match.lastRunStatus ?? "unknown",
      finishedAt: match.lastRunAt,
      output: match.lastRunOutput,
      ...childRun,
      evidenceEnvelopeId: match.lastRunEvidenceEnvelopeId,
      failure: match.lastFailure,
      failureCount: match.failureCount,
      backoffUntil: match.backoffUntil,
    };
  }

  private async resolveCronChildRunSummary(summary: Record<string, unknown>): Promise<{
    childDurableRunId?: string;
    childDurableStatus?: string;
    childTurnId?: string;
    profilePosture?: string;
  }> {
    const childDurableRunId = readString(summary.childDurableRunId) ?? readString(summary.durableRunId);
    const childTurnId = readString(summary.childTurnId) ?? readString(summary.turnId);
    const profilePosture = readString(summary.profilePosture);
    let childDurableStatus: string | undefined;
    if (childDurableRunId) {
      try {
        childDurableStatus = (await this.deps.storage.durableRuns.getRun(childDurableRunId))?.status;
      } catch {
        childDurableStatus = undefined;
      }
    }
    return {
      ...(childDurableRunId ? { childDurableRunId } : {}),
      ...(childDurableStatus ? { childDurableStatus } : {}),
      ...(childTurnId ? { childTurnId } : {}),
      ...(profilePosture ? { profilePosture } : {}),
    };
  }

  public async listCronReviewQueue(limit = 200): Promise<CronReviewItem[]> {
    await this.deps.requireFeatureEnabled("cronReviewQueueV1Enabled");
    const safeLimit = Math.max(1, Math.min(1_000, Math.floor(limit)));
    const rows = (await this.deps.storage.db
      .prepare(
        `
      SELECT item_id, job_id, run_id, severity, status, summary_json, diff_json, created_at, updated_at, resolved_at
      FROM cron_review_items
      ORDER BY updated_at DESC
      LIMIT ?
    `,
      )
      .all(safeLimit)) as CronReviewRow[];
    return rows.map((row) => mapCronReviewItemRow(row));
  }

  public async retryCronReviewQueueItem(itemId: string): Promise<CronReviewItem> {
    await this.deps.requireFeatureEnabled("cronReviewQueueV1Enabled");
    const existing = (await this.deps.storage.db
      .prepare(
        `
      SELECT item_id, job_id, run_id, severity, status, summary_json, diff_json, created_at, updated_at, resolved_at
      FROM cron_review_items
      WHERE item_id = ?
    `,
      )
      .get(itemId)) as CronReviewRow | undefined;
    if (!existing) {
      throw new Error(`Cron review item not found: ${itemId}`);
    }

    const retriedRunId = randomUUID();
    const now = new Date().toISOString();
    // Raw "BEGIN IMMEDIATE" is sqlite-only syntax; the helper picks the
    // driver-appropriate transaction statements on Postgres deployments.
    const updated = await this.deps.storage.runImmediateTransaction(async () => {
      await this.deps.storage.db
        .prepare(
          `
        UPDATE cron_review_items
        SET status = 'retrying',
            run_id = @runId,
            updated_at = @updatedAt,
            resolved_at = NULL
        WHERE item_id = @itemId
      `,
        )
        .run({
          itemId,
          runId: retriedRunId,
          updatedAt: now,
        });
      await this.deps.storage.db
        .prepare(
          `
        INSERT INTO cron_run_diffs (diff_id, run_id, previous_run_id, diff_json, created_at)
        VALUES (@diffId, @runId, @previousRunId, @diffJson, @createdAt)
      `,
        )
        .run({
          diffId: randomUUID(),
          runId: retriedRunId,
          previousRunId: existing.run_id,
          diffJson: JSON.stringify({ retried: true, previousRunId: existing.run_id }),
          createdAt: now,
        });
      return (await this.deps.storage.db
        .prepare(
          `
        SELECT item_id, job_id, run_id, severity, status, summary_json, diff_json, created_at, updated_at, resolved_at
        FROM cron_review_items
        WHERE item_id = ?
      `,
        )
        .get(itemId)) as CronReviewRow | undefined;
    });
    if (!updated) {
      throw new Error("Cron review item retry update failed.");
    }
    const mapped = mapCronReviewItemRow(updated);
    await this.deps.publishRealtime("system", "cron", {
      type: "cron_review_item_retried",
      itemId,
      jobId: mapped.jobId,
      runId: mapped.runId,
    });
    return mapped;
  }

  public async getCronRunDiff(runId: string): Promise<CronRunDiff> {
    await this.deps.requireFeatureEnabled("cronReviewQueueV1Enabled");
    const row = (await this.deps.storage.db
      .prepare(
        `
      SELECT diff_id, run_id, previous_run_id, diff_json, created_at
      FROM cron_run_diffs
      WHERE run_id = ?
      ORDER BY created_at DESC
      LIMIT 1
    `,
      )
      .get(runId)) as CronRunDiffRow | undefined;
    if (!row) {
      throw new Error(`Cron run diff not found for run ${runId}`);
    }
    return {
      diffId: row.diff_id,
      runId: row.run_id,
      previousRunId: row.previous_run_id ?? undefined,
      diff: parseJsonRecord(row.diff_json),
      createdAt: row.created_at,
    };
  }

  private async recordCronRunSuccess(
    job: CronJobRecord,
    runId: string,
    finishedAt: string,
    result: { lastRunOutput?: string; lastRunStatus?: "ok" | "skipped"; slot?: string } = {},
  ): Promise<CronJobRecord> {
    const { lastRunOutput, lastRunStatus = "ok", slot } = result;
    const saved = await this.deps.storage.cronJobs.mergeRuntimeTelemetry(
      job.jobId,
      {
        lastRunAt: finishedAt,
        lastRunId: runId,
        lastRunStatus,
        ...(lastRunOutput !== undefined ? { lastRunOutput } : {}),
        lastRunEvidenceEnvelopeId: null,
        lastFailureAt: null,
        lastFailure: null,
        failureCount: 0,
        backoffUntil: null,
        ...(await this.nextRunAfterFinishPatch(job, new Date(finishedAt), slot)),
      },
      finishedAt,
    );
    return saved;
  }

  /** The next run to save when a run ends. Empty when its times were edited meanwhile: that edit saved its own. */
  private async nextRunAfterFinishPatch(
    job: CronJobRecord,
    finishedAt: Date,
    slot?: string,
  ): Promise<Pick<CronJobRuntimeTelemetryPatch, "nextRunAt" | "nextRunAtRevision">> {
    const current = (await this.deps.storage.cronJobs.get(job.jobId)) ?? job;
    if (cronTimingKey(current) !== cronTimingKey(job)) return {};
    return {
      nextRunAt: computeNextCronJobRunAfterFinish(job, finishedAt, slot) ?? null,
      // An edit saved after that read still wins: the write skips the next run when the revision has moved on.
      nextRunAtRevision: current.revision,
    };
  }

  /**
   * Emits a signed `cron_job_executed` evidence envelope for a run. Gated on
   * cronEvidenceV1Enabled; returns the envelope id to pin on the job record.
   * The run summary is referenced by hash, not embedded, so envelope size
   * stays bounded and secrets in output never enter the evidence chain.
   */
  private async recordCronRunEvidence(
    job: CronJobRecord,
    runId: string,
    status: "ok" | "failed",
    finishedAtIso: string,
    details: { summary?: Record<string, unknown>; failureMessage?: string } = {},
  ): Promise<string | undefined> {
    const record = this.deps.recordEvidenceEnvelope;
    if (!record || !(await this.deps.isFeatureEnabled("cronEvidenceV1Enabled"))) {
      return undefined;
    }
    const outputHash = details.summary
      ? createHash("sha256").update(JSON.stringify(details.summary), "utf8").digest("hex")
      : undefined;
    const envelope = await record({
      eventKind: "cron_job_executed",
      runId,
      createdAt: finishedAtIso,
      metadata: {
        jobId: job.jobId,
        jobName: job.name,
        action: job.action,
        schedule: job.schedule,
        status,
        ...(outputHash ? { outputHash } : {}),
        ...(details.failureMessage ? { failureMessage: details.failureMessage } : {}),
      },
    });
    return envelope?.envelopeId;
  }

  /**
   * Pins the success evidence envelope on the job record after every action
   * branch (including agent_turn/no_agent, which persist their own run state
   * outside recordCronRunSuccess). Best-effort by construction: the envelope
   * callback never throws (gateway wiring) and a missing job is a no-op.
   */
  private async finalizeCronRunEvidenceOnSuccess(
    jobId: string,
    runId: string,
    summary: Record<string, unknown>,
  ): Promise<string | undefined> {
    if (!this.deps.recordEvidenceEnvelope || !(await this.deps.isFeatureEnabled("cronEvidenceV1Enabled"))) {
      return undefined;
    }
    const job = await this.deps.storage.cronJobs.get(jobId);
    if (!job) {
      return undefined;
    }
    const finishedAtIso = new Date().toISOString();
    const envelopeId = await this.recordCronRunEvidence(job, runId, "ok", finishedAtIso, { summary });
    if (!envelopeId) {
      return undefined;
    }
    await this.deps.storage.cronJobs.mergeRuntimeTelemetry(
      job.jobId,
      { lastRunEvidenceEnvelopeId: envelopeId },
      finishedAtIso,
    );
    return envelopeId;
  }

  /** `job` is the current record, for its failure count; `started` is the one this run started from, for its times. */
  private async recordCronRunFailure(
    job: CronJobRecord,
    started: CronJobRecord,
    runId: string,
    error: unknown,
    failedAt: Date,
    options: CronRunOptions,
  ): Promise<CronJobRecord> {
    const failedAtIso = failedAt.toISOString();
    const message = normalizeCronFailureMessage(error);
    const failureCount = Math.max(0, job.failureCount ?? 0) + 1;
    const backoffUntil = computeCronBackoffUntil(failedAt, failureCount);
    const evidenceEnvelopeId = await this.recordCronRunEvidence(job, runId, "failed", failedAtIso, {
      failureMessage: message,
    });
    const saved = await this.deps.storage.cronJobs.mergeRuntimeTelemetry(
      job.jobId,
      {
        lastRunAt: failedAtIso,
        lastRunId: runId,
        lastRunStatus: "failed",
        lastRunEvidenceEnvelopeId: evidenceEnvelopeId ?? null,
        lastFailureAt: failedAtIso,
        lastFailure: {
          message,
          ...(error instanceof Error && error.name ? { code: error.name } : {}),
        },
        failureCount,
        backoffUntil,
        ...(await this.nextRunAfterFinishPatch(started, failedAt, dueSlot(options))),
      },
      failedAtIso,
    );
    await this.deps.publishRealtime("cron_job_run", "cron", {
      type: "cron_job_run_failed",
      jobId: saved.jobId,
      name: saved.name,
      runId,
      action: saved.action,
      message,
      failureCount,
      backoffUntil,
      force: options.force === true,
      reason: options.reason,
    });
    return saved;
  }

  private async resolveCronJobContext(
    job: CronJobRecord,
  ): Promise<{ contextFrom?: string; contextOutput?: string } | undefined> {
    if (!job.contextFrom) {
      return undefined;
    }
    const upstream = await this.deps.storage.cronJobs.get(job.contextFrom);
    return {
      contextFrom: job.contextFrom,
      contextOutput: upstream?.lastRunOutput,
    };
  }

  public async recordCronReviewItem(input: {
    jobId: string;
    runId: string;
    severity: CronReviewItem["severity"];
    status: CronReviewItem["status"];
    summary: Record<string, unknown>;
    diff?: Record<string, unknown>;
  }): Promise<void> {
    await this.deps.storage.db
      .prepare(
        `
      INSERT INTO cron_review_items (
        item_id, job_id, run_id, severity, status, summary_json, diff_json, created_at, updated_at, resolved_at
      ) VALUES (
        @itemId, @jobId, @runId, @severity, @status, @summaryJson, @diffJson, @createdAt, @updatedAt, @resolvedAt
      )
    `,
      )
      .run({
        itemId: randomUUID(),
        jobId: normalizeCronJobId(input.jobId),
        runId: input.runId,
        severity: input.severity,
        status: input.status,
        summaryJson: JSON.stringify(input.summary),
        diffJson: input.diff ? JSON.stringify(input.diff) : null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        resolvedAt: input.status === "resolved" ? new Date().toISOString() : null,
      });
  }
}

function mapCronReviewItemRow(row: CronReviewRow): CronReviewItem {
  return {
    itemId: row.item_id,
    jobId: row.job_id,
    runId: row.run_id,
    severity: row.severity,
    status: row.status,
    summary: parseJsonRecord(row.summary_json),
    diff: row.diff_json ? parseJsonRecord(row.diff_json) : undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at ?? undefined,
  };
}

function parseJsonRecord(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function normalizeCronOccurrenceTimestamp(value: string): string {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new Error("Cron occurrence timestamp must be a valid ISO date/time.");
  }
  return new Date(parsed).toISOString();
}

function toCronRunExecutionToken(run: CronRunRecord): CronRunExecutionToken {
  return {
    runId: run.runId,
    jobId: run.jobId,
    executionGeneration: run.executionGeneration,
  };
}

function validateCanonicalCronDurableChild(run: CronRunRecord, child: DurableRunRecord): string | undefined {
  const metadata = child.metadata ?? {};
  const payloadAdmission = readRecord(child.payload.cronAdmission);
  const metadataAdmission = readRecord(metadata.cronAdmission);
  if (
    child.runId !== run.childDurableRunId ||
    child.workflowKey !== "chat.turn.execute" ||
    metadata.cronRunId !== run.runId ||
    metadata.cronJobId !== run.jobId ||
    metadata.cronExecutionGeneration !== run.executionGeneration ||
    payloadAdmission?.cronRunId !== run.runId ||
    payloadAdmission?.jobId !== run.jobId ||
    payloadAdmission?.executionGeneration !== run.executionGeneration ||
    metadataAdmission?.cronRunId !== run.runId ||
    metadataAdmission?.jobId !== run.jobId ||
    metadataAdmission?.executionGeneration !== run.executionGeneration
  ) {
    return `Durable child ${child.runId} does not match canonical cron owner ${run.jobId}/${run.runId}/${run.executionGeneration}.`;
  }
  return undefined;
}

function buildCanonicalChildOutcome(run: CronRunRecord, child: DurableRunRecord): Record<string, unknown> {
  const autonomous = readRecord(child.metadata?.autonomous);
  return {
    action: run.action,
    runId: run.runId,
    canonicalStatus: child.status,
    childDurableRunId: child.runId,
    childSessionId: run.childSessionId,
    childMessageId: run.childMessageId,
    childTurnId: run.childTurnId,
    childAssistantMessageId: run.childAssistantMessageId,
    profilePosture: readString(autonomous?.profilePosture),
  };
}

function validateCanonicalCronDeliveryChild(parent: DurableRunRecord, delivery: DurableRunRecord): string | undefined {
  if (
    delivery.workflowKey !== "connector.delivery" ||
    delivery.metadata?.deliveryKind !== "autonomous.assistant_message" ||
    delivery.metadata?.sourceRunId !== parent.runId ||
    delivery.payload.runId !== parent.runId
  ) {
    return `Delivery child ${delivery.runId} does not match autonomous Chat parent ${parent.runId}.`;
  }
  return undefined;
}

function hasAmbiguousExternalDeliveryOutcome(
  run: DurableRunRecord,
  checkpoints: Array<{ state: Record<string, unknown> }>,
): boolean {
  const evidence = [run.lastError ?? "", ...checkpoints.slice(-5).map((checkpoint) => JSON.stringify(checkpoint.state))]
    .join(" ")
    .toLowerCase();
  return [
    "unknown_after_send",
    "unknown external outcome",
    "unknown_external_outcome",
    "manual_reconciliation_required",
    "manual reconciliation",
    "may have crossed",
  ].some((marker) => evidence.includes(marker));
}

/** Built-in maintenance actions whose handler reports a {@link CronSystemHandlerOutcome}. */
const SYSTEM_HANDLER_BY_ACTION = {
  improvement: "improvement",
  backup: "backup",
  memory_flush: "memoryFlush",
  memory_consolidation: "memoryConsolidation",
  cost_report: "costReport",
  update_review: "updateReview",
  curator: "curator",
} as const satisfies Partial<Record<CronJobRecord["action"], keyof CronAutomationServiceDeps["runHandlers"]>>;

function cronRunTrigger(force: boolean, reason: string | undefined): CronRunTrigger {
  if (force) return "force_run";
  return reason === "scheduled_due" ? "scheduled_run" : "manual_run";
}

function isSystemHandlerAction(action: CronJobRecord["action"]): action is keyof typeof SYSTEM_HANDLER_BY_ACTION {
  return Object.hasOwn(SYSTEM_HANDLER_BY_ACTION, action);
}

/**
 * Folds a system handler outcome into the run summary that becomes
 * `lastRunOutput`, the review item, and the evidence hash. `void` is a plain
 * completed run.
 */
function summarizeSystemHandlerOutcome(
  outcome: CronSystemHandlerOutcome | void,
  action: CronJobRecord["action"],
  force: boolean,
  reason: string | undefined,
): Record<string, unknown> {
  if (outcome?.status === "skipped") {
    return {
      result: "skipped",
      action,
      skipReason: outcome.reason,
      ...(outcome.detail ? { skipDetail: outcome.detail } : {}),
      force,
      reason,
    };
  }
  const completed = outcome?.status === "completed" ? outcome : undefined;
  return {
    result: completed?.partial ? "partial" : "ok",
    action,
    ...(completed?.partial ? { partialReason: completed.partial.reason } : {}),
    ...(completed?.summary ? { handlerSummary: completed.summary } : {}),
    force,
    reason,
  };
}

/** Canonical cron-run outcome for a cleanly settled inline run. */
function canonicalCronOutcomeFromRunSummary(
  runSummary: Record<string, unknown>,
  action: CronJobRecord["action"],
): Record<string, unknown> {
  const skipReason = runSummary.result === "skipped" ? readString(runSummary.skipReason) : undefined;
  if (skipReason) return { result: "skipped", action, skipReason };
  const partialReason = runSummary.result === "partial" ? readString(runSummary.partialReason) : undefined;
  if (partialReason) return { result: "partial", action, partialReason };
  return { result: "ok", action };
}

function readCronReviewWarning(summary: Record<string, unknown>): string | undefined {
  if (summary.cronReviewWarning !== true) {
    return undefined;
  }
  return readString(summary.profileWarning) ?? "Cron run accepted but recorded a scheduler review warning.";
}

export function normalizeCronJobId(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{2,63}$/.test(normalized)) {
    throw new Error("Cron job id must be 3-64 chars and only include lowercase letters, numbers, '_' or '-'.");
  }
  return normalized;
}

export function normalizeCronJobName(value: string): string {
  const normalized = value.trim();
  if (!normalized) {
    throw new Error("Cron job name is required.");
  }
  if (normalized.length > 120) {
    throw new Error("Cron job name must be 120 characters or less.");
  }
  return normalized;
}

export function normalizeCronJobAction(value: CronJobRecord["action"] | undefined): CronJobRecord["action"] {
  return value ?? "task";
}

function normalizeCronJobActionConfig(
  value: unknown,
  action: CronJobRecord["action"],
): CronJobRecord["actionConfig"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const rawValue = value as Record<string, unknown>;
  if (action === "watchdog") {
    const rawWatchdog =
      rawValue.watchdog && typeof rawValue.watchdog === "object" && !Array.isArray(rawValue.watchdog)
        ? (rawValue.watchdog as Record<string, unknown>)
        : {};
    const checkId = normalizeWatchdogCheckId(rawWatchdog.checkId);
    const severityThreshold = rawWatchdog.severityThreshold === "error" ? "error" : "warning";
    return {
      watchdog: {
        checkId,
        severityThreshold,
        notifyHomeChannel: rawWatchdog.notifyHomeChannel === true,
      },
    };
  }
  if (action === "no_agent") {
    return normalizeNoAgentCronActionConfig(rawValue);
  }
  if (action === "agent_turn") {
    return normalizeAgentTurnCronActionConfig(rawValue);
  }
  return undefined;
}

function normalizeWatchdogCheckId(value: unknown): CronWatchdogCheckId {
  if (
    value === "runtime_health" ||
    value === "durable_dead_letters" ||
    value === "channel_delivery_queue" ||
    value === "mcp_posture"
  ) {
    return value;
  }
  return "runtime_health";
}

/**
 * Actions whose due cadence is owned by runDueTaskCronJobs (and so carry a
 * projected nextRunAt). The built-in maintenance handlers run their system
 * schedulers forced, so this sweep is their only scheduled dispatcher.
 * `improvement` is excluded: ImprovementService runs its own weekly scheduler.
 */
export function isScheduledCronAction(action: CronJobRecord["action"]): boolean {
  return (
    action === "task" ||
    action === "watchdog" ||
    action === "curator" ||
    action === "backup" ||
    action === "memory_flush" ||
    action === "memory_consolidation" ||
    action === "cost_report" ||
    action === "update_review" ||
    action === "no_agent" ||
    action === "agent_turn"
  );
}

function shouldRecordWatchdogReview(job: CronJobRecord, result: CronWatchdogRunResult): boolean {
  const threshold = job.actionConfig?.watchdog?.severityThreshold ?? "warning";
  if (threshold === "error") {
    return result.status === "error";
  }
  return result.status === "warning" || result.status === "error";
}

export function normalizeCronJobDescription(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  if (!normalized) {
    return undefined;
  }
  if (normalized.length > 2000) {
    throw new Error("Cron job description must be 2000 characters or less.");
  }
  return normalized;
}

export function normalizeCronEndAt(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const normalized = value.trim();
  if (!normalized) {
    return undefined;
  }
  const parsed = Date.parse(normalized);
  if (!Number.isFinite(parsed)) {
    throw new Error("Cron end date must be a valid ISO date/time.");
  }
  return new Date(parsed).toISOString();
}

export function normalizeCronSchedule(value: string): string {
  const normalized = value.trim();
  if (!normalized) {
    throw new Error("Cron schedule is required.");
  }
  if (!parseSimpleCronSchedule(normalized)) {
    throw new Error(
      "Cron schedule must look like 'M H * * * [Timezone]', 'M H * * DOW[,DOW] [Timezone]', or 'M */N * * * [Timezone]'.",
    );
  }
  return normalized;
}

export function parseSimpleCronSchedule(value: string): {
  minute?: number;
  hour?: number;
  hourStep?: number;
  weekdays?: number[];
  timeZone?: string;
  wildcardMinute: boolean;
  wildcardHour: boolean;
  wildcardWeekday: boolean;
} | null {
  const tokens = value.trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 5) {
    return null;
  }
  const minuteRaw = tokens[0];
  const hourRaw = tokens[1];
  const dayOfMonthRaw = tokens[2];
  const monthRaw = tokens[3];
  const dayOfWeekRaw = tokens[4];
  const timezoneParts = tokens.slice(5);
  if (!minuteRaw || !hourRaw || !dayOfMonthRaw || !monthRaw || !dayOfWeekRaw) {
    return null;
  }
  if (dayOfMonthRaw !== "*" || monthRaw !== "*") {
    return null;
  }
  let minute: number | undefined;
  let hour: number | undefined;
  let hourStep: number | undefined;
  const wildcardMinute = minuteRaw === "*";
  const wildcardHour = hourRaw === "*";
  if (!wildcardMinute) {
    if (!/^\d+$/.test(minuteRaw)) {
      return null;
    }
    minute = Number.parseInt(minuteRaw, 10);
    if (!Number.isFinite(minute) || minute < 0 || minute > 59) {
      return null;
    }
  }
  if (!wildcardHour) {
    if (/^\*\/\d+$/.test(hourRaw)) {
      hourStep = Number.parseInt(hourRaw.slice(2), 10);
      if (!Number.isFinite(hourStep) || hourStep < 1 || hourStep > 23) {
        return null;
      }
    } else if (!/^\d+$/.test(hourRaw)) {
      return null;
    } else {
      hour = Number.parseInt(hourRaw, 10);
      if (!Number.isFinite(hour) || hour < 0 || hour > 23) {
        return null;
      }
    }
  }
  let weekdays: number[] | undefined;
  const wildcardWeekday = dayOfWeekRaw === "*";
  if (!wildcardWeekday) {
    // Each comma token is one exact day (0-6) or an ascending range ("1-5" is Monday to Friday).
    const days: number[] = [];
    for (const token of dayOfWeekRaw.split(",")) {
      const range = /^([0-6])(?:-([0-6]))?$/.exec(token);
      if (!range) {
        return null;
      }
      const first = Number(range[1]);
      const last = range[2] === undefined ? first : Number(range[2]);
      if (last < first) {
        return null;
      }
      for (let day = first; day <= last; day += 1) days.push(day);
    }
    weekdays = [...new Set(days)].sort((left, right) => left - right);
  }
  const timeZone = timezoneParts.length > 0 ? timezoneParts.join(" ") : undefined;
  if (timeZone) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date());
    } catch {
      return null;
    }
  }
  return {
    minute,
    hour,
    hourStep,
    weekdays,
    timeZone,
    wildcardMinute,
    wildcardHour,
    wildcardWeekday,
  };
}

export function isCronJobActive(job: CronJobRecord, now: Date): boolean {
  if (!job.endAt) {
    return true;
  }
  const parsed = Date.parse(job.endAt);
  return Number.isFinite(parsed) && parsed >= now.getTime();
}

export function isExplicitCronJobDueNow(job: CronJobRecord, now: Date): boolean {
  if (job.actionConfig?.agentTurn?.eventWake) return false;
  const once = job.actionConfig?.agentTurn?.oneShot;
  if (once) return Number.isFinite(Date.parse(once.at)) && Date.parse(once.at) <= now.getTime();
  const parsed = parseSimpleCronSchedule(job.schedule);
  if (!parsed) {
    return false;
  }
  return doesCronScheduleMatch(parsed, now);
}

/** Maintenance that should still happen after the app was closed through its window: one catch-up run, not one per miss. */
export const CRON_CATCH_UP_ACTIONS: ReadonlySet<CronJobRecord["action"]> = new Set([
  "backup",
  "memory_flush",
  "update_review",
]);

/** Recurring work the operator set up. Also one catch-up run, but only for slots that passed since the schedule was last saved. */
const CRON_OPERATOR_CATCH_UP_ACTIONS: ReadonlySet<CronJobRecord["action"]> = new Set([
  "agent_turn",
  "task",
  "no_agent",
]);

const CRON_CATCH_UP_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

/** Slots after this instant may be caught up. NaN when the job does not catch up or has no recorded next run. */
function operatorCatchUpFloorMs(job: CronJobRecord, lastRunMs: number): number {
  if (!CRON_OPERATOR_CATCH_UP_ACTIONS.has(job.action) || !job.nextRunAt) return Number.NaN;
  // The recorded next run is itself the first slot that can have been missed.
  const nextRunMs = Date.parse(job.nextRunAt);
  // A run that ended inside that slot's window did not have to be for it: the covered slot decides.
  const endedInItsWindow = lastRunMs >= nextRunMs && lastRunMs < nextRunMs + CRON_DUE_WINDOW_MS;
  return Number.isFinite(lastRunMs) && !endedInItsWindow ? Math.max(nextRunMs - 1, lastRunMs) : nextRunMs - 1;
}

/** Everything about a job that decides when it runs next. */
function cronTimingKey(job: CronJobRecord): string {
  const { oneShot, eventWake } = job.actionConfig?.agentTurn ?? {};
  return JSON.stringify([job.schedule, job.endAt ?? null, oneShot ?? null, eventWake ?? null]);
}

/** The slot the due sweep started this run for; a run the operator started has none. */
function dueSlot(options: CronRunOptions): string | undefined {
  return options.reason === "scheduled_due" ? options.scheduledFor : undefined;
}

/**
 * The latest scheduled occurrence a job missed: after its last run, within the lookback, and not the window that is
 * open now (the ordinary due check owns that). A maintenance job that never ran waits for its first window.
 *
 * Operator schedules also start from the recorded next run. Creating, editing or switching on a schedule moves that
 * into the future, so doing so never runs a slot that had already passed. Commitment follow-ups never run late.
 */
export function findMissedCronOccurrence(
  job: CronJobRecord,
  now: Date,
  options: { coveredAt?: string } = {},
): string | undefined {
  const agentTurn = job.actionConfig?.agentTurn;
  if (agentTurn?.oneShot || agentTurn?.eventWake || agentTurn?.commitment) return undefined;
  const lastRunMs = job.lastRunAt ? Date.parse(job.lastRunAt) : Number.NaN;
  const afterMs = CRON_CATCH_UP_ACTIONS.has(job.action) ? lastRunMs : operatorCatchUpFloorMs(job, lastRunMs);
  if (!Number.isFinite(afterMs)) return undefined;
  const parsed = parseSimpleCronSchedule(job.schedule);
  // Every-minute schedules have no window to miss.
  if (!parsed || parsed.wildcardMinute || parsed.minute === undefined) return undefined;
  const floorMs = Math.max(afterMs, now.getTime() - CRON_CATCH_UP_LOOKBACK_MS);
  // Time zone offsets are whole quarter hours, so a window start in any zone falls on a UTC minute that matches the
  // schedule's minute modulo 15. Step back one quarter hour at a time from the latest such minute.
  const stepMs = 15 * 60_000;
  const nowMinuteMs = Math.floor(now.getTime() / 60_000) * 60_000;
  const utcMinute = new Date(nowMinuteMs).getUTCMinutes();
  const back = (((utcMinute - parsed.minute) % 15) + 15) % 15;
  for (let candidateMs = nowMinuteMs - back * 60_000; candidateMs > floorMs; candidateMs -= stepMs) {
    if (candidateMs + CRON_DUE_WINDOW_MS > now.getTime()) continue;
    const candidate = new Date(candidateMs);
    if (getZonedDateParts(candidate, parsed.timeZone ?? "UTC").minute !== parsed.minute) continue;
    if (!doesCronScheduleMatch(parsed, candidate)) continue;
    // A run earlier in the same window (a catch-up before the scheduled time, or Run now) already covered it.
    const coveredMs = options.coveredAt ? Date.parse(options.coveredAt) : lastRunMs;
    return Number.isFinite(coveredMs) &&
      cronRunWindowKey(parsed, candidate) === cronRunWindowKey(parsed, new Date(coveredMs))
      ? undefined
      : candidate.toISOString();
  }
  return undefined;
}

export function didCronJobRunInCurrentWindow(job: CronJobRecord, now: Date, coveredAt = job.lastRunAt): boolean {
  // One-shot deduplication belongs to its canonical occurrence identity, even
  // when the spec was edited or the selected instant falls in a DST fold.
  if (job.actionConfig?.agentTurn?.oneShot || job.actionConfig?.agentTurn?.eventWake) return false;
  if (!job.lastRunAt || !coveredAt) {
    return false;
  }
  const parsed = parseSimpleCronSchedule(job.schedule);
  if (!parsed) {
    return false;
  }
  const lastRun = new Date(coveredAt);
  if (Number.isNaN(lastRun.getTime())) {
    return false;
  }
  return cronRunWindowKey(parsed, now) === cronRunWindowKey(parsed, lastRun);
}

export function isCronJobBackedOff(job: CronJobRecord, now: Date): boolean {
  if (!job.backoffUntil) {
    return false;
  }
  const parsed = Date.parse(job.backoffUntil);
  return Number.isFinite(parsed) && parsed > now.getTime();
}

export function computeCronBackoffUntil(failedAt: Date, failureCount: number): string {
  const exponent = Math.max(0, Math.min(10, failureCount - 1));
  const delayMs = Math.min(CRON_BACKOFF_MAX_MS, CRON_BACKOFF_BASE_MS * 2 ** exponent);
  return new Date(failedAt.getTime() + delayMs).toISOString();
}

export function normalizeCronFailureMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const normalized = raw.replace(/\s+/g, " ").trim() || "Cron job failed.";
  const redacted = redactSecretText(normalized).value;
  return redacted.length > CRON_FAILURE_MESSAGE_MAX_LENGTH
    ? `${redacted.slice(0, CRON_FAILURE_MESSAGE_MAX_LENGTH - 3)}...`
    : redacted;
}

export function computeNextCronRunAt(schedule: string, from: Date, endAt?: string): string | undefined {
  const parsed = parseSimpleCronSchedule(schedule);
  if (!parsed) {
    return undefined;
  }
  const limit = endAt ? Date.parse(endAt) : undefined;
  const fromMinuteMs = Math.floor(from.getTime() / 60_000) * 60_000;
  for (let offsetMinutes = 1; offsetMinutes <= 60 * 24 * 30; offsetMinutes += 1) {
    const candidate = new Date(fromMinuteMs + offsetMinutes * 60_000);
    if (limit !== undefined && candidate.getTime() > limit) {
      return undefined;
    }
    if (doesCronScheduleMatch(parsed, candidate)) {
      return candidate.toISOString();
    }
  }
  return undefined;
}

/** The start of the due window open at this instant, by elapsed time, so it is still found past the hour or midnight. */
function openCronWindowStart(parsed: ReturnType<typeof parseSimpleCronSchedule>, at: Date): string | undefined {
  if (!parsed || parsed.wildcardMinute || parsed.minute === undefined) return undefined;
  const atMinuteMs = Math.floor(at.getTime() / 60_000) * 60_000;
  for (let backMs = 0; backMs < CRON_DUE_WINDOW_MS; backMs += 60_000) {
    const start = new Date(atMinuteMs - backMs);
    if (getZonedDateParts(start, parsed.timeZone ?? "UTC").minute !== parsed.minute) continue;
    return doesCronScheduleMatch(parsed, start) ? start.toISOString() : undefined;
  }
  return undefined;
}

function computeCronOccurrenceScheduledFor(job: CronJobRecord, observedAt: Date): string {
  if (job.actionConfig?.agentTurn?.oneShot) return job.actionConfig.agentTurn.oneShot.at;
  const parsed = parseSimpleCronSchedule(job.schedule);
  const windowStart = openCronWindowStart(parsed, observedAt);
  if (windowStart) return windowStart;
  const occurrence = new Date(observedAt);
  occurrence.setUTCSeconds(0, 0);
  if (parsed && !parsed.wildcardMinute && parsed.minute !== undefined) {
    const local = getZonedDateParts(observedAt, parsed.timeZone ?? "UTC");
    const minutesIntoWindow = Math.max(0, local.minute - parsed.minute);
    occurrence.setTime(occurrence.getTime() - minutesIntoWindow * 60_000);
  }
  return occurrence.toISOString();
}

function computeNextCronRunAfterOccurrence(job: CronJobRecord, scheduledFor: string): string | undefined {
  if (job.actionConfig?.agentTurn?.oneShot || job.actionConfig?.agentTurn?.eventWake) return undefined;
  const parsed = parseSimpleCronSchedule(job.schedule);
  const occurrenceMs = Date.parse(scheduledFor);
  if (!parsed || !Number.isFinite(occurrenceMs)) {
    return undefined;
  }
  // Fixed-minute schedules match a five-minute due window. Start the search at
  // its final minute so nextRunAt cannot point back into the occurrence that
  // was just admitted; wildcard-minute schedules intentionally advance once
  // per minute and therefore need no window offset. A run that ended outside
  // any window has none to skip, and skipping would step into the next one.
  const inWindow = !parsed.wildcardMinute && doesCronScheduleMatch(parsed, new Date(occurrenceMs));
  const windowOffsetMs = inWindow ? 4 * 60_000 : 0;
  return computeNextCronRunAt(job.schedule, new Date(occurrenceMs + windowOffsetMs), job.endAt);
}

/**
 * The next run after a run finished at finishedAt. A recurring job never points back into the due window it just used,
 * even when the run finished a few minutes into that window; one-shot and event jobs keep their own rule. An operator
 * schedule with a set hour that ran for an earlier slot has not used that window, so its slot is still the next run.
 */
export function computeNextCronJobRunAfterFinish(
  job: CronJobRecord,
  finishedAt: Date,
  slot?: string,
): string | undefined {
  if (job.actionConfig?.agentTurn?.oneShot || job.actionConfig?.agentTurn?.eventWake) {
    return computeNextCronJobRunAt(job, finishedAt, true);
  }
  const occurrence = computeCronOccurrenceScheduledFor(job, finishedAt);
  const parsed = parseSimpleCronSchedule(job.schedule);
  if (
    slot &&
    CRON_OPERATOR_CATCH_UP_ACTIONS.has(job.action) &&
    parsed?.hour !== undefined &&
    openCronWindowStart(parsed, finishedAt) &&
    Date.parse(slot) < Date.parse(occurrence) &&
    (!job.endAt || Date.parse(occurrence) <= Date.parse(job.endAt))
  )
    return occurrence;
  return computeNextCronRunAfterOccurrence(job, occurrence) ?? computeNextCronJobRunAt(job, finishedAt, true);
}

export function computeNextCronJobRunAt(
  job: Pick<CronJobRecord, "schedule" | "actionConfig" | "endAt">,
  from: Date,
  alreadyAdmitted = false,
): string | undefined {
  if (job.actionConfig?.agentTurn?.eventWake) return undefined;
  const once = job.actionConfig?.agentTurn?.oneShot;
  if (once)
    return !alreadyAdmitted && (!job.endAt || Date.parse(once.at) <= Date.parse(job.endAt)) ? once.at : undefined;
  return computeNextCronRunAt(job.schedule, from, job.endAt);
}

function doesCronScheduleMatch(parsed: NonNullable<ReturnType<typeof parseSimpleCronSchedule>>, date: Date): boolean {
  const timeZone = parsed.timeZone ?? "UTC";
  const window = getZonedDateParts(date, timeZone);
  if (!parsed.wildcardHour) {
    if (parsed.hourStep !== undefined) {
      if (window.hour % parsed.hourStep !== 0) {
        return false;
      }
    } else if (parsed.hour !== undefined && window.hour !== parsed.hour) {
      return false;
    }
  }
  if (!parsed.wildcardMinute) {
    if (parsed.minute === undefined || window.minute < parsed.minute || window.minute >= parsed.minute + 5) {
      return false;
    }
  }
  if (!parsed.wildcardWeekday && parsed.weekdays?.length && !parsed.weekdays.includes(window.weekday)) {
    return false;
  }
  return true;
}

function cronRunWindowKey(parsed: NonNullable<ReturnType<typeof parseSimpleCronSchedule>>, date: Date): string {
  const parts = getZonedDateParts(date, parsed.timeZone ?? "UTC");
  const hour = parsed.hour !== undefined ? parsed.hour : parts.hour;
  const minute = parsed.wildcardMinute ? parts.minute : (parsed.minute ?? parts.minute);
  return [parsed.timeZone ?? "UTC", parts.year, parts.month, parts.day, hour, minute].join(":");
}

function getZonedDateParts(
  date: Date,
  timeZone: string,
): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
} {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    weekday: "short",
  });
  const parts = formatter.formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? "";
  return {
    year: Number.parseInt(part("year"), 10),
    month: Number.parseInt(part("month"), 10),
    day: Number.parseInt(part("day"), 10),
    hour: Number.parseInt(part("hour"), 10),
    minute: Number.parseInt(part("minute"), 10),
    weekday: weekdayLabelToNumber(part("weekday")),
  };
}

export function normalizeCronWorkdir(value: string | undefined | null): string | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.length > 1024) {
    throw new Error("Cron workdir must be 1024 characters or less.");
  }
  return trimmed;
}

export function normalizeCronContextFrom(value: string | undefined | null): string | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  // Validate via existing id rules.
  return normalizeCronJobId(trimmed);
}

function weekdayLabelToNumber(label: string): number {
  switch (label.toLowerCase()) {
    case "sun":
      return 0;
    case "mon":
      return 1;
    case "tue":
      return 2;
    case "wed":
      return 3;
    case "thu":
      return 4;
    case "fri":
      return 5;
    default:
      return 6;
  }
}
