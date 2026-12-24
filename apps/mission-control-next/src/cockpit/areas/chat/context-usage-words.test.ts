import { describe, expect, it } from "vitest";
import { contextPercent, describeContextUsage } from "./context-usage-words";

const usage = (usedTokens: number, contextWindowTokens?: number) => ({
  usedTokens,
  providerReported: true,
  ...(contextWindowTokens ? { contextWindowTokens } : {}),
});

describe("context usage words", () => {
  it("rounds the size and says how full the window is", () => {
    expect(describeContextUsage(usage(46_213, 200_000))).toBe("About 46,000 of 200,000 tokens (23%)");
    expect(describeContextUsage(usage(1_260, 8_192))).toBe("About 1,300 of 8,192 tokens (15%)");
    expect(describeContextUsage(usage(3, 8_192))).toBe("About 10 of 8,192 tokens (0%)");
  });

  it("never claims more than full", () => {
    expect(contextPercent(usage(250_000, 200_000))).toBe(100);
  });

  it("says when the limit or the size is not known", () => {
    expect(describeContextUsage(usage(46_213))).toBe("About 46,000 tokens. This model's limit isn't known.");
    expect(contextPercent(usage(46_213))).toBeUndefined();
    expect(describeContextUsage(null)).toBe("The size shows after the next answer.");
  });
});
