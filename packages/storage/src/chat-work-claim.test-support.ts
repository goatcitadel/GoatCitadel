import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { ChatSessionMetaRepository } from "./chat-session-meta-repo.js";
import { ChatSideChatRepository } from "./chat-side-chat-repo.js";
import { ChatWorkClaimRepository, type ChatWorkCaller } from "./chat-work-claim-repo.js";
import type { DatabaseClient } from "./db.js";
import { DurableRunRepository } from "./durable-run-repo.js";
import { SessionRepository } from "./session-repo.js";

const AT = "2026-12-25T10:00:00.000Z";

interface ChatOptions {
  workspaceId?: string;
  channel?: string;
  title?: string;
}

/** Chats, turns and claims in one database. Every id is new, so tests can share a database. */
export function chatWorkFixture(db: DatabaseClient) {
  const sessions = new SessionRepository(db);
  const metas = new ChatSessionMetaRepository(db);
  const runs = new DurableRunRepository(db);
  const claims = new ChatWorkClaimRepository(db);

  const chat = ({ workspaceId = "default", channel = "mission", title }: ChatOptions = {}): string => {
    const sessionId = `chat-${randomUUID()}`;
    sessions.upsert({
      sessionId,
      sessionKey: `${channel}:operator:${sessionId}`,
      kind: "dm",
      channel,
      account: "operator",
      timestamp: AT,
    });
    metas.ensure(sessionId, AT, workspaceId);
    if (title) metas.patch(sessionId, { title }, AT);
    return sessionId;
  };
  const lease = (runId: string): void => {
    const workerId = `worker-${randomUUID()}`;
    assert.ok(runs.tryClaimQueuedRunWithDatabaseClock({ runId, workerId, leaseDurationMs: 60_000 }));
  };
  /** A turn that is running in this chat. */
  const turn = (sessionId = chat()): ChatWorkCaller => {
    const runId = `run-${randomUUID()}`;
    runs.createRun({
      runId,
      workflowKey: "chat.turn.execute",
      payload: { version: "chat.turn.execute.v2", workspaceId: "default", sessionId },
    });
    lease(runId);
    return { sessionId, runId };
  };
  const claimSearch = (caller: ChatWorkCaller, workKey: string) => {
    const claimId = `claim-${randomUUID()}`;
    return { claimId, ...claims.claimSearch({ claimId, ...caller, workKey, at: AT }) };
  };
  const follow = (wait: { claimId: string }, search: { claimId: string }) =>
    claims.followSearch({ waitId: wait.claimId, searchId: search.claimId });
  const note = (caller: ChatWorkCaller, kind: "file" | "topic", workKey: string, label?: string): boolean =>
    claims.note({ claimId: `claim-${randomUUID()}`, ...caller, kind, workKey, label, at: AT });
  const overlaps = (sessionId: string) => claims.listOverlaps(sessionId, 16);
  const archive = (sessionId: string, archived = true) =>
    metas.patch(
      sessionId,
      { lifecycleStatus: archived ? "archived" : "active", archivedAt: archived ? AT : null },
      new Date().toISOString(),
    );
  const count = (sessionId: string): number =>
    Number(
      db
        .prepare("SELECT COUNT(*) AS count FROM chat_work_claims WHERE session_id = ?")
        .get<{ count: number | string }>(sessionId)?.count,
    );
  return { db, metas, runs, claims, chat, lease, turn, claimSearch, follow, note, overlaps, archive, count };
}

/** What both databases must do. The caller owns the database. */
export function chatWorkClaimTests(open: () => DatabaseClient): void {
  const key = () => randomUUID();

  it("lets one chat run a search and hands its answer to the other", () => {
    const work = chatWorkFixture(open());
    const [first, second] = [work.turn(), work.turn()];
    const search = key();
    const mine = work.claimSearch(first, search);
    assert.equal(mine.state, "mine");
    const theirs = work.claimSearch(second, search);
    assert.equal(theirs.state === "theirs" && theirs.searchId, mine.claimId);
    assert.equal(work.claimSearch(second, key()).state, "mine");

    assert.equal(work.follow(theirs, mine), "running");
    assert.equal(work.claims.answerSearch(mine.claimId, AT), true);
    assert.equal(work.follow(theirs, mine), "answered");
    // The searching chat may finish its reply before the other one looks.
    work.runs.updateRun({ runId: first.runId, status: "completed", clearLease: true });
    assert.equal(work.follow(theirs, mine), "answered");
    // A later identical search is a new search, not a copy of a finished one.
    assert.equal(work.claimSearch(work.turn(), search).state, "mine");
  });

  it("never makes a chat wait for itself", () => {
    const work = chatWorkFixture(open());
    const caller = work.turn();
    const search = key();
    const first = work.claimSearch(caller, search);
    assert.equal(work.claimSearch(caller, search).state, "alone");
    assert.equal(work.claims.answerSearch(first.claimId, AT), true);
  });

  it("keeps workspaces apart", () => {
    const work = chatWorkFixture(open());
    const [search, file] = [key(), key()];
    const here = work.turn();
    const elsewhere = work.turn(work.chat({ workspaceId: "other" }));
    assert.equal(work.claimSearch(here, search).state, "mine");
    assert.equal(work.claimSearch(elsewhere, search).state, "mine");
    work.note(here, "file", file, "notes.md");
    work.note(elsewhere, "file", file, "notes.md");
    assert.deepEqual(work.overlaps(here.sessionId), []);
    assert.deepEqual(work.overlaps(elsewhere.sessionId), []);
  });

  it("frees the chats that wait when the search fails, and only one of them takes over", () => {
    const work = chatWorkFixture(open());
    const [first, second, third] = [work.turn(), work.turn(), work.turn()];
    const search = key();
    const mine = work.claimSearch(first, search);
    const waits = [work.claimSearch(second, search), work.claimSearch(third, search)];
    work.claims.release(mine.claimId);
    assert.deepEqual(
      waits.map((wait) => work.follow(wait, mine)),
      ["gone", "gone"],
    );
    waits.forEach((wait) => work.claims.release(wait.claimId));
    const next = work.claimSearch(second, search);
    assert.equal(next.state, "mine");
    const last = work.claimSearch(third, search);
    assert.equal(last.state === "theirs" && last.searchId, next.claimId);
  });

  it("frees the chats that wait when the searching turn stops or waits for approval", () => {
    const work = chatWorkFixture(open());
    for (const status of ["cancelled", "waiting"] as const) {
      const [first, second] = [work.turn(), work.turn()];
      const search = key();
      const mine = work.claimSearch(first, search);
      const theirs = work.claimSearch(second, search);
      work.runs.updateRun({ runId: first.runId, status, clearLease: true });
      assert.equal(work.follow(theirs, mine), "gone");
      assert.equal(work.claims.answerSearch(mine.claimId, AT), false);
    }
  });

  it("stops a worker that lost its turn from answering, keeping or removing the next worker's search", () => {
    const work = chatWorkFixture(open());
    const [first, second] = [work.turn(), work.turn()];
    const search = key();
    const old = work.claimSearch(first, search);
    const wait = work.claimSearch(second, search);
    work.runs.updateRun({ runId: first.runId, status: "queued", clearLease: true });
    work.lease(first.runId);
    assert.equal(work.follow(wait, old), "gone");
    assert.equal(work.claims.answerSearch(old.claimId, AT), false);

    const next = work.claimSearch(first, search);
    assert.equal(next.state, "mine");
    work.claims.release(old.claimId);
    assert.equal(work.claims.answerSearch(old.claimId, AT), false);
    assert.equal(work.claims.answerSearch(next.claimId, AT), true);
  });

  it("treats a search whose turn stopped renewing as free", () => {
    const work = chatWorkFixture(open());
    const [first, second] = [work.turn(), work.turn()];
    const search = key();
    const mine = work.claimSearch(first, search);
    work.db
      .prepare("UPDATE durable_runs SET lease_expires_at = ? WHERE run_id = ?")
      .run("2026-01-01T00:00:00.000Z", first.runId);
    assert.equal(work.claims.answerSearch(mine.claimId, AT), false);
    assert.equal(work.claimSearch(second, search).state, "mine");
  });

  it("withdraws an archived chat's work at once and does not bring it back", () => {
    const work = chatWorkFixture(open());
    const [first, second] = [work.turn(), work.turn()];
    const [search, file] = [key(), key()];
    const mine = work.claimSearch(first, search);
    const theirs = work.claimSearch(second, search);
    work.note(first, "file", file, "notes.md");
    work.note(second, "file", file, "notes.md");
    work.claims.answerSearch(mine.claimId, AT);
    assert.equal(work.follow(theirs, mine), "answered");

    work.archive(first.sessionId);
    assert.equal(work.count(first.sessionId), 0);
    assert.equal(work.follow(theirs, mine), "gone");
    assert.deepEqual(work.overlaps(second.sessionId), []);
    assert.equal(work.note(first, "file", file, "notes.md"), false);
    assert.equal(work.claimSearch(first, key()).state, "alone");

    work.archive(first.sessionId, false);
    assert.equal(work.follow(theirs, mine), "gone");
    assert.deepEqual(work.overlaps(second.sessionId), []);
    // The turn is still running, so its next file change counts again.
    assert.equal(work.note(first, "file", file, "notes.md"), true);
    assert.equal(work.overlaps(second.sessionId).length, 1);
  });

  it("stops following when the waiting chat is archived or its turn passes to another worker", () => {
    const work = chatWorkFixture(open());
    const ends: ((waiting: ChatWorkCaller) => void)[] = [
      ({ sessionId }) => work.archive(sessionId),
      ({ runId }) => {
        work.runs.updateRun({ runId, status: "queued", clearLease: true });
        work.lease(runId);
      },
    ];
    for (const end of ends) {
      const [first, second] = [work.turn(), work.turn()];
      const search = key();
      const mine = work.claimSearch(first, search);
      const theirs = work.claimSearch(second, search);
      work.claims.answerSearch(mine.claimId, AT);
      assert.equal(work.follow(theirs, mine), "answered");
      end(second);
      assert.equal(work.follow(theirs, mine), "gone");
    }
  });

  it("leaves out hidden, side, helper and outside chats", () => {
    const work = chatWorkFixture(open());
    const file = key();
    const visible = work.turn();
    work.note(visible, "file", file, "notes.md");

    const hidden = work.chat();
    work.metas.patch(hidden, { includeInHistory: false }, AT);
    const side = work.chat();
    work.metas.patch(side, { includeInHistory: false }, AT);
    new ChatSideChatRepository(work.db).upsert({
      sideChatId: `side-${randomUUID()}`,
      parentSessionId: visible.sessionId,
      childSessionId: side,
      workspaceId: "default",
      createdFromSurface: "chat",
    });
    for (const sessionId of [hidden, side, work.chat({ channel: "telegram" })]) {
      const caller = work.turn(sessionId);
      assert.equal(work.note(caller, "file", file, "notes.md"), false);
      assert.equal(work.claimSearch(caller, key()).state, "alone");
    }
    // A helper works in its own chat under its parent's run.
    const helper = { sessionId: work.chat(), runId: visible.runId };
    assert.equal(work.note(helper, "file", file, "notes.md"), false);
    assert.equal(work.claimSearch(helper, key()).state, "alone");
    assert.equal(work.claimSearch({ ...visible, runId: "unknown" }, key()).state, "alone");

    // A chat that is hidden later drops out as well.
    const later = work.turn();
    work.note(later, "file", file, "notes.md");
    assert.equal(work.overlaps(visible.sessionId).length, 1);
    work.metas.patch(later.sessionId, { includeInHistory: false }, AT);
    assert.deepEqual(work.overlaps(visible.sessionId), []);
  });

  it("shows two chats that change the same file to each other while both are working", () => {
    const work = chatWorkFixture(open());
    const first = work.turn(work.chat({ title: "Release notes" }));
    const second = work.turn(work.chat({ title: "Clean up" }));
    const file = key();
    assert.equal(work.note(first, "file", file, "notes.md"), true);
    assert.deepEqual(work.overlaps(first.sessionId), []);
    work.note(second, "file", file, "notes.md");
    work.note(second, "file", file, "notes.md");
    work.note(second, "file", key(), "other.md");
    assert.deepEqual(work.overlaps(first.sessionId), [
      { kind: "file", label: "notes.md", sessionId: second.sessionId, title: "Clean up" },
    ]);
    assert.deepEqual(work.overlaps(second.sessionId), [
      { kind: "file", label: "notes.md", sessionId: first.sessionId, title: "Release notes" },
    ]);
    work.runs.updateRun({ runId: second.runId, status: "completed", clearLease: true });
    assert.deepEqual(work.overlaps(first.sessionId), []);
  });

  it("keeps a file change that ran while its turn waited for approval, and shows it once the turn goes on", () => {
    const work = chatWorkFixture(open());
    const [first, second] = [work.turn(), work.turn()];
    const file = key();
    work.note(first, "file", file, "notes.md");
    work.runs.updateRun({ runId: second.runId, status: "waiting", clearLease: true });
    assert.equal(work.note(second, "file", file, "notes.md"), true);
    assert.deepEqual(work.overlaps(first.sessionId), []);
    work.runs.updateRun({ runId: second.runId, status: "queued" });
    work.lease(second.runId);
    assert.equal(work.overlaps(first.sessionId).length, 1);
    assert.equal(work.overlaps(second.sessionId).length, 1);
    work.runs.updateRun({ runId: second.runId, status: "completed", clearLease: true });
    assert.equal(work.note(second, "file", key(), "late.md"), false);
  });

  it("tells a waiting chat which chat it waits for, and only while it waits", () => {
    const work = chatWorkFixture(open());
    const first = work.turn(work.chat({ title: "Prices" }));
    const search = key();
    const mine = work.claimSearch(first, search);
    const wait = () => {
      const caller = work.turn();
      return { ...caller, ...work.claimSearch(caller, search) };
    };
    const [released, moved, answered] = [wait(), wait(), wait()];
    assert.deepEqual(work.overlaps(first.sessionId), []);
    for (const { sessionId } of [released, moved, answered]) {
      assert.deepEqual(work.overlaps(sessionId), [
        { kind: "search_wait", label: undefined, sessionId: first.sessionId, title: "Prices" },
      ]);
    }
    work.claims.release(released.claimId);
    assert.deepEqual(work.overlaps(released.sessionId), []);
    // The next worker of a turn does not inherit the wait of the one before.
    work.runs.updateRun({ runId: moved.runId, status: "queued", clearLease: true });
    work.lease(moved.runId);
    assert.deepEqual(work.overlaps(moved.sessionId), []);
    work.claims.answerSearch(mine.claimId, AT);
    assert.deepEqual(work.overlaps(answered.sessionId), []);
  });

  it("clears out only the work of turns that have ended", () => {
    const work = chatWorkFixture(open());
    const [ended, waiting, running] = [work.turn(), work.turn(), work.turn()];
    for (const caller of [ended, waiting, running]) work.note(caller, "topic", key());
    work.runs.updateRun({ runId: ended.runId, status: "failed", clearLease: true });
    work.runs.updateRun({ runId: waiting.runId, status: "waiting", clearLease: true });
    assert.ok(work.claims.prune() >= 1);
    assert.deepEqual(
      [ended, waiting, running].map(({ sessionId }) => work.count(sessionId)),
      [0, 1, 1],
    );
  });

  it("keeps the answer of an ended turn as long as another chat waits for it", () => {
    const work = chatWorkFixture(open());
    const [first, second] = [work.turn(), work.turn()];
    const search = key();
    const mine = work.claimSearch(first, search);
    const theirs = work.claimSearch(second, search);
    assert.equal(work.claims.answerSearch(mine.claimId, AT), true);
    work.runs.updateRun({ runId: first.runId, status: "completed", clearLease: true });
    work.claims.prune();
    assert.equal(work.follow(theirs, mine), "answered");

    // A chat that has ended waits for nothing.
    work.runs.updateRun({ runId: second.runId, status: "cancelled", clearLease: true });
    work.claims.prune();
    assert.deepEqual([work.count(first.sessionId), work.count(second.sessionId)], [0, 0]);
  });
}
