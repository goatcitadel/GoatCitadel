// Adapted from OpenClaw extensions/memory-core/src/memory/hybrid.ts and src/agents/memory-search.ts at 0b53e1442b4 (MIT, Copyright (c) 2026 OpenClaw Foundation). See THIRD_PARTY_NOTICES.md.

/**
 * Hybrid ranking defaults used when a real embedding provider is active.
 * `candidateMultiplier` sizes the pool MMR picks from (`maxCandidates * 4`).
 */
export const MEMORY_HYBRID_DEFAULTS: Readonly<{
  vectorWeight: 0.7;
  textWeight: 0.3;
  minScore: 0.35;
  candidateMultiplier: 4;
  mmrLambda: 0.7;
  halfLifeDays: 30;
}> = Object.freeze({
  vectorWeight: 0.7,
  textWeight: 0.3,
  minScore: 0.35,
  candidateMultiplier: 4,
  mmrLambda: 0.7,
  halfLifeDays: 30,
});

/**
 * Rescales keyword scores so the strongest keyword hit may earn at most the best
 * vector score, and no hit gains credit: `min(text, text / maxText · bestVector)`.
 * When there is no vector score (or no keyword hit) the scores are unchanged.
 * Returns a new array.
 */
export function scaleKeywordScores(textScores: readonly number[], bestVectorScore: number): number[] {
  const maxText = Math.max(0, ...textScores.filter((score) => Number.isFinite(score)));
  if (!(bestVectorScore > 0) || maxText === 0) {
    return [...textScores];
  }
  return textScores.map((score) => (score > 0 ? Math.min(score, (score / maxText) * bestVectorScore) : score));
}
