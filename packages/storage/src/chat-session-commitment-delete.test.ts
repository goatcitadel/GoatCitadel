import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "node:test";
import { ConflictError } from "@goatcitadel/contracts";
import { Storage } from "./index.js";

const storages: Storage[] = [];
const roots: string[] = [];

afterEach(() => {
  for (const storage of storages.splice(0)) storage.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function createStorage(): Storage {
  const root = path.join(os.tmpdir(), `goatcitadel-commitment-delete-${randomUUID()}`);
  fs.mkdirSync(root, { recursive: true });
  roots.push(root);
  const storage = new Storage({
    dbPath: path.join(root, "storage.db"),
    transcriptsDir: path.join(root, "transcripts"),
    auditDir: path.join(root, "audit"),
  });
  storages.push(storage);
  return storage;
}

function seedFiredTimer(storage: Storage): { commitmentId: string; runId: string } {
  storage.sessions.upsert({
    sessionId: "session-a",
    sessionKey: "mission:operator:session-a",
    kind: "dm",
    channel: "mission",
    account: "operator",
    timestamp: "2026-12-11T00:00:00.000Z",
  });
  storage.chatSessionMeta.ensure("session-a", "2026-12-11T00:00:00.000Z", "workspace-a");
  const row = storage.agentCommitments.upsertByDedupe({
    commitmentId: "timer-commitment",
    sessionId: "session-a",
    workspaceId: "workspace-a",
    kind: "check_in",
    dueAt: "2020-01-01T00:00:00.000Z",
    confidence: 1,
    dedupeKey: "timer",
    suggestedText: "Your timer is up.",
  });
  const run = storage.agentCommitments.claimScheduledOccurrence({
    commitmentId: row.commitmentId,
    expectedRevision: row.revision!,
  });
  return { commitmentId: row.commitmentId, runId: run.runId };
}

it("refuses to delete a chat whose timer is still running, with a reason the operator can act on", () => {
  const storage = createStorage();
  const { commitmentId } = seedFiredTimer(storage);

  assert.throws(
    () => storage.deleteChatSessionData("session-a"),
    (error: unknown) => error instanceof ConflictError && /timer that is still running/u.test(error.message),
  );
  assert.ok(storage.agentCommitments.get(commitmentId));
  assert.ok(storage.chatSessionMeta.get("session-a"));
});

it("deletes a chat with its fired timer once the timer's run has finished", () => {
  const storage = createStorage();
  const { commitmentId, runId } = seedFiredTimer(storage);
  storage.db.prepare("UPDATE cron_runs SET status = 'completed' WHERE run_id = ?").run(runId);

  assert.equal(storage.deleteChatSessionData("session-a").deleted, true);
  assert.equal(storage.agentCommitments.get(commitmentId), undefined);
});
