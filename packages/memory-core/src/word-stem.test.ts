import { describe, expect, it } from "vitest";
import { rankMemoryCandidates } from "./candidate-ranker.js";
import { tokenizeMemoryText } from "./tokenize.js";
import type { MemoryCandidate } from "./types.js";
import { stemEnglishWord } from "./word-stem.js";

describe("stemEnglishWord", () => {
  // Pairs from Porter's 1980 paper, one or more for each step.
  it.each([
    ["caresses", "caress"],
    ["ponies", "poni"],
    ["cats", "cat"],
    ["feed", "feed"],
    ["agreed", "agre"],
    ["plastered", "plaster"],
    ["motoring", "motor"],
    ["sing", "sing"],
    ["conflated", "conflat"],
    ["troubled", "troubl"],
    ["sized", "size"],
    ["hopping", "hop"],
    ["falling", "fall"],
    ["filing", "file"],
    ["happy", "happi"],
    ["sky", "sky"],
    ["relational", "relat"],
    ["conditional", "condit"],
    ["digitizer", "digit"],
    ["vietnamization", "vietnam"],
    ["hopefulness", "hope"],
    ["triplicate", "triplic"],
    ["electrical", "electr"],
    ["goodness", "good"],
    ["revival", "reviv"],
    ["adjustment", "adjust"],
    ["adoption", "adopt"],
    ["effective", "effect"],
    ["probate", "probat"],
    ["cease", "ceas"],
    ["controlling", "control"],
    ["roll", "roll"],
  ])("stems %s to %s", (word, stem) => {
    expect(stemEnglishWord(word)).toBe(stem);
  });

  it.each(["zürich", "собаки", "v24", "at", "犬猫", ""])("leaves %s as it is", (word) => {
    expect(stemEnglishWord(word)).toBe(word);
  });
});

describe("word forms in memory search", () => {
  it.each([
    ["running", "run"],
    ["puppies", "puppy"],
    ["preferences", "preferred preference"],
    ["deployed", "deploys"],
  ])("%s shares a token with %s", (query, saved) => {
    const tokens = new Set(tokenizeMemoryText(saved));
    expect(tokenizeMemoryText(query).some((token) => tokens.has(token))).toBe(true);
  });

  it("ranks a memory that uses another form of the word above an unrelated one", () => {
    const candidate = (candidateId: string, text: string): MemoryCandidate => ({
      candidateId,
      sourceType: "memory_item",
      sourceRef: candidateId,
      text,
    });
    const ranked = rankMemoryCandidates(
      "Where do I like running?",
      [candidate("a-shopping", "Buys oat milk on Fridays."), candidate("b-run", "Goes for a run by the river.")],
      { maxCandidates: 2 },
    );
    expect(ranked[0]?.candidateId).toBe("b-run");
    expect(ranked[0]?.rankSignals.lexicalScore).toBeGreaterThan(0);
  });
});
