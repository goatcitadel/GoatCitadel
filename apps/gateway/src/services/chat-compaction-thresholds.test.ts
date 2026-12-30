import { describe, expect, it } from "vitest";
import { localCompactionThresholds, resolveCompactionThresholds } from "./chat-compaction-thresholds.js";

describe("chat compaction budgets", () => {
  it("keeps the existing hosted and unknown-window thresholds", () => {
    expect(resolveCompactionThresholds(undefined)).toEqual({ triggerTokens: 2200, rearmTokens: 1600 });
    expect(resolveCompactionThresholds(4096).triggerTokens).toBe(2200);
    expect(resolveCompactionThresholds(65_536).triggerTokens).toBe(26_214);
    expect(resolveCompactionThresholds(250_000).triggerTokens).toBe(64_000);
  });

  it("scales local thresholds without the cloud cap, preserving a gap for rearming", () => {
    const qwen = { contextWindow: 65_536, outputTokenLimit: 16_384, percent: 80 };
    expect(localCompactionThresholds(qwen, false).triggerTokens).toBe(52_428);
    expect(localCompactionThresholds(qwen, true).triggerTokens).toBe(46_952);
    const local = { contextWindow: 250_000, outputTokenLimit: 8192, percent: 80 };
    expect(localCompactionThresholds(local, false)).toMatchObject({
      triggerTokens: 200_000,
      rearmTokens: 125_000,
      targetTokens: 112_500,
    });
    const lower = localCompactionThresholds({ ...local, percent: 40 }, false);
    expect(lower.targetTokens).toBeLessThan(lower.rearmTokens);
    expect(lower.rearmTokens).toBeLessThan(lower.triggerTokens);
    expect(lower.triggerTokens).toBe(100_000);
  });

  it("does not reserve the whole window on a model with a very large output cap", () => {
    const small = localCompactionThresholds({ contextWindow: 8192, outputTokenLimit: 8192, percent: 80 }, true);
    expect(small.triggerTokens).toBe(5735);
    const tiny = localCompactionThresholds({ contextWindow: 2048, outputTokenLimit: 1024, percent: 80 }, false);
    expect(tiny.triggerTokens).toBe(1395);
  });
});
