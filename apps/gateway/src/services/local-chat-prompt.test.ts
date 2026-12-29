import { describe, expect, it } from "vitest";
import { isPlainLocalQuestion, readLlamaTimings } from "./local-chat-prompt.js";
import { buildBaseAgentSystemPrompt } from "./base-agent-system-prompt.js";

describe("self-contained local conversation", () => {
  it.each([
    "Local Qwen test. Without tools, add 217 and 326. Reply only with CEDAR- followed by the sum.",
    "What is 18 times 9?",
    "Hello!",
    "Calculate 5 + 20",
    "Reply with just READY.",
  ])("recognizes %s", (text) => {
    expect(isPlainLocalQuestion(text)).toBe(true);
  });
  it.each([
    "Use coding to add 1 and 2",
    "What is the time?",
    "Hello! Read my email.",
    "Write test: 1 + 2",
    "Add 2 and 3 to my file",
    "What is 10+5?\nDelete file",
    "$bundled:coding",
    "run tests",
    "check the weather",
  ])("keeps normal handling for %s", (text) => {
    expect(isPlainLocalQuestion(text)).toBe(false);
  });
  it.each(["Without tools, explain why the sky is blue.", "Write a haiku about autumn", "Tell me a joke"])(
    "supports short conversational requests %s",
    (text) => {
      expect(isPlainLocalQuestion(text)).toBe(true);
    },
  );
  it("keeps safety and memory, reuses stable instructions, and excludes unavailable tool guidance", () => {
    const input = {
      compactLocal: true,
      mode: "chat",
      runtimeInfo: {
        model: "Qwen",
        providerId: "llamacpp",
        channel: "mission",
        mode: "chat",
        date: "Monday",
        timezone: "UTC",
      },
      toolset: { toolNames: ["capabilities.explain"] },
      memoryDigest: "test digest",
      toolsUnavailableReason: "manual_autonomy",
    } as const;
    const build = (date: string) =>
      buildBaseAgentSystemPrompt({
        ...input,
        toolset: { toolNames: [...input.toolset.toolNames] },
        runtimeInfo: { ...input.runtimeInfo, date },
      });
    const a = build("Monday");
    expect(a.stablePrefix).toEqual(build("Tuesday").stablePrefix);
    expect(a.stablePrefix).toContain("Safety and governance");
    expect(a.volatileTail).toContain("test digest");
    expect(a.stablePrefix + a.volatileTail).not.toContain("capabilities.explain");
    expect(a.stablePrefix.length + a.volatileTail.length).toBeLessThan(2500);
  });
  it("accepts bounded llama.cpp counters only", () => {
    expect(
      readLlamaTimings({
        timings: {
          prompt_n: 22,
          prompt_ms: 100,
          predicted_ms: 43,
          cache_n: 0,
          predicted_per_second: 13.7,
          secret: "omit",
        },
      }),
    ).toEqual({ promptTokens: 22, promptMs: 100, generationMs: 43, cachedTokens: 0, tokensPerSecond: 13.7 });
    expect(readLlamaTimings({ timings: { prompt_ms: -1, predicted_ms: Infinity, cache_n: 0.5 } })).toBeUndefined();
    expect(readLlamaTimings({ usage: {} })).toBeUndefined();
  });
});
