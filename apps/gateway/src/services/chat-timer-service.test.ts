import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Storage } from "@goatcitadel/storage";
import { HEARTBEAT_PERMISSION_PROFILE_ID, type NotificationDispatchResult } from "@goatcitadel/contracts";
import type { ChatPlanLimitRetryService } from "./chat-plan-limit-retry-service.js";
import { ChatTimerService } from "./chat-timer-service.js";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "./migrated-storage.test-support.js";

const storages = new TempMigratedStorages();
beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);
afterEach(() => storages.cleanup());

const openStorage: Storage[] = [];

afterEach(() => {
  for (const storage of openStorage.splice(0)) storage.close();
});

/** Timers never touch the plan limit retries that share their tick. */
const NO_PLAN_LIMIT_RETRIES = {} as ChatPlanLimitRetryService;

function harness(ownerId = "worker-a", dispatch = vi.fn(async () => dispatchResult())) {
  const storage = storages.open({ transcriptsDir: "data/transcripts", auditDir: "data/audit" });
  openStorage.push(storage);
  storage.chatSessionMeta.ensure("session-1", undefined, "workspace-1");
  storage.chatSessionMeta.ensure("session-2", undefined, "workspace-2");
  const publishRealtime = vi.fn(async () => undefined);
  const service = new ChatTimerService(
    {
      storage,
      ownerId,
      normalizeWorkspaceId: (workspaceId) => workspaceId?.trim() || "default",
      dispatchNotificationEvent: dispatch,
      publishRealtime,
    },
    NO_PLAN_LIMIT_RETRIES,
  );
  return { storage, service, dispatch, publishRealtime };
}

describe("ChatTimerService", () => {
  it("previews one scoped operator reminder without a write, then refuses invalid or autonomous previews", async () => {
    const { storage, service, dispatch } = harness();
    storage.chatMessages.upsert({
      messageId: "msg",
      sessionId: "session-1",
      role: "user",
      actorId: "operator",
      actorType: "user",
      sourceAuthority: "operator",
      content: "Remind me tomorrow",
      timestamp: new Date().toISOString(),
    });
    storage.chatTurnTraces.create({
      turnId: "turn",
      userMessageId: "msg",
      sessionId: "session-1",
      mode: "chat",
      memoryMode: "off",
      webMode: "off",
      thinkingLevel: "off",
    });
    const localDueAt = new Date(Date.now() + 86_400_000).toISOString().slice(0, 16);
    const args = { localDueAt, timezone: "UTC" };
    const request = {
      agentId: "assistant",
      toolName: "chat.reminder.preview",
      sessionId: "session-1",
      workspaceId: "workspace-1",
      turnId: "turn",
      surface: "chat" as const,
      args,
    };
    await expect(service.preview(request)).resolves.toEqual({ ...args, message: "" });
    await expect(
      service.preview({
        ...request,
        args: { ...args, localDueAt: "2026-03-08T02:30", timezone: "America/Los_Angeles" },
      }),
    ).rejects.toThrow(/does not exist/);
    await expect(service.preview({ ...request, workspaceId: "workspace-2" })).rejects.toThrow(/scope/);
    await expect(service.preview({ ...request, args: { ...args, notificationRuleId: "other" } })).rejects.toThrow();
    await expect(
      service.preview({ ...request, permissionProfileId: HEARTBEAT_PERMISSION_PROFILE_ID }),
    ).rejects.toThrow();
    expect(await service.list("session-1")).toEqual([]);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("recovers the same canonical receipt after a lost response and never re-creates a committed attempt", async () => {
    const { service, publishRealtime } = harness();
    const input = {
      dueAt: new Date(Date.now() + 60_000).toISOString(),
      timezone: "UTC",
      message: "One reminder",
      notificationRuleId: null,
    };
    const first = { key: "one-confirmation", replayOnly: false };
    const replay = { ...first, replayOnly: true };
    const saved = await service.create("session-1", input, "operator", first);
    await expect(service.create("session-1", input, "operator", replay)).resolves.toEqual(saved);
    await expect(service.create("session-1", { ...input, message: "different" }, "operator", first)).rejects.toThrow(
      /differs/,
    );
    await expect(service.create("session-2", input, "operator", replay)).rejects.toThrow(/not found/);
    expect(await service.list("session-1")).toHaveLength(1);
    expect(publishRealtime).toHaveBeenCalledOnce();
  });

  it("persists Chat-only delivery and never invokes notification rules", async () => {
    const { storage, service, dispatch } = harness();
    const timer = await service.create(
      "session-1",
      {
        dueAt: new Date(Date.now() + 15_000).toISOString(),
        timezone: "UTC",
        message: "Only in Chat",
        notificationRuleId: null,
      },
      "operator",
    );
    expect(timer.notificationRuleId).toBeNull();
    const persisted = storage.chatTimers.create({
      timerId: "chat-only-due",
      sessionId: timer.sessionId,
      workspaceId: timer.workspaceId,
      dueAt: "2020-01-01T00:00:00.000Z",
      timezone: timer.timezone,
      message: timer.message,
      notificationRuleId: timer.notificationRuleId,
      cancelOnNextReply: false,
      createdBy: "operator",
    });
    expect(persisted.notificationRuleId).toBeNull();
    expect(await service.runDue()).toMatchObject({ fired: 1, failed: 0 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(storage.chatMessages.get("timer-notice-chat-only-due")?.content).toBe("Only in Chat");
  });

  it("delivers a short synthetic timer once, without firing before its due time", async () => {
    const { storage, service, dispatch } = harness();
    const timer = await service.create(
      "session-1",
      { dueAt: new Date(Date.now() + 6_000).toISOString(), timezone: "UTC", message: "Synthetic timer proof" },
      "synthetic-operator",
    );
    expect((await service.runDue()).claimed).toBe(0);
    expect(dispatch).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 6_100));
    expect(await service.runDue()).toEqual({ claimed: 1, fired: 1, failed: 0 });
    expect(storage.chatMessages.get(`timer-notice-${timer.timerId}`)?.content).toBe("Synthetic timer proof");
    expect((await service.list("session-1"))[0]).toMatchObject({
      status: "fired",
      notificationDeliveryStatus: "no_targets",
    });
    expect((await service.runDue()).claimed).toBe(0);
    expect(dispatch).toHaveBeenCalledTimes(1);
  }, 60_000);

  it("validates bounds and rejects a notification rule from another workspace", async () => {
    const { storage, service } = harness();
    await expect(
      service.create(
        "session-1",
        { dueAt: new Date(Date.now() + 1_000).toISOString(), timezone: "UTC", message: "Too soon" },
        "operator",
      ),
    ).rejects.toThrow(/at least 5 seconds/i);
    storage.notificationRouting.createRule("foreign-rule", "workspace-2", {
      label: "Foreign",
      eventTypes: ["timer.due"],
      targetIds: [],
    });
    await expect(
      service.create(
        "session-1",
        {
          dueAt: new Date(Date.now() + 10_000).toISOString(),
          timezone: "UTC",
          message: "Scoped",
          notificationRuleId: "foreign-rule",
        },
        "operator",
      ),
    ).rejects.toThrow(/notification rule/i);
  });

  it("enforces active timer caps per session and workspace", async () => {
    const { storage, service } = harness();
    const dueAt = new Date(Date.now() + 60_000).toISOString();
    for (let index = 0; index < 25; index += 1) {
      storage.chatTimers.create({
        timerId: `session-cap-${index}`,
        workspaceId: "workspace-1",
        sessionId: "session-1",
        dueAt,
        timezone: "UTC",
        message: "Bounded",
        cancelOnNextReply: false,
        createdBy: "operator",
      });
    }
    await expect(
      service.create("session-1", { dueAt, timezone: "UTC", message: "One too many" }, "operator"),
    ).rejects.toThrow(/maximum of 25/i);

    for (let sessionIndex = 0; sessionIndex < 3; sessionIndex += 1) {
      const sessionId = `workspace-cap-${sessionIndex}`;
      storage.chatSessionMeta.ensure(sessionId, undefined, "workspace-1");
      for (let timerIndex = 0; timerIndex < 25; timerIndex += 1) {
        storage.chatTimers.create({
          timerId: `${sessionId}-${timerIndex}`,
          workspaceId: "workspace-1",
          sessionId,
          dueAt,
          timezone: "UTC",
          message: "Bounded",
          cancelOnNextReply: false,
          createdBy: "operator",
        });
      }
    }
    storage.chatSessionMeta.ensure("workspace-cap-final", undefined, "workspace-1");
    await expect(
      service.create("workspace-cap-final", { dueAt, timezone: "UTC", message: "One too many" }, "operator"),
    ).rejects.toThrow(/maximum of 100/i);
  });

  it("fires provider-free once across workers and retains notice plus canonical notification evidence", async () => {
    const { storage, service, dispatch } = harness();
    const other = new ChatTimerService(
      {
        storage,
        ownerId: "worker-b",
        normalizeWorkspaceId: (workspaceId) => workspaceId?.trim() || "default",
        dispatchNotificationEvent: dispatch,
        publishRealtime: vi.fn(async () => undefined),
      },
      NO_PLAN_LIMIT_RETRIES,
    );
    storage.chatTimers.create({
      timerId: "timer-due",
      workspaceId: "workspace-1",
      sessionId: "session-1",
      dueAt: "2020-01-01T00:00:00.000Z",
      timezone: "UTC",
      message: "Due now",
      cancelOnNextReply: false,
      createdBy: "operator",
    });

    const [first, second] = await Promise.all([service.runDue(), other.runDue()]);
    expect(first.fired + second.fired).toBe(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    const timer = storage.chatTimers.get("timer-due");
    expect(timer.status).toBe("fired");
    expect(storage.chatMessages.get(timer.noticeMessageId!)).toMatchObject({
      actorType: "system",
      actorId: "chat-timer",
      content: "Due now",
    });
    expect((await service.runDue()).claimed).toBe(0);
  });

  it("records a failed canonical timer event when delivery setup throws", async () => {
    const dispatch = vi.fn(async () => {
      throw new Error("delivery unavailable https://secret.example/path");
    });
    const { storage, service } = harness("worker-a", dispatch);
    storage.chatTimers.create({
      timerId: "timer-failed-delivery",
      workspaceId: "workspace-1",
      sessionId: "session-1",
      dueAt: "2020-01-01T00:00:00.000Z",
      timezone: "UTC",
      message: "Still retain me",
      cancelOnNextReply: false,
      createdBy: "operator",
    });
    await expect(service.runDue()).resolves.toMatchObject({ fired: 1, failed: 0 });
    expect(storage.notificationRouting.getEvent("timer-due-timer-failed-delivery")).toMatchObject({
      eventType: "timer.due",
      message: "Still retain me",
    });
    expect(storage.chatTimers.get("timer-failed-delivery").notificationDeliveryStatus).toBe("failed");
  });

  it("cancels reply-sensitive timers only when given a committed message id", async () => {
    const { service } = harness();
    const timer = await service.create(
      "session-1",
      {
        dueAt: new Date(Date.now() + 10_000).toISOString(),
        timezone: "UTC",
        message: "Cancel on reply",
        cancelOnNextReply: true,
      },
      "operator",
    );
    await expect(service.cancelOnCommittedReply("session-1", "committed-message")).resolves.toBe(1);
    expect((await service.list("session-1")).find((item) => item.timerId === timer.timerId)).toMatchObject({
      status: "cancelled",
      cancelledByMessageId: "committed-message",
    });
  });
});

function dispatchResult(): NotificationDispatchResult {
  return {
    event: {
      eventId: "event-1",
      workspaceId: "workspace-1",
      eventType: "timer.due",
      title: "Timer",
      message: "Due",
      source: "chat.timer",
      createdAt: new Date().toISOString(),
    },
    deliveries: [],
    status: "no_targets",
  };
}
