import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import {
  BUILTIN_AGENT_PROFILES,
  type AgentReference,
  type ChatTurnTraceRecord,
  type DelegatedWorkResult,
} from "@goatcitadel/contracts";
import { AgentActivityRepository } from "./agent-activity-repo.js";
import { AgentProfileRepository } from "./agent-profile-repo.js";
import { AgentExecutionStore } from "./agent-execution-store.js";
import { AgentTestRepository } from "./agent-test-repo.js";
import { ChatDelegationRunRepository } from "./chat-delegation-run-repo.js";
import { ChatDelegationStepRepository } from "./chat-delegation-step-repo.js";
import { ChatMessageRepository } from "./chat-message-repo.js";
import { ChatSessionLifecycleRepository } from "./chat-session-lifecycle-repo.js";
import { ChatToolRunRepository } from "./chat-tool-run-repo.js";
import { ChatTurnTraceRepository } from "./chat-turn-trace-repo.js";
import type { DatabaseClient } from "./db.js";

const qa = BUILTIN_AGENT_PROFILES.find(({ roleId }) => roleId === "qa")!;
const coder = BUILTIN_AGENT_PROFILES.find(({ roleId }) => roleId === "coder")!;
const referenceTo = ({ agentId, roleId }: { agentId: string; roleId: string }, revision = 1): AgentReference => ({
  agentId,
  roleId,
  revision,
  sha256: "d".repeat(64),
});

interface Call {
  costUsd?: number;
  tokens?: [number, number];
  pool?: "standard" | "subscription" | "local";
  sent?: "accepted" | "intent";
}

/** The same checks run on SQLite, a new PostgreSQL database and an upgraded one. */
export function agentActivityTests(open: () => DatabaseClient): void {
  const setup = () => {
    const db = open();
    const workspaceId = `workspace-${randomUUID()}`;
    const repo = new AgentActivityRepository(db);
    const executions = new AgentExecutionStore(db);
    const newChat = (): string => {
      const sessionId = `session-${randomUUID()}`;
      new ChatSessionLifecycleRepository(db).initialize({
        workspaceId,
        sessionId,
        actorId: "operator-a",
        idempotencyKey: `initialize-${sessionId}`,
        correlationId: "initialize",
      });
      return sessionId;
    };
    const trace = (
      sessionId: string,
      turnId: string,
      status: ChatTurnTraceRecord["status"],
      { asked = "Is this ready?", model = "model-a" }: { asked?: string; model?: string } = {},
    ) => {
      const userMessageId = `user-${turnId}`;
      new ChatMessageRepository(db).upsert({
        messageId: userMessageId,
        sessionId,
        role: "user",
        actorType: "user",
        actorId: "operator-a",
        sourceAuthority: "operator",
        content: asked,
        timestamp: "2026-12-31T10:00:00.000Z",
      });
      new ChatTurnTraceRepository(db).create({
        turnId,
        sessionId,
        userMessageId,
        status,
        mode: "chat",
        model: "model-asked-for",
        webMode: "off",
        memoryMode: "off",
        thinkingLevel: "minimal",
        routing: { effectiveProviderId: "provider-a", effectiveModel: model } as ChatTurnTraceRecord["routing"],
        ...(status === "failed"
          ? { failure: { failureClass: "unknown", message: "It broke." } as ChatTurnTraceRecord["failure"] }
          : {}),
        startedAt: "2026-12-31T10:00:00.000Z",
        finishedAt: "2026-12-31T10:00:07.000Z",
      });
    };
    const at = (turnId: string, createdAt: string) =>
      db.prepare("UPDATE agent_executions SET created_at = ? WHERE execution_id = ?").run(createdAt, `turn:${turnId}`);
    const call = (
      sessionId: string,
      turnId: string,
      { costUsd, tokens, pool = "standard", sent = "accepted" }: Call = {},
    ) => {
      const eventId = `event-${randomUUID()}`;
      db.prepare(
        `INSERT INTO model_usage_events (
           event_id, idempotency_key, source, call_kind, operation_id, dispatch_generation, dispatch_owner_id,
           dispatch_lease_expires_at, transport_status, session_id, turn_id, usage_pool, cost_usd, input_tokens,
           output_tokens, started_at
         ) VALUES (
           @eventId, @eventId, 'llm_service', 'chat_completion', @eventId, '1', 'owner', @at, @sent, @sessionId, @turnId,
           @pool, @costUsd, @input, @output, @at
         )`,
      ).run({
        eventId,
        sent,
        sessionId,
        turnId,
        pool,
        costUsd: costUsd ?? null,
        input: tokens?.[0] ?? null,
        output: tokens?.[1] ?? null,
        at: "2026-12-31T10:00:01.000Z",
      });
    };
    const tool = (sessionId: string, turnId: string, approvalId?: string) =>
      new ChatToolRunRepository(db).create({
        toolRunId: randomUUID(),
        turnId,
        sessionId,
        toolName: "files.read",
        status: "executed",
        ...(approvalId ? { approvalId } : {}),
      });
    const reply = (
      status: ChatTurnTraceRecord["status"] | undefined,
      options: { agent?: AgentReference; asked?: string; model?: string; createdAt?: string; origin?: "test" } = {},
    ) => {
      const sessionId = newChat();
      const turnId = `turn-${randomUUID()}`;
      executions.recordTurn(
        options.agent ?? referenceTo(qa),
        { workspaceId, sessionId, turnId },
        options.origin ?? "chat",
      );
      if (status) trace(sessionId, turnId, status, options);
      if (options.createdAt) at(turnId, options.createdAt);
      return { sessionId, turnId, executionId: `turn:${turnId}` };
    };
    return { db, workspaceId, repo, executions, newChat, trace, call, tool, reply };
  };

  it("reads a reply from its own records", () => {
    const { workspaceId, repo, call, tool, reply } = setup();
    const { sessionId, turnId, executionId } = reply("completed", {
      agent: referenceTo(qa, 4),
      asked: `Is build B ready? ${"x".repeat(400)}`,
    });
    call(sessionId, turnId, { costUsd: 0.25, tokens: [1000, 50] });
    call(sessionId, turnId, { costUsd: 0.5, tokens: [200, 30] });
    // Never sent, so it used nothing.
    call(sessionId, turnId, { sent: "intent" });
    tool(sessionId, turnId, "approval-a");
    tool(sessionId, turnId, "approval-a");
    tool(sessionId, turnId);
    const { items, next } = repo.list({ workspaceId });
    assert.equal(next, undefined);
    assert.equal(items.length, 1);
    const { createdAt, assignment, ...run } = items[0]!;
    assert.ok(createdAt);
    assert.equal(assignment?.length, 300);
    assert.deepEqual(run, {
      executionId,
      agentId: qa.agentId,
      roleId: "qa",
      revision: 4,
      origin: "chat",
      status: "finished",
      sessionId,
      workSessionId: sessionId,
      workTurnId: turnId,
      providerId: "provider-a",
      model: "model-a",
      startedAt: "2026-12-31T10:00:00.000Z",
      finishedAt: "2026-12-31T10:00:07.000Z",
      durationMs: 7000,
      inputTokens: 1200,
      outputTokens: 80,
      tokensMissing: false,
      costUsd: 0.75,
      costMissing: false,
      toolCalls: 3,
      approvals: 1,
    });
    assert.equal(repo.get(workspaceId, executionId).request?.length, 418);
  });

  it("says what a saved status means, and never more", () => {
    const { workspaceId, repo, reply } = setup();
    const expected = [
      [undefined, "no_record"],
      ["queued", "queued"],
      ["running", "running"],
      ["waiting_for_tool", "running"],
      ["waiting_for_approval", "needs_you"],
      ["waiting_for_user_input", "needs_you"],
      ["completed", "finished"],
      ["partial", "partial"],
      ["failed", "failed"],
      ["cancelled", "stopped"],
    ] as const;
    for (const [saved, status] of expected) {
      const { executionId } = reply(saved);
      const run = repo.get(workspaceId, executionId);
      assert.equal(run.status, status, saved);
      // Time is only known once it has ended.
      assert.equal(run.durationMs, ["finished", "partial", "failed", "stopped"].includes(status) ? 7000 : undefined);
      assert.equal(run.error, status === "failed" ? "It broke." : undefined);
    }
    assert.deepEqual(repo.readTotals({ workspaceId }).byStatus, {
      no_record: 1,
      queued: 1,
      running: 2,
      needs_you: 2,
      finished: 1,
      partial: 1,
      failed: 1,
      stopped: 1,
    });
    assert.deepEqual(
      repo.list({ workspaceId, status: "needs_you" }).items.map(({ status }) => status),
      ["needs_you", "needs_you"],
    );
  });

  it("keeps an unknown cost apart from none, a subscription and a model on this computer", () => {
    const { workspaceId, repo, call, reply } = setup();
    const withCalls = (...calls: Call[]) => {
      const { sessionId, turnId, executionId } = reply("completed");
      calls.forEach((entry) => call(sessionId, turnId, entry));
      const { costUsd, costMissing, unbilled } = repo.get(workspaceId, executionId);
      return { costUsd, costMissing, unbilled };
    };
    assert.deepEqual(withCalls(), { costUsd: undefined, costMissing: true, unbilled: undefined });
    assert.deepEqual(withCalls({ tokens: [5, 5] }), { costUsd: undefined, costMissing: true, unbilled: undefined });
    assert.deepEqual(withCalls({ costUsd: 0.1, tokens: [5, 5] }, {}), {
      costUsd: 0.1,
      costMissing: true,
      unbilled: undefined,
    });
    assert.deepEqual(withCalls({ pool: "subscription", tokens: [5, 5] }, { pool: "local", tokens: [5, 5] }), {
      costUsd: undefined,
      costMissing: false,
      unbilled: "subscription",
    });
    assert.deepEqual(withCalls({ pool: "local", tokens: [5, 5] }), {
      costUsd: undefined,
      costMissing: false,
      unbilled: "local",
    });
    assert.deepEqual(withCalls({ costUsd: 0, tokens: [5, 5] }), {
      costUsd: 0,
      costMissing: false,
      unbilled: undefined,
    });
    // One call that reported its tokens doesn't speak for the other.
    const partly = reply("completed", { createdAt: "2020-01-01T00:00:00.000Z" });
    call(partly.sessionId, partly.turnId, { costUsd: 0, tokens: [100, 10] });
    call(partly.sessionId, partly.turnId, { costUsd: 0 });
    const { inputTokens, outputTokens, tokensMissing } = repo.get(workspaceId, partly.executionId);
    assert.deepEqual(
      { inputTokens, outputTokens, tokensMissing },
      { inputTokens: 100, outputTokens: 10, tokensMissing: true },
    );
    // It failed before it called a model, so there is nothing to be missing.
    assert.equal(repo.get(workspaceId, reply("failed").executionId).costMissing, false);
    const totals = repo.readTotals({ workspaceId });
    assert.equal(totals.runs, 8);
    assert.equal(totals.costUsd, 0.1);
    assert.equal(totals.costMissingRuns, 3);
    assert.equal(totals.unbilledRuns, 2);
    assert.equal(totals.tokensMissingRuns, 3);
    assert.equal(totals.inputTokens, 130);
  });

  it("reads a worker from its step and its own chat, second tries included", () => {
    const { db, workspaceId, repo, executions, newChat, trace, call, tool } = setup();
    const parent = newChat();
    const child = newChat();
    const runId = `run-${randomUUID()}`;
    new ChatDelegationRunRepository(db).create({
      runId,
      sessionId: parent,
      taskId: "task",
      objective: "Ship it",
      roles: ["coder"],
      mode: "sequential",
    });
    const steps = new ChatDelegationStepRepository(db);
    const step = (extra: Partial<Parameters<typeof steps.create>[0]>) => {
      const stepId = `step-${randomUUID()}`;
      steps.create({ stepId, runId, role: "coder", index: 0, agent: referenceTo(coder), ...extra });
      return `step:${stepId}`;
    };
    trace(child, `first-${child}`, "failed");
    trace(child, `second-${child}`, "completed", { model: "model-b" });
    call(child, `first-${child}`, { costUsd: 0.1, tokens: [10, 1] });
    call(child, `second-${child}`, { costUsd: 0.2, tokens: [20, 2] });
    tool(child, `first-${child}`);
    tool(child, `second-${child}`, "approval-b");
    const done = step({
      status: "completed",
      label: "Fix the upgrade",
      instructionSnapshot: { objective: "Fix the upgrade path and prove it" },
      childSessionId: child,
      childTurnId: `second-${child}`,
      startedAt: "2026-12-31T10:00:00.000Z",
      finishedAt: "2026-12-31T10:01:00.000Z",
    });
    const run = repo.get(workspaceId, done);
    assert.equal(run.origin, "delegated");
    assert.equal(run.status, "finished");
    assert.equal(run.sessionId, parent);
    assert.equal(run.workSessionId, child);
    assert.equal(run.assignment, "Fix the upgrade");
    assert.equal(run.request, "Fix the upgrade path and prove it");
    assert.equal(run.model, "model-b");
    assert.equal(run.durationMs, 60_000);
    assert.ok(Math.abs((run.costUsd ?? 0) - 0.3) < 1e-9);
    assert.equal(run.toolCalls, 2);
    assert.equal(run.approvals, 1);

    const waitingChat = newChat();
    trace(waitingChat, `turn-${waitingChat}`, "waiting_for_approval");
    const waiting = step({ status: "running", childSessionId: waitingChat, childTurnId: `turn-${waitingChat}` });
    assert.equal(repo.get(workspaceId, waiting).status, "needs_you");
    const asking = (decision?: "approved") =>
      repo.get(
        workspaceId,
        step({
          status: "running",
          childSessionId: child,
          childTurnId: `second-${child}`,
          workResult: {
            disposition: "scope_expansion",
            summary: "It needs another folder.",
            changedFiles: [],
            evidenceRefs: [],
            scopeExpansion: { paths: ["docs"], reason: "The guide is there.", ...(decision ? { decision } : {}) },
          } as unknown as DelegatedWorkResult,
        }),
      ).status;
    assert.equal(asking(), "needs_you");
    assert.equal(asking("approved"), "running");
    const pending = repo.get(workspaceId, step({ status: "pending", label: "coder" }));
    assert.equal(pending.status, "queued");
    assert.equal(pending.startedAt, undefined);
    assert.equal(pending.workSessionId, undefined);
    assert.equal(pending.assignment, "Ship it");
    assert.equal(repo.get(workspaceId, step({ status: "failed", error: "No key" })).error, "No key");
    assert.equal(repo.get(workspaceId, step({ status: "skipped" })).status, "stopped");
    assert.equal(executions.findStepAgent(done.slice(5))?.agentId, coder.agentId);
    assert.equal(repo.readTotals({ workspaceId }).runs, 7);
  });

  it("filters, pages newest first, and totals every match rather than one page", () => {
    const { db, workspaceId, repo, reply } = setup();
    const ids = [1, 2, 3].map(
      (day) =>
        reply("completed", {
          createdAt: `2026-12-0${day}T10:00:00.000Z`,
          ...(day === 2 ? { agent: referenceTo(coder), model: "model-b" } : {}),
        }).executionId,
    );
    // Two at the same moment must both show, once each.
    const twins = [reply("failed"), reply("failed")].map(({ executionId, turnId }) => {
      db.prepare("UPDATE agent_executions SET created_at = ? WHERE turn_id = ?").run(
        "2026-12-04T10:00:00.000Z",
        turnId,
      );
      return executionId;
    });
    const seen: string[] = [];
    let after: string | undefined;
    do {
      const page = repo.list({ workspaceId }, 1, after);
      seen.push(...page.items.map(({ executionId }) => executionId));
      after = page.next;
    } while (after);
    assert.deepEqual(seen, [...twins.sort().reverse(), ids[2], ids[1], ids[0]]);
    const found = (filter: object) => repo.list({ workspaceId, ...filter }).items.map(({ executionId }) => executionId);
    assert.deepEqual(found({ agentId: coder.agentId }), [ids[1]]);
    assert.deepEqual(found({ model: "model-b" }), [ids[1]]);
    assert.deepEqual(found({ from: "2026-12-02T00:00:00.000Z", to: "2026-12-03T00:00:00.000Z" }), [ids[1]]);
    assert.deepEqual(found({ projectId: "nowhere" }), []);
    assert.deepEqual(repo.list({ workspaceId: "another" }).items, []);
    assert.equal(repo.readTotals({ workspaceId, agentId: qa.agentId }).runs, 4);
    assert.deepEqual(repo.readOptions(workspaceId).models, ["model-a", "model-b"]);
    assert.deepEqual(
      new Set(repo.readOptions(workspaceId).agents.map(({ roleId }) => roleId)),
      new Set(["qa", "coder"]),
    );
    assert.throws(() => repo.list({ workspaceId }, 50, "not a page"), /page link/u);
  });

  it("leaves tests out unless asked, and one with hidden names out always", () => {
    const { db, workspaceId, repo, reply } = setup();
    const tests = new AgentTestRepository(db);
    const shown = reply("completed", { origin: "test" });
    const hidden = reply("completed", { origin: "test" });
    for (const [{ turnId }, blind] of [
      [shown, false],
      [hidden, true],
    ] as const)
      tests.createRun({
        runId: `test-${turnId}`,
        workspaceId,
        assignment: "Compare these",
        criteria: [{ id: "useful", label: "Useful to me" }],
        level: "answer_only",
        blind,
        createdAt: "2026-12-31T10:00:00.000Z",
        results: [{ resultId: turnId, candidate: { kind: "agent", name: qa.name, agentId: qa.agentId } }],
      });
    assert.deepEqual(repo.list({ workspaceId }).items, []);
    assert.equal(repo.readTotals({ workspaceId }).runs, 0);
    const [only, ...rest] = repo.list({ workspaceId, tests: true }).items;
    assert.deepEqual(rest, []);
    assert.equal(only?.executionId, shown.executionId);
    assert.equal(only?.testId, `test-${shown.turnId}`);
    assert.equal(only?.assignment, "Compare these");
    assert.throws(() => repo.get(workspaceId, hidden.executionId), /not found/iu);
    assert.throws(() => repo.rate(workspaceId, hidden.executionId, "helpful"), /not found/iu);
    assert.throws(() => repo.rate(workspaceId, shown.executionId, "helpful"), /own page/u);
  });

  it("names the agent of each of a chat's own messages", () => {
    const { db, repo, executions, newChat, workspaceId } = setup();
    const [sessionId, other] = [newChat(), newChat()];
    const record = (agent: AgentReference, turn: string, origin?: "test", chat = sessionId) =>
      executions.recordTurn(agent, { workspaceId, sessionId: chat, turnId: `${turn}-${sessionId}` }, origin);
    // Saved rather than built in: a new database has no rows for the built-in roles.
    const saved = new AgentProfileRepository(db).create({
      roleId: `role-${randomUUID().slice(0, 8)}`,
      name: "Release Checker",
      title: "Release Checker",
      summary: "Checks releases.",
    });
    record(referenceTo(saved), "one");
    record({ ...referenceTo(saved), agentId: "deleted-agent" }, "two");
    record(referenceTo(saved), "three", "test");
    record(referenceTo(saved), "four", undefined, other);

    assert.deepEqual(
      repo.listTurnAgents(sessionId).sort((a, b) => a.turnId.localeCompare(b.turnId)),
      [
        { turnId: `one-${sessionId}`, agentId: saved.agentId, name: "Release Checker" },
        { turnId: `two-${sessionId}`, agentId: "deleted-agent" },
      ],
    );
  });

  it("keeps one rating for a run that has ended", () => {
    const { workspaceId, repo, reply } = setup();
    const { executionId } = reply("completed");
    const now = "2027-01-01T10:00:00.000Z";
    repo.rate(workspaceId, executionId, "helpful", { note: "Found the bug", now });
    assert.deepEqual(repo.get(workspaceId, executionId).rating, {
      rating: "helpful",
      note: "Found the bug",
      ratedAt: now,
    });
    repo.rate(workspaceId, executionId, "not_helpful", { now });
    assert.deepEqual(repo.get(workspaceId, executionId).rating, { rating: "not_helpful", ratedAt: now });
    assert.equal(repo.readTotals({ workspaceId }).notHelpful, 1);
    repo.rate(workspaceId, executionId, null);
    assert.equal(repo.get(workspaceId, executionId).rating, undefined);
    assert.throws(() => repo.rate(workspaceId, reply("running").executionId, "helpful"), /once it has ended/u);
    assert.throws(() => repo.get("another", executionId), /not found/iu);
    assert.throws(() => repo.rate("another", executionId, "helpful"), /not found/iu);
    assert.throws(() => repo.rate(workspaceId, "turn:nothing", "helpful"), /not found/iu);
  });
}
