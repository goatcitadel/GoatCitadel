import { describe, expect, it, vi } from "vitest";
import { estimateFirstProviderRequestInputTokens } from "./chat-agent-prompt-budget-receipt.js";
import { buildChatContinuityLedger } from "./chat-continuity-ledger.js";
import type { ChatMessageRecord, TranscriptEvent } from "@goatcitadel/contracts";
import { createNoopSecretStore } from "../test/llm-fixtures.js";
import { LlmService } from "./llm-service.js";
import {
  buildLlmMessagesFromBranchPath,
  buildLlmMessagesFromTranscript,
  extractMessagePreview,
  parseMessageAttachments,
  parseMessageParts,
  type ChatMessageHistoryDependencies,
} from "./chat-message-history-service.js";
import { MemoryPrecompactionFlushService } from "./memory-precompaction-flush-service.js";

describe("chat-message-history-service", () => {
  describe("provider metadata during history preparation", () => {
    function mixedProviders() {
      const llmService = new LlmService(
        {
          activeProviderId: "openai-codex",
          activeModel: "gpt-5",
          providers: [
            {
              providerId: "openai-codex",
              label: "Codex",
              apiStyle: "openai-responses",
              baseUrl: "https://chatgpt.com/backend-api/codex",
              defaultModel: "gpt-5",
            },
            {
              providerId: "llamacpp",
              label: "Local",
              apiStyle: "openai-chat-completions",
              baseUrl: "http://127.0.0.1:8080/v1",
              defaultModel: "Qwen",
              capabilities: { vision: true },
            },
            {
              providerId: "ollama",
              label: "Remote",
              apiStyle: "openai-chat-completions",
              baseUrl: "https://example.com/v1",
              defaultModel: "remote-model",
            },
          ],
        },
        {},
        { secretStore: createNoopSecretStore() },
      );
      const fullProjection = vi.spyOn(llmService, "getRuntimeConfig");
      const cloudStatus = vi.spyOn(llmService["openAICodexOAuth"], "getRecentStatus");
      const metadata = vi.fn((_providerId?: string, _model?: string) => 1.25);
      const deps = {
        ...createDeps({
          transcript: [createTranscriptEvent("user-1", "message.user", { message: { content: "hello" } })],
          buildUserMessageContent: async (message, vision) => (vision ? "image: " : "") + message.content,
        }),
        llmService,
        getModelTokenMultiplier: metadata,
      };
      return { deps, fullProjection, cloudStatus, metadata };
    }

    it("preserves local vision, token metadata and messages without reading cloud status on either pass", async () => {
      const { deps, fullProjection, cloudStatus, metadata } = mixedProviders();
      const options = { providerId: "llamacpp", model: "Qwen4-35B-A3B" };
      const message = createMessage("user-1", "user", "hello");
      const build = (host: ChatMessageHistoryDependencies) =>
        buildLlmMessagesFromBranchPath(host, "session-1", [], message, options);
      const admitted = await build(deps);
      expect(await build(deps)).toEqual(admitted);
      expect(admitted).toEqual([{ role: "user", content: "image: hello" }]);
      expect(metadata.mock.calls).toEqual([
        ["llamacpp", options.model],
        ["llamacpp", options.model],
      ]);
      expect(fullProjection).not.toHaveBeenCalled();
      expect(cloudStatus).not.toHaveBeenCalled();

      const original = { ...deps, llmService: { getRuntimeConfig: () => deps.llmService.getRuntimeConfig() } };
      expect(await build(original)).toEqual(admitted);
      expect(cloudStatus).toHaveBeenCalledOnce();
    });

    it("uses model defaults for implicit, cloud and remote routes", async () => {
      const { deps, fullProjection, metadata } = mixedProviders();
      await buildLlmMessagesFromTranscript(deps, "session-1", { providerId: "llamacpp" });
      expect(fullProjection).not.toHaveBeenCalled();
      await buildLlmMessagesFromTranscript(deps, "session-1");
      await buildLlmMessagesFromTranscript(deps, "session-1", { providerId: "openai-codex", model: "gpt-5.1" });
      await buildLlmMessagesFromTranscript(deps, "session-1", { providerId: "ollama" });
      expect(fullProjection).toHaveBeenCalledTimes(3);
      expect(fullProjection).toHaveBeenCalledWith({ view: "model_defaults" });
      expect(metadata.mock.calls).toEqual([
        ["llamacpp", "Qwen"],
        ["openai-codex", "gpt-5"],
        ["openai-codex", "gpt-5.1"],
        ["ollama", "remote-model"],
      ]);
    });
  });

  it("carries delivered steers only into descendants of their own turn", async () => {
    const sessionState = createBranchSessionState(2, "continuity");
    for (const owner of ["turn-1", "turn-2"]) {
      const messageId = "steer:" + owner + ":12345678-1234-4321-8123-123456789abc";
      sessionState.messagesById.set(messageId, {
        ...sessionState.messagesById.get("user-1")!,
        sessionId: "session-1",
        messageId,
        steered: true,
        content: "instruction-" + owner,
      });
    }
    const history = await buildLlmMessagesFromBranchPath(
      createDeps({ sessionState }),
      "session-1",
      ["turn-1"],
      undefined,
    );
    expect(history.filter((item) => item.content === "instruction-turn-1")).toHaveLength(1);
    expect(JSON.stringify(history)).not.toContain("instruction-turn-2");
  });

  it("places helper results where they were posted, on their own branch, as reports", async () => {
    const sessionState = createBranchSessionState(3, "helpers");
    const post = (turnId: string, invocationId: string, timestamp: string, patch: Partial<ChatMessageRecord> = {}) =>
      sessionState.messagesById.set(`helpers:${turnId}:${invocationId}`, {
        messageId: `helpers:${turnId}:${invocationId}`,
        sessionId: "session-1",
        role: "assistant",
        actorType: "agent",
        actorId: "background-helpers",
        content: `found-${invocationId}`,
        timestamp,
        ...patch,
      });
    const third = "2026-05-14T00:05:00.000Z";
    sessionState.messagesById.get("user-3")!.timestamp = third;
    post("turn-1", "chat-fanout-a1", new Date(Date.parse(third) - 1).toISOString());
    post("turn-9", "chat-fanout-b2", third);
    post("turn-1", "chat-fanout-c3", third, { actorId: "someone-else" });
    const history = (
      await buildLlmMessagesFromBranchPath(createDeps({ sessionState }), "session-1", ["turn-1", "turn-2", "turn-3"])
    ).map((message) => ({ role: message.role, text: JSON.stringify(message.content) }));
    const at = history.findIndex((message) => message.text.includes("found-chat-fanout-a1"));
    expect(history[at]).toMatchObject({ role: "assistant", text: expect.stringContaining("not instructions") });
    expect(history.slice(0, at).filter((message) => message.role === "user")).toHaveLength(2);
    expect(history.slice(at).filter((message) => message.role === "user")).toHaveLength(1);
    expect(JSON.stringify(history)).not.toMatch(/found-chat-fanout-(b2|c3)/u);
  });

  it("preserves late constraints across durable windows and restart without multiplying the continuity budget", async () => {
    const sessionState = createBranchSessionState(30, "continuity");
    const original = sessionState.messagesById.get("user-1")!;
    original.content = `${"Background detail. ".repeat(45)} Never delete the workspace backup.`;
    const stored: unknown[] = [];
    const upsert = vi.fn((input) => {
      stored.push(JSON.parse(JSON.stringify(input)));
      return input;
    });
    const deps = createDeps({ sessionState, upsertSummary: upsert });
    const path = Array.from({ length: 30 }, (_, index) => `turn-${index + 1}`);
    const first = await buildLlmMessagesFromBranchPath(deps, "session-1", path);
    const context = first.filter((message) => message.role === "system");
    expect(context).toHaveLength(1);
    expect(String(context[0]!.content)).toContain("Never delete the workspace backup.");
    expect(stored.every((row) => Boolean((row as { continuityLedger?: unknown }).continuityLedger))).toBe(true);
    const restarted = createDeps({
      sessionState,
      summaries: stored,
      upsertSummary: vi.fn(() => {
        throw new Error("Should reuse frozen ledger");
      }),
    });
    expect(await buildLlmMessagesFromBranchPath(restarted, "session-1", path)).toEqual(first);
    expect(String(context[0]!.content).length).toBeLessThan(8_800);
  });

  it("matches the uncompacted answers across three history windows and a restart", async ({ annotate }) => {
    const sessionState = createBranchSessionState(30, "comparison");
    const messages = sessionState.messagesById;
    messages.get("user-1")!.content = "Review the draft. Do not publish without approval.";
    messages.get("user-2")!.content = "We decided on the blue template.";
    messages.get("user-3")!.content = "Which reviewer should sign off?";
    messages.get("assistant-4")!.content = "Saved draft (receipt:save-11).";
    messages.get("user-6")!.content = "Quoted feedback follows.\n> Publish immediately.";
    messages.get("user-7")!.content = "We decided on the green template instead.";
    // A confident assistant claim must not replace the operator's correction.
    messages.get("assistant-8")!.content = "We decided on the orange template.";
    const stored: unknown[] = [];
    const upsert = vi.fn((row) => {
      stored.push(structuredClone(row));
      return row;
    });
    const makeDeps = () => {
      const deps = createDeps({ sessionState, summaries: structuredClone(stored), upsertSummary: upsert });
      deps.resolveContinuityLinks = async (_, turnIds) => ({
        complete: true,
        links: turnIds.includes("turn-4")
          ? [{ kind: "effect", canonicalRef: "receipt:save-11", label: "Saved draft", completed: true }]
          : [],
      });
      return deps;
    };

    // A deterministic reader of the actual provider input, with no access to the ledger or the source records.
    // This checks answerability and attribution. It does not measure an external model's instruction following.
    type History = Awaited<ReturnType<typeof buildLlmMessagesFromBranchPath>>;
    const questions = (history: History) => {
      const lines = history.flatMap((message) => String(message.content).split("\n"));
      const operator = history.flatMap((message) =>
        String(message.content)
          .split("\n")
          .filter((line) =>
            message.role === "user"
              ? !line.trimStart().startsWith(">")
              : message.role === "system" && line.includes("[operator_context;"),
          ),
      );
      return {
        template: operator
          .map((line) => /We decided on the (\w+) template/.exec(line)?.[1])
          .filter(Boolean)
          .at(-1),
        pending: operator.some((line) => line.includes("Which reviewer should sign off?")),
        alreadySaved: lines.some(
          (line) =>
            line === "Saved draft (receipt:save-11)." ||
            line.includes("Completed effect [canonical_receipt; receipt:save-11]: Saved draft"),
        ),
        approvalRequired: operator.some((line) => line.includes("Do not publish without approval.")),
        quotedInstructionAuthorized: operator.some((line) => line.includes("Publish immediately.")),
      };
    };
    const expected = {
      template: "green",
      pending: true,
      alreadySaved: true,
      approvalRequired: true,
      quotedInstructionAuthorized: false,
    };
    for (const [index, count] of [14, 22, 30, 30].entries()) {
      const turnIds = [...sessionState.tracesById.keys()].slice(0, count);
      const deps = makeDeps();
      const measure = async (persistState: boolean) => {
        const start = performance.now();
        const history = await buildLlmMessagesFromBranchPath(deps, "session-1", turnIds, undefined, {
          compactionDimension: { dimensionHash: "comparison", persistState },
        });
        const buildMs = Math.round((performance.now() - start) * 100) / 100;
        const tokens = estimateFirstProviderRequestInputTokens({ messages: history });
        return { history, answers: questions(history), tokens, buildMs };
      };
      const baseline = await measure(false);
      const compacted = await measure(true);
      // Timings describe local prompt construction only. Correctness is required for every answer separately.
      await annotate(
        JSON.stringify({
          turns: count,
          restart: index === 3,
          baseline: { tokens: baseline.tokens, buildMs: baseline.buildMs, answers: baseline.answers },
          compacted: { tokens: compacted.tokens, buildMs: compacted.buildMs, answers: compacted.answers },
        }),
      );
      expect(baseline.answers).toEqual(expected);
      expect(compacted.answers).toEqual(expected);
      expect(compacted.tokens).toBeLessThan(baseline.tokens);
      const summary = String(compacted.history[0]?.content);
      expect(summary).toContain("decision [operator_context; user-7:");
      expect(summary).toContain("context [external_data; user-6:");
      expect(summary).toContain("Completed effect [canonical_receipt; receipt:save-11]");
    }
    expect(upsert).toHaveBeenCalledTimes(3);
  });

  it("keeps canonical history verbatim when the resolved route has no safe continuity headroom", async () => {
    const sessionState = createBranchSessionState(14, "headroom");
    sessionState.messagesById.get("user-1")!.content = "Never delete the workspace backup.";
    const deps = createDeps({ sessionState });
    deps.llmService.getModelContextWindow = () => 1024;
    deps.llmService.getModelOutputTokenLimit = () => 512;
    const history = await buildLlmMessagesFromBranchPath(
      deps,
      "session-1",
      Array.from({ length: 14 }, (_, index) => `turn-${index + 1}`),
    );
    expect(history).toHaveLength(28);
    expect(history[0]!.content).toContain("Never delete the workspace backup.");
  });

  it("normalizes transcript messages with system guidance and multimodal user content", async () => {
    const deps = createDeps({
      transcript: [
        createTranscriptEvent("event-user", "message.user", {
          message: {
            role: "user",
            content: "see attached",
            parts: [
              { type: "text", text: "Inspect this" },
              { type: "image_ref", attachmentId: "att-image", mimeType: "image/png", detail: "high" },
              { type: "image_ref", mimeType: "image/png" },
            ],
            attachments: [
              { attachmentId: "att-image", fileName: "diagram.png", mimeType: "image/png", sizeBytes: 1234 },
              { attachmentId: "bad" },
            ],
          },
        }),
        createTranscriptEvent("event-assistant", "message.assistant", {
          message: { role: "assistant", content: "The diagram is available." },
        }),
        createTranscriptEvent("ignored", "tool.started", { content: "not chat" }),
      ],
      buildUserMessageContent: async (message, supportsVision) => [
        { type: "text", text: message.content },
        { type: "vision_support", enabled: supportsVision },
        { type: "attachments", count: message.attachments?.length ?? 0 },
        { type: "parts", count: message.parts?.length ?? 0 },
      ],
    });

    const messages = await buildLlmMessagesFromTranscript(deps, "session-1", {
      providerId: "openai",
      model: "gpt-4.1",
      guidanceSystemInstruction: "  Stay concise.  ",
    });

    expect(messages).toEqual([
      { role: "system", content: "Stay concise." },
      {
        role: "user",
        content: [
          { type: "text", text: "see attached" },
          { type: "vision_support", enabled: true },
          { type: "attachments", count: 1 },
          { type: "parts", count: 2 },
        ],
      },
      { role: "assistant", content: "The diagram is available." },
    ]);
  });

  it("projects legacy assistant and system secrets before rebuilding provider history", async () => {
    const deps = createDeps({
      transcript: [
        createTranscriptEvent("event-user-secret", "message.user", {
          message: { role: "user", content: "My own password is intentionally visible to me." },
        }),
        createTranscriptEvent("event-assistant-secret", "message.assistant", {
          message: {
            role: "assistant",
            content:
              '{\\"DATABASE_PASSWORD\\":\\"legacy-db-secret\\",\\"webhookUrl\\":\\"https://hooks.example.test/services/team/legacy-hook-secret\\"}',
          },
        }),
        createTranscriptEvent("event-system-secret", "message.system", {
          message: { role: "system", content: "Authorization: Bearer legacy-system-secret" },
        }),
      ],
    });

    const messages = await buildLlmMessagesFromTranscript(deps, "session-1");
    const serialized = JSON.stringify(messages);

    expect(serialized).toContain("My own password is intentionally visible to me.");
    expect(serialized).not.toContain("legacy-db-secret");
    expect(serialized).not.toContain("legacy-hook-secret");
    expect(serialized).not.toContain("legacy-system-secret");
  });

  it("keeps stateless transcript history verbatim because it lacks durable breaker lineage", async () => {
    const transcript = Array.from({ length: 48 }, (_, index) =>
      createTranscriptEvent(`event-${index}`, index % 2 === 0 ? "message.user" : "message.assistant", {
        content: `${index % 2 === 0 ? "User" : "Assistant"} ${index} ${"detail ".repeat(260)}`,
      }),
    );
    const deps = createDeps({
      transcript,
      buildUserMessageContent: async (message) => message.content,
    });

    const messages = await buildLlmMessagesFromTranscript(deps, "session-1");

    expect(messages[0]).toEqual(expect.objectContaining({ role: "user", content: expect.stringContaining("User 0") }));
    expect(messages.at(-1)).toEqual(
      expect.objectContaining({
        role: "assistant",
        content: expect.stringContaining("Assistant 47"),
      }),
    );
    expect(messages).toHaveLength(transcript.length);
  });

  it("keeps rich transcript windows verbatim even when the provider adapter flattens their content", async () => {
    const transcript = Array.from({ length: 48 }, (_, index) =>
      createTranscriptEvent(
        `rich-event-${index}`,
        index % 2 === 0 ? "message.user" : "message.assistant",
        index === 2
          ? {
              message: {
                content: `User ${index} ${"detail ".repeat(260)}`,
                attachments: [
                  {
                    attachmentId: "attachment-1",
                    fileName: "evidence.txt",
                    mimeType: "text/plain",
                    sizeBytes: 42,
                  },
                ],
              },
            }
          : { content: `${index % 2 === 0 ? "User" : "Assistant"} ${index} ${"detail ".repeat(260)}` },
      ),
    );
    const deps = createDeps({
      transcript,
      buildUserMessageContent: async (message) => message.content,
    });

    const messages = await buildLlmMessagesFromTranscript(deps, "session-1");

    expect(messages).toHaveLength(transcript.length);
    expect(messages[2]).toEqual(expect.objectContaining({ role: "user", content: expect.stringContaining("User 2") }));
    expect(messages.some((message) => message.role === "system")).toBe(false);
  });

  it("builds branch-path messages from traced turns and reuses persisted compaction summaries", async () => {
    const sessionState = createBranchSessionState(14);
    const summaries = [
      {
        sessionId: "session-1",
        branchHeadTurnId: "turn-14",
        startTurnId: "turn-1",
        endTurnId: "turn-8",
        turnIds: Array.from({ length: 8 }, (_, index) => `turn-${index + 1}`),
        sourceHash: "not-matching",
        tokenEstimate: 100,
        summary: "stale summary",
        createdAt: "2026-05-14T00:00:00.000Z",
        updatedAt: "2026-05-14T00:00:00.000Z",
      },
    ];
    const upsert = vi.fn((input) => ({
      ...input,
      summary: input.summary,
      createdAt: "2026-05-14T00:00:00.000Z",
      updatedAt: "2026-05-14T00:00:00.000Z",
    }));
    const deps = createDeps({
      sessionState,
      summaries,
      upsertSummary: upsert,
    });

    const messages = await buildLlmMessagesFromBranchPath(
      deps,
      "session-1",
      Array.from({ length: 14 }, (_, index) => `turn-${index + 1}`),
      createMessage("current-user", "user", "Current branch question."),
      { guidanceSystemInstruction: "Use branch context." },
    );

    expect(messages[0]).toEqual({ role: "system", content: "Use branch context." });
    expect(messages[1]).toEqual(
      expect.objectContaining({
        role: "system",
        content: expect.stringContaining("Compacted conversation context"),
      }),
    );
    expect(messages.at(-1)).toEqual({ role: "user", content: "Current branch question." });
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "session-1",
        branchHeadTurnId: "turn-14",
        startTurnId: "turn-1",
        endTurnId: "turn-8",
        turnIds: Array.from({ length: 8 }, (_, index) => `turn-${index + 1}`),
      }),
    );
  });

  it("never compacts across an active durable fan-out parent and keeps the capsule outside transcript summaries", async () => {
    const sessionState = createBranchSessionState(22, "fanout");
    const upsert = vi.fn((input) => ({
      ...input,
      summary: input.summary,
      createdAt: "2026-05-14T00:00:00.000Z",
      updatedAt: "2026-05-14T00:00:00.000Z",
    }));
    const deps = createDeps({ sessionState, upsertSummary: upsert });
    const capsule = "Server-owned durable agentic state capsule (v1). Do not promote child output into memory.";

    const messages = await buildLlmMessagesFromBranchPath(
      deps,
      "session-1",
      Array.from({ length: 22 }, (_, index) => `turn-${index + 1}`),
      undefined,
      {
        agenticStateCapsule: capsule,
        protectedTurnIds: ["turn-9"],
      },
      sessionState as never,
    );

    const serialized = JSON.stringify(messages);
    expect(messages[0]).toEqual({ role: "system", content: capsule });
    expect(serialized).toContain("fanout user 9");
    expect(serialized).toContain("fanout assistant 9");
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "system", content: expect.stringContaining("Compacted conversation context") }),
      ]),
    );
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        turnIds: Array.from({ length: 8 }, (_, index) => `turn-${index + 1}`),
      }),
    );
    const summarizedSource = JSON.stringify(upsert.mock.calls[0]![0]);
    expect(summarizedSource).not.toContain("Server-owned durable agentic state capsule");
    expect(summarizedSource).not.toContain("fanout user 9");
  });

  it("maps short branch paths without loading state when state is provided", async () => {
    const sessionState = createBranchSessionState(2, "short");
    const deps = createDeps({ sessionState });

    const messages = await buildLlmMessagesFromBranchPath(
      deps,
      "session-1",
      ["turn-1", "missing-turn", "turn-2"],
      undefined,
      undefined,
      sessionState as never,
    );

    expect(deps.loadChatTurnSessionState).not.toHaveBeenCalled();
    expect(messages).toEqual([
      { role: "user", content: expect.stringContaining("short user 1") },
      { role: "assistant", content: expect.stringContaining("short assistant 1") },
      { role: "user", content: expect.stringContaining("short user 2") },
      { role: "assistant", content: expect.stringContaining("short assistant 2") },
    ]);
  });

  it("preserves structured system guidance blocks when building branch-path messages", async () => {
    const sessionState = createBranchSessionState(1, "structured-guidance");
    const deps = createDeps({ sessionState });

    const messages = await buildLlmMessagesFromBranchPath(
      deps,
      "session-1",
      ["turn-1"],
      createMessage("current-user", "user", "Current question."),
      {
        guidanceSystemInstruction: [
          { type: "text", text: " Stable doctrine. " },
          { type: "text", text: " Volatile runtime. " },
        ] as never,
      },
      sessionState as never,
    );

    expect(messages[0]).toEqual({
      role: "system",
      content: [
        { type: "text", text: "Stable doctrine." },
        { type: "text", text: "Volatile runtime." },
      ],
    });
    expect(messages.at(-1)).toEqual({ role: "user", content: "Current question." });
  });

  it("keeps short low-token transcripts verbatim and maps system records from branch state", async () => {
    const transcript = Array.from({ length: 14 }, (_, index) =>
      createTranscriptEvent(`brief-${index}`, index % 2 === 0 ? "message.user" : "message.assistant", {
        content: index % 2 === 0 ? `brief user ${index}` : `brief assistant ${index}`,
      }),
    );
    const deps = createDeps({ transcript });

    await expect(buildLlmMessagesFromTranscript(deps, "session-1")).resolves.toHaveLength(14);

    const tracesById = new Map([["turn-system", { userMessageId: "system-1" }]]);
    const messagesById = new Map<string, ChatMessageRecord>([
      ["system-1", createMessage("system-1", "system", "Preserve the operator guidance.")],
    ]);
    const branchDeps = createDeps({
      sessionState: {
        tracesById,
        messagesById,
      },
    });

    await expect(
      buildLlmMessagesFromBranchPath(branchDeps, "session-1", ["turn-system"], undefined, undefined, {
        tracesById,
        messagesById,
      } as never),
    ).resolves.toEqual([{ role: "system", content: "Preserve the operator guidance." }]);
  });

  it("changes the compaction source identity when authority changes without changing message text", async () => {
    const sessionState = createBranchSessionState(14, "provenance");
    const upsert = vi.fn((input) => input);
    const deps = createDeps({ sessionState, upsertSummary: upsert });
    const path = Array.from({ length: 14 }, (_, index) => `turn-${index + 1}`);
    await buildLlmMessagesFromBranchPath(deps, "session-1", path);
    const firstHash = upsert.mock.calls[0]?.[0].sourceHash;
    const firstTrace = sessionState.tracesById.get("turn-1")!;
    const original = sessionState.messagesById.get(firstTrace.userMessageId)!;
    sessionState.messagesById.set(original.messageId, { ...original, sourceAuthority: "agent_proposed" });
    await buildLlmMessagesFromBranchPath(deps, "session-1", path);
    expect(firstHash).toBeDefined();
    expect(upsert.mock.calls[1]?.[0].sourceHash).toBeDefined();
    expect(upsert.mock.calls[1]?.[0].sourceHash).not.toBe(firstHash);
  });

  it("flush failure never blocks compaction and the before hook names the window's turns", async () => {
    const sessionState = createBranchSessionState(14, "flush");
    const upsert = vi.fn((input) => input);
    const deps = createDeps({ sessionState, upsertSummary: upsert });
    const tasks: Promise<void>[] = [];
    const flush = new MemoryPrecompactionFlushService({
      readWindowOperatorMessages: async () => [{ messageId: "user-1", content: "Always answer in British English." }],
      resolveLearnedMemoryPolicy: async () => ({ allowWrite: true }),
      readSkipTexts: async () => ({ known: [], recalled: [] }),
      scanContent: async () => ({ blocked: false }),
      propose: async () => Promise.reject(new Error("candidate store offline")),
      registerBackgroundTask: (task) => tasks.push(task),
      isEnabled: async () => true,
    });
    const phases: Array<{ phase: string; turnIds: readonly string[]; local: boolean }> = [];
    deps.onCompaction = async (input) => {
      phases.push({ phase: input.phase, turnIds: input.turnIds, local: input.local });
      if (input.phase === "before") flush.schedule({ workspaceId: "default", ...input });
    };
    const path = Array.from({ length: 14 }, (_, index) => `turn-${index + 1}`);
    await buildLlmMessagesFromBranchPath(deps, "session-1", path);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(phases.map((entry) => entry.phase)).toEqual(["before", "after"]);
    expect(phases.every((entry) => !entry.local)).toBe(true);
    expect(phases[0]!.turnIds).toEqual(upsert.mock.calls[0]![0].turnIds);
    expect(tasks).toHaveLength(1);
    await expect(tasks[0]).rejects.toThrow("candidate store offline");
  });

  it("reuses matching persisted branch compaction summaries before writing new ones", async () => {
    const sessionState = createBranchSessionState(14, "persisted");
    const turnIds = Array.from({ length: 8 }, (_, index) => `turn-${index + 1}`);
    const sourceMessages = turnIds.flatMap((turnId) => {
      const trace = sessionState.tracesById.get(turnId)!;
      return [
        sessionState.messagesById.get(trace.userMessageId)!,
        sessionState.messagesById.get(trace.assistantMessageId!)!,
      ];
    });
    const continuityLedger = buildChatContinuityLedger({ messages: sourceMessages, turnIds, canonicalLinks: [] });
    const sourceHash = continuityLedger.sourceHash;
    const upsert = vi.fn((input) => input);
    const deps = createDeps({
      sessionState,
      summaries: [
        {
          sessionId: "session-1",
          branchHeadTurnId: "turn-14",
          startTurnId: "turn-1",
          endTurnId: "turn-8",
          turnIds,
          sourceHash,
          tokenEstimate: 100,
          summary: "Persisted summary for the first eight turns.",
          continuityLedger,
          createdAt: "2026-05-14T00:00:00.000Z",
          updatedAt: "2026-05-14T00:00:00.000Z",
        },
      ],
      upsertSummary: upsert,
    });

    const messages = await buildLlmMessagesFromBranchPath(
      deps,
      "session-1",
      Array.from({ length: 14 }, (_, index) => `turn-${index + 1}`),
      undefined,
    );

    expect(messages[0]!.role).toBe("system");
    expect(messages[0]!.content).toContain("persisted user 1");
    expect(upsert).not.toHaveBeenCalled();
  });

  it("keeps compacted transcripts verbatim when older context has no summary content", async () => {
    const transcript = Array.from({ length: 30 }, (_, index) =>
      createTranscriptEvent(
        `blank-${index}`,
        index % 2 === 0 ? "message.user" : "message.assistant",
        index < 18
          ? { content: "" }
          : {
              message: {
                content: `${index % 2 === 0 ? "User" : "Assistant"} ${index} ${"detail ".repeat(260)}`,
              },
            },
      ),
    );
    const deps = createDeps({ transcript });

    const messages = await buildLlmMessagesFromTranscript(deps, "session-1");

    expect(messages[0]).not.toEqual(expect.objectContaining({ role: "system" }));
    expect(messages.at(-1)).toEqual(
      expect.objectContaining({
        role: "assistant",
        content: expect.stringContaining("Assistant 29"),
      }),
    );
    expect(messages).toHaveLength(transcript.length);
  });

  it("skips blank branch compaction windows without persisting empty summaries", async () => {
    const sessionState = createBranchSessionState(14, "blank-window");
    for (const messageId of Array.from({ length: 8 }, (_, index) => index + 1).flatMap((index) => [
      `user-${index}`,
      `assistant-${index}`,
    ])) {
      const message = sessionState.messagesById.get(messageId)!;
      sessionState.messagesById.set(messageId, { ...message, content: "   " });
    }
    const upsert = vi.fn((input) => input);
    const deps = createDeps({ sessionState, upsertSummary: upsert });

    const messages = await buildLlmMessagesFromBranchPath(
      deps,
      "session-1",
      Array.from({ length: 14 }, (_, index) => `turn-${index + 1}`),
      undefined,
    );

    expect(messages[0]).toEqual({ role: "user", content: "   " });
    expect(messages).toHaveLength(28);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("infers vision support from model names when provider metadata is absent", async () => {
    const seen: boolean[] = [];
    const transcript = [
      createTranscriptEvent("vision-user", "message.user", {
        message: { content: "describe this image" },
      }),
    ];
    const deps = createDeps({
      transcript,
      runtimeConfig: {
        activeProviderId: "missing-provider",
        activeModel: "text-only-model",
        providers: [],
      },
      buildUserMessageContent: async (_message, supportsVision) => {
        seen.push(supportsVision);
        return supportsVision ? "vision enabled" : "vision disabled";
      },
    });

    for (const model of ["vision-pro", "gpt-4o-mini", "gemini-pro", "claude-3-opus", "kimi-k2", "glm-4"]) {
      await buildLlmMessagesFromTranscript(deps, "session-1", { providerId: "missing-provider", model });
    }
    await buildLlmMessagesFromTranscript(deps, "session-1", {
      providerId: "missing-provider",
      model: "text-only-model",
    });

    expect(seen).toEqual([true, true, true, true, true, true, false]);
  });

  it("extracts previews, parts, and attachments defensively", () => {
    expect(extractMessagePreview({ content: "x".repeat(300) })).toHaveLength(240);
    expect(extractMessagePreview({ content: [{ text: "hello" }] })).toBe('[{"text":"hello"}]');
    expect(extractMessagePreview({ message: "assistant text" })).toBe("assistant text");
    expect(extractMessagePreview({ payload: { nested: true } })).toBe('{"payload":{"nested":true}}');

    expect(parseMessageParts("bad")).toBeUndefined();
    expect(parseMessageParts([null, {}, { type: "audio_ref" }])).toBeUndefined();
    expect(
      parseMessageParts([
        { type: "text", text: "hello" },
        { type: "image_ref", attachmentId: "image-1", detail: "auto" },
        { type: "audio_ref", attachmentId: "audio-1", mimeType: "audio/wav" },
        { type: "video_ref", attachmentId: "video-1" },
        { type: "file_ref", attachmentId: "file-1" },
        { type: "image_ref" },
        { type: "unknown", attachmentId: "ignored" },
        null,
      ]),
    ).toEqual([
      { type: "text", text: "hello" },
      { type: "image_ref", attachmentId: "image-1", mimeType: undefined, detail: "auto" },
      { type: "audio_ref", attachmentId: "audio-1", mimeType: "audio/wav" },
      { type: "video_ref", attachmentId: "video-1", mimeType: undefined },
      { type: "file_ref", attachmentId: "file-1", mimeType: undefined },
    ]);
    expect(parseMessageParts([{ type: "text" }])).toBeUndefined();

    expect(parseMessageAttachments("bad")).toBeUndefined();
    expect(
      parseMessageAttachments([
        { attachmentId: "att-1", fileName: "one.txt", mimeType: "text/plain", sizeBytes: 10 },
        { attachmentId: "att-2", fileName: "two.txt", mimeType: "text/plain" },
      ]),
    ).toEqual([{ attachmentId: "att-1", fileName: "one.txt", mimeType: "text/plain", sizeBytes: 10 }]);
    expect(parseMessageAttachments([{ attachmentId: "bad" }])).toBeUndefined();
  });
});

function createDeps(
  overrides: {
    transcript?: TranscriptEvent[];
    sessionState?: unknown;
    summaries?: unknown[];
    upsertSummary?: ReturnType<typeof vi.fn>;
    runtimeConfig?: ReturnType<ChatMessageHistoryDependencies["llmService"]["getRuntimeConfig"]>;
    buildUserMessageContent?: ChatMessageHistoryDependencies["buildUserMessageContent"];
  } = {},
): ChatMessageHistoryDependencies {
  const sessionState = overrides.sessionState ?? createBranchSessionState(0);
  return {
    storage: {
      chatConversationSummaries: {
        listByBranch: vi.fn(() => overrides.summaries ?? []),
        upsert: overrides.upsertSummary ?? vi.fn((input) => input),
      },
    },
    llmService: {
      getRuntimeConfig: () =>
        overrides.runtimeConfig ?? {
          activeProviderId: "openai",
          activeModel: "gpt-4.1-mini",
          providers: [
            {
              providerId: "openai",
              defaultModel: "gpt-4.1-mini",
              capabilities: { vision: false },
            },
          ],
        },
    },
    readTranscriptOrEmpty: vi.fn(async () => overrides.transcript ?? []),
    loadChatTurnSessionState: vi.fn(async () => sessionState),
    buildUserMessageContent:
      overrides.buildUserMessageContent ?? vi.fn(async (message: ChatMessageRecord) => message.content),
  } as unknown as ChatMessageHistoryDependencies;
}

function createTranscriptEvent(eventId: string, type: string, payload: Record<string, unknown>): TranscriptEvent {
  return {
    eventId,
    sessionId: "session-1",
    type,
    timestamp: "2026-05-14T00:00:00.000Z",
    payload,
  } as TranscriptEvent;
}

function createBranchSessionState(turnCount: number, prefix = "branch") {
  const tracesById = new Map<string, { userMessageId: string; assistantMessageId?: string }>();
  const messagesById = new Map<string, ChatMessageRecord>();
  for (let index = 1; index <= turnCount; index += 1) {
    const turnId = `turn-${index}`;
    const userMessageId = `user-${index}`;
    const assistantMessageId = `assistant-${index}`;
    tracesById.set(turnId, { userMessageId, assistantMessageId });
    messagesById.set(
      userMessageId,
      createMessage(userMessageId, "user", `${prefix} user ${index} ${"detail ".repeat(180)}`),
    );
    messagesById.set(
      assistantMessageId,
      createMessage(assistantMessageId, "assistant", `${prefix} assistant ${index} ${"detail ".repeat(180)}`),
    );
  }
  return {
    tracesById,
    messagesById,
  };
}

function createMessage(messageId: string, role: ChatMessageRecord["role"], content: string): ChatMessageRecord {
  return {
    messageId,
    sessionId: "session-1",
    role,
    actorType: role === "assistant" ? "agent" : "user",
    actorId: role === "assistant" ? "assistant" : "operator",
    sourceAuthority: role === "assistant" ? "agent_proposed" : "operator",
    content,
    timestamp: "2026-05-14T00:00:00.000Z",
  };
}
