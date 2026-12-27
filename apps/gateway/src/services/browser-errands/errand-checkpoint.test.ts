import { createHash } from "node:crypto";
import { computeEffectiveChatTurnRequestMaterialSha256 } from "@goatcitadel/contracts";
import { expect, it, vi } from "vitest";
import type { BrowserResearch, ChatToolRunRecord, ToolInvokeRequest } from "@goatcitadel/contracts";
import { researchCheckpoints } from "./errand-checkpoint.js";
import { RESEARCH_CONTINUATION } from "./errand-constants.js";

it.each(["fresh", "legacy"])("retains %s ownership and consumes a scoped continuation once", async (kind) => {
  const request = { content: "research" };
  const admissionMaterialSha256 = createHash("sha256")
    .update('{"request":{"content":"research"},"version":2}')
    .digest("hex");
  const ids = { sessionId: "session", toolRunId: "tool", turnId: "turn", toolName: "browser.errand" };
  const run: ChatToolRunRecord = {
    ...ids,
    status: "started",
    startedAt: new Date().toISOString(),
    result: { existing: true },
  };
  const identity = { ...ids, workspaceId: "work", authActorId: "owner", authActorSource: "token" };
  const patch = vi.fn(async (_id: string, update: Partial<ChatToolRunRecord>) => Object.assign(run, update));
  let parentStatus = "running";
  const store = researchCheckpoints({
    chatToolRuns: { getForUpdate: async () => run, patch },
    chatTurnCapabilityProfiles: { findByTurn: async () => (kind === "legacy" ? { identity } : undefined) },
    workspaces: { find: async () => ({ citadelId: "home" }) },
    sessionMutationAdmissions: { findDurableRunIdForTurn: async () => "durable" },
    durableRuns: {
      getRun: async () => ({
        runId: "durable",
        status: parentStatus,
        workflowKey: "chat.turn.execute",
        payload: {
          version: "chat.turn.execute.v2",
          admissionId: "admission",
          sessionIncarnationId: "incarnation",
          workspaceId: "work",
          sessionId: "session",
          turnId: "turn",
          admissionAggregateRevision: 1,
          admissionControllerGeneration: 1,
          admissionMaterialSha256,
          request,
          effectiveRequestMaterialSha256: computeEffectiveChatTurnRequestMaterialSha256(
            admissionMaterialSha256,
            request,
          ),
          userMessageId: "user",
          assistantMessageId: "assistant",
          branchKind: "main",
          threadEventType: "message",
          requestActor: { actorKind: "operator", actorId: "owner", authActorId: "owner", authActorSource: "token" },
          policyRunIdDerivation: { version: 1, kind: "durable_run_id", runId: "durable" },
        },
      }),
    },
    sessions: { getBySessionId: async () => ({ channel: "mission", workspaceId: "work" }) },
    runImmediateTransaction: async (fn: () => Promise<unknown>) => fn(),
  } as never);
  const data: BrowserResearch = {
    version: 1,
    findings: [
      { subject: "Box", source: "demo.example", fact: "In stock", step: 1, observedAt: new Date().toISOString() },
    ],
    pages: 1,
    searches: 1,
    stepLimit: 60,
  };
  const req: ToolInvokeRequest = { ...ids, workspaceId: "work", agentId: "assistant", args: {} };
  await store.save(req, "attempt", 1, data);
  expect(run.result).toMatchObject({ existing: true, researchRevision: 1, research: { partial: true } });
  await expect(store.save(req, "attempt", 1, data)).rejects.toThrow();
  await expect(store.save(req, "other", 2, data)).rejects.toThrow();
  await expect(store.save({ ...req, workspaceId: "other" }, "attempt", 2, data)).rejects.toThrow();
  const key = { ...ids, actorId: "owner", actorSource: "token" };
  expect(await store.continuation(key)).toBeUndefined();
  parentStatus = "failed";
  expect(await store.continuation(key)).toContain("Research only");
  run.status = "failed";
  run.finishedAt = new Date().toISOString();
  await expect(store.save(req, "attempt", 2, data)).rejects.toThrow();
  const expected = await store.continuation(key);
  expect(expected).toContain("Research only");
  expect(expected).not.toContain("In stock");
  expect(expected?.startsWith(RESEARCH_CONTINUATION)).toBe(true);
  expect(await store.continuation({ ...key, actorId: "wrong" }, expected)).toBeUndefined();
  expect(await store.continuation({ ...key, sessionId: "other" }, expected)).toBeUndefined();
  expect(await store.continuation(key, "different sources")).toBeUndefined();
  const started = run.startedAt;
  run.startedAt = new Date(Date.now() - 86_400_001).toISOString();
  expect(await store.continuation(key, expected)).toBeUndefined();
  run.startedAt = started;
  expect(run.result?.researchContinued).toBeUndefined();
  expect(await store.continuation(key, expected)).toBe(expected);
  expect(await store.continuation(key, expected)).toBeUndefined();
  expect(patch).toHaveBeenCalledTimes(2);
});

it.each([
  ["limited", false, false],
  ["full", true, true],
  ["unset", undefined, true],
] as const)(
  "offers to continue the research of a message with %s web access",
  async (_name, fullWebAccess, offered) => {
    const ids = { sessionId: "session", toolRunId: "tool", turnId: "turn", toolName: "browser.errand" };
    const now = new Date().toISOString();
    const findings = [{ subject: "Box", source: "demo.example", fact: "In stock", step: 1, observedAt: now }];
    const run: ChatToolRunRecord = {
      ...ids,
      status: "failed",
      startedAt: now,
      finishedAt: now,
      result: { research: { version: 1, partial: true, findings, pages: 1, searches: 1, stepLimit: 60 } },
    };
    const identity = { ...ids, workspaceId: "work", authActorId: "owner", authActorSource: "token" };
    const store = researchCheckpoints({
      chatToolRuns: { getForUpdate: async () => run },
      chatTurnCapabilityProfiles: { findByTurn: async () => ({ identity }) },
      sessionMutationAdmissions: { findDurableRunIdForTurn: async () => "durable" },
      durableRuns: {
        getRun: async () => ({
          runId: "durable",
          status: "completed",
          payload: { request: { content: "research", fullWebAccess } },
        }),
      },
      sessions: { getBySessionId: async () => ({ channel: "mission", workspaceId: "work" }) },
      runImmediateTransaction: async (fn: () => Promise<unknown>) => fn(),
    } as never);
    const text = await store.continuation({ ...ids, actorId: "owner", actorSource: "token" });
    expect(text !== undefined).toBe(offered);
  },
);
