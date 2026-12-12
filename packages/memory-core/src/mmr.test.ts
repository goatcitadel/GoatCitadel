import { describe, expect, it } from "vitest";
import { selectByMmr } from "./mmr.js";

describe("selectByMmr", () => {
  it("discards invalid scores and falls back to score order for an invalid lambda", () => {
    const high = { id: "high", score: 2, text: "first" };
    const low = { id: "low", score: 1, text: "last" };
    const invalid = [NaN, Infinity, -Infinity].map((score) => ({ ...low, score }));
    for (const lambda of [0.7, NaN, 1]) {
      expect(selectByMmr([high, ...invalid, low], { lambda, limit: 3 })).toEqual([high, low]);
      expect(selectByMmr(invalid, { lambda, limit: 1 })).toEqual([]);
    }
  });

  it("MMR drops near-duplicates", () => {
    const picked = selectByMmr(
      [
        { id: "a", score: 0.9, text: "Our puppy is named Biscuit" },
        { id: "b", score: 0.89, text: "Our puppy is named Biscuit." },
        { id: "c", score: 0.85, text: "Biscuit eats salmon kibble" },
        { id: "d", score: 0.3, text: "Weather tomorrow looks rainy" },
      ],
      { lambda: 0.7, limit: 2 },
    );
    expect(picked.map((candidate) => candidate.id)).toEqual(["a", "c"]);
  });

  it("lambda 1 keeps pure score order", () => {
    const picked = selectByMmr(
      [
        { id: "low", score: 0.2, text: "same words here" },
        { id: "high", score: 0.9, text: "same words here" },
        { id: "mid", score: 0.5, text: "same words here" },
      ],
      { lambda: 1, limit: 3 },
    );
    expect(picked.map((candidate) => candidate.id)).toEqual(["high", "mid", "low"]);
  });

  it("respects the limit and handles empty input", () => {
    expect(selectByMmr([], { lambda: 0.7, limit: 3 })).toEqual([]);
    const picked = selectByMmr(
      [
        { id: "a", score: 0.9, text: "alpha" },
        { id: "b", score: 0.8, text: "bravo" },
      ],
      { lambda: 0.7, limit: 1 },
    );
    expect(picked.map((candidate) => candidate.id)).toEqual(["a"]);
    expect(selectByMmr([{ id: "a", score: 0.9, text: "alpha" }], { lambda: 0.7, limit: 0 })).toEqual([]);
  });

  it("treats distinct token-less text as dissimilar", () => {
    const picked = selectByMmr(
      [
        { id: "a", score: 0.9, text: "??" },
        { id: "b", score: 0.85, text: "!!" },
        { id: "c", score: 0.1, text: "alpha bravo" },
      ],
      { lambda: 0.7, limit: 2 },
    );
    expect(picked.map((candidate) => candidate.id)).toEqual(["a", "b"]);
  });
});
