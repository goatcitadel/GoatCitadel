import type {
  ChatDelegationRunStatus,
  ChatDelegationStepStatus,
  ChatExecutionPlanStatus,
  ChatExecutionPlanStepStatus,
  ChatSessionWorkbenchWorktreeStatus,
  ChatToolRunRecord,
  CronJobAction,
  CronReviewRetry,
  CronReviewRetryOutcome,
  DurableChildWatcherState,
  TaskActivityType,
  TaskDeliverableType,
  TaskPriority,
} from "@goatcitadel/contracts";
import type { RunTraceAvailabilityState } from "@goatcitadel/mission-control-shared/api/durable";
import {
  humanizeToken,
  type StatusPresentation,
  type StatusTone,
} from "@goatcitadel/mission-control-shared/content/status-vocabulary";
import { knownApprovalActionName } from "../chat/chat-vocabulary";
import type { WorkRunAction } from "./work-run-control-guard";

/** Plain words for the Work area's wire enums. Typed records so a new enum value fails typecheck. */

const status = (label: string, tone: StatusTone): StatusPresentation => ({ label, tone });

/** Text colour for a notice whose outcome follows a returned status, so a failed result never reads as success. */
export const NOTICE_TONE_CLASS: Readonly<Record<StatusTone, string>> = {
  running: "text-status-running",
  waiting: "text-status-waiting",
  done: "text-status-done",
  failed: "text-status-failed",
  neutral: "text-fg-secondary",
};

/** Confirm-button verbs for reviewed run controls. */
export const RUN_ACTION_CONFIRM: Readonly<Record<WorkRunAction, string>> = {
  pause: "Pause run",
  resume: "Resume run",
  cancel: "Cancel run",
  retry: "Retry run",
  recover: "Recover run",
};

export const SCHEDULE_ACTION_LABELS: Readonly<Record<CronJobAction, string>> = {
  task: "Task",
  improvement: "Improvement",
  curator: "Curator",
  backup: "Backup",
  memory_flush: "Memory flush",
  memory_consolidation: "Memory consolidation",
  cost_report: "Cost report",
  update_review: "Update review",
  watchdog: "Watchdog",
  no_agent: "No agent",
  agent_turn: "Agent turn",
};

export function presentScheduleAction(action: CronJobAction | undefined): string {
  return action ? (SCHEDULE_ACTION_LABELS[action] ?? humanizeToken(action)) : "Action not reported";
}

/** Skip and partial reasons are open strings written by each schedule handler; humanize them as a fallback. */
export function presentScheduleReason(reason: string): string {
  return humanizeToken(reason);
}

export const TASK_PRIORITY_LABELS: Readonly<Record<TaskPriority, string>> = {
  low: "Low",
  normal: "Normal",
  high: "High",
  urgent: "Urgent",
};

export const TASK_ACTIVITY_LABELS: Readonly<Record<TaskActivityType, string>> = {
  spawned: "Created",
  updated: "Updated",
  completed: "Completed",
  file_created: "File created",
  status_changed: "Status changed",
  comment: "Comment",
  diagnostic: "Diagnostic",
  heartbeat: "Heartbeat",
  control: "Control",
  handoff: "Handoff",
  delivery: "Delivery",
};

export const TASK_DELIVERABLE_LABELS: Readonly<Record<TaskDeliverableType, string>> = {
  file: "File",
  url: "Link",
  artifact: "Artifact",
};

/** Lower-case words that complete "… evidence is …". */
export const EVIDENCE_STATE_WORDS: Readonly<Record<RunTraceAvailabilityState, string>> = {
  available: "available",
  not_available: "not available",
  unknown: "unknown",
};

export const PLAN_STATUSES: Readonly<Record<ChatExecutionPlanStatus, StatusPresentation>> = {
  drafted: status("Draft", "neutral"),
  ready: status("Ready", "neutral"),
  running: status("Running", "running"),
  completed: status("Done", "done"),
  partial: status("Partial", "waiting"),
  failed: status("Failed", "failed"),
  cancelled: status("Cancelled", "neutral"),
};

export const PLAN_STEP_STATUSES: Readonly<Record<ChatExecutionPlanStepStatus, StatusPresentation>> = {
  pending: status("Pending", "neutral"),
  running: status("Running", "running"),
  completed: status("Done", "done"),
  failed: status("Failed", "failed"),
  cancelled: status("Cancelled", "neutral"),
};

export const DELEGATION_RUN_STATUSES: Readonly<Record<ChatDelegationRunStatus, StatusPresentation>> = {
  running: status("Running", "running"),
  completed: status("Done", "done"),
  failed: status("Failed", "failed"),
  partial: status("Partial", "waiting"),
};

export const DELEGATION_STEP_STATUSES: Readonly<Record<ChatDelegationStepStatus, StatusPresentation>> = {
  pending: status("Pending", "neutral"),
  running: status("Running", "running"),
  completed: status("Done", "done"),
  failed: status("Failed", "failed"),
  skipped: status("Skipped", "neutral"),
  cancelled: status("Cancelled", "neutral"),
};

export const TOOL_RUN_STATUSES: Readonly<Record<ChatToolRunRecord["status"], StatusPresentation>> = {
  started: status("Running", "running"),
  executed: status("Done", "done"),
  blocked: status("Blocked", "waiting"),
  approval_required: status("Waiting on you", "waiting"),
  failed: status("Failed", "failed"),
};

/** A presenter that tolerates a value newer than this build: its own words, neutral tone. */
export function presentFrom<T extends string>(
  table: Readonly<Record<T, StatusPresentation>>,
  value: T,
): StatusPresentation {
  return table[value] ?? status(humanizeToken(value), "neutral");
}

export const WORKTREE_STATUS_LABELS: Readonly<Record<ChatSessionWorkbenchWorktreeStatus, string>> = {
  uninitialized: "Not set up",
  ready: "Ready",
  missing: "Missing",
  blocked: "Blocked",
};

export const WATCHER_STATE_LABELS: Readonly<Record<DurableChildWatcherState, string>> = {
  attached: "Watching",
  detached: "Detached",
  closed: "Closed",
};

export const SIGNAL_POSTURE_WORDS: Readonly<Record<"clean" | "degraded" | "unobserved", string>> = {
  clean: "clean",
  degraded: "degraded",
  unobserved: "unobserved",
};

export const LINEAGE_SOURCE_WORDS: Readonly<Record<"delegation_step" | "assistant_message", string>> = {
  delegation_step: "delegation step",
  assistant_message: "assistant message",
};

export const RECEIPT_OUTCOMES: Readonly<Record<"succeeded" | "failed" | "in_progress" | "unknown", string>> = {
  succeeded: "Succeeded",
  failed: "Failed",
  in_progress: "In progress",
  unknown: "Unknown",
};

export const RUN_ERROR_SOURCES: Readonly<Record<"durable_run" | "checkpoint" | "timeline" | "turn" | "tool", string>> =
  {
    durable_run: "Run",
    checkpoint: "Checkpoint",
    timeline: "Timeline",
    turn: "Turn",
    tool: "Tool",
  };

const ARTIFACT_KIND_LABELS: Readonly<Record<string, string>> = {
  markdown: "Markdown",
  html: "HTML",
  mermaid: "Diagram",
  code: "Code",
  text: "Text",
};

/** Artifact kinds are an open string on the trace; known ones get plain names. */
export function presentArtifactKind(kind: string): string {
  return ARTIFACT_KIND_LABELS[kind] ?? humanizeToken(kind);
}

const EXPORT_VALIDATION_LABELS: Readonly<Record<"ready_for_operator_import_review" | "blocked", string>> = {
  ready_for_operator_import_review: "Ready for your import review",
  blocked: "Blocked",
};

const IMPORT_COMPATIBILITY_LABELS: Readonly<Record<"not_verified", string>> = {
  not_verified: "Not verified",
};

const OTHER_LABEL = "Other";

const NOT_RECOGNISED_LABEL = "Not recognised";

const ownLabel = (labels: Readonly<Record<string, string>>, value: string): string =>
  Object.hasOwn(labels, value) ? labels[value]! : NOT_RECOGNISED_LABEL;

export const presentExportValidation = (value: string): string => ownLabel(EXPORT_VALIDATION_LABELS, value);
export const presentImportCompatibility = (value: string): string => ownLabel(IMPORT_COMPATIBILITY_LABELS, value);

/** Plain name of the action a run asked approval for. Kinds are open strings; an unknown one reads Other. */
export const presentApprovalKind = (kind: string): string => knownApprovalActionName(kind) ?? OTHER_LABEL;

/*
 * The Gateway records "cancelled by <actor>" when it cancels a run. What follows "by" is the caller it recorded: an
 * operator (the default operator, or a signed-in, paired or companion caller), or one of a few system causes. Text that
 * is none of these is left as recorded.
 */
const OPERATOR_ACTOR =
  /^(?:operator|anonymous|fanout:operator_stop|(?:auth|companion|device|ip|token|basic|loopback|background-task-rail):.+)$/iu;
const SYSTEM_CANCELLATIONS: Readonly<Record<string, string>> = {
  "fanout:parent_cancelled": "Cancelled because the run that started it was cancelled.",
  abort_signal: "Cancelled because the request that started it was stopped.",
  "worktree-lease-fence": "Cancelled by the system.",
};

export function presentRecordedCancellation(recorded: string | null | undefined): string | undefined {
  const match = /^cancelled by (\S+?)\.?$/iu.exec(recorded?.trim() ?? "");
  if (!match) return undefined;
  const actor = match[1]!;
  if (OPERATOR_ACTOR.test(actor)) return "Cancelled by an operator.";
  return Object.hasOwn(SYSTEM_CANCELLATIONS, actor) ? SYSTEM_CANCELLATIONS[actor] : undefined;
}

/** A scheduled command's failure as the Gateway records it: how the command ended, then the end of what it printed. */
const COMMAND_FAILURE =
  /^no_agent cron job failed: .+? \(exitCode=(-?\d+|null), timedOut=(true|false)(?:, spawnError=(\w+))?\)(?: stderr: ([\s\S]+))?$/u;

function presentCommandEnd(exitCode: string, timedOut: boolean, spawnError?: string): string {
  if (spawnError === "ENOENT") return "The command wasn't found.";
  if (spawnError) return `The command couldn't start (${spawnError}).`;
  if (timedOut) return "The command took too long and was stopped.";
  if (exitCode === "null") return "The command was stopped before it ended.";
  return `The command ended with exit code ${exitCode}.`;
}

/** Any failure other than a command's is recorded as a sentence already. */
export function presentRunFailure(recorded: string): string {
  const [, exitCode, timedOut, spawnError, printed] = COMMAND_FAILURE.exec(recorded) ?? [];
  if (!exitCode) return recorded;
  const end = presentCommandEnd(exitCode, timedOut === "true", spawnError);
  return printed ? `${end} It printed: ${printed}` : end;
}

export const SCHEDULER_REVIEW_STATUSES: Readonly<
  Record<"open" | "resolved" | "retrying" | "ignored", StatusPresentation>
> = {
  open: status("Needs review", "waiting"),
  resolved: status("Resolved", "done"),
  retrying: status("Retrying", "running"),
  ignored: status("Dismissed", "neutral"),
};

export const REVIEW_SEVERITY_LABELS: Readonly<Record<"low" | "medium" | "high" | "critical", string>> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  critical: "Critical",
};

/** What started a scheduler review item. The Gateway sends these as open strings, so an unknown value has no label. */
const REVIEW_TRIGGER_LABELS: Readonly<Record<string, string>> = {
  scheduled_due: "On its schedule",
  scheduled_run: "On its schedule",
  scheduler: "On its schedule",
  manual: "Started by hand",
  manual_run: "Started by hand",
  forced: "Run now",
  force_run: "Run now",
  watchdog: "Watchdog check",
  run_failed: "Run failed",
  run_unconfirmed: "Outcome unknown",
  agent_turn_profile_warning: "Profile warning",
  canonical_agent_turn_settlement: "Run finished",
};

const REVIEW_RETRY_OUTCOMES: Readonly<Record<CronReviewRetryOutcome, string>> = {
  completed: "The run finished.",
  failed: "The run failed.",
  cancelled: "The run was stopped.",
  skipped: "The run was skipped and did no work.",
  partial: "The run stopped before finishing all of its work.",
  flagged: "The run finished, but it needs review again.",
  unconfirmed: "It isn't known whether the run finished.",
  not_started: "GoatCitadel stopped before the run began.",
};

/** How a review item's last retry ended, with the reason its run recorded. */
export function presentReviewRetry({ outcome, message }: CronReviewRetry): string {
  if (!outcome) return "";
  const byReasonCode = outcome === "skipped" || outcome === "partial";
  const reason =
    message && byReasonCode
      ? `Reason: ${presentScheduleReason(message)}.`
      : (presentRecordedCancellation(message) ?? presentRunFailure(message ?? ""));
  return [REVIEW_RETRY_OUTCOMES[outcome], reason].filter(Boolean).join(" ");
}

/** The profile a scheduled agent run used. */
const REVIEW_PROFILE_LABELS: Readonly<Record<string, string>> = {
  scheduled_restricted: "Restricted for scheduled runs",
  creator_intersection: "Limited to what its creator may do",
  creator_profile_missing: "Creator profile missing",
  creator_profile_archived: "Creator profile archived",
  creator_profile_scope_mismatch: "Creator profile does not fit this schedule",
  creator_profile_invalid: "Creator profile not valid",
};

export const REVIEW_TRIGGER_FALLBACK = "Other trigger";
export const REVIEW_PROFILE_FALLBACK = "Not described here";
export const REVIEW_CHILD_STATE_FALLBACK = "Another state";

export const reviewTriggerLabel = (value: string): string => REVIEW_TRIGGER_LABELS[value] ?? REVIEW_TRIGGER_FALLBACK;
export const reviewProfileLabel = (value: string): string => REVIEW_PROFILE_LABELS[value] ?? REVIEW_PROFILE_FALLBACK;
