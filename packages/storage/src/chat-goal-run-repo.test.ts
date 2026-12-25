import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ConflictError } from "@goatcitadel/contracts";
import { ChatGoalRunRepository, type StoredChatGoalRun } from "./chat-goal-run-repo.js";
import { ChatSessionLifecycleRepository } from "./chat-session-lifecycle-repo.js";
import type { DatabaseClient } from "./db.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";

const files = new TempSqliteFiles();
const AT = "2026-12-24T10:00:00.000Z";
const LATER = "2026-12-24T10:05:00.000Z";
let repo: ChatGoalRunRepository;
let foreignKeys: () => unknown[];

const start = (overrides: Partial<Parameters<ChatGoalRunRepository["start"]>[0]> = {}): StoredChatGoalRun =>
  repo.start({
    goalId: "goal-1",
    sessionId: "chat-1",
    workspaceId: "default",
    goal: "Make the tests pass",
    checkCommand: "pnpm test",
    checkFolder: "/work/project",
    budgetUsd: 3,
    actorId: "operator",
    actorSource: "none",
    at: AT,
    ...overrides,
  });

describe("chat goal runs", () => {
  beforeEach(() => {
    const db = files.open({ dbPath: files.path("chat-goal-runs") }) as unknown as DatabaseClient;
    const lifecycle = new ChatSessionLifecycleRepository(db);
    for (const sessionId of ["chat-1", "chat-2"]) {
      lifecycle.initialize({
        workspaceId: "default",
        sessionId,
        actorId: "operator",
        idempotencyKey: sessionId,
        correlationId: sessionId,
      });
    }
    repo = new ChatGoalRunRepository(db);
    foreignKeys = () => db.prepare("PRAGMA foreign_key_list(chat_goal_runs)").all();
  });
  afterEach(() => files.cleanup());

  it("starts running with nothing used", () => {
    const run = start();
    assert.equal(run.status, "running");
    assert.deepEqual([run.stepsUsed, run.costUsd, run.costLimitUsd, run.noProgressCount], [0, 0, 3, 0]);
    assert.equal(run.revision, 1);
    assert.equal(run.checkCommand, "pnpm test");
    assert.deepEqual(repo.get("chat-1"), run);
    assert.equal(repo.get("chat-2"), undefined);
  });

  it("refuses a second goal while one is running or paused, and replaces a finished one", () => {
    const first = start();
    assert.throws(() => start({ goalId: "goal-2" }), ConflictError);
    const paused = repo.update(first, { status: "paused", reason: "paused_by_you" }, LATER);
    assert.throws(() => start({ goalId: "goal-2" }), ConflictError);
    repo.update(paused, { status: "done", reason: "check_passed" }, LATER);
    const second = start({ goalId: "goal-2", checkCommand: undefined, checkFolder: undefined });
    assert.equal(second.goalId, "goal-2");
    assert.equal(second.reason, undefined);
    assert.equal(second.checkCommand, undefined);
  });

  it("keeps no limit as no limit", () => {
    const run = start({ budgetUsd: undefined });
    assert.equal(run.budgetPerRunUsd, undefined);
    assert.equal(run.costLimitUsd, undefined);
    assert.deepEqual(repo.get("chat-1"), run);
    assert.equal(repo.update(run, { costUsd: 40 }, LATER).costLimitUsd, undefined);
  });

  it("keeps an amount the operator typed, and clears the stuck count for a new goal", () => {
    const first = start({ budgetUsd: 2.5 });
    assert.equal(first.costLimitUsd, 2.5);
    const stuck = repo.update(first, { status: "ended", noProgressCount: 3 }, LATER);
    assert.equal(stuck.noProgressCount, 3);
    assert.equal(start({ goalId: "goal-2" }).noProgressCount, 0);
  });

  it("keeps a check result, costs in dollars and the step in hand", () => {
    const run = repo.update(
      start(),
      {
        stepsUsed: 1,
        costUsd: 0.420001,
        stepTurnId: "turn-1",
        lastTurnId: "turn-1",
        lastCheck: { passed: false, exitCode: 1, output: "1 failed", checkedAt: LATER },
        failureKey: "abc",
        sameFailureCount: 1,
      },
      LATER,
    );
    assert.deepEqual(repo.get("chat-1"), run);
    assert.equal(run.costUsd, 0.420001);
    assert.equal(run.lastCheck?.output, "1 failed");
    const cleared = repo.update(run, { stepTurnId: undefined }, LATER);
    assert.equal(cleared.stepTurnId, undefined);
    assert.equal(cleared.lastTurnId, "turn-1");
  });

  it("refuses a change made from an older copy, including one from a replaced goal", () => {
    const run = start();
    repo.update(run, { status: "ended" }, LATER);
    assert.throws(() => repo.update(run, { status: "paused" }, LATER), ConflictError);
    start({ goalId: "goal-2" });
    assert.throws(() => repo.update(run, { status: "paused" }, LATER), ConflictError);
  });

  it("goes with its chat", () => {
    const [key] = foreignKeys() as { table: string; from: string; on_delete: string }[];
    assert.deepEqual([key?.table, key?.from, key?.on_delete], ["chat_session_meta", "session_id", "CASCADE"]);
  });

  it("lists only running goals", () => {
    const first = start();
    start({ goalId: "goal-2", sessionId: "chat-2" });
    repo.update(first, { status: "paused", reason: "needs_you" }, LATER);
    assert.deepEqual(
      repo.listRunning(10).map((run) => run.sessionId),
      ["chat-2"],
    );
  });
});
