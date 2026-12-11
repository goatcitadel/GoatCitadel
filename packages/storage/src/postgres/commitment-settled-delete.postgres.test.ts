import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { AgentCommitmentRepository } from "../agent-commitment-repo.js";
import { POSTGRES_MIGRATIONS } from "./migrations.js";
import { applyPostgresMigrationsSync } from "./migrator.js";
import { PostgresSyncDatabaseClient } from "./sync.js";

const connectionString = process.env.GOATCITADEL_TEST_POSTGRES_URL?.trim();
const HELD = ["admitting", "admitted", "running", "waiting", "manual_reconciliation_required"];
const SETTLED = ["completed", "failed", "cancelled", "dead_lettered"];

async function withDatabase(action: (db: PostgresSyncDatabaseClient) => void): Promise<void> {
  assert.ok(connectionString);
  const database = `gc_commitment_delete_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString, max: 1 });
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  try {
    await admin.query(`CREATE DATABASE "${database}"`);
    const db = new PostgresSyncDatabaseClient({ database, connectionString: url.toString() });
    try {
      action(db);
    } finally {
      db.close();
      await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    }
  } finally {
    await admin.end();
  }
}

function assertSettledDelete(db: PostgresSyncDatabaseClient): void {
  const repo = new AgentCommitmentRepository(db);
  const row = repo.upsertByDedupe({
    commitmentId: "commitment",
    sessionId: "session",
    workspaceId: "workspace",
    kind: "check_in",
    dueAt: "2020-01-01T00:00:00.000Z",
    confidence: 0.9,
    dedupeKey: "follow-up",
    suggestedText: "How did it go?",
  });
  const run = repo.claimScheduledOccurrence({ commitmentId: row.commitmentId, expectedRevision: row.revision! });
  const deleteCommitment = () =>
    db.prepare("DELETE FROM agent_commitments WHERE commitment_id = ?").run(row.commitmentId);
  const setRunStatus = (status: string) =>
    db.prepare("UPDATE cron_runs SET status = ? WHERE run_id = ?").run(status, run.runId);

  for (const status of HELD) {
    setRunStatus(status);
    assert.throws(deleteCommitment, /cannot be deleted/u, status);
  }
  assert.throws(() => db.prepare("UPDATE agent_commitments SET suggested_text = 'tampered'").run(), /immutable/u);
  for (const status of SETTLED) {
    setRunStatus(status);
    db.exec("BEGIN");
    try {
      deleteCommitment();
      assert.equal(repo.get(row.commitmentId), undefined, status);
    } finally {
      db.exec("ROLLBACK");
    }
  }
  db.prepare("DELETE FROM cron_runs WHERE run_id = ?").run(run.runId);
  deleteCommitment();
  assert.equal(repo.get(row.commitmentId), undefined);
}

test(
  "PostgreSQL lets a deleted chat take a commitment once its occurrence run has finished",
  { skip: !connectionString },
  async () => {
    await withDatabase((db) => {
      applyPostgresMigrationsSync(db);
      assertSettledDelete(db);
    });
    await withDatabase((db) => {
      applyPostgresMigrationsSync(db, { migrations: POSTGRES_MIGRATIONS.filter(({ version }) => version <= 248) });
      applyPostgresMigrationsSync(db);
      assertSettledDelete(db);
    });
  },
);
