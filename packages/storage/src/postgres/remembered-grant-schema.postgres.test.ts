import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { ToolGrantRepository } from "../tool-grant-repo.js";
import { POSTGRES_MIGRATIONS } from "./migrations.js";
import { applyPostgresMigrationsSync } from "./migrator.js";
import { PostgresSyncDatabaseClient } from "./sync.js";

const connectionString = process.env.GOATCITADEL_TEST_POSTGRES_URL?.trim();
const COLUMNS = ["args_sha256", "last_used_at", "source_approval_id", "use_count"];

const catalog = (db: PostgresSyncDatabaseClient) =>
  db
    .prepare(
      `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'tool_grants'
         AND column_name IN ('args_sha256', 'last_used_at', 'source_approval_id', 'use_count')
       ORDER BY column_name`,
    )
    .all<{ column_name: string }>();

async function withDatabase<T>(
  action: (db: PostgresSyncDatabaseClient, connect: () => PostgresSyncDatabaseClient, url: string) => T | Promise<T>,
): Promise<T> {
  assert.ok(connectionString);
  const database = `gc_remembered_grant_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString, max: 1 });
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  try {
    await admin.query(`CREATE DATABASE "${database}"`);
    const connect = () => new PostgresSyncDatabaseClient({ database, connectionString: url.toString() });
    const db = connect();
    try {
      return await action(db, connect, url.toString());
    } finally {
      db.close();
      await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    }
  } finally {
    await admin.end();
  }
}

test("PostgreSQL fresh and upgraded tool grants match and record their uses", { skip: !connectionString }, async () => {
  const run = (upgraded: boolean) =>
    withDatabase((db) => {
      if (upgraded) {
        applyPostgresMigrationsSync(db, {
          migrations: POSTGRES_MIGRATIONS.filter(({ version }) => version <= 246),
        });
        // An install that was bootstrapped before these columns existed has none of them.
        for (const column of COLUMNS) db.exec(`ALTER TABLE tool_grants DROP COLUMN IF EXISTS ${column}`);
        assert.deepEqual(catalog(db), []);
      }
      applyPostgresMigrationsSync(db);
      const repo = new ToolGrantRepository(db);
      const grant = repo.createTtlForDuration(
        {
          toolPattern: "tests.run",
          decision: "allow",
          scope: "workspace",
          scopeRef: "default",
          createdBy: "operator",
          sourceApprovalId: "approval-1",
          argsSha256: "a".repeat(64),
        },
        60_000,
      );
      assert.equal(grant.useCount, 0);
      assert.equal(repo.consumeOne(grant.grantId), true);
      const used = repo.get(grant.grantId);
      assert.equal(used.useCount, 1);
      assert.equal(used.sourceApprovalId, "approval-1");
      assert.ok(Number.isFinite(Date.parse(used.lastUsedAt ?? "")));
      repo.revoke(grant.grantId, undefined, "operator");
      assert.equal(repo.consumeOne(grant.grantId), false);
      assert.equal(repo.get(grant.grantId).useCount, 1);
      return catalog(db);
    });
  const fresh = await run(false);
  assert.deepEqual(
    fresh.map(({ column_name }) => column_name),
    COLUMNS,
  );
  assert.deepEqual(await run(true), fresh);
});

test("PostgreSQL replaces remembered grants one at a time per scope", { skip: !connectionString }, () =>
  withDatabase((db, connect) => {
    applyPostgresMigrationsSync(db);
    const other = connect();
    try {
      other.exec("SET lock_timeout = '250ms'");
      const first = new ToolGrantRepository(db);
      const second = new ToolGrantRepository(other);
      const lockSecond = (scopeRef: string, scope: "global" | "workspace" = "workspace") =>
        other.transaction("immediate", () => second.lockActiveForReplacement(scope, scopeRef));
      const grant = db.transaction("immediate", () => {
        assert.deepEqual(first.lockActiveForReplacement("workspace", "default"), []);
        assert.throws(() => lockSecond(" default "), /lock timeout/u);
        assert.deepEqual(lockSecond("elsewhere"), []);
        assert.deepEqual(first.lockActiveForReplacement("global", "first"), []);
        assert.throws(() => lockSecond("second", "global"), /lock timeout/u);
        return first.create({
          toolPattern: "http.get",
          decision: "allow",
          scope: "workspace",
          scopeRef: "default",
          createdBy: "operator",
          constraints: { allowedHosts: ["docs.example.com"] },
          sourceApprovalId: "approval-1",
        });
      });
      assert.deepEqual(
        lockSecond(" default ").map(({ grantId }) => grantId),
        [grant.grantId],
      );
      assert.deepEqual(second.findActive(grant.grantId)?.constraints, { allowedHosts: ["docs.example.com"] });
      db.prepare("UPDATE tool_grants SET constraints_json = ? WHERE grant_id = ?").run(
        '{"allowedHosts":true}',
        grant.grantId,
      );
      assert.throws(() => second.findActive(grant.grantId), /Invalid stored tool grant constraints/);
      assert.throws(() => lockSecond("default"), /Invalid stored tool grant constraints/);
    } finally {
      other.close();
    }
  }),
);

test(
  "PostgreSQL evaluates grant lifetime and use timestamps after acquiring the lock",
  { skip: !connectionString },
  () =>
    withDatabase(async (db, _connect, url) => {
      applyPostgresMigrationsSync(db);
      const repo = new ToolGrantRepository(db);
      const pool = new Pool({ connectionString: url, max: 1 });
      const locker = await pool.connect();
      try {
        for (const operation of ["reserve", "consume"] as const) {
          const grant = repo.createTtlForDuration(
            { toolPattern: "tests.run", decision: "allow", scope: "global", createdBy: "operator" },
            2_000,
          );
          await locker.query("BEGIN");
          await locker.query("SELECT grant_id FROM tool_grants WHERE grant_id = $1 FOR UPDATE", [grant.grantId]);
          assert.ok(repo.findActive(grant.grantId));

          const release = locker.query("SELECT pg_sleep(3); COMMIT");
          try {
            if (operation === "reserve") {
              const reserved = db.transaction("immediate", () => repo.lockUnrevokedGrantForReservedUse(grant.grantId));
              assert.equal(reserved, undefined);
            } else {
              assert.equal(repo.consumeOne(grant.grantId), false);
              assert.equal(repo.get(grant.grantId).useCount, 0);
            }
          } finally {
            await release;
          }
        }

        const grant = repo.create({
          toolPattern: "tests.timestamp-fixture",
          decision: "allow",
          scope: "global",
          createdBy: "operator",
        });
        await locker.query("BEGIN");
        await locker.query("SELECT grant_id FROM tool_grants WHERE grant_id = $1 FOR UPDATE", [grant.grantId]);
        const firstUse = locker.query<{ last_used_at: string }>(`
          SELECT pg_sleep(1);
          UPDATE tool_grants
          SET use_count = use_count + 1,
              last_used_at = to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          WHERE tool_pattern = 'tests.timestamp-fixture'
          RETURNING last_used_at;
          COMMIT
        `);
        let consumed: boolean;
        try {
          consumed = repo.consumeOne(grant.grantId);
        } finally {
          await firstUse;
        }
        assert.equal(consumed, true);
        const results = await firstUse;
        assert.ok(Array.isArray(results));
        const recordedFirst = Date.parse(results[1]?.rows[0]?.last_used_at);
        const recordedSecond = repo.get(grant.grantId);
        assert.equal(recordedSecond.useCount, 2);
        assert.ok(Date.parse(recordedSecond.lastUsedAt ?? "") >= recordedFirst);
      } finally {
        await locker.query("ROLLBACK");
        locker.release();
        await pool.end();
      }
    }),
);
