import { describe, expect, it, vi } from "vitest";
import { PolicyViolationError, type ChatCompletionRequest } from "@goatcitadel/contracts";
import {
  composeChatCompletionMemoryContext,
  persistContextManifestForCompletionRequest,
} from "./llm-completion-memory-context.js";
import { buildMemoryContextSystemMessage } from "./llm-completion-helpers.js";
import type { MemoryContextPack } from "@goatcitadel/contracts";
import type { LlmCompletionHost } from "./llm-completion-host.js";
import { LlmDispatchGuardRejectedError } from "./llm-dispatch-guard.js";
import { chatOnlyLocalRecall, hasChatOnlyLocalRecall } from "./local-chat-recall.js";
import {
  createMockStorage,
  createToolCatalog,
  EffectAwareChatTurnAgentRunner,
  namedToolCallCompletion,
} from "./chat-turn-agent-runner-test-fixtures.js";

// Review Finding 1 regression guard: the chat-completion memory path MUST scope
// DB memory-item collection to the turn's workspace. The bug was that this caller
// never passed `workspaceId`, so `collectMemoryItemSources` ran the unfiltered
// query and could surface another workspace's memory items into the completion.
// These tests assert the caller forwards a resolved, non-undefined workspaceId.

function buildHost(overrides: {
  composeContext: ReturnType<typeof vi.fn>;
  resolveWorkspaceId: () => string;
}): LlmCompletionHost {
  const host = {
    config: {
      assistant: {
        memory: { enabled: true, qmd: { enabled: true, applyToChat: true } },
      },
    },
    memoryLifecycleService: { composeContext: overrides.composeContext },
    resolveMemoryWorkspaceRelativeDir: () => "memory",
    resolveChatCompletionHookWorkspaceId: overrides.resolveWorkspaceId,
  } as unknown as LlmCompletionHost;
  return host;
}

function buildRequest(sessionId: string): ChatCompletionRequest {
  return {
    messages: [{ role: "user", content: "what did we decide about pricing?" }],
    memory: { enabled: true, mode: "qmd", sessionId },
  } as ChatCompletionRequest;
}

it("keeps tool-enabled chat-only follow-ups scoped to local auto recall", async () => {
  const composeContext = vi.fn().mockResolvedValue(undefined);
  const host = buildHost({ composeContext, resolveWorkspaceId: () => "workspace-a" });
  const request: ChatCompletionRequest = {
    providerId: "llamacpp",
    messages: [
      { role: "user", content: "A puzzle for this chat only. The tower has 17 steps." },
      { role: "assistant", content: "OK" },
      { role: "user", content: "How many steps did it originally have?" },
    ],
    tools: [{ type: "function", function: { name: "time.now" } }],
    memory: { ...buildRequest("session-1").memory, ...chatOnlyLocalRecall },
  };
  for (const candidate of [request, { ...request, providerId: "remote" }, JSON.parse(JSON.stringify(request))]) {
    await composeChatCompletionMemoryContext(host, candidate, candidate.memory);
  }
  expect(composeContext.mock.calls.map(([input]) => hasChatOnlyLocalRecall(input))).toEqual([true, false, false]);
});

it.each(["auto", "on"] as const)("keeps %s recall policy through a local tool round trip", async (memoryMode) => {
  const composeContext = vi.fn().mockResolvedValue(undefined);
  const host = buildHost({ composeContext, resolveWorkspaceId: () => "workspace-a" });
  const content = "Use only this chat. Do not use saved memory or other chats. Has the noon deadline passed?";
  const model = "Qwen4-35B-A3B";
  const toolResults: boolean[] = [];
  const runner = new EffectAwareChatTurnAgentRunner({
    storage: createMockStorage() as never,
    listToolCatalog: () => createToolCatalog(["time.now"]),
    invokeTool: async () => ({
      outcome: "executed",
      policyReason: "allowed",
      auditEventId: "audit-clock",
      result: { iso: "2026-07-09T12:30:00.000Z" },
    }),
    createChatCompletion: async (request) => {
      await composeChatCompletionMemoryContext(host, request, request.memory);
      toolResults.push(request.messages.some((message) => message.role === "tool"));
      if (toolResults.length === 1) return { ...namedToolCallCompletion("time.now", {}), model };
      return { model, choices: [{ index: 0, message: { role: "assistant", content: "Yes, it is 12:30 UTC." } }] };
    },
  });
  await runner.run({
    sessionId: "session-1",
    turnId: "turn-1",
    userMessageId: "message-1",
    content,
    historyMessages: [{ role: "user", content }],
    mode: "chat",
    providerId: "llamacpp",
    model,
    webMode: "off",
    memoryMode,
    retrievalMode: "standard",
    thinkingLevel: "standard",
    toolAutonomy: "safe_auto",
  });
  expect(toolResults).toEqual([false, true]);
  expect(composeContext.mock.calls.map(([input]) => hasChatOnlyLocalRecall(input))).toEqual([
    memoryMode === "auto",
    memoryMode === "auto",
  ]);
});

it("says which conversation text the request already carries, so recall doesn't repeat it", async () => {
  const composeContext = vi.fn().mockResolvedValue(undefined);
  const host = buildHost({ composeContext, resolveWorkspaceId: () => "workspace-a" });
  const request = {
    ...buildRequest("session-1"),
    messages: [
      { role: "user", content: "Alpha needs a logo." },
      { role: "assistant", content: "Noted." },
      { role: "user", content: [{ type: "text", text: "what did we decide about pricing?" }] },
    ],
  } as ChatCompletionRequest;
  await composeChatCompletionMemoryContext(host, request, request.memory);
  expect(composeContext.mock.calls[0]![0].textAlreadySent).toEqual([
    "Alpha needs a logo.",
    "Noted.",
    "what did we decide about pricing?",
  ]);
});

it("freezes source identities with their dispatch binding and does not claim memory removed by a request hook", async () => {
  const pack = {
    contextId: "context",
    contextText: "A reviewed preference",
    scope: "chat",
    citations: [
      { candidateId: "m", sourceType: "memory_learning", sourceRef: "learning", sourceHash: "a".repeat(64), score: 1 },
    ],
    quality: { status: "generated" },
    createdAt: "2026-11-19T00:00:00Z",
    expiresAt: "2026-11-20T00:00:00Z",
  } as MemoryContextPack;
  const append = vi.fn();
  const ensure = vi.fn().mockResolvedValue({ manifestId: "manifest" });
  const contextManifests = { ensure, appendEntry: append };
  const standingMemory = {
    instruction: "Follow the reviewed preference",
    sources: [{ learningId: "standing-learning", sourceHash: "b".repeat(64) }],
  };
  const skill = {
    instruction: "Use the reviewed workspace skill",
    sources: [{ skillId: "skill-a", instructionSha256: "c".repeat(64), treeSha256: "d".repeat(64) }],
  };
  const resolveStandingMemoryContext = vi.fn().mockResolvedValue(standingMemory);
  const resolveSkillContext = vi.fn().mockResolvedValue(skill);
  const usageBinding = { operationId: "operation", dispatchGeneration: "generation" };
  const request = {
    messages: [
      { role: "system", content: standingMemory.instruction },
      { role: "system", content: buildMemoryContextSystemMessage(pack) },
      { role: "system", content: skill.instruction },
      { role: "user", content: "Help" },
    ],
    memory: { turnId: "t", sessionId: "s" },
  } as ChatCompletionRequest;
  await persistContextManifestForCompletionRequest(
    contextManifests,
    { resolveStandingMemoryContext, resolveSkillContext },
    { request, memoryContext: pack, usageBinding },
  );
  expect(resolveStandingMemoryContext).toHaveBeenCalledBefore(ensure);
  expect(ensure).toHaveBeenCalledBefore(resolveSkillContext);
  expect(resolveSkillContext).toHaveBeenCalledBefore(append);
  expect(append).toHaveBeenCalledTimes(3);
  expect(append).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({
      kind: "system_message",
      entryIndex: 0,
      sourceRef: "system:0",
      metadata: expect.objectContaining({
        admittedMemories: [
          {
            sourceType: "memory_learning",
            sourceRef: standingMemory.sources[0]!.learningId,
            sourceHash: "b".repeat(64),
          },
        ],
        usageBinding,
      }),
    }),
  );
  expect(append).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({
      kind: "system_message",
      entryIndex: 1,
      sourceRef: "system:2",
      metadata: expect.objectContaining({ admittedSkills: skill.sources, usageBinding }),
    }),
  );
  expect(append).toHaveBeenNthCalledWith(
    3,
    expect.objectContaining({
      kind: "memory_context",
      entryIndex: 2,
      metadata: expect.objectContaining({
        sourceCitations: [{ sourceType: "memory_learning", sourceRef: "learning", sourceHash: "a".repeat(64) }],
        usageBinding,
      }),
    }),
  );
  append.mockClear();
  await persistContextManifestForCompletionRequest(
    contextManifests,
    {},
    {
      request: { ...request, messages: [{ role: "user", content: "Help" }] },
      memoryContext: pack,
    },
  );
  expect(append).not.toHaveBeenCalled();
});

describe("composeChatCompletionMemoryContext workspace scoping (Finding 1)", () => {
  it("forwards cancellation and server-owned utility lineage outside the memory request body", async () => {
    const composeContext = vi.fn();
    const host = buildHost({ composeContext, resolveWorkspaceId: () => "workspace-b" });
    const signal = new AbortController().signal;
    const request = {
      ...buildRequest("session-b"),
      signal,
      memory: { ...buildRequest("session-b").memory, turnId: "turn-b", taskId: "task-b", runId: "run-b" },
    };
    await composeChatCompletionMemoryContext(host, request, request.memory, {
      operationId: "answer-operation",
      workerId: "worker-b",
      durableRunId: "run-b",
      contextIntentHash: "context-b",
    });
    expect(composeContext).toHaveBeenCalledWith(
      expect.objectContaining({ signal, runId: "run-b", workspaceId: "workspace-b" }),
      expect.objectContaining({
        parentOperationId: "answer-operation",
        workerId: "worker-b",
        durableRunId: "run-b",
        turnId: "turn-b",
        sessionId: "session-b",
        taskId: "task-b",
        contextIntentHash: "context-b",
      }),
    );
    expect(composeContext.mock.calls[0][0]).not.toHaveProperty("workerId");
  });

  it("does not compose retrieval context when the turn disables memory", async () => {
    const composeContext = vi.fn();
    const host = buildHost({ composeContext, resolveWorkspaceId: () => "workspace-b" });
    const request = {
      ...buildRequest("sess-memory-off"),
      memory: { enabled: false, mode: "off", sessionId: "sess-memory-off" },
    } as ChatCompletionRequest;

    await expect(composeChatCompletionMemoryContext(host, request, request.memory)).resolves.toBeUndefined();
    expect(composeContext).not.toHaveBeenCalled();
  });

  it("forwards the resolved workspaceId into composeContext", async () => {
    const composeContext = vi.fn().mockResolvedValue({ contextText: "", citations: [], placement: undefined });
    const host = buildHost({ composeContext, resolveWorkspaceId: () => "workspace-b" });

    await composeChatCompletionMemoryContext(host, buildRequest("sess-in-b"), buildRequest("sess-in-b").memory);

    expect(composeContext).toHaveBeenCalledTimes(1);
    expect(composeContext.mock.calls[0][0]).toMatchObject({ workspaceId: "workspace-b" });
  });

  it("always passes a defined workspaceId (never falls back to the unfiltered query)", async () => {
    const composeContext = vi.fn().mockResolvedValue({ contextText: "", citations: [], placement: undefined });
    const host = buildHost({ composeContext, resolveWorkspaceId: () => "default" });

    await composeChatCompletionMemoryContext(host, buildRequest("sess-x"), buildRequest("sess-x").memory);

    const passed = composeContext.mock.calls[0][0] as { workspaceId?: string };
    expect(passed.workspaceId).toBeDefined();
    expect(passed.workspaceId).toBe("default");
  });
});

describe("composeChatCompletionMemoryContext Citadel Ward refusal", () => {
  it("drops memory context instead of failing the turn when a ward refuses the distiller dispatch", async () => {
    const wardRejection = new LlmDispatchGuardRejectedError(
      new PolicyViolationError({
        message: "A Citadel Ward requires this chat to stay on a local model.",
        details: { reason: "citadel_ward_route_local_unavailable", citadelId: "citadel-ops" },
      }),
    );
    const composeContext = vi.fn(async () => {
      throw wardRejection;
    });
    const host = buildHost({ composeContext, resolveWorkspaceId: () => "workspace-a" });
    const request = buildRequest("session-a");
    await expect(composeChatCompletionMemoryContext(host, request, request.memory)).resolves.toBeUndefined();
  });

  it("still fails closed on a non-ward dispatch authority rejection", async () => {
    const rejection = new LlmDispatchGuardRejectedError(new Error("budget exhausted"));
    const composeContext = vi.fn(async () => {
      throw rejection;
    });
    const host = buildHost({ composeContext, resolveWorkspaceId: () => "workspace-a" });
    const request = buildRequest("session-a");
    await expect(composeChatCompletionMemoryContext(host, request, request.memory)).rejects.toBe(rejection);
  });
});
