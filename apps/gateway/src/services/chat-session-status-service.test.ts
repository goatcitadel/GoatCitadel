import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createSqliteAsyncStorage } from "@goatcitadel/storage";
import { ChatSessionStatusService } from "./chat-session-status-service.js";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "./migrated-storage.test-support.js";

const storages = new TempMigratedStorages();
beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);
afterEach(() => storages.cleanup());

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function harness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-chat-status-"));
  const storage = storages.open({
    transcriptsDir: path.join(root, "transcripts"),
    auditDir: path.join(root, "audit"),
  });
  cleanups.push(() => {
    storage.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  storage.chatSessionMeta.ensure("session-1", "2026-07-27T00:00:00.000Z", "workspace-1");
  storage.chatSessionPrefs.ensure("session-1", "2026-07-27T00:00:00.000Z");
  storage.chatSessionPrefs.patch("session-1", { providerId: "openai", model: "gpt-status" });
  const service = new ChatSessionStatusService(
    {
      storage: createSqliteAsyncStorage(storage),
      getModelContextWindow: () => 128_000,
      getRuntimeIdentity: () => ({
        schemaVersion: 1,
        kind: "development",
        version: "1.0.0",
        integrity: "unknown",
        identitySource: "unavailable",
        release: {
          verified: false,
          certificateState: "absent",
          requiredProof: { total: 0, passed: 0, missing: 0, failed: 0, stale: 0 },
          acceptedFailureCount: 0,
          acceptedFailures: [],
          certificateAttestation: { status: "not_applicable" },
          runtimePayloadIntegrity: { status: "not_applicable" },
          reasonCodes: ["identity_sha_unavailable"],
          reasons: ["identity unavailable"],
        },
      }),
      now: () => "2026-07-27T01:00:00.000Z",
    },
    NO_CONTEXT_USAGE,
  );
  return { storage, service };
}

// These tests never read the context meter.
const NO_CONTEXT_USAGE = {} as ConstructorParameters<typeof ChatSessionStatusService>[1];

describe("ChatSessionStatusService", () => {
  it("projects only the latest canonical turn while preserving current active counts", async () => {
    const { storage, service } = harness();
    expect((await service.getOperatorStatus("session-1")).work).toMatchObject({
      availability: "available",
      value: { latestTurn: null },
    });
    const base = {
      sessionId: "session-1",
      mode: "chat" as const,
      webMode: "off" as const,
      memoryMode: "auto" as const,
      thinkingLevel: "standard" as const,
      routing: {},
    };
    storage.chatTurnTraces.create({
      ...base,
      turnId: "old-failed",
      userMessageId: "old-message",
      status: "failed",
      startedAt: "2026-07-27T00:20:00.000Z",
    });
    storage.chatTurnTraces.create({
      ...base,
      turnId: "new-completed",
      userMessageId: "new-message",
      status: "completed",
      startedAt: "2026-07-27T00:30:00.000Z",
    });
    const before = storage.chatTurnTraces.get("new-completed");
    const status = await service.getOperatorStatus("session-1");
    expect(status.work).toMatchObject({
      availability: "available",
      value: {
        latestTurnId: "new-completed",
        latestTurn: { turnId: "new-completed", status: "completed", startedAt: before.startedAt },
        turnCounts: { queued: 0, running: 0, waiting_for_tool: 0, waiting_for_approval: 0, waiting_for_user_input: 0 },
      },
    });
    expect(storage.chatTurnTraces.get("new-completed")).toEqual(before);
    expect(JSON.stringify(await service.getModelProjection("session-1"))).not.toContain("new-completed");
    storage.chatTurnTraces.create({
      ...base,
      turnId: "waiting",
      userMessageId: "waiting-message",
      status: "waiting_for_approval",
      startedAt: "2026-07-27T00:40:00.000Z",
    });
    expect((await service.getOperatorStatus("session-1")).work).toMatchObject({
      availability: "available",
      value: {
        latestTurnId: "waiting",
        latestTurn: { turnId: "waiting", status: "waiting_for_approval" },
        turnCounts: { waiting_for_approval: 1 },
      },
    });
  });
  it("aggregates trace, attention, context, usage, and unavailable evidence without inventing health", async () => {
    const { storage, service } = harness();
    storage.chatTurnTraces.create({
      turnId: "turn-1",
      sessionId: "session-1",
      userMessageId: "message-1",
      mode: "chat",
      webMode: "off",
      memoryMode: "auto",
      thinkingLevel: "standard",
      status: "waiting_for_user_input",
      routing: { effectiveProviderId: "anthropic", effectiveModel: "claude-status" },
      pendingUserInput: {
        promptId: "prompt-1",
        turnId: "turn-1",
        kind: "text",
        title: "Need input",
        question: "Continue?",
        required: true,
      },
      startedAt: "2026-07-27T00:30:00.000Z",
    });
    storage.approvals.create({
      kind: "tool.invoke",
      riskLevel: "caution",
      payload: {},
      preview: {},
      linkage: { sessionId: "session-1", turnId: "turn-1", workspaceId: "workspace-1" },
    });

    const status = await service.getOperatorStatus("session-1");

    expect(status.model).toEqual({
      availability: "available",
      value: { providerId: "anthropic", model: "claude-status", selectionSource: "turn_trace" },
    });
    expect(status.context).toMatchObject({
      availability: "available",
      value: { contextWindowTokens: 128_000, attachmentCount: 0 },
    });
    expect(status.work).toMatchObject({
      availability: "available",
      value: { turnCounts: { waiting_for_user_input: 1 } },
    });
    expect(status.attention.availability === "available" && status.attention.value.pendingApprovals).toHaveLength(1);
    expect(status.attention.availability === "available" && status.attention.value.pendingUserInputs).toHaveLength(1);
    expect(status.capabilities).toMatchObject({ availability: "unavailable" });
    expect(status.build).toMatchObject({ availability: "unavailable" });
    expect(status.usage).toMatchObject({ availability: "available", value: { attemptCount: 0 } });
  });

  it("keeps this session's pending approval visible behind many newer approvals of other sessions", async () => {
    const { storage, service } = harness();
    storage.approvals.create({
      kind: "tool.invoke",
      riskLevel: "caution",
      payload: {},
      preview: {},
      linkage: { sessionId: "session-1", turnId: "turn-1", workspaceId: "workspace-1" },
    });
    for (let index = 0; index < 520; index += 1) {
      storage.approvals.create({
        kind: "tool.invoke",
        riskLevel: "caution",
        payload: {},
        preview: {},
        linkage: { sessionId: `busy-${index}`, turnId: "turn-x", workspaceId: "workspace-1" },
      });
    }

    const status = await service.getOperatorStatus("session-1");

    expect(status.attention.availability === "available" && status.attention.value.pendingApprovals).toHaveLength(1);
  });

  it("returns a smaller model-safe projection without workspace or attention identifiers", async () => {
    const { service } = harness();
    const projection = await service.getModelProjection("session-1");
    const serialized = JSON.stringify(projection);
    expect(serialized).not.toContain("workspace-1");
    expect(projection.context).toMatchObject({ availability: "available", value: { contextWindowTokens: 128_000 } });
    expect(projection.attention).toEqual({
      availability: "available",
      value: {
        pendingApprovalCount: 0,
        pendingUserInputCount: 0,
        backgroundTaskCount: 0,
        backgroundAttentionRequiredCount: 0,
        backgroundAttention: [],
        backgroundTaskProjectionComplete: true,
      },
    });
  });

  it("projects persisted background-attention state and blocker reason without changing the child run", async () => {
    const { storage, service } = harness();
    storage.chatTurnTraces.create({
      turnId: "turn-background",
      sessionId: "session-1",
      userMessageId: "message-background",
      mode: "chat",
      webMode: "off",
      memoryMode: "auto",
      thinkingLevel: "standard",
      status: "running",
      routing: {},
      durable: { runId: "parent-background", status: "running" },
      startedAt: "2026-07-27T00:30:00.000Z",
    });
    storage.chatSessionMeta.ensure("child-session", "2026-07-27T00:30:00.000Z", "workspace-1");
    storage.durableRuns.createRun({
      runId: "parent-background",
      workflowKey: "chat.turn.execute",
      status: "running",
      payload: { sessionId: "session-1", turnId: "turn-background" },
    });
    storage.durableRuns.createRun({
      runId: "child-background",
      workflowKey: "chat.turn.execute",
      status: "waiting",
      payload: { sessionId: "child-session", turnId: "child-turn" },
    });
    const watcher = storage.durableChildWatchers.create({
      watcherId: "watcher-background",
      parentRunId: "parent-background",
      childRunId: "child-background",
      metadata: { childSessionId: "child-session", childTurnId: "child-turn" },
    });
    storage.durableChildWatchers.detach(watcher.watcherId, "2026-07-27T00:45:00.000Z");

    const before = storage.durableRuns.getRun("child-background");
    const status = await service.getOperatorStatus("session-1");
    const after = storage.durableRuns.getRun("child-background");

    expect(status.attention).toMatchObject({
      availability: "available",
      value: {
        backgroundTaskProjection: { complete: true },
        backgroundTasks: [
          {
            watcherId: "watcher-background",
            childRunId: "child-background",
            attention: {
              state: "background",
              reason: "operator_continued_in_background",
              required: true,
              requiredReason: "waiting",
            },
          },
        ],
      },
    });
    expect(after).toEqual(before);
  });

  it("denies unknown sessions", async () => {
    const { service } = harness();
    await expect(service.getOperatorStatus("missing")).rejects.toThrow("Chat session missing not found");
  });
});
