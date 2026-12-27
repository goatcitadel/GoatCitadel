import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { ChatSessionMetaRepository } from "./chat-session-meta-repo.js";
import { ChatWorkClaimRepository } from "./chat-work-claim-repo.js";
import { chatWorkClaimTests, chatWorkFixture } from "./chat-work-claim.test-support.js";
import { POSTGRES_MIGRATIONS } from "./postgres/migrations.js";
import { applyPostgresMigrationsSync } from "./postgres/migrator.js";
import { PostgresSyncDatabaseClient } from "./postgres/sync.js";

const connectionString = process.env.GOATCITADEL_TEST_POSTGRES_URL?.trim();

const catalog = (db: PostgresSyncDatabaseClient) => ({
  columns: db
    .prepare(
      `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'chat_work_claims' ORDER BY ordinal_position`,
    )
    .all(),
  indexes: db
    .prepare(
      `SELECT indexname, indexdef FROM pg_indexes
       WHERE schemaname = current_schema() AND tablename = 'chat_work_claims' ORDER BY indexname`,
    )
    .all<{ indexname: string }>(),
  constraints: db
    .prepare(
      `SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint
       WHERE conrelid = to_regclass('chat_work_claims') ORDER BY conname`,
    )
    .all(),
});

describe("what chats are working on, on PostgreSQL", { skip: !connectionString }, () => {
  const databases: string[] = [];
  const clients: PostgresSyncDatabaseClient[] = [];
  let admin: Pool;
  let db: PostgresSyncDatabaseClient;
  let other: PostgresSyncDatabaseClient;
  let url: string;

  const createDatabase = async (): Promise<string> => {
    const database = `gc_chat_work_${randomUUID().replaceAll("-", "")}`;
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
    url = await createDatabase();
    db = connect(url);
    applyPostgresMigrationsSync(db);
    other = connect(url);
    other.exec("SET lock_timeout = '250ms'");
  });
  after(async () => {
    clients.forEach((client) => client.close());
    for (const database of databases) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin.end();
  });

  chatWorkClaimTests(() => db);

  it("gives an upgraded install the same table as a new one", async () => {
    const upgraded = connect(await createDatabase());
    applyPostgresMigrationsSync(upgraded, {
      migrations: POSTGRES_MIGRATIONS.filter(({ version }) => version <= 252),
    });
    // A new database renders its first tables from today's SQLite schema. An older install has none of this one.
    upgraded.exec("DROP TABLE IF EXISTS chat_work_claims");
    applyPostgresMigrationsSync(upgraded);
    const fresh = catalog(db);
    assert.equal(fresh.columns.length, 10);
    assert.equal(fresh.indexes.length, 5);
    assert.deepEqual(catalog(upgraded), fresh);
    const work = chatWorkFixture(upgraded);
    assert.equal(work.note(work.turn(work.chat()), "file", randomUUID(), "notes.md"), true);
  });

  it("makes one of two chats that start the same search at the same moment follow the other", async () => {
    const work = chatWorkFixture(db);
    const [first, second] = [work.turn(work.chat()), work.turn(work.chat())];
    const [search, claimId] = [randomUUID(), `claim-${randomUUID()}`];
    const row = db.prepare("SELECT lease_owner_id FROM durable_runs WHERE run_id = ?").get<{
      lease_owner_id: string;
    }>(first.runId);
    const pool = new Pool({ connectionString: url, max: 1 });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO chat_work_claims
           (claim_id, workspace_id, session_id, run_id, lease_owner_id, kind, work_key, created_at)
         VALUES ($1, 'default', $2, $3, $4, 'search', $5, '2026-12-25T10:00:00.000Z')`,
        [claimId, first.sessionId, first.runId, row?.lease_owner_id, search],
      );
      // The other chat has inserted its search but not committed it, so the first look finds nothing.
      const commit = client.query("SELECT pg_sleep(1); COMMIT");
      const theirs = work.claimSearch(second, search);
      await commit;
      assert.equal(theirs.state === "theirs" && theirs.searchId, claimId);
    } finally {
      client.release();
      await pool.end();
    }
  });

  it("never leaves a claim behind when a chat is archived at the same moment", () => {
    const work = chatWorkFixture(db);
    const caller = work.turn(work.chat());
    const file = randomUUID();
    const archive = (target: PostgresSyncDatabaseClient) =>
      new ChatSessionMetaRepository(target).patch(
        caller.sessionId,
        { lifecycleStatus: "archived", archivedAt: "2026-12-25T10:05:00.000Z" },
        "2026-12-25T10:05:00.000Z",
      );
    const note = (target: PostgresSyncDatabaseClient) =>
      new ChatWorkClaimRepository(target).note({
        claimId: `claim-${randomUUID()}`,
        ...caller,
        kind: "file",
        workKey: file,
        at: "2026-12-25T10:05:00.000Z",
      });
    // Whichever comes second waits for the first to finish.
    db.transaction("immediate", () => {
      assert.equal(note(db), true);
      assert.throws(() => archive(other), /lock timeout/u);
    });
    db.transaction("immediate", () => {
      archive(db);
      assert.throws(() => note(other), /lock timeout/u);
    });
    assert.equal(work.count(caller.sessionId), 0);
    assert.equal(note(other), false);
  });
});
