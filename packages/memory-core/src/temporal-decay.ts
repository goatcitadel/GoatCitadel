// Adapted from OpenClaw extensions/memory-core/src/memory/temporal-decay.ts at 0b53e1442b4 (MIT, Copyright (c) 2026 OpenClaw Foundation). See THIRD_PARTY_NOTICES.md.

export interface TemporalDecayOptions {
  halfLifeDays: number;
  /** Exempt items (for example pinned memories) keep their score at any age. */
  exempt?: boolean;
}

/**
 * Exponential decay: `score · exp(−ln2 / halfLife · max(0, ageDays))`. A future
 * timestamp counts as age 0; a non-finite age or half-life leaves the score
 * unchanged.
 */
export function applyTemporalDecay(score: number, ageDays: number, options: TemporalDecayOptions): number {
  if (options.exempt === true) {
    return score;
  }
  const clampedAge = Math.max(0, ageDays);
  if (!Number.isFinite(clampedAge) || !Number.isFinite(options.halfLifeDays) || options.halfLifeDays <= 0) {
    return score;
  }
  return score * Math.exp(-(Math.LN2 / options.halfLifeDays) * clampedAge);
}
