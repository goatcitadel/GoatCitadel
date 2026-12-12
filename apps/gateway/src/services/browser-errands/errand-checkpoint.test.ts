import { expect, it, vi } from "vitest";
import type { BrowserResearch, ChatToolRunRecord, ToolInvokeRequest } from "@goatcitadel/contracts";
import { researchCheckpoints } from "./errand-checkpoint.js";

it("retains tool ownership and consumes a scoped continuation once", async () => {
  const ids = { sessionId: "session", toolRunId: "tool", turnId: "turn", toolName: "browser.errand" };
  const run: ChatToolRunRecord = {
    ...ids,
    status: "started",
    startedAt: new Date().toISOString(),
    result: { existing: true },
  };
  const identity = { ...ids, workspaceId: "work", authActorId: "owner", authActorSource: "token" };
  const patch = vi.fn(async (_id: string, update: Partial<ChatToolRunRecord>) => Object.assign(run, update));
  const store = researchCheckpoints({
    chatToolRuns: { getForUpdate: async () => run, patch },
    chatTurnCapabilityProfiles: { findByTurn: async () => ({ identity }) },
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
  expect(await store.continuation(key, true)).toBeUndefined();
  run.status = "failed";
  run.finishedAt = new Date().toISOString();
  await expect(store.save(req, "attempt", 2, data)).rejects.toThrow();
  expect(await store.continuation({ ...key, actorId: "wrong" }, true)).toBeUndefined();
  expect(await store.continuation({ ...key, sessionId: "other" }, true)).toBeUndefined();
  expect(await store.continuation(key, false)).toContain("Research only");
  expect(await store.continuation(key, true)).not.toContain("In stock");
  expect(await store.continuation(key, true)).toBeUndefined();
  expect(patch).toHaveBeenCalledTimes(2);
});
