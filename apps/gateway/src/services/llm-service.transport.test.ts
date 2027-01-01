import { createRequire } from "node:module";
import { setTimeout as wait } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFakeOpenAiCompatibleServer, type FakeOpenAiServer } from "../test/fake-openai-server.js";
import { createNoopSecretStore, createOpenAiCompatibleLlmService } from "../test/llm-fixtures.js";
import { LlmService } from "./llm-service.js";

/** The clock Undici times requests with. */
const undiciClock = createRequire(import.meta.url)("undici/lib/util/timers.js") as { tick(delayMs?: number): void };

let server: FakeOpenAiServer | undefined;

afterEach(async () => {
  vi.useRealTimers();
  await server?.close();
  server = undefined;
});

describe("LlmService real provider transport", () => {
  it("discovers live models through the guarded dispatcher", async () => {
    server = await startFakeOpenAiCompatibleServer();
    const service = createOpenAiCompatibleLlmService(server.baseUrl);

    const result = await service.listModelsWithSource("fake-openai");

    expect(result.source).toBe("live");
    expect(result.items.map((model) => model.id)).toEqual(["fake-chat", "fake-tools"]);
    expect(server.requests.map((request) => request.path)).toEqual(["/v1/models"]);
  });

  it("consumes a JSON completion through the guarded dispatcher", async () => {
    server = await startFakeOpenAiCompatibleServer();
    const service = createOpenAiCompatibleLlmService(server.baseUrl);

    const response = await service.chatCompletions({ messages: [{ role: "user", content: "hello" }] });

    expect(response.choices).toEqual([
      { index: 0, message: { role: "assistant", content: "fake response" }, finish_reason: "stop" },
    ]);
    expect(server.requests.map((request) => request.path)).toEqual(["/v1/chat/completions"]);
  });

  it("closes direct llama.cpp connections without changing a second provider on the same origin", async () => {
    server = await startFakeOpenAiCompatibleServer();
    const { baseUrl } = server;
    const providers = ["fake-openai", "llamacpp"].map((providerId) => ({
      providerId,
      label: providerId,
      baseUrl,
      apiStyle: "openai-chat-completions" as const,
      defaultModel: "fake-chat",
    }));
    const service = new LlmService(
      { activeProviderId: "llamacpp", activeModel: "fake-chat", providers },
      {},
      { secretStore: createNoopSecretStore() },
    );
    const messages = [{ role: "user" as const, content: "hello" }];
    try {
      await service.chatCompletions({ providerId: "fake-openai", messages });
      const response = await service.chatCompletions({ messages });
      expect(response.usage?.total_tokens).toBe(7);
      const chunks: unknown[] = [];
      for await (const chunk of service.chatCompletionsStream({ messages })) {
        chunks.push(chunk);
      }
      expect(chunks).toContainEqual(expect.objectContaining({ usage: expect.objectContaining({ total_tokens: 9 }) }));
      await service.chatCompletions({ providerId: "fake-openai", messages });
      expect(server.requests.map((request) => request.headers.connection)).toEqual([
        "keep-alive",
        "close",
        "close",
        "keep-alive",
      ]);
    } finally {
      await service.close();
    }
  });

  it("does not replay a llama.cpp POST when the server drops the response", async () => {
    server = await startFakeOpenAiCompatibleServer(() => ({
      bodyHeldUntil: Promise.reject(new Error("dropped after receiving the request")),
    }));
    const service = createOpenAiCompatibleLlmService(server.baseUrl, { providerId: "llamacpp" });
    try {
      await expect(service.chatCompletions({ messages: [{ role: "user", content: "hello" }] })).rejects.toThrow();
      expect(server.requests.map((request) => request.method)).toEqual(["POST"]);
    } finally {
      await service.close();
    }
  });

  it("waits as long as the call allows for an answer that starts late", async () => {
    let sendAnswer!: () => void;
    const held = new Promise<void>((resolve) => {
      sendAnswer = resolve;
    });
    const choices = [{ index: 0, message: { role: "assistant", content: "late" }, finish_reason: "stop" }];
    server = await startFakeOpenAiCompatibleServer(async () => {
      await held;
      return { body: { id: "late", choices } };
    });
    const service = createOpenAiCompatibleLlmService(server.baseUrl);

    const response = service
      .chatCompletions({ messages: [{ role: "user", content: "hello" }], timeoutMs: 30 * 60_000 })
      .finally(sendAnswer);
    void response.catch(() => undefined);
    await vi.waitFor(() => expect(server?.requests).toHaveLength(1));
    // Undici starts a new timer on its first tick and lets it run out on a later one.
    undiciClock.tick();
    undiciClock.tick(10 * 60_000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    sendAnswer();

    expect((await response).choices).toEqual(choices);
  });

  it("waits as long as the call allows for an answer that was opened at once", async () => {
    const held = Promise.withResolvers<void>();
    const choices = [{ index: 0, message: { role: "assistant", content: "late" }, finish_reason: "stop" }];
    server = await startFakeOpenAiCompatibleServer(() => ({
      body: { id: "late", choices },
      bodyHeldUntil: held.promise,
    }));
    const service = createOpenAiCompatibleLlmService(server.baseUrl);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

    const response = service
      .chatCompletions({ messages: [{ role: "user", content: "hello" }], timeoutMs: 30 * 60_000 })
      .finally(held.resolve);
    void response.catch(() => undefined);
    await vi.waitFor(() => expect(server?.requests).toHaveLength(1));
    await wait(50);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    undiciClock.tick();
    undiciClock.tick(10 * 60_000);
    await wait(50);
    held.resolve();

    expect((await response).choices).toEqual(choices);
  });

  it("ends an answer that was opened but not finished when the call's own time is up", async () => {
    const held = Promise.withResolvers<void>();
    server = await startFakeOpenAiCompatibleServer(() => ({ body: {}, bodyHeldUntil: held.promise }));
    const service = createOpenAiCompatibleLlmService(server.baseUrl);

    const response = service
      .chatCompletions({ messages: [{ role: "user", content: "hello" }], timeoutMs: 200 })
      .finally(held.resolve);

    await expect(response).rejects.toThrow(/due to timeout/iu);
  });

  it("consumes streamed completion frames through the guarded dispatcher", async () => {
    server = await startFakeOpenAiCompatibleServer();
    const service = createOpenAiCompatibleLlmService(server.baseUrl);
    const chunks: unknown[] = [];

    for await (const chunk of service.chatCompletionsStream({ messages: [{ role: "user", content: "hello" }] })) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ choices: [{ index: 0, delta: { content: "hello " } }] }),
        expect.objectContaining({ choices: [{ index: 0, delta: { content: "world" }, finish_reason: "stop" }] }),
      ]),
    );
    expect(server.requests.map((request) => request.path)).toEqual(["/v1/chat/completions"]);
  });

  it("sends native FormData and consumes an image-edit response through the guarded dispatcher", async () => {
    server = await startFakeOpenAiCompatibleServer((request) => {
      if (request.method === "POST" && request.path === "/v1/images/edits") {
        return { body: { data: [{ b64_json: "aW1hZ2U=" }] } };
      }
      return { status: 404, body: { error: { message: "Unexpected test endpoint" } } };
    });
    const service = createOpenAiCompatibleLlmService(server.baseUrl, {
      providerId: "openai",
      provider: { apiKey: "transport-test-only" },
    });

    const response = await service.generateImage({
      model: "gpt-image-1",
      prompt: "Edit the test image",
      referenceImages: [{ bytesBase64: "aW1hZ2U=", mimeType: "image/png", fileName: "test.png" }],
    });

    expect(response.data).toEqual([expect.objectContaining({ b64Json: "aW1hZ2U=" })]);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.path).toBe("/v1/images/edits");
    expect(server.requests[0]?.headers["content-type"]).toMatch(/^multipart\/form-data; boundary=/);
    expect(server.requests[0]?.rawBody).toContain('name="prompt"\r\n\r\nEdit the test image');
    expect(server.requests[0]?.rawBody).toContain('name="image"; filename="test.png"');
    expect(server.requests[0]?.rawBody).toContain("image");
  });
});
