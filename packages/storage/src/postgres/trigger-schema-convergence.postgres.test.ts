import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { PostgresDatabaseClient } from "./client.js";
import { POSTGRES_MIGRATIONS } from "./migrations.js";
import { applyPostgresMigrationsSync, runPostgresMigrations } from "./migrator.js";
import { PostgresSyncDatabaseClient } from "./sync.js";

const connectionString = process.env.GOATCITADEL_TEST_POSTGRES_URL?.trim();

async function withDatabase<T>(
  action: (db: PostgresSyncDatabaseClient, options: { database: string; connectionString: string }) => Promise<T>,
): Promise<T> {
  assert.ok(connectionString);
  const database = `gc_trigger_shape_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString, max: 1 });
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  const options = { database, connectionString: url.toString() };
  let created = false;
  try {
    await admin.query(`CREATE DATABASE "${database}"`);
    created = true;
    const db = new PostgresSyncDatabaseClient(options);
    try {
      return await action(db, options);
    } finally {
      db.close();
    }
  } finally {
    try {
      if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  }
}

const through = (head: number) => POSTGRES_MIGRATIONS.filter(({ version }) => version <= head);
const ledger = (db: PostgresSyncDatabaseClient) =>
  db
    .prepare("SELECT version, name FROM schema_migrations ORDER BY version")
    .all<{ version: number; name: string }>()
    .map(({ version, name }) => [Number(version), name]);
const catalog = (db: PostgresSyncDatabaseClient) => ({
  columns: db
    .prepare(
      `SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name IN ('trigger_records', 'trigger_deliveries')
    ORDER BY table_name, ordinal_position`,
    )
    .all(),
  constraints: db
    .prepare(
      `SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint
    WHERE conrelid IN (to_regclass('trigger_records'), to_regclass('trigger_deliveries')) ORDER BY conname`,
    )
    .all(),
  indexes: db
    .prepare(
      `SELECT indexname, indexdef FROM pg_indexes
    WHERE schemaname = current_schema() AND tablename IN ('trigger_records', 'trigger_deliveries')
    ORDER BY indexname`,
    )
    .all<{ indexname: string; indexdef: string }>(),
});

function insertTrigger(db: PostgresSyncDatabaseClient, id: string, kind = "gmail", cap = 2) {
  return db
    .prepare(
      `INSERT INTO trigger_records
    (trigger_id, workspace_id, kind, enabled, job_id, max_per_minute, daily_run_cap, revision, created_by, created_at)
    VALUES (?, 'default', ?, 1, 'job', ?, 10, 1, 'operator', '2026-12-06')`,
    )
    .run(id, kind, cap);
}

function insertDelivery(db: PostgresSyncDatabaseClient, id: string, trigger: string, outcome = "accepted") {
  return db
    .prepare(
      `INSERT INTO trigger_deliveries
    (delivery_id, trigger_id, event_id, received_at, outcome) VALUES (?, ?, 'event', '2026-12-06', ?)`,
    )
    .run(id, trigger, outcome);
}

test(
  "PostgreSQL fresh bootstrap and upgrade converge and enforce trigger constraints",
  { skip: !connectionString },
  async () => {
    const shapes = [];
    for (const upgrade of [false, true]) {
      shapes.push(
        await withDatabase(async (db, options) => {
          if (upgrade) {
            applyPostgresMigrationsSync(db, { migrations: through(241) });
            // v2 reads today's SQLite blueprint. Restore the predecessor's additive shape.
            db.exec(`DROP TABLE IF EXISTS trigger_deliveries;
            DROP TABLE IF EXISTS trigger_records;
            UPDATE memory_recall_state SET generation = 42 WHERE singleton = 1;`);
            assert.equal(ledger(db).at(-1)?.[0], 241);
            assert.deepEqual(catalog(db), { columns: [], constraints: [], indexes: [] });
            applyPostgresMigrationsSync(db);
          } else {
            const client = new PostgresDatabaseClient(options);
            try {
              assert.equal((await runPostgresMigrations(client)).latestVersion, 243);
            } finally {
              await client.close();
            }
          }
          const applied = ledger(db);
          assert.deepEqual(applied.slice(-2), [
            [242, "trigger_storage"],
            [243, "trigger_storage_convergence"],
          ]);
          insertTrigger(db, "a");
          insertTrigger(db, "b");
          assert.throws(() => insertTrigger(db, "c", "unknown"), /trigger_records_kind_check/i);
          assert.throws(() => insertTrigger(db, "c", "gmail", 0), /trigger_records_caps_check/i);
          insertDelivery(db, "one", "a");
          assert.throws(() => insertDelivery(db, "two", "a"), /idx_trigger_deliveries_trigger_event/i);
          insertDelivery(db, "two", "b");
          assert.throws(() => insertDelivery(db, "three", "missing"), /trigger_deliveries_trigger_id_fkey/i);
          assert.throws(() => insertDelivery(db, "four", "a", "duplicate"), /trigger_deliveries_outcome_check/i);
          const shape = catalog(db);
          assert.match(
            shape.indexes.find(({ indexname }) => indexname === "idx_trigger_deliveries_recent")?.indexdef ?? "",
            /\(trigger_id, received_at DESC, delivery_id DESC\)/u,
          );
          applyPostgresMigrationsSync(db);
          assert.deepEqual(ledger(db), applied);
          assert.deepEqual(catalog(db), shape);
          assert.equal(
            Number(db.prepare("SELECT count(*) AS count FROM trigger_deliveries").get<{ count: number }>()?.count),
            2,
          );
          if (upgrade) {
            assert.equal(
              Number(
                db
                  .prepare("SELECT generation FROM memory_recall_state WHERE singleton = 1")
                  .get<{ generation: number }>()?.generation,
              ),
              42,
            );
          }
          return shape;
        }),
      );
    }
    assert.deepEqual(shapes[0], shapes[1]);
  },
);

for (const duplicates of [false, true]) {
  test(
    `PostgreSQL trigger convergence ${duplicates ? "rolls back on historical duplicates" : "restores missing constraints"}`,
    { skip: !connectionString },
    async () => {
      await withDatabase(async (db) => {
        applyPostgresMigrationsSync(db, { migrations: through(241) });
        db.exec("DROP TABLE trigger_deliveries; DROP TABLE trigger_records;");
        applyPostgresMigrationsSync(db, { migrations: through(242) });
        const shape = catalog(db);
        insertTrigger(db, "a");
        insertDelivery(db, "one", "a");
        db.exec(`DROP INDEX idx_trigger_deliveries_trigger_event;
          ALTER TABLE trigger_records DROP CONSTRAINT IF EXISTS trigger_records_kind_check;
          ALTER TABLE trigger_deliveries DROP CONSTRAINT IF EXISTS trigger_deliveries_outcome_check;`);
        if (duplicates) {
          insertDelivery(db, "two", "a");
          const damaged = catalog(db);
          assert.throws(() => applyPostgresMigrationsSync(db), /idx_trigger_deliveries_trigger_event/i);
          assert.equal(ledger(db).at(-1)?.[0], 242);
          assert.deepEqual(catalog(db), damaged);
          assert.deepEqual(
            db
              .prepare("SELECT delivery_id FROM trigger_deliveries ORDER BY delivery_id")
              .all<{ delivery_id: string }>()
              .map(({ delivery_id }) => delivery_id),
            ["one", "two"],
          );
        } else {
          applyPostgresMigrationsSync(db);
          assert.equal(ledger(db).at(-1)?.[0], 243);
          assert.equal(
            db.prepare("SELECT delivery_id FROM trigger_deliveries").get<{ delivery_id: string }>()?.delivery_id,
            "one",
          );
          assert.throws(() => insertDelivery(db, "two", "a"), /idx_trigger_deliveries_trigger_event/i);
          assert.throws(() => insertTrigger(db, "b", "unknown"), /trigger_records_kind_check/i);
          assert.equal(catalog(db).indexes.length, shape.indexes.length);
        }
      });
    },
  );
}
