import { describe, expect, it } from "vitest";
import { MEMORY_HYBRID_DEFAULTS, scaleKeywordScores } from "./hybrid-score.js";

describe("hybrid score", () => {
  it("keyword scores rescale against the best vector score", () => {
    expect(scaleKeywordScores([1, 0.5, 0], 0.6)).toEqual([0.6, 0.3, 0]);
  });

  it("leaves keyword scores unchanged without a vector score or keyword hit", () => {
    expect(scaleKeywordScores([0.4, 0.2], 0)).toEqual([0.4, 0.2]);
    expect(scaleKeywordScores([0, 0], 0.8)).toEqual([0, 0]);
  });

  it("never raises a keyword score above itself", () => {
    expect(scaleKeywordScores([0.2, 0.1], 0.9)).toEqual([0.2, 0.1]);
  });

  it("uses the upstream hybrid defaults", () => {
    expect(MEMORY_HYBRID_DEFAULTS).toEqual({
      vectorWeight: 0.7,
      textWeight: 0.3,
      minScore: 0.35,
      candidateMultiplier: 4,
      mmrLambda: 0.7,
      halfLifeDays: 30,
    });
  });
});
