import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseClient } from "./db.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";

const catalog = (db: DatabaseClient) =>
  db
    .prepare(
      `SELECT type, name, sql FROM sqlite_schema
    WHERE tbl_name IN ('trigger_records', 'trigger_deliveries') ORDER BY type, name`,
    )
    .all();
const ledger = (db: DatabaseClient) =>
  db.prepare("SELECT version, name FROM schema_migrations ORDER BY version").all<{ version: number; name: string }>();
const seedTrigger = `INSERT INTO trigger_records
  (trigger_id, workspace_id, kind, enabled, job_id, max_per_minute, daily_run_cap,
   revision, created_by, created_at) VALUES (?, 'default', ?, 1, 'job', ?, 10, 1, 'operator', '2026-12-06')`;
const seedDelivery = `INSERT INTO trigger_deliveries
  (delivery_id, trigger_id, event_id, received_at, outcome) VALUES (?, ?, 'event', '2026-12-06', ?)`;

test("SQLite fresh and pre-trigger upgrade converge and enforce trigger constraints", (t) => {
  const files = new TempSqliteFiles();
  t.after(() => files.cleanup());
  const previousTemplate = process.env.GOATCITADEL_SQLITE_SCHEMA_TEMPLATE;
  process.env.GOATCITADEL_SQLITE_SCHEMA_TEMPLATE = "0";
  t.after(() => {
    if (previousTemplate === undefined) delete process.env.GOATCITADEL_SQLITE_SCHEMA_TEMPLATE;
    else process.env.GOATCITADEL_SQLITE_SCHEMA_TEMPLATE = previousTemplate;
  });

  const fresh = files.open({ dbPath: files.path("gc-trigger-fresh") });
  const upgradePath = files.path("gc-trigger-upgrade");
  const predecessor = files.open({ dbPath: upgradePath });
  predecessor.exec(`
    DROP TABLE IF EXISTS trigger_deliveries;
    DROP TABLE IF EXISTS trigger_records;
    DELETE FROM schema_migrations WHERE version >= 292;
    UPDATE memory_recall_state SET generation = 42 WHERE singleton = 1;
  `);
  assert.equal(ledger(predecessor).at(-1)?.version, 291);
  assert.deepEqual(catalog(predecessor), []);
  predecessor.close();
  const upgraded = files.open({ dbPath: upgradePath });

  for (const db of [fresh, upgraded]) {
    assert.deepEqual(
      ledger(db)
        .filter(({ version }) => version === 292 || version === 293)
        .map(({ version, name }) => [version, name]),
      [
        [292, "trigger_storage"],
        [293, "trigger_storage_convergence"],
      ],
    );
    const insertTrigger = db.prepare(seedTrigger);
    const insertDelivery = db.prepare(seedDelivery);
    insertTrigger.run("a", "gmail", 2);
    insertTrigger.run("b", "gmail", 2);
    assert.throws(() => insertTrigger.run("c", "unknown", 2), /CHECK constraint/i);
    assert.throws(() => insertTrigger.run("c", "gmail", 0), /CHECK constraint/i);
    insertDelivery.run("one", "a", "accepted");
    assert.throws(() => insertDelivery.run("two", "a", "accepted"), /UNIQUE constraint/i);
    insertDelivery.run("two", "b", "accepted");
    assert.throws(() => insertDelivery.run("three", "missing", "accepted"), /FOREIGN KEY constraint/i);
    assert.throws(() => insertDelivery.run("four", "a", "duplicate"), /CHECK constraint/i);
    const index = db
      .prepare("PRAGMA index_xinfo(idx_trigger_deliveries_recent)")
      .all<{ name: string; key: number; desc: number }>();
    assert.deepEqual(
      index.filter((column) => column.key).map((column) => [column.name, column.desc]),
      [
        ["trigger_id", 0],
        ["received_at", 1],
        ["delivery_id", 1],
      ],
    );
  }

  assert.deepEqual(catalog(fresh), catalog(upgraded));
  const before = { catalog: catalog(upgraded), ledger: ledger(upgraded) };
  upgraded.close();
  const reopened = files.open({ dbPath: upgradePath });
  assert.deepEqual({ catalog: catalog(reopened), ledger: ledger(reopened) }, before);
  assert.equal(
    reopened.prepare("SELECT generation FROM memory_recall_state WHERE singleton = 1").get<{ generation: number }>()
      ?.generation,
    42,
  );
  assert.equal(reopened.prepare("SELECT count(*) AS count FROM trigger_deliveries").get<{ count: number }>()?.count, 2);
});
