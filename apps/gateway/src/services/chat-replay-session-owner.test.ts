import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { createSqliteAsyncStorage } from "@goatcitadel/storage";
import type { ChatSessionRecord } from "@goatcitadel/contracts";
import { createReplayScratchSession } from "./chat-replay-session-owner.js";
import { loadChatTurnSessionState } from "./chat-turn-trace-hydration.js";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "./migrated-storage.test-support.js";

const storages = new TempMigratedStorages();
beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);
afterEach(() => storages.cleanup());

it("keeps a message's limited web access on the copy that a replay runs", async () => {
  const storage = storages.open();
  const asyncStorage = createSqliteAsyncStorage(storage);
  storage.chatMessages.upsert({
    messageId: "user-1",
    sessionId: "session-source",
    role: "user",
    sourceAuthority: "operator",
    actorType: "user",
    actorId: "operator",
    content: "What changed on the allowed sites?",
    timestamp: "2026-12-26T10:00:00.000Z",
  });
  storage.chatTurnTraces.create({
    turnId: "turn-1",
    sessionId: "session-source",
    userMessageId: "user-1",
    status: "completed",
    mode: "chat",
    webMode: "auto",
    memoryMode: "off",
    thinkingLevel: "standard",
    fullWebAccess: false,
  });
  const session = (sessionId: string) => ({ sessionId, workspaceId: "default" }) as ChatSessionRecord;

  const inheritDelegatedSessionToolGrants = vi.fn(async () => undefined);
  const replay = await createReplayScratchSession(
    {
      storage: asyncStorage,
      requireChatSession: async (sessionId) => session(sessionId),
      loadChatTurnSessionState: async (sessionId) =>
        await loadChatTurnSessionState(
          { storage: asyncStorage, ensureChatMessageProjection: async () => undefined },
          sessionId,
        ),
      createChatSession: async () => {
        storage.chatSessionMeta.ensure("session-replay", undefined, "default");
        return session("session-replay");
      },
      inheritDelegatedSessionToolGrants,
      normalizeWorkspaceId: () => "default",
    },
    "session-source",
    "turn-1",
  );

  const copy = storage.chatTurnTraces.get(replay.sourceTurnId);
  expect(copy.sessionId).toBe("session-replay");
  expect(copy.fullWebAccess).toBe(false);
  // This also keeps the copy as private as its source when an agent used its own notes there.
  expect(inheritDelegatedSessionToolGrants).toHaveBeenCalledExactlyOnceWith("session-source", "session-replay");
});
