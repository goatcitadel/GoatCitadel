import type { SessionMeta } from "./session.js";

export type RealtimeEventType =
  | "session_event"
  | "tool_invoked"
  | "approval_created"
  | "approval_resolved"
  | "approval_explained"
  | "auth_device_request_created"
  | "auth_device_request_resolved"
  | "task_created"
  | "task_updated"
  | "task_deleted"
  | "activity_logged"
  | "deliverable_added"
  | "subagent_registered"
  | "subagent_updated"
  | "orchestration_event"
  | "remote_worker_changed"
  | "remote_worker_assignment_changed"
  | "system";

export type RealtimeEventClass = "domain_fact" | "operational_signal" | "ui_notification";
export type RealtimeEventAuthority = "retained_stream" | "durable_history" | "derived_projection";

export interface RealtimeEventLinks {
  sessionId?: string;
  turnId?: string;
  runId?: string;
  durableRunId?: string;
  proactiveRunId?: string;
  approvalId?: string;
  taskId?: string;
  workspaceId?: string;
  connectorId?: string;
  tokenId?: string;
  messageId?: string;
  workerId?: string;
  assignmentId?: string;
}

export interface RealtimeEvent {
  eventId: string;
  sequence: number;
  eventType: RealtimeEventType | string;
  source: string;
  timestamp: string;
  eventClass?: RealtimeEventClass;
  eventAuthority?: RealtimeEventAuthority;
  links?: RealtimeEventLinks;
  correlationId?: string;
  traceId?: string;
  originSurface?: string;
  payload: Record<string, unknown>;
}

export interface TaskStatusCount {
  status: string;
  count: number;
}

export interface SystemVitals {
  hostname: string;
  platform: string;
  release: string;
  uptimeSeconds: number;
  loadAverage: number[];
  cpuCount: number;
  memoryTotalBytes: number;
  memoryFreeBytes: number;
  memoryUsedBytes: number;
  processRssBytes: number;
  processHeapUsedBytes: number;
}

export interface DashboardState {
  timestamp: string;
  sessions: SessionMeta[];
  pendingApprovals: number;
  activeSubagents: number;
  taskStatusCounts: TaskStatusCount[];
  recentEvents: RealtimeEvent[];
  dailyCostUsd: number;
}

export type CronJobAction =
  | "task"
  | "improvement"
  | "curator"
  | "backup"
  | "memory_flush"
  | "memory_consolidation"
  | "cost_report"
  | "update_review"
  | "watchdog"
  | "no_agent"
  | "agent_turn";

export type CronWatchdogCheckId = "runtime_health" | "durable_dead_letters" | "channel_delivery_queue" | "mcp_posture";
export type CronWatchdogStatus = "ok" | "warning" | "error";

export interface CronWatchdogConfig {
  checkId?: CronWatchdogCheckId;
  severityThreshold?: Extract<CronWatchdogStatus, "warning" | "error">;
  notifyHomeChannel?: boolean;
}

export interface CronNoAgentDeliveryChannel {
  channelKey: string;
  target?: string;
}

export interface CronNoAgentConfig {
  command: string;
  args?: string[];
  timeoutMs?: number;
  deliveryChannel?: CronNoAgentDeliveryChannel;
}

/** How a scheduled `agent_turn` job delivers its assistant output to a channel. */
export type CronAgentTurnDeliverMode = "always" | "on_notify";

export interface CronAgentTurnConfig {
  /** Explicit Chat workspace, verified against this session and the job's active citadel at execution. */
  workspaceId?: string;
  /** Explicitly reviewed event binding; the event body never becomes instructions. */
  eventWake?: CronFollowThroughEventConfig;
  /** A single canonical occurrence at an absolute instant, retaining the selected zone for review. */
  oneShot?: { at: string; timezone: string };
  /** Internal reference to a frozen commitment owned by the canonical cron occurrence. */
  commitment?: import("./commitments.js").CommitmentOccurrenceReference;
  /**
   * Optional stable session id to run the scheduled turn in. When omitted, a
   * deterministic per-job cron session is created/reused.
   */
  sessionId?: string;
  /** Prompt sent to the model as the scheduled user message. Required, non-empty. */
  prompt: string;
  /** Channel the assistant reply is routed to after the turn completes. */
  deliveryChannel?: CronNoAgentDeliveryChannel;
  /**
   * `always` (default) delivers the assistant reply unconditionally; `on_notify`
   * only delivers when the turn output signals `{ notify: true }`.
   */
  deliverMode?: CronAgentTurnDeliverMode;
  /**
   * When true (or when autonomy is disabled via the master kill switch), the job
   * falls back to the legacy inert-inbox `task` behavior instead of waking the
   * model.
   */
  inertInboxFallback?: boolean;
  /**
   * Creator provenance, stamped when a job is created via the model-callable
   * `schedule.manage` tool (P1-F2). Carries the creating operator/actor and their
   * permission profile for ownership, anti-recursion, and audit. Fired turns still
   * use the restricted scheduled profile; profile intersection is not claimed.
   * Absent for system/operator-seeded cron jobs.
   */
  createdBy?: {
    /** Operator id of the creator (or system actor for autonomous creators). */
    operatorId?: string;
    /** Auth actor id of the creator, for the audit trail. */
    authActorId?: string;
    /** Permission profile the creator held, retained for audit and future profile-intersection support. */
    permissionProfileId?: string;
    /** Optional exact reviewed profile revision. New guided schedules park if it changes. */
    permissionProfileRevision?: string;
    /**
     * Job id of the turn that created this job, when created from inside another
     * scheduled turn. Used to enforce the depth-1 anti-recursion chain cap.
     */
    createdByJobId?: string;
    /** Chain depth (0 = created interactively; 1 = created by a scheduled turn). */
    depth?: number;
    /** Set when the chat that made the schedule had full web access off. Its runs keep that limit. */
    fullWebAccess?: false;
  };
}

export interface CronFollowThroughEventConfig {
  version: 1;
  eventType: "subagent.end" | import("./triggers.js").InboundTriggerEventType;
  /** Reviewed source identifier, a workspace hook or an inbound trigger. */
  hookId: string;
  workspaceId: string;
  sourceSessionId: string;
  /** Only server-recorded hook events at/after this reviewed start are considered. */
  notBefore: string;
  timezone: string;
}

export interface CronJobActionConfig {
  watchdog?: CronWatchdogConfig;
  noAgent?: CronNoAgentConfig;
  agentTurn?: CronAgentTurnConfig;
}

export interface CronWatchdogRunResult {
  status: CronWatchdogStatus;
  checkId: CronWatchdogCheckId;
  summary: string;
  details?: Record<string, unknown>;
  notifyHomeChannel?: boolean;
}

export interface CronJobRecord {
  jobId: string;
  revision: number;
  /** Canonical server receipt; excluded from config imports and public mutation inputs. */
  creatorAuthority?: CronJobCreatorAuthority;
  /** Monotonic fencing generation for canonical cron_runs admission. */
  executionGeneration?: number;
  /** Canonical non-terminal run currently holding this job generation. */
  activeRunId?: string;
  name: string;
  action: CronJobAction;
  actionConfig?: CronJobActionConfig;
  description?: string;
  schedule: string;
  enabled: boolean;
  endAt?: string;
  lastRunAt?: string;
  nextRunAt?: string;
  /** Read-only. Set when the list worked out nextRunAt from the schedule because the scheduler has not recorded one yet. Never stored. */
  nextRunProjected?: boolean;
  /** Read-only. For a Task schedule, the workspace the next run files its task in, resolved when listed (the citadel's current default workspace, else the installation default). Absent when it could not be read. Never stored. */
  taskDestinationWorkspaceId?: string;
  updatedAt?: string;
  workdir?: string;
  contextFrom?: string;
  /**
   * Citadel this job belongs to; absent means a global job. Execution fails closed
   * when the citadel is missing or archived, and agent turns run in its default workspace.
   */
  citadelId?: string;
  lastRunOutput?: string;
  lastRunId?: string;
  /** `skipped`: the run settled cleanly but its handler reported it did no work. */
  lastRunStatus?: "ok" | "failed" | "skipped";
  /** Signed evidence envelope recorded for the last run (cronEvidenceV1Enabled). */
  lastRunEvidenceEnvelopeId?: string;
  lastFailureAt?: string;
  lastFailure?: {
    message: string;
    code?: string;
  };
  failureCount?: number;
  backoffUntil?: string;
}

export interface CronJobCreatorAuthorityInput {
  actorId: string;
  source: "authenticated_operator" | "admitted_chat";
}

export interface CronJobCreatorAuthority extends CronJobCreatorAuthorityInput {
  version: "cron.creator-authority.v1";
  jobId: string;
  actionSha256: string;
}

export interface OperatorSummary {
  operatorId: string;
  sessionCount: number;
  activeSessions: number;
  lastActivityAt?: string;
}

/** How a retry's run ended. Only `completed` resolves the item it belongs to. */
export type CronReviewRetryOutcome =
  | "completed"
  | "failed"
  | "cancelled"
  | "skipped"
  | "partial"
  /** The run finished, but flagged something again. */
  | "flagged"
  /** Nobody can tell whether the run finished. */
  | "unconfirmed"
  /** GoatCitadel stopped before the run began. */
  | "not_started";

export interface CronReviewRetry {
  runId: string;
  /** The run the item was about before this retry. */
  previousRunId: string;
  startedAt: string;
  startedBy?: string;
  settledAt?: string;
  outcome?: CronReviewRetryOutcome;
  /** The recorded failure, or the reason code of a skipped or partial run. */
  message?: string;
  childDurableRunId?: string;
  /** Worked out on read: the run is held up, by an approval for example. */
  waiting?: boolean;
}

export interface CronReviewItem {
  itemId: string;
  jobId: string;
  runId: string;
  severity: "low" | "medium" | "high" | "critical";
  status: "open" | "resolved" | "retrying" | "ignored";
  summary: Record<string, unknown>;
  diff?: Record<string, unknown>;
  lastRetry?: CronReviewRetry;
  /** Worked out on read for an open item: why its schedule can't be run again now. */
  retryBlocked?: string;
  /** Worked out on read: the schedule doesn't run until this item is retried or dismissed. */
  holdsSchedule?: boolean;
  dismissedAt?: string;
  dismissedBy?: string;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
}

export interface CronRunDiff {
  diffId: string;
  runId: string;
  previousRunId?: string;
  diff: Record<string, unknown>;
  createdAt: string;
}
