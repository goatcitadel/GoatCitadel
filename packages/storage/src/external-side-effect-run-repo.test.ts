import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { ExternalSideEffectRunRepository } from "./external-side-effect-run-repo.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";

const tempDbs = new TempSqliteFiles();

afterEach(() => tempDbs.cleanup());

function createRepo(): ExternalSideEffectRunRepository {
  const dbPath = tempDbs.path("goatcitadel-external-side-effect-run");
  return new ExternalSideEffectRunRepository(tempDbs.open({ dbPath }));
}

describe("approval-key receipt discovery", () => {
  it("finds historical candidates across catalog and scope drift without trusting the key as authority", () => {
    const repo = createRepo();
    const original = repo.createOrGet({
      workspaceId: "workspace-original",
      boundary: "comms_gmail_send",
      routePath: "external_side_effect:comms_gmail_send:custom.gmail:account:gmail.send",
      catalogId: "custom.gmail",
      connectionId: "account",
      actionId: "gmail.send",
      actorScope: "account",
      idempotencyKey: "communications:approval",
      payloadHash: "immutable-payload",
      requestPayload: { provider: "gmail", connectionId: "account", subject: "approved" },
    });
    const first = repo.findByIdempotencyKey("communications:approval");
    assert.equal(first.length, 1);
    assert.equal(first[0]?.runId, original.runId);
    assert.equal(first[0]?.workspaceId, "workspace-original");
    assert.equal(first[0]?.catalogId, "custom.gmail");
    assert.deepEqual(repo.findByIdempotencyKey("communications:other-approval"), []);
    for (let index = 0; index < 3; index += 1)
      repo.createOrGet({
        workspaceId: "foreign",
        boundary: "comms_smtp_send",
        routePath: `different-route-${index}`,
        connectionId: `foreign-${index}`,
        actionId: "smtp.send",
        actorScope: `foreign-${index}`,
        idempotencyKey: "communications:approval",
        payloadHash: "different-payload",
      });
    assert.equal(
      repo.findByIdempotencyKey("communications:approval").length,
      2,
      "bounded ambiguity evidence must never become a guessed success",
    );
  });
});
describe("ExternalSideEffectRunRepository", () => {
  it("persists pre-boundary intent and dedupes by route, idempotency key, and actor", () => {
    const repo = createRepo();
    const created = repo.createOrGet(
      {
        workspaceId: "workspace-1",
        boundary: "integration_operator_action",
        routePath: "external_side_effect:integration_operator_action:automation.activepieces:conn-1:trigger_webhook",
        catalogId: "automation.activepieces",
        connectionId: "conn-1",
        actionId: "trigger_webhook",
        actorScope: "conn-1",
        idempotencyKey: "operator-key",
        payloadHash: "payload-hash",
        requestPayload: {
          provider: "activepieces",
          payloadKeys: ["message"],
        },
      },
      "2026-05-31T10:00:00.000Z",
    );

    assert.equal(created.status, "claimed_not_sent");
    assert.equal(created.resumeState, "not_resumable");
    assert.equal(created.replayAttempt, "new");
    assert.equal(created.reversibility?.status, "replay_audit_only");
    assert.equal(created.reversibility?.label, "Replay audit only");
    assert.deepEqual(created.requestPayload, {
      provider: "activepieces",
      payloadKeys: ["message"],
    });

    const duplicate = repo.createOrGet(
      {
        boundary: "integration_operator_action",
        routePath: created.routePath,
        actorScope: "conn-1",
        idempotencyKey: "operator-key",
        payloadHash: "payload-hash",
      },
      "2026-05-31T10:00:01.000Z",
    );

    assert.equal(duplicate.runId, created.runId);
    assert.equal(repo.findByIdempotency(created.routePath, "operator-key", "conn-1")?.runId, created.runId);
    assert.equal(repo.listByWorkspace("workspace-1")[0]?.runId, created.runId);
  });

  it("promotes a preflight idempotency-unavailable row when governed execution becomes claimed", () => {
    const repo = createRepo();
    const input = {
      workspaceId: "workspace-ward",
      boundary: "integration_local_bridge_action",
      routePath: "external_side_effect:integration_local_bridge_action:productivity.apple-notes:conn-ward:write",
      catalogId: "productivity.apple-notes",
      connectionId: "conn-ward",
      actionId: "write",
      actorScope: "conn-ward",
      idempotencyKey: "ward-approved-key",
      payloadHash: "payload-hash",
      requestPayload: { provider: "local_bridge", actionId: "write" },
    };
    const refusal = repo.createOrGet(
      {
        ...input,
        status: "idempotency_unavailable",
        replayOutcome: "idempotency_unavailable",
        replayAttempt: "blocked",
      },
      "2026-05-31T10:00:00.000Z",
    );

    const mismatchedClaim = repo.createOrGet({
      ...input,
      payloadHash: "different-payload-hash",
      status: "claimed_not_sent",
      replayOutcome: "claimed",
      replayAttempt: "new",
    });
    assert.equal(mismatchedClaim.runId, refusal.runId);
    assert.equal(mismatchedClaim.status, "idempotency_unavailable");
    assert.equal(mismatchedClaim.payloadHash, "payload-hash");

    const claimed = repo.createOrGet(
      {
        ...input,
        status: "claimed_not_sent",
        replayOutcome: "claimed",
        replayAttempt: "new",
      },
      "2026-05-31T10:01:00.000Z",
    );

    assert.equal(claimed.runId, refusal.runId);
    assert.equal(claimed.status, "claimed_not_sent");
    assert.equal(claimed.replayOutcome, "claimed");
    assert.equal(claimed.replayAttempt, "new");
    assert.equal(claimed.resumeState, "not_resumable");
    assert.equal(repo.markExternalCallStarted(claimed.runId).status, "external_call_started");
  });

  it("tracks external-start, completion, evidence, and unknown-outcome failure states", () => {
    const repo = createRepo();
    const run = repo.createOrGet(
      {
        boundary: "integration_operator_action",
        routePath: "external_side_effect:integration_operator_action:productivity.trello:conn-2:write",
        catalogId: "productivity.trello",
        connectionId: "conn-2",
        actionId: "write",
        actorScope: "conn-2",
        idempotencyKey: "trello-key",
        payloadHash: "payload-hash",
      },
      "2026-05-31T10:00:00.000Z",
    );

    const started = repo.markExternalCallStarted(run.runId, {}, "2026-05-31T10:00:02.000Z");
    assert.equal(started.status, "external_call_started");
    assert.equal(started.attemptCount, 1);
    assert.equal(started.externalCallStartedAt, "2026-05-31T10:00:02.000Z");

    const failed = repo.markFailure(
      run.runId,
      {
        status: "unknown_external_outcome",
        errorText: "connection reset after request started",
        responsePayload: { provider: "trello" },
      },
      "2026-05-31T10:00:03.000Z",
    );
    assert.equal(failed.status, "unknown_external_outcome");
    assert.equal(failed.resumeState, "manual_review_unknown_external_outcome");
    assert.equal(failed.reversibility?.status, "manual_reconciliation");
    assert.equal(failed.errorText, "connection reset after request started");
    assert.deepEqual(failed.responsePayload, { provider: "trello" });

    const completed = repo.markCompleted(
      run.runId,
      {
        replayOutcome: "claimed",
        responsePayload: { id: "card-1" },
        externalReferenceId: "id:card-1",
        envelopeId: "env-1",
      },
      "2026-05-31T10:00:04.000Z",
    );
    assert.equal(completed.status, "completed");
    assert.equal(completed.resumeState, "completed");
    assert.equal(completed.reversibility?.status, "irreversible");
    assert.equal(completed.envelopeId, "env-1");
    assert.equal(completed.externalReferenceId, "id:card-1");

    const staleReconciliation = repo.markFailureIfStatus(
      run.runId,
      "external_call_started",
      {
        status: "unknown_external_outcome",
        errorText: "stale reconciler must not overwrite completion",
      },
      "2026-05-31T10:00:04.500Z",
    );
    assert.equal(staleReconciliation.status, "completed");
    assert.equal(staleReconciliation.resumeState, "completed");

    const attached = repo.attachEnvelope(run.runId, "env-2", "2026-05-31T10:00:05.000Z");
    assert.equal(attached.envelopeId, "env-2");
  });

  it("lists side-effect runs by connection within a workspace", () => {
    const repo = createRepo();
    const first = repo.createOrGet(
      {
        workspaceId: "workspace-1",
        boundary: "integration_operator_action",
        routePath: "external_side_effect:integration_operator_action:productivity.trello:conn-a:write",
        catalogId: "productivity.trello",
        connectionId: "conn-a",
        actionId: "write",
        actorScope: "conn-a",
        idempotencyKey: "trello-key-a",
        payloadHash: "payload-hash-a",
      },
      "2026-05-31T10:00:00.000Z",
    );
    const second = repo.createOrGet(
      {
        workspaceId: "workspace-1",
        boundary: "integration_operator_action",
        routePath: "external_side_effect:integration_operator_action:productivity.trello:conn-b:write",
        catalogId: "productivity.trello",
        connectionId: "conn-b",
        actionId: "write",
        actorScope: "conn-b",
        idempotencyKey: "trello-key-b",
        payloadHash: "payload-hash-b",
      },
      "2026-05-31T10:00:01.000Z",
    );
    repo.createOrGet(
      {
        workspaceId: "workspace-2",
        boundary: "integration_operator_action",
        routePath: "external_side_effect:integration_operator_action:productivity.trello:conn-a:write",
        catalogId: "productivity.trello",
        connectionId: "conn-a",
        actionId: "write",
        actorScope: "conn-a",
        idempotencyKey: "trello-key-c",
        payloadHash: "payload-hash-c",
      },
      "2026-05-31T10:00:02.000Z",
    );

    assert.deepEqual(
      repo.listByConnection("conn-a", { workspaceId: "workspace-1" }).map((item) => item.runId),
      [first.runId],
    );
    assert.deepEqual(
      repo.listByWorkspace("workspace-1").map((item) => item.runId),
      [second.runId, first.runId],
    );
  });

  it("records payload_mismatch runs with non-resumable resume state", () => {
    const repo = createRepo();
    const run = repo.createOrGet(
      {
        boundary: "integration_operator_action",
        routePath: "external_side_effect:integration_operator_action:productivity.trello:conn-3:write",
        catalogId: "productivity.trello",
        connectionId: "conn-3",
        actionId: "write",
        actorScope: "conn-3",
        idempotencyKey: "trello-key-mismatch",
        payloadHash: "payload-hash-b",
        status: "payload_mismatch",
      },
      "2026-05-31T10:00:00.000Z",
    );

    assert.equal(run.status, "payload_mismatch");
    // resumeStateForStatus(:374-391): payload_mismatch is its own terminal resume
    // state, distinct from "not_resumable" — it flags that the key was reused with a
    // different payload rather than a plain non-resumable claim outcome.
    assert.equal(run.resumeState, "payload_mismatch");
    // deriveExternalSideEffectRunReversibility(:336-372): payload_mismatch matches
    // neither the manual_reconciliation branch (not unknown_external_outcome) nor the
    // replay_audit_only branch (status isn't claimed_not_sent/failed_before_boundary
    // and resumeState isn't manual_retry_after_recorded_failure), so it falls through
    // to the irreversible default.
    assert.equal(run.reversibility?.status, "irreversible");
    assert.equal(run.reversibility?.label, "Cannot undo");
  });

  it("uses database time for stale status eligibility and transition", () => {
    const repo = createRepo();
    const run = repo.createOrGet(
      {
        workspaceId: "workspace-clock",
        boundary: "approved_external_runtime",
        routePath: "external_side_effect:approved_external_runtime:plugin.mutate:unknown_connection:approval-clock",
        catalogId: "plugin.mutate",
        actionId: "approval-clock",
        actorScope: "workspace-clock",
        idempotencyKey: "approved-external-runtime:approval-clock",
        payloadHash: "payload-hash-clock",
      },
      "1900-01-01T00:00:00.000Z",
    );

    assert.equal(repo.isStatusStale(run.runId, "claimed_not_sent", 5 * 60 * 1000), false);
    const fresh = repo.markFailureIfStatusStale(run.runId, "claimed_not_sent", 5 * 60 * 1000, {
      status: "unknown_external_outcome",
      errorText: "must remain fresh",
    });
    assert.equal(fresh.status, "claimed_not_sent");
  });

  function seedRun(repo: ExternalSideEffectRunRepository, key: string) {
    return repo.createOrGet({
      workspaceId: "workspace-replay",
      boundary: "approved_external_runtime",
      routePath: `external_side_effect:approved_external_runtime:plugin.mutate:unknown_connection:${key}`,
      catalogId: "plugin.mutate",
      actionId: key,
      actorScope: "workspace-replay",
      idempotencyKey: `approved-external-runtime:${key}`,
      payloadHash: `payload-hash-${key}`,
    });
  }

  it("attachReplayRecord writes once and getReplayRecord returns it", () => {
    const repo = createRepo();
    const run = seedRun(repo, "replay-once");
    assert.equal(repo.getReplayRecord(run.runId), undefined);
    assert.equal(repo.attachReplayRecord(run.runId, "sealed-one"), true);
    assert.equal(repo.attachReplayRecord(run.runId, "sealed-two"), false);
    assert.equal(repo.getReplayRecord(run.runId), "sealed-one");
    // The sealed column never leaks into the public record.
    assert.equal("replayRecordJson" in repo.get(run.runId), false);
  });

  it("markCompleted clears the sealed replay record", () => {
    const repo = createRepo();
    const run = seedRun(repo, "replay-clear");
    repo.attachReplayRecord(run.runId, "sealed");
    repo.markCompleted(run.runId, { externalReferenceId: "ref-1" });
    assert.equal(repo.getReplayRecord(run.runId), undefined);
  });

  it("hasReplayRecords reports whether any run still holds a sealed record", () => {
    const repo = createRepo();
    const run = seedRun(repo, "replay-presence");
    assert.equal(repo.hasReplayRecords(), false);
    repo.attachReplayRecord(run.runId, "sealed");
    assert.equal(repo.hasReplayRecords(), true);
    repo.markCompleted(run.runId, { externalReferenceId: "ref-1" });
    assert.equal(repo.hasReplayRecords(), false);
  });

  it("counts and discards only sealed records under another key", () => {
    const repo = createRepo();
    const current = "a".repeat(32);
    const mine = seedRun(repo, "replay-key-current");
    repo.attachReplayRecord(mine.runId, JSON.stringify({ v: 1, keyId: current }));
    assert.equal(repo.hasReplayRecords(), true);
    assert.equal(repo.hasReplayRecords(current), false);

    const other = seedRun(repo, "replay-key-other");
    repo.attachReplayRecord(other.runId, JSON.stringify({ v: 1, keyId: "b".repeat(32) }));
    const unnamed = seedRun(repo, "replay-key-unnamed");
    repo.attachReplayRecord(unnamed.runId, JSON.stringify({ v: 1 }));
    assert.equal(repo.hasReplayRecords(current), true);
    assert.equal(repo.discardReplayRecords(current), 2);
    assert.equal(repo.getReplayRecord(other.runId), undefined);
    assert.equal(repo.get(other.runId).runId, other.runId);
    assert.notEqual(repo.getReplayRecord(mine.runId), undefined);
    assert.equal(repo.discardReplayRecords(), 1);
    assert.equal(repo.hasReplayRecords(), false);
    assert.throws(() => repo.hasReplayRecords("%"), /32 hex digits/u);
  });

  it("markCompletedIfStatus settles only from the expected status", () => {
    const repo = createRepo();
    const run = seedRun(repo, "replay-cas");
    repo.attachReplayRecord(run.runId, "sealed");
    repo.markExternalCallStarted(run.runId);
    repo.markFailure(run.runId, { status: "unknown_external_outcome", errorText: "crossed" });

    const settled = repo.markCompletedIfStatus(run.runId, "unknown_external_outcome", {
      replayOutcome: "duplicate",
      externalReferenceId: "provider-ref",
    });
    assert.equal(settled.status, "completed");
    assert.equal(settled.externalReferenceId, "provider-ref");
    assert.equal(settled.replayOutcome, "duplicate");
    assert.equal(repo.getReplayRecord(run.runId), undefined);

    const again = repo.markCompletedIfStatus(run.runId, "unknown_external_outcome", {
      externalReferenceId: "other-ref",
    });
    assert.equal(again.status, "completed");
    assert.equal(again.externalReferenceId, "provider-ref");
  });

  it("markCompletedIfStatus leaves a non-matching row and its sealed record untouched", () => {
    const repo = createRepo();
    const run = seedRun(repo, "replay-cas-miss");
    repo.attachReplayRecord(run.runId, "sealed");
    const unchanged = repo.markCompletedIfStatus(run.runId, "unknown_external_outcome", {});
    assert.equal(unchanged.status, "claimed_not_sent");
    assert.equal(repo.getReplayRecord(run.runId), "sealed");
  });
});
