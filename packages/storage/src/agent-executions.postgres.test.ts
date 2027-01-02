import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { setTimeout } from "node:timers/promises";
import { Pool } from "pg";
import { agentActivityTests } from "./agent-activity.test-support.js";
import { agentExecutionTests } from "./agent-executions.test-support.js";
import { agentNoteSetup, agentNoteTests } from "./agent-notes.test-support.js";
import { POSTGRES_MIGRATIONS } from "./postgres/migrations.js";
import { applyPostgresMigrationsSync } from "./postgres/migrator.js";
import { PostgresSyncDatabaseClient } from "./postgres/sync.js";

const connectionString = process.env.GOATCITADEL_TEST_POSTGRES_URL?.trim();

const catalog = (db: PostgresSyncDatabaseClient) => ({
  // The column an upgrade adds to the preferences, and the whole new table.
  columns: db
    .prepare(
      `SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND (table_name IN ('agent_executions', 'agent_notes', 'agent_note_chats') OR (table_name = 'chat_session_prefs' AND column_name = 'agent_id'))
       ORDER BY table_name, column_name`,
    )
    .all(),
  constraints: db
    .prepare(
      `SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint
       WHERE conrelid IN (to_regclass('agent_executions'), to_regclass('agent_notes'), to_regclass('agent_note_chats'))
       ORDER BY conname`,
    )
    .all(),
  indexes: db
    .prepare(
      `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename IN ('agent_executions', 'agent_notes', 'agent_note_chats')
       ORDER BY indexname`,
    )
    .all(),
});

describe("agents in admitted work, on PostgreSQL", { skip: !connectionString }, () => {
  const databases: string[] = [];
  const clients: PostgresSyncDatabaseClient[] = [];
  let admin: Pool;
  let fresh: PostgresSyncDatabaseClient;
  let freshUrl: string;
  let upgraded: PostgresSyncDatabaseClient;

  const createDatabase = async (): Promise<string> => {
    const database = `gc_agent_executions_${randomUUID().replaceAll("-", "")}`;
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
  /** Runs on its own connection, and keeps its locks for a while. */
  const changeSlowly = async (sql: string) => {
    const pool = new Pool({ connectionString: freshUrl, max: 1 });
    await pool.query(`BEGIN; ${sql}; SELECT pg_sleep(1.5); COMMIT`).finally(() => pool.end());
  };

  before(async () => {
    admin = new Pool({ connectionString, max: 1 });
    freshUrl = await createDatabase();
    fresh = connect(freshUrl);
    applyPostgresMigrationsSync(fresh);
    upgraded = connect(await createDatabase());
    applyPostgresMigrationsSync(upgraded, {
      migrations: POSTGRES_MIGRATIONS.filter(({ version }) => version <= 254),
    });
    // A new database renders its first tables from today's SQLite schema. An older install has none of these.
    upgraded.exec("DROP TABLE IF EXISTS agent_executions");
    upgraded.exec("DROP TABLE IF EXISTS agent_notes");
    upgraded.exec("DROP TABLE IF EXISTS agent_note_chats");
    upgraded.exec("ALTER TABLE chat_session_prefs DROP COLUMN IF EXISTS agent_id");
    applyPostgresMigrationsSync(upgraded);
  });
  after(async () => {
    clients.forEach((client) => client.close());
    for (const database of databases) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin.end();
  });

  describe("in a new database", () => {
    agentExecutionTests(() => fresh);
    agentActivityTests(() => fresh);
    agentNoteTests(() => fresh);
  });
  describe("in an upgraded database", () => {
    agentExecutionTests(() => upgraded);
    agentActivityTests(() => upgraded);
    agentNoteTests(() => upgraded);
  });

  it("never replaces or brings back a note that someone else is changing or deleting", async () => {
    for (const change of ["UPDATE agent_notes SET content = 'Newer'", "DELETE FROM agent_notes"]) {
      const { notes, workspaceId, newAgent, newChat, prepare, save } = agentNoteSetup(fresh);
      const [agentId, chat] = [newAgent(), newChat()];
      const { noteId, sourceHash } = save(agentId, chat);
      const replacing = { upsert: true, expectedItemId: noteId, expectedSourceHash: sourceHash };
      const binding = prepare(agentId, chat, "Tea", replacing);
      const changed = changeSlowly(`${change} WHERE note_id = '${noteId}'`);
      await setTimeout(600);
      assert.throws(
        () => notes.write({ binding, namespace: "default", title: "Tea", content: "Older", upsert: true }),
        /Read the current note/,
      );
      await changed;
      const left = notes.listForOperator(workspaceId, agentId).items.map(({ content }) => content);
      assert.deepEqual(left, change.startsWith("DELETE") ? [] : ["Newer"]);
    }
  });

  it("gives an upgraded install the same tables as a new one", () => {
    assert.equal(catalog(fresh).columns.length, 30);
    assert.equal(catalog(fresh).indexes.length, 7);
    assert.deepEqual(catalog(upgraded), catalog(fresh));
  });
});
