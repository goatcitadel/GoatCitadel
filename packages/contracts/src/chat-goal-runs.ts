/** A goal GoatCitadel keeps working on in one chat until it is done, paused or stopped. */
export const CHAT_GOAL_STEP_CHOICES = [10, 20, 50] as const;
export const CHAT_GOAL_BUDGET_CHOICES = [1, 3, 10] as const;
export const DEFAULT_CHAT_GOAL_STEPS = 20;
export const DEFAULT_CHAT_GOAL_BUDGET_USD = 3;
/** The same failure this many times in a row pauses the goal. */
export const CHAT_GOAL_SAME_FAILURE_LIMIT = 3;
export const CHAT_GOAL_TEXT_MAX = 4_000;
export const CHAT_GOAL_COMMAND_MAX = 1_000;

export type ChatGoalRunStatus = "running" | "paused" | "done" | "ended";

export type ChatGoalRunReason =
  | "check_passed"
  | "not_checked"
  | "same_failure"
  | "steps_used"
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
  /** How many steps one start or one "Keep going" allows. */
  stepsPerRun: number;
  budgetPerRunUsd: number;
  stepsUsed: number;
  stepLimit: number;
  costUsd: number;
  costLimitUsd: number;
  lastCheck?: ChatGoalCheckResult;
  sameFailureCount: number;
  /** The newest turn this goal started. */
  lastTurnId?: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface ChatGoalRunStartInput {
  goal: string;
  checkCommand?: string;
  maxSteps: number;
  budgetUsd: number;
}

export type ChatGoalRunAction = "pause" | "keep_going" | "end";

export interface ChatGoalRunResponse {
  /** Whether a check command can be used now: the "Shell commands in Chat" setting is on. */
  checksAvailable: boolean;
  goalRun: ChatGoalRunRecord | null;
}
