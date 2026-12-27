import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LlmConfigFile, ModelUsageAttributionContext, ModelUsageEventRecord } from "@goatcitadel/contracts";
import {
  ModelUsageAccountingService,
  ModelUsageDispatchPersistenceError,
  ModelUsageSettlementError,
} from "@goatcitadel/gateway-core";
import { Storage } from "@goatcitadel/storage";
import { LlmService } from "./llm-service.js";
import type { SecretStoreService } from "./secret-store-service.js";
import { RemoteWorkerToolModelBudgetRuntime } from "./remote-worker-tool-model-budget-runtime.js";
import type { RemoteWorkerToolModelBudgetInput } from "./remote-worker-effect-runtime.js";

// Keep provider fixtures explicit; real transport tests use the pinned implementation.
vi.mock("./llm-provider-fetch.js", () => ({
  fetchLlmProvider: (url: string, init: RequestInit) => globalThis.fetch(url, init),
}));

const storages: Storage[] = [];
const roots: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  for (const storage of storages.splice(0)) storage.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function createHarness(
  config: LlmConfigFile,
  secretStore = createNoopSecretStore(),
): {
  service: LlmService;
  storage: Storage;
} {
  const root = path.join(os.tmpdir(), `goatcitadel-llm-usage-${randomUUID()}`);
  fs.mkdirSync(root, { recursive: true });
  roots.push(root);
  const storage = new Storage({
    dbPath: path.join(root, "storage.db"),
    transcriptsDir: path.join(root, "transcripts"),
    auditDir: path.join(root, "audit"),
  });
  storages.push(storage);
  const accounting = new ModelUsageAccountingService(
    storage.modelUsageEvents,
    `gateway-test-${randomUUID()}`,
    60_000,
    60_000,
  );
  return {
    storage,
    service: new LlmService(config, {}, { secretStore, modelUsageAccounting: accounting }),
  };
}

function openAiResponsesConfig(): LlmConfigFile {
  return {
    activeProviderId: "openai",
    activeModel: "gpt-5.4",
    providers: [
      {
        providerId: "openai",
        label: "OpenAI",
        baseUrl: "https://api.openai.com/v1",
        apiStyle: "openai-responses",
        defaultModel: "gpt-5.4",
        apiKey: "test-key",
      },
    ],
  };
}

function openAiChatConfig(): LlmConfigFile {
  return {
    activeProviderId: "openai",
    activeModel: "gpt-4.1",
    providers: [
      {
        providerId: "openai",
        label: "OpenAI",
        baseUrl: "https://api.openai.com/v1",
        apiStyle: "openai-chat-completions",
        defaultModel: "gpt-4.1",
        apiKey: "test-key",
      },
    ],
  };
}

function bedrockConfig(): LlmConfigFile {
  return {
    activeProviderId: "bedrock",
    activeModel: "us.amazon.nova-pro-v1:0",
    providers: [
      {
        providerId: "bedrock",
        label: "Amazon Bedrock",
        baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
        apiStyle: "bedrock-messages",
        defaultModel: "us.amazon.nova-pro-v1:0",
        authMode: "aws-bedrock-api-key",
        apiKey: "test-key",
      },
    ],
  };
}

function codexConfig(): LlmConfigFile {
  return {
    activeProviderId: "openai-codex",
    activeModel: "gpt-5.5",
    providers: [
      {
        providerId: "openai-codex",
        label: "OpenAI Codex",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        apiStyle: "openai-codex-responses",
        defaultModel: "gpt-5.5",
        authMode: "codex-oauth",
      },
    ],
  };
}

function attribution(operationId: string): ModelUsageAttributionContext {
  return {
    operationId,
    dispatchGeneration: `${operationId}:generation-1`,
    workspaceId: "workspace-usage-test",
    sessionId: "session-usage-test",
    turnId: "turn-usage-test",
  };
}

function onlyUsageRecord(storage: Storage): ModelUsageEventRecord {
  const result = storage.modelUsageEvents.list({ workspaceId: "workspace-usage-test" });
  expect(result.items).toHaveLength(1);
  return result.items[0]!;
}

function failNextSettlement(storage: Storage) {
  return vi.spyOn(storage.modelUsageEvents, "finalizeAndProject").mockImplementationOnce(() => {
    throw new Error("injected canonical settlement persistence fault");
  });
}

describe("worker tool model dispatch lifetime", () => {
  it.each([
    "budget_denied",
    "tool_returned",
    "execution_revoked",
    "tool_returned_during_authority",
    "tool_returned_during_budget",
  ] as const)(
    "blocks HTTP when %s",
    async (scenario) => {
      const { service, storage } = createHarness(openAiResponsesConfig());
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      let executionActive = true;
      let releaseCheck!: () => void,
        enteredCheck!: () => void,
        executionChecks = 0;
      const released = new Promise<void>((resolve) => {
        releaseCheck = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        enteredCheck = resolve;
      });
      const checkExecution = async () => {
        if (!executionActive) throw new Error("Execution revoked.");
        if (++executionChecks > 1 && scenario === "tool_returned_during_authority") {
          enteredCheck();
          await released;
        }
      };
      const reconcile = vi.fn(async () => {});
      const authorize = vi.fn(async (input: { usageEventId: string }) => {
        expect(storage.modelUsageEvents.findByEventId(input.usageEventId)?.transportStatus).toBe("intent");
        if (scenario === "tool_returned_during_authority") return;
        if (scenario === "tool_returned_during_budget") {
          enteredCheck();
          await released;
          return;
        }
        throw new Error("Operator budget exhausted.");
      });
      const runtime = new RemoteWorkerToolModelBudgetRuntime({
        llm: service,
        storage: {
          remoteWorkerAssignments: {
            resolveActiveChatExecution: async () => ({
              authority: {
                assignment: {
                  manifest: {
                    workspaceId: "unused",
                    executionWorkspaceId: "workspace-usage-test",
                    sessionId: "session-usage-test",
                    turnId: "turn-usage-test",
                    durableRunId: "worker-run",
                    taskId: "worker-task",
                  },
                },
                generation: { workerId: "worker-a" },
              },
              workload: { contextSnapshotSha256: "a".repeat(64) },
            }),
          },
          remoteWorkerBudgets: { authorizeToolAttempt: authorize, reconcileToolAttempts: reconcile },
        } as unknown as ConstructorParameters<typeof RemoteWorkerToolModelBudgetRuntime>[0]["storage"],
      });
      const input = {
        fence: {
          registryWorkspaceId: "default",
          assignmentId: "worker-assignment",
          assignmentGeneration: 1,
          leaseTokenSha256: "b".repeat(64),
          protectedAuthority: {},
        },
        intent: {
          intentId: "tool-intent",
          effectSelector: "fs.read",
          canonicalArgsSha256: "c".repeat(64),
          workerIdempotencyKey: "tool-intent-key",
        },
        checkExecution,
      } as unknown as RemoteWorkerToolModelBudgetInput;
      const request = {
        model: "gpt-5.4",
        max_tokens: 16,
        messages: [{ role: "user" as const, content: "Helper request" }],
      };
      if (scenario === "budget_denied") {
        await expect(runtime.run(input, () => service.chatCompletions(request))).rejects.toThrow(
          "Operator budget exhausted.",
        );
        expect(authorize).toHaveBeenCalledOnce();
      } else if (scenario === "tool_returned") {
        const stream = await runtime.run(input, async () => service.chatCompletionsStream(request));
        await expect(stream.next()).rejects.toThrow("Worker tool execution has ended.");
        expect(authorize).not.toHaveBeenCalled();
      } else if (scenario === "tool_returned_during_authority" || scenario === "tool_returned_during_budget") {
        let failure!: Promise<unknown>;
        await runtime.run(input, async () => {
          failure = service.chatCompletions(request).then(
            () => undefined,
            (error) => error,
          );
          await entered;
        });
        releaseCheck();
        await expect(failure).resolves.toMatchObject({ message: "Worker tool execution has ended." });
        expect(authorize).toHaveBeenCalledTimes(scenario === "tool_returned_during_budget" ? 1 : 0);
      } else {
        await expect(
          runtime.run(input, async () => {
            executionActive = false;
            return service.chatCompletions(request);
          }),
        ).rejects.toThrow("Execution revoked.");
        expect(authorize).not.toHaveBeenCalled();
      }
      expect(fetchMock).not.toHaveBeenCalled();
      expect(reconcile).toHaveBeenCalledTimes(2);
      expect(onlyUsageRecord(storage)).toMatchObject({
        parentOperationId: "worker-tool:tool-intent",
        workerId: "worker-a",
        transportStatus: "dispatch_unknown",
        terminalOutcome: "failed_before_usage",
        dispatchReconciliation: "confirmed_not_dispatched",
      });
    },
    60_000,
  ); // Includes fresh on-disk schema initialization for each case.
});

async function consume(stream: AsyncGenerator<Record<string, unknown>>): Promise<void> {
  for await (const _chunk of stream) {
    // Drain the provider stream through terminal settlement.
  }
}

describe("LlmService canonical transport accounting", () => {
  it.each([false, true])("persists governed tool lineage before transport (stream=%s)", async (stream) => {
    const { service, storage } = createHarness(openAiChatConfig());
    const lineage = {
      workspaceId: "workspace-tool",
      sessionId: "session-tool",
      turnId: "turn-tool",
      durableRunId: "run-tool",
      taskId: "task-tool",
      workerId: "worker-tool",
      parentOperationId: "effect-tool",
      contextIntentHash: "a".repeat(64),
    };
    const completion = {
      id: "reply",
      model: "gpt-4.1",
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          ...(stream ? { delta: { content: "done" } } : { message: { role: "assistant", content: "done" } }),
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
    };
    const fetch = vi.fn(
      async () =>
        new Response(stream ? `data: ${JSON.stringify(completion)}\n\ndata: [DONE]\n\n` : JSON.stringify(completion), {
          headers: { "content-type": stream ? "text/event-stream" : "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetch);
    const guard = vi.fn(async (attempt) => {
      expect(storage.modelUsageEvents.findByEventId(attempt.usageEventId)).toMatchObject({
        ...lineage,
        operationId: "tool-utility",
        transportStatus: "intent",
      });
      expect(attempt.attribution).toMatchObject(lineage);
    });
    const request = {
      providerId: "openai",
      model: "gpt-4.1",
      max_tokens: 128,
      messages: [{ role: "user" as const, content: "Read the task context." }],
    };
    await service.runWithDispatchAuthority(lineage, guard, async () => {
      if (stream)
        await consume(service.chatCompletionsStream(request, { operationId: "tool-utility", callKind: "utility" }));
      else await service.chatCompletions(request, { operationId: "tool-utility", callKind: "utility" });
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(guard).toHaveBeenCalledOnce();
    const events = storage.modelUsageEvents.list({ workspaceId: lineage.workspaceId }).items;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      ...lineage,
      terminalOutcome: "succeeded",
      operationId: "tool-utility",
      callKind: "utility",
    });
  });

  it("rejects a tool model request that tries to charge another execution before creating an intent", async () => {
    const { service, storage } = createHarness(openAiChatConfig());
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(
      service.runWithDispatchAuthority(
        { workerId: "owner" },
        async () => {},
        () =>
          service.chatCompletions(
            { model: "gpt-4.1", messages: [{ role: "user", content: "hello" }] },
            { operationId: "foreign", workerId: "other" },
          ),
      ),
    ).rejects.toThrow("governed execution lineage");
    expect(fetch).not.toHaveBeenCalled();
    expect(storage.modelUsageEvents.list().items).toEqual([]);
  });

  it("passes the Bedrock inferenceConfig output cap to a dispatch guard that requires one", async () => {
    const { service, storage } = createHarness(bedrockConfig());
    const fetch = vi.fn(
      async (_url: string, _init: RequestInit) =>
        new Response(
          JSON.stringify({
            output: { message: { role: "assistant", content: [{ text: "ok" }] } },
            stopReason: "end_turn",
            usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 },
          }),
          { headers: { "content-type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetch);
    const guard = vi.fn(async (input: { effectiveOutputTokenCap?: number }) => {
      if (typeof input.effectiveOutputTokenCap !== "number" || input.effectiveOutputTokenCap > 256) {
        throw new Error("output budget missing");
      }
    });
    const completion = await service.chatCompletionsWithDispatchGuard(
      {
        providerId: "bedrock",
        model: "us.amazon.nova-pro-v1:0",
        messages: [{ role: "user", content: "hello" }],
        max_tokens: 256,
      },
      attribution("guard-bedrock"),
      guard,
    );
    expect(guard).toHaveBeenCalledOnce();
    expect(guard.mock.calls[0]?.[0].effectiveOutputTokenCap).toBe(256);
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)).inferenceConfig).toEqual({ maxTokens: 256 });
    expect((completion.choices?.[0]?.message as { content?: unknown })?.content).toBe("ok");
    expect(onlyUsageRecord(storage)).toMatchObject({ effectiveOutputTokenCap: 256, terminalOutcome: "succeeded" });
  });

  it("checks a server-owned dispatch guard after persisting usage intent and before sending", async () => {
    const { service, storage } = createHarness(openAiChatConfig());
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const guard = vi.fn(async (input) => {
      expect(storage.modelUsageEvents.findByEventId(input.usageEventId)?.transportStatus).toBe("intent");
      expect(input.route.providerId).toBe("openai");
      expect(input.route).not.toHaveProperty("apiKey");
      expect(input.effectiveOutputTokenCap).toBe(128);
      throw new Error("budget revoked");
    });
    await expect(
      service.chatCompletionsWithDispatchGuard(
        {
          providerId: "openai",
          model: "gpt-4.1",
          messages: [{ role: "user", content: "hello" }],
          max_tokens: 128,
        },
        attribution("guard-denied"),
        guard,
      ),
    ).rejects.toThrow("budget revoked");
    expect(guard).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    expect(
      storage.modelUsageEvents.listOperationAttemptsForUpdate("guard-denied", "guard-denied:generation-1"),
    ).toEqual([
      expect.objectContaining({
        transportStatus: "dispatch_unknown",
        dispatchReconciliation: "confirmed_not_dispatched",
        terminalOutcome: "failed_before_usage",
        dispatchReconciledBy: expect.stringMatching(/^gateway-test-/),
      }),
    ]);
  });

  it("keeps dispatch guards separate across concurrent completions and retains a single usage owner", async () => {
    const { service, storage } = createHarness(openAiChatConfig());
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              model: "gpt-4.1",
              choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 4, completion_tokens: 1 },
            }),
            { headers: { "content-type": "application/json" } },
          ),
      ),
    );
    const request = {
      providerId: "openai",
      model: "gpt-4.1",
      messages: [{ role: "user" as const, content: "hello" }],
      max_tokens: 128,
    };
    const guards = ["guard-a", "guard-b"].map((operation) =>
      vi.fn(async (input) => {
        await Promise.resolve();
        expect(input.attribution.operationId).toBe(operation);
      }),
    );
    const results = await Promise.all(
      guards.map((guard, index) =>
        service.chatCompletionsWithDispatchGuard(request, attribution(index === 0 ? "guard-a" : "guard-b"), guard),
      ),
    );
    for (let i = 0; i < results.length; i++) {
      expect(guards[i]).toHaveBeenCalledOnce();
      expect(results[i]?.modelUsageEventIds).toHaveLength(1);
    }
    expect(storage.modelUsageEvents.list({ workspaceId: "workspace-usage-test" }).items).toHaveLength(2);
  });

  it("guards every call in a multi-call workflow and records denial before HTTP dispatch", async () => {
    const { service, storage } = createHarness(openAiChatConfig());
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            model: "gpt-4.1",
            choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 4, completion_tokens: 1 },
          }),
          { headers: { "content-type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetch);
    const request = {
      providerId: "openai",
      model: "gpt-4.1",
      messages: [{ role: "user" as const, content: "hello" }],
      max_tokens: 128,
    };
    const seen: string[] = [];
    await expect(
      service.runWithDispatchGuard(
        async (attempt) => {
          seen.push(attempt.attribution.operationId!);
          if (seen.length > 2) throw new Error("combined request cap reached");
        },
        async () => {
          await service.chatCompletions(request, { ...attribution("utility"), callKind: "memory_distillation" });
          await service.chatCompletions(request, attribution("answer"));
          await service.chatCompletions(request, attribution("tool-followup"));
        },
      ),
    ).rejects.toThrow("combined request cap reached");
    expect(seen).toEqual(["utility", "answer", "tool-followup"]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(storage.modelUsageEvents.list({ workspaceId: "workspace-usage-test" }).items).toHaveLength(3);
    expect(
      storage.modelUsageEvents.listOperationAttemptsForUpdate("tool-followup", "tool-followup:generation-1"),
    ).toEqual([
      expect.objectContaining({
        dispatchReconciliation: "confirmed_not_dispatched",
        terminalOutcome: "failed_before_usage",
      }),
    ]);
  });

  it("rechecks lazy provider streams after the creating scope ends without leaking authority", async () => {
    const { service, storage } = createHarness(openAiChatConfig());
    const fetch = vi.fn(
      async () =>
        new Response(
          [
            'data: {"model":"gpt-4.1","choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":1}}',
            "",
            "data: [DONE]",
            "",
            "",
          ].join("\n"),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    vi.stubGlobal("fetch", fetch);
    const request = {
      providerId: "openai",
      model: "gpt-4.1",
      messages: [{ role: "user" as const, content: "hello" }],
      max_tokens: 128,
    };
    let revoked = false;
    const parent = vi.fn(async () => {
      if (revoked) throw new Error("revoked before stream consumption");
    });
    const stream = await service.runWithDispatchGuard(parent, async () =>
      service.streamWithDispatchGuard(
        async () => {},
        () => service.chatCompletionsStream(request, attribution("deferred")),
      ),
    );
    revoked = true;
    await expect(stream.next()).rejects.toThrow("revoked before stream consumption");
    expect(fetch).not.toHaveBeenCalled();
    expect(storage.modelUsageEvents.listOperationAttemptsForUpdate("deferred", "deferred:generation-1")).toEqual([
      expect.objectContaining({ dispatchReconciliation: "confirmed_not_dispatched" }),
    ]);
    for await (const chunk of service.chatCompletionsStream(request, attribution("separate"))) void chunk;
    expect(fetch).toHaveBeenCalledOnce();
    expect(parent).toHaveBeenCalledOnce();
  });

  it.each([
    {
      name: "chat JSON",
      config: openAiChatConfig,
      response: () =>
        new Response(
          JSON.stringify({
            model: "gpt-4.1",
            choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 4, completion_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      run: (service: LlmService) =>
        service.chatCompletions(
          { providerId: "openai", model: "gpt-4.1", messages: [{ role: "user", content: "hello" }] },
          attribution("settlement-chat-json"),
        ),
    },
    {
      name: "chat stream",
      config: openAiChatConfig,
      response: () =>
        new Response(
          [
            'data: {"id":"chat-stream","model":"gpt-4.1","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":1}}',
            "data: [DONE]",
            "",
          ].join("\n\n"),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
      run: (service: LlmService) =>
        consume(
          service.chatCompletionsStream(
            { providerId: "openai", model: "gpt-4.1", messages: [{ role: "user", content: "hello" }] },
            attribution("settlement-chat-stream"),
          ),
        ),
    },
    {
      name: "Responses JSON",
      config: openAiResponsesConfig,
      response: () =>
        new Response(
          JSON.stringify({
            id: "response-json",
            status: "completed",
            model: "gpt-5.4",
            output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
            usage: { input_tokens: 4, output_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      run: (service: LlmService) =>
        service.chatCompletions(
          { providerId: "openai", model: "gpt-5.4", messages: [{ role: "user", content: "hello" }] },
          attribution("settlement-responses-json"),
        ),
    },
    {
      name: "Responses stream",
      config: openAiResponsesConfig,
      response: () =>
        new Response(
          [
            'data: {"type":"response.completed","response":{"id":"response-stream","status":"completed","model":"gpt-5.4","output":[],"usage":{"input_tokens":4,"output_tokens":1}}}',
            "data: [DONE]",
            "",
          ].join("\n\n"),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
      run: (service: LlmService) =>
        consume(
          service.chatCompletionsStream(
            { providerId: "openai", model: "gpt-5.4", messages: [{ role: "user", content: "hello" }] },
            attribution("settlement-responses-stream"),
          ),
        ),
    },
    {
      name: "image generation",
      config: openAiResponsesConfig,
      response: () =>
        new Response(
          JSON.stringify({
            model: "gpt-image-2",
            data: [{ b64_json: "aW1hZ2U=" }],
            usage: { input_tokens: 4, output_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      run: (service: LlmService) =>
        service.generateImage(
          { providerId: "openai", model: "gpt-image-2", prompt: "goat" },
          attribution("settlement-image-generation"),
        ),
    },
    {
      name: "image edit",
      config: openAiResponsesConfig,
      response: () =>
        new Response(
          JSON.stringify({
            model: "gpt-image-2",
            data: [{ b64_json: "aW1hZ2U=" }],
            usage: { input_tokens: 4, output_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      run: (service: LlmService) =>
        service.generateImage(
          {
            providerId: "openai",
            model: "gpt-image-2",
            prompt: "edit goat",
            referenceImages: [{ bytesBase64: "aW1hZ2U=", mimeType: "image/png", fileName: "goat.png" }],
          },
          attribution("settlement-image-edit"),
        ),
    },
  ])(
    "surfaces $name settlement failure without reclassifying the accepted attempt",
    async ({ config, response, run }) => {
      const { service, storage } = createHarness(config());
      const settlement = failNextSettlement(storage);
      vi.stubGlobal("fetch", vi.fn(async () => response()) as typeof fetch);

      await expect(run(service)).rejects.toBeInstanceOf(ModelUsageSettlementError);

      expect(settlement).toHaveBeenCalledTimes(1);
      expect(onlyUsageRecord(storage)).toMatchObject({
        transportStatus: "accepted",
        terminalOutcome: "in_flight",
      });
    },
  );

  it.each([
    {
      name: "Chat Completions",
      config: openAiChatConfig,
      providerId: "openai",
      model: "gpt-4.1",
      operationId: "early-return-chat-stream",
      body: [
        'data: {"id":"early-chat","model":"gpt-4.1","choices":[{"index":0,"delta":{"content":"partial"}}]}',
        "data: [DONE]",
        "",
      ].join("\n\n"),
    },
    {
      name: "Responses",
      config: openAiResponsesConfig,
      providerId: "openai",
      model: "gpt-5.4",
      operationId: "early-return-responses-stream",
      body: [
        'data: {"type":"response.output_text.delta","response_id":"early-response","item_id":"item-1","delta":"partial"}',
        'data: {"type":"response.completed","response":{"id":"early-response","status":"completed","model":"gpt-5.4","output":[],"usage":{"input_tokens":4,"output_tokens":1}}}',
        "data: [DONE]",
        "",
      ].join("\n\n"),
    },
  ])("surfaces the exact $name cancellation settlement fault on early iterator return", async (fixture) => {
    const { service, storage } = createHarness(fixture.config());
    const persistenceFailure = new Error(`injected ${fixture.name} cancellation settlement persistence fault`);
    const settlement = vi.spyOn(storage.modelUsageEvents, "finalizeAndProject").mockImplementationOnce(() => {
      throw persistenceFailure;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(fixture.body, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
      ) as typeof fetch,
    );
    const stream = service.chatCompletionsStream(
      {
        providerId: fixture.providerId,
        model: fixture.model,
        messages: [{ role: "user", content: "hello" }],
      },
      attribution(fixture.operationId),
    );

    const first = await stream.next();
    expect(first).toMatchObject({ done: false });

    let failure: unknown;
    try {
      await stream.return(undefined);
    } catch (error) {
      failure = error;
    }

    const accepted = onlyUsageRecord(storage);
    expect(failure).toBeInstanceOf(ModelUsageSettlementError);
    expect(failure).toMatchObject({
      eventId: accepted.eventId,
      intendedOutcome: "cancelled",
      cause: persistenceFailure,
    });
    expect(settlement).toHaveBeenCalledTimes(1);
    expect(accepted).toMatchObject({
      transportStatus: "accepted",
      terminalOutcome: "in_flight",
      dispatchOwnerId: expect.stringMatching(/^gateway-test-/),
      dispatchLeaseExpiresAt: expect.any(String),
    });
  });

  it("wraps accepted lease-renewal persistence faults as authoritative during streaming", async () => {
    const { service, storage } = createHarness(openAiChatConfig());
    let nowMs = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => {
      nowMs += 60_000;
      return nowMs;
    });
    const renewFailure = new Error("injected accepted lease-renewal persistence fault");
    const renew = vi.spyOn(storage.modelUsageEvents, "renewTransportLease").mockImplementationOnce(() => {
      throw renewFailure;
    });
    const fetchMock = vi.fn(
      async () =>
        new Response(
          [
            'data: {"id":"renew-fault","model":"gpt-4.1","choices":[{"index":0,"delta":{"content":"partial"}}]}',
            "data: [DONE]",
            "",
          ].join("\n\n"),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock as typeof fetch);

    let failure: unknown;
    try {
      await consume(
        service.chatCompletionsStream(
          { providerId: "openai", model: "gpt-4.1", messages: [{ role: "user", content: "hello" }] },
          attribution("renew-accepted-lease-fault"),
        ),
      );
    } catch (error) {
      failure = error;
    } finally {
      clock.mockRestore();
    }

    expect(failure).toBeInstanceOf(ModelUsageDispatchPersistenceError);
    expect(failure).toMatchObject({ action: "renew_accepted_lease", cause: renewFailure });
    expect(renew).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onlyUsageRecord(storage)).toMatchObject({
      transportStatus: "accepted",
      terminalOutcome: "failed_before_usage",
    });
  });

  it("surfaces failed-attempt settlement persistence over the original transport rejection", async () => {
    const { service, storage } = createHarness(openAiChatConfig());
    const settlement = failNextSettlement(storage);
    const providerError = new Error("provider transport rejected");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw providerError;
      }) as typeof fetch,
    );

    let failure: unknown;
    try {
      await service.chatCompletions(
        { providerId: "openai", model: "gpt-4.1", messages: [{ role: "user", content: "hello" }] },
        attribution("settlement-provider-rejection"),
      );
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(ModelUsageSettlementError);
    expect(failure).toMatchObject({ intendedOutcome: "failed_before_usage", cause: expect.any(Error) });
    expect(settlement).toHaveBeenCalledTimes(1);
    expect(onlyUsageRecord(storage)).toMatchObject({
      transportStatus: "accepted",
      terminalOutcome: "in_flight",
    });
  });

  it.each(["JSON", "multipart"] as const)(
    "observes a fast %s transport rejection while durable acceptance is pending",
    async (transportKind) => {
      const { service, storage } = createHarness(
        transportKind === "JSON" ? openAiChatConfig() : openAiResponsesConfig(),
      );
      const originalAccept = storage.modelUsageEvents.acceptTransport.bind(storage.modelUsageEvents);
      let releaseAccept: (() => void) | undefined;
      const accept = vi
        .spyOn(storage.modelUsageEvents, "acceptTransport")
        .mockImplementationOnce((eventId, ownerId, expiresAt) => {
          const delayed = new Promise<ModelUsageEventRecord>((resolve) => {
            releaseAccept = () => resolve(originalAccept(eventId, ownerId, expiresAt));
          });
          return delayed as never;
        });
      const transportFailure = new Error(`fast ${transportKind} transport rejection`);
      const pendingFetch = Promise.reject<Response>(transportFailure);
      const pendingCatch = vi.spyOn(pendingFetch, "catch");
      const fetchMock = vi.fn(() => pendingFetch);
      vi.stubGlobal("fetch", fetchMock as typeof fetch);

      const request =
        transportKind === "JSON"
          ? service.chatCompletions(
              { providerId: "openai", model: "gpt-4.1", messages: [{ role: "user", content: "hello" }] },
              attribution("fast-json-transport-rejection"),
            )
          : service.generateImage(
              {
                providerId: "openai",
                model: "gpt-image-2",
                prompt: "edit goat",
                referenceImages: [{ bytesBase64: "aW1hZ2U=", mimeType: "image/png", fileName: "goat.png" }],
              },
              attribution("fast-multipart-transport-rejection"),
            );

      for (let attempt = 0; attempt < 20 && fetchMock.mock.calls.length === 0; attempt += 1) {
        await Promise.resolve();
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(accept).toHaveBeenCalledTimes(1);
      expect(pendingCatch).toHaveBeenCalledTimes(1);

      releaseAccept?.();
      await expect(request).rejects.toBe(transportFailure);
    },
  );

  it("surfaces intent-abandon persistence over a synchronous fetch error", async () => {
    const { service, storage } = createHarness(openAiChatConfig());
    const abandon = vi.spyOn(storage.modelUsageEvents, "abandonTransportIntent").mockImplementationOnce(() => {
      throw new Error("injected abandon persistence fault");
    });
    const providerError = new TypeError("invalid synchronous fetch input");
    const fetchMock = vi.fn(() => {
      throw providerError;
    });
    vi.stubGlobal("fetch", fetchMock as typeof fetch);

    let failure: unknown;
    try {
      await service.chatCompletions(
        { providerId: "openai", model: "gpt-4.1", messages: [{ role: "user", content: "hello" }] },
        attribution("abandon-persistence"),
      );
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(ModelUsageDispatchPersistenceError);
    expect(failure).toMatchObject({ action: "abandon_intent", cause: expect.any(Error) });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(abandon).toHaveBeenCalledTimes(1);
    const staleIntent = storage.db
      .prepare("SELECT transport_status, terminal_outcome FROM model_usage_events LIMIT 1")
      .get<{ transport_status: string; terminal_outcome: string }>();
    expect(staleIntent).toMatchObject({
      transport_status: "intent",
      terminal_outcome: "in_flight",
    });
  });

  it("surfaces dispatch-unknown persistence when transport acceptance also fails", async () => {
    const { service, storage } = createHarness(openAiChatConfig());
    const accept = vi.spyOn(storage.modelUsageEvents, "acceptTransport").mockImplementationOnce(() => {
      throw new Error("injected transport acceptance persistence fault");
    });
    const markUnknown = vi.spyOn(storage.modelUsageEvents, "markDispatchUnknown").mockImplementationOnce(() => {
      throw new Error("injected dispatch-unknown persistence fault");
    });
    const fetchMock = vi.fn(() => Promise.resolve(new Response("{}", { status: 200 })));
    vi.stubGlobal("fetch", fetchMock as typeof fetch);

    let failure: unknown;
    try {
      await service.chatCompletions(
        { providerId: "openai", model: "gpt-4.1", messages: [{ role: "user", content: "hello" }] },
        attribution("mark-dispatch-unknown-persistence"),
      );
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(ModelUsageDispatchPersistenceError);
    expect(failure).toMatchObject({ action: "mark_dispatch_unknown", cause: expect.any(Error) });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(accept).toHaveBeenCalledTimes(1);
    expect(markUnknown).toHaveBeenCalledTimes(1);
    const staleIntent = storage.db
      .prepare("SELECT transport_status, terminal_outcome FROM model_usage_events LIMIT 1")
      .get<{ transport_status: string; terminal_outcome: string }>();
    expect(staleIntent).toMatchObject({
      transport_status: "intent",
      terminal_outcome: "in_flight",
    });
  });

  it("marks a failed acceptance dispatch unknown, drains the pending fetch, and blocks same-generation redispatch", async () => {
    const { service, storage } = createHarness(openAiChatConfig());
    const acceptanceFailure = new Error("injected transport acceptance persistence fault");
    const accept = vi.spyOn(storage.modelUsageEvents, "acceptTransport").mockImplementationOnce(() => {
      throw acceptanceFailure;
    });
    const markUnknown = vi.spyOn(storage.modelUsageEvents, "markDispatchUnknown");
    let rejectPending: (error: Error) => void = () => undefined;
    const pendingFetch = new Promise<Response>((_resolve, reject) => {
      rejectPending = reject;
    });
    const pendingCatch = vi.spyOn(pendingFetch, "catch");
    const fetchMock = vi.fn(() => pendingFetch);
    vi.stubGlobal("fetch", fetchMock as typeof fetch);

    let failure: unknown;
    try {
      await service.chatCompletions(
        { providerId: "openai", model: "gpt-4.1", messages: [{ role: "user", content: "hello" }] },
        attribution("mark-dispatch-unknown-success"),
      );
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({
      name: "ModelUsageDispatchUncertainError",
      cause: acceptanceFailure,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(accept).toHaveBeenCalledTimes(1);
    expect(markUnknown).toHaveBeenCalledTimes(1);
    expect(pendingCatch).toHaveBeenCalledTimes(1);
    expect(onlyUsageRecord(storage)).toMatchObject({
      transportStatus: "dispatch_unknown",
      terminalOutcome: "in_flight",
      dispatchUncertaintyReason: "transport_acceptance_persistence_failed",
    });

    rejectPending(new Error("pending provider fetch aborted after acceptance persistence failed"));
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("records billed malformed standard image responses before adaptation rejects them", async () => {
    const { service, storage } = createHarness(openAiResponsesConfig());
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              model: "gpt-image-2-2026-07-01",
              usage: {
                input_tokens: 40,
                output_tokens: 5,
                cost_usd: 0.25,
                cost_source: "gateway_estimate",
              },
              data: [{ b64_json: "not-valid-base64!" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ) as typeof fetch,
    );

    await expect(
      service.generateImage(
        { providerId: "openai", model: "gpt-image-2", prompt: "Malformed billed image" },
        attribution("image-malformed"),
      ),
    ).rejects.toThrow("valid base64");

    expect(onlyUsageRecord(storage)).toMatchObject({
      callKind: "image_generation",
      effectiveModelId: "gpt-image-2-2026-07-01",
      inputTokens: 40,
      outputTokens: 5,
      costUsd: 0.25,
      costSource: "provider_reported",
      pricingSource: "provider_reported",
      terminalOutcome: "failed_after_usage",
    });
  });

  it("preserves Codex image completed effective-model drift and billed failure evidence", async () => {
    const secretStore = createCodexSecretStore();
    const success = createHarness(codexConfig(), secretStore);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            [
              'data: {"type":"response.output_item.done","item":{"type":"image_generation_call","result":"aW1hZ2U="}}',
              'data: {"type":"response.completed","response":{"model":"gpt-image-2-2026-07-01","output":[],"usage":{"input_tokens":10,"output_tokens":2,"cost_usd":0.04}}}',
              "data: [DONE]",
              "",
            ].join("\n\n"),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
      ) as typeof fetch,
    );

    // Codex images run through a Responses coordinator, so `response.model` names that request,
    // not the image tool. The result keeps the pinned image model (it becomes visual provenance);
    // the provider-reported drift stays on the billed usage record.
    await expect(
      success.service.generateImage(
        { providerId: "openai-codex", model: "gpt-image-2", prompt: "Codex image" },
        attribution("codex-image-success"),
      ),
    ).resolves.toMatchObject({ model: "gpt-image-2" });
    expect(onlyUsageRecord(success.storage)).toMatchObject({
      effectiveModelId: "gpt-image-2-2026-07-01",
      costUsd: 0.04,
      terminalOutcome: "succeeded",
    });

    const failure = createHarness(codexConfig(), secretStore);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            [
              'data: {"type":"response.failed","response":{"model":"gpt-image-2-2026-07-02","usage":{"input_tokens":12,"output_tokens":1,"cost_usd":0.03},"error":{"message":"image failed after billing"}}}',
              "data: [DONE]",
              "",
            ].join("\n\n"),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
      ) as typeof fetch,
    );

    await expect(
      failure.service.generateImage(
        { providerId: "openai-codex", model: "gpt-image-2", prompt: "Fail billed image" },
        attribution("codex-image-failure"),
      ),
    ).rejects.toThrow("image failed after billing");
    expect(onlyUsageRecord(failure.storage)).toMatchObject({
      effectiveModelId: "gpt-image-2-2026-07-02",
      inputTokens: 12,
      outputTokens: 1,
      costUsd: 0.03,
      terminalOutcome: "failed_after_usage",
    });
  });

  it.each(["json", "sse"] as const)(
    "estimates trusted cost and effective model for token-bearing Responses %s failures",
    async (mode) => {
      const { service, storage } = createHarness(openAiResponsesConfig());
      const responsePayload = {
        id: `response-failed-${mode}`,
        status: "failed",
        model: "gpt-5.4-2026-03-05",
        usage: {
          input_tokens: 100,
          output_tokens: 10,
          input_tokens_details: { cached_tokens: 0 },
        },
        error: { code: "provider_failure", message: `failed ${mode}` },
      };
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          mode === "json"
            ? new Response(JSON.stringify(responsePayload), {
                status: 200,
                headers: { "content-type": "application/json" },
              })
            : new Response(
                [
                  `data: ${JSON.stringify({ type: "response.failed", response: responsePayload })}`,
                  "",
                  "data: [DONE]",
                  "",
                ].join("\n"),
                { status: 200, headers: { "content-type": "text/event-stream" } },
              ),
        ) as typeof fetch,
      );

      if (mode === "json") {
        await expect(
          service.chatCompletions(
            { providerId: "openai", model: "gpt-5.4", messages: [{ role: "user", content: "fail" }] },
            attribution(`responses-failure-${mode}`),
          ),
        ).rejects.toThrow(`failed ${mode}`);
      } else {
        await expect(async () => {
          for await (const _chunk of service.chatCompletionsStream(
            { providerId: "openai", model: "gpt-5.4", messages: [{ role: "user", content: "fail" }] },
            attribution(`responses-failure-${mode}`),
          )) {
            // consume
          }
        }).rejects.toThrow(`failed ${mode}`);
      }

      expect(onlyUsageRecord(storage)).toMatchObject({
        effectiveModelId: "gpt-5.4-2026-03-05",
        inputTokens: 100,
        outputTokens: 10,
        cachedInputTokens: 0,
        costUsd: 0.0004,
        costSource: "gateway_estimate",
        pricingSource: "gateway_estimate",
        terminalOutcome: "failed_after_usage",
      });
    },
  );

  it("leaves failed Responses cost unknown when the provider reports a non-equivalent model", async () => {
    const { service, storage } = createHarness(openAiResponsesConfig());
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              status: "failed",
              model: "unpriced-provider-model",
              usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 0 } },
              error: { message: "model drift failure" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ) as typeof fetch,
    );

    await expect(
      service.chatCompletions(
        { providerId: "openai", model: "gpt-5.4", messages: [{ role: "user", content: "fail" }] },
        attribution("responses-model-drift"),
      ),
    ).rejects.toThrow("model drift failure");

    const record = onlyUsageRecord(storage);
    expect(record).toMatchObject({
      effectiveModelId: "unpriced-provider-model",
      inputTokens: 100,
      outputTokens: 10,
      costSource: "not_available",
      pricingSource: "not_available",
      terminalOutcome: "failed_after_usage",
    });
    expect(record.costUsd).toBeUndefined();
  });
});

function createNoopSecretStore(): SecretStoreService {
  return {
    isAvailable: () => false,
    setProviderApiKey: () => undefined,
    getProviderApiKey: () => undefined,
    deleteProviderApiKey: () => undefined,
    setSecret: () => undefined,
    getSecret: () => undefined,
    deleteSecret: () => undefined,
    status: (providerId: string) => ({ providerId, hasSecret: false, source: "none" }),
  } as unknown as SecretStoreService;
}

function createCodexSecretStore(): SecretStoreService {
  const oauth = JSON.stringify({
    accessToken: "codex-access-token",
    refreshToken: "codex-refresh-token",
    expiresAt: Date.now() + 10 * 60_000,
    updatedAt: Date.now(),
  });
  return {
    ...createNoopSecretStore(),
    isAvailable: () => true,
    getSecret: (account: string) => (account === "provider:openai-codex:oauth" ? oauth : undefined),
    async getSecretAsync(this: SecretStoreService, account: string): Promise<string | undefined> {
      return this.getSecret(account);
    },
  } as unknown as SecretStoreService;
}
