import {
  AGENT_RUN_ENDED_STATUSES,
  ConflictError,
  NotFoundError,
  ValidationError,
  type AgentActivityTotals,
  type AgentRun,
  type AgentRunOrigin,
  type AgentRunRating,
  type AgentRunStatus,
  type ChatTurnAgent,
} from "@goatcitadel/contracts";
import type { DatabaseClient } from "./db.js";

export interface AgentActivityFilter {
  workspaceId: string;
  agentId?: string;
  projectId?: string;
  model?: string;
  status?: AgentRunStatus;
  from?: string;
  to?: string;
  tests?: boolean;
}

/** One run as the records have it. Its agent's present name is the service's job. */
export type StoredAgentRun = Omit<AgentRun, "agentName" | "isBuiltin" | "appearance" | "sessionId"> & {
  /** The chat the work happened in, hidden or not. */
  workSessionId?: string;
  /** The chat to open: the one the work was asked for in. */
  sessionId: string;
  workTurnId?: string;
};

interface RunRow {
  execution_id: string;
  agent_id: string;
  role_id: string;
  agent_revision: number | string;
  origin: AgentRunOrigin;
  session_id: string;
  child_session_id: string | null;
  work_turn_id: string | null;
  test_id: string | null;
  project_id: string | null;
  status: AgentRunStatus;
  provider_id: string | null;
  model: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  rating: AgentRunRating["rating"] | null;
  rating_note: string | null;
  rated_at: string | null;
  assignment: string | null;
}

interface UseRow {
  calls: number | string | null;
  cost_usd: number | string | null;
  missing: number | string | null;
  covered: number | string | null;
  covered_local: number | string | null;
  input_tokens: number | string | null;
  output_tokens: number | string | null;
  tokens_missing: number | string | null;
  tool_calls: number | string | null;
  approvals: number | string | null;
}

/** Long enough for a row. The whole assignment is read with the run's details. */
const ASSIGNMENT_PREVIEW = 300;

const readStatus = (asksForMore: string) => `CASE
  WHEN e.step_id IS NOT NULL THEN CASE
    WHEN step.step_id IS NULL THEN 'no_record'
    WHEN step.status = 'pending' THEN 'queued'
    WHEN step.status = 'running' AND trace.status IN ('waiting_for_approval', 'waiting_for_user_input') THEN 'needs_you'
    WHEN step.status = 'running' AND ${asksForMore} THEN 'needs_you'
    WHEN step.status = 'running' THEN 'running'
    WHEN step.status = 'completed' AND trace.status = 'partial' THEN 'partial'
    WHEN step.status = 'completed' THEN 'finished'
    WHEN step.status = 'failed' THEN 'failed'
    ELSE 'stopped' END
  WHEN trace.turn_id IS NULL THEN 'no_record'
  WHEN trace.status = 'queued' THEN 'queued'
  WHEN trace.status IN ('waiting_for_approval', 'waiting_for_user_input') THEN 'needs_you'
  WHEN trace.status = 'completed' THEN 'finished'
  WHEN trace.status = 'partial' THEN 'partial'
  WHEN trace.status = 'failed' THEN 'failed'
  WHEN trace.status = 'cancelled' THEN 'stopped'
  ELSE 'running' END`;

/** A step nobody gave a title carries its role's name instead. */
const TITLE = "CASE WHEN step.label <> step.role THEN step.label END";

/** The same calls the cost pages count: sent, or possibly sent. */
const COUNTED = `(u.transport_status = 'accepted' OR (u.transport_status = 'dispatch_unknown'
  AND (u.dispatch_reconciliation IS NULL OR u.dispatch_reconciliation <> 'confirmed_not_dispatched')))`;
const UNBILLED = "u.cost_usd IS NULL AND u.usage_pool IN ('subscription', 'local')";

/** A worker has a chat of its own, so everything in it is its work, second tries included. */
const USE = `calls AS (
  SELECT run.execution_id, u.cost_usd, u.usage_pool, u.input_tokens, u.output_tokens FROM run
  JOIN model_usage_events AS u ON u.turn_id = run.work_turn_id WHERE run.child_session_id IS NULL AND ${COUNTED}
  UNION ALL
  SELECT run.execution_id, u.cost_usd, u.usage_pool, u.input_tokens, u.output_tokens FROM run
  JOIN model_usage_events AS u ON u.session_id = run.child_session_id WHERE ${COUNTED}
), model_use AS (
  SELECT u.execution_id, COUNT(*) AS calls, SUM(u.cost_usd) AS cost_usd,
    SUM(CASE WHEN u.cost_usd IS NULL AND u.usage_pool NOT IN ('subscription', 'local') THEN 1 ELSE 0 END) AS missing,
    SUM(CASE WHEN ${UNBILLED} THEN 1 ELSE 0 END) AS covered,
    SUM(CASE WHEN ${UNBILLED} AND u.usage_pool = 'local' THEN 1 ELSE 0 END) AS covered_local,
    SUM(u.input_tokens) AS input_tokens, SUM(u.output_tokens) AS output_tokens,
    SUM(CASE WHEN u.input_tokens IS NULL OR u.output_tokens IS NULL THEN 1 ELSE 0 END) AS tokens_missing
  FROM calls AS u GROUP BY u.execution_id
), tools AS (
  SELECT run.execution_id, t.approval_id FROM run
  JOIN chat_tool_runs AS t ON t.turn_id = run.work_turn_id WHERE run.child_session_id IS NULL
  UNION ALL
  SELECT run.execution_id, t.approval_id FROM run JOIN chat_tool_runs AS t ON t.session_id = run.child_session_id
), tool_use AS (
  SELECT execution_id, COUNT(*) AS tool_calls, COUNT(DISTINCT approval_id) AS approvals FROM tools GROUP BY execution_id
)`;

const CALLED_A_MODEL = "run.status IN ('finished', 'partial')";

/** What agents worked on, joined from the records the work left. Nothing here is a copy. */
export class AgentActivityRepository {
  public constructor(private readonly db: DatabaseClient) {}

  /** Newest first. */
  public list(filter: AgentActivityFilter, limit = 50, after?: string): { items: StoredAgentRun[]; next?: string } {
    const { sql, params } = this.select(filter, after);
    const rows = this.db
      .prepare(
        `WITH run AS (${sql} ORDER BY created_at DESC, execution_id DESC LIMIT @limit), ${USE}
         SELECT run.*, model_use.*, tool_use.tool_calls, tool_use.approvals, run.execution_id AS execution_id FROM run
         LEFT JOIN model_use ON model_use.execution_id = run.execution_id
         LEFT JOIN tool_use ON tool_use.execution_id = run.execution_id
         ORDER BY run.created_at DESC, run.execution_id DESC`,
      )
      .all<RunRow & UseRow>({ ...params, limit: limit + 1 });
    const items = rows.slice(0, limit).map(toRun);
    const last = items.at(-1);
    return { items, ...(rows.length > limit && last ? { next: `${last.createdAt}|${last.executionId}` } : {}) };
  }

  /** Every run the filter matches. */
  public readTotals(filter: AgentActivityFilter): AgentActivityTotals {
    const { sql, params } = this.select(filter);
    const rows = this.db
      .prepare(
        `WITH run AS (${sql}), ${USE}
         SELECT run.status AS status, COUNT(*) AS runs, SUM(model_use.cost_usd) AS cost_usd,
           SUM(CASE WHEN model_use.missing > 0 OR (model_use.calls IS NULL AND ${CALLED_A_MODEL}) THEN 1 ELSE 0 END)
             AS cost_missing,
           SUM(CASE WHEN model_use.cost_usd IS NULL AND model_use.missing = 0 THEN 1 ELSE 0 END) AS unbilled,
           SUM(model_use.input_tokens) AS input_tokens, SUM(model_use.output_tokens) AS output_tokens,
           SUM(CASE WHEN model_use.tokens_missing > 0 OR (model_use.calls IS NULL AND ${CALLED_A_MODEL})
             THEN 1 ELSE 0 END) AS tokens_missing,
           SUM(tool_use.tool_calls) AS tool_calls, SUM(tool_use.approvals) AS approvals,
           SUM(CASE WHEN run.rating = 'helpful' THEN 1 ELSE 0 END) AS helpful,
           SUM(CASE WHEN run.rating = 'not_helpful' THEN 1 ELSE 0 END) AS not_helpful
         FROM run LEFT JOIN model_use ON model_use.execution_id = run.execution_id
         LEFT JOIN tool_use ON tool_use.execution_id = run.execution_id
         GROUP BY run.status`,
      )
      .all<Record<string, number | string | null> & { status: AgentRunStatus }>(params);
    const sum = (key: string) => rows.reduce((total, row) => total + Number(row[key] ?? 0), 0);
    return {
      runs: sum("runs"),
      byStatus: Object.fromEntries(rows.map((row) => [row.status, Number(row.runs)])),
      ...(rows.some((row) => row.cost_usd !== null) ? { costUsd: sum("cost_usd") } : {}),
      costMissingRuns: sum("cost_missing"),
      unbilledRuns: sum("unbilled"),
      inputTokens: sum("input_tokens"),
      outputTokens: sum("output_tokens"),
      tokensMissingRuns: sum("tokens_missing"),
      toolCalls: sum("tool_calls"),
      approvals: sum("approvals"),
      helpful: sum("helpful"),
      notHelpful: sum("not_helpful"),
    };
  }

  /** The agents and models the saved runs of a workspace used. */
  public readOptions(workspaceId: string): { agents: { agentId: string; roleId: string }[]; models: string[] } {
    const { sql, params } = this.select({ workspaceId, tests: true });
    const rows = this.db
      .prepare(`WITH run AS (${sql}) SELECT DISTINCT agent_id, role_id, model FROM run`)
      .all<Pick<RunRow, "agent_id" | "role_id" | "model">>(params);
    return {
      agents: [...new Map(rows.map((row) => [row.agent_id, row.role_id]))].map(([agentId, roleId]) => ({
        agentId,
        roleId,
      })),
      models: [...new Set(rows.flatMap(({ model }) => (model ? [model] : [])))].sort(),
    };
  }

  /** One run with its whole assignment and why it failed. One elsewhere, or a test with hidden names, isn't found. */
  public get(workspaceId: string, executionId: string): StoredAgentRun & { request?: string; error?: string } {
    const { sql, params } = this.select({ workspaceId, tests: true, executionId });
    const row = this.db
      .prepare(
        `WITH run AS (${sql}), ${USE}
         SELECT run.*, model_use.*, tool_use.tool_calls, tool_use.approvals, run.execution_id AS execution_id FROM run
         LEFT JOIN model_use ON model_use.execution_id = run.execution_id
         LEFT JOIN tool_use ON tool_use.execution_id = run.execution_id`,
      )
      .get<RunRow & UseRow & { request: string | null; error: string | null }>(params);
    if (!row) throw new NotFoundError({ entity: "Agent run", id: executionId });
    return {
      ...toRun(row),
      ...(row.request ? { request: row.request } : {}),
      ...(row.error ? { error: row.error } : {}),
    };
  }

  /** Saves what a person thought of a run that has ended, or takes it away. */
  /** Which agent each of a chat's messages was admitted with. A test's chats stay out, so hidden names stay hidden. */
  public listTurnAgents(sessionId: string): Array<ChatTurnAgent & { turnId: string }> {
    return this.db
      .prepare(
        `SELECT e.turn_id, e.agent_id, agent.name
         FROM agent_executions AS e
         LEFT JOIN agent_profiles AS agent ON agent.agent_id = e.agent_id
         WHERE e.session_id = ? AND e.origin = 'chat' AND e.turn_id IS NOT NULL`,
      )
      .all<{ turn_id: string; agent_id: string; name: string | null }>(sessionId)
      .map((row) => ({ turnId: row.turn_id, agentId: row.agent_id, ...(row.name ? { name: row.name } : {}) }));
  }

  public rate(
    workspaceId: string,
    executionId: string,
    rating: AgentRunRating["rating"] | null,
    { note, actorId, now = new Date().toISOString() }: { note?: string; actorId?: string; now?: string } = {},
  ): void {
    this.db.transaction("immediate", () => {
      const run = this.get(workspaceId, executionId);
      if (run.origin === "test") throw new ConflictError({ message: "A test is scored on its own page." });
      if (!AGENT_RUN_ENDED_STATUSES.includes(run.status))
        throw new ConflictError({ message: "You can rate a run once it has ended." });
      this.db
        .prepare(
          `UPDATE agent_executions SET rating = @rating, rating_note = @note, rated_at = @ratedAt, rated_by = @actorId
           WHERE execution_id = @executionId`,
        )
        .run({
          executionId,
          rating,
          note: rating ? note || null : null,
          ratedAt: rating ? now : null,
          actorId: rating ? (actorId ?? null) : null,
        });
    });
  }

  private select(
    filter: Partial<AgentActivityFilter> & { executionId?: string },
    after?: string,
  ): { sql: string; params: Record<string, string> } {
    const { tests, ...only } = filter;
    const params: Record<string, string> = {};
    const where = (values: Record<string, string | undefined>, clauses: Record<string, string>) =>
      Object.entries(clauses).flatMap(([key, clause]) => {
        const value = values[key];
        if (value === undefined) return [];
        params[key] = value;
        return [clause];
      });
    const inner = [
      // Who wrote a test's answer stays hidden here as well, until its names are shown.
      tests ? "(e.origin <> 'test' OR test_run.names_hidden = 0)" : "e.origin <> 'test'",
      ...where(only, {
        workspaceId: "e.workspace_id = @workspaceId",
        executionId: "e.execution_id = @executionId",
        agentId: "e.agent_id = @agentId",
        projectId: "project.project_id = @projectId",
        from: "e.created_at >= @from",
        to: "e.created_at < @to",
      }),
    ];
    if (after !== undefined) {
      Object.assign(params, readCursor(after));
      inner.push("(e.created_at < @afterAt OR (e.created_at = @afterAt AND e.execution_id < @afterId))");
    }
    const outer = where(only, { status: "status = @status", model: "model = @model" });
    const objective = this.json("step.instruction_snapshot_json", "objective");
    // A worker can end its reply by asking for more files to work on. Its step then waits for that approval.
    const asksForMore = `(${this.json("step.work_result_json", "disposition")} = 'scope_expansion'
      AND ${this.json("step.work_result_json", "scopeExpansion", "decision")} IS NULL)`;
    const whole = only.executionId !== undefined;
    return {
      params,
      sql: `SELECT * FROM (
        SELECT e.execution_id, e.agent_id, e.role_id, e.agent_revision, e.origin, e.session_id, e.created_at, e.rating,
          e.rating_note, e.rated_at, step.child_session_id, COALESCE(step.child_turn_id, e.turn_id) AS work_turn_id,
          test_run.run_id AS test_id, project.project_id, ${readStatus(asksForMore)} AS status,
          COALESCE(${this.json("trace.routing_json", "effectiveProviderId")}, step.provider_id) AS provider_id,
          COALESCE(${this.json("trace.routing_json", "effectiveModel")}, trace.model, step.model) AS model,
          CASE WHEN step.status = 'pending' THEN NULL ELSE COALESCE(step.started_at, trace.started_at) END AS started_at,
          CASE WHEN step.step_id IS NULL THEN trace.finished_at ELSE step.finished_at END AS finished_at,
          SUBSTR(COALESCE(test_run.assignment, ${TITLE}, ${objective}, delegation.objective, asked.content), 1,
            ${ASSIGNMENT_PREVIEW}) AS assignment${
              whole
                ? `,
          COALESCE(test_run.assignment, ${objective}, delegation.objective, asked.content) AS request,
          COALESCE(step.error, ${this.json("trace.failure_json", "message")}) AS error`
                : ""
            }
        FROM agent_executions AS e
        LEFT JOIN chat_delegation_steps AS step ON step.step_id = e.step_id
        LEFT JOIN chat_delegation_runs AS delegation ON delegation.run_id = step.run_id
        LEFT JOIN chat_turn_traces AS trace ON trace.turn_id = COALESCE(step.child_turn_id, e.turn_id)
        LEFT JOIN chat_messages AS asked ON e.step_id IS NULL AND asked.message_id = trace.user_message_id
        LEFT JOIN chat_session_projects AS project ON project.session_id = e.session_id
        LEFT JOIN agent_test_results AS test ON e.origin = 'test' AND test.result_id = e.turn_id
        LEFT JOIN agent_test_runs AS test_run ON test_run.run_id = test.run_id
        WHERE ${inner.join(" AND ")}
      ) AS matching${outer.length ? ` WHERE ${outer.join(" AND ")}` : ""}`,
    };
  }

  /** A text value of a saved JSON object, or nothing when the JSON is damaged. */
  private json(column: string, ...path: string[]): string {
    return this.db.dialect === "postgres"
      ? `(CASE WHEN pg_input_is_valid(${column}, 'jsonb') THEN ${column}::jsonb #>> '{${path.join(",")}}' END)`
      : `(CASE WHEN json_valid(${column}) THEN json_extract(${column}, '$.${path.join(".")}') END)`;
  }
}

function readCursor(after: string): { afterAt: string; afterId: string } {
  const split = after.indexOf("|");
  const afterAt = after.slice(0, split);
  const afterId = after.slice(split + 1);
  if (split < 1 || !afterId || !Number.isFinite(Date.parse(afterAt)))
    throw new ValidationError({ field: "after", message: "This page link isn't valid. Load the list again." });
  return { afterAt, afterId };
}

function toRun(row: RunRow & UseRow): StoredAgentRun {
  const number = (value: number | string | null) => Number(value ?? 0);
  const calls = number(row.calls);
  const ended = AGENT_RUN_ENDED_STATUSES.includes(row.status);
  const durationMs =
    ended && row.started_at && row.finished_at ? Date.parse(row.finished_at) - Date.parse(row.started_at) : undefined;
  // A reply can't come from nothing, so without calls on record its use isn't known.
  const noCalls = !calls && (row.status === "finished" || row.status === "partial");
  const costMissing = number(row.missing) > 0 || noCalls;
  const workSessionId = row.child_session_id ?? (row.origin === "delegated" ? undefined : row.session_id);
  return {
    executionId: row.execution_id,
    agentId: row.agent_id,
    roleId: row.role_id,
    revision: Number(row.agent_revision),
    origin: row.origin,
    status: row.status,
    sessionId: row.session_id,
    ...(workSessionId ? { workSessionId } : {}),
    ...(row.work_turn_id ? { workTurnId: row.work_turn_id } : {}),
    ...(row.test_id ? { testId: row.test_id } : {}),
    ...(row.project_id ? { projectId: row.project_id } : {}),
    ...(row.assignment ? { assignment: row.assignment } : {}),
    ...(row.provider_id ? { providerId: row.provider_id } : {}),
    ...(row.model ? { model: row.model } : {}),
    createdAt: row.created_at,
    ...(row.started_at ? { startedAt: row.started_at } : {}),
    ...(row.finished_at ? { finishedAt: row.finished_at } : {}),
    ...(durationMs !== undefined && durationMs >= 0 ? { durationMs } : {}),
    ...(row.input_tokens === null ? {} : { inputTokens: Number(row.input_tokens) }),
    ...(row.output_tokens === null ? {} : { outputTokens: Number(row.output_tokens) }),
    ...(row.cost_usd === null ? {} : { costUsd: Number(row.cost_usd) }),
    tokensMissing: number(row.tokens_missing) > 0 || noCalls,
    costMissing,
    ...(!costMissing && row.cost_usd === null && number(row.covered)
      ? { unbilled: number(row.covered_local) === number(row.covered) ? ("local" as const) : ("subscription" as const) }
      : {}),
    toolCalls: number(row.tool_calls),
    approvals: number(row.approvals),
    ...(row.rating && row.rated_at
      ? { rating: { rating: row.rating, ...(row.rating_note ? { note: row.rating_note } : {}), ratedAt: row.rated_at } }
      : {}),
  };
}
