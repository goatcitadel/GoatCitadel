import {
  attachChatProviderFallbackAuthorization,
  ChatProviderFallbackTargetSkip,
  issueChatProviderFallbackAuthorization,
  markChatProviderFallbackRequired,
} from "./chat-provider-fallback-authority.js";
import { describe, expect, it, vi } from "vitest";
import {
  PolicyViolationError,
  type ChatCompletionRequest,
  type ModelUsageAttributionContext,
} from "@goatcitadel/contracts";
import { ModelUsageDispatchPersistenceError, ModelUsageDispatchUncertainError } from "@goatcitadel/gateway-core";
import { ChatTurnCancelledError } from "./chat-turn-helpers.js";
import { ClaudeCliError } from "./claude-code-cli-process.js";
import { bindChatExplicitContextValidator } from "./chat-explicit-context-authority.js";
import { markChatVisibleAnswerCap, resolveAnthropicOutputTokenCap } from "./anthropic-reasoning-budget.js";
import { estimateLocalChatInput } from "./chat-agent-prompt-budget-receipt.js";
import {
  estimateReplyRoom,
  isOpenEndedReply,
  isProgressOnlyFrame,
  markOpenEndedReply,
  markProgressOnlyFrame,
} from "./chat-open-ended-reply.js";
import { claudeCliUserMessage } from "./claude-code-cli-output.js";
import { CHAT_COMPLETION_TRANSIENT_RETRY_LIMIT } from "./llm-completion-helpers.js";
import { createChatCompletion, createChatCompletionStream, type LlmCompletionHost } from "./llm-completion-service.js";
import { preferredEffort } from "./llm-preferred-effort.js";
import { preferredTemperature } from "./llm-preferred-temperature.js";
import {
  createGovernedChatCompletion,
  createGovernedChatCompletionStream,
  type GovernedLlmCompletionHost,
} from "./governed-llm-completion-service.js";
import {
  LlmDispatchGuardScope,
  LlmDispatchGuardRejectedError,
  type LlmDispatchGuardInput,
} from "./llm-dispatch-guard.js";
import { FAKE_ANTHROPIC_MODEL, startFakeAnthropicApi } from "../test/fake-anthropic-api.js";

vi.mock("node:sqlite", () => ({
  DatabaseSync: class DatabaseSync {},
  StatementSync: class StatementSync {},
}));

function createRequest(): ChatCompletionRequest {
  return {
    messages: [{ role: "user", content: "hello" }],
  } as ChatCompletionRequest;
}

function createHost(
  streamFactory: (request: ChatCompletionRequest) => AsyncGenerator<Record<string, unknown>>,
  fallbacks: Array<{ providerId: string; model: string }> = [{ providerId: "backup", model: "backup-model" }],
): LlmCompletionHost {
  return {
    config: {
      assistant: {
        memory: {
          enabled: false,
          qmd: {
            enabled: false,
            applyToChat: false,
          },
        },
      },
    } as never,
    memoryLifecycleService: {
      composeContext: vi.fn(),
    } as never,
    hooksService: {
      runInlineHooks: vi.fn(async () => ({ runs: [] })),
      enqueueAfterHooks: vi.fn(),
      hasMutateHook: vi.fn(() => false),
    } as never,
    llmService: {
      chatCompletions: vi.fn(),
      chatCompletionsStream: vi.fn((request: ChatCompletionRequest) => streamFactory(request)),
      getRuntimeConfig: vi.fn(() => ({
        activeProviderId: "primary",
        activeModel: "primary-model",
        providers: [
          { providerId: "primary", defaultModel: "primary-model" },
          { providerId: "backup", defaultModel: "backup-model" },
        ],
      })),
      resolveExecutionApiStyle: vi.fn((providerId: string, model: string) => `${providerId}:${model}`),
    } as never,
    resolveMemoryWorkspaceRelativeDir: vi.fn(() => "workspace"),
    resolveChatCompletionHookWorkspaceId: vi.fn(() => "workspace"),
    parseLlmModelSelectHookPatch: vi.fn(),
    parseLlmRequestHookPatch: vi.fn(),
    mergeLlmRequestHookPatch: vi.fn(),
    applyLlmRequestHookPatch: vi.fn(),
    persistContextManifestForCompletionRequest: vi.fn(),
    resolveFallbackTargets: vi.fn(() => fallbacks),
    recordDevDiagnostic: vi.fn(),
    publishRealtime: vi.fn(),
  } as unknown as LlmCompletionHost;
}

function createCompletionHost(input: {
  completion: (request: ChatCompletionRequest) => Promise<Record<string, unknown>>;
  memoryEnabled?: boolean;
  fallbacks?: Array<{ providerId: string; model: string }>;
}): LlmCompletionHost {
  const memoryContext = {
    contextId: "ctx-1",
    contextText: "Use concise answers.",
    originalTokenEstimate: 1000,
    distilledTokenEstimate: 250,
    citations: [{ title: "Memory source" }],
    quality: { status: "fresh" },
    sections: [{ title: "Relevant memory", content: "Use concise answers." }],
  };
  return {
    config: {
      assistant: {
        memory: {
          enabled: input.memoryEnabled ?? false,
          qmd: {
            enabled: input.memoryEnabled ?? false,
            applyToChat: input.memoryEnabled ?? false,
          },
        },
      },
    } as never,
    memoryLifecycleService: {
      composeContext: vi.fn(async () => memoryContext),
    } as never,
    hooksService: {
      runInlineHooks: vi.fn(async () => ({ runs: [] })),
      enqueueAfterHooks: vi.fn(),
      hasMutateHook: vi.fn(() => false),
    } as never,
    llmService: {
      chatCompletions: vi.fn(input.completion),
      chatCompletionsStream: vi.fn(),
      getRuntimeConfig: vi.fn(() => ({
        activeProviderId: "primary",
        activeModel: "primary-model",
        providers: [
          { providerId: "primary", defaultModel: "primary-model" },
          { providerId: "backup", defaultModel: "backup-model" },
        ],
      })),
      resolveExecutionApiStyle: vi.fn((providerId: string, model: string) => `${providerId}:${model}`),
    } as never,
    resolveMemoryWorkspaceRelativeDir: vi.fn(() => "workspace"),
    resolveChatCompletionHookWorkspaceId: vi.fn(() => "workspace"),
    persistContextManifestForCompletionRequest: vi.fn(),
    resolveFallbackTargets: vi.fn(() => input.fallbacks ?? [{ providerId: "backup", model: "backup-model" }]),
    recordDevDiagnostic: vi.fn(),
    publishRealtime: vi.fn(),
  } as unknown as LlmCompletionHost;
}

function authorizeTestRequest(
  host: LlmCompletionHost,
  request: ChatCompletionRequest = createRequest(),
  options?: {
    revalidate?: (request: ChatCompletionRequest) => Promise<void>;
    guard?: (input: LlmDispatchGuardInput) => Promise<void>;
    fallbacks?: Array<{ providerId: string; model: string; allowLocalToCloud: boolean }>;
  },
) {
  let currentFallback: ChatCompletionRequest | undefined;
  const revalidate = vi.fn(async (effective: ChatCompletionRequest) => {
    currentFallback = effective;
    await options?.revalidate?.(effective);
  });
  const guard = vi.fn(options?.guard ?? (async () => {}));
  const input = {
    ...request,
    providerId: "primary",
    model: "primary-model",
    memory: {
      ...request.memory,
      sessionId: request.memory?.sessionId ?? "s",
      turnId: request.memory?.turnId ?? "t",
      runId: request.memory?.runId ?? "r",
    },
  };
  const runtime = host.llmService.getRuntimeConfig();
  vi.mocked(host.llmService.getRuntimeConfig).mockReturnValue({
    ...runtime,
    providers: runtime.providers.map((provider) => ({
      ...provider,
      baseUrl: "https://" + provider.providerId + ".example.test/v1",
    })),
  });
  const dispatched = () =>
    ({ route: { providerId: currentFallback?.providerId, modelId: currentFallback?.model } }) as LlmDispatchGuardInput;
  host.llmService.runWithDispatchGuard = async (dispatchGuard, operation) => {
    await dispatchGuard(dispatched());
    return operation();
  };
  host.llmService.streamWithDispatchGuard = (dispatchGuard, operation) =>
    (async function* () {
      await dispatchGuard(dispatched());
      yield* operation();
    })() as never;
  return {
    revalidate,
    guard,
    request: attachChatProviderFallbackAuthorization(
      input,
      issueChatProviderFallbackAuthorization({
        sessionId: input.memory.sessionId,
        turnId: input.memory.turnId,
        runId: input.memory.runId,
        primary: { providerId: "primary", model: "primary-model" },
        ...(options?.fallbacks
          ? { fallbacks: options.fallbacks }
          : { fallback: { providerId: "backup", model: "backup-model" }, allowLocalToCloud: false }),
        revalidateBeforeFallback: revalidate,
        dispatchGuard: guard,
      }),
    ),
  };
}

async function collectStream(stream: AsyncGenerator<Record<string, unknown>>): Promise<{
  chunks: Array<Record<string, unknown>>;
  error: Error | undefined;
}> {
  const chunks: Array<Record<string, unknown>> = [];
  try {
    for await (const chunk of stream) {
      chunks.push(chunk);
    }
    return { chunks, error: undefined };
  } catch (error) {
    return {
      chunks,
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

describe("local Chat context at dispatch", () => {
  const limits = { contextWindow: 8_192, outputTokenLimit: 8_192, percent: 80 };
  const reply = { model: "primary-model", choices: [{ message: { role: "assistant", content: "ok" } }] };

  it("leaves room for the prompt and tool schemas without changing the caller's cap or transcript", async () => {
    const host = createCompletionHost({ completion: async () => reply });
    const resolve = vi.fn(() => limits);
    host.llmService.getLocalChatCompaction = resolve;
    const request = {
      ...createRequest(),
      model: "selected-model",
      tools: [{ type: "function", function: { name: "lookup", description: "word ".repeat(2_000) } }],
      max_tokens: 8_192,
    };
    await createChatCompletion(host, request);
    expect(resolve).toHaveBeenCalledWith("primary", "selected-model");
    const sent = vi.mocked(host.llmService.chatCompletions).mock.calls[0]![0];
    expect(sent.max_tokens).toBeGreaterThan(0);
    expect(sent.max_tokens).toBeLessThan(6_000);
    expect(sent.messages).toEqual(request.messages);
    expect(sent.tools).toEqual(request.tools);
    expect(request.max_tokens).toBe(8_192);
  });

  it("reserves room for vision input without counting image transport bytes as text", async () => {
    const host = createCompletionHost({ completion: async () => reply });
    host.llmService.getLocalChatCompaction = () => limits;
    const image = { type: "image_url", image_url: { url: "data:image/png;base64," + "a".repeat(100_000) } };
    await createChatCompletion(host, { messages: [{ role: "user", content: [image] }] });
    const sent = vi.mocked(host.llmService.chatCompletions).mock.calls[0]![0];
    expect(sent.messages[0]?.content).toEqual([image]);
    expect(sent.max_tokens).toBeGreaterThan(0);
    expect(sent.max_tokens).toBeLessThan(limits.contextWindow - 1_024);
  });

  it("sizes an open-ended stream again after a tool result, keeping the smaller requested cap", async () => {
    const host = createHost(async function* () {
      yield { model: "primary-model", choices: [{ delta: { content: "ok" } }] };
    });
    host.llmService.getLocalChatCompaction = () => limits;
    const first = markOpenEndedReply(createRequest());
    const next = markOpenEndedReply({
      messages: [...first.messages, { role: "tool" as const, content: "word ".repeat(2_000), tool_call_id: "a" }],
    });
    const run = async (request: ChatCompletionRequest) => {
      const result = await collectStream(createChatCompletionStream(host, request, { callKind: "chat_tool_loop" }));
      expect(result.error).toBeUndefined();
      return vi.mocked(host.llmService.chatCompletionsStream).mock.calls.at(-1)![0];
    };
    const initial = await run(first);
    const continued = await run(next);
    expect(isOpenEndedReply(continued)).toBe(true);
    expect(continued.max_tokens).toBeGreaterThan(0);
    expect(continued.max_tokens).toBeLessThan(initial.max_tokens! - 2_000);
    expect((await run({ ...next, max_tokens: 256 })).max_tokens).toBe(256);
  });

  it.each([false, true])("rejects an oversized prompt before dispatch or fallback (stream %s)", async (stream) => {
    const host = createCompletionHost({ completion: async () => reply });
    host.llmService.getLocalChatCompaction = () => limits;
    const request: ChatCompletionRequest = { messages: [{ role: "user", content: "word ".repeat(9_000) }] };
    if (stream) {
      const result = await collectStream(createChatCompletionStream(host, request));
      expect(result.error?.message).toMatch(/context window/);
    } else {
      await expect(createChatCompletion(host, request)).rejects.toThrow("context window");
    }
    expect(host.llmService.chatCompletions).not.toHaveBeenCalled();
    expect(host.llmService.chatCompletionsStream).not.toHaveBeenCalled();
    expect(host.resolveFallbackTargets).not.toHaveBeenCalled();
  });

  it.each([
    [22_000, false, false],
    [22_000, true, true],
    [20_000, false, true],
  ] as const)(
    "fits loopback Messages thinking in the final cap (%i words, preferred %s)",
    async (words, preferred, fits) => {
      const host = createCompletionHost({ completion: async () => reply });
      const contextWindow = 32_768;
      host.llmService.getLocalChatCompaction = () => ({ ...limits, contextWindow, outputTokenLimit: contextWindow });
      host.llmService.resolveExecutionApiStyle = () => "anthropic-messages";
      const model = "claude-sonnet-5-5";
      const request: ChatCompletionRequest = {
        model,
        max_tokens: 9000,
        messages: [{ role: "user", content: "word ".repeat(words) }],
        ...(preferred ? preferredEffort("low") : {}),
      };
      if (!fits) {
        await expect(createChatCompletion(host, request)).rejects.toThrow("context window");
        expect(host.llmService.chatCompletions).not.toHaveBeenCalled();
        expect(host.resolveFallbackTargets).not.toHaveBeenCalled();
        return;
      }
      await createChatCompletion(host, request);
      const sent = vi.mocked(host.llmService.chatCompletions).mock.calls[0]![0];
      const room = estimateReplyRoom(contextWindow, estimateLocalChatInput(sent));
      expect(resolveAnthropicOutputTokenCap(sent, model)).toBe(preferred ? room : 9000);
      expect(request.max_tokens).toBe(9000);
    },
  );

  it("checks the input even when a loopback Messages adapter owns the thinking allowance", async () => {
    const host = createCompletionHost({ completion: async () => reply });
    host.llmService.getLocalChatCompaction = () => limits;
    host.llmService.resolveExecutionApiStyle = () => "anthropic-messages";
    const request = markOpenEndedReply({ messages: [{ role: "user", content: "word ".repeat(9000) }] });
    await expect(createChatCompletion(host, request)).rejects.toThrow("context window");
    expect(host.llmService.chatCompletions).not.toHaveBeenCalled();
  });

  it("sizes only the local backup, preserving the primary cap and unrelated calls", async () => {
    const host = createCompletionHost({
      completion: async (request) => {
        if (request.providerId !== "backup") throw new Error("primary hard fail");
        return { ...reply, model: "backup-model" };
      },
    });
    host.llmService.getLocalChatCompaction = (providerId, model) =>
      providerId === "backup" && model === "backup-model" ? { ...limits, outputTokenLimit: 512 } : undefined;
    const request = { ...createRequest(), max_tokens: 4_096 };
    await createChatCompletion(host, request);
    await createChatCompletion(
      host,
      { ...request, providerId: "backup", model: "backup-model" },
      { callKind: "utility" },
    );
    const calls = vi.mocked(host.llmService.chatCompletions).mock.calls;
    expect(calls.map(([sent]) => sent.max_tokens)).toEqual([4_096, 512, 4_096]);
  });
});

describe("governed canonical completion pipeline", () => {
  const dispatch: LlmDispatchGuardInput = {
    usageEventId: "main",
    attribution: {},
    transportAttemptIndex: 0,
    route: {
      providerId: "primary",
      modelId: "primary-model",
      apiStyle: "openai-chat-completions",
      credential: { credentialType: "api_key", usagePool: "standard", credentialSource: "keychain" },
    },
  };
  function govern(host: LlmCompletionHost, scope: LlmDispatchGuardScope): GovernedLlmCompletionHost {
    return {
      ...host,
      llmService: {
        ...host.llmService,
        runWithDispatchGuard: scope.run.bind(scope),
        streamWithDispatchGuard: scope.stream.bind(scope),
      },
    };
  }

  it("retains the canonical memory and hook pipeline inside model dispatch authority", async () => {
    const scope = new LlmDispatchGuardScope();
    const stages: string[] = [];
    const host = createCompletionHost({
      memoryEnabled: true,
      fallbacks: [],
      completion: async (request) => {
        await scope.get()!(dispatch);
        expect(request.messages.some((message) => String(message.content).includes("Use concise answers."))).toBe(true);
        return { choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }], usage: {} };
      },
    });
    const memory = await host.memoryLifecycleService.composeContext({} as never);
    vi.mocked(host.memoryLifecycleService.composeContext).mockImplementation(async () => {
      await scope.get()!({ ...dispatch, usageEventId: "memory-utility" });
      return memory;
    });
    vi.mocked(host.hooksService.runInlineHooks).mockImplementation(async (request) => {
      if (request.trigger === "llm.request.before") await scope.get()!({ ...dispatch, usageEventId: "hook-utility" });
      return { runs: [] } as never;
    });
    const response = await createGovernedChatCompletion(
      govern(host, scope),
      {
        ...createRequest(),
        providerId: "primary",
        model: "primary-model",
        memory: { enabled: true, sessionId: "session" },
      },
      {},
      async ({ usageEventId }) => {
        stages.push(usageEventId);
      },
    );
    expect(response.choices[0]?.message.content).toBe("done");
    expect(stages).toEqual(["memory-utility", "hook-utility", "main"]);
    expect(scope.get()).toBeUndefined();
  });

  it("keeps parent authority through deferred preparation and provider iteration", async () => {
    const scope = new LlmDispatchGuardScope();
    const stages: string[] = [];
    const host = createHost(async function* () {
      await scope.get()!(dispatch);
      yield { choices: [{ delta: { content: "done" }, finish_reason: "stop" }] };
    }, []);
    vi.mocked(host.hooksService.runInlineHooks).mockImplementation(async (request) => {
      if (request.trigger === "gateway.dispatch.before") await scope.get()!({ ...dispatch, usageEventId: "hook" });
      return { runs: [] } as never;
    });
    const stream = await scope.run(
      async ({ usageEventId }) => {
        stages.push(`parent:${usageEventId}`);
      },
      async () =>
        createGovernedChatCompletionStream(govern(host, scope), createRequest(), {}, async ({ usageEventId }) => {
          stages.push(`child:${usageEventId}`);
        }),
    );
    expect(host.hooksService.runInlineHooks).not.toHaveBeenCalled();
    const result = await collectStream(stream);
    expect(result.error).toBeUndefined();
    expect(stages).toEqual(["parent:hook", "child:hook", "parent:main", "child:main"]);
    expect(scope.get()).toBeUndefined();
  });
});

describe("execution authority rejection", () => {
  it.each(["stream", "completion"] as const)("stops %s without protocol retry or provider fallback", async (kind) => {
    const error = new LlmDispatchGuardRejectedError(
      new Error("policy service unavailable (503): invalid tool_call_id; request timeout"),
    );
    const host =
      kind === "stream"
        ? createHost(async function* () {
            yield await Promise.reject(error);
          })
        : createCompletionHost({
            completion: async () => {
              throw error;
            },
          });
    if (kind === "stream") {
      const result = await collectStream(await createChatCompletionStream(host, createRequest()));
      expect(result.error).toBe(error);
      expect(host.llmService.chatCompletionsStream).toHaveBeenCalledOnce();
    } else {
      await expect(createChatCompletion(host, createRequest())).rejects.toBe(error);
      expect(host.llmService.chatCompletions).toHaveBeenCalledOnce();
    }
    expect(host.resolveFallbackTargets).not.toHaveBeenCalled();
  });
});

describe("citadel ward dispatch rejection", () => {
  it.each(["stream", "completion"] as const)(
    "surfaces the ward reason code on the %s failure diagnostic",
    async (kind) => {
      const error = new LlmDispatchGuardRejectedError(
        new PolicyViolationError({
          message: "A Citadel Ward requires this chat to stay on a local model.",
          details: { reason: "citadel_ward_route_local_unavailable", citadelId: "citadel-ops" },
        }),
      );
      const host =
        kind === "stream"
          ? createHost(async function* () {
              yield await Promise.reject(error);
            })
          : createCompletionHost({
              completion: async () => {
                throw error;
              },
            });
      if (kind === "stream") {
        const result = await collectStream(await createChatCompletionStream(host, createRequest()));
        expect(result.error).toBe(error);
      } else {
        await expect(createChatCompletion(host, createRequest())).rejects.toBe(error);
      }
      expect(host.recordDevDiagnostic).toHaveBeenCalledWith(
        expect.objectContaining({
          event: kind === "stream" ? "chat.completion_stream.failed" : "chat.completion.failed",
          context: expect.objectContaining({
            failureClass: "authority_denied",
            wardReasonCode: "citadel_ward_route_local_unavailable",
          }),
        }),
      );
    },
  );
});

describe("completion deadline includes preparation", () => {
  it.each([false, true])("reads completion readiness inside the async status scope (stream %s)", async (stream) => {
    const host = createHost(async function* () {
      yield { choices: [{ delta: { content: "answer" } }] };
    }, []);
    vi.mocked(host.llmService.chatCompletions).mockResolvedValue({
      model: "model",
      choices: [{ index: 0, message: { role: "assistant", content: "answer" } }],
    });
    const readConfig = host.llmService.getRuntimeConfig;
    const snapshot = vi.fn(async (read: () => unknown) => {
      expect(readConfig).not.toHaveBeenCalled();
      const value = read();
      expect(readConfig).toHaveBeenCalledOnce();
      return value;
    });
    Object.assign(host.llmService, { withPublicCodexStatusSnapshot: snapshot });
    if (stream) expect((await collectStream(createChatCompletionStream(host, createRequest()))).error).toBeUndefined();
    else await createChatCompletion(host, createRequest());
    expect(snapshot).toHaveBeenCalledOnce();
  });

  it.each([false, true])("keeps context and hooks inside the original deadline (stream %s)", async (stream) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    const host = createHost(async function* (request) {
      expect(request.timeoutMs).toBe(200);
      yield { choices: [{ delta: { content: "answer" } }] };
    }, []);
    vi.mocked(host.llmService.chatCompletions).mockImplementation(async (request) => {
      expect(request.timeoutMs).toBe(200);
      return { model: "model", choices: [{ index: 0, message: { role: "assistant", content: "answer" } }] };
    });
    vi.mocked(host.persistContextManifestForCompletionRequest).mockImplementation(async () => {
      clock.mockReturnValue(1800);
    });
    try {
      const request = { ...createRequest(), timeoutMs: 1000 };
      if (stream) expect((await collectStream(createChatCompletionStream(host, request))).error).toBeUndefined();
      else await createChatCompletion(host, request);
      expect(stream ? host.llmService.chatCompletionsStream : host.llmService.chatCompletions).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
    }
  });
  it.each([false, true])("does not dispatch when preparation consumed the budget (stream %s)", async (stream) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    const host = createHost(async function* () {
      yield { choices: [] };
    }, []);
    vi.mocked(host.persistContextManifestForCompletionRequest).mockImplementation(async () => {
      clock.mockReturnValue(2000);
    });
    try {
      const request = { ...createRequest(), timeoutMs: 1000 };
      if (stream)
        expect((await collectStream(createChatCompletionStream(host, request))).error?.message).toMatch(/timed out/);
      else await expect(createChatCompletion(host, request)).rejects.toThrow(/timed out/);
      expect(host.llmService.chatCompletionsStream).not.toHaveBeenCalled();
      expect(host.llmService.chatCompletions).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });
});

describe("createChatCompletionStream", () => {
  it.each(["ModelUsageDispatchUncertainError", "ModelUsageSettlementError", "ModelUsageDispatchPersistenceError"])(
    "never retries or falls back after canonical usage persistence fails (%s)",
    async (errorName) => {
      const settlementError = new Error("canonical settlement failed after tool call timeout 503");
      settlementError.name = errorName;
      let calls = 0;
      const host = createHost(async function* () {
        calls += 1;
        const unreachableChunks: Record<string, unknown>[] = [];
        yield* unreachableChunks;
        throw settlementError;
      });

      const result = await collectStream(createChatCompletionStream(host, createRequest()));

      expect(calls).toBe(1);
      expect(result.chunks).toEqual([]);
      expect(result.error).toBe(settlementError);
    },
  );

  it("never retries or falls back after accepted lease renewal persistence fails", async () => {
    const renewalError = new ModelUsageDispatchPersistenceError(
      "usage-renewal-fault",
      "renew_accepted_lease",
      new Error("accepted lease renewal write failed"),
    );
    let calls = 0;
    const host = createHost(async function* () {
      calls += 1;
      const unreachableChunks: Record<string, unknown>[] = [];
      yield* unreachableChunks;
      throw renewalError;
    });

    const result = await collectStream(createChatCompletionStream(host, createRequest()));

    expect(calls).toBe(1);
    expect(result.chunks).toEqual([]);
    expect(result.error).toBe(renewalError);
    expect(host.resolveFallbackTargets).not.toHaveBeenCalled();
  });

  it("does not retry a tool-protocol failure after partial output was already emitted", async () => {
    const calls: string[] = [];
    const host = createHost(async function* (request) {
      calls.push(`${request.providerId ?? "primary"}:${request.model ?? "primary-model"}`);
      yield {
        choices: [{ delta: { content: "hello " } }],
      };
      throw new Error("invalid_request_error: tool_calls payload invalid");
    });

    const result = await collectStream(createChatCompletionStream(host, createRequest()));

    expect(calls.every((call) => call === "primary:primary-model")).toBe(true);
    expect(calls).not.toContain("backup:backup-model");
    expect(result.chunks).toEqual([
      {
        choices: [{ delta: { content: "hello " } }],
      },
    ]);
    expect(result.error?.message).toContain("invalid_request_error");
  });

  it("does not start a fallback provider stream after a partial primary stream failure", async () => {
    const calls: string[] = [];
    const host = createHost(async function* (request) {
      const providerId = request.providerId ?? "primary";
      const model = request.model ?? (providerId === "primary" ? "primary-model" : "backup-model");
      calls.push(`${providerId}:${model}`);
      yield {
        choices: [{ delta: { content: providerId === "primary" ? "primary " : "fallback " } }],
      };
      throw new Error("fetch failed");
    });

    const result = await collectStream(createChatCompletionStream(host, createRequest()));

    expect(calls.every((call) => call === "primary:primary-model")).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls).not.toContain("backup:backup-model");
    expect(result.chunks).toEqual([
      {
        choices: [{ delta: { content: "primary " } }],
      },
    ]);
    expect(result.error?.message).toContain("fetch failed");
  });

  it("retries an exact provider server_error before output and then streams successfully", async () => {
    let calls = 0;
    const host = createHost(async function* () {
      calls += 1;
      if (calls === 1) {
        throw Object.assign(new Error("responses stream failed: server_error - temporary provider failure"), {
          providerFailure: { code: "server_error", message: "temporary provider failure" },
        });
      }
      yield { choices: [{ delta: { content: "recovered" } }] };
    }, []);

    const result = await collectStream(
      createChatCompletionStream(host, {
        ...createRequest(),
        memory: {
          enabled: false,
          sessionId: "session-server-error",
          turnId: "turn-server-error",
          runId: "run-server-error",
        },
      }),
    );

    expect(calls).toBe(2);
    expect(result.error).toBeUndefined();
    expect(result.chunks[0]).toEqual({ choices: [{ delta: { content: "recovered" } }] });
    const attemptEvents = vi.mocked(host.recordDevDiagnostic).mock.calls.map(([event]) => event);
    expect(
      attemptEvents
        .filter((event) => event.event === "chat.completion_stream.provider_attempt.start")
        .map((event) => event.context?.attempt),
    ).toEqual([1, 2]);
    expect(
      attemptEvents
        .filter((event) => event.event === "chat.completion_stream.provider_attempt.first_chunk")
        .map((event) => event.context?.attempt),
    ).toEqual([2]);
    expect(host.recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "chat.completion_stream.attempt_failed",
        context: expect.objectContaining({
          emittedOutput: false,
          failureClass: "transient",
          sessionId: "session-server-error",
          turnId: "turn-server-error",
          durableRunId: "run-server-error",
        }),
      }),
    );
  });

  it("does not dispatch a transient retry after the operator cancels during pre-output backoff", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const cancellation = new ChatTurnCancelledError("turn-cancelled", "Chat turn cancelled by operator.");
      let calls = 0;
      const host = createHost(async function* () {
        calls += 1;
        if (calls > 1) {
          yield { choices: [{ delta: { content: "must not dispatch" } }] };
          return;
        }
        throw Object.assign(new Error("responses stream failed: server_error - temporary provider failure"), {
          providerFailure: { code: "server_error", message: "temporary provider failure" },
        });
      }, []);

      const resultPromise = collectStream(
        createChatCompletionStream(host, {
          ...createRequest(),
          signal: controller.signal,
          memory: {
            enabled: false,
            sessionId: "session-cancelled",
            turnId: "turn-cancelled",
            runId: "run-cancelled",
          },
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(1);

      controller.abort(cancellation);
      await vi.runAllTimersAsync();
      const result = await resultPromise;

      expect(calls).toBe(1);
      expect(result.chunks).toEqual([]);
      expect(result.error).toBe(cancellation);
      expect(host.resolveFallbackTargets).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("suppresses every secondary dispatch when 4551ms cannot fund backoff plus the minimum window", async () => {
    let calls = 0;
    const failure = Object.assign(new Error("responses stream failed: server_error - temporary provider failure"), {
      providerFailure: { code: "server_error", message: "temporary provider failure" },
    });
    const host = createHost(async function* () {
      calls += 1;
      yield* [];
      throw failure;
    });

    const result = await collectStream(
      createChatCompletionStream(host, {
        ...createRequest(),
        timeoutMs: 4_551,
        memory: {
          enabled: false,
          sessionId: "session-near-expiry",
          turnId: "turn-near-expiry",
          runId: "run-near-expiry",
        },
      }),
    );

    expect(calls).toBe(1);
    expect(result.error).toBe(failure);
    expect(host.resolveFallbackTargets).not.toHaveBeenCalled();
    expect(host.recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "chat.completion_stream.failed",
        context: expect.objectContaining({
          emittedOutput: false,
          failureClass: "transient",
          remainingBudgetMs: expect.any(Number),
          sessionId: "session-near-expiry",
          turnId: "turn-near-expiry",
          durableRunId: "run-near-expiry",
        }),
      }),
    );
  });

  it("emits lifecycle hook events around streaming prompt build, request, and completion", async () => {
    const host = createHost(async function* () {
      yield {
        choices: [{ delta: { content: "hello" } }],
      };
    });

    const result = await collectStream(createChatCompletionStream(host, createRequest()));

    expect(result.error).toBeUndefined();
    expect(host.hooksService.runInlineHooks).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: "before_prompt_build",
        payload: expect.objectContaining({
          messageCount: 1,
        }),
      }),
    );
    expect(host.hooksService.runInlineHooks).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: "llm_input",
        payload: expect.objectContaining({
          messageCount: 1,
          toolCount: 0,
          stream: true,
        }),
      }),
    );
    expect(host.hooksService.enqueueAfterHooks).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: "llm_output",
        payload: expect.objectContaining({
          fallbackUsed: false,
          stream: true,
        }),
      }),
    );
    expect(host.recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "chat.completion_stream.start",
        runtimeKind: "model.call",
        runtimeStatus: "started",
      }),
    );
    expect(host.recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "chat.completion_stream.complete",
        runtimeKind: "model.call",
        runtimeStatus: "completed",
      }),
    );
  });

  it("separates preparation time from attempt latency and records only the first chunk", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    const host = createHost(async function* () {
      clock.mockReturnValue(1800);
      yield { choices: [{ delta: { role: "assistant" } }] };
      clock.mockReturnValue(2000);
      yield { choices: [{ delta: { content: "hello" } }] };
    });
    vi.mocked(host.persistContextManifestForCompletionRequest).mockImplementation(async () => {
      expect(host.llmService.chatCompletionsStream).not.toHaveBeenCalled();
      expect(
        vi
          .mocked(host.recordDevDiagnostic)
          .mock.calls.some(([event]) => event.event === "chat.completion_stream.provider_attempt.start"),
      ).toBe(false);
      clock.mockReturnValue(1500);
    });
    try {
      const result = await collectStream(createChatCompletionStream(host, createRequest()));
      expect(result.error).toBeUndefined();
      expect(host.recordDevDiagnostic).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "chat.completion_stream.start",
          context: expect.objectContaining({ timingBoundary: "preparation_start" }),
        }),
      );
      expect(host.recordDevDiagnostic).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "chat.completion_stream.provider_attempt.start",
          context: expect.objectContaining({ attempt: 1, elapsedSinceCompletionStartMs: 500 }),
        }),
      );
      const chunks = vi
        .mocked(host.recordDevDiagnostic)
        .mock.calls.filter(([event]) => event.event === "chat.completion_stream.provider_attempt.first_chunk");
      expect(chunks).toHaveLength(1);
      expect(chunks[0]?.[0].context).toMatchObject({ attempt: 1, elapsedSinceAttemptStartMs: 300 });
      const useful = vi
        .mocked(host.recordDevDiagnostic)
        .mock.calls.filter(([event]) => event.event === "chat.completion_stream.provider_attempt.first_useful_output");
      expect(useful).toHaveLength(1);
      expect(useful[0]?.[0].context).toMatchObject({ attempt: 1, outputKind: "text", elapsedSinceAttemptStartMs: 500 });
    } finally {
      clock.mockRestore();
    }
  });

  it("streams from a fallback provider when the primary fails before emitting output", async () => {
    const calls: string[] = [];
    const host = createHost(async function* (request) {
      const providerId = request.providerId ?? "primary";
      const model = request.model ?? (providerId === "primary" ? "primary-model" : "backup-model");
      calls.push(`${providerId}:${model}`);
      if (providerId !== "backup") {
        throw new Error("primary hard fail");
      }
      yield {
        choices: [{ delta: { content: "fallback stream" } }],
      };
    });

    const result = await collectStream(createChatCompletionStream(host, createRequest()));

    expect(result.error).toBeUndefined();
    expect(calls).toContain("backup:backup-model");
    expect(host.recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "chat.completion_stream.provider_attempt.start",
        providerId: "backup",
        modelId: "backup-model",
        context: expect.objectContaining({ fallback: true, attempt: 2 }),
      }),
    );
    expect(result.chunks).toEqual([
      {
        choices: [{ delta: { content: "fallback stream" } }],
      },
      expect.objectContaining({
        routing: expect.objectContaining({
          fallbackUsed: true,
          fallbackProviderId: "backup",
          fallbackModel: "backup-model",
          fallbackReason: "primary failed (primary hard fail)",
          effectiveProviderId: "backup",
        }),
      }),
    ]);
    expect(host.recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "chat.completion_stream.attempt_failed",
        runtimeStatus: "degraded",
      }),
    );
    expect(host.publishRealtime).toHaveBeenCalledWith(
      "system",
      "llm",
      expect.objectContaining({
        type: "chat_completion_stream",
        fallbackUsed: true,
        fallbackProviderId: "backup",
      }),
    );
  });

  it("records the provider-returned model for a primary stream", async () => {
    const host = createHost(async function* () {
      yield {
        model: "primary-model-actual",
        choices: [{ delta: { content: "primary stream" } }],
      };
    });

    const result = await collectStream(createChatCompletionStream(host, createRequest()));

    expect(result.error).toBeUndefined();
    expect(result.chunks.at(-1)).toEqual(
      expect.objectContaining({
        routing: expect.objectContaining({
          effectiveProviderId: "primary",
          effectiveModel: "primary-model-actual",
        }),
      }),
    );
    expect(host.llmService.resolveExecutionApiStyle).toHaveBeenLastCalledWith("primary", "primary-model");
  });

  it("sizes a streamed Chat answer cap above the thinking budget for an Anthropic Messages target", async () => {
    const host = createHost(async function* () {
      yield { model: "claude-sonnet-4-6", choices: [{ delta: { content: "ok" } }] };
    }, []);
    vi.mocked(host.llmService.resolveExecutionApiStyle).mockReturnValue("anthropic-messages");
    const result = await collectStream(
      createChatCompletionStream(host, {
        ...createRequest(),
        providerId: "primary",
        model: "claude-sonnet-4-6",
        max_tokens: 300,
        reasoning: { effort: "low" },
      }),
    );
    expect(result.error).toBeUndefined();
    expect(vi.mocked(host.llmService.chatCompletionsStream).mock.calls[0]?.[0]?.max_tokens).toBe(1_324);
  });

  it("leaves an open-ended reply room for the most thinking when the model's own limit is not known", async () => {
    const host = createHost(async function* () {
      yield { model: "claude-sonnet-4-6", choices: [{ delta: { content: "ok" } }] };
    }, []);
    vi.mocked(host.llmService.resolveExecutionApiStyle).mockReturnValue("anthropic-messages");
    const request = {
      ...createRequest(),
      providerId: "primary",
      model: "claude-sonnet-4-5",
      reasoning: { effort: "max" as const },
    };
    await collectStream(createChatCompletionStream(host, markOpenEndedReply(request)));
    expect(vi.mocked(host.llmService.chatCompletionsStream).mock.calls[0]?.[0]?.max_tokens).toBeGreaterThan(32_768);
  });

  it("gives an open-ended reply on an Anthropic Messages target all the model can write", async () => {
    const sentCap = async (window: number | undefined, limit: number | undefined) => {
      const host = createHost(async function* () {
        yield { model: "claude-sonnet-4-6", choices: [{ delta: { content: "ok" } }] };
      }, []);
      vi.mocked(host.llmService.resolveExecutionApiStyle).mockReturnValue("anthropic-messages");
      Object.assign(host.llmService, {
        getModelOutputTokenLimit: () => limit,
        getModelContextWindow: () => window,
      });
      const request = { ...createRequest(), providerId: "primary", model: "claude-sonnet-4-6" };
      const result = await collectStream(createChatCompletionStream(host, markOpenEndedReply(request)));
      expect(result.error).toBeUndefined();
      return vi.mocked(host.llmService.chatCompletionsStream).mock.calls[0]?.[0]?.max_tokens;
    };
    expect(await sentCap(200_000, 64_000)).toBe(64_000);
    expect(await sentCap(undefined, undefined)).toBe(32_000);
    // What the conversation leaves of the window, when that is less.
    const fitted = await sentCap(20_000, 64_000);
    expect(fitted).toBeGreaterThan(15_000);
    expect(fitted).toBeLessThan(20_000);
    const tight = await sentCap(2_048, 64_000);
    expect(tight).toBeGreaterThan(0);
    expect(tight).toBeLessThan(2_048);
  });

  it.each([
    ["high", 20_000],
    ["max", 30_000],
    ["high", 8_192],
  ] as const)("keeps an open-ended reply with %s thinking inside a window of %i tokens", async (effort, window) => {
    const host = createHost(async function* () {
      yield { choices: [{ delta: { content: "ok" } }] };
    }, []);
    vi.mocked(host.llmService.resolveExecutionApiStyle).mockReturnValue("anthropic-messages");
    Object.assign(host.llmService, {
      getModelOutputTokenLimit: () => 64_000,
      getModelContextWindow: () => window,
    });
    // About 5,000 tokens.
    const messages = [{ role: "user" as const, content: "word ".repeat(4_000) }];
    const request = { providerId: "primary", model: "claude-sonnet-4-5", messages, reasoning: { effort } };
    await collectStream(createChatCompletionStream(host, markOpenEndedReply(request)));
    const sent = vi.mocked(host.llmService.chatCompletionsStream).mock.calls[0]?.[0]?.max_tokens;
    expect(sent).toBeGreaterThan(0);
    expect(sent).toBeLessThan(window - 4_500);
  });

  it.each(["retry", "backup"])("can still use a %s when a model fails after only hidden thinking", async (recovery) => {
    let calls = 0;
    const host = createHost(async function* (request) {
      calls += 1;
      if (recovery === "retry" ? calls === 1 : request.providerId !== "backup") {
        yield markProgressOnlyFrame({ choices: [{ delta: {} }] });
        throw new Error(recovery === "retry" ? "fetch failed: ECONNRESET" : "primary hard fail");
      }
      yield { choices: [{ delta: { content: "The answer." }, finish_reason: "stop" }] };
    });
    const result = await collectStream(createChatCompletionStream(host, markOpenEndedReply(createRequest())));
    expect(result.error).toBeUndefined();
    expect(JSON.stringify(result.chunks)).toContain("The answer.");
    // Progress is for the stall watchdog only.
    expect(result.chunks.some(isProgressOnlyFrame)).toBe(false);
  });

  it("does not stop a model that thinks out of sight for longer than the stall limit", async () => {
    vi.useFakeTimers();
    try {
      const host = createHost(async function* () {
        for (let index = 0; index < 5; index += 1) {
          await new Promise((resolve) => setTimeout(resolve, 60_000));
          yield markProgressOnlyFrame({ choices: [{ delta: {} }] });
        }
        yield { choices: [{ delta: { content: "The answer." }, finish_reason: "stop" }] };
      }, []);
      const pending = collectStream(createChatCompletionStream(host, markOpenEndedReply(createRequest())));
      await vi.advanceTimersByTimeAsync(400_000);
      const result = await pending;
      expect(result.error).toBeUndefined();
      expect(JSON.stringify(result.chunks)).toContain("The answer.");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["primary", "backup"])(
    "lets an open-ended reply from the %s model go on past the time limit once it is writing",
    async (writer) => {
      vi.useFakeTimers();
      try {
        const host = createHost(async function* (request) {
          if (writer === "backup" && request.providerId !== "backup") throw new Error("primary hard fail");
          for (const content of ["one", " two", " three"]) {
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(resolve, 25_000);
              request.signal?.addEventListener("abort", () => {
                clearTimeout(timer);
                reject(request.signal?.reason as Error);
              });
            });
            yield { choices: [{ delta: { content } }] };
          }
        });
        const request = markOpenEndedReply({ ...createRequest(), timeoutMs: 40_000 });
        const pending = collectStream(createChatCompletionStream(host, request));
        await vi.advanceTimersByTimeAsync(120_000);
        const result = await pending;
        expect(result.error).toBeUndefined();
        const sent = vi.mocked(host.llmService.chatCompletionsStream).mock.calls.at(-1)?.[0];
        expect(sent?.timeoutMs).toBeGreaterThan(60 * 60_000);
        // The provider layer reads this to report hidden thinking as progress.
        expect(isOpenEndedReply(sent!)).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("still stops an open-ended reply that has written nothing by its time limit", async () => {
    vi.useFakeTimers();
    try {
      const host = createHost(async function* (request) {
        await new Promise<void>((_, reject) => {
          request.signal?.addEventListener("abort", () => reject(request.signal?.reason as Error));
        });
        yield {};
      }, []);
      const request = markOpenEndedReply({ ...createRequest(), timeoutMs: 1_000 });
      const pending = collectStream(createChatCompletionStream(host, request));
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await pending).error).toBeDefined();
      expect(host.llmService.chatCompletionsStream).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("sizes an Anthropic fallback stream's cap before its admission check", async () => {
    const caps: Array<[string, number | undefined]> = [];
    const host = createHost(async function* (request) {
      const providerId = request.providerId ?? "primary";
      caps.push([providerId, request.max_tokens]);
      if (providerId === "primary") throw new Error("primary hard fail");
      yield { model: "backup-model", choices: [{ delta: { content: "fallback stream" } }] };
    });
    vi.mocked(host.llmService.resolveExecutionApiStyle).mockImplementation((providerId?: string) =>
      providerId === "backup" ? "anthropic-messages" : "openai-chat-completions",
    );
    const result = await collectStream(
      createChatCompletionStream(host, { ...createRequest(), max_tokens: 300, reasoning: { effort: "low" } }),
    );
    expect(result.error).toBeUndefined();
    expect(caps[0]).toEqual(["primary", 300]);
    expect(caps.at(-1)).toEqual(["backup", 1_324]);
  });

  it("records the provider-returned model for a fallback stream", async () => {
    const host = createHost(async function* (request) {
      if ((request.providerId ?? "primary") === "primary") {
        throw new Error("primary hard fail");
      }
      yield {
        model: "backup-model-actual",
        choices: [{ delta: { content: "fallback stream" } }],
      };
    });

    const result = await collectStream(createChatCompletionStream(host, createRequest()));

    expect(result.error).toBeUndefined();
    expect(result.chunks.at(-1)).toEqual(
      expect.objectContaining({
        routing: expect.objectContaining({
          fallbackProviderId: "backup",
          fallbackModel: "backup-model-actual",
          effectiveProviderId: "backup",
          effectiveModel: "backup-model-actual",
        }),
      }),
    );
    expect(host.llmService.resolveExecutionApiStyle).toHaveBeenLastCalledWith("backup", "backup-model");
  });

  it("keeps Codex API-style resolution on the dispatched prefixed model while recording the returned alias", async () => {
    const host = createHost(async function* () {
      yield {
        model: "gpt-5.6",
        choices: [{ delta: { content: "codex stream" } }],
      };
    });
    host.llmService.getRuntimeConfig = vi.fn(() => ({
      activeProviderId: "openai-codex",
      activeModel: "openai-codex/gpt-5.6",
      providers: [{ providerId: "openai-codex", defaultModel: "gpt-5.5" }],
    })) as never;
    host.llmService.resolveExecutionApiStyle = vi.fn((providerId: string, model: string) => {
      if (providerId === "openai-codex" && !model.startsWith("openai-codex/")) {
        throw new Error("unprefixed future Codex alias is not locally catalogued");
      }
      return "openai-codex-responses";
    }) as never;

    const result = await collectStream(
      createChatCompletionStream(host, {
        ...createRequest(),
        providerId: "openai-codex",
        model: "openai-codex/gpt-5.6",
      }),
    );

    expect(result.error).toBeUndefined();
    expect(result.chunks.at(-1)).toEqual(
      expect.objectContaining({
        routing: expect.objectContaining({
          effectiveProviderId: "openai-codex",
          effectiveModel: "gpt-5.6",
          effectiveApiStyle: "openai-codex-responses",
        }),
      }),
    );
    expect(host.llmService.resolveExecutionApiStyle).toHaveBeenCalledWith("openai-codex", "openai-codex/gpt-5.6");
    expect(host.llmService.resolveExecutionApiStyle).not.toHaveBeenCalledWith("openai-codex", "gpt-5.6");
  });

  it("retains canonical stream event ids in the final completion envelope", async () => {
    const host = createHost(async function* () {
      yield {
        choices: [{ delta: { content: "done" } }],
        model_usage_event_id: "usage-event-1",
        model_usage_event_ids: ["usage-event-1", "usage-event-2"],
      };
    });

    const result = await collectStream(createChatCompletionStream(host, createRequest()));

    expect(result.error).toBeUndefined();
    expect(result.chunks.at(-1)).toEqual(
      expect.objectContaining({ model_usage_event_ids: ["usage-event-1", "usage-event-2"] }),
    );
  });

  it("skips same-provider stream fallback candidates", async () => {
    const calls: string[] = [];
    const host = createHost(
      async function* (request) {
        const providerId = request.providerId ?? "primary";
        const model = request.model ?? (providerId === "primary" ? "primary-model" : "backup-model");
        calls.push(`${providerId}:${model}`);
        if (providerId !== "backup") {
          throw new Error("primary unavailable");
        }
        yield {
          choices: [{ delta: { content: "backup stream" } }],
        };
      },
      [
        { providerId: "primary", model: "alternate-primary-model" },
        { providerId: "backup", model: "backup-model" },
      ],
    );

    const result = await collectStream(createChatCompletionStream(host, createRequest()));

    expect(result.error).toBeUndefined();
    expect(calls).toContain("primary:primary-model");
    expect(calls.at(-1)).toBe("backup:backup-model");
    expect(calls).not.toContain("primary:alternate-primary-model");
    expect(result.chunks.at(-1)).toEqual(
      expect.objectContaining({
        routing: expect.objectContaining({
          fallbackUsed: true,
          fallbackProviderId: "backup",
        }),
      }),
    );
  });

  it("reports final stream failure when every provider fails before output", async () => {
    const host = createHost(async function* () {
      yield* [] as Iterable<never>;
      throw new Error("all providers unavailable");
    }, []);

    const result = await collectStream(createChatCompletionStream(host, createRequest()));

    expect(result.chunks).toEqual([]);
    expect(result.error?.message).toContain("all providers unavailable");
    expect(host.recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "chat.completion_stream.failed",
        runtimeStatus: "failed",
        runtimeError: expect.objectContaining({
          message: "all providers unavailable",
        }),
      }),
    );
    expect(host.publishRealtime).not.toHaveBeenCalled();
  });

  it("reports stream retry/cooldown exhaustion explicitly for rate limits before output", async () => {
    const host = createHost(async function* () {
      yield* [] as Iterable<never>;
      throw new Error("provider failed (429): too many requests");
    }, []);

    const result = await collectStream(createChatCompletionStream(host, createRequest()));

    expect(result.chunks).toEqual([]);
    expect(result.error?.name).toBe("ProviderRetryCooldownExhaustedError");
    expect(result.error?.message).toContain("Provider retry/cooldown budget exhausted for primary/primary-model");
    expect(result.error?.message).toContain("provider failed (429): too many requests");
    expect(host.recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "chat.completion_stream.failed",
        runtimeStatus: "failed",
        runtimeError: expect.objectContaining({
          name: "ProviderRetryCooldownExhaustedError",
          retryable: false,
        }),
        context: expect.objectContaining({
          retryCooldownExhausted: true,
        }),
      }),
    );
    expect(host.publishRealtime).not.toHaveBeenCalled();
    // A burst rate limit is worth re-attempting inside the ladder.
    expect(vi.mocked(host.llmService.chatCompletionsStream)).toHaveBeenCalledTimes(
      CHAT_COMPLETION_TRANSIENT_RETRY_LIMIT,
    );
  });

  it("dispatches an exhausted provider quota exactly once instead of walking the retry ladder", async () => {
    const host = createHost(async function* () {
      yield* [] as Iterable<never>;
      throw new Error(
        'responses request failed (429 Too Many Requests): {"error":{"type":"usage_limit_reached",' +
          '"message":"The usage limit has been reached","plan_type":"pro","resets_at":1785929657,' +
          '"eligible_promo":null,"resets_in_seconds":393613}}',
      );
    }, []);

    const result = await collectStream(createChatCompletionStream(host, createRequest()));

    // The quota resets in ~4.5 days; every extra dispatch is spent against a wall.
    expect(vi.mocked(host.llmService.chatCompletionsStream)).toHaveBeenCalledTimes(1);
    expect(result.chunks).toEqual([]);
    expect(result.error?.name).toBe("ProviderRetryCooldownExhaustedError");
    expect(result.error?.message).toContain("usage_limit_reached");
    expect(host.publishRealtime).not.toHaveBeenCalled();
  });

  it("reports the fallback target when fallback stream quota is terminal", async () => {
    const host = createHost(async function* (request) {
      yield* [] as Iterable<never>;
      if ((request.providerId ?? "primary") === "primary") {
        throw new Error("primary hard fail");
      }
      throw new Error(
        'responses request failed (429 Too Many Requests): {"error":{"type":"usage_limit_reached",' +
          '"resets_in_seconds":393613}}',
      );
    });

    const result = await collectStream(createChatCompletionStream(host, createRequest()));

    expect(result.chunks).toEqual([]);
    expect(result.error?.message).toContain("Provider retry/cooldown budget exhausted for backup/backup-model");
    expect(host.recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "chat.completion_stream.failed",
        providerId: "backup",
        modelId: "backup-model",
        runtimeError: expect.objectContaining({
          name: "ProviderRetryCooldownExhaustedError",
        }),
      }),
    );
  });

  it("blocks streaming chat completion when gateway.dispatch.before intercepts", async () => {
    const host = createHost(async function* () {
      yield {
        choices: [{ delta: { content: "should-not-emit" } }],
      };
    });
    host.hooksService.runInlineHooks = vi.fn(async (options: { trigger: string }) =>
      options.trigger === "gateway.dispatch.before"
        ? { runs: [], blockedBy: { type: "block", reason: "policy: stream-blocked" } }
        : { runs: [] },
    ) as never;

    const result = await collectStream(createChatCompletionStream(host, createRequest()));

    expect(result.error?.message).toMatch(/stream-blocked/);
    expect(host.llmService.chatCompletionsStream).not.toHaveBeenCalled();
    expect(host.persistContextManifestForCompletionRequest).not.toHaveBeenCalled();
  });

  it("buffers stream and replays patched content when a mutate hook is registered", async () => {
    const host = createHost(async function* () {
      yield { choices: [{ delta: { content: "raw " } }] };
      yield { choices: [{ delta: { content: "stream " } }] };
      yield { choices: [{ delta: { content: "output" } }] };
    });
    host.hooksService.hasMutateHook = vi.fn(
      (_workspaceId: string, trigger: string) => trigger === "transform_llm_output",
    ) as never;
    host.hooksService.runInlineHooks = vi.fn(
      async (options: { trigger: string; parsePatch?: (value: Record<string, unknown>) => unknown }) => {
        if (options.trigger === "transform_llm_output") {
          const patch = options.parsePatch?.({ content: "PATCHED" });
          return { runs: [], patch };
        }
        return { runs: [] };
      },
    ) as never;

    const result = await collectStream(createChatCompletionStream(host, createRequest()));

    expect(result.error).toBeUndefined();
    const deltas = result.chunks
      .map((chunk) => {
        const choices = (chunk as { choices?: Array<{ delta?: { content?: unknown } }> }).choices;
        const delta = choices?.[0]?.delta?.content;
        return typeof delta === "string" ? delta : undefined;
      })
      .filter((value): value is string => Boolean(value));
    // In buffered mode the consumer should see ONLY the patched content, not the raw chunks.
    expect(deltas.join("")).toBe("PATCHED");
    expect(deltas).not.toContain("raw ");
    expect(deltas).not.toContain("stream ");
    expect(deltas).not.toContain("output");
  });

  it("falls through to passthrough+veto-only when no mutate hook is registered", async () => {
    const host = createHost(async function* () {
      yield { choices: [{ delta: { content: "raw " } }] };
      yield { choices: [{ delta: { content: "stream" } }] };
    });
    // hasMutateHook defaults to false in createHost — assert the contract explicitly.
    host.hooksService.hasMutateHook = vi.fn(() => false) as never;
    // The transform_llm_output hook still fires veto-only; a content patch would be ignored.
    host.hooksService.runInlineHooks = vi.fn(
      async (options: { trigger: string; parsePatch?: (value: Record<string, unknown>) => unknown }) => {
        if (options.trigger === "transform_llm_output") {
          const patch = options.parsePatch?.({ content: "SHOULD_BE_IGNORED" });
          return { runs: [], patch };
        }
        return { runs: [] };
      },
    ) as never;

    const result = await collectStream(createChatCompletionStream(host, createRequest()));

    expect(result.error).toBeUndefined();
    const deltas = result.chunks
      .map((chunk) => {
        const choices = (chunk as { choices?: Array<{ delta?: { content?: unknown } }> }).choices;
        const delta = choices?.[0]?.delta?.content;
        return typeof delta === "string" ? delta : undefined;
      })
      .filter((value): value is string => Boolean(value));
    expect(deltas.join("")).toBe("raw stream");
  });

  it("records passthrough transform vetoes as failed after emitted stream output", async () => {
    const host = createHost(async function* () {
      yield { choices: [{ delta: { content: "raw " } }] };
      yield { choices: [{ delta: { content: "stream" } }] };
    });
    host.hooksService.hasMutateHook = vi.fn(() => false) as never;
    host.hooksService.runInlineHooks = vi.fn(async (options: { trigger: string }) =>
      options.trigger === "transform_llm_output"
        ? { runs: [], blockedBy: { type: "block", reason: "policy: passthrough-veto" } }
        : { runs: [] },
    ) as never;

    const result = await collectStream(createChatCompletionStream(host, createRequest()));

    expect(result.error?.message).toMatch(/passthrough-veto/);
    const deltas = result.chunks
      .map((chunk) => {
        const choices = (chunk as { choices?: Array<{ delta?: { content?: unknown } }> }).choices;
        const delta = choices?.[0]?.delta?.content;
        return typeof delta === "string" ? delta : undefined;
      })
      .filter((value): value is string => Boolean(value));
    expect(deltas.join("")).toBe("raw stream");
    expect(host.recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "chat.completion_stream.failed_after_emit",
        runtimeStatus: "failed",
        context: expect.objectContaining({
          emittedOutput: true,
          trigger: "transform_llm_output",
        }),
      }),
    );
    expect(host.recordDevDiagnostic).not.toHaveBeenCalledWith(
      expect.objectContaining({
        event: "chat.completion_stream.complete",
      }),
    );
    expect(host.publishRealtime).not.toHaveBeenCalled();
  });

  it("buffered mode still allows intercept veto", async () => {
    const host = createHost(async function* () {
      yield { choices: [{ delta: { content: "x" } }] };
    });
    host.hooksService.hasMutateHook = vi.fn(() => true) as never;
    host.hooksService.runInlineHooks = vi.fn(async (options: { trigger: string }) =>
      options.trigger === "transform_llm_output"
        ? { runs: [], blockedBy: { type: "block", reason: "policy: stream-content-blocked" } }
        : { runs: [] },
    ) as never;

    const result = await collectStream(createChatCompletionStream(host, createRequest()));

    expect(result.error?.message).toMatch(/stream-content-blocked/);
    // In buffered mode raw chunks are withheld; the veto fires before any synthetic emission.
    const deltas = result.chunks
      .map((chunk) => {
        const choices = (chunk as { choices?: Array<{ delta?: { content?: unknown } }> }).choices;
        const delta = choices?.[0]?.delta?.content;
        return typeof delta === "string" ? delta : undefined;
      })
      .filter((value): value is string => Boolean(value));
    expect(deltas).toEqual([]);
  });
});

describe("createChatCompletion", () => {
  it("keeps Codex API-style resolution on the dispatched prefixed model while recording the returned alias", async () => {
    const host = createCompletionHost({
      completion: async () => ({
        model: "gpt-5.6",
        choices: [{ index: 0, message: { role: "assistant", content: "codex response" }, finish_reason: "stop" }],
      }),
    });
    host.llmService.getRuntimeConfig = vi.fn(() => ({
      activeProviderId: "openai-codex",
      activeModel: "openai-codex/gpt-5.6",
      providers: [{ providerId: "openai-codex", defaultModel: "gpt-5.5" }],
    })) as never;
    host.llmService.resolveExecutionApiStyle = vi.fn((providerId: string, model: string) => {
      if (providerId === "openai-codex" && !model.startsWith("openai-codex/")) {
        throw new Error("unprefixed future Codex alias is not locally catalogued");
      }
      return "openai-codex-responses";
    }) as never;

    const response = await createChatCompletion(host, {
      ...createRequest(),
      providerId: "openai-codex",
      model: "openai-codex/gpt-5.6",
    });

    expect(response).toEqual(
      expect.objectContaining({
        model: "gpt-5.6",
        routing: expect.objectContaining({
          effectiveProviderId: "openai-codex",
          effectiveModel: "gpt-5.6",
          effectiveApiStyle: "openai-codex-responses",
        }),
      }),
    );
    expect(host.llmService.resolveExecutionApiStyle).toHaveBeenCalledWith("openai-codex", "openai-codex/gpt-5.6");
    expect(host.llmService.resolveExecutionApiStyle).not.toHaveBeenCalledWith("openai-codex", "gpt-5.6");
  });

  it.each(["ModelUsageDispatchUncertainError", "ModelUsageSettlementError", "ModelUsageDispatchPersistenceError"])(
    "never retries or falls back after canonical usage persistence fails (%s)",
    async (errorName) => {
      const settlementError = new Error("canonical settlement failed after tool call timeout 503");
      settlementError.name = errorName;
      const completion = vi.fn(async () => {
        throw settlementError;
      });
      const host = createCompletionHost({ completion });

      await expect(createChatCompletion(host, createRequest())).rejects.toBe(settlementError);
      expect(completion).toHaveBeenCalledTimes(1);
    },
  );

  it("does not retry or fall back when a second stable-generation invocation collides with canonical dispatch identity", async () => {
    const duplicate = new ModelUsageDispatchUncertainError(
      "Provider dispatch identity already exists (succeeded); advance dispatchGeneration before re-dispatch",
      { eventId: "usage-existing-generation" },
    );
    const completion = vi
      .fn()
      .mockResolvedValueOnce({
        model: "primary-model",
        choices: [{ index: 0, message: { role: "assistant", content: "first result" }, finish_reason: "stop" }],
      })
      .mockRejectedValueOnce(duplicate);
    const host = createCompletionHost({ completion });
    const stableAttribution = {
      operationId: "stable-operation",
      dispatchGeneration: "stable-operation:generation-1",
    };

    await createChatCompletion(host, createRequest(), stableAttribution);
    await expect(createChatCompletion(host, createRequest(), stableAttribution)).rejects.toBe(duplicate);

    expect(completion).toHaveBeenCalledTimes(2);
    expect(host.resolveFallbackTargets).not.toHaveBeenCalled();
  });

  it("uses one logical operation and explicit repair/fallback ordinals for every provider call", async () => {
    const host = createCompletionHost({
      completion: async () => ({
        model: "unused",
        choices: [{ index: 0, message: { role: "assistant", content: "unused" }, finish_reason: "stop" }],
      }),
    });
    const attributions: ModelUsageAttributionContext[] = [];
    host.llmService.chatCompletions = vi.fn(
      async (request: ChatCompletionRequest, attribution: ModelUsageAttributionContext) => {
        attributions.push(attribution);
        const providerId = request.providerId ?? "primary";
        if (providerId === "primary") throw new Error("primary hard fail");
        return {
          model: request.model ?? "backup-model",
          choices: [{ index: 0, message: { role: "assistant", content: "fallback" }, finish_reason: "stop" }],
          modelUsageEventIds: ["usage-fallback"],
        };
      },
    ) as never;
    const request = {
      ...createRequest(),
      reasoning: { effort: "high" as const },
      memory: { sessionId: "session-1", turnId: "turn-1", runId: "durable-1", taskId: "task-1" },
    };

    const authorized = authorizeTestRequest(host, request);
    const response = await createChatCompletion(host, authorized.request, {
      operationId: "operation-1",
      dispatchGeneration: "generation-1",
      workspaceId: "workspace-trusted",
    });

    expect(response.modelUsageEventIds).toEqual(["usage-fallback"]);
    expect(attributions).toHaveLength(2);
    expect(attributions.map((item) => item.operationId)).toEqual(Array(2).fill("operation-1"));
    expect(attributions.map((item) => item.dispatchGeneration)).toEqual(Array(2).fill("generation-1"));
    expect(attributions.map((item) => item.attemptIndex)).toEqual([0, 1]);
    expect(attributions.map((item) => item.repairIndex)).toEqual([0, 0]);
    expect(attributions.map((item) => item.fallbackIndex)).toEqual([0, 1]);
    expect(attributions.map((item) => item.callKind)).toEqual(["chat_initial", "chat_fallback"]);
    expect(attributions.every((item) => item.requestedProviderId === "primary")).toBe(true);
    expect(attributions.every((item) => item.requestedModelId === "primary-model")).toBe(true);
    expect(attributions.every((item) => item.reasoningDisposition === "honored")).toBe(true);
    expect(attributions.every((item) => item.reasoningReasonCode === "requested_reasoning_preserved")).toBe(true);
    expect(attributions.every((item) => item.workspaceId === "workspace-trusted")).toBe(true);
    expect(attributions.every((item) => item.sessionId === "session-1")).toBe(true);
  });

  it("lets Claude refuse only a temperature that GoatCitadel did not pick itself", async () => {
    const claude = await startFakeAnthropicApi("ok");
    try {
      const host = {
        ...createCompletionHost({ fallbacks: [], completion: async () => ({}) }),
        llmService: claude.llm,
      } as LlmCompletionHost;
      const request = { ...createRequest(), providerId: "anthropic", model: FAKE_ANTHROPIC_MODEL, max_tokens: 500 };

      await createChatCompletion(host, { ...request, ...preferredTemperature(0.1) });
      expect(claude.requests).toHaveLength(1);

      await expect(createChatCompletion(host, { ...request, temperature: 0.1 })).rejects.toThrow(
        "does not support explicit temperature",
      );
      expect(claude.requests).toHaveLength(1);
    } finally {
      await claude.close();
    }
  });

  it.each([
    ["chosen", { reasoning: { effort: "high" as const } }],
    ["left to the model", {}],
  ])(
    "keeps an open-ended reply inside the window through the Anthropic adapter with thinking %s",
    async (_name, effort) => {
      const claude = await startFakeAnthropicApi("ok");
      try {
        const backup = {
          model: "backup-model",
          choices: [{ index: 0, message: { role: "assistant", content: "backup" } }],
        };
        const send = claude.llm.chatCompletions.bind(claude.llm);
        vi.spyOn(claude.llm, "chatCompletions").mockImplementation(async (request, ...rest) =>
          request.providerId === "backup" ? (backup as never) : send(request, ...rest),
        );
        vi.spyOn(claude.llm, "resolveExecutionApiStyle").mockImplementation((providerId) =>
          providerId === "backup" ? "openai-chat-completions" : "anthropic-messages",
        );
        const window = vi.spyOn(claude.llm, "getModelContextWindow");
        const ask = (fallbacks: Array<{ providerId: string; model: string }>) =>
          createChatCompletion(
            {
              ...createCompletionHost({ fallbacks, completion: async () => ({}) }),
              llmService: claude.llm,
            } as LlmCompletionHost,
            markOpenEndedReply({
              // A call that names its provider takes no backup unless Chat admitted one.
              ...(fallbacks.length ? {} : { providerId: "anthropic", model: FAKE_ANTHROPIC_MODEL }),
              // About 5,000 tokens.
              messages: [{ role: "user" as const, content: "word ".repeat(4_000) }],
              ...effort,
            }),
          );

        window.mockReturnValue(14_000);
        await ask([]);
        const sent = claude.requests[0]!.max_tokens;
        expect(sent).toBeGreaterThan(8_192);
        expect(sent).toBeLessThan(14_000 - 4_500);

        // Thinking alone does not fit here: nothing is sent, and a backup model can answer.
        window.mockReturnValue(8_192);
        await expect(ask([])).rejects.toThrow("thinking budget");
        expect(await ask([{ providerId: "backup", model: "backup-model" }])).toMatchObject({ choices: backup.choices });
        expect(claude.requests).toHaveLength(1);
      } finally {
        await claude.close();
      }
    },
  );

  it("adds the room to think only once when GoatCitadel prefers an effort", async () => {
    const claude = await startFakeAnthropicApi("ok");
    try {
      const host = {
        ...createCompletionHost({ fallbacks: [], completion: async () => ({}) }),
        llmService: claude.llm,
      } as LlmCompletionHost;
      await createChatCompletion(host, {
        ...createRequest(),
        providerId: "anthropic",
        model: FAKE_ANTHROPIC_MODEL,
        ...preferredEffort("low"),
        max_tokens: 1_200,
      });
      expect(claude.requests).toMatchObject([{ max_tokens: 2_224, output_config: { effort: "low" } }]);
    } finally {
      await claude.close();
    }
  });

  it("sizes a Chat answer cap above the thinking budget for an Anthropic Messages target", async () => {
    const host = createCompletionHost({
      fallbacks: [],
      completion: async () => ({
        model: "claude-sonnet-4-6",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      }),
    });
    vi.mocked(host.llmService.resolveExecutionApiStyle).mockReturnValue("anthropic-messages");
    await createChatCompletion(host, {
      ...createRequest(),
      providerId: "primary",
      model: "claude-sonnet-4-6",
      max_tokens: 300,
      reasoning: { effort: "low" },
    });
    const dispatched = vi.mocked(host.llmService.chatCompletions).mock.calls[0]?.[0];
    expect(dispatched?.max_tokens).toBe(1_324);
  });

  it("sizes the admitted request too, so explicit context validates the cap it dispatches", async () => {
    const validated: Array<number | undefined> = [];
    let guard: ((dispatch: LlmDispatchGuardInput) => Promise<void>) | undefined;
    const host = createCompletionHost({
      fallbacks: [],
      completion: async (request) => {
        await guard!({
          ...({} as LlmDispatchGuardInput),
          attribution: { sessionId: "s", turnId: "t", durableRunId: "r" },
          route: { providerId: "primary", modelId: "claude-sonnet-4-6" } as LlmDispatchGuardInput["route"],
          effectiveOutputTokenCap: request.max_tokens,
        });
        return {
          model: "claude-sonnet-4-6",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        };
      },
    });
    host.llmService.runWithDispatchGuard = async (dispatchGuard, operation) => {
      guard = dispatchGuard;
      return operation();
    };
    vi.mocked(host.llmService.resolveExecutionApiStyle).mockReturnValue("anthropic-messages");
    const request = bindChatExplicitContextValidator(
      {
        ...createRequest(),
        providerId: "primary",
        model: "claude-sonnet-4-6",
        max_tokens: 300,
        reasoning: { effort: "low" },
        memory: { sessionId: "s", turnId: "t", runId: "r" },
      } as ChatCompletionRequest,
      async (effective) => void validated.push(effective.max_tokens),
    );
    await createChatCompletion(host, request);
    expect(vi.mocked(host.llmService.chatCompletions).mock.calls[0]?.[0]?.max_tokens).toBe(1_324);
    expect(validated).toEqual([1_324, 1_324]);
  });

  it("keeps a council synthesis cap that already holds its thinking budget", async () => {
    const host = createCompletionHost({
      fallbacks: [],
      completion: async () => ({
        model: "claude-sonnet-4-6",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      }),
    });
    vi.mocked(host.llmService.resolveExecutionApiStyle).mockReturnValue("anthropic-messages");
    // High thinking (8,192) plus the council's 1,600-token visible answer, as the council reserves it.
    await createChatCompletion(host, {
      ...createRequest(),
      providerId: "primary",
      model: "claude-sonnet-4-6",
      max_tokens: 9_792,
      reasoning: { effort: "high" },
    });
    expect(vi.mocked(host.llmService.chatCompletions).mock.calls[0]?.[0]?.max_tokens).toBe(9_792);
  });

  it("adds the thinking budget to a marked Chat answer cap even when it exceeds that budget", async () => {
    const host = createCompletionHost({
      fallbacks: [],
      completion: async () => ({
        model: "claude-sonnet-4-6",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      }),
    });
    vi.mocked(host.llmService.resolveExecutionApiStyle).mockReturnValue("anthropic-messages");
    // Research-list Chat at minimal thinking: 1,600 visible tokens plus the 1,024-token low budget.
    await createChatCompletion(
      host,
      markChatVisibleAnswerCap({
        ...createRequest(),
        providerId: "primary",
        model: "claude-sonnet-4-6",
        max_tokens: 1_600,
        reasoning: { effort: "low" },
      }),
    );
    expect(vi.mocked(host.llmService.chatCompletions).mock.calls[0]?.[0]?.max_tokens).toBe(2_624);
  });

  it("sizes an unnamed model for the active model that dispatch uses, not the provider default", async () => {
    const host = createCompletionHost({
      fallbacks: [],
      completion: async () => ({
        model: "claude-sonnet-5-5",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      }),
    });
    vi.mocked(host.llmService.getRuntimeConfig).mockReturnValue({
      activeProviderId: "primary",
      activeModel: "claude-sonnet-5-5",
      providers: [{ providerId: "primary", defaultModel: "claude-sonnet-4-6" }],
    } as never);
    vi.mocked(host.llmService.resolveExecutionApiStyle).mockReturnValue("anthropic-messages");
    // No effort sent: Sonnet 5.5 defaults to high thinking (8,192); Sonnet 4.6 would add none.
    await createChatCompletion(host, { ...createRequest(), providerId: "primary", max_tokens: 900 });
    expect(vi.mocked(host.llmService.chatCompletions).mock.calls[0]?.[0]?.max_tokens).toBe(9_092);
  });

  it("sizes an Anthropic fallback's cap before its admission check", async () => {
    const host = createCompletionHost({
      completion: async () => ({
        model: "unused",
        choices: [{ index: 0, message: { role: "assistant", content: "unused" }, finish_reason: "stop" }],
      }),
    });
    const caps: Array<[string, number | undefined]> = [];
    host.llmService.chatCompletions = vi.fn(async (request: ChatCompletionRequest) => {
      const providerId = request.providerId ?? "primary";
      caps.push([providerId, request.max_tokens]);
      if (providerId === "primary") throw new Error("primary hard fail");
      return {
        model: "backup-model",
        choices: [{ index: 0, message: { role: "assistant", content: "fallback" }, finish_reason: "stop" }],
      };
    }) as never;
    vi.mocked(host.llmService.resolveExecutionApiStyle).mockImplementation((providerId?: string) =>
      providerId === "backup" ? "anthropic-messages" : "openai-chat-completions",
    );
    const authorized = authorizeTestRequest(host, {
      ...createRequest(),
      max_tokens: 300,
      reasoning: { effort: "low" },
      memory: { sessionId: "session-1", turnId: "turn-1", runId: "durable-1" },
    });
    await createChatCompletion(host, authorized.request);
    expect(caps[0]).toEqual(["primary", 300]);
    expect(caps.at(-1)).toEqual(["backup", 1_324]);
    expect(authorized.revalidate.mock.calls.at(-1)?.[0]).toMatchObject({ providerId: "backup", max_tokens: 1_324 });
  });

  it("keeps the Chat answer cap unchanged for other API styles", async () => {
    const host = createCompletionHost({
      fallbacks: [],
      completion: async () => ({
        model: "primary-model",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      }),
    });
    await createChatCompletion(host, { ...createRequest(), max_tokens: 300, reasoning: { effort: "low" } });
    expect(vi.mocked(host.llmService.chatCompletions).mock.calls[0]?.[0]?.max_tokens).toBe(300);
  });

  it("records provider-default reasoning when no effort was explicitly requested", async () => {
    const host = createCompletionHost({
      completion: async () => ({
        model: "primary-model",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      }),
    });

    await createChatCompletion(host, createRequest());

    const attribution = (host.llmService.chatCompletions as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as
      | ModelUsageAttributionContext
      | undefined;
    expect(attribution?.reasoningDisposition).toBe("provider_default");
    expect(attribution?.reasoningReasonCode).toBe("no_explicit_reasoning_request");
  });

  it("applies model-selection and request hook patches before the provider call", async () => {
    const host = createCompletionHost({
      completion: async (request) => ({
        model: request.model ?? "primary-model",
        choices: [{ index: 0, message: { role: "assistant", content: "hooked" }, finish_reason: "stop" }],
      }),
    });
    const runInlineHooks = vi.fn(
      async (options: {
        trigger: string;
        parsePatch?: (value: Record<string, unknown>) => unknown;
        mergePatch?: (current: unknown, next: never) => unknown;
      }) => {
        if (options.trigger === "llm.model.select.before") {
          const parsed = options.parsePatch?.({ providerId: " primary ", model: " patched-model " });
          return { runs: [], patch: options.mergePatch?.(undefined, parsed as never) ?? parsed };
        }
        if (options.trigger === "llm.request.before") {
          const first = options.parsePatch?.({
            metadata: { first: true },
            prependMessages: [{ role: "system", content: "prepended" }],
          });
          const second = options.parsePatch?.({
            metadata: { second: true },
            appendMessages: [{ role: "user", content: "appended" }],
            tools: [{ type: "function", function: { name: "lookup" } }],
            toolChoice: "auto",
          });
          return { runs: [], patch: options.mergePatch?.(first, second as never) ?? second };
        }
        return { runs: [] };
      },
    );
    host.hooksService.runInlineHooks = runInlineHooks as never;

    const response = await createChatCompletion(host, {
      ...createRequest(),
      metadata: { original: true },
    });

    expect(host.llmService.chatCompletions).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "primary",
        model: "patched-model",
        metadata: { original: true, first: true, second: true },
        tool_choice: "auto",
        tools: [{ type: "function", function: { name: "lookup" } }],
        messages: [
          { role: "system", content: "prepended" },
          { role: "user", content: "hello" },
          { role: "user", content: "appended" },
        ],
      }),
      expect.objectContaining({ callKind: "chat_initial", attemptIndex: 0 }),
    );
    expect(response.routing).toEqual(
      expect.objectContaining({
        effectiveModel: "patched-model",
        primaryModel: "patched-model",
      }),
    );
  });

  it("rejects a hook that redirects a pinned coding run to a hosted provider", async () => {
    const host = createCompletionHost({
      completion: async () => ({
        model: "never",
        choices: [{ index: 0, message: { role: "assistant", content: "never" }, finish_reason: "stop" }],
      }),
    });
    host.hooksService.runInlineHooks = vi.fn(async (options: { trigger: string }) =>
      options.trigger === "llm.model.select.before"
        ? { runs: [], patch: { providerId: "openai", model: "hosted-model" } }
        : { runs: [] },
    ) as never;

    await expect(
      createChatCompletion(host, {
        ...createRequest(),
        providerId: "llamacpp",
        model: "Orinth-1.5-35B-Q4_K_M.gguf",
        requiredRuntimeTarget: { providerId: "llamacpp", model: "Orinth-1.5-35B-Q4_K_M.gguf" },
      }),
    ).rejects.toThrow("selected local model route changed");
    expect(host.llmService.chatCompletions).not.toHaveBeenCalled();
  });

  it("stops before persistence when a model-selection hook blocks the request", async () => {
    const host = createCompletionHost({
      completion: async () => ({
        model: "never",
        choices: [{ index: 0, message: { role: "assistant", content: "never" }, finish_reason: "stop" }],
      }),
    });
    host.hooksService.runInlineHooks = vi.fn(async (options: { trigger: string }) =>
      options.trigger === "llm.model.select.before"
        ? { runs: [], blockedBy: { reason: "model disabled by policy" } }
        : { runs: [] },
    ) as never;

    await expect(createChatCompletion(host, createRequest())).rejects.toThrow("model disabled by policy");

    expect(host.persistContextManifestForCompletionRequest).not.toHaveBeenCalled();
    expect(host.llmService.chatCompletions).not.toHaveBeenCalled();
  });

  it("attaches memory context, lifecycle hooks, realtime routing, and response metadata", async () => {
    const host = createCompletionHost({
      memoryEnabled: true,
      completion: async (request) => ({
        model: request.model ?? "primary-model",
        choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
      }),
    });

    const response = await createChatCompletion(host, {
      ...createRequest(),
      memory: { enabled: true, mode: "auto", sessionId: "session-1", workspace: "default" },
    });

    expect(host.memoryLifecycleService.composeContext).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: "chat",
        prompt: "hello",
        sessionId: "session-1",
        workspace: "workspace",
      }),
      expect.objectContaining({ workspaceId: "workspace", sessionId: "session-1" }),
    );
    expect(host.persistContextManifestForCompletionRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          messages: [
            expect.objectContaining({
              role: "system",
              content: expect.stringContaining("Retrieved non-authoritative GoatCitadel memory context"),
            }),
            expect.objectContaining({ role: "user", content: "hello" }),
          ],
        }),
        memoryContextPlacement: expect.objectContaining({
          position: "before_final_user_message",
          insertedIndex: 0,
          finalUserMessageIndex: 0,
          leadingSystemMessageCount: 0,
          copyMode: "retrieved_non_authoritative",
        }),
      }),
    );
    expect(response.memoryContext).toEqual(
      expect.objectContaining({
        contextId: "ctx-1",
        cacheHit: false,
        savingsPercent: 75,
        citationsCount: 1,
      }),
    );
    expect(response.routing).toEqual(
      expect.objectContaining({
        primaryProviderId: "primary",
        effectiveProviderId: "primary",
        effectiveModel: "primary-model",
        fallbackUsed: false,
      }),
    );
    expect(host.publishRealtime).toHaveBeenCalledWith(
      "system",
      "llm",
      expect.objectContaining({
        type: "chat_completion",
        memoryContextId: "ctx-1",
        fallbackUsed: false,
      }),
    );
    expect(host.hooksService.enqueueAfterHooks).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: "llm.response.after",
        payload: expect.objectContaining({
          providerId: "primary",
          model: "primary-model",
        }),
      }),
    );
  });

  it.each(["completion", "stream"] as const)(
    "sends no memory note on a %s when the lookup found nothing, but still reports the lookup",
    async (kind) => {
      const host = createCompletionHost({
        memoryEnabled: true,
        completion: async () => ({
          choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
        }),
      });
      vi.mocked(host.llmService.chatCompletionsStream).mockImplementation(async function* () {
        yield { choices: [{ index: 0, delta: { content: "hello" }, finish_reason: "stop" }] };
      } as never);
      const found = await host.memoryLifecycleService.composeContext({} as never);
      vi.mocked(host.memoryLifecycleService.composeContext).mockResolvedValue({
        ...found,
        contextText: "",
        citations: [],
      });
      const request = { ...createRequest(), memory: { enabled: true, sessionId: "session-1" } };
      const reported =
        kind === "completion"
          ? (await createChatCompletion(host, request)).memoryContext
          : (await collectStream(createChatCompletionStream(host, request))).chunks.find((chunk) => chunk.memoryContext)
              ?.memoryContext;
      const admitted = vi.mocked(host.persistContextManifestForCompletionRequest).mock.calls[0]![0];
      expect(admitted.request.messages).toEqual(request.messages);
      expect(reported).toMatchObject({ contextId: "ctx-1", citationsCount: 0 });
    },
  );

  it("drops a fallback target the Citadel Ward dispatch check refuses", async () => {
    const calls: string[] = [];
    const host = createCompletionHost({
      completion: async (request) => {
        calls.push(request.providerId ?? "primary");
        throw new Error("primary offline");
      },
    });
    const admitsDispatchWard = vi.fn(
      async (_attribution: ModelUsageAttributionContext, providerId: string) => providerId !== "backup",
    );
    Object.assign(host.llmService, { admitsDispatchWard });

    await expect(createChatCompletion(host, createRequest())).rejects.toThrow("primary offline");

    expect(calls).not.toContain("backup");
    expect(admitsDispatchWard).toHaveBeenCalledWith(expect.objectContaining({ callKind: "chat_fallback" }), "backup");
  });

  it("uses cross-provider fallback after primary completion failures and records diagnostics", async () => {
    const calls: string[] = [];
    const host = createCompletionHost({
      completion: async (request) => {
        const providerId = request.providerId ?? "primary";
        const model = request.model ?? (providerId === "primary" ? "primary-model" : "backup-model");
        calls.push(`${providerId}:${model}`);
        if (providerId === "primary") {
          throw new Error("primary offline");
        }
        return {
          model,
          choices: [{ index: 0, message: { role: "assistant", content: "fallback" }, finish_reason: "stop" }],
        };
      },
    });

    const response = await createChatCompletion(host, createRequest());

    expect(calls).toContain("backup:backup-model");
    expect(response.routing).toEqual(
      expect.objectContaining({
        fallbackUsed: true,
        fallbackProviderId: "backup",
        fallbackModel: "backup-model",
        effectiveProviderId: "backup",
      }),
    );
    expect(host.recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "chat.completion.fallback_applied",
        providerId: "backup",
        modelId: "backup-model",
      }),
    );
    expect(host.publishRealtime).toHaveBeenCalledWith(
      "system",
      "llm",
      expect.objectContaining({
        fallbackUsed: true,
        fallbackProviderId: "backup",
        fallbackModel: "backup-model",
      }),
    );
  });

  it("uses cross-provider fallback for provider quota exhaustion without a status wrapper", async () => {
    const calls: string[] = [];
    const host = createCompletionHost({
      completion: async (request) => {
        const providerId = request.providerId ?? "primary";
        const model = request.model ?? (providerId === "primary" ? "primary-model" : "backup-model");
        calls.push(`${providerId}:${model}`);
        if (providerId === "primary") {
          throw new Error('provider failed: {"type":"insufficient_quota"}');
        }
        return {
          model,
          choices: [{ index: 0, message: { role: "assistant", content: "fallback" }, finish_reason: "stop" }],
        };
      },
    });

    const response = await createChatCompletion(host, createRequest());

    expect(calls).toEqual(["primary:primary-model", "backup:backup-model"]);
    expect(response.routing).toEqual(
      expect.objectContaining({
        fallbackUsed: true,
        fallbackProviderId: "backup",
      }),
    );
  });

  it("skips same-provider completion fallback candidates", async () => {
    const calls: string[] = [];
    const host = createCompletionHost({
      fallbacks: [
        { providerId: "primary", model: "alternate-primary-model" },
        { providerId: "backup", model: "backup-model" },
      ],
      completion: async (request) => {
        const providerId = request.providerId ?? "primary";
        const model = request.model ?? (providerId === "primary" ? "primary-model" : "backup-model");
        calls.push(`${providerId}:${model}`);
        if (providerId === "primary") {
          throw new Error("primary offline");
        }
        return {
          model,
          choices: [{ index: 0, message: { role: "assistant", content: "fallback" }, finish_reason: "stop" }],
        };
      },
    });

    const response = await createChatCompletion(host, createRequest());

    expect(calls).toContain("primary:primary-model");
    expect(calls.at(-1)).toBe("backup:backup-model");
    expect(calls).not.toContain("primary:alternate-primary-model");
    expect(response.routing).toEqual(
      expect.objectContaining({
        fallbackUsed: true,
        fallbackProviderId: "backup",
        effectiveProviderId: "backup",
      }),
    );
  });

  it("does not silently fall back to a smaller model when the provider reports context overflow", async () => {
    const calls: string[] = [];
    const host = createCompletionHost({
      completion: async (request) => {
        const providerId = request.providerId ?? "primary";
        const model = request.model ?? (providerId === "primary" ? "primary-model" : "backup-model");
        calls.push(`${providerId}:${model}`);
        throw new Error("maximum context window exceeded");
      },
    });

    await expect(createChatCompletion(host, createRequest())).rejects.toThrow("maximum context window exceeded");

    expect(calls.every((call) => call === "primary:primary-model")).toBe(true);
    expect(calls).not.toContain("backup:backup-model");
    expect(host.recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "chat.completion.failed",
        runtimeStatus: "failed",
        runtimeError: expect.objectContaining({
          message: "maximum context window exceeded",
        }),
      }),
    );
    expect(host.publishRealtime).not.toHaveBeenCalledWith(
      "system",
      "llm",
      expect.objectContaining({ fallbackUsed: true }),
    );
  });

  it("records a failed completion diagnostic when all attempts fail and fallback is unavailable", async () => {
    const host = createCompletionHost({
      fallbacks: [],
      completion: async () => {
        throw new Error("provider exhausted");
      },
    });

    await expect(
      createChatCompletion(host, {
        ...createRequest(),
        memory: {
          enabled: false,
          sessionId: "session-terminal",
          turnId: "turn-terminal",
          runId: "run-terminal",
        },
      }),
    ).rejects.toThrow("provider exhausted");

    expect(host.llmService.chatCompletions).toHaveBeenCalledTimes(1);

    expect(host.recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "chat.completion.failed",
        runtimeStatus: "failed",
        runtimeError: expect.objectContaining({
          message: "provider exhausted",
        }),
        context: expect.objectContaining({
          emittedOutput: false,
          sessionId: "session-terminal",
          turnId: "turn-terminal",
          durableRunId: "run-terminal",
        }),
      }),
    );
    expect(host.publishRealtime).not.toHaveBeenCalled();
  });

  it("uses compatibility retries only for an actual tool-protocol failure", async () => {
    const requests: ChatCompletionRequest[] = [];
    const host = createCompletionHost({
      fallbacks: [],
      completion: async (request) => {
        requests.push(request);
        if (requests.length === 1) {
          throw new Error("invalid_request_error: function name is invalid");
        }
        return {
          model: "primary-model",
          choices: [{ index: 0, message: { role: "assistant", content: "repaired" }, finish_reason: "stop" }],
        };
      },
    });
    const request = {
      ...createRequest(),
      tools: [{ type: "function" as const, function: { name: "bad tool.name" } }],
    };

    await expect(createChatCompletion(host, request)).resolves.toEqual(
      expect.objectContaining({ choices: [expect.objectContaining({ finish_reason: "stop" })] }),
    );

    expect(requests).toHaveLength(2);
    expect((requests[0]?.tools?.[0] as { function?: { name?: string } }).function?.name).toBe("bad tool.name");
    expect((requests[1]?.tools?.[0] as { function?: { name?: string } }).function?.name).toBe("bad_tool_name");
  });

  it("does not compatibility-retry a generic provider invalid-request failure", async () => {
    const requests: ChatCompletionRequest[] = [];
    const host = createCompletionHost({
      fallbacks: [],
      completion: async (request) => {
        requests.push(request);
        throw new Error("invalid_request_error: model not found");
      },
    });

    await expect(createChatCompletion(host, createRequest())).rejects.toThrow("model not found");

    expect(requests).toHaveLength(1);
  });

  it("keeps tool-protocol normalization across a transient fallback-provider retry", async () => {
    const requests: ChatCompletionRequest[] = [];
    let fallbackCalls = 0;
    const host = createCompletionHost({
      completion: async (request) => {
        requests.push(request);
        if ((request.providerId ?? "primary") === "primary") {
          throw new Error("invalid_request_error: function name is invalid");
        }
        fallbackCalls += 1;
        if (fallbackCalls === 1) throw new Error("fetch failed: ECONNRESET");
        return {
          model: "backup-model",
          choices: [{ index: 0, message: { role: "assistant", content: "repaired" }, finish_reason: "stop" }],
        };
      },
    });
    const request = {
      ...createRequest(),
      tools: [{ type: "function" as const, function: { name: "bad tool.name" } }],
    };

    await expect(createChatCompletion(host, request)).resolves.toEqual(
      expect.objectContaining({ choices: [expect.objectContaining({ finish_reason: "stop" })] }),
    );

    const fallbackRequests = requests.filter((candidate) => candidate.providerId === "backup");
    expect(fallbackRequests).toHaveLength(2);
    expect(
      fallbackRequests.map((candidate) => (candidate.tools?.[0] as { function?: { name?: string } }).function?.name),
    ).toEqual(["bad_tool_name", "bad_tool_name"]);
  });

  it("reports completion retry/cooldown exhaustion explicitly for rate limits", async () => {
    const host = createCompletionHost({
      fallbacks: [],
      completion: async () => {
        throw new Error("provider failed (429): rate limit");
      },
    });

    await expect(createChatCompletion(host, createRequest())).rejects.toThrow(
      "Provider retry/cooldown budget exhausted for primary/primary-model",
    );

    expect(host.recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "chat.completion.failed",
        runtimeStatus: "failed",
        runtimeError: expect.objectContaining({
          name: "ProviderRetryCooldownExhaustedError",
          retryable: false,
        }),
        context: expect.objectContaining({
          retryCooldownExhausted: true,
        }),
      }),
    );
    expect(host.publishRealtime).not.toHaveBeenCalled();
  });

  it("reports the fallback target when fallback completion quota is terminal", async () => {
    const host = createCompletionHost({
      completion: async (request) => {
        if ((request.providerId ?? "primary") === "primary") {
          throw new Error("primary offline");
        }
        throw new Error(
          'responses request failed (429 Too Many Requests): {"error":{"type":"usage_limit_reached",' +
            '"resets_in_seconds":393613}}',
        );
      },
    });

    await expect(createChatCompletion(host, createRequest())).rejects.toThrow(
      "Provider retry/cooldown budget exhausted for backup/backup-model",
    );

    expect(host.recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "chat.completion.failed",
        providerId: "backup",
        modelId: "backup-model",
        runtimeError: expect.objectContaining({
          name: "ProviderRetryCooldownExhaustedError",
        }),
      }),
    );
  });

  it("fires gateway.dispatch.before before llm.request.before", async () => {
    const host = createCompletionHost({
      completion: async (request) => ({
        model: request.model ?? "primary-model",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      }),
    });
    const inlineHookTriggers: string[] = [];
    host.hooksService.runInlineHooks = vi.fn(async (options: { trigger: string }) => {
      inlineHookTriggers.push(options.trigger);
      return { runs: [] };
    }) as never;

    await createChatCompletion(host, createRequest());

    const dispatchIndex = inlineHookTriggers.indexOf("gateway.dispatch.before");
    const requestIndex = inlineHookTriggers.indexOf("llm.request.before");
    expect(dispatchIndex).toBeGreaterThanOrEqual(0);
    expect(requestIndex).toBeGreaterThanOrEqual(0);
    expect(dispatchIndex).toBeLessThan(requestIndex);
  });

  it("blocks chat completion when gateway.dispatch.before intercepts", async () => {
    const host = createCompletionHost({
      completion: async () => ({
        model: "never",
        choices: [{ index: 0, message: { role: "assistant", content: "never" }, finish_reason: "stop" }],
      }),
    });
    host.hooksService.runInlineHooks = vi.fn(async (options: { trigger: string }) =>
      options.trigger === "gateway.dispatch.before"
        ? { runs: [], blockedBy: { reason: "dispatch blocked by policy" } }
        : { runs: [] },
    ) as never;

    await expect(createChatCompletion(host, createRequest())).rejects.toThrow("dispatch blocked by policy");

    expect(host.llmService.chatCompletions).not.toHaveBeenCalled();
    expect(host.persistContextManifestForCompletionRequest).not.toHaveBeenCalled();
  });

  it("applies transform_llm_output content override before publishing the response", async () => {
    const host = createCompletionHost({
      completion: async (request) => ({
        model: request.model ?? "primary-model",
        choices: [{ index: 0, message: { role: "assistant", content: "raw-output" }, finish_reason: "stop" }],
      }),
    });
    host.hooksService.runInlineHooks = vi.fn(
      async (options: { trigger: string; parsePatch?: (value: Record<string, unknown>) => unknown }) => {
        if (options.trigger === "transform_llm_output") {
          const patch = options.parsePatch?.({ content: "scrubbed" });
          return { runs: [], patch };
        }
        return { runs: [] };
      },
    ) as never;
    // Snapshot the after-hook payload's content AT CALL TIME so we can verify the mutation
    // happened BEFORE enqueueAfterHooks fired. Plain expect().toHaveBeenCalledWith() captures
    // the payload by reference, so a delayed mutation would still satisfy the assertion — only
    // an at-call-time read inside mockImplementation can detect reordering.
    let afterHookContentAtCall: string | undefined;
    const enqueueAfterHooksMock = host.hooksService.enqueueAfterHooks as ReturnType<typeof vi.fn>;
    enqueueAfterHooksMock.mockImplementation(
      (options: {
        trigger: string;
        payload?: { response?: { choices?: Array<{ message?: { content?: string } }> } };
      }) => {
        if (options.trigger === "llm.response.after") {
          afterHookContentAtCall = options.payload?.response?.choices?.[0]?.message?.content;
        }
      },
    );

    const response = await createChatCompletion(host, createRequest());

    expect(response.choices[0]?.message?.content).toBe("scrubbed");
    // publishRealtime fires between the mutation and enqueueAfterHooks (per source order). It
    // must have been called — if the mutation moved AFTER publishRealtime, this assertion plus
    // afterHookContentAtCall together still anchor the contract: any observer downstream of the
    // mutation point sees the canonical (post-transform) content.
    expect(host.publishRealtime).toHaveBeenCalled();
    expect(afterHookContentAtCall).toBe("scrubbed");
  });

  it("blocks chat completion when transform_llm_output intercepts", async () => {
    const host = createCompletionHost({
      completion: async () => ({
        model: "primary-model",
        choices: [{ index: 0, message: { role: "assistant", content: "leak" }, finish_reason: "stop" }],
      }),
    });
    host.hooksService.runInlineHooks = vi.fn(async (options: { trigger: string }) =>
      options.trigger === "transform_llm_output"
        ? { runs: [], blockedBy: { type: "block", reason: "policy: bad-output" } }
        : { runs: [] },
    ) as never;

    await expect(createChatCompletion(host, createRequest())).rejects.toThrow(/bad-output/);

    expect(host.publishRealtime).not.toHaveBeenCalled();
  });
});

describe("createChatCompletionStream idle watchdog", () => {
  it.each([
    {
      name: "loopback Ollama",
      providerId: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      configuredTimeout: undefined,
      allowsColdStart: true,
    },
    {
      name: "remote Ollama",
      providerId: "ollama",
      baseUrl: "https://ollama.example.com/v1",
      configuredTimeout: undefined,
      allowsColdStart: false,
    },
    {
      name: "an explicit loopback timeout",
      providerId: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      configuredTimeout: 5_000,
      allowsColdStart: false,
    },
    {
      name: "a long local llama.cpp prefill",
      providerId: "llamacpp",
      baseUrl: "http://127.0.0.1:8080/v1",
      configuredTimeout: undefined,
      allowsColdStart: true,
    },
    {
      name: "a remote llama.cpp endpoint",
      providerId: "llamacpp",
      baseUrl: "https://llama.example.org/v1",
      configuredTimeout: undefined,
      allowsColdStart: false,
    },
    {
      name: "an explicit local llama.cpp timeout",
      providerId: "llamacpp",
      baseUrl: "http://127.0.0.1:8080/v1",
      configuredTimeout: 5_000,
      allowsColdStart: false,
    },
  ])("handles first-chunk time for $name", async ({ baseUrl, configuredTimeout, allowsColdStart, providerId }) => {
    vi.useFakeTimers();
    try {
      const host = createHost(async function* (request) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 210_000);
          request.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(request.signal?.reason);
            },
            { once: true },
          );
        });
        yield { choices: [{ delta: { content: "ready" } }] };
      }, []);
      vi.mocked(host.llmService.getRuntimeConfig).mockReturnValue({
        activeProviderId: providerId,
        activeModel: "local-model",
        providers: [{ providerId, baseUrl, defaultModel: "local-model" }],
      } as ReturnType<LlmCompletionHost["llmService"]["getRuntimeConfig"]>);
      (host.config.assistant as { streamIdleTimeoutMs?: number }).streamIdleTimeoutMs = configuredTimeout;
      const request = { ...createRequest(), timeoutMs: 250_000 };
      if (providerId === "llamacpp") {
        Object.assign(host.llmService, { getModelContextWindow: () => 131_072 });
        request.messages = [{ role: "user", content: "word ".repeat(56_000) }];
      }
      const pending = collectStream(
        createChatCompletionStream(host, providerId === "llamacpp" ? markOpenEndedReply(request) : request),
      );
      await vi.advanceTimersByTimeAsync(600_000);
      const result = await pending;
      if (allowsColdStart) {
        expect(result.error).toBeUndefined();
        expect(result.chunks).toContainEqual({ choices: [{ delta: { content: "ready" } }] });
        expect(host.llmService.chatCompletionsStream).toHaveBeenCalledTimes(1);
      } else {
        expect(result.error).toBeDefined();
        expect(result.chunks).toHaveLength(0);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts a stream that hangs after emitting and throws the idle error after salvage diagnostics", async () => {
    vi.useFakeTimers();
    try {
      const host = createHost(async function* () {
        yield { id: "chunk-1", choices: [{ delta: { content: "partial" } }] };
        await new Promise(() => {});
      });
      (host.config.assistant as { streamIdleTimeoutMs?: number }).streamIdleTimeoutMs = 5_000;

      const consumed: unknown[] = [];
      let failure: unknown;
      const run = (async () => {
        try {
          for await (const chunk of createChatCompletionStream(host, createRequest())) {
            consumed.push(chunk);
          }
        } catch (error) {
          failure = error;
        }
      })();
      await vi.advanceTimersByTimeAsync(6_000);
      await run;

      expect(consumed).toHaveLength(1);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as { code?: string }).code).toBe("stream_idle_timeout");
      expect(host.recordDevDiagnostic).toHaveBeenCalledWith(
        expect.objectContaining({ event: "chat.completion_stream.idle_watchdog_tripped" }),
      );
      expect(host.recordDevDiagnostic).toHaveBeenCalledWith(
        expect.objectContaining({ event: "chat.completion_stream.failed_after_emit" }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("arms the provider request with an abort signal only when the watchdog is enabled", async () => {
    const seenSignals: Array<AbortSignal | undefined> = [];
    const buildHost = (watchdogDisabled: boolean) => {
      const host = createHost(async function* (request: ChatCompletionRequest) {
        seenSignals.push(request.signal as AbortSignal | undefined);
        yield { id: "chunk-1", choices: [{ delta: { content: "done" } }] };
      });
      (host.config.assistant as { features?: Record<string, boolean> }).features = {
        streamIdleWatchdogV1Disabled: watchdogDisabled,
      };
      return host;
    };

    for await (const chunk of createChatCompletionStream(buildHost(false), createRequest())) {
      void chunk;
    }
    for await (const chunk of createChatCompletionStream(buildHost(true), createRequest())) {
      void chunk;
    }

    expect(seenSignals).toHaveLength(2);
    expect(seenSignals[0]).toBeInstanceOf(AbortSignal);
    expect(seenSignals[1]).toBeUndefined();
  });
});

describe("admitted Chat provider fallback", () => {
  it.each(["stream", "completion"] as const)(
    "uses an admitted backup once for Claude quota exhaustion in %s",
    async (kind) => {
      const calls: string[] = [];
      const quota = new ClaudeCliError("claude_cli_usage_limited", claudeCliUserMessage("claude_cli_usage_limited"));
      const host =
        kind === "stream"
          ? createHost(async function* (request) {
              calls.push(request.providerId!);
              if (request.providerId === "primary") throw quota;
              yield { model: "backup-model", choices: [{ delta: { content: "recovered" } }] };
            })
          : createCompletionHost({
              completion: async (request) => {
                calls.push(request.providerId!);
                if (request.providerId === "primary") throw quota;
                return { model: "backup-model", choices: [{ message: { role: "assistant", content: "recovered" } }] };
              },
            });
      const f = authorizeTestRequest(host);
      if (kind === "stream") {
        expect((await collectStream(createChatCompletionStream(host, f.request))).error).toBeUndefined();
      } else {
        await expect(createChatCompletion(host, f.request)).resolves.toBeDefined();
      }
      expect(calls).toEqual(["primary", "backup"]);
      expect(f.revalidate).toHaveBeenCalledTimes(1);
      expect(f.guard).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["stream", "completion"] as const)("keeps fallback off for Claude quota exhaustion in %s", async (kind) => {
    const calls: string[] = [];
    const quota = new ClaudeCliError("claude_cli_usage_limited", claudeCliUserMessage("claude_cli_usage_limited"));
    const host =
      kind === "stream"
        ? createHost(async function* (request) {
            calls.push(request.providerId!);
            yield await Promise.reject(quota);
          })
        : createCompletionHost({
            completion: async (request) => {
              calls.push(request.providerId!);
              throw quota;
            },
          });
    const request = markChatProviderFallbackRequired({
      ...createRequest(),
      providerId: "primary",
      model: "primary-model",
    });
    if (kind === "stream") {
      expect((await collectStream(createChatCompletionStream(host, request))).error).toBeDefined();
    } else {
      await expect(createChatCompletion(host, request)).rejects.toThrow();
    }
    expect(calls).toEqual(["primary"]);
    expect(host.resolveFallbackTargets).not.toHaveBeenCalled();
  });

  it("never applies omitted-provider compatibility to an unbound Chat request", async () => {
    const host = createCompletionHost({
      completion: async () => {
        throw new Error("primary offline");
      },
    });
    await expect(createChatCompletion(host, markChatProviderFallbackRequired(createRequest()))).rejects.toThrow(
      "primary offline",
    );
    expect(host.resolveFallbackTargets).not.toHaveBeenCalled();
    expect(host.llmService.chatCompletions).toHaveBeenCalledTimes(1);
  });

  it.each(["response", "stream"])("tries backups in order and stops on success for %s", async (mode) => {
    const calls: string[] = [];
    const complete = (request: ChatCompletionRequest) => {
      calls.push(`${request.providerId}:${request.model}`);
      if (request.model !== "backup-model") throw new Error("provider offline");
      return { model: "backup-model", choices: [{ message: { role: "assistant", content: "recovered" } }] };
    };
    const host =
      mode === "response"
        ? createCompletionHost({ completion: async (request) => complete(request) })
        : createHost(async function* (request) {
            complete(request);
            yield { model: "backup-model", choices: [{ delta: { content: "recovered" } }] };
          });
    const input = authorizeTestRequest(host, createRequest(), {
      fallbacks: [
        { providerId: "primary", model: "same-provider-backup", allowLocalToCloud: false },
        { providerId: "backup", model: "backup-model", allowLocalToCloud: false },
        { providerId: "backup", model: "unused-model", allowLocalToCloud: false },
      ],
    });
    if (mode === "response") {
      await expect(createChatCompletion(host, input.request)).resolves.toMatchObject({ model: "backup-model" });
    } else {
      expect((await collectStream(createChatCompletionStream(host, input.request))).error).toBeUndefined();
    }
    expect(calls).toEqual(["primary:primary-model", "primary:same-provider-backup", "backup:backup-model"]);
    expect(input.revalidate).toHaveBeenCalledTimes(2);
    expect(input.guard).toHaveBeenCalledTimes(2);
    expect(host.resolveFallbackTargets).not.toHaveBeenCalled();
  });

  it.each([
    ["response", "preparation"],
    ["response", "dispatch"],
    ["response", "local sizing"],
    ["stream", "preparation"],
    ["stream", "dispatch"],
    ["stream", "local sizing"],
  ])("continues the %s fallback chain after a target-specific refusal at %s", async (mode, stage) => {
    const dispatched: string[] = [];
    const complete = (request: ChatCompletionRequest) => {
      dispatched.push(request.model!);
      if (request.providerId === "primary") throw new Error("primary offline");
      return { model: request.model, choices: [{ message: { role: "assistant", content: "recovered" } }] };
    };
    const host =
      mode === "response"
        ? createCompletionHost({ completion: async (request) => complete(request) })
        : createHost(async function* (request) {
            complete(request);
            yield { model: request.model, choices: [{ delta: { content: "recovered" } }] };
          });
    if (stage === "local sizing") {
      host.llmService.getLocalChatCompaction = (_providerId, model) =>
        model === "undersized" ? { contextWindow: 32, outputTokenLimit: 16, percent: 80 } : undefined;
    }
    const rejectUndersized = async (model: string | undefined) => {
      if (model === "undersized")
        throw new ChatProviderFallbackTargetSkip("The request exceeds this model's context budget.");
    };
    const { request } = authorizeTestRequest(host, createRequest(), {
      fallbacks: [
        { providerId: "backup", model: "undersized", allowLocalToCloud: false },
        { providerId: "backup", model: "backup-model", allowLocalToCloud: false },
      ],
      revalidate: async (effective) => {
        if (stage === "preparation") await rejectUndersized(effective.model);
      },
      guard: async (dispatch) => {
        if (stage === "dispatch") await rejectUndersized(dispatch.route.modelId);
      },
    });
    if (mode === "response") {
      await expect(createChatCompletion(host, request)).resolves.toMatchObject({ model: "backup-model" });
    } else {
      expect((await collectStream(createChatCompletionStream(host, request))).error).toBeUndefined();
    }
    expect(dispatched).toEqual(["primary-model", "backup-model"]);
  });

  it.each([false, true])(
    "skips a rate-limited backup and spaces recovery probes (stream first: %s)",
    async (streamFirst) => {
      const start = Date.now();
      let now = start;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      const calls: string[] = [];
      let backupFailure: Error | undefined = new Error("Too many requests (429)");
      const complete = (request: ChatCompletionRequest) => {
        calls.push(request.model!);
        if (request.model === "primary-model") throw new Error("primary offline");
        if (request.model === "backup-model" && backupFailure) throw backupFailure;
        return { model: request.model, choices: [{ message: { role: "assistant", content: "recovered" } }] };
      };
      const host = createCompletionHost({ completion: async (request) => complete(request) });
      host.llmService.chatCompletionsStream = vi.fn(async function* (request: ChatCompletionRequest) {
        complete(request);
        yield { model: request.model, choices: [{ delta: { content: "recovered" } }] };
      }) as never;
      const fallbacks = [
        { providerId: "backup", model: "backup-model", allowLocalToCloud: false },
        { providerId: "backup", model: "secondary-model", allowLocalToCloud: false },
      ];
      let turn = 0;
      const invoke = async (sessionId: string, streaming: boolean, expectedAttempts: string[]) => {
        calls.length = 0;
        const id = String(++turn);
        const input = authorizeTestRequest(
          host,
          {
            ...createRequest(),
            memory: { sessionId, turnId: id, runId: id },
          },
          { fallbacks },
        );
        if (streaming) {
          expect((await collectStream(createChatCompletionStream(host, input.request))).error).toBeUndefined();
        } else {
          await createChatCompletion(host, input.request);
        }
        expect(calls).toEqual(["primary-model", ...expectedAttempts]);
      };
      try {
        await invoke("cooled", streamFirst, ["backup-model", "secondary-model"]);
        backupFailure = new Error("Chat completion failed (401 Unauthorized): unauthorized");
        await invoke("expired-account", streamFirst, ["backup-model", "secondary-model"]);
        backupFailure = new Error("Messages failed (401 ): unauthorized");
        await invoke("empty-status", !streamFirst, ["backup-model", "secondary-model"]);
        backupFailure = new Error("Messages failed (402 ): account suspended");
        await invoke("billing", !streamFirst, ["backup-model", "secondary-model"]);
        backupFailure = undefined;
        await invoke("other-session", !streamFirst, ["backup-model"]);

        now = start + 119_999;
        await invoke("cooled", !streamFirst, ["secondary-model"]);
        now = start + 120_000;
        backupFailure = new Error("backup offline");
        await invoke("cooled", streamFirst, ["backup-model", "secondary-model"]);

        now += 29_999;
        await invoke("cooled", !streamFirst, ["secondary-model"]);
        now += 1;
        backupFailure = new Error("Too many requests (429)");
        await invoke("cooled", !streamFirst, ["backup-model", "secondary-model"]);
        now += 119_999;
        backupFailure = undefined;
        await invoke("cooled", streamFirst, ["secondary-model"]);
        now += 1;
        await invoke("cooled", !streamFirst, ["backup-model"]);
        await invoke("cooled", streamFirst, ["backup-model"]);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each([
    ["Messages failed (403 Forbidden): denied (401 Unauthorized)", true],
    ["Messages failed (401 Unauthorized): forbidden by policy", true],
    ["Messages failed (401 Unauthorized): organization_policy_denied", true],
    ["Messages failed (401 Unauthorized): region restricted", true],
    ["Messages failed (401 Unauthorized): unauthorized", false],
  ] as const)("stops both transports on %s (admitted chain: %s)", async (message, admitted) => {
    const calls: string[] = [];
    const fail = (request: ChatCompletionRequest): never => {
      const model = request.model ?? "primary-model";
      calls.push(model);
      throw new Error(model === "primary-model" ? "primary offline" : message);
    };
    const fallbacks = [
      { providerId: "backup", model: "backup-model", allowLocalToCloud: false },
      { providerId: "backup", model: "unused-model", allowLocalToCloud: false },
    ];
    const host = createCompletionHost({ completion: async (request) => fail(request), fallbacks });
    host.llmService.chatCompletionsStream = vi.fn(async function* (request: ChatCompletionRequest) {
      yield fail(request);
    }) as never;
    const request = () =>
      admitted ? authorizeTestRequest(host, createRequest(), { fallbacks }).request : createRequest();
    await expect(createChatCompletion(host, request())).rejects.toThrow(message);
    expect((await collectStream(createChatCompletionStream(host, request()))).error?.message).toContain(message);
    expect(calls).toEqual(["primary-model", "backup-model", "primary-model", "backup-model"]);
  });

  it("never advances after a backup has streamed output, even on a formatted 401", async () => {
    const host = createHost(async function* (request) {
      if (request.providerId === "primary") throw new Error("primary offline");
      yield { model: request.model, choices: [{ delta: { content: "partial" } }] };
      throw new Error("Messages failed (401 Unauthorized): unauthorized");
    });
    const input = authorizeTestRequest(host, createRequest(), {
      fallbacks: [
        { providerId: "backup", model: "backup-model", allowLocalToCloud: false },
        { providerId: "backup", model: "unused-model", allowLocalToCloud: false },
      ],
    });
    const result = await collectStream(createChatCompletionStream(host, input.request));
    expect(result.error?.message).toContain("401 Unauthorized");
    expect(host.llmService.chatCompletionsStream).toHaveBeenCalledTimes(2);
    expect(input.revalidate).toHaveBeenCalledTimes(1);
  });

  it("uses exactly the admitted target once and invokes both live guards", async () => {
    const calls: string[] = [];
    const host = createCompletionHost({
      completion: async (request) => {
        calls.push(request.providerId!);
        if (request.providerId === "primary") throw new Error("primary offline");
        throw new Error("fetch failed: ECONNRESET");
      },
      fallbacks: [{ providerId: "unapproved", model: "other" }],
    });
    const f = authorizeTestRequest(host);
    await expect(createChatCompletion(host, f.request)).rejects.toThrow("ECONNRESET");
    expect(calls).toEqual(["primary", "backup"]);
    expect(f.revalidate).toHaveBeenCalledTimes(1);
    expect(f.guard).toHaveBeenCalledTimes(1);
    expect(host.resolveFallbackTargets).not.toHaveBeenCalled();
  });

  it("fails closed on revocation before the fallback transport", async () => {
    const host = createCompletionHost({
      completion: async () => {
        throw new Error("primary offline");
      },
    });
    const f = authorizeTestRequest(host, createRequest(), {
      revalidate: async () => {
        throw new Error("revoked");
      },
    });
    await expect(createChatCompletion(host, f.request)).rejects.toThrow(LlmDispatchGuardRejectedError);
    expect(host.llmService.chatCompletions).toHaveBeenCalledTimes(1);
    expect(f.guard).not.toHaveBeenCalled();
  });

  it("requires a network guard port and rechecks authority at that boundary", async () => {
    for (const missing of [true, false]) {
      const host = createCompletionHost({
        completion: async () => {
          throw new Error("primary offline");
        },
      });
      const f = authorizeTestRequest(host, createRequest(), {
        guard: async () => {
          throw new LlmDispatchGuardRejectedError(new Error("late revoke"));
        },
      });
      if (missing) delete host.llmService.runWithDispatchGuard;
      await expect(createChatCompletion(host, f.request)).rejects.toThrow(LlmDispatchGuardRejectedError);
      expect(host.llmService.chatCompletions).toHaveBeenCalledTimes(1);
    }
  });

  it("suppresses authorized fallback after any streaming output", async () => {
    const host = createHost(async function* () {
      yield { choices: [{ delta: { tool_calls: [{ index: 0 }] } }] };
      throw new Error("offline");
    });
    const f = authorizeTestRequest(host);
    const result = await collectStream(createChatCompletionStream(host, f.request));
    expect(result.error).toBeDefined();
    expect(host.llmService.chatCompletionsStream).toHaveBeenCalledTimes(1);
    expect(f.revalidate).not.toHaveBeenCalled();
  });

  it("executes an authorized streaming fallback once under both guards", async () => {
    const host = createHost(async function* (request) {
      if (request.providerId === "primary") throw new Error("primary offline");
      yield { model: "backup-model", choices: [{ delta: { content: "recovered" } }] };
    });
    const f = authorizeTestRequest(host);
    const result = await collectStream(createChatCompletionStream(host, f.request));
    expect(result.error).toBeUndefined();
    expect(f.revalidate).toHaveBeenCalledTimes(1);
    expect(f.guard).toHaveBeenCalledTimes(1);
    expect(host.llmService.chatCompletionsStream).toHaveBeenCalledTimes(2);
  });

  it("rejects cancellation during fallback revalidation", async () => {
    const controller = new AbortController();
    const host = createCompletionHost({
      completion: async () => {
        throw new Error("primary offline");
      },
    });
    const f = authorizeTestRequest(
      host,
      { ...createRequest(), signal: controller.signal },
      {
        revalidate: async () => {
          controller.abort(new ChatTurnCancelledError("t", "cancelled"));
        },
      },
    );
    await expect(createChatCompletion(host, f.request)).rejects.toThrow(ChatTurnCancelledError);
    expect(host.llmService.chatCompletions).toHaveBeenCalledTimes(1);
    expect(f.guard).not.toHaveBeenCalled();
  });
});
