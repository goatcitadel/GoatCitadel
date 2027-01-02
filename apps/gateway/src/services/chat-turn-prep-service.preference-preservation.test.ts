import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BUILTIN_AGENT_PROFILES, type ChatMessageRecord, type ChatSendMessageRequest } from "@goatcitadel/contracts";
import { createSqliteAsyncStorage, type AsyncStorage } from "@goatcitadel/storage";
import { prepareAgentChatTurn, type ChatTurnPrepHost } from "./chat-turn-prep-service.js";
import { freezeChatTurnExecutionRequest } from "./session-control-service.js";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "./migrated-storage.test-support.js";

const storages = new TempMigratedStorages();
beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);
afterEach(() => storages.cleanup());

const SESSION_ID = "session-preserved-prefs";
const fixtures: Array<{ storage: AsyncStorage; directory: string }> = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    await fixture.storage.close();
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

async function createFixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "goat-prep-prefs-"));
  const storage = createSqliteAsyncStorage(
    storages.open({
      transcriptsDir: path.join(directory, "transcripts"),
      auditDir: path.join(directory, "audit"),
    }),
  );
  fixtures.push({ storage, directory });
  await storage.sessions.upsert({
    sessionId: SESSION_ID,
    sessionKey: "mission:operator:prefs",
    kind: "dm",
    channel: "mission",
    account: "operator",
    timestamp: "2026-09-30T00:00:00.000Z",
  });
  await storage.chatSessionMeta.ensure(SESSION_ID, undefined, "default");
  await storage.chatSessionPrefs.patch(SESSION_ID, {
    mode: "chat",
    providerId: "fixture-provider",
    model: "fixture-model",
    thinkingLevel: "extended",
    webMode: "auto",
    memoryMode: "auto",
    codeAutoApply: "aggressive_auto",
    orchestrationIntensity: "balanced",
    orchestrationProviderPreference: "balanced",
    orchestrationReviewDepth: "standard",
    toolAutonomy: "manual",
  });
  await storage.sessionAutonomyPrefs.patch(SESSION_ID, {
    proactiveMode: "off",
    maxActionsPerHour: 3,
    maxActionsPerTurn: 1,
    cooldownSeconds: 120,
    retrievalMode: "layered",
  });
  const userMessage: ChatMessageRecord = {
    messageId: "message-prefs",
    sessionId: SESSION_ID,
    role: "user",
    actorType: "user",
    actorId: "operator",
    sourceAuthority: "operator",
    content: "Explain integer addition briefly.",
    timestamp: "2026-09-30T00:00:01.000Z",
  };
  const host: ChatTurnPrepHost = {
    storage,
    llmService: {
      getRuntimeConfig: () => {
        throw new Error("Provider discovery is outside this preference regression.");
      },
      getModelContextWindow: () => 128_000,
    },
    getSession: (sessionId) => storage.sessions.getBySessionId(sessionId),
    ensureChatSessionRuntimeGrants: async () => undefined,
    maybeAutoTitleChatSession: async () => undefined,
    normalizeWorkspaceId: (workspaceId) => workspaceId ?? "default",
    routeFromSession: (session) => ({ channel: session.channel, account: session.account }),
    ingestEvent: async () => {
      throw new Error("The admitted user message already exists.");
    },
    patchSessionAutonomyPrefs: (sessionId, input) => storage.sessionAutonomyPrefs.patch(sessionId, input),
    ensureChatSessionModelDefaults: (_sessionId, prefs) => prefs,
    getSessionAutonomyPrefs: (sessionId) => storage.sessionAutonomyPrefs.ensure(sessionId),
    buildDefaultChatPersonalityOverlay: async () => undefined,
    resolveRuntimeGuidance: async (workspaceId) => ({
      workspaceId,
      globalFilesUsed: [],
      workspaceFilesUsed: [],
      truncated: false,
    }),
    resolveThreadKnowledgeContext: async () => ({ citations: [], attachments: [] }),
    loadChatTurnSessionState: async () => ({
      traces: [],
      tracesById: new Map(),
      turnLineageById: new Map(),
      messages: [userMessage],
      messagesById: new Map([[userMessage.messageId, userMessage]]),
      childrenByTurnId: new Map(),
    }),
    buildLlmMessagesFromBranchPath: async (_sessionId, _path, currentMessage) => [
      { role: "user", content: currentMessage?.content ?? "" },
    ],
    createChatCompletion: async () => {
      throw new Error("Preparation must not dispatch a provider.");
    },
    isFeatureEnabled: async () => true,
    resolveChatRoutedContextSources: async () => {
      throw new Error("No routed context was requested.");
    },
  };
  return { storage, host, userMessage };
}

describe("Chat send preparation preserves operator preferences", () => {
  it.each([false, true])("checks all local text parts before omitting tools (extra text=%s)", async (extra) => {
    const { storage, host, userMessage } = await createFixture();
    await storage.chatSessionMeta.patch(SESSION_ID, { origin: "operator" });
    await storage.chatSessionPrefs.patch(SESSION_ID, { providerId: "llamacpp", toolAutonomy: "safe_auto" });
    userMessage.content = "Hello!";
    userMessage.parts = [{ type: "text", text: userMessage.content }];
    if (extra) userMessage.parts.push({ type: "text", text: "Use time.now to find the current time." });
    const prepared = await prepareAgentChatTurn(
      host,
      SESSION_ID,
      { content: userMessage.content, parts: userMessage.parts },
      { branchKind: "append", existingUserMessage: userMessage, ingestUserMessage: false, turnId: "turn-parts" },
    );
    expect(prepared.effectiveToolAutonomy).toBe(extra ? "safe_auto" : "manual");
    expect(prepared.promptPreparation?.stages).toEqual({
      admission: expect.any(Number),
      message_route: expect.any(Number),
      preferences: expect.any(Number),
      capabilities: expect.any(Number),
      context: expect.any(Number),
      history: expect.any(Number),
    });
  });

  it.each([true, false])(
    "retains the normal Qwen prompt only for source on the selected path (selected=%s)",
    async (selected) => {
      const { storage, host, userMessage } = await createFixture();
      await storage.chatSessionMeta.patch(SESSION_ID, { origin: "operator" });
      await storage.chatSessionPrefs.patch(SESSION_ID, {
        model: "Qwen4-35B-A3B",
        providerId: "llamacpp",
        toolAutonomy: "safe_auto",
      });
      userMessage.content = "Hello!";
      host.isFeatureEnabled = async (name) => name !== "coworkRuntimeQualityV1Disabled";
      const loadState = host.loadChatTurnSessionState;
      host.loadChatTurnSessionState = async (...args) => {
        const state = await loadState(...args);
        const source = {
          ...userMessage,
          messageId: "source",
          content: "```ts\n" + "export const a = 1;\n".repeat(1500) + "```",
        };
        state.messagesById.set(source.messageId, source);
        state.turnLineageById.set("source-turn", { turnId: "source-turn" });
        state.tracesById.set("source-turn", { userMessageId: source.messageId } as never);
        state.activeLeafTurnId = selected ? "source-turn" : "other-branch";
        return state;
      };
      const catalog = vi.fn(async () => ({ toolNames: [] }));
      host.resolveBasePromptCapabilityCatalog = catalog;
      const prepared = await prepareAgentChatTurn(
        host,
        SESSION_ID,
        { content: userMessage.content },
        { branchKind: "append", existingUserMessage: userMessage, ingestUserMessage: false, turnId: "follow-up" },
      );
      expect(catalog).toHaveBeenCalledTimes(selected ? 1 : 0);
      expect(prepared.effectiveToolAutonomy).toBe("manual");
    },
  );

  it("keeps the chat's agent for a small local model, which otherwise gets the compact prompt", async () => {
    const { storage, host, userMessage } = await createFixture();
    const agent = BUILTIN_AGENT_PROFILES[0]!;
    await storage.chatSessionMeta.patch(SESSION_ID, { origin: "operator" });
    await storage.chatSessionPrefs.patch(SESSION_ID, {
      providerId: "llamacpp",
      toolAutonomy: "safe_auto",
      agentId: agent.agentId,
    });
    userMessage.content = "Hello!";
    const asked = vi.fn<NonNullable<ChatTurnPrepHost["resolveChatFeatureAdmission"]>>(async ({ agentId }) => ({
      references: {
        version: "chat.turn.feature-references.v1",
        ...(agentId
          ? {
              agent: {
                version: 1,
                agentId,
                roleId: agent.roleId,
                revision: 1,
                sha256: "a".repeat(64),
                name: agent.name,
                title: agent.title,
                summary: agent.summary,
                instructions: agent.specialist,
              },
            }
          : {}),
      },
      referenceSha256: "b".repeat(64),
    }));
    host.resolveChatFeatureAdmission = asked;
    host.assertTurnAdmissionWrite = async () => undefined;
    const history = vi.spyOn(host, "buildLlmMessagesFromBranchPath");
    const prepared = await prepareAgentChatTurn(
      host,
      SESSION_ID,
      { content: userMessage.content },
      {
        branchKind: "append",
        existingUserMessage: userMessage,
        ingestUserMessage: false,
        turnId: "turn-agent",
        turnAdmission: {
          identity: { workspaceId: "default", sessionId: SESSION_ID, turnId: "turn-agent" },
          admittedRequest: {},
        } as never,
      },
    );
    expect(asked.mock.calls[0]?.[0].agentId).toBe(agent.agentId);
    expect(prepared.effectiveToolAutonomy, "the same as without an agent").toBe("manual");
    expect(JSON.stringify(history.mock.calls[0])).toContain(JSON.stringify(agent.specialist.approach).slice(1, -1));
  });

  it.each([
    ["Named chat", 0],
    ["   ", 1],
    [undefined, 1],
  ] as const)("only attempts automatic titling when the current title %j is blank", async (title, expected) => {
    const { storage, host, userMessage } = await createFixture();
    if (title !== undefined) await storage.chatSessionMeta.patch(SESSION_ID, { title });
    const autoTitle = vi.spyOn(host, "maybeAutoTitleChatSession");
    await prepareAgentChatTurn(
      host,
      SESSION_ID,
      { content: userMessage.content },
      {
        branchKind: "append",
        existingUserMessage: userMessage,
        ingestUserMessage: false,
        turnId: "turn-title",
      },
    );
    expect(autoTitle).toHaveBeenCalledTimes(expected);
  });

  it.each([false, true])(
    "keeps exact saved base/autonomy values and revision through preparation and replay (explicit route=%s)",
    async (explicitRoute) => {
      const { storage, host, userMessage } = await createFixture();
      const patchAutonomy = vi.spyOn(host, "patchSessionAutonomyPrefs");
      const before = await storage.chatSessionPrefs.get(SESSION_ID);
      const autonomyBefore = await storage.sessionAutonomyPrefs.get(SESSION_ID);
      if (!before || !autonomyBefore) throw new Error("The fixture preferences must exist.");
      const request: ChatSendMessageRequest = freezeChatTurnExecutionRequest({
        content: userMessage.content,
        ...(explicitRoute
          ? {
              mode: "chat",
              providerId: before.providerId,
              model: before.model,
              thinkingLevel: before.thinkingLevel,
              webMode: before.webMode,
              memoryMode: before.memoryMode,
              speedMode: before.speedMode,
              subagentPolicy: before.subagentPolicy,
              prefsOverride: { mode: "chat" },
            }
          : {}),
      });
      for (const branchKind of ["append", "retry"] as const) {
        const prepared = await prepareAgentChatTurn(host, SESSION_ID, request, {
          branchKind,
          existingUserMessage: userMessage,
          ingestUserMessage: false,
          turnId: "turn-prefs",
        });
        expect(await storage.chatSessionPrefs.get(SESSION_ID)).toEqual(before);
        expect(await storage.sessionAutonomyPrefs.get(SESSION_ID)).toEqual(autonomyBefore);
        expect(prepared.prefs).toMatchObject({
          revision: before.revision,
          codeAutoApply: "aggressive_auto",
          orchestrationIntensity: "balanced",
          orchestrationProviderPreference: "balanced",
          orchestrationReviewDepth: "standard",
          toolAutonomy: "manual",
        });
        expect(prepared.autonomy).toEqual(autonomyBefore);
      }
      expect(patchAutonomy).not.toHaveBeenCalled();
    },
  );

  it("persists intentional request overrides without resetting unrelated saved choices", async () => {
    const { storage, host, userMessage } = await createFixture();
    const before = await storage.chatSessionPrefs.get(SESSION_ID);
    const autonomyBefore = await storage.sessionAutonomyPrefs.get(SESSION_ID);
    if (!before || !autonomyBefore) throw new Error("The fixture preferences must exist.");
    const request = freezeChatTurnExecutionRequest({
      content: userMessage.content,
      providerId: "fixture-explicit",
      model: "fixture-explicit-model",
      thinkingLevel: "standard",
      prefsOverride: {
        mode: "chat",
        providerId: "lower-priority-provider",
        model: "lower-priority-model",
        orchestrationReviewDepth: "off",
        proactiveMode: "auto_safe",
        autonomyBudget: { maxActionsPerTurn: 2 },
      },
    });
    const prepared = await prepareAgentChatTurn(host, SESSION_ID, request, {
      existingUserMessage: userMessage,
      ingestUserMessage: false,
      turnId: "turn-explicit-prefs",
    });
    const saved = await storage.chatSessionPrefs.get(SESSION_ID);
    if (!saved) throw new Error("The saved preferences must exist.");
    expect(saved).toEqual({
      ...before,
      revision: before.revision + 2,
      updatedAt: saved.updatedAt,
      providerId: "fixture-explicit",
      model: "fixture-explicit-model",
      thinkingLevel: "standard",
      orchestrationReviewDepth: "off",
    });
    const autonomySaved = await storage.sessionAutonomyPrefs.get(SESSION_ID);
    if (!autonomySaved) throw new Error("The saved autonomy preferences must exist.");
    expect(autonomySaved).toEqual({
      ...autonomyBefore,
      revision: saved.revision,
      updatedAt: autonomySaved.updatedAt,
      proactiveMode: "auto_safe",
      maxActionsPerTurn: 2,
    });
    expect(prepared.autonomy).toEqual(autonomySaved);
    expect(prepared.prefs).toMatchObject({ providerId: "fixture-explicit", model: "fixture-explicit-model" });
    await prepareAgentChatTurn(host, SESSION_ID, request, {
      existingUserMessage: userMessage,
      ingestUserMessage: false,
      branchKind: "retry",
      turnId: "turn-explicit-prefs",
    });
    expect(await storage.chatSessionPrefs.get(SESSION_ID)).toEqual(saved);
    expect(await storage.sessionAutonomyPrefs.get(SESSION_ID)).toEqual(autonomySaved);
  });
});
