import { describe, expect, it } from "vitest";
import {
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
    expect(resolveAnthropicEffort({ effort: "xhigh", model: "claude-opus-4-8" })).toBe("xhigh");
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
