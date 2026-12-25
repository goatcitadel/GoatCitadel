import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NotFoundError, type ChatMessageRecord, type ChatTurnTraceRecord } from "@goatcitadel/contracts";
import { buildChatCompactionStateKey, type Storage } from "@goatcitadel/storage";
import { ChatContextUsageService } from "./chat-context-usage-service.js";
import { COMPACTION_REQUEST_DIMENSION_HASH, buildCompactionRequest } from "./chat-compaction-request.js";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "./migrated-storage.test-support.js";

const storages = new TempMigratedStorages();
const open: Storage[] = [];
beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);
afterEach(() => {
  for (const storage of open.splice(0)) storage.close();
  storages.cleanup();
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
  const storage = storages.open({ transcriptsDir: "data/transcripts", auditDir: "data/audit" });
  open.push(storage);
  storage.chatSessionMeta.ensure("session-1", undefined, "workspace-1");
  const current = { state: initial };
  const service = new ChatContextUsageService({
    storage: storage as never,
    getModelContextWindow: (providerId, model) => (providerId === "openai" && model === "gpt-5" ? 200_000 : undefined),
    loadSessionState: async () => current.state,
  });
  return { storage, service, current };
}

describe("ChatContextUsageService", () => {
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

  it("says when shortening is paused, and leaves its recovery to the approved action", async () => {
    const { service, storage } = harness(conversation(14));
    vi.spyOn(storage.chatConversationSummaries, "getCompactionBreaker").mockReturnValue({ status: "tripped" } as never);
    expect((await service.get("session-1")).compaction).toBe("paused");
    await expect(service.requestCompaction("session-1")).rejects.toThrow("paused");
  });
});
