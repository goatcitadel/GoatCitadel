import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { BUILTIN_AGENT_PROFILES, type AgentReference, type FrozenChatAgent } from "@goatcitadel/contracts";
import { AgentProfileRepository } from "./agent-profile-repo.js";
import { ChatDelegationRunRepository } from "./chat-delegation-run-repo.js";
import { ChatDelegationStepRepository } from "./chat-delegation-step-repo.js";
import { ChatSessionLifecycleRepository } from "./chat-session-lifecycle-repo.js";
import { ChatSessionPrefsRepository } from "./chat-session-prefs-repo.js";
import type { DatabaseClient } from "./db.js";
import { SessionMutationAdmissionRepository } from "./session-mutation-admission-repo.js";

const qa = BUILTIN_AGENT_PROFILES.find(({ roleId }) => roleId === "qa")!;
const reference: AgentReference = { agentId: qa.agentId, roleId: "qa", revision: 4, sha256: "d".repeat(64) };
const agent: FrozenChatAgent = {
  ...reference,
  version: 1,
  name: qa.name,
  title: qa.title,
  summary: qa.summary,
  instructions: qa.specialist,
};

/** The same checks run on SQLite, a new PostgreSQL database and an upgraded one. */
export function agentExecutionTests(open: () => DatabaseClient): void {
  const newChat = (db: DatabaseClient): string => {
    const sessionId = `session-${randomUUID()}`;
    new ChatSessionLifecycleRepository(db).initialize({
      workspaceId: "workspace-a",
      sessionId,
      actorId: "operator-a",
      idempotencyKey: `initialize-${sessionId}`,
      correlationId: "initialize",
    });
    return sessionId;
  };
  const executions = (db: DatabaseClient, sessionId: string) =>
    db
      .prepare(
        `SELECT execution_id, agent_id, role_id, agent_revision, config_sha256, origin, workspace_id, turn_id, step_id
         FROM agent_executions WHERE session_id = ?`,
      )
      .all<Record<string, unknown>>(sessionId)
      .map((row) => ({ ...row, agent_revision: Number(row.agent_revision) }));
  const recorded = {
    agent_id: qa.agentId,
    role_id: "qa",
    agent_revision: 4,
    config_sha256: "d".repeat(64),
    workspace_id: "workspace-a",
  };
  const admit = (db: DatabaseClient, sessionId: string) => {
    const turnId = `turn-${randomUUID()}`;
    const repo = new SessionMutationAdmissionRepository(db);
    const { admission } = repo.admit({
      workspaceId: "workspace-a",
      sessionId,
      turnId,
      runtimeOwnerId: "test-runtime",
      admissionKind: "turn_write",
      aggregateRevision: 1,
      controllerGeneration: 1,
      actorKind: "system",
      actorId: "system:test",
      operation: "chat.turn.execute",
      materialSha256: "a".repeat(64),
      idempotencyKey: `admit-${turnId}`,
      correlationId: "admit",
    });
    const input = {
      admissionId: admission.admissionId,
      workspaceId: "workspace-a",
      sessionId,
      sessionIncarnationId: admission.sessionIncarnationId,
      turnId,
      requestRuntimeClaim: {
        runtimeOwnerId: admission.runtimeOwnerId!,
        leaseRevision: admission.runtimeLeaseRevision!,
      },
    };
    return { repo, input, turnId };
  };
  const version = "chat.turn.feature-references.v1" as const;

  it("records a Chat turn's agent version once, with the turn's own references", () => {
    const db = open();
    const sessionId = newChat(db);
    const usage = () => new AgentProfileRepository(db).readUsage().find((entry) => entry.agentId === qa.agentId);
    const before = usage()?.runs ?? 0;
    const { repo, input, turnId } = admit(db, sessionId);
    const bound = repo.bindFeatureReferences({ ...input, references: { version, agent } });
    assert.deepEqual(repo.bindFeatureReferences({ ...input, references: { version, agent } }), bound);
    assert.deepEqual(repo.findFeatureReferences(input)?.references.agent, agent);
    assert.deepEqual(executions(db, sessionId), [
      { ...recorded, execution_id: `turn:${turnId}`, origin: "chat", turn_id: turnId, step_id: null },
    ]);
    assert.equal(usage()?.runs, before + 1);
    assert.ok(usage()?.lastRunAt);
  });

  it("records a test apart from the agent's work, and unsaved settings not at all", () => {
    const db = open();
    const sessionId = newChat(db);
    const usage = () => new AgentProfileRepository(db).readUsage().find((entry) => entry.agentId === qa.agentId)?.runs;
    const before = usage();
    const agentTest = { runId: "run", resultId: "result", level: "answer_only" as const };
    const saved = admit(db, sessionId);
    saved.repo.bindFeatureReferences({
      ...saved.input,
      references: { version, agent, agentTest: { ...agentTest, agent: reference } },
    });
    const other = newChat(db);
    const draft = admit(db, other);
    draft.repo.bindFeatureReferences({ ...draft.input, references: { version, agent, agentTest } });
    assert.deepEqual(executions(db, sessionId), [
      { ...recorded, execution_id: `turn:${saved.turnId}`, origin: "test", turn_id: saved.turnId, step_id: null },
    ]);
    assert.deepEqual(executions(db, other), []);
    assert.equal(usage(), before);
  });

  it("records nothing for a turn without an agent, or one that was refused", () => {
    const db = open();
    const sessionId = newChat(db);
    const plain = admit(db, sessionId);
    const route = { primary: { providerId: "local", model: "test" }, fingerprint: "b".repeat(64) };
    plain.repo.bindFeatureReferences({ ...plain.input, references: { version, providerRoute: route } });
    assert.throws(() => plain.repo.bindFeatureReferences({ ...plain.input, references: { version, agent } }));
    assert.deepEqual(executions(db, sessionId), []);
  });

  it("records a delegated step under the chat that delegated it", () => {
    const db = open();
    const sessionId = newChat(db);
    const { runId, stepId, steps } = newStep(db, sessionId);
    const step = steps.create({
      stepId,
      runId,
      role: "qa",
      index: 0,
      status: "pending",
      agent: reference,
      instructionSnapshot: {
        specialist: {
          version: 1,
          agentId: qa.agentId,
          roleId: "qa",
          updatedAt: "2026-12-30T12:00:00.000Z",
          source: "builtin",
          instructions: qa.specialist,
        },
      },
    });
    assert.deepEqual(Object.keys(step.instructionSnapshot!), ["specialist"]);
    assert.deepEqual(steps.findAgent(stepId), reference);
    assert.equal(steps.findAgent("another-step"), undefined);
    assert.deepEqual(executions(db, sessionId), [
      { ...recorded, execution_id: `step:${stepId}`, origin: "delegated", turn_id: null, step_id: stepId },
    ]);
  });

  it("refuses a step whose agent is for another role", () => {
    const db = open();
    const sessionId = newChat(db);
    const { runId, stepId, steps } = newStep(db, sessionId);
    const base = { stepId, runId, index: 0, status: "pending" as const };
    assert.throws(() => steps.create({ ...base, role: "coder", agent: reference }), /agent/u);
    assert.deepEqual(executions(db, sessionId), []);
    assert.equal(steps.listByRun(runId).length, 0);
  });

  it("keeps the agent a chat uses until it is cleared", () => {
    const db = open();
    const sessionId = newChat(db);
    const prefs = new ChatSessionPrefsRepository(db);
    const { revision } = prefs.ensure(sessionId);
    const chosen = prefs.patch(sessionId, { agentId: qa.agentId });
    assert.equal(chosen.agentId, qa.agentId);
    assert.ok(chosen.revision > revision);
    assert.equal(prefs.patch(sessionId, { webMode: "off" }).agentId, qa.agentId);
    assert.equal(prefs.patch(sessionId, { agentId: null }).agentId, undefined);
  });

  function newStep(db: DatabaseClient, sessionId: string) {
    const runId = `run-${randomUUID()}`;
    new ChatDelegationRunRepository(db).create({
      runId,
      sessionId,
      taskId: `task-${runId}`,
      objective: "Check it",
      roles: ["qa"],
      mode: "sequential",
      status: "running",
    });
    return { runId, stepId: `step-${randomUUID()}`, steps: new ChatDelegationStepRepository(db) };
  }
}
