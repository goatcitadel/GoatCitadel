import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ConflictError, type ChatPlanLimitFailureRecord } from "@goatcitadel/contracts";
import type { Storage } from "@goatcitadel/storage";
import {
  ChatPlanLimitRetryService,
  createChatPlanLimitRetryService,
  type ChatPlanLimitRetryServiceDependencies,
} from "./chat-plan-limit-retry-service.js";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "./migrated-storage.test-support.js";

const START = Date.parse("2026-12-23T12:00:00.000Z");
const RESET = "2026-12-23T15:00:00.000Z";
const AFTER_RESET = Date.parse(RESET) + 60_000;
const OPERATOR = { actorId: "operator-1", authActorSource: "token" };

const storages = new TempMigratedStorages();
const open: Storage[] = [];
beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);
afterEach(() => {
  for (const storage of open.splice(0)) storage.close();
  storages.cleanup();
});

function addTurn(
  storage: Storage,
  turnId: string,
  planLimit?: ChatPlanLimitFailureRecord,
  from: { startedAt?: number; authority?: "operator" | "unknown"; sessionId?: string } = {},
) {
  const sessionId = from.sessionId ?? "session-1";
  const startedAt = new Date(from.startedAt ?? START - 60_000).toISOString();
  storage.chatMessages.upsert({
    messageId: `msg-${turnId}`,
    sessionId,
    role: "user",
    actorId: "operator",
    actorType: "user",
    sourceAuthority: from.authority ?? "operator",
    content: "Plan my week",
    timestamp: startedAt,
  });
  storage.chatTurnTraces.create({
    startedAt,
    turnId,
    userMessageId: `msg-${turnId}`,
    sessionId,
    status: "failed",
    mode: "chat",
    model: "gpt-5",
    memoryMode: "auto",
    webMode: "quick",
    thinkingLevel: "standard",
    routing: { effectiveProviderId: "openai-codex", effectiveModel: "gpt-5" },
    failure: { failureClass: "provider_rate_limited", message: "limit", ...(planLimit ? { planLimit } : {}) },
  });
  storage.chatSessionBranchState.setActiveLeaf(sessionId, turnId);
}

function harness() {
  const storage = storages.open({ transcriptsDir: "data/transcripts", auditDir: "data/audit" });
  open.push(storage);
  storage.chatSessionMeta.ensure("session-1", undefined, "workspace-1");
  addTurn(storage, "turn-1", { resetsAt: RESET });
  const clock = { now: START };
  const retryTurn = vi.fn<ChatPlanLimitRetryServiceDependencies["retryTurn"]>(async () => undefined);
  const publishRealtime = vi.fn(async () => undefined);
  const work: Promise<unknown>[] = [];
  const make = () =>
    new ChatPlanLimitRetryService({
      storage: storage as never,
      retryTurn,
      publishRealtime,
      runWork: (run) => {
        const task = run();
        work.push(task);
        return task;
      },
      now: () => clock.now,
    });
  const sweep = async (service: ChatPlanLimitRetryService, at: number) => {
    clock.now = at;
    await service.runDue();
    await Promise.all(work.splice(0));
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { storage, service: make(), make, clock, retryTurn, publishRealtime, sweep };
}

describe("ChatPlanLimitRetryService", () => {
  it("waits for the reset, then retries once with the stopped answer's settings, even after a restart", async () => {
    const { service, make, retryTurn, sweep, publishRealtime } = harness();
    const waiting = await service.schedule("session-1", "turn-1", OPERATOR);
    expect(waiting).toMatchObject({ turnId: "turn-1", retryAt: RESET, status: "waiting" });
    expect(publishRealtime).toHaveBeenCalledWith(
      "chat_plan_limit_retry_changed",
      "chat",
      { sessionId: "session-1" },
      { links: { sessionId: "session-1" } },
    );
    await sweep(service, Date.parse(RESET));
    expect(retryTurn).not.toHaveBeenCalled();

    const restarted = make();
    expect(await restarted.get("session-1")).toEqual(waiting);
    await sweep(restarted, AFTER_RESET);
    await sweep(restarted, AFTER_RESET + 60_000);
    expect(retryTurn).toHaveBeenCalledTimes(1);
    expect(retryTurn).toHaveBeenCalledWith(
      "session-1",
      "turn-1",
      {
        providerId: "openai-codex",
        model: "gpt-5",
        mode: "chat",
        webMode: "quick",
        memoryMode: "auto",
        thinkingLevel: "standard",
        speedMode: undefined,
        subagentPolicy: undefined,
        operatorId: "operator-1",
        authActorId: "operator-1",
        authActorSource: "token",
      },
      { assertStillWanted: expect.any(Function) },
    );
    expect(await restarted.get("session-1")).toBeNull();
  });

  it("does not hold up the tick while an answer runs, or start it twice", async () => {
    const { service, retryTurn, clock } = harness();
    let finish = () => {};
    retryTurn.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
    await service.schedule("session-1", "turn-1", OPERATOR);
    clock.now = AFTER_RESET;
    await service.runDue();
    clock.now += 60_000;
    await service.runDue();
    await vi.waitFor(() => expect(retryTurn).toHaveBeenCalledTimes(1));
    finish();
  });

  it("does nothing once cancelled", async () => {
    const { service, retryTurn, sweep } = harness();
    await service.schedule("session-1", "turn-1", OPERATOR);
    await service.cancel("session-1");
    expect(await service.get("session-1")).toBeNull();
    await sweep(service, AFTER_RESET);
    expect(retryTurn).not.toHaveBeenCalled();
  });

  it("drops the retry when the conversation has moved on or was archived", async () => {
    const { service, storage, retryTurn, sweep } = harness();
    await service.schedule("session-1", "turn-1", OPERATOR);
    addTurn(storage, "turn-2");
    expect(await service.get("session-1")).toBeNull();
    await sweep(service, AFTER_RESET);
    expect(retryTurn).not.toHaveBeenCalled();
    // Going back to the old branch later must not bring it back.
    storage.chatSessionBranchState.setActiveLeaf("session-1", "turn-1");
    expect(await service.get("session-1")).toBeNull();
  });

  it("stays dropped when the operator comes back to the stopped answer after replacing it", async () => {
    const { service, storage, retryTurn, sweep } = harness();
    await service.schedule("session-1", "turn-1", OPERATOR);
    addTurn(storage, "turn-2", undefined, { startedAt: START + 60_000 });
    storage.chatSessionBranchState.setActiveLeaf("session-1", "turn-1");
    expect(await service.get("session-1")).toBeNull();
    await sweep(service, AFTER_RESET);
    expect(retryTurn).not.toHaveBeenCalled();
  });

  it("is not dropped by a background turn the operator never sent", async () => {
    const { service, storage, retryTurn, sweep } = harness();
    await service.schedule("session-1", "turn-1", OPERATOR);
    addTurn(storage, "heartbeat-1", undefined, { startedAt: START + 60_000, authority: "unknown" });
    storage.chatSessionBranchState.setActiveLeaf("session-1", "turn-1");
    await sweep(service, AFTER_RESET);
    expect(retryTurn).toHaveBeenCalledTimes(1);
  });

  it("says a retry can't be cancelled once it has started", async () => {
    const { service, retryTurn, clock } = harness();
    let finish = () => {};
    retryTurn.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
    await service.schedule("session-1", "turn-1", OPERATOR);
    clock.now = AFTER_RESET;
    await service.runDue();
    await vi.waitFor(() => expect(retryTurn).toHaveBeenCalledTimes(1));
    await expect(service.cancel("session-1")).rejects.toThrow("already started");
    finish();
  });

  it("does not let failed retries from other conversations use up the waiting places", async () => {
    const { service, storage } = harness();
    const failed = Array.from({ length: 200 }, (_, index) => ({
      sessionId: `old-${index}`,
      turnId: `turn-old-${index}`,
      retryAt: RESET,
      createdAt: new Date(START).toISOString(),
      status: "failed",
      attempts: 1,
      actorId: "operator-1",
    }));
    storage.systemSettings.set("chat_plan_limit_retries_v1", failed);
    await expect(service.schedule("session-1", "turn-1", OPERATOR)).resolves.toMatchObject({ status: "waiting" });
    // Conversations still stopped at their limit keep their places.
    for (const { sessionId, turnId } of failed) {
      storage.chatSessionMeta.ensure(sessionId, undefined, "workspace-1");
      addTurn(storage, turnId, { resetsAt: RESET }, { sessionId });
    }
    storage.systemSettings.set(
      "chat_plan_limit_retries_v1",
      failed.map((entry) => ({ ...entry, status: "waiting" })),
    );
    await expect(service.schedule("session-1", "turn-1", OPERATOR)).rejects.toThrow("Too many");
  });

  it("gives up the waiting places of conversations that have moved on", async () => {
    const { service, storage } = harness();
    addTurn(storage, "turn-2", { resetsAt: RESET });
    const waiting = (sessionId: string, turnId: string) => ({
      sessionId,
      turnId,
      retryAt: RESET,
      createdAt: new Date(START).toISOString(),
      status: "waiting",
      attempts: 0,
      actorId: "operator-1",
    });
    storage.systemSettings.set(
      "chat_plan_limit_retries_v1",
      Array.from({ length: 200 }, (_, index) => waiting(`gone-${index}`, "turn-old")),
    );
    await expect(service.schedule("session-1", "turn-2", OPERATOR)).resolves.toMatchObject({ status: "waiting" });
    expect(storage.systemSettings.get("chat_plan_limit_retries_v1")?.value).toHaveLength(1);
  });

  it("keeps a saved change when the page could not be told about it", async () => {
    const { service, publishRealtime, retryTurn, sweep } = harness();
    publishRealtime.mockRejectedValue(new Error("realtime is down"));
    await expect(service.schedule("session-1", "turn-1", OPERATOR)).resolves.toMatchObject({ status: "waiting" });
    await expect(service.cancel("session-1")).resolves.toBeUndefined();
    await service.schedule("session-1", "turn-1", OPERATOR);
    await sweep(service, AFTER_RESET);
    expect(retryTurn).toHaveBeenCalledTimes(1);
  });

  it("lets the retry check, once it holds the conversation, that the operator has not moved on", async () => {
    const { service, storage, retryTurn, sweep } = harness();
    const checks: unknown[] = [];
    retryTurn.mockImplementation(async (_sessionId, _turnId, _input, options) => {
      checks.push(await options.assertStillWanted());
      addTurn(storage, "turn-2", undefined, { startedAt: AFTER_RESET });
      await options.assertStillWanted();
      checks.push("answered the old message");
    });
    await service.schedule("session-1", "turn-1", OPERATOR);
    await sweep(service, AFTER_RESET);
    expect(checks).toEqual([undefined]);
    storage.chatSessionBranchState.setActiveLeaf("session-1", "turn-1");
    expect(storage.systemSettings.get("chat_plan_limit_retries_v1")?.value).toEqual([]);
  });

  it("keeps a started retry in the work that shutdown waits for", async () => {
    const { storage } = harness();
    const backgroundTasks = new Set<Promise<void>>();
    let finish = () => {};
    const retryTurn = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const service = createChatPlanLimitRetryService(
      { storage: storage as never, publishRealtime: async () => undefined, backgroundTasks },
      { retryTurn, runWork: (work) => work() },
    );
    storage.systemSettings.set("chat_plan_limit_retries_v1", [
      {
        sessionId: "session-1",
        turnId: "turn-1",
        retryAt: new Date(Date.now() - 60_000).toISOString(),
        createdAt: new Date(START).toISOString(),
        status: "waiting",
        attempts: 0,
        actorId: "operator-1",
      },
    ]);
    await service.runDue();
    await vi.waitFor(() => expect(retryTurn).toHaveBeenCalledTimes(1));
    expect(backgroundTasks.size).toBe(1);
    finish();
    await vi.waitFor(() => expect(backgroundTasks.size).toBe(0));
  });

  it("keeps a failed sweep away from the reminders that share its tick", async () => {
    const { service, storage } = harness();
    vi.spyOn(storage.systemSettings, "get").mockImplementation(() => {
      throw new Error("database is locked");
    });
    await expect(service.runDue()).resolves.toBeUndefined();
  });

  it("tries a busy conversation again, then says it could not start", async () => {
    const { service, retryTurn, sweep } = harness();
    retryTurn.mockRejectedValue(new ConflictError({ message: "busy" }));
    await service.schedule("session-1", "turn-1", OPERATOR);
    await sweep(service, AFTER_RESET);
    expect(await service.get("session-1")).toMatchObject({ status: "waiting" });
    for (let index = 1; index < 12; index += 1) await sweep(service, AFTER_RESET + index * 31_000);
    expect(retryTurn).toHaveBeenCalledTimes(10);
    expect(await service.get("session-1")).toMatchObject({ status: "failed" });
  });

  it("says so when the retry could not start for another reason", async () => {
    const { service, retryTurn, sweep } = harness();
    retryTurn.mockRejectedValue(new Error("Ward refused"));
    await service.schedule("session-1", "turn-1", OPERATOR);
    await sweep(service, AFTER_RESET);
    await sweep(service, AFTER_RESET + 60_000);
    expect(retryTurn).toHaveBeenCalledTimes(1);
    expect(await service.get("session-1")).toMatchObject({ status: "failed" });
  });

  it("does not answer on its own a day late", async () => {
    const { service, retryTurn, sweep } = harness();
    await service.schedule("session-1", "turn-1", OPERATOR);
    await sweep(service, AFTER_RESET + 25 * 60 * 60_000);
    expect(retryTurn).not.toHaveBeenCalled();
    expect(await service.get("session-1")).toMatchObject({ status: "failed" });
  });

  it("refuses a turn with no reset time, a limit that already reset, and an answer that isn't the latest", async () => {
    const { service, storage, clock } = harness();
    clock.now = AFTER_RESET;
    await expect(service.schedule("session-1", "turn-1", OPERATOR)).rejects.toThrow("already reset");
    clock.now = START;
    addTurn(storage, "turn-2", {});
    await expect(service.schedule("session-1", "turn-2", OPERATOR)).rejects.toThrow("didn't say when");
    await expect(service.schedule("session-1", "turn-1", OPERATOR)).rejects.toThrow("not found");
  });

  it("ignores a damaged saved list instead of failing every sweep", async () => {
    const { service, storage } = harness();
    storage.systemSettings.set("chat_plan_limit_retries_v1", [{ sessionId: 3 }]);
    expect(await service.get("session-1")).toBeNull();
    await expect(service.schedule("session-1", "turn-1", OPERATOR)).resolves.toMatchObject({ status: "waiting" });
  });
});
