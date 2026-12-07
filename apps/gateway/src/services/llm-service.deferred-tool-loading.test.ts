import type { ChatCompletionRequest, LlmConfigFile } from "@goatcitadel/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNoopSecretStore } from "../test/llm-fixtures.js";
import { LlmService } from "./llm-service.js";

vi.mock("./llm-provider-fetch.js", () => ({
  fetchLlmProvider: (url: string, init: RequestInit) => globalThis.fetch(url, init),
}));

type ProviderEntry = LlmConfigFile["providers"][number];

function serviceWith(...providers: ProviderEntry[]): LlmService {
  return new LlmService(
    { activeProviderId: providers[0]!.providerId, activeModel: "claude-sonnet-5-5", providers },
    {},
    { secretStore: createNoopSecretStore(), enforceNetworkAllowlist: false },
  );
}

const anthropic: ProviderEntry = {
  providerId: "anthropic",
  label: "Anthropic",
  baseUrl: "https://api.anthropic.com/v1",
  apiStyle: "anthropic-messages",
  defaultModel: "claude-sonnet-5-5",
};

describe("LlmService.supportsDeferredToolLoading", () => {
  it("anthropic api-key provider supports deferred loading", () => {
    const service = serviceWith(anthropic, {
      providerId: "claude-code",
      label: "Claude Code",
      baseUrl: "https://api.anthropic.com/v1",
      apiStyle: "anthropic-messages",
      defaultModel: "claude-sonnet-5-5",
      authMode: "claude-code-oauth",
    });
    expect(service.supportsDeferredToolLoading("anthropic", "claude-sonnet-5-5")).toBe(true);
    expect(service.supportsDeferredToolLoading("anthropic")).toBe(true);
    expect(service.supportsDeferredToolLoading("claude-code", "claude-sonnet-5-5")).toBe(true);
  });

  it("only models with tool search support defer", () => {
    const service = serviceWith(anthropic);
    for (const model of [
      "claude-opus-5-5",
      "claude-sonnet-4-5",
      "claude-sonnet-4-5-20250929",
      "claude-opus-4-8",
      "claude-haiku-5-5",
      "claude-fable-5-2",
      "claude-sonnet-5-5[1m]",
      "claude-sonnet-5-20260801",
    ]) {
      expect(service.supportsDeferredToolLoading("anthropic", model), model).toBe(true);
    }
    for (const model of [
      "claude-opus-4-1",
      "claude-sonnet-4-0",
      "claude-sonnet-4-20250514",
      "claude-opus-4-20250514",
      "claude-opus-4-1-20250805",
      "claude-3-5-haiku-latest",
      "claude-3-7-sonnet",
      "gpt-5",
    ]) {
      expect(service.supportsDeferredToolLoading("anthropic", model), model).toBe(false);
    }
  });

  it("custom anthropic-messages provider on another host does not", () => {
    const service = serviceWith(anthropic, {
      providerId: "my-proxy",
      label: "Anthropic-compatible proxy",
      baseUrl: "https://llm-proxy.example.com/v1",
      apiStyle: "anthropic-messages",
      defaultModel: "claude-sonnet-5-5",
    });
    expect(service.supportsDeferredToolLoading("my-proxy", "claude-sonnet-5-5")).toBe(false);
    // The built-in id on a swapped host is a proxy too.
    const swapped = serviceWith({ ...anthropic, baseUrl: "https://llm-proxy.example.com/v1" });
    expect(swapped.supportsDeferredToolLoading("anthropic", "claude-sonnet-5-5")).toBe(false);
  });

  it("openai, bedrock and claude-code-cli providers do not", () => {
    const service = serviceWith(
      anthropic,
      {
        providerId: "openai",
        label: "OpenAI",
        baseUrl: "https://api.openai.com/v1",
        apiStyle: "openai-responses",
        defaultModel: "gpt-5.5",
      },
      {
        providerId: "bedrock",
        label: "Bedrock",
        baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
        apiStyle: "bedrock-messages",
        defaultModel: "anthropic.claude-sonnet-5-5",
      },
      {
        providerId: "claude-code-cli",
        label: "Claude Code CLI",
        baseUrl: "https://api.anthropic.com/v1",
        apiStyle: "claude-code-cli",
        defaultModel: "claude-sonnet-5-5",
      },
    );
    expect(service.supportsDeferredToolLoading("openai", "gpt-5.5")).toBe(false);
    expect(service.supportsDeferredToolLoading("bedrock")).toBe(false);
    expect(service.supportsDeferredToolLoading("claude-code-cli", "claude-sonnet-5-5")).toBe(false);
    expect(service.supportsDeferredToolLoading("unknown-provider")).toBe(false);
  });
});

describe("deferred tool loading on the wire", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function captureBody(response: Record<string, unknown>): { body: () => Record<string, unknown> } {
    let body: Record<string, unknown> = {};
    globalThis.fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify(response), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    return { body: () => body };
  }

  const deferredRequest = (providerId: string): ChatCompletionRequest => ({
    providerId,
    tools: [
      { type: "function", function: { name: "capabilities_search", parameters: { type: "object", properties: {} } } },
      {
        type: "function",
        function: { name: "fixture_loaded", parameters: { type: "object", properties: {} } },
        defer_loading: true,
      },
      {
        type: "function",
        function: { name: "fixture_unloaded", parameters: { type: "object", properties: {} } },
        defer_loading: true,
      },
    ],
    messages: [
      { role: "user", content: "find a tool" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "search-1", type: "function", function: { name: "capabilities_search", arguments: "{}" } }],
      } as never,
      {
        role: "tool",
        tool_call_id: "search-1",
        content: [
          { type: "text", text: '{"discoveryOnly":true}' },
          { type: "tool_reference", tool_name: "fixture_loaded" },
        ],
      },
    ],
  });

  it("anthropic payload keeps defer_loading and tool_reference", async () => {
    const service = new LlmService(
      { activeProviderId: "anthropic", providers: [{ ...anthropic, apiKeyEnv: "ANTHROPIC_API_KEY" }] },
      { ANTHROPIC_API_KEY: "sk-ant-test" },
      { secretStore: createNoopSecretStore(), enforceNetworkAllowlist: false },
    );
    const wire = captureBody({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-5-5",
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    await service.chatCompletions(deferredRequest("anthropic"));
    const body = wire.body();
    const tools = body.tools as Array<Record<string, unknown>>;
    expect(tools.map((tool) => [tool.name, tool.defer_loading === true])).toEqual([
      ["capabilities_search", false],
      ["fixture_loaded", true],
      ["fixture_unloaded", true],
    ]);
    expect(JSON.stringify(body.messages)).toContain('"type":"tool_reference","tool_name":"fixture_loaded"');
  });

  it("a tool_result with references holds only references; its text follows every tool result", async () => {
    const service = new LlmService(
      { activeProviderId: "anthropic", providers: [{ ...anthropic, apiKeyEnv: "ANTHROPIC_API_KEY" }] },
      { ANTHROPIC_API_KEY: "sk-ant-test" },
      { secretStore: createNoopSecretStore(), enforceNetworkAllowlist: false },
    );
    const wire = captureBody({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-5-5",
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    const base = deferredRequest("anthropic");
    const [user, , referenced] = base.messages;
    await service.chatCompletions({
      ...base,
      messages: [
        user!,
        {
          role: "assistant",
          content: "",
          tool_calls: [
            { id: "search-1", type: "function", function: { name: "capabilities_search", arguments: "{}" } },
            { id: "other-1", type: "function", function: { name: "capabilities_search", arguments: "{}" } },
          ],
        } as never,
        referenced!,
        { role: "tool", tool_call_id: "other-1", content: "plain result" },
      ],
    });
    const messages = wire.body().messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    const toolTurns = messages.slice(2);
    expect(toolTurns[0]!.content).toHaveLength(1);
    expect(toolTurns[0]!.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "search-1" });
    expect(toolTurns[0]!.content[0]!.content).toEqual([{ type: "tool_reference", tool_name: "fixture_loaded" }]);
    expect(toolTurns[1]!.content.map((block) => block.type)).toEqual(["tool_result", "text"]);
    expect(toolTurns[1]!.content[0]).toMatchObject({ tool_use_id: "other-1", content: "plain result" });
    expect(String(toolTurns[1]!.content[1]!.text)).toContain("search-1");
    expect(String(toolTurns[1]!.content[1]!.text)).toContain('{"discoveryOnly":true}');
  });

  it("no cache_control on a deferred tool", async () => {
    const service = new LlmService(
      { activeProviderId: "anthropic", providers: [{ ...anthropic, apiKeyEnv: "ANTHROPIC_API_KEY" }] },
      { ANTHROPIC_API_KEY: "sk-ant-test" },
      { secretStore: createNoopSecretStore(), enforceNetworkAllowlist: false },
    );
    const wire = captureBody({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-5-5",
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    await service.chatCompletions(deferredRequest("anthropic"));
    for (const tool of wire.body().tools as Array<Record<string, unknown>>) {
      if (tool.defer_loading === true) expect(tool.cache_control, String(tool.name)).toBeUndefined();
    }
  });

  it("openai payload never contains them", async () => {
    const service = new LlmService(
      {
        activeProviderId: "openai",
        providers: [
          {
            providerId: "openai",
            label: "OpenAI",
            baseUrl: "https://api.openai.com/v1",
            apiStyle: "openai-chat-completions",
            defaultModel: "gpt-5.4",
            apiKeyEnv: "OPENAI_API_KEY",
          },
        ],
      },
      { OPENAI_API_KEY: "sk-test" },
      { secretStore: createNoopSecretStore(), enforceNetworkAllowlist: false },
    );
    const wire = captureBody({ id: "c1", choices: [{ index: 0, message: { role: "assistant", content: "ok" } }] });
    await service.chatCompletions(deferredRequest("openai"));
    const serialized = JSON.stringify(wire.body());
    expect(serialized).not.toContain("defer_loading");
    expect(serialized).not.toContain("tool_reference");
    expect(serialized).not.toContain("fixture_unloaded");
    expect(serialized).toContain("fixture_loaded");
  });

  function captureStream(events: unknown[]): { body: () => Record<string, unknown> } {
    let body: Record<string, unknown> = {};
    globalThis.fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const frames = [...events.map((event) => `data: ${JSON.stringify(event)}`), "data: [DONE]"];
      const text = frames.map((frame) => `${frame}\n\n`).join("");
      return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    return { body: () => body };
  }

  async function drain(stream: AsyncGenerator<Record<string, unknown>>): Promise<Array<Record<string, unknown>>> {
    const chunks: Array<Record<string, unknown>> = [];
    for await (const chunk of stream) chunks.push(chunk);
    return chunks;
  }

  it("streaming anthropic payload keeps defer_loading and references-only tool_result", async () => {
    const service = new LlmService(
      { activeProviderId: "anthropic", providers: [{ ...anthropic, apiKeyEnv: "ANTHROPIC_API_KEY" }] },
      { ANTHROPIC_API_KEY: "sk-ant-test" },
      { secretStore: createNoopSecretStore(), enforceNetworkAllowlist: false },
    );
    const wire = captureStream([
      {
        type: "message_start",
        message: { id: "msg_1", model: "claude-sonnet-5-5", usage: { input_tokens: 7, output_tokens: 0 } },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
      { type: "message_stop" },
    ]);
    const chunks = await drain(service.chatCompletionsStream({ ...deferredRequest("anthropic"), stream: true }));
    const body = wire.body();
    const tools = body.tools as Array<Record<string, unknown>>;
    expect(tools.filter((tool) => tool.defer_loading === true).map((tool) => tool.name)).toEqual([
      "fixture_loaded",
      "fixture_unloaded",
    ]);
    const toolResult = (body.messages as Array<{ content: unknown }>)
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .find((block: { type?: string }) => block.type === "tool_result") as { content: unknown };
    expect(toolResult.content).toEqual([{ type: "tool_reference", tool_name: "fixture_loaded" }]);
    expect(JSON.stringify(chunks)).toContain("ok");
    expect(chunks.some((chunk) => chunk.usage !== undefined && chunk.usage !== null)).toBe(true);
  });

  it("streaming openai payload never contains them", async () => {
    const service = new LlmService(
      {
        activeProviderId: "openai",
        providers: [
          {
            providerId: "openai",
            label: "OpenAI",
            baseUrl: "https://api.openai.com/v1",
            apiStyle: "openai-chat-completions",
            defaultModel: "gpt-5.4",
            apiKeyEnv: "OPENAI_API_KEY",
          },
        ],
      },
      { OPENAI_API_KEY: "sk-test" },
      { secretStore: createNoopSecretStore(), enforceNetworkAllowlist: false },
    );
    const wire = captureStream([
      { id: "c1", choices: [{ index: 0, delta: { role: "assistant", content: "ok" } }] },
      { id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      { id: "c1", choices: [], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } },
    ]);
    const chunks = await drain(service.chatCompletionsStream({ ...deferredRequest("openai"), stream: true }));
    const serialized = JSON.stringify(wire.body());
    expect(serialized).not.toContain("defer_loading");
    expect(serialized).not.toContain("tool_reference");
    expect(serialized).not.toContain("fixture_unloaded");
    expect(serialized).toContain("fixture_loaded");
    expect(JSON.stringify(chunks)).toContain("ok");
    expect(chunks.some((chunk) => chunk.usage !== undefined && chunk.usage !== null)).toBe(true);
  });
});
