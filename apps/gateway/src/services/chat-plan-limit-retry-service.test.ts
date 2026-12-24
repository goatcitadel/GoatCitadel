import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ConflictError, type ChatPlanLimitFailureRecord } from "@goatcitadel/contracts";
import type { Storage } from "@goatcitadel/storage";
import { ChatPlanLimitRetryService } from "./chat-plan-limit-retry-service.js";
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
  from: { startedAt?: number; authority?: "operator" | "unknown" } = {},
) {
  const startedAt = new Date(from.startedAt ?? START - 60_000).toISOString();
  storage.chatMessages.upsert({
    messageId: `msg-${turnId}`,
    sessionId: "session-1",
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
    sessionId: "session-1",
    status: "failed",
    mode: "chat",
    model: "gpt-5",
    memoryMode: "auto",
    webMode: "quick",
    thinkingLevel: "standard",
    routing: { effectiveProviderId: "openai-codex", effectiveModel: "gpt-5" },
    failure: { failureClass: "provider_rate_limited", message: "limit", ...(planLimit ? { planLimit } : {}) },
  });
  storage.chatSessionBranchState.setActiveLeaf("session-1", turnId);
}

function harness() {
  const storage = storages.open({ transcriptsDir: "data/transcripts", auditDir: "data/audit" });
  open.push(storage);
  storage.chatSessionMeta.ensure("session-1", undefined, "workspace-1");
  addTurn(storage, "turn-1", { resetsAt: RESET });
  const clock = { now: START };
  const retryTurn = vi.fn(async (): Promise<unknown> => undefined);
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
    expect(retryTurn).toHaveBeenCalledWith("session-1", "turn-1", {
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
    });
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
      turnId: "turn-old",
      retryAt: RESET,
      createdAt: new Date(START).toISOString(),
      status: "failed",
      attempts: 1,
      actorId: "operator-1",
    }));
    storage.systemSettings.set("chat_plan_limit_retries_v1", failed);
    await expect(service.schedule("session-1", "turn-1", OPERATOR)).resolves.toMatchObject({ status: "waiting" });
    storage.systemSettings.set(
      "chat_plan_limit_retries_v1",
      failed.map((entry) => ({ ...entry, status: "waiting" })),
    );
    await expect(service.schedule("session-1", "turn-1", OPERATOR)).rejects.toThrow("Too many");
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
