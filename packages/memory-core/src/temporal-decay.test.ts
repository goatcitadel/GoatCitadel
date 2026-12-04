import { describe, expect, it } from "vitest";
import { applyTemporalDecay } from "./temporal-decay.js";

describe("applyTemporalDecay", () => {
  it("decay halves at the half-life", () => {
    expect(applyTemporalDecay(1, 30, { halfLifeDays: 30 })).toBeCloseTo(0.5, 6);
  });

  it("non-finite age leaves the score unchanged", () => {
    expect(applyTemporalDecay(0.8, Number.NaN, { halfLifeDays: 30 })).toBe(0.8);
    expect(applyTemporalDecay(0.8, Number.POSITIVE_INFINITY, { halfLifeDays: 30 })).toBe(0.8);
  });

  it("pinned items are not decayed", () => {
    expect(applyTemporalDecay(0.8, 365, { halfLifeDays: 30, exempt: true })).toBe(0.8);
  });

  it("clamps future ages to no decay", () => {
    expect(applyTemporalDecay(0.8, -5, { halfLifeDays: 30 })).toBe(0.8);
  });
});
