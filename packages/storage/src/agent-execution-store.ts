import type { AgentReference } from "@goatcitadel/contracts";
import type { DatabaseClient } from "./db.js";

const EXECUTIONS_TABLE = `
CREATE TABLE IF NOT EXISTS agent_executions (
  execution_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  agent_revision BIGINT NOT NULL,
  config_sha256 TEXT NOT NULL,
  origin TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES chat_session_meta(session_id) ON DELETE CASCADE,
  turn_id TEXT,
  step_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_executions_agent ON agent_executions(agent_id, created_at);
CREATE INDEX IF NOT EXISTS idx_agent_executions_session ON agent_executions(session_id);
`;

// Which agent version each admitted Chat turn or delegated step used. It has no key to the agent, so the record outlives
// a deleted one. The PostgreSQL form matches how a new database renders the SQLite table.
export const AGENT_RUNTIME_POSTGRES_SQL = `
ALTER TABLE chat_session_prefs ADD COLUMN IF NOT EXISTS agent_id TEXT;
${EXECUTIONS_TABLE}`;

export const AGENT_ACTIVITY_INDEX_SQL =
  "CREATE INDEX IF NOT EXISTS idx_agent_executions_workspace ON agent_executions(workspace_id, created_at);";

/** What a person thought of one run, and the order the activity page reads runs in. */
export const AGENT_ACTIVITY_POSTGRES_SQL = `
ALTER TABLE agent_executions ADD COLUMN IF NOT EXISTS rating TEXT;
ALTER TABLE agent_executions ADD COLUMN IF NOT EXISTS rating_note TEXT;
ALTER TABLE agent_executions ADD COLUMN IF NOT EXISTS rated_at TEXT;
ALTER TABLE agent_executions ADD COLUMN IF NOT EXISTS rated_by TEXT;
${AGENT_ACTIVITY_INDEX_SQL}
`;
export const AGENT_ACTIVITY_COLUMNS = ["rating", "rating_note", "rated_at", "rated_by"] as const;

export const AGENT_EXECUTIONS_SQLITE_SQL = EXECUTIONS_TABLE.replaceAll(/\bBIGINT\b/g, "INTEGER");

/** Written in the transaction that admits the work. A row means the work was admitted, not that it succeeded. */
export class AgentExecutionStore {
  public constructor(private readonly db: DatabaseClient) {}

  public recordTurn(
    agent: AgentReference,
    { workspaceId, sessionId, turnId }: { workspaceId: string; sessionId: string; turnId: string },
    /** `test` marks a turn of an agent test, which doesn't count as the agent's work. */
    origin: "chat" | "test" = "chat",
  ): void {
    this.db
      .prepare(
        `INSERT INTO agent_executions (
           execution_id, agent_id, role_id, agent_revision, config_sha256, origin, workspace_id, session_id, turn_id,
           created_at
         ) VALUES (
           @executionId, @agentId, @roleId, @revision, @sha256, @origin, @workspaceId, @sessionId, @turnId, @createdAt
         )`,
      )
      .run({ ...rowOf(agent), executionId: `turn:${turnId}`, origin, workspaceId, sessionId, turnId });
  }

  /** The agent version a step was planned with. Nothing for a role without a saved agent. */
  public findStepAgent(stepId: string): AgentReference | undefined {
    const row = this.db
      .prepare("SELECT agent_id, role_id, agent_revision, config_sha256 FROM agent_executions WHERE execution_id = ?")
      .get<{
        agent_id: string;
        role_id: string;
        agent_revision: number | string;
        config_sha256: string;
      }>(`step:${stepId}`);
    return row
      ? {
          agentId: row.agent_id,
          roleId: row.role_id,
          revision: Number(row.agent_revision),
          sha256: row.config_sha256,
        }
      : undefined;
  }

  /** The session is the chat that delegated the work. The step names the worker's own chat once it starts. */
  public recordStep(
    agent: AgentReference,
    { stepId, runId, role }: { stepId: string; runId: string; role: string },
  ): void {
    if (agent.roleId !== role) throw new Error(`The agent ${agent.roleId} was given to a step for ${role}.`);
    const { changes } = this.db
      .prepare(
        `INSERT INTO agent_executions (
           execution_id, agent_id, role_id, agent_revision, config_sha256, origin, workspace_id, session_id, step_id,
           created_at
         )
         SELECT @executionId, @agentId, @roleId, CAST(@revision AS INTEGER), @sha256, 'delegated', meta.workspace_id,
           meta.session_id, @stepId, @createdAt
         FROM chat_delegation_runs AS run
         JOIN chat_session_meta AS meta ON meta.session_id = run.session_id
         WHERE run.run_id = @runId`,
      )
      .run({ ...rowOf(agent), executionId: `step:${stepId}`, stepId, runId });
    if (changes !== 1) throw new Error(`Delegation run ${runId} has no chat to record its agent under.`);
  }
}

function rowOf({ agentId, roleId, revision, sha256 }: AgentReference) {
  return { agentId, roleId, revision, sha256, createdAt: new Date().toISOString() };
}
