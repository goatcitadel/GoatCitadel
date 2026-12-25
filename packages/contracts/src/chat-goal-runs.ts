/** A goal GoatCitadel keeps working on in one chat until it is done, paused or stopped. */
/** The same failure this many times in a row pauses the goal. */
export const CHAT_GOAL_SAME_FAILURE_LIMIT = 3;
/** This many replies in a row that bring nothing new pause the goal. */
export const CHAT_GOAL_NO_PROGRESS_LIMIT = 3;
export const CHAT_GOAL_TEXT_MAX = 4_000;
export const CHAT_GOAL_COMMAND_MAX = 1_000;

const MICROS_PER_USD = 1_000_000;

/** Any amount from a cent up can be a goal's limit, as long as it can be kept exactly. */
export function isChatGoalBudgetUsd(value: number): boolean {
  const micros = Math.round(value * MICROS_PER_USD);
  return value >= 0.01 && Number.isSafeInteger(micros) && micros / MICROS_PER_USD === value;
}

export type ChatGoalRunStatus = "running" | "paused" | "done" | "ended";

export type ChatGoalRunReason =
  | "check_passed"
  | "not_checked"
  | "same_failure"
  | "no_progress"
  | "budget_used"
  | "needs_you"
  | "step_stopped"
  | "step_failed"
  | "check_blocked"
  | "paused_by_you";

export interface ChatGoalCheckResult {
  passed: boolean;
  /** Absent when the command could not run to the end, for example after a timeout. */
  exitCode?: number;
  /** What the command printed, already scrubbed of secrets and shortened. */
  output: string;
  checkedAt: string;
}

export interface ChatGoalRunRecord {
  goalId: string;
  sessionId: string;
  workspaceId: string;
  goal: string;
  checkCommand?: string;
  /** The folder the check command runs in, fixed when the goal starts. */
  checkFolder?: string;
  status: ChatGoalRunStatus;
  reason?: ChatGoalRunReason;
  /** A plain sentence for the reason, when there is more to say. */
  detail?: string;
  /** The amount the operator allowed per start or "Keep going". Absent when they set no limit. */
  budgetPerRunUsd?: number;
  /** What the goal's replies used at API prices, the running one included. A subscription is not billed for it. */
  costUsd: number;
  costLimitUsd?: number;
  lastCheck?: ChatGoalCheckResult;
  sameFailureCount: number;
  /** How many replies in a row brought nothing new. */
  noProgressCount: number;
  /** The newest turn this goal started. */
  lastTurnId?: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface ChatGoalRunStartInput {
  goal: string;
  checkCommand?: string;
  /** Absent means no limit. */
  budgetUsd?: number;
}

export type ChatGoalRunAction = "pause" | "keep_going" | "end";

export interface ChatGoalRunResponse {
  /** Whether a check command can be used now: the "Shell commands in Chat" setting is on. */
  checksAvailable: boolean;
  goalRun: ChatGoalRunRecord | null;
}
