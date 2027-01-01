import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { BUILTIN_AGENT_PROFILES, type FrozenChatAgent } from "@goatcitadel/contracts";
import { AgentTestRepository } from "./agent-test-repo.js";
import type { DatabaseClient } from "./db.js";

const qa = BUILTIN_AGENT_PROFILES.find(({ roleId }) => roleId === "qa")!;
const agent: FrozenChatAgent = {
  version: 1,
  agentId: qa.agentId,
  roleId: "qa",
  revision: 2,
  sha256: "d".repeat(64),
  name: qa.name,
  title: qa.title,
  summary: qa.summary,
  instructions: qa.specialist,
  limits: { source: "agent:qa@2", deny: ["shell.*"] },
};
const AT = "2026-12-31T00:00:00.000Z";

/** The same checks run on SQLite, a new PostgreSQL database and an upgraded one. */
export function agentTestStoreTests(open: () => DatabaseClient): void {
  const start = (db: DatabaseClient, blind = true) => {
    const repo = new AgentTestRepository(db);
    const run = repo.createRun({
      runId: randomUUID(),
      workspaceId: `workspace-${randomUUID()}`,
      assignment: "Find the risk.",
      criteria: [{ id: "useful", label: "Useful to me" }],
      level: "read_only",
      blind,
      createdAt: AT,
      results: [
        { resultId: randomUUID(), candidate: { kind: "agent", name: qa.name, agentId: qa.agentId }, agent },
        { resultId: randomUUID(), candidate: { kind: "none", name: "Goatherder" } },
      ],
    });
    return { repo, run, first: run.results[0]!, second: run.results[1]! };
  };

  it("keeps the order, the frozen agent and the level, and finds them by the test's chat", () => {
    const { repo, run, first, second } = start(open());
    assert.deepEqual(
      run.results.map(({ candidate, status }) => [candidate.kind, status]),
      [
        ["agent", "waiting"],
        ["none", "waiting"],
      ],
    );
    assert.equal(run.namesHidden, true);
    const chats = [randomUUID(), randomUUID()] as const;
    assert.equal(repo.findTurnSetup(chats[0]), undefined);
    assert.equal(repo.startResult(first.resultId, chats[0], AT), true);
    assert.equal(repo.startResult(second.resultId, chats[1], AT), true);
    assert.deepEqual(repo.findTurnSetup(chats[0]), {
      runId: run.runId,
      resultId: first.resultId,
      level: "read_only",
      candidate: first.candidate,
      agent,
      active: true,
    });
    assert.equal(repo.findTurnSetup(chats[1])?.agent, undefined);
    repo.updateResult(first.resultId, "stopped");
    assert.equal(repo.findTurnSetup(chats[0])?.active, false);
    assert.deepEqual(
      repo.listRuns(run.workspaceId).map(({ runId }) => runId),
      [run.runId],
    );
  });

  it("refuses a frozen agent it can't read instead of running without its limits", () => {
    const db = open();
    const { repo, first } = start(db);
    const chat = randomUUID();
    repo.startResult(first.resultId, chat, AT);
    db.prepare("UPDATE agent_test_results SET agent_json = ? WHERE result_id = ?").run("{}", first.resultId);
    assert.throws(() => repo.findTurnSetup(chat), /can't be read/);
  });

  it("starts a result once and never changes one that ended", () => {
    const { repo, run, first, second } = start(open());
    assert.equal(repo.updateResult(first.resultId, "stopped"), true);
    assert.equal(repo.startResult(first.resultId, randomUUID(), AT), false);
    repo.startResult(second.resultId, randomUUID(), AT);
    const outcome = { answer: "Yes", inputTokens: 10, outputTokens: 2, toolCalls: [], skills: [] };
    assert.equal(repo.updateResult(second.resultId, "finished", outcome), true);
    assert.equal(repo.updateResult(second.resultId, "failed"), false);
    assert.deepEqual(repo.getRun(run.runId).results[1]?.outcome, outcome);
    assert.ok(repo.recentTokens("read_only").some((tokens) => tokens.inputTokens === 10 && tokens.outputTokens === 2));
    assert.deepEqual(repo.recentTokens("real_tools"), []);
  });

  it("lets either a stop or the turn win, never both", () => {
    const { repo, run, first, second } = start(open());
    const status = (position: number) => repo.getRun(run.runId).results[position]?.status;
    assert.throws(() => repo.admitTurn(first.resultId), /has ended/, "nothing may run before it has its chat");
    repo.startResult(first.resultId, randomUUID(), AT);
    repo.startResult(second.resultId, randomUUID(), AT);
    assert.equal(status(0), "waiting");
    assert.equal(repo.stopWaiting(first.resultId), true);
    assert.throws(() => repo.admitTurn(first.resultId), /has ended/);
    assert.equal(status(0), "stopped");
    repo.admitTurn(second.resultId);
    assert.equal(status(1), "running");
    assert.equal(repo.stopWaiting(second.resultId), false);
    assert.throws(() => repo.admitTurn(second.resultId), /has ended/, "a test's chat answers once");
  });

  it("ends a run once, and only a person's scores show the names", () => {
    const { repo, run, first } = start(open());
    assert.equal(repo.renewLease(run.runId, "2026-12-31T00:01:00.000Z"), true);
    assert.equal(repo.finishRun(run.runId, "finished", AT), true);
    assert.equal(repo.finishRun(run.runId, "stopped", AT), false);
    assert.equal(repo.renewLease(run.runId, AT), false);
    const scores = [{ resultId: first.resultId, scores: { useful: 3 } }];
    const judge = { providerId: "anthropic", model: "judge" };
    repo.addReview(run.runId, { reviewId: randomUUID(), kind: "model", scores, judge, createdAt: AT });
    assert.equal(repo.getRun(run.runId).namesHidden, true);
    repo.addReview(run.runId, {
      reviewId: randomUUID(),
      kind: "person",
      scores,
      createdAt: "2026-12-31T00:02:00.000Z",
    });
    const reviewed = repo.getRun(run.runId);
    assert.equal(reviewed.namesHidden, false);
    assert.deepEqual(
      reviewed.reviews.map(({ kind, judge: by }) => [kind, by?.model]),
      [
        ["model", "judge"],
        ["person", undefined],
      ],
    );
    repo.deleteRun(run.runId);
    assert.throws(() => repo.getRun(run.runId));
  });

  it("keeps saved tests per workspace", () => {
    const repo = new AgentTestRepository(open());
    const saved = {
      caseId: randomUUID(),
      workspaceId: `workspace-${randomUUID()}`,
      title: "Risk",
      assignment: "Find the risk.",
      criteria: [{ id: "useful", label: "Useful to me" }],
      createdAt: AT,
      updatedAt: AT,
    };
    assert.deepEqual(repo.createCase(saved, "operator"), saved);
    assert.deepEqual(repo.listCases(saved.workspaceId), { items: [saved] });
    assert.deepEqual(repo.listCases("another"), { items: [] });
    const others = [AT, AT, "2020-01-01T00:00:00.000Z"].map((updatedAt) =>
      repo.createCase({ ...saved, caseId: randomUUID(), updatedAt }),
    );
    const seen: string[] = [];
    let next: string | undefined;
    do {
      const page = repo.listCases(saved.workspaceId, next, 1);
      seen.push(...page.items.map(({ caseId }) => caseId));
      next = page.next;
    } while (next && seen.length < 10);
    assert.equal(seen.length, 4);
    assert.deepEqual(new Set(seen), new Set([saved, ...others].map(({ caseId }) => caseId)));
    assert.equal(seen.at(-1), others[2]!.caseId);
    assert.throws(() => repo.listCases(saved.workspaceId, "nonsense"));
    repo.deleteCase(saved.caseId);
    assert.throws(() => repo.deleteCase(saved.caseId));
  });
}
