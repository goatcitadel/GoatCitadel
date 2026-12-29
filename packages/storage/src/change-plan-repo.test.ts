import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConflictError, isChangePlanRequest, changePlanPhaseForStatus } from "@goatcitadel/contracts";
import type { DatabaseClient } from "./db.js";
import { createDatabase } from "./sqlite.js";
import { createChangePlanSchema } from "./change-plan-schema.js";
import { ChangePlanRepository } from "./change-plan-repo.js";
import { ChatChangePlanRepository } from "./chat-change-plan-repo.js";

const files: string[] = [];
const databases: DatabaseClient[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const file of files.splice(0)) {
    fs.rmSync(path.dirname(file), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function createRepo(): { database: DatabaseClient; repo: ChangePlanRepository } {
  const dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-evolution-plan-")), "test.db");
  files.push(dbPath);
  const database = createDatabase({ dbPath });
  createChangePlanSchema(database);
  databases.push(database);
  return { database, repo: new ChangePlanRepository(database) };
}

function createPostgresFacade(database: DatabaseClient, preparedSql: string[]): DatabaseClient {
  return {
    ...database,
    dialect: "postgres",
    prepare(sql: string) {
      preparedSql.push(sql.replace(/\s+/gu, " ").trim());
      // Execute equivalent predicates only in this SQL-shape fixture. Real
      // PostgreSQL execution is covered by the dedicated repository proof.
      return database.prepare(
        sql.replace(
          /required_action_json::jsonb ->> '(kind|approvalId)'/gu,
          (_match, key: string) => `json_extract(required_action_json, '$.${key}')`,
        ),
      );
    },
  } as DatabaseClient;
}

function createModelPlan(repo: ChangePlanRepository, overrides: { idempotencyKey?: string; model?: string } = {}) {
  return repo.create({
    origin: { surface: "chat", workspaceId: "default", sessionId: "session-1", actorId: "operator-1" },
    request: { kind: "session_model", providerId: "openai", model: overrides.model ?? "gpt-5" },
    adapter: { adapterId: "model-selection", version: 1 },
    target: { ownerId: "chat_session_prefs", resourceId: "session-1", expectedRevision: 7 },
    title: "Use GPT-5 in this Chat",
    summary: "Switch this Chat to the selected model.",
    impact: "Only the current Chat changes.",
    risk: "safe",
    status: "awaiting_confirmation",
    requiredAction: {
      kind: "confirmation",
      actionId: "action-1",
      actionNonce: "nonce-that-must-be-consumed-once",
      title: "Confirm model",
      confirmationText: "Use GPT-5 only in this Chat.",
    },
    ...(overrides.idempotencyKey ? { idempotencyKey: overrides.idempotencyKey } : {}),
    expiresAt: "2099-01-01T00:00:00.000Z",
  });
}

describe("ChangePlanRepository", () => {
  it("reads a completed preference review unchanged after a switch becomes fixed, without authorizing new requests", () => {
    const { database, repo } = createRepo();
    const plan = createModelPlan(repo);
    const request = {
      kind: "runtime_configuration",
      change: {
        operation: "feature_preference_review",
        flags: ["memoryCorpusRecallV1Enabled", "replayOverridesV1Enabled"],
        decision: "inherit",
        fingerprint: "a".repeat(64),
      },
    };
    assert.equal(isChangePlanRequest(request), false);
    const write = database.prepare(`UPDATE change_plans SET kind='runtime_configuration', scope='runtime',
      request_json=@request, status=@status, phase=@phase, required_action_json=NULL, action_nonce_hash=NULL, action_snapshot_hash=NULL WHERE plan_id=@id`);
    const set = (status: "completed" | "applying") =>
      write.run({ request: JSON.stringify(request), status, phase: changePlanPhaseForStatus(status), id: plan.planId });
    set("completed");
    assert.deepEqual(repo.list({ workspaceId: "default" })[0]?.request, request);
    set("applying");
    assert.throws(() => repo.list({ workspaceId: "default" }), /Stored Change Plan request is invalid/);
    request.change.flags.push("unknown");
    set("completed");
    assert.throws(() => repo.list({ workspaceId: "default" }), /Stored Change Plan request is invalid/);
  });

  it("keeps optional status filters type-resolvable for PostgreSQL", () => {
    const { database } = createRepo();
    const preparedSql: string[] = [];
    const repo = new ChangePlanRepository(createPostgresFacade(database, preparedSql));

    repo.list({ workspaceId: "default" });
    repo.list({ workspaceId: "default", sessionId: "session-1" });

    const statusFilters = preparedSql.filter((sql) => sql.includes("FROM change_plans") && sql.includes("@status"));
    assert.equal(statusFilters.length, 2);
    for (const sql of statusFilters) {
      assert.match(sql, /CAST\(@status AS TEXT\) IS NULL OR status = @status/u);
    }
  });

  it("looks up only current approval waits, ignoring historical links and terminal plans", () => {
    const { repo } = createRepo();
    const plan = createModelPlan(repo);
    const waiting = repo.transition(plan.planId, {
      expectedRevision: plan.revision,
      status: "awaiting_approval",
      internal: true,
      requiredAction: {
        kind: "approval",
        actionId: "approval-action",
        actionNonce: "approval-action-nonce",
        title: "Approve reviewed change",
        risk: "caution",
        approvalId: "current-approval",
      },
      approvalRefs: ["old-approval", "current-approval"],
    });
    assert.deepEqual(repo.listAwaitingApproval("old-approval"), []);
    assert.deepEqual(
      repo.listAwaitingApproval("current-approval").map((item) => item.planId),
      [plan.planId],
    );
    assert.throws(() => repo.listAwaitingApproval("current-approval", 0));
    assert.throws(() => repo.listAwaitingApproval("current-approval", 501));
    assert.throws(() => repo.listAwaitingApproval("current-approval", NaN));
    repo.transition(plan.planId, {
      expectedRevision: waiting.revision,
      status: "cancelled",
      internal: true,
      requiredAction: null,
    });
    assert.deepEqual(repo.listAwaitingApproval("current-approval"), []);
  });

  it("enforces exact CAS and nonce-bound confirmation before releasing the target claim", () => {
    const { repo } = createRepo();
    const plan = createModelPlan(repo);

    assert.throws(
      () => repo.transition(plan.planId, { expectedRevision: 1, status: "applying", actionNonce: "wrong" }),
      (error: unknown) => error instanceof ConflictError,
    );
    assert.throws(
      () =>
        repo.transition(plan.planId, {
          expectedRevision: 1,
          status: "applying",
          actionNonce: "nonce-that-must-be-consumed-once",
          target: { ownerId: "different_owner", resourceId: "session-1", expectedRevision: 8 },
        }),
      (error: unknown) => error instanceof ConflictError,
    );
    const applying = repo.transition(plan.planId, {
      expectedRevision: 1,
      status: "applying",
      actionNonce: "nonce-that-must-be-consumed-once",
      requiredAction: null,
      target: { ...plan.target, expectedRevision: 8 },
      actorId: "operator-1",
    });
    assert.equal(applying.status, "applying");
    assert.equal(applying.target.expectedRevision, 8);
    assert.equal(applying.requiredAction, undefined);
    assert.throws(
      () =>
        repo.transition(plan.planId, {
          expectedRevision: 1,
          status: "applying",
          actionNonce: "nonce-that-must-be-consumed-once",
        }),
      (error: unknown) => error instanceof ConflictError,
    );
    const verifying = repo.transition(plan.planId, {
      expectedRevision: 2,
      status: "verifying",
      internal: true,
      evidenceRefs: ["owner:revision:8"],
    });
    const completed = repo.transition(plan.planId, {
      expectedRevision: verifying.revision,
      status: "completed",
      internal: true,
      result: { summary: "The model owner matches the approved plan." },
    });
    assert.equal(completed.status, "completed");
    assert.equal(repo.listActive().length, 0);
    assert.deepEqual(
      repo.listEvents(plan.planId).map((event) => event.toStatus),
      ["awaiting_confirmation", "applying", "verifying", "completed"],
    );
  });

  // R79: a failed step's own error text is stored beside the plain summary and read back; an over-long one is refused.
  it("stores a bounded failure detail beside the result summary", () => {
    const { repo } = createRepo();
    const plan = createModelPlan(repo);
    const applying = repo.transition(plan.planId, {
      expectedRevision: 1,
      status: "applying",
      actionNonce: "nonce-that-must-be-consumed-once",
      requiredAction: null,
    });
    const result = {
      summary: "Couldn't save Example. Trying again is safe.",
      failureCode: "connector_install_save_failed",
      failureDetail: "SQLITE_BUSY: database is locked",
    };
    assert.throws(
      () =>
        repo.transition(plan.planId, {
          expectedRevision: applying.revision,
          status: "failed",
          internal: true,
          result: { ...result, failureDetail: "x".repeat(301) },
        }),
      /result is not a bounded secret-free shape/u,
    );

    const failed = repo.transition(plan.planId, {
      expectedRevision: applying.revision,
      status: "failed",
      internal: true,
      result,
    });

    assert.deepEqual(failed.result, result);
    assert.deepEqual(repo.get(plan.planId).result, result);
  });

  it("deduplicates exact idempotent creates and denies competing target claims", () => {
    const { repo } = createRepo();
    const first = createModelPlan(repo, { idempotencyKey: "turn-1:tool-1" });
    const replay = createModelPlan(repo, { idempotencyKey: "turn-1:tool-1" });
    assert.equal(replay.planId, first.planId);
    assert.throws(
      () => createModelPlan(repo, { idempotencyKey: "turn-2:tool-1" }),
      (error: unknown) => error instanceof ConflictError,
    );
    assert.throws(
      () => createModelPlan(repo, { idempotencyKey: "turn-1:tool-1", model: "gpt-5-mini" }),
      (error: unknown) => error instanceof ConflictError,
    );
    repo.transition(first.planId, {
      expectedRevision: first.revision,
      status: "cancelled",
      actionNonce: "nonce-that-must-be-consumed-once",
    });
    const next = createModelPlan(repo, { idempotencyKey: "turn-2:tool-1" });
    assert.notEqual(next.planId, first.planId);
  });

  it("keeps event and link evidence append-only", () => {
    const { database, repo } = createRepo();
    const plan = createModelPlan(repo);
    assert.throws(() =>
      database.exec(`UPDATE change_plan_events SET event_type = 'tampered' WHERE plan_id = '${plan.planId}'`),
    );
    assert.throws(() => database.exec(`DELETE FROM change_plan_links WHERE plan_id = '${plan.planId}'`));
  });

  it("backfills legacy pending plans as manual-required without replaying them", () => {
    const { database, repo } = createRepo();
    const legacy = new ChatChangePlanRepository(database).create({
      sessionId: "legacy-session",
      requesterActorId: "operator-1",
      request: { kind: "session_model", providerId: "openai", model: "gpt-5" },
      expectedTargetRevision: 3,
      expiresAt: "2099-01-01T00:00:00.000Z",
      title: "Legacy model plan",
      summary: "A pending plan from the Chat-only ledger.",
    });
    assert.equal(repo.backfillLegacyChatPlans(), 1);
    assert.equal(repo.backfillLegacyChatPlans(), 0);
    const imported = repo.get(legacy.planId);
    assert.equal(imported.status, "manual_required");
    assert.equal(imported.result?.failureCode, "legacy_backfill_requires_replan");
    assert.equal(imported.origin.workspaceId, "default");
    assert.equal(repo.listEvents(imported.planId)[0]?.eventType, "legacy_chat_plan_imported");
  });
});
