const REVISIONS_TABLE = `
CREATE TABLE IF NOT EXISTS agent_profile_revisions (
  agent_id TEXT NOT NULL REFERENCES agent_profiles(agent_id) ON DELETE CASCADE,
  revision BIGINT NOT NULL,
  config_json TEXT NOT NULL,
  config_sha256 TEXT NOT NULL,
  source TEXT NOT NULL,
  actor_id TEXT,
  origin_agent_id TEXT,
  origin_revision BIGINT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, revision)
);
`;

// Every saved version of an agent's configuration. Rows are only ever added, and go when the agent is deleted. The
// PostgreSQL form matches how a new database renders the SQLite table, so new and upgraded installs match.
export const AGENT_PROFILE_REVISION_POSTGRES_SQL = `
ALTER TABLE agent_profiles ADD COLUMN IF NOT EXISTS revision BIGINT NOT NULL DEFAULT 1;
${REVISIONS_TABLE}`;

/** What an agent may use, beside its other settings. */
export const AGENT_PROFILE_ACCESS_POSTGRES_SQL = `
ALTER TABLE agent_profiles ADD COLUMN IF NOT EXISTS access_json TEXT;
`;

/** Which model an agent prefers, and the limits on one of its runs. */
export const AGENT_PROFILE_MODEL_LIMITS_POSTGRES_SQL = `
ALTER TABLE agent_profiles ADD COLUMN IF NOT EXISTS model_json TEXT;
ALTER TABLE agent_profiles ADD COLUMN IF NOT EXISTS limits_json TEXT;
`;

/** The icon and color Mission Control shows for an agent. */
export const AGENT_PROFILE_APPEARANCE_POSTGRES_SQL = `
ALTER TABLE agent_profiles ADD COLUMN IF NOT EXISTS appearance_json TEXT;
`;

export const AGENT_PROFILE_REVISION_SQLITE_SQL = REVISIONS_TABLE.replaceAll(/\bBIGINT\b/g, "INTEGER");
