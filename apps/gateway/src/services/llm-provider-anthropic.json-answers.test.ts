import { describe, expect, it, vi } from "vitest";
import type { ChatCompletionRequest } from "@goatcitadel/contracts";
import { preferredEffort } from "./llm-preferred-effort.js";
import { preferredTemperature } from "./llm-preferred-temperature.js";
import type { LlmProviderAdapterHost, LlmProviderResolution } from "./llm-provider-adapter.js";
import { anthropicProviderAdapter, buildAnthropicMessagesPayload } from "./llm-provider-anthropic.js";

const EPHEMERAL = { type: "ephemeral" };
const LOOKUP_TOOL = { type: "function", function: { name: "lookup", parameters: { type: "object" } } };

function jsonRequest(overrides: Partial<ChatCompletionRequest> = {}): ChatCompletionRequest {
  return {
    messages: [
      { role: "system", content: "You grade answers." },
      { role: "user", content: "Grade this." },
    ],
    response_format: { type: "json_object" },
    ...overrides,
  };
}

function plainRequest(overrides: Partial<ChatCompletionRequest> = {}): ChatCompletionRequest {
  const { response_format: _responseFormat, ...request } = jsonRequest(overrides);
  return request;
}

function systemBlocks(payload: Record<string, unknown>): Array<Record<string, unknown>> {
  expect(Array.isArray(payload.system)).toBe(true);
  return payload.system as Array<Record<string, unknown>>;
}

function expectJsonInstruction(block: Record<string, unknown> | undefined): void {
  expect(block).toEqual({ type: "text", text: expect.any(String) });
  expect(block?.text).toMatch(/exactly one JSON object/iu);
  expect(block?.text).toMatch(/nothing before or after/iu);
  expect(block?.text).toMatch(/no code fence/iu);
}

describe("Anthropic requests that ask for a JSON object", () => {
  it("asks for the JSON object in a last system block and sends no format", () => {
    const payload = buildAnthropicMessagesPayload(jsonRequest(), "claude-haiku-4-5");

    expect(payload.output_config).toBeUndefined();
    const [callerBlock, instruction, ...others] = systemBlocks(payload);
    expect(callerBlock).toEqual({ type: "text", text: "You grade answers.", cache_control: EPHEMERAL });
    expectJsonInstruction(instruction);
    expect(others).toEqual([]);
  });

  it.each([
    ["no system message", [{ role: "user", content: "Grade this." }]],
    [
      "a blank system message",
      [
        { role: "system", content: "  " },
        { role: "user", content: "Grade this." },
      ],
    ],
  ] as const)("makes the instruction the only system block with %s", (_label, messages) => {
    const payload = buildAnthropicMessagesPayload(
      jsonRequest({ messages: [...messages] as ChatCompletionRequest["messages"] }),
      "claude-haiku-4-5",
    );

    const blocks = systemBlocks(payload);
    expect(blocks).toHaveLength(1);
    expectJsonInstruction(blocks[0]);
  });

  it.each([
    ["no thinking", "claude-haiku-4-5", {}],
    ["thinking on request", "claude-sonnet-4-6", { reasoning: { effort: "low" }, max_tokens: 2_000 }],
    ["thinking by default", "claude-sonnet-5-5", {}],
    ["thinking always on", "claude-fable-5", { reasoning: { effort: "max" } }],
  ] as const)(
    "leaves tools, thinking, effort, messages and cache breakpoints as they were with %s",
    (_label, model, extra) => {
      const request = jsonRequest({
        messages: [
          { role: "system", content: "You grade answers." },
          { role: "developer", content: [{ type: "input_text", text: "Use the tool." }] as never },
          { role: "user", content: "First answer." },
          { role: "assistant", content: "Noted." },
          { role: "user", content: "Grade this." },
        ],
        tools: [LOOKUP_TOOL],
        tool_choice: "auto",
        ...extra,
      });

      const { system: plainSystem, ...plain } = buildAnthropicMessagesPayload(plainRequest(request), model);
      const { system: _system, ...withJson } = buildAnthropicMessagesPayload(request, model);
      const blocks = systemBlocks(buildAnthropicMessagesPayload(request, model));

      expect(withJson).toEqual(plain);
      expect(blocks.slice(0, -1)).toEqual(plainSystem);
      expectJsonInstruction(blocks.at(-1));
    },
  );

  it("adds no fifth cache breakpoint when the caller already uses all four", () => {
    const cached = (text: string) => ({ type: "text", text, cache_control: { type: "ephemeral", ttl: "1h" } });
    const payload = buildAnthropicMessagesPayload(
      jsonRequest({
        messages: [
          { role: "system", content: [cached("Rules"), cached("Examples")] as never },
          { role: "user", content: [cached("Answer"), cached("Question")] as never },
        ],
      }),
      "claude-haiku-4-5",
    );

    const [rules, examples, instruction] = systemBlocks(payload);
    expect([rules, examples]).toEqual([cached("Rules"), cached("Examples")]);
    expectJsonInstruction(instruction);
    expect(payload.messages).toEqual([{ role: "user", content: [cached("Answer"), cached("Question")] }]);
  });

  it("keeps a json_schema request as it is and still refuses an invalid one", () => {
    const schema = { type: "object", properties: { verdict: { type: "string" } }, additionalProperties: false };
    const payload = buildAnthropicMessagesPayload(
      jsonRequest({ response_format: { type: "json_schema", json_schema: { name: "verdict", strict: true, schema } } }),
      "claude-haiku-4-5",
    );
    expect(payload.output_config).toEqual({ format: { type: "json_schema", schema } });
    expect(payload.system).toEqual([{ type: "text", text: "You grade answers.", cache_control: EPHEMERAL }]);

    expect(() =>
      buildAnthropicMessagesPayload(
        jsonRequest({ response_format: { type: "json_schema", json_schema: { name: "verdict" } } }),
        "claude-haiku-4-5",
      ),
    ).toThrow("Anthropic structured output requires a valid json_schema response format.");
  });
});

describe("a temperature GoatCitadel prefers, on Anthropic models", () => {
  it.each(["claude-haiku-4-5", "claude-sonnet-4-6"])("is sent to %s while it is not thinking", (model) => {
    expect(buildAnthropicMessagesPayload(plainRequest(preferredTemperature(0.1)), model).temperature).toBe(0.1);
  });

  it.each(["claude-opus-5-6", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2", "claude-opus-4-8"])(
    "is left out for %s, which refuses it",
    (model) => {
      const payload = buildAnthropicMessagesPayload(plainRequest(preferredTemperature(0.1)), model);
      expect(payload).not.toHaveProperty("temperature");
      expect(payload).not.toHaveProperty("top_p");
    },
  );

  it.each(["claude-haiku-4-5", "claude-sonnet-4-6"])("is left out for %s while it is thinking", (model) => {
    const payload = buildAnthropicMessagesPayload(
      plainRequest({ ...preferredTemperature(0.1), reasoning: { effort: "low" }, max_tokens: 2_000 }),
      model,
    );
    expect(payload).not.toHaveProperty("temperature");
    expect(payload.thinking).toBeDefined();
  });

  it.each(["claude-opus-5-6", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2", "claude-opus-4-8"])(
    "never excuses a temperature or top_p someone set for %s",
    (model) => {
      const refusal = `Anthropic model ${model} does not support explicit temperature or top_p controls.`;
      expect(() => buildAnthropicMessagesPayload(plainRequest({ temperature: 0.1 }), model)).toThrow(refusal);
      expect(() => buildAnthropicMessagesPayload(plainRequest({ top_p: 0.9 }), model)).toThrow(refusal);
      expect(() =>
        buildAnthropicMessagesPayload(plainRequest({ ...preferredTemperature(0.1), temperature: 0.7 }), model),
      ).toThrow(refusal);
      expect(() =>
        buildAnthropicMessagesPayload(plainRequest({ ...preferredTemperature(0.1), top_p: 0.9 }), model),
      ).toThrow(refusal);
    },
  );

  it("never excuses a temperature someone set while an older model is thinking", () => {
    expect(() =>
      buildAnthropicMessagesPayload(
        plainRequest({ temperature: 0.1, reasoning: { effort: "low" }, max_tokens: 2_000 }),
        "claude-haiku-4-5",
      ),
    ).toThrow("Anthropic thinking requests do not support explicit temperature.");
  });
});

describe("Anthropic request labels", () => {
  it("sends only the user_id, the one metadata field the Messages API takes", () => {
    const labels = { surface: "assembly", stage: "proposal", schema: "proposal_v1" };
    expect(buildAnthropicMessagesPayload(plainRequest({ metadata: labels }), "claude-haiku-4-5")).not.toHaveProperty(
      "metadata",
    );
    expect(
      buildAnthropicMessagesPayload(plainRequest({ metadata: { ...labels, user_id: "user-1" } }), "claude-haiku-4-5")
        .metadata,
    ).toEqual({ user_id: "user-1" });
  });
});

describe("small output caps on models that think by default", () => {
  type Dispatched = Parameters<LlmProviderAdapterHost["postJsonRequest"]>[0];

  const resolved: LlmProviderResolution = {
    provider: {
      providerId: "anthropic",
      label: "Anthropic",
      baseUrl: "https://api.anthropic.test/v1",
      apiStyle: "anthropic-messages",
    } as never,
    apiKey: "test-key",
  };

  async function dispatch(request: ChatCompletionRequest, model: string, streaming: boolean): Promise<Dispatched> {
    const sent: Dispatched[] = [];
    const host: LlmProviderAdapterHost = {
      buildRequestTarget: (_resolved, _purpose, url) => ({ url, headers: {} }),
      postJsonRequest: async (input) => {
        sent.push(input);
        return {
          response: Response.json({ id: "msg_1", model, content: [{ type: "text", text: "{}" }] }),
          effectivePayload: input.payload,
          outputCapRetriesRemaining: 0,
        };
      },
      retryOutputCapFailure: vi.fn(async () => undefined),
      beginTrackedDispatch: async () => ({}),
    };
    if (streaming) {
      for await (const _chunk of anthropicProviderAdapter.chatCompletionsStream(request, resolved, model, host)) {
        // Only the dispatched request matters here.
      }
    } else {
      await anthropicProviderAdapter.chatCompletions(request, resolved, model, host);
    }
    expect(sent).toHaveLength(1);
    return sent[0]!;
  }

  // The usage ledger refuses a first attempt whose sent cap differs from the requested one.
  function expectCap(sent: Dispatched, cap: number): void {
    expect(sent.payload.max_tokens).toBe(cap);
    expect(sent.outputCapRecovery?.requestedOutputTokenCap).toBe(cap);
  }

  describe.each([
    ["a plain call", false],
    ["a streamed call", true],
  ])("in %s", (_label, streaming) => {
    it.each([
      ["claude-sonnet-5-5", "high", 8_192],
      ["claude-opus-5", "high", 8_192],
      ["claude-fable-5-2", "high", 8_192],
      ["claude-opus-5-6", "medium", 4_096],
      ["claude-sonnet-5-6", "medium", 4_096],
      ["claude-haiku-5-5", "medium", 4_096],
    ])("adds room for the default thinking of %s (%s)", async (model, effort, thinkingBudget) => {
      const sent = await dispatch(plainRequest({ max_tokens: 350 }), model, streaming);
      expectCap(sent, thinkingBudget + 350);
      expect(sent.payload.output_config).toEqual({ effort });
      expect(sent.payload).not.toHaveProperty("thinking");
    });

    it("keeps a cap that already has room, and one on a model that does not think by default", async () => {
      expectCap(await dispatch(plainRequest({ max_tokens: 9_000 }), "claude-sonnet-5-5", streaming), 9_000);
      expectCap(await dispatch(plainRequest({ max_tokens: 350 }), "claude-haiku-4-5", streaming), 350);
      expectCap(await dispatch(plainRequest({ max_tokens: 350 }), "claude-opus-4-8", streaming), 350);
    });

    it.each(["claude-opus-5-5", "claude-opus-5-6", "claude-sonnet-5-6"])(
      "runs %s at its default effort when thinking is off, because it can't stop",
      async (model) => {
        const off = plainRequest({ max_tokens: 350, reasoning: { effort: "none" } });
        const sent = await dispatch(off, model, streaming);
        expectCap(sent, 4_096 + 350);
        expect(sent.payload.output_config).toEqual({ effort: "medium" });
        expect(sent.payload).not.toHaveProperty("thinking");
      },
    );

    it("adds no room where thinking really is off", async () => {
      const off = plainRequest({ max_tokens: 350, reasoning: { effort: "none" } });
      for (const model of ["claude-sonnet-5-5", "claude-opus-5", "claude-haiku-5-5", "claude-opus-4-8"]) {
        expectCap(await dispatch(off, model, streaming), 350);
      }
    });

    it.each([
      "claude-sonnet-5-5",
      "claude-sonnet-5-6",
      "claude-sonnet-5",
      "claude-opus-5-6",
      "claude-opus-5-5",
      "claude-opus-5",
      "claude-haiku-5-5",
      "claude-fable-5-2",
    ])("sends the effort GoatCitadel prefers to %s, with its room on top of the whole answer", async (model) => {
      for (const answer of [350, 1_200]) {
        const sent = await dispatch(plainRequest({ ...preferredEffort("low"), max_tokens: answer }), model, streaming);
        expectCap(sent, 1_024 + answer);
        expect(sent.payload.output_config).toEqual({ effort: "low" });
        expect(sent.payload).not.toHaveProperty("thinking");
      }
    });

    it.each(["claude-opus-4-8", "claude-sonnet-4-6", "claude-haiku-4-5"])(
      "never makes %s think because of an effort GoatCitadel prefers",
      async (model) => {
        const plain = await dispatch(plainRequest({ max_tokens: 350 }), model, streaming);
        const preferred = await dispatch(
          plainRequest({ ...preferredEffort("low"), max_tokens: 350 }),
          model,
          streaming,
        );
        expect(preferred.payload).toEqual(plain.payload);
        expectCap(preferred, 350);
      },
    );

    it("lets a named effort win over the one GoatCitadel prefers, Off included", async () => {
      const send = (effort: "high" | "none", model: string) =>
        dispatch(
          plainRequest({ ...preferredEffort("low"), max_tokens: 9_000, reasoning: { effort } }),
          model,
          streaming,
        );
      const high = await send("high", "claude-sonnet-5-5");
      expectCap(high, 9_000);
      expect(high.payload.output_config).toEqual({ effort: "high" });
      expect((await send("none", "claude-opus-5")).payload.thinking).toEqual({ type: "disabled" });
      expect((await send("none", "claude-opus-5-6")).payload.output_config).toEqual({ effort: "medium" });
      await expect(send("none", "claude-fable-5-2")).rejects.toThrow("cannot honor an explicit reasoning-off request");
    });

    it("still refuses a cap that is too small for the effort someone chose", async () => {
      await expect(
        dispatch(plainRequest({ max_tokens: 350, reasoning: { effort: "high" } }), "claude-sonnet-5-5", streaming),
      ).rejects.toThrow("must be greater than the 8192-token thinking budget for high reasoning");
    });
  });
});
