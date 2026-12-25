import {
  ConflictError,
  type ChatGoalCheckResult,
  type ChatGoalRunReason,
  type ChatGoalRunRecord,
  type ChatGoalRunStatus,
} from "@goatcitadel/contracts";
import type { DatabaseClient } from "./db.js";

const MICROS = 1_000_000;

/** The public goal plus what only the Gateway's goal driver needs. */
export interface StoredChatGoalRun extends ChatGoalRunRecord {
  /** Replies sent so far, for the first-reply check only. It is never shown and never a limit. */
  stepsUsed: number;
  /** The step turn the driver is waiting for. */
  stepTurnId?: string;
  /** Identifies the last failure, so the same one can be counted. */
  failureKey?: string;
  actorId: string;
  actorSource?: string;
}

export interface StartChatGoalRunInput {
  goalId: string;
  sessionId: string;
  workspaceId: string;
  goal: string;
  checkCommand?: string;
  checkFolder?: string;
  budgetUsd?: number;
  actorId: string;
  actorSource?: string;
  at: string;
}

export type ChatGoalRunPatch = Partial<
  Pick<
    StoredChatGoalRun,
    | "status"
    | "reason"
    | "detail"
    | "stepsUsed"
    | "costUsd"
    | "costLimitUsd"
    | "lastCheck"
    | "sameFailureCount"
    | "noProgressCount"
    | "failureKey"
    | "stepTurnId"
    | "lastTurnId"
  >
>;

type Count = number | bigint | string;

interface ChatGoalRunRow {
  session_id: string;
  goal_id: string;
  workspace_id: string;
  goal: string;
  check_command: string | null;
  check_folder: string | null;
  status: ChatGoalRunStatus;
  reason: ChatGoalRunReason | null;
  detail: string | null;
  budget_per_run_micros: Count | null;
  steps_used: Count;
  cost_micros: Count;
  cost_limit_micros: Count | null;
  last_check_json: string | null;
  failure_key: string | null;
  same_failure_count: Count;
  no_progress_count: Count;
  step_turn_id: string | null;
  last_turn_id: string | null;
  actor_id: string;
  actor_source: string | null;
  revision: Count;
  created_at: string;
  updated_at: string;
}

/** One goal per chat. Every change names the copy it was made from, so two writers can't overwrite each other. */
export class ChatGoalRunRepository {
  public constructor(private readonly db: DatabaseClient) {}

  /** Refuses while the chat's goal is running or paused; a finished goal is replaced. */
  public start(input: StartChatGoalRunInput): StoredChatGoalRun {
    const row = this.db
      .prepare(
        `
      INSERT INTO chat_goal_runs (
        session_id, goal_id, workspace_id, goal, check_command, check_folder, status,
        budget_per_run_micros, steps_used, cost_micros, cost_limit_micros, same_failure_count, no_progress_count,
        actor_id, actor_source, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, 0, 0, ?, 0, 0, ?, ?, 1, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        goal_id = excluded.goal_id, workspace_id = excluded.workspace_id, goal = excluded.goal,
        check_command = excluded.check_command, check_folder = excluded.check_folder, status = excluded.status,
        reason = NULL, detail = NULL,
        budget_per_run_micros = excluded.budget_per_run_micros, steps_used = 0,
        cost_micros = 0, cost_limit_micros = excluded.cost_limit_micros, last_check_json = NULL, failure_key = NULL,
        same_failure_count = 0, no_progress_count = 0, step_turn_id = NULL, last_turn_id = NULL,
        actor_id = excluded.actor_id, actor_source = excluded.actor_source, revision = 1,
        created_at = excluded.created_at, updated_at = excluded.updated_at
      WHERE chat_goal_runs.status IN ('done', 'ended')
      RETURNING *
    `,
      )
      .get<ChatGoalRunRow>(
        input.sessionId,
        input.goalId,
        input.workspaceId,
        input.goal,
        input.checkCommand ?? null,
        input.checkFolder ?? null,
        toMicrosOrNull(input.budgetUsd),
        toMicrosOrNull(input.budgetUsd),
        input.actorId,
        input.actorSource ?? null,
        input.at,
        input.at,
      );
    if (!row) throw new ConflictError({ message: "This chat already has a goal. End it before starting another." });
    return toRun(row);
  }

  public get(sessionId: string): StoredChatGoalRun | undefined {
    const row = this.db.prepare("SELECT * FROM chat_goal_runs WHERE session_id = ?").get<ChatGoalRunRow>(sessionId);
    return row && toRun(row);
  }

  public listRunning(limit: number): StoredChatGoalRun[] {
    return this.db
      .prepare("SELECT * FROM chat_goal_runs WHERE status = 'running' ORDER BY updated_at, session_id LIMIT ?")
      .all<ChatGoalRunRow>(limit)
      .map(toRun);
  }

  /** A key present in the patch is written, and `undefined` clears it. */
  public update(from: StoredChatGoalRun, patch: ChatGoalRunPatch, at: string): StoredChatGoalRun {
    const next = { ...from, ...patch };
    const row = this.db
      .prepare(
        `
      UPDATE chat_goal_runs SET
        status = ?, reason = ?, detail = ?, steps_used = ?, cost_micros = ?, cost_limit_micros = ?,
        last_check_json = ?, failure_key = ?, same_failure_count = ?, no_progress_count = ?, step_turn_id = ?,
        last_turn_id = ?, revision = revision + 1, updated_at = ?
      WHERE session_id = ? AND goal_id = ? AND revision = ?
      RETURNING *
    `,
      )
      .get<ChatGoalRunRow>(
        next.status,
        next.reason ?? null,
        next.detail ?? null,
        next.stepsUsed,
        toMicros(next.costUsd),
        toMicrosOrNull(next.costLimitUsd),
        next.lastCheck ? JSON.stringify(next.lastCheck) : null,
        next.failureKey ?? null,
        next.sameFailureCount,
        next.noProgressCount,
        next.stepTurnId ?? null,
        next.lastTurnId ?? null,
        at,
        from.sessionId,
        from.goalId,
        from.revision,
      );
    if (!row) throw new ConflictError({ message: "This goal changed. Refresh and try again." });
    return toRun(row);
  }
}

function toMicros(usd: number): number {
  return Math.round(usd * MICROS);
}

function toMicrosOrNull(usd: number | undefined): number | null {
  return usd === undefined ? null : toMicros(usd);
}

function toUsdOrNull(micros: Count | null): number | null {
  return micros === null ? null : Number(micros) / MICROS;
}

function toRun(row: ChatGoalRunRow): StoredChatGoalRun {
  return {
    goalId: row.goal_id,
    sessionId: row.session_id,
    workspaceId: row.workspace_id,
    goal: row.goal,
    ...optional("checkCommand", row.check_command),
    ...optional("checkFolder", row.check_folder),
    status: row.status,
    ...optional("reason", row.reason),
    ...optional("detail", row.detail),
    ...optional("budgetPerRunUsd", toUsdOrNull(row.budget_per_run_micros)),
    stepsUsed: Number(row.steps_used),
    costUsd: Number(row.cost_micros) / MICROS,
    ...optional("costLimitUsd", toUsdOrNull(row.cost_limit_micros)),
    ...(row.last_check_json ? { lastCheck: JSON.parse(row.last_check_json) as ChatGoalCheckResult } : {}),
    ...optional("failureKey", row.failure_key),
    sameFailureCount: Number(row.same_failure_count),
    noProgressCount: Number(row.no_progress_count),
    ...optional("stepTurnId", row.step_turn_id),
    ...optional("lastTurnId", row.last_turn_id),
    actorId: row.actor_id,
    ...optional("actorSource", row.actor_source),
    revision: Number(row.revision),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function optional<K extends string, V>(key: K, value: V | null): Partial<Record<K, V>> {
  return value === null ? {} : ({ [key]: value } as Partial<Record<K, V>>);
}
