import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LlmConfigFile } from "@goatcitadel/contracts";
import { ModelUsageAccountingService } from "@goatcitadel/gateway-core";
import { Storage } from "@goatcitadel/storage";
import { LlmService } from "./llm-service.js";
import type { SecretStoreService } from "./secret-store-service.js";

// Keep provider fixtures explicit; real transport tests use the pinned implementation.
vi.mock("./llm-provider-fetch.js", () => ({
  fetchLlmProvider: (url: string, init: RequestInit) => globalThis.fetch(url, init),
}));

const WORKSPACE_ID = "workspace-usage-lease-test";
const LEASE_MS = 3_000;
const SWEEP_MS = 100;
const PROMPT = { messages: [{ role: "user" as const, content: "hello" }], max_tokens: 64 };
const IMAGE_ANSWER = JSON.stringify({
  model: "gpt-image-2",
  data: [{ b64_json: "aW1hZ2U=" }],
  usage: { input_tokens: 4, output_tokens: 1 },
});
const RESPONSES_EVENTS = events(
  { type: "response.output_text.delta", response_id: "response-1", item_id: "item-1", delta: "ok" },
  {
    type: "response.completed",
    response: { id: "response-1", status: "completed", output: [], usage: { input_tokens: 4, output_tokens: 1 } },
  },
);

let root: string;
let storage: Storage;
let accounting: ModelUsageAccountingService;

// Only the clock and the intervals are faked: accounting, storage and its recovery sweep are real.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  root = path.join(os.tmpdir(), `goatcitadel-llm-usage-lease-${randomUUID()}`);
  fs.mkdirSync(root, { recursive: true });
  storage = new Storage({
    dbPath: path.join(root, "storage.db"),
    transcriptsDir: path.join(root, "transcripts"),
    auditDir: path.join(root, "audit"),
    modelUsageRecoverySweepIntervalMs: SWEEP_MS,
  });
  accounting = new ModelUsageAccountingService(storage.modelUsageEvents, "gateway-lease-test", 60_000, LEASE_MS);
}, 60_000);

afterEach(() => {
  storage.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("an answer that takes longer than the lease of its usage record", () => {
  it.each<{
    name: string;
    provider: Provider;
    answer: string;
    run: (service: LlmService) => Promise<unknown>;
  }>([
    {
      name: "Chat Completions in one piece",
      provider: ["openai", "openai-chat-completions", "https://api.openai.com/v1", "gpt-4.1"],
      answer: JSON.stringify({
        model: "gpt-4.1",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 1 },
      }),
      run: (service) => service.chatCompletions(PROMPT, attribution("chat")),
    },
    {
      name: "a stream before its first event",
      provider: ["openai", "openai-chat-completions", "https://api.openai.com/v1", "gpt-4.1"],
      answer: events({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }),
      run: (service) => consume(service.chatCompletionsStream(PROMPT, attribution("chat-stream"))),
    },
    {
      name: "Responses in one piece",
      provider: ["openai", "openai-responses", "https://api.openai.com/v1", "gpt-5.4"],
      answer: JSON.stringify({
        id: "response-1",
        status: "completed",
        model: "gpt-5.4",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
        usage: { input_tokens: 4, output_tokens: 1 },
      }),
      run: (service) => service.chatCompletions(PROMPT, attribution("responses")),
    },
    {
      name: "a ChatGPT subscription answer that is collected into one piece",
      provider: ["openai-codex", "openai-codex-responses", "https://chatgpt.com/backend-api/codex", "gpt-5.5"],
      answer: RESPONSES_EVENTS,
      run: (service) => service.chatCompletions({ messages: PROMPT.messages }, attribution("codex")),
    },
    {
      name: "Anthropic in one piece",
      provider: ["anthropic", "anthropic-messages", "https://api.anthropic.com/v1", "claude-sonnet-4-6"],
      answer: JSON.stringify({
        id: "message-1",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 4, output_tokens: 1 },
      }),
      run: (service) => service.chatCompletions(PROMPT, attribution("anthropic")),
    },
    {
      name: "Bedrock in one piece",
      provider: [
        "bedrock",
        "bedrock-messages",
        "https://bedrock-runtime.us-east-1.amazonaws.com",
        "us.amazon.nova-pro-v1:0",
      ],
      answer: JSON.stringify({
        output: { message: { role: "assistant", content: [{ text: "ok" }] } },
        stopReason: "end_turn",
        usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 },
      }),
      run: (service) => service.chatCompletions(PROMPT, attribution("bedrock")),
    },
    {
      name: "a new picture",
      provider: ["openai", "openai-responses", "https://api.openai.com/v1", "gpt-5.4"],
      answer: IMAGE_ANSWER,
      run: (service) =>
        service.generateImage(
          { providerId: "openai", model: "gpt-image-2", prompt: "goat" },
          attribution("image-generation"),
        ),
    },
    {
      name: "a changed picture",
      provider: ["openai", "openai-responses", "https://api.openai.com/v1", "gpt-5.4"],
      answer: IMAGE_ANSWER,
      run: (service) =>
        service.generateImage(
          {
            providerId: "openai",
            model: "gpt-image-2",
            prompt: "edit goat",
            referenceImages: [{ bytesBase64: "aW1hZ2U=", mimeType: "image/png", fileName: "goat.png" }],
          },
          attribution("image-edit"),
        ),
    },
  ])("is recorded as the success it is: $name", async ({ provider, answer, run }) => {
    const headers = Promise.withResolvers<Response>();
    vi.stubGlobal("fetch", vi.fn(() => headers.promise) as typeof fetch);
    let body!: ReadableStreamDefaultController<Uint8Array>;

    const result = run(createService(provider));
    void result.catch(() => undefined);
    await vi.waitFor(() => expect(usageRecord()?.transportStatus).toBe("accepted"));
    await vi.advanceTimersByTimeAsync(4 * LEASE_MS);
    headers.resolve(
      new Response(new ReadableStream<Uint8Array>({ start: (controller) => void (body = controller) }), {
        headers: { "content-type": answer.startsWith("data:") ? "text/event-stream" : "application/json" },
      }),
    );
    await vi.advanceTimersByTimeAsync(4 * LEASE_MS);
    body.enqueue(new TextEncoder().encode(answer));
    body.close();
    await result;

    expect(usageRecord()).toMatchObject({ terminalOutcome: "succeeded" });
    // What is left is the storage's own sweep.
    expect(vi.getTimerCount()).toBe(1);
  });
});

type Provider = [
  providerId: string,
  apiStyle: LlmConfigFile["providers"][number]["apiStyle"],
  baseUrl: string,
  model: string,
];

function createService([providerId, apiStyle, baseUrl, defaultModel]: Provider): LlmService {
  const signedIn = providerId === "openai-codex";
  const oauth = JSON.stringify({
    accessToken: "codex-access-token",
    refreshToken: "codex-refresh-token",
    expiresAt: Date.now() + 10 * 60_000,
    updatedAt: Date.now(),
  });
  return new LlmService(
    {
      activeProviderId: providerId,
      activeModel: defaultModel,
      providers: [
        {
          providerId,
          label: providerId,
          baseUrl,
          apiStyle,
          defaultModel,
          ...(signedIn ? { authMode: "codex-oauth" as const } : { apiKey: "test-key" }),
          ...(providerId === "bedrock" ? { authMode: "aws-bedrock-api-key" as const } : {}),
        },
      ],
    },
    {},
    {
      modelUsageAccounting: accounting,
      secretStore: {
        isAvailable: () => signedIn,
        getProviderApiKey: () => undefined,
        getSecretAsync: async () => (signedIn ? oauth : undefined),
        status: () => ({ providerId, hasSecret: false, source: "none" }),
      } as unknown as SecretStoreService,
    },
  );
}

function attribution(operationId: string) {
  return { operationId, dispatchGeneration: `${operationId}:generation-1`, workspaceId: WORKSPACE_ID };
}

function usageRecord() {
  return storage.modelUsageEvents.list({ workspaceId: WORKSPACE_ID }).items[0];
}

function events(...items: Record<string, unknown>[]): string {
  return [...items.map((item) => `data: ${JSON.stringify(item)}`), "data: [DONE]", ""].join("\n\n");
}

async function consume(stream: AsyncGenerator<Record<string, unknown>>): Promise<void> {
  for await (const _chunk of stream) {
    // Drain the provider stream through terminal settlement.
  }
}
