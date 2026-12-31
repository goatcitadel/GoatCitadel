import { describe, expect, it } from "vitest";
import { AgentModelSchema, AgentRunLimitsSchema } from "./agent-model.js";
import { MAX_CHAT_PROVIDER_FALLBACKS } from "./chat.js";

const main = { providerId: "anthropic", model: "claude-opus-5-6" };
const backup = (model: string) => ({ providerId: "openai", model, allowLocalToCloud: false });

describe("AgentModelSchema", () => {
  it.each([
    ["a model", main],
    ["a thinking level alone", { thinkingLevel: "deep" }],
    ["everything", { ...main, thinkingLevel: "off", fallbacks: [backup("a"), backup("b")], allowLocalToCloud: true }],
  ])("accepts %s", (_name, value) => {
    expect(AgentModelSchema.parse(value)).toEqual(value);
  });

  it.each([
    ["nothing", {}],
    ["a model without its provider", { model: "claude-opus-5-6" }],
    ["a provider without a model", { providerId: "anthropic" }],
    ["backups without a model", { thinkingLevel: "deep", fallbacks: [backup("a")] }],
    ["consent without a model", { thinkingLevel: "deep", allowLocalToCloud: true }],
    ["the same backup twice", { ...main, fallbacks: [backup("a"), backup("a")] }],
    ["the model as its own backup", { ...main, fallbacks: [{ ...main, allowLocalToCloud: false }] }],
    ["an unknown level", { ...main, thinkingLevel: "huge" }],
    ["a setting nothing uses", { ...main, temperature: 0.2 }],
  ])("refuses %s", (_name, value) => {
    expect(AgentModelSchema.safeParse(value).success).toBe(false);
  });

  it("takes as many backups as a chat does", () => {
    const fallbacks = Array.from({ length: MAX_CHAT_PROVIDER_FALLBACKS }, (_, index) => backup(`m${index}`));
    expect(AgentModelSchema.safeParse({ ...main, fallbacks }).success).toBe(true);
    expect(AgentModelSchema.safeParse({ ...main, fallbacks: [...fallbacks, backup("extra")] }).success).toBe(false);
  });
});

describe("AgentRunLimitsSchema", () => {
  it("takes any positive amount", () => {
    const limits = { costUsd: 0.001, minutes: 100_000, toolCalls: 1_000_000 };
    expect(AgentRunLimitsSchema.parse(limits)).toEqual(limits);
  });

  it.each([{}, { costUsd: 0 }, { minutes: -1 }, { toolCalls: 1.5 }, { costUsd: Number.POSITIVE_INFINITY }])(
    "refuses %j",
    (value) => {
      expect(AgentRunLimitsSchema.safeParse(value).success).toBe(false);
    },
  );
});
