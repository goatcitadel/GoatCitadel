import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { agentTestStoreTests } from "./agent-tests.test-support.js";
import { POSTGRES_MIGRATIONS } from "./postgres/migrations.js";
import { applyPostgresMigrationsSync } from "./postgres/migrator.js";
import { PostgresSyncDatabaseClient } from "./postgres/sync.js";

const connectionString = process.env.GOATCITADEL_TEST_POSTGRES_URL?.trim();

const catalog = (db: PostgresSyncDatabaseClient) => ({
  columns: db
    .prepare(
      `SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND table_name LIKE 'agent_test_%'
       ORDER BY table_name, column_name`,
    )
    .all(),
  constraints: db
    .prepare(
      `SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint
       WHERE conrelid::regclass::text LIKE 'agent_test_%' ORDER BY conname`,
    )
    .all(),
  indexes: db
    .prepare(
      `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename LIKE 'agent_test_%'
       ORDER BY indexname`,
    )
    .all(),
});

describe("tests of agents, on PostgreSQL", { skip: !connectionString }, () => {
  const databases: string[] = [];
  const clients: PostgresSyncDatabaseClient[] = [];
  let admin: Pool;
  let fresh: PostgresSyncDatabaseClient;
  let upgraded: PostgresSyncDatabaseClient;

  const createDatabase = async (): Promise<string> => {
    const database = `gc_agent_tests_${randomUUID().replaceAll("-", "")}`;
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
    fresh = connect(await createDatabase());
    applyPostgresMigrationsSync(fresh);
    upgraded = connect(await createDatabase());
    applyPostgresMigrationsSync(upgraded, {
      migrations: POSTGRES_MIGRATIONS.filter(({ version }) => version <= 258),
    });
    // A new database renders its first tables from today's SQLite schema. An older install has none of these.
    for (const table of ["reviews", "results", "runs", "cases"])
      upgraded.exec(`DROP TABLE IF EXISTS agent_test_${table}`);
    applyPostgresMigrationsSync(upgraded);
  });
  after(async () => {
    clients.forEach((client) => client.close());
    for (const database of databases) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin.end();
  });

  describe("in a new database", () => agentTestStoreTests(() => fresh));
  describe("in an upgraded database", () => agentTestStoreTests(() => upgraded));

  it("gives an upgraded install the same tables as a new one", () => {
    assert.equal(catalog(fresh).columns.length, 37);
    assert.equal(catalog(fresh).indexes.length, 9);
    assert.deepEqual(catalog(upgraded), catalog(fresh));
  });
});
