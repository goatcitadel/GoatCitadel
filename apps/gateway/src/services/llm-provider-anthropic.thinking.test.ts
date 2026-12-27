import { describe, expect, it } from "vitest";
import type { ChatCompletionReasoningEffort } from "@goatcitadel/contracts";
import { buildAnthropicMessagesPayload } from "./llm-provider-anthropic.js";

const REFUSED = "refused before it is sent";

function thinkingSent(model: string, effort?: ChatCompletionReasoningEffort): unknown {
  try {
    return buildAnthropicMessagesPayload(
      { messages: [{ role: "user", content: "hello" }], ...(effort ? { reasoning: { effort } } : {}) },
      model,
    ).thinking;
  } catch (error) {
    expect(String(error)).toContain(`Anthropic model ${model} cannot honor an explicit reasoning-off request.`);
    return REFUSED;
  }
}

// Anthropic's "Thinking types by model" table: a value a model does not take is a 400.
describe("the thinking value each Claude model is sent", () => {
  it.each([
    ["claude-opus-4-20250514", { type: "enabled", budget_tokens: 1_024 }, undefined],
    ["claude-haiku-4-5", { type: "enabled", budget_tokens: 1_024 }, undefined],
    ["claude-opus-4-5", { type: "enabled", budget_tokens: 1_024 }, undefined],
    ["claude-sonnet-4-6", { type: "adaptive" }, undefined],
    ["claude-opus-4-6", { type: "adaptive" }, undefined],
    ["claude-opus-4-7", { type: "adaptive" }, undefined],
    ["claude-opus-4-8", { type: "adaptive" }, undefined],
    ["claude-sonnet-5", undefined, { type: "disabled" }],
    ["claude-opus-5", undefined, { type: "disabled" }],
    ["claude-haiku-5-5", undefined, { type: "disabled" }],
    ["claude-sonnet-5-5", undefined, { type: "between_tools" }],
    ["claude-sonnet-5-6", undefined, undefined],
    ["claude-opus-5-5", undefined, undefined],
    ["claude-opus-5-6", undefined, undefined],
    ["claude-fable-5", undefined, REFUSED],
    ["claude-fable-5-2", undefined, REFUSED],
    ["claude-mythos-5-2", undefined, REFUSED],
    ["claude-mythos-preview", undefined, REFUSED],
  ])("%s", (model, withAnEffort, off) => {
    expect(thinkingSent(model)).toBeUndefined();
    expect(thinkingSent(model, "low")).toEqual(withAnEffort);
    expect(thinkingSent(model, "none")).toEqual(off);
  });

  it("sends nothing a newer Claude model than these might refuse", () => {
    for (const model of ["claude-opus-6", "claude-sonnet-5-7", "claude-haiku-6-1"]) {
      expect(thinkingSent(model)).toBeUndefined();
      expect(thinkingSent(model, "high")).toBeUndefined();
      expect(thinkingSent(model, "none")).toBeUndefined();
    }
  });

  it("names the effort instead of a budget on every model that thinks by default", () => {
    for (const model of ["claude-opus-5", "claude-opus-5-6", "claude-haiku-5-5", "claude-sonnet-5-5"]) {
      const payload = buildAnthropicMessagesPayload(
        { messages: [{ role: "user", content: "hello" }], reasoning: { effort: "xhigh" } },
        model,
      );
      expect(payload.output_config).toEqual({ effort: "xhigh" });
      expect(payload.max_tokens).toBe(17_408);
    }
  });

  it.each(["claude-sonnet-5-5", "claude-opus-5-5"])("never forces a tool on %s, even with thinking off", (model) => {
    const payload = buildAnthropicMessagesPayload(
      {
        messages: [{ role: "user", content: "hello" }],
        tools: [{ type: "function", function: { name: "lookup" } }],
        tool_choice: "required",
        reasoning: { effort: "none" },
      },
      model,
    );
    expect(payload.tool_choice).toEqual({ type: "auto" });
  });
});
