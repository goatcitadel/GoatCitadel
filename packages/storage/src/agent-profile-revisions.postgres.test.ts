import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { AgentProfileRepository } from "./agent-profile-repo.js";
import { agentProfileRevisionTests } from "./agent-profile-revisions.test-support.js";
import { POSTGRES_MIGRATIONS } from "./postgres/migrations.js";
import { applyPostgresMigrationsSync } from "./postgres/migrator.js";
import { PostgresSyncDatabaseClient } from "./postgres/sync.js";

const connectionString = process.env.GOATCITADEL_TEST_POSTGRES_URL?.trim();

const catalog = (db: PostgresSyncDatabaseClient) => ({
  // The column added to the profile table by an upgrade, and the whole new table.
  columns: db
    .prepare(
      `SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND (table_name = 'agent_profile_revisions' OR (table_name = 'agent_profiles' AND column_name = 'revision'))
       ORDER BY table_name, column_name`,
    )
    .all(),
  constraints: db
    .prepare(
      `SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint
       WHERE conrelid = to_regclass('agent_profile_revisions') ORDER BY conname`,
    )
    .all(),
});

describe("saved versions of an agent, on PostgreSQL", { skip: !connectionString }, () => {
  const databases: string[] = [];
  const clients: PostgresSyncDatabaseClient[] = [];
  let admin: Pool;
  let fresh: PostgresSyncDatabaseClient;
  let upgraded: PostgresSyncDatabaseClient;
  let freshUrl: string;

  const createDatabase = async (): Promise<string> => {
    const database = `gc_agent_revisions_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE DATABASE "${database}"`);
    databases.push(database);
    const target = new URL(connectionString!);
    target.pathname = `/${database}`;
    return target.toString();
  };
  const connect = (target: string): PostgresSyncDatabaseClient => {
    const client = new PostgresSyncDatabaseClient({
      database: new URL(target).pathname.slice(1),
      connectionString: target,
    });
    clients.push(client);
    return client;
  };

  before(async () => {
    admin = new Pool({ connectionString, max: 1 });
    freshUrl = await createDatabase();
    fresh = connect(freshUrl);
    applyPostgresMigrationsSync(fresh);
    upgraded = connect(await createDatabase());
    applyPostgresMigrationsSync(upgraded, {
      migrations: POSTGRES_MIGRATIONS.filter(({ version }) => version <= 253),
    });
    // A new database renders its first tables from today's SQLite schema. An older install has neither of these.
    upgraded.exec("DROP TABLE IF EXISTS agent_profile_revisions");
    upgraded.exec("ALTER TABLE agent_profiles DROP COLUMN IF EXISTS revision");
    upgraded
      .prepare(
        `INSERT INTO agent_profiles (agent_id, role_id, name, title, summary, specialties_json, default_tools_json,
           aliases_json, is_builtin, lifecycle_status, created_at, updated_at)
         VALUES ('older', 'older', 'Older', 'Before the history', 'Kept.', '[]', '[]', '[]', 0, 'active', @at, @at)`,
      )
      .run({ at: "2026-12-01T00:00:00.000Z" });
    applyPostgresMigrationsSync(upgraded);
  });
  after(async () => {
    clients.forEach((client) => client.close());
    for (const database of databases) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin.end();
  });

  describe("in a new database", () => agentProfileRevisionTests(() => fresh));
  describe("in an upgraded database", () => agentProfileRevisionTests(() => upgraded));

  it("gives an upgraded install the same tables as a new one, and keeps its agents", () => {
    assert.equal(catalog(fresh).columns.length, 10);
    assert.deepEqual(catalog(upgraded), catalog(fresh));
    const repo = new AgentProfileRepository(upgraded);
    repo.seedBuiltins([]);
    const [only, ...others] = repo.listRevisions("older").items;
    assert.deepEqual([only?.source, only?.createdAt, others], ["recorded", "2026-12-01T00:00:00.000Z", []]);
    assert.equal(repo.getRevision("older", 1).config.title, "Before the history");
  });

  it("waits for another writer, then builds on what it saved", async () => {
    const repo = new AgentProfileRepository(fresh);
    const { agentId } = repo.create({ roleId: `role-${randomUUID()}`, name: "One", title: "One", summary: "One" });
    const pool = new Pool({ connectionString: freshUrl, max: 1 });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE agent_profiles SET title = 'Theirs', updated_at = $2 WHERE agent_id = $1", [
        agentId,
        "2027-01-01T00:00:00.000Z",
      ]);
      const commit = client.query("SELECT pg_sleep(1); COMMIT");
      // Reading before the wait would miss their title and refuse this edit as stale.
      const saved = repo.update(agentId, { summary: "Mine" });
      await commit;
      assert.deepEqual([saved.title, saved.summary, saved.revision], ["Theirs", "Mine", 3]);
    } finally {
      client.release();
      await pool.end();
    }
    assert.deepEqual(
      repo.listRevisions(agentId).items.map(({ source }) => source),
      ["edited", "recorded", "created"],
    );
  });
});
