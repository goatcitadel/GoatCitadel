import { describe, expect, it } from "vitest";
import {
  anthropicModelRejectsSamplingControls,
  assertAnthropicThinkingFitsMaxTokens,
  isChatVisibleAnswerCap,
  markChatVisibleAnswerCap,
  resolveAnthropicEffort,
  resolveAnthropicMaxTokensForVisibleOutput,
  resolveAnthropicThinkingBudgetTokens,
  resolveAnthropicThinkingMode,
  sizeChatOutputCapForAnthropicThinking,
} from "./anthropic-reasoning-budget.js";

describe("Chat output cap on Anthropic thinking models", () => {
  it("treats the Chat cap as the visible answer and adds the thinking budget", () => {
    // Chat's minimal thinking (low) with its 300-token answer cap.
    expect(sizeChatOutputCapForAnthropicThinking({ maxTokens: 300, effort: "low", model: "claude-sonnet-4-6" })).toBe(
      1_324,
    );
    expect(
      sizeChatOutputCapForAnthropicThinking({ maxTokens: 900, effort: "medium", model: "claude-sonnet-4-6" }),
    ).toBe(4_996);
  });
  it("uses the model's default effort when Chat sent none", () => {
    expect(sizeChatOutputCapForAnthropicThinking({ maxTokens: 900, model: "claude-sonnet-5-5" })).toBe(9_092);
    expect(sizeChatOutputCapForAnthropicThinking({ maxTokens: 900, model: "claude-sonnet-4-6" })).toBe(900);
  });
  it("leaves the cap alone when thinking is off or no cap was sent", () => {
    expect(sizeChatOutputCapForAnthropicThinking({ maxTokens: 300, effort: "none", model: "claude-sonnet-4-6" })).toBe(
      300,
    );
    expect(sizeChatOutputCapForAnthropicThinking({ effort: "low", model: "claude-sonnet-4-6" })).toBeUndefined();
  });
  it("keeps a cap that already holds the thinking budget, so a sized total is not counted twice", () => {
    // Model-council synthesis: high thinking (8,192) plus its 1,600-token answer.
    expect(
      sizeChatOutputCapForAnthropicThinking({ maxTokens: 9_792, effort: "high", model: "claude-sonnet-4-6" }),
    ).toBe(9_792);
  });
  it("always adds the budget to a cap marked as a visible-answer allowance, whatever its size", () => {
    // Research-list Chat at minimal thinking: a 1,600-token answer cap above the 1,024 budget.
    expect(
      sizeChatOutputCapForAnthropicThinking({
        maxTokens: 1_600,
        effort: "low",
        model: "claude-sonnet-4-6",
        visibleAnswerCap: true,
      }),
    ).toBe(2_624);
    expect(sizeChatOutputCapForAnthropicThinking({ maxTokens: 1_600, effort: "low", model: "claude-sonnet-4-6" })).toBe(
      1_600,
    );
  });
  it("marks a request's cap as a visible-answer allowance that survives internal spreads only", () => {
    const marked = markChatVisibleAnswerCap({ messages: [], max_tokens: 1_600 });
    expect(isChatVisibleAnswerCap(marked)).toBe(true);
    expect(isChatVisibleAnswerCap({ ...marked, max_tokens: 2_624 })).toBe(true);
    expect(isChatVisibleAnswerCap({ messages: [], max_tokens: 9_792 })).toBe(false);
    expect(JSON.parse(JSON.stringify(marked))).toEqual({ messages: [], max_tokens: 1_600 });
  });
  it("never exceeds the model's output limit", () => {
    expect(
      sizeChatOutputCapForAnthropicThinking({
        maxTokens: 900,
        effort: "max",
        model: "claude-opus-4-8",
        outputTokenLimit: 32_000,
      }),
    ).toBe(32_000);
  });
});

describe("Anthropic reasoning budgets", () => {
  it("maps every governed reasoning effort to one bounded thinking budget", () => {
    expect(resolveAnthropicThinkingBudgetTokens("none")).toBeUndefined();
    expect(resolveAnthropicThinkingBudgetTokens("low")).toBe(1_024);
    expect(resolveAnthropicThinkingBudgetTokens("medium")).toBe(4_096);
    expect(resolveAnthropicThinkingBudgetTokens("high")).toBe(8_192);
    expect(resolveAnthropicThinkingBudgetTokens("xhigh")).toBe(16_384);
    expect(resolveAnthropicThinkingBudgetTokens("max")).toBe(32_768);
    expect(resolveAnthropicThinkingBudgetTokens("ultra")).toBe(65_536);
  });

  it("adds a visible-answer allowance above the thinking budget", () => {
    expect(resolveAnthropicMaxTokensForVisibleOutput({ effort: "xhigh", visibleOutputTokenBudget: 1_600 })).toBe(
      17_984,
    );
    expect(resolveAnthropicMaxTokensForVisibleOutput({ effort: "none", visibleOutputTokenBudget: 1_600 })).toBe(1_600);
  });

  it("rejects explicit max token caps that cannot contain the thinking budget", () => {
    expect(() => assertAnthropicThinkingFitsMaxTokens({ effort: "medium", maxTokens: 4_096 })).toThrow(
      /must be greater/i,
    );
    expect(() => assertAnthropicThinkingFitsMaxTokens({ effort: "medium", maxTokens: 4_097 })).not.toThrow();
  });

  it("classifies manual, adaptive opt-in, adaptive default, and always-on model families", () => {
    expect(resolveAnthropicThinkingMode("claude-opus-4-5")).toBe("manual");
    expect(resolveAnthropicThinkingMode("claude-sonnet-4-6")).toBe("adaptive_opt_in");
    expect(resolveAnthropicThinkingMode("claude-opus-4-8")).toBe("adaptive_opt_in");
    expect(resolveAnthropicThinkingMode("claude-sonnet-5")).toBe("adaptive_default_disable_supported");
    expect(resolveAnthropicThinkingMode("claude-fable-5")).toBe("adaptive_always_on");
    expect(resolveAnthropicThinkingMode("claude-mythos-preview")).toBe("adaptive_always_on");
  });

  it("fails closed when GoatCitadel cannot preserve the requested provider effort", () => {
    for (const model of [
      "claude-opus-4-8",
      "claude-opus-5",
      "claude-opus-5-6",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
    ]) {
      expect(resolveAnthropicEffort({ effort: "xhigh", model })).toBe("xhigh");
    }
    for (const model of ["claude-opus-4-6", "claude-mythos-preview"]) {
      expect(() => resolveAnthropicEffort({ effort: "xhigh", model })).toThrow(/does not support xhigh/i);
    }
    expect(() => resolveAnthropicEffort({ effort: "xhigh", model: "claude-sonnet-4-6" })).toThrow(
      /does not support xhigh/i,
    );
    expect(() => resolveAnthropicEffort({ effort: "ultra", model: "claude-opus-4-8" })).toThrow(
      /does not support the ultra/i,
    );
    expect(() => resolveAnthropicEffort({ effort: "none", model: "claude-fable-5" })).toThrow(
      /cannot honor an explicit reasoning-off/i,
    );
  });
});

// Anthropic's "Thinking types by model" and sampling rules, API version 2023-06-01.
describe("Claude model rules", () => {
  // A 900-token cap shows the default effort: no thinking 900, medium 4,996, high 9,092.
  it.each([
    ["claude-3-5-sonnet-20241022", "manual", 900, false],
    ["claude-sonnet-4-20250514", "manual", 900, false],
    ["claude-opus-4-1-20250805", "manual", 900, false],
    ["claude-haiku-4-5-20251001", "manual", 900, false],
    ["claude-opus-4-5", "manual", 900, false],
    ["claude-sonnet-4-6", "adaptive_opt_in", 900, false],
    ["claude-opus-4-6", "adaptive_opt_in", 900, false],
    ["claude-opus-4-7", "adaptive_opt_in", 900, true],
    ["claude-opus-4-8", "adaptive_opt_in", 900, true],
    ["claude-sonnet-5", "adaptive_default_disable_supported", 9_092, true],
    ["claude-opus-5", "adaptive_default_disable_supported", 9_092, true],
    ["claude-haiku-5-5", "adaptive_default_disable_supported", 4_996, true],
    ["claude-sonnet-5-5", "adaptive_default_between_tools", 9_092, true],
    ["claude-sonnet-5-6", "adaptive_always_on", 4_996, true],
    ["claude-opus-5-5", "adaptive_always_on", 4_996, true],
    ["claude-opus-5-6", "adaptive_always_on", 4_996, true],
    ["claude-fable-5", "adaptive_always_on", 9_092, true],
    ["claude-fable-5-2", "adaptive_always_on", 9_092, true],
    ["claude-mythos-5-2", "adaptive_always_on", 9_092, true],
    ["claude-mythos-preview", "adaptive_always_on", 9_092, true],
    ["a-model-that-is-not-claude", "manual", 900, false],
  ])("%s", (model, thinkingMode, capFor900Tokens, refusesSampling) => {
    expect(resolveAnthropicThinkingMode(model)).toBe(thinkingMode);
    expect(sizeChatOutputCapForAnthropicThinking({ maxTokens: 900, model })).toBe(capFor900Tokens);
    expect(anthropicModelRejectsSamplingControls(model)).toBe(refusesSampling);
  });

  it("keeps room for thinking in Chat's cap when it is off on a model that can't stop", () => {
    const capWhenOff = (model: string) =>
      sizeChatOutputCapForAnthropicThinking({ maxTokens: 4_096, effort: "none", model, visibleAnswerCap: true });
    expect(capWhenOff("claude-opus-5-5")).toBe(8_192);
    expect(capWhenOff("claude-sonnet-5-5")).toBe(4_096);
  });

  it.each([
    ["claude-opus-5-6", "anthropic/claude-opus-5.6"],
    ["claude-opus-5-6", "us.anthropic.claude-opus-5-6"],
    ["claude-opus-5-6", "arn:aws:bedrock:us-east-1:111122223333:inference-profile/us.anthropic.claude-opus-5-6"],
    ["claude-sonnet-5-5", " Claude-Sonnet-5-5 "],
    ["claude-haiku-5-5", "claude-haiku-5-5-20261001"],
    ["claude-opus-4-6", "anthropic.claude-opus-4-6-v1"],
    ["claude-opus-4-5", "global.anthropic.claude-opus-4-5-20251101-v1:0"],
    ["claude-opus-4-5", "claude-opus-4-5@20251101"],
  ])("reads %s from %s", (model, otherForm) => {
    expect(resolveAnthropicThinkingMode(otherForm)).toBe(resolveAnthropicThinkingMode(model));
    expect(sizeChatOutputCapForAnthropicThinking({ maxTokens: 900, model: otherForm })).toBe(
      sizeChatOutputCapForAnthropicThinking({ maxTokens: 900, model }),
    );
    expect(anthropicModelRejectsSamplingControls(otherForm)).toBe(anthropicModelRejectsSamplingControls(model));
  });
});
