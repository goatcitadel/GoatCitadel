import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  NotFoundError,
  type ApprovalRequest,
  type ChatMessageRecord,
  type ChatTurnTraceRecord,
} from "@goatcitadel/contracts";
import {
  buildChatCompactionAttemptId,
  buildChatCompactionStateKey,
  createSqliteAsyncStorage,
  type Storage,
} from "@goatcitadel/storage";
import { ChatCompactionBreakerActionService, hashActorId } from "./chat-compaction-breaker-action-service.js";
import { createChatCompactionBreakerActionServiceForGateway } from "./chat-compaction-breaker-runtime-service.js";
import { ChatContextUsageService, composeContextUsageRoutes } from "./chat-context-usage-service.js";
import {
  COMPACTION_REQUEST_DIMENSION_HASH,
  buildCompactionRequest,
  listCompactionRequests,
} from "./chat-compaction-request.js";
import { removeTempDirectory } from "./migrated-snapshot.test-support.js";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "./migrated-storage.test-support.js";

const storages = new TempMigratedStorages();
const open: Storage[] = [];
const folders: string[] = [];
beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);
afterEach(() => {
  for (const storage of open.splice(0)) storage.close();
  storages.cleanup();
  folders.splice(0).forEach(removeTempDirectory);
});

type Usage = NonNullable<ChatTurnTraceRecord["completion"]>["firstProviderRequestUsage"];
const REPORTED: Usage = {
  effectiveInputTokens: 46_000,
  reportedInputTokens: 46_000,
  source: "provider_reported",
  availability: "reported",
  providerId: "openai",
  model: "gpt-5",
  compactionDimensionHash: "a".repeat(64),
};
const LOCAL: Usage = {
  effectiveInputTokens: 52_000,
  source: "deterministic_estimate",
  availability: "unavailable",
  unavailableReason: "provider_usage_missing",
  providerId: "llamacpp",
  model: "Qwen",
  compactionDimensionHash: "b".repeat(64),
};

/** A straight conversation of `turns` completed turns; `usage` sits on the turn it names. */
function conversation(turns: number, usage: Record<number, Usage> = { [turns]: REPORTED }) {
  const messagesById = new Map<string, ChatMessageRecord>();
  const tracesById = new Map<string, ChatTurnTraceRecord>();
  const turnLineageById = new Map<string, { turnId: string; parentTurnId?: string }>();
  for (let turn = 1; turn <= turns; turn += 1) {
    const turnId = `turn-${turn}`;
    for (const role of ["user", "assistant"] as const) {
      messagesById.set(`${role}-${turn}`, {
        messageId: `${role}-${turn}`,
        sessionId: "session-1",
        role,
        actorType: role === "user" ? "user" : "agent",
        actorId: role,
        content: `${role} ${turn}`,
        timestamp: "2026-12-23T12:00:00.000Z",
      } as ChatMessageRecord);
    }
    tracesById.set(turnId, {
      turnId,
      sessionId: "session-1",
      userMessageId: `user-${turn}`,
      assistantMessageId: `assistant-${turn}`,
      status: "completed",
      ...(usage[turn] ? { completion: { firstProviderRequestUsage: usage[turn] } } : {}),
    } as unknown as ChatTurnTraceRecord);
    turnLineageById.set(turnId, { turnId, ...(turn > 1 ? { parentTurnId: `turn-${turn - 1}` } : {}) });
  }
  return {
    messagesById,
    tracesById,
    turnLineageById,
    traces: [...tracesById.values()],
    messages: [...messagesById.values()],
    childrenByTurnId: new Map<string, string[]>(),
    activeLeafTurnId: turns ? `turn-${turns}` : undefined,
  };
}

function harness(initial: ReturnType<typeof conversation>) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-context-usage-"));
  folders.push(folder);
  const storage = storages.open({ transcriptsDir: folder, auditDir: folder });
  open.push(storage);
  storage.chatSessionMeta.ensure("session-1", undefined, "workspace-1");
  const current = { state: initial };
  const getLocalChatCompaction = (providerId: string, model: string) =>
    providerId === LOCAL.providerId && model === LOCAL.model
      ? { contextWindow: 65_536, outputTokenLimit: 4096, percent: 80 }
      : undefined;
  const service = new ChatContextUsageService({
    storage: storage as never,
    getLocalChatCompaction,
    getModelContextWindow: (providerId, model) =>
      providerId === "openai" && model === "gpt-5" ? 200_000 : getLocalChatCompaction(providerId, model)?.contextWindow,
    loadSessionState: async () => current.state,
  });
  return { storage, service, current };
}

const DIMENSION_HASH = REPORTED.compactionDimensionHash!;

/** Two attempts in a row that produced no usable summary, which is what pauses shortening. */
function pauseShortening(storage: Storage) {
  const attempt = (turn: number, expectedBreakerRevision?: number) => {
    const identity = { sessionId: "session-1", dimensionHash: DIMENSION_HASH, providerId: "openai", model: "gpt-5" };
    const boundary = { branchHeadTurnId: `turn-${turn}`, observedTurnCount: turn };
    const boundarySourceHash = `source-${turn}`;
    return storage.chatConversationSummaries.recordCompactionNoProgress({
      ...identity,
      ...boundary,
      attemptId: buildChatCompactionAttemptId({
        ...identity,
        ...boundary,
        boundarySourceHash,
        disposition: "no_progress",
      }),
      attemptedBoundarySourceHash: boundarySourceHash,
      ...(expectedBreakerRevision === undefined ? {} : { expectedBreakerRevision }),
    });
  };
  return attempt(12, attempt(11).revision);
}

/** The real recovery service on the same storage; only policy and approval are decided here. */
function recoveryOn(
  storage: Storage,
  decision: { allowed: boolean; now: Date; approval?: "approved" | "denied"; asked?: ApprovalRequest[] },
) {
  return new ChatCompactionBreakerActionService({
    repository: storage.chatConversationSummaries as never,
    governance: {
      authorize: async (input) => ({
        decision: "allow",
        decisionId: "decision-1",
        approvalId: "approval-1",
        approvalStatus: decision.approval ?? "approved",
        approvalBindingHash: input.expectedApprovalBindingHash,
      }),
    },
    audit: { append: async () => ({ committed: true, receiptId: "receipt-1" }) },
    approvals: { create: vi.fn(), listForSession: async () => decision.asked ?? [] },
    resolveSessionWorkspaceId: async () => "workspace-1",
    isUseAuthorized: async () => decision.allowed,
    now: () => decision.now,
  });
}

describe("ChatContextUsageService", () => {
  it.each([
    [4, 2],
    [10, 8],
    [14, 12],
  ])("offers local shortening after %i turns without passing a short request to hosted Chat", async (turns, count) => {
    const { service, storage, current } = harness(conversation(turns, { [turns]: LOCAL }));
    expect(await service.get("session-1")).toMatchObject({
      usage: { contextWindowTokens: 65_536, providerReported: false },
      compaction: "available",
    });
    await service.requestCompaction("session-1");
    expect((await service.get("session-1")).compaction).toBe("requested");
    const summaries = createSqliteAsyncStorage(storage).chatConversationSummaries;
    const listStates = (hash: string) => summaries.listCompactionStates("session-1", hash);
    const [request] = await listCompactionRequests(listStates, true);
    expect(request?.boundaryTurnIds).toHaveLength(count);
    expect(await listCompactionRequests(listStates, false)).toEqual([]);
    current.state = conversation(14);
    expect((await service.get("session-1")).compaction).toBe("available");
    await service.requestCompaction("session-1");
    expect((await listCompactionRequests(listStates, false))[0]?.boundaryTurnIds).toHaveLength(8);
  });

  it("checks the local breaker before offering to shorten a pair of older turns", async () => {
    const { service, storage, current } = harness(conversation(3, { 3: LOCAL }));
    expect((await service.get("session-1")).compaction).toBe("nothing_to_compact");
    current.state = conversation(4, { 4: LOCAL });
    vi.spyOn(storage.chatConversationSummaries, "getCompactionBreaker").mockReturnValue({
      status: "tripped",
      lastOutcome: "no_progress",
      revision: 2,
    } as never);
    expect(await service.get("session-1")).toMatchObject({
      compaction: "paused",
      pause: { dimensionHash: LOCAL.compactionDimensionHash, actionKind: "force", breakerRevision: 2 },
    });
    await expect(service.requestCompaction("session-1")).rejects.toThrow("paused");
  });

  it("reports what the last answer was sent with, against that model's window", async () => {
    const { service } = harness(conversation(3));
    expect(await service.get("session-1")).toEqual({
      sessionId: "session-1",
      usage: { usedTokens: 46_000, contextWindowTokens: 200_000, providerReported: true },
      compaction: "nothing_to_compact",
    });
  });

  it("uses the newest answer that recorded a size, and says when it is an estimate or the window is unknown", async () => {
    const estimate: Usage = {
      effectiveInputTokens: 900,
      source: "deterministic_estimate",
      availability: "unavailable",
      unavailableReason: "provider_usage_missing",
      providerId: "local",
      model: "unknown-model",
    };
    const { service } = harness(conversation(4, { 1: REPORTED, 3: estimate }));
    expect((await service.get("session-1")).usage).toEqual({ usedTokens: 900, providerReported: false });
  });

  it("knows the limit when the provider answers under a dated model name, unless another model stepped in", async () => {
    const dated = conversation(1, { 1: { ...REPORTED, model: "gpt-5-2026-08-01" } });
    const answeredBy = (fallbackUsed: boolean) => ({
      ...dated,
      tracesById: new Map([
        [
          "turn-1",
          {
            ...dated.tracesById.get("turn-1")!,
            routing: { primaryProviderId: "openai", primaryModel: "gpt-5", fallbackUsed },
          } as ChatTurnTraceRecord,
        ],
      ]),
    });
    const { service, current } = harness(answeredBy(false));
    expect((await service.get("session-1")).usage?.contextWindowTokens).toBe(200_000);
    current.state = answeredBy(true);
    expect((await service.get("session-1")).usage?.contextWindowTokens).toBeUndefined();
  });

  it("never asks to shorten a turn whose background work is still running, or anything after it", () => {
    const state = conversation(22);
    const path = [...state.tracesById.keys()];
    expect(buildCompactionRequest(state, "session-1", path, [])?.boundaryTurnIds).toContain("turn-3");
    expect(buildCompactionRequest(state, "session-1", path, ["turn-3"])?.boundaryTurnIds ?? []).not.toContain("turn-3");
    expect(buildCompactionRequest(state, "session-1", path, ["turn-1"])).toBeUndefined();
  });

  it("has no size for a new conversation, and refuses one that does not exist", async () => {
    const { service } = harness(conversation(0));
    expect(await service.get("session-1")).toEqual({
      sessionId: "session-1",
      usage: null,
      compaction: "nothing_to_compact",
    });
    await expect(service.get("missing")).rejects.toBeInstanceOf(NotFoundError);
    await expect(service.requestCompaction("missing")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("records a request once, then offers it again only when more messages have become old enough", async () => {
    const { service, storage, current } = harness(conversation(14));
    const requests = () =>
      storage.chatConversationSummaries.listCompactionStates("session-1", COMPACTION_REQUEST_DIMENSION_HASH);
    expect((await service.get("session-1")).compaction).toBe("available");
    expect((await service.requestCompaction("session-1")).compaction).toBe("requested");
    expect((await service.requestCompaction("session-1")).compaction).toBe("requested");
    expect(requests().map((state) => state.boundaryTurnIds.length)).toEqual([8]);

    // The next message went out and shortened them.
    storage.chatConversationSummaries.upsertCompactionState({ ...requests()[0]!, armed: false });
    expect((await service.get("session-1")).compaction).toBe("requested");
    current.state = conversation(15);
    expect((await service.get("session-1")).compaction).toBe("nothing_to_compact");
    current.state = conversation(22);
    expect((await service.get("session-1")).compaction).toBe("available");
    expect((await service.requestCompaction("session-1")).compaction).toBe("requested");
    expect(requests().map((state) => state.boundaryTurnIds.length)).toEqual([16, 8]);
  });

  it("offers a request again when the next message could not shorten anything", async () => {
    const { service, current } = harness(conversation(14));
    await service.requestCompaction("session-1");
    current.state = conversation(15);
    expect((await service.get("session-1")).compaction).toBe("available");
    expect((await service.requestCompaction("session-1")).compaction).toBe("requested");
  });

  it("refuses when nothing can be shortened", async () => {
    const { service } = harness(conversation(13));
    await expect(service.requestCompaction("session-1")).rejects.toThrow("No older messages can be shortened");
  });

  it("does not offer what automatic shortening already covers", async () => {
    const { service, storage } = harness(conversation(14));
    await service.requestCompaction("session-1");
    const [request] = storage.chatConversationSummaries.listCompactionStates(
      "session-1",
      COMPACTION_REQUEST_DIMENSION_HASH,
    );
    const { service: fresh, storage: other } = harness(conversation(14));
    const dimensionHash = REPORTED!.compactionDimensionHash!;
    other.chatConversationSummaries.upsertCompactionState({
      ...request!,
      dimensionHash,
      stateKey: buildChatCompactionStateKey(
        "session-1",
        dimensionHash,
        request!.boundaryTurnIds,
        request!.boundarySourceHash,
      ),
    });
    expect((await fresh.get("session-1")).compaction).toBe("nothing_to_compact");
  });

  it("says why shortening is paused and what its recovery is bound to, and leaves it to the approved action", async () => {
    const { service, storage } = harness(conversation(14));
    const { revision } = pauseShortening(storage);
    expect(await service.get("session-1")).toMatchObject({
      compaction: "paused",
      pause: {
        actionKind: "force",
        lastOutcome: "no_progress",
        dimensionHash: DIMENSION_HASH,
        breakerRevision: revision,
      },
    });
    await expect(service.requestCompaction("session-1")).rejects.toThrow("paused");
  });

  it("asks for a repair when the saved record of earlier shortening is damaged", async () => {
    const { service, storage } = harness(conversation(14));
    vi.spyOn(storage.chatConversationSummaries, "getCompactionBreaker").mockReturnValue({
      status: "blocked_corrupt",
      lastOutcome: "unverified",
      revision: 5,
    } as never);
    expect((await service.get("session-1")).pause).toMatchObject({ actionKind: "repair", breakerRevision: 5 });
  });

  it("shows an approved retry to the operator it waits for, until a message uses it or it runs out", async () => {
    const { service, storage } = harness(conversation(14));
    const { revision } = pauseShortening(storage);
    const decision = { allowed: true, now: new Date("2026-12-25T12:00:00.000Z") };
    const recovery = recoveryOn(storage, decision);
    const { getChatContextUsage } = composeContextUsageRoutes({ contextUsage: service }, recovery);
    const operator = { actorId: "auth:none", noSignIn: true } as const;
    await recovery.createAction({
      sessionId: "session-1",
      ...operator,
      request: {
        dimensionHash: DIMENSION_HASH,
        actionKind: "force",
        expectedBreakerRevision: revision,
        approvalId: "approval-1",
        reason: "Try shortening again",
        expiresInSeconds: 240,
      },
    });

    const waiting = await getChatContextUsage("session-1", operator);
    expect(waiting).toMatchObject({ compaction: "requested", retryUntil: "2026-12-25T12:04:00.000Z" });
    expect(waiting.pause).toBeUndefined();
    // Nobody else can use it, so nobody else is told that the next message will shorten anything.
    for (const other of [undefined, { actorId: "token:operator-2" }]) {
      expect(await getChatContextUsage("session-1", other)).toMatchObject({ compaction: "paused" });
    }
    decision.allowed = false;
    expect(await getChatContextUsage("session-1", operator)).toMatchObject({ compaction: "paused" });
    decision.allowed = true;
    decision.now = new Date("2026-12-25T12:04:01.000Z");
    expect(await getChatContextUsage("session-1", operator)).toMatchObject({ compaction: "paused" });
    // Nothing outlives the retry that could still shorten a later message.
    expect(
      storage.chatConversationSummaries.listCompactionStates("session-1", COMPACTION_REQUEST_DIMENSION_HASH),
    ).toEqual([]);
  });

  it("names the approval that was already asked for, while it can still start the retry", async () => {
    const { service, storage } = harness(conversation(14));
    const { revision } = pauseShortening(storage);
    const operator = { actorId: "auth:none", noSignIn: true } as const;
    const asked = (overrides: Partial<ApprovalRequest> = {}, payload: Record<string, unknown> = {}) =>
      ({
        approvalId: "approval-1",
        kind: "chat_compaction_breaker_recovery",
        status: "pending",
        expiresAt: "2026-12-25T12:04:00.000Z",
        ...overrides,
        payload: {
          sessionId: "session-1",
          dimensionHash: DIMENSION_HASH,
          actionKind: "force",
          expectedBreakerRevision: revision,
          actorHash: hashActorId(operator.actorId, true),
          ...payload,
        },
      }) as unknown as ApprovalRequest;
    const decision = { allowed: true, now: new Date("2026-12-25T12:00:00.000Z"), asked: [asked()] };
    const { getChatContextUsage } = composeContextUsageRoutes({ contextUsage: service }, recoveryOn(storage, decision));
    const named = async (reader: Parameters<typeof getChatContextUsage>[1] = operator) =>
      (await getChatContextUsage("session-1", reader)).pause?.approvalId;

    expect(await named()).toBe("approval-1");
    decision.asked = [asked({ status: "approved" })];
    expect(await named()).toBe("approval-1");
    // It is bound to whoever asked for it.
    expect(await named({ actorId: "token:operator-2" })).toBeUndefined();
    expect((await getChatContextUsage("session-1")).pause).not.toHaveProperty("approvalId");

    for (const useless of [
      asked({ status: "rejected" }),
      // Too little time is left for a try.
      asked({ expiresAt: "2026-12-25T12:00:29.000Z" }),
      asked({ expiresAt: undefined }),
      asked({}, { expectedBreakerRevision: revision - 1 }),
      asked({}, { dimensionHash: "b".repeat(64) }),
      asked({}, { actionKind: "repair" }),
    ]) {
      decision.asked = [useless];
      expect(await named()).toBeUndefined();
    }
  });

  it("lets an approval given after a reload start the retry it was asked for", async () => {
    const { service, storage } = harness(conversation(14));
    const { revision } = pauseShortening(storage);
    storage.sessions.upsert({
      sessionId: "session-1",
      sessionKey: "chat:session-1",
      kind: "dm",
      channel: "chat",
      account: "operator",
      timestamp: "2026-12-25T12:00:00.000Z",
    });
    const recovery = createChatCompactionBreakerActionServiceForGateway({
      storage: createSqliteAsyncStorage(storage),
      normalizeWorkspaceId: (workspaceId) => workspaceId ?? "default",
      createApproval: async (input, authority) => storage.approvals.createWithTtlDuration(input, authority!.ttlMs),
    });
    const { getChatContextUsage } = composeContextUsageRoutes({ contextUsage: service }, recovery);
    const operator = { sessionId: "session-1", actorId: "auth:none", noSignIn: true } as const;
    const request = {
      dimensionHash: DIMENSION_HASH,
      actionKind: "force",
      expectedBreakerRevision: revision,
      reason: "Try shortening again",
      expiresInSeconds: 300,
    } as const;
    const { approval } = await recovery.requestApproval({ ...operator, request });

    // All that a page loaded now can know of it.
    const { pause } = await getChatContextUsage("session-1", operator);
    expect(pause).toMatchObject({ approvalId: approval.approvalId, breakerRevision: revision });
    storage.approvals.resolve(approval.approvalId, { decision: "approve", resolvedBy: "operator" });
    expect((await getChatContextUsage("session-1", operator)).pause).toMatchObject({ approvalId: approval.approvalId });
    await recovery.createAction({ ...operator, request: { ...request, approvalId: approval.approvalId } });
    expect(await getChatContextUsage("session-1", operator)).toMatchObject({
      compaction: "requested",
      retryUntil: approval.expiresAt,
    });
  });
});
