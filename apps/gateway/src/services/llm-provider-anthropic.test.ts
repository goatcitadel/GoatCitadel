import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatCompletionRequest } from "@goatcitadel/contracts";
import type { LlmProviderAdapterHost, LlmProviderResolution } from "./llm-provider-adapter.js";
import {
  anthropicModelRejectsSamplingControls,
  anthropicProviderAdapter,
  buildAnthropicMessagesPayload,
  normalizeAnthropicUsage,
} from "./llm-provider-anthropic.js";

const resolved: LlmProviderResolution = {
  provider: {
    providerId: "anthropic",
    label: "Anthropic",
    baseUrl: "https://api.anthropic.test/v1",
    apiStyle: "anthropic-messages",
    apiKeyEnv: "ANTHROPIC_API_KEY",
    models: ["claude-test"],
  } as never,
  apiKey: "test-key",
};

const host: LlmProviderAdapterHost = {
  buildRequestTarget: (_resolved, purpose, endpointUrl) => ({
    url: endpointUrl,
    headers: {
      "content-type": "application/json",
      "x-api-key": "test-key",
      "anthropic-version": "2023-06-01",
      "x-purpose": purpose,
    },
  }),
  postJsonRequest: async ({ target, payload, timeoutMs, signal }) => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const response = await fetch(target.url, {
      method: "POST",
      headers: target.headers,
      body: JSON.stringify(payload),
      signal: signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal,
      redirect: "manual",
    });
    return {
      response,
      effectivePayload: payload,
      outputCapRetriesRemaining: 0,
    };
  },
  retryOutputCapFailure: async () => undefined,
  beginTrackedDispatch: async () => ({}),
};

describe("anthropicProviderAdapter", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("maps chat requests into Anthropic Messages payloads and adapts text/tool responses", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "msg_1",
          model: "claude-test",
          stop_reason: "tool_use",
          content: [
            { type: "thinking", thinking: "private chain", signature: "sig-1" },
            { type: "text", text: "Need a lookup." },
            { type: "tool_use", id: "tool_1", name: "lookup", input: { query: "goat" } },
            { type: "tool_use", id: "tool_1", name: "lookup", input: { query: "duplicate" } },
          ],
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const request: ChatCompletionRequest = {
      messages: [
        { role: "system", content: "Be exact." },
        { role: "developer", content: [{ type: "input_text", text: "Use tools only when needed." }] as never },
        { role: "user", content: [{ type: "input_text", text: "Find the answer." }] as never },
        {
          role: "assistant",
          content: "",
          provider_native_content: [{ type: "thinking", thinking: "prior chain", signature: "sig-prior" }],
          tool_calls: [
            {
              id: "call_existing",
              type: "function",
              function: { name: "lookup", arguments: '{"query":"goat"}' },
            },
          ],
        } as never,
        { role: "tool", tool_call_id: "call_existing", content: [{ type: "text", text: "found" }] as never },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "lookup",
            description: "Lookup a thing",
            parameters: { type: "object", properties: { query: { type: "string" } } },
          },
        },
      ],
      tool_choice: { type: "function", function: { name: "lookup" } } as never,
      response_format: {
        type: "json_schema",
        json_schema: { name: "answer", strict: true, schema: { type: "object", additionalProperties: false } },
      },
      metadata: { route: "anthropic-test" },
      top_p: 0.95,
      max_tokens: 9_000,
      stop: ["STOP"],
      reasoning: { effort: "high" },
      timeoutMs: 123.9,
    };

    const response = await anthropicProviderAdapter.chatCompletions(request, resolved, "claude-test", host);

    const payload = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.anthropic.test/v1/messages");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      redirect: "manual",
      headers: expect.objectContaining({
        "x-api-key": "test-key",
        "x-purpose": "messages",
      }),
    });
    expect(payload).toMatchObject({
      model: "claude-test",
      max_tokens: 9_000,
      top_p: 0.95,
      stop_sequences: ["STOP"],
      metadata: { route: "anthropic-test" },
      output_config: { format: { type: "json_schema", schema: { type: "object", additionalProperties: false } } },
      tool_choice: { type: "auto" },
      thinking: { type: "enabled", budget_tokens: 8192 },
    });
    expect(payload.system).toEqual([
      { type: "text", text: "Be exact.", cache_control: { type: "ephemeral" } },
      { type: "text", text: "Use tools only when needed." },
    ]);
    expect(payload.tools).toEqual([
      {
        name: "lookup",
        description: "Lookup a thing",
        input_schema: { type: "object", properties: { query: { type: "string" } } },
      },
    ]);
    expect(payload.messages).toContainEqual({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "prior chain", signature: "sig-prior" },
        {
          type: "tool_use",
          id: "call_existing",
          name: "lookup",
          input: { query: "goat" },
          cache_control: { type: "ephemeral" },
        },
      ],
    });
    expect(response).toMatchObject({
      id: "msg_1",
      model: "claude-test",
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: "Need a lookup.",
            provider_native_content: [{ type: "thinking", thinking: "private chain", signature: "sig-1" }],
            tool_calls: [
              {
                id: "tool_1",
                type: "function",
                function: { name: "lookup", arguments: '{"query":"goat"}' },
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
  });

  it("fails closed when an explicit output cap cannot contain the thinking budget", () => {
    expect(() =>
      buildAnthropicMessagesPayload(
        {
          messages: [{ role: "user", content: "hello" }],
          max_tokens: 1_600,
          reasoning: { effort: "medium" },
        },
        "claude-sonnet-4-6",
      ),
    ).toThrow(/must be greater than the 4096-token thinking budget/i);
  });

  it("auto-sizes an omitted output cap above the thinking budget", () => {
    expect(
      buildAnthropicMessagesPayload(
        {
          messages: [{ role: "user", content: "hello" }],
          reasoning: { effort: "xhigh" },
        },
        "claude-opus-4-8",
      ),
    ).toMatchObject({
      max_tokens: 17_408,
      thinking: { type: "adaptive" },
      output_config: { effort: "xhigh" },
    });
  });

  it("keeps manual thinking budget_tokens on pre-adaptive models", () => {
    expect(
      buildAnthropicMessagesPayload(
        {
          messages: [{ role: "user", content: "hello" }],
          reasoning: { effort: "high" },
        },
        "claude-opus-4-5",
      ),
    ).toMatchObject({
      max_tokens: 9_216,
      thinking: { type: "enabled", budget_tokens: 8_192 },
    });
  });

  it("uses model-aware adaptive defaults and fails closed on unsupported effort", () => {
    expect(
      buildAnthropicMessagesPayload(
        { messages: [{ role: "user", content: "hello" }], reasoning: { effort: "high" } },
        "claude-fable-5",
      ),
    ).toMatchObject({
      max_tokens: 9_216,
      output_config: { effort: "high" },
    });
    expect(
      buildAnthropicMessagesPayload(
        { messages: [{ role: "user", content: "hello" }], reasoning: { effort: "none" } },
        "claude-sonnet-5",
      ),
    ).toMatchObject({ max_tokens: 1_024, thinking: { type: "disabled" } });
    expect(() =>
      buildAnthropicMessagesPayload(
        { messages: [{ role: "user", content: "hello" }], reasoning: { effort: "none" } },
        "claude-fable-5",
      ),
    ).toThrow(/cannot honor an explicit reasoning-off/i);
    expect(() =>
      buildAnthropicMessagesPayload(
        { messages: [{ role: "user", content: "hello" }], reasoning: { effort: "ultra" } },
        "claude-opus-4-8",
      ),
    ).toThrow(/does not support the ultra/i);
  });

  it("normalizes streaming text, tool-call deltas, usage, and malformed SSE frames", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            [
              `data: ${JSON.stringify({
                type: "message_start",
                message: {
                  id: "msg_stream",
                  model: "claude-test",
                  usage: { input_tokens: 7, cache_read_input_tokens: 2 },
                },
              })}`,
              "",
              `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "hello " } })}`,
              "",
              `data: ${JSON.stringify({
                type: "content_block_start",
                index: 1,
                content_block: { type: "tool_use", id: "tool_stream", name: "lookup", input: '{"query"' },
              })}`,
              "",
              "data: {not json",
              "",
              `data: ${JSON.stringify({
                type: "content_block_delta",
                index: 1,
                delta: { type: "input_json_delta", partial_json: ':"goat"}' },
              })}`,
              "",
              `data: ${JSON.stringify({ type: "content_block_stop", index: 1 })}`,
              "",
              `data: ${JSON.stringify({
                type: "message_delta",
                stop_reason: "max_tokens",
                usage: { output_tokens: 3 },
              })}`,
              "",
              `data: ${JSON.stringify({ type: "message_stop" })}`,
              "",
              "data: [DONE]",
              "",
            ].join("\n"),
          ),
        );
        controller.close();
      },
    });
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }));

    const chunks: Array<Record<string, unknown>> = [];
    for await (const chunk of anthropicProviderAdapter.chatCompletionsStream(
      {
        messages: [{ role: "user", content: "stream" }],
        tool_choice: "required",
        timeoutMs: -1,
      },
      resolved,
      "claude-test",
      host,
    )) {
      chunks.push(chunk);
    }

    const payload = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(payload).toMatchObject({
      model: "claude-test",
      stream: true,
      tool_choice: { type: "any" },
      max_tokens: 1024,
    });
    expect(chunks).toEqual([
      {
        id: "msg_stream",
        model: "claude-test",
        choices: [{ index: 0, delta: { content: "hello " } }],
      },
      {
        id: "msg_stream",
        model: "claude-test",
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "tool_stream",
                  type: "function",
                  function: { name: "lookup", arguments: '{"query":"goat"}' },
                },
              ],
            },
          },
        ],
      },
      expect.objectContaining({
        id: "msg_stream",
        model: "claude-test",
        choices: [{ index: 0, delta: {}, finish_reason: "length" }],
        usage: {
          prompt_tokens: 9,
          completion_tokens: 3,
          total_tokens: 12,
          cache_read_input_tokens: 2,
        },
      }),
    ]);
  });

  it("fails Anthropic streams that return an error before message_start without yielding chunks", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            [
              `data: ${JSON.stringify({
                type: "error",
                error: { type: "overloaded_error", message: "provider overloaded" },
              })}`,
              "",
              "data: [DONE]",
              "",
            ].join("\n"),
          ),
        );
        controller.close();
      },
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );

    const chunks: Array<Record<string, unknown>> = [];
    await expect(async () => {
      for await (const chunk of anthropicProviderAdapter.chatCompletionsStream(
        { messages: [{ role: "user", content: "stream" }], timeoutMs: -1 },
        resolved,
        "claude-test",
        host,
      )) {
        chunks.push(chunk);
      }
    }).rejects.toThrow("Anthropic stream error before message_start: overloaded_error: provider overloaded");
    expect(chunks).toEqual([]);
  });

  // Claude Sonnet 5.5 hides thinking by default and then sends thinking blocks with no `thinking` field at all,
  // but rejects a replayed block without one ("thinking.thinking: Field required"), failing the next tool step.
  describe("thinking blocks whose text the model hid", () => {
    const hidden = { type: "thinking", signature: "sig-hidden" };

    it("keeps an empty thinking text on a reply's hidden thinking block", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(
          JSON.stringify({
            id: "msg_h",
            model: "claude-test",
            stop_reason: "tool_use",
            content: [hidden, { type: "tool_use", id: "tool_h", name: "lookup", input: {} }],
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
      const response = await anthropicProviderAdapter.chatCompletions(
        { messages: [{ role: "user", content: "go" }], max_tokens: 64 },
        resolved,
        "claude-test",
        host,
      );
      expect(response.choices[0]?.message.provider_native_content).toEqual([
        { type: "thinking", thinking: "", signature: "sig-hidden" },
      ]);
    });

    it("keeps an empty thinking text on a streamed hidden thinking block", async () => {
      const events = [
        { type: "message_start", message: { id: "msg_hs", model: "claude-test", usage: { input_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "thinking" } },
        { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-hidden" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
      ];
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(
          events
            .map(
              (event) => `data: ${JSON.stringify(event)}

`,
            )
            .join(""),
          {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          },
        ),
      );
      const native: unknown[] = [];
      for await (const chunk of anthropicProviderAdapter.chatCompletionsStream(
        { messages: [{ role: "user", content: "go" }], max_tokens: 64 },
        resolved,
        "claude-test",
        host,
      )) {
        const delta = (chunk.choices as Array<{ delta?: Record<string, unknown> }> | undefined)?.[0]?.delta;
        if (Array.isArray(delta?.provider_native_content)) native.push(...delta.provider_native_content);
      }
      expect(native).toEqual([{ type: "thinking", thinking: "", signature: "sig-hidden" }]);
    });

    it("replays a saved hidden thinking block with an empty thinking text", () => {
      const payload = buildAnthropicMessagesPayload(
        {
          messages: [
            { role: "user", content: "go" },
            {
              role: "assistant",
              content: "",
              provider_native_content: [hidden],
              tool_calls: [{ id: "call_h", type: "function", function: { name: "lookup", arguments: "{}" } }],
            } as never,
            { role: "tool", tool_call_id: "call_h", content: "done" },
          ],
          tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
          max_tokens: 64,
        },
        "claude-test",
      );
      const assistant = (payload.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>).find(
        (message) => message.role === "assistant",
      );
      expect(assistant?.content[0]).toEqual({ type: "thinking", thinking: "", signature: "sig-hidden" });
    });
  });

  it("streams partial thinking deltas before the block completes and never streams redacted thinking", async () => {
    const events = [
      { type: "message_start", message: { id: "msg_t", model: "claude-test", usage: { input_tokens: 3 } } },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step one. " } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step two." } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-t" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "redacted_thinking", data: "cipher" } },
      { type: "content_block_stop", index: 1 },
      { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Answer" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } },
      { type: "message_stop" },
    ];
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    );
    const chunks: Array<Record<string, unknown>> = [];
    for await (const chunk of anthropicProviderAdapter.chatCompletionsStream(
      { messages: [{ role: "user", content: "think" }], max_tokens: 64 },
      resolved,
      "claude-test",
      host,
    )) {
      chunks.push(chunk);
    }
    const reasoning = chunks
      .map(
        (chunk) =>
          (chunk.choices as Array<{ delta?: Record<string, unknown> }> | undefined)?.[0]?.delta?.reasoning_content,
      )
      .filter((value): value is string => typeof value === "string");
    expect(reasoning).toEqual(["Step one. ", "Step two."]);
    const firstReasoningIndex = chunks.findIndex((chunk) => JSON.stringify(chunk).includes("Step one. "));
    const nativeIndex = chunks.findIndex((chunk) => JSON.stringify(chunk).includes("provider_native_content"));
    expect(firstReasoningIndex).toBeLessThan(nativeIndex);
    expect(JSON.stringify(chunks)).toContain('"signature":"sig-t"');
    expect(chunks.some((chunk) => JSON.stringify(chunk).includes('"reasoning_content":"cipher"'))).toBe(false);
  });

  it("completes at message_stop even when the provider leaves the SSE connection open", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({
      start(controller) {
        const events = [
          { type: "message_start", message: { id: "msg_terminal", model: "claude-test" } },
          { type: "message_delta", delta: { stop_reason: "end_turn" } },
          { type: "message_stop" },
        ];
        controller.enqueue(
          new TextEncoder().encode(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")),
        );
      },
      cancel,
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(body, { headers: { "content-type": "text/event-stream" } }),
    );
    const chunks: Array<Record<string, unknown>> = [];
    for await (const chunk of anthropicProviderAdapter.chatCompletionsStream(
      { messages: [{ role: "user", content: "hello" }] },
      resolved,
      "claude-test",
      host,
    )) {
      chunks.push(chunk);
    }
    expect(chunks.at(-1)).toMatchObject({ choices: [{ finish_reason: "stop" }] });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("reports a truncated stream when EOF arrives before message_stop", async () => {
    const start = JSON.stringify({ type: "message_start", message: { id: "msg_truncated", model: "claude-test" } });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(`data: ${start}\n\n`, { headers: { "content-type": "text/event-stream" } }),
    );
    const stream = anthropicProviderAdapter.chatCompletionsStream(
      { messages: [{ role: "user", content: "hello" }] },
      resolved,
      "claude-test",
      host,
    );
    await expect(stream.next()).rejects.toThrow("Anthropic stream ended before message_stop");
  });

  it("does not retry an output cap error once a thinking delta has been emitted", async () => {
    const events = [
      { type: "message_start", message: { id: "msg_t", model: "claude-test" } },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Partial reasoning" } },
      {
        type: "error",
        error: {
          message:
            "This model's maximum context length is 65536 tokens. However, you requested 65536 output tokens and your prompt contains 77409 characters.",
        },
      },
    ];
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      }),
    );
    const retryOutputCapFailure = vi.fn(async () => undefined);
    const chunks: Array<Record<string, unknown>> = [];
    await expect(
      (async () => {
        for await (const chunk of anthropicProviderAdapter.chatCompletionsStream(
          { messages: [{ role: "user", content: "think" }] },
          resolved,
          "claude-test",
          { ...host, retryOutputCapFailure },
        )) {
          chunks.push(chunk);
        }
      })(),
    ).rejects.toThrow();
    expect(chunks).toContainEqual(
      expect.objectContaining({
        choices: [{ index: 0, delta: { reasoning_content: "Partial reasoning" } }],
      }),
    );
    expect(retryOutputCapFailure).not.toHaveBeenCalled();
  });

  it("does not re-enable tools when parallel calls are disabled", () => {
    const payload = buildAnthropicMessagesPayload(
      {
        messages: [{ role: "user", content: "hello" }],
        tools: [{ type: "function", function: { name: "lookup" } }],
        tool_choice: "none",
        parallel_tool_calls: false,
      },
      "claude-test",
    );
    expect(payload.tools).toHaveLength(1);
    expect(payload.tool_choice).toEqual({ type: "none" });
  });

  it("rejects an unsupported JSON object format before dispatch", () => {
    expect(() =>
      buildAnthropicMessagesPayload(
        {
          messages: [{ role: "user", content: "hello" }],
          response_format: { type: "json_object" },
        },
        "claude-test",
      ),
    ).toThrow("requires a valid json_schema");
  });

  it("reserves breakpoint slots for caller-controlled blocks and tools", () => {
    const cache_control = { type: "ephemeral", ttl: "1h" };
    const cachedText = (text: string) => ({ type: "text", text, cache_control });
    const request: ChatCompletionRequest = {
      tools: [{ name: "lookup", input_schema: { type: "object" }, cache_control }],
      messages: [
        { role: "system", content: "Base prompt" },
        { role: "developer", content: [cachedText("Instructions")] as never },
        { role: "user", content: [cachedText("Question")] as never },
        { role: "assistant", content: "Answer" },
        { role: "user", content: "Follow-up" },
      ],
    };
    const payload = buildAnthropicMessagesPayload(request, "claude-test");
    expect(countCacheBreakpoints(payload)).toBe(4);
    expect(payload.system).toEqual([{ type: "text", text: "Base prompt" }, cachedText("Instructions")]);
    expect(payload.messages).toContainEqual({ role: "user", content: [cachedText("Question")] });
    expect(payload.messages).toContainEqual({
      role: "user",
      content: [{ type: "text", text: "Follow-up", cache_control: { type: "ephemeral" } }],
    });
    expect(() =>
      buildAnthropicMessagesPayload(
        {
          ...request,
          messages: [...request.messages, { role: "user", content: [cachedText("One"), cachedText("Two")] as never }],
        },
        "claude-test",
      ),
    ).toThrow("at most four");
  });

  it("preserves streamed thinking signatures and treats empty tool_use input as pending json", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            [
              `data: ${JSON.stringify({ type: "message_start", message: { id: "msg_thinking", model: "claude-test" } })}`,
              "",
              `data: ${JSON.stringify({
                type: "content_block_start",
                index: 0,
                content_block: { type: "thinking", thinking: "" },
              })}`,
              "",
              `data: ${JSON.stringify({
                type: "content_block_delta",
                index: 0,
                delta: { type: "thinking_delta", thinking: "private chain" },
              })}`,
              "",
              `data: ${JSON.stringify({
                type: "content_block_delta",
                index: 0,
                delta: { type: "signature_delta", signature: "sig-stream" },
              })}`,
              "",
              `data: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
              "",
              `data: ${JSON.stringify({
                type: "content_block_start",
                index: 1,
                content_block: { type: "tool_use", id: "tool_stream", name: "lookup", input: {} },
              })}`,
              "",
              `data: ${JSON.stringify({
                type: "content_block_delta",
                index: 1,
                delta: { type: "input_json_delta", partial_json: '{"query":"goat"}' },
              })}`,
              "",
              `data: ${JSON.stringify({ type: "content_block_stop", index: 1 })}`,
              "",
              `data: ${JSON.stringify({
                type: "message_delta",
                delta: { stop_reason: "tool_use" },
                usage: { input_tokens: 8, output_tokens: 4 },
              })}`,
              "",
              `data: ${JSON.stringify({ type: "message_stop" })}`,
              "",
              "data: [DONE]",
              "",
            ].join("\n"),
          ),
        );
        controller.close();
      },
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );

    const chunks: Array<Record<string, unknown>> = [];
    for await (const chunk of anthropicProviderAdapter.chatCompletionsStream(
      { messages: [{ role: "user", content: "stream" }], timeoutMs: -1 },
      resolved,
      "claude-test",
      host,
    )) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual([
      {
        id: "msg_thinking",
        model: "claude-test",
        choices: [{ index: 0, delta: { reasoning_content: "private chain" } }],
      },
      {
        id: "msg_thinking",
        model: "claude-test",
        choices: [
          {
            index: 0,
            delta: {
              provider_native_content: [{ type: "thinking", thinking: "private chain", signature: "sig-stream" }],
            },
          },
        ],
      },
      {
        id: "msg_thinking",
        model: "claude-test",
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "tool_stream",
                  type: "function",
                  function: { name: "lookup", arguments: '{"query":"goat"}' },
                },
              ],
            },
          },
        ],
      },
      expect.objectContaining({
        id: "msg_thinking",
        model: "claude-test",
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
      }),
    ]);
  });

  it("completes a long Anthropic stream of 3000 content_block_delta events", async () => {
    const encoder = new TextEncoder();
    const frames = [
      `data: ${JSON.stringify({ type: "message_start", message: { id: "msg_long", model: "claude-test" } })}`,
      `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}`,
      ...Array.from(
        { length: 3000 },
        () =>
          `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "t" } })}`,
      ),
      `data: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
      `data: ${JSON.stringify({ type: "message_stop" })}`,
      "data: [DONE]",
      "",
    ];
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(frames.join("\n\n")));
        controller.close();
      },
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );

    let text = "";
    for await (const chunk of anthropicProviderAdapter.chatCompletionsStream(
      { messages: [{ role: "user", content: "stream" }], timeoutMs: -1 },
      resolved,
      "claude-test",
      host,
    )) {
      const choice = (chunk as { choices?: Array<{ delta?: { content?: string } }> }).choices?.[0];
      text += choice?.delta?.content ?? "";
    }
    expect(text).toBe("t".repeat(3000));
  });

  it("keeps parallel tool calls distinct with stable per-tool indices during streaming", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            [
              `data: ${JSON.stringify({ type: "message_start", message: { id: "msg_parallel", model: "claude-test" } })}`,
              "",
              `data: ${JSON.stringify({
                type: "content_block_start",
                index: 0,
                content_block: { type: "tool_use", id: "tool_a", name: "lookup", input: "" },
              })}`,
              "",
              `data: ${JSON.stringify({
                type: "content_block_delta",
                index: 0,
                delta: { type: "input_json_delta", partial_json: '{"query":"goat"}' },
              })}`,
              "",
              `data: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
              "",
              `data: ${JSON.stringify({
                type: "content_block_start",
                index: 1,
                content_block: { type: "tool_use", id: "tool_b", name: "translate", input: "" },
              })}`,
              "",
              `data: ${JSON.stringify({
                type: "content_block_delta",
                index: 1,
                delta: { type: "input_json_delta", partial_json: '{"text":"hi"}' },
              })}`,
              "",
              `data: ${JSON.stringify({ type: "content_block_stop", index: 1 })}`,
              "",
              `data: ${JSON.stringify({ type: "message_stop" })}`,
              "",
              "data: [DONE]",
              "",
            ].join("\n"),
          ),
        );
        controller.close();
      },
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );

    const toolCalls: Array<{ index: unknown; id: unknown; name: unknown; arguments: unknown }> = [];
    for await (const chunk of anthropicProviderAdapter.chatCompletionsStream(
      { messages: [{ role: "user", content: "stream" }], timeoutMs: -1 },
      resolved,
      "claude-test",
      host,
    )) {
      const choice = (
        chunk as {
          choices?: Array<{ delta?: { tool_calls?: Array<Record<string, unknown>> } }>;
        }
      ).choices?.[0];
      for (const call of choice?.delta?.tool_calls ?? []) {
        toolCalls.push({
          index: call.index,
          id: call.id,
          name: (call.function as { name?: unknown } | undefined)?.name,
          arguments: (call.function as { arguments?: unknown } | undefined)?.arguments,
        });
      }
    }

    // Each parallel tool call must carry a distinct, stable index. The completion
    // aggregator keys tool calls by this index, so emitting index 0 for every tool
    // collapses parallel calls into one (ids/names overwritten, args concatenated).
    expect(toolCalls).toEqual([
      { index: 0, id: "tool_a", name: "lookup", arguments: '{"query":"goat"}' },
      { index: 1, id: "tool_b", name: "translate", arguments: '{"text":"hi"}' },
    ]);
  });

  it("blocks redirects and includes provider error snippets for Anthropic failures", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("moved", { status: 307 }));
    await expect(
      anthropicProviderAdapter.chatCompletions(
        { messages: [{ role: "user", content: "hello" }] },
        resolved,
        "claude-test",
        host,
      ),
    ).rejects.toThrow(/blocked redirect \(307\)/);

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("bad key".repeat(100), { status: 401, statusText: "Unauthorized" }),
    );
    await expect(
      anthropicProviderAdapter
        .chatCompletionsStream({ messages: [{ role: "user", content: "hello" }] }, resolved, "claude-test", host)
        .next(),
    ).rejects.toThrow(/messages request failed \(401 Unauthorized\): bad key/);
  });

  it("turns an HTML-bodied 200 response into a clean provider error instead of a SyntaxError", async () => {
    const htmlBody = "<html><head><title>Just a moment...</title></head><body>Verifying...</body></html>";
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(htmlBody, { status: 200, statusText: "OK", headers: { "content-type": "application/json" } }),
    );

    const error = await anthropicProviderAdapter
      .chatCompletions({ messages: [{ role: "user", content: "hello" }] }, resolved, "claude-test", host)
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).not.toBe("SyntaxError");
    expect((error as Error).message).toMatch(/messages request returned malformed JSON \(200 OK\)/);
    expect((error as Error).message).toMatch(/Just a moment/);
  });

  it("turns an HTML-bodied 200 stream fallback into a clean provider error instead of a SyntaxError", async () => {
    const htmlBody = "<!doctype html><html><body>gateway timeout</body></html>";
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(htmlBody, { status: 200, statusText: "OK", headers: { "content-type": "application/json" } }),
    );

    const error = await anthropicProviderAdapter
      .chatCompletionsStream({ messages: [{ role: "user", content: "hello" }] }, resolved, "claude-test", host)
      .next()
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).not.toBe("SyntaxError");
    expect((error as Error).message).toMatch(/messages request returned malformed JSON \(200 OK\)/);
    expect((error as Error).message).toMatch(/gateway timeout/);
  });

  it("translates an OpenAI base64 data-URL image_url part into an Anthropic base64 image block", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ id: "msg_img", model: "claude-test", content: [{ type: "text", text: "ok" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await anthropicProviderAdapter.chatCompletions(
      {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "What is this?" },
              { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==" } },
            ] as never,
          },
        ],
      },
      resolved,
      "claude-test",
      host,
    );

    const payload = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(payload.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "What is this?" },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgoAAAANSUhEUg==" },
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ]);
  });

  it("translates an OpenAI https image_url part into an Anthropic url image block", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ id: "msg_img", model: "claude-test", content: [{ type: "text", text: "ok" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await anthropicProviderAdapter.chatCompletions(
      {
        messages: [
          {
            role: "user",
            content: [{ type: "image_url", image_url: { url: "https://example.test/cat.jpg" } }] as never,
          },
        ],
      },
      resolved,
      "claude-test",
      host,
    );

    const payload = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(payload.messages).toEqual([
      {
        role: "user",
        content: [
          {
            type: "image",
            source: { type: "url", url: "https://example.test/cat.jpg" },
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ]);
  });

  it("places ephemeral cache breakpoints on the system block and recent messages within the 4-breakpoint cap", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ id: "msg_cache", model: "claude-test", content: [{ type: "text", text: "ok" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await anthropicProviderAdapter.chatCompletions(
      {
        messages: [
          { role: "system", content: "Large stable base prompt." },
          { role: "user", content: "first question" },
          { role: "assistant", content: "first answer" },
          { role: "user", content: "second question" },
          { role: "assistant", content: "second answer" },
          { role: "user", content: "third question" },
        ],
      },
      resolved,
      "claude-test",
      host,
    );

    const payload = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));

    // System (string) is converted to block form so the breakpoint can attach.
    expect(payload.system).toEqual([
      { type: "text", text: "Large stable base prompt.", cache_control: { type: "ephemeral" } },
    ]);

    const messages = payload.messages as Array<{ content: unknown }>;
    // Last two non-system messages carry a breakpoint; earlier ones do not.
    expect(messages[messages.length - 1].content).toEqual([
      { type: "text", text: "third question", cache_control: { type: "ephemeral" } },
    ]);
    expect(messages[messages.length - 2].content).toEqual([
      { type: "text", text: "second answer", cache_control: { type: "ephemeral" } },
    ]);
    expect(messages[0].content).toBe("first question");
    expect(messages[1].content).toBe("first answer");

    expect(countCacheBreakpoints(payload)).toBe(3);
    expect(countCacheBreakpoints(payload)).toBeLessThanOrEqual(4);
  });

  it("places the system cache breakpoint on the first structured system block", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({ id: "msg_structured_cache", model: "claude-test", content: [{ type: "text", text: "ok" }] }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );

    await anthropicProviderAdapter.chatCompletions(
      {
        messages: [
          {
            role: "system",
            content: [
              { type: "text", text: "Stable doctrine." },
              { type: "text", text: "Volatile runtime." },
            ] as never,
          },
          { role: "user", content: "hello" },
        ],
      },
      resolved,
      "claude-test",
      host,
    );

    const payload = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(payload.system).toEqual([
      { type: "text", text: "Stable doctrine.", cache_control: { type: "ephemeral" } },
      { type: "text", text: "Volatile runtime." },
    ]);
    expect(countCacheBreakpoints(payload)).toBe(2);
    expect(countCacheBreakpoints(payload)).toBeLessThanOrEqual(4);
  });

  it("never exceeds 4 cache breakpoints across a long history", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ id: "msg_cap", model: "claude-test", content: [{ type: "text", text: "ok" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const longHistory = Array.from({ length: 40 }, (_value, index) => ({
      role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
      content: `turn ${index}`,
    }));

    await anthropicProviderAdapter.chatCompletions(
      { messages: [{ role: "system", content: "stable prefix" }, ...longHistory] },
      resolved,
      "claude-test",
      host,
    );

    const payload = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(countCacheBreakpoints(payload)).toBeLessThanOrEqual(4);
    // System + 2 recent messages = 3 with this layout.
    expect(countCacheBreakpoints(payload)).toBe(3);
  });
});

function samplingRequest(overrides: Partial<ChatCompletionRequest> = {}): ChatCompletionRequest {
  return {
    messages: [{ role: "user", content: "hello" }],
    ...overrides,
  } as ChatCompletionRequest;
}

describe("anthropicModelRejectsSamplingControls", () => {
  it("rejects sampling controls for Opus 4.7+, Sonnet 5, and Fable/Mythos", () => {
    expect(anthropicModelRejectsSamplingControls("claude-opus-4-7")).toBe(true);
    expect(anthropicModelRejectsSamplingControls("claude-opus-4-8")).toBe(true);
    expect(anthropicModelRejectsSamplingControls("claude-fable-5")).toBe(true);
    expect(anthropicModelRejectsSamplingControls("claude-mythos-5")).toBe(true);
    expect(anthropicModelRejectsSamplingControls("claude-sonnet-5")).toBe(true);
  });

  it("allows sampling controls for older Anthropic models", () => {
    expect(anthropicModelRejectsSamplingControls("claude-sonnet-4-6")).toBe(false);
    expect(anthropicModelRejectsSamplingControls("claude-opus-4")).toBe(false);
    expect(anthropicModelRejectsSamplingControls("claude-opus-4-1-20250805")).toBe(false);
    expect(anthropicModelRejectsSamplingControls("")).toBe(false);
  });
});

describe("buildAnthropicMessagesPayload sampling guard", () => {
  it("forwards temperature/top_p for models that accept them", () => {
    const payload = buildAnthropicMessagesPayload(
      samplingRequest({ temperature: 0.5, top_p: 0.9 }),
      "claude-sonnet-4-6",
    );
    expect(payload.temperature).toBe(0.5);
    expect(payload.top_p).toBe(0.9);
  });

  it("fails closed on temperature/top_p for Opus 4.8", () => {
    expect(() =>
      buildAnthropicMessagesPayload(samplingRequest({ temperature: 0.5, top_p: 0.9 }), "claude-opus-4-8"),
    ).toThrow(/does not support explicit temperature or top_p/i);
  });

  it("fails closed on temperature for Fable 5", () => {
    expect(() => buildAnthropicMessagesPayload(samplingRequest({ temperature: 0.2 }), "claude-fable-5")).toThrow(
      /does not support explicit temperature or top_p/i,
    );
  });

  it("rejects invalid manual-thinking sampling controls instead of silently stripping them", () => {
    expect(() =>
      buildAnthropicMessagesPayload(
        samplingRequest({ reasoning: { effort: "high" }, temperature: 0.2, max_tokens: 9_000 }),
        "claude-opus-4-5",
      ),
    ).toThrow(/thinking requests do not support explicit temperature/i);
    expect(() =>
      buildAnthropicMessagesPayload(
        samplingRequest({ reasoning: { effort: "high" }, top_p: 0.9, max_tokens: 9_000 }),
        "claude-opus-4-5",
      ),
    ).toThrow(/require top_p between 0.95 and 1/i);
  });

  it("still forwards temperature for the deprecated opus-4-1 snapshot", () => {
    const payload = buildAnthropicMessagesPayload(samplingRequest({ temperature: 0.3 }), "claude-opus-4-1-20250805");
    expect(payload.temperature).toBe(0.3);
  });
});

function countCacheBreakpoints(payload: Record<string, unknown>): number {
  let count = 0;
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item);
      }
      return;
    }
    if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      if (record.cache_control) {
        count += 1;
      }
      for (const key of Object.keys(record)) {
        visit(record[key]);
      }
    }
  };
  visit(payload.system);
  visit(payload.messages);
  visit(payload.tools);
  return count;
}

describe("normalizeAnthropicUsage", () => {
  it("reports prompt_tokens as total input (uncached + cache read + cache write) like OpenAI", () => {
    const usage = normalizeAnthropicUsage({
      input_tokens: 10,
      cache_read_input_tokens: 1000,
      cache_creation_input_tokens: 200,
      output_tokens: 5,
    });
    expect(usage).toEqual({
      prompt_tokens: 1210,
      completion_tokens: 5,
      total_tokens: 1215,
      cache_read_input_tokens: 1000,
      cache_creation_input_tokens: 200,
    });
  });

  it("keeps the cached share within prompt_tokens so cost math bills uncached input once", () => {
    const usage = normalizeAnthropicUsage({ input_tokens: 0, cache_read_input_tokens: 1_000_000, output_tokens: 0 });
    expect(usage?.prompt_tokens).toBe(1_000_000);
    expect(Number(usage?.cache_read_input_tokens)).toBeLessThanOrEqual(Number(usage?.prompt_tokens));
  });
});
