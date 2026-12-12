// Adapted from OpenClaw extensions/memory-core/src/memory/mmr.ts and extensions/memory-core/src/memory/tokenize.ts at 0b53e1442b4 (MIT, Copyright (c) 2026 OpenClaw Foundation). See THIRD_PARTY_NOTICES.md.
import { tokenizeMemoryText } from "./tokenize.js";

// Carbonell & Goldstein (1998): maximize λ * relevance - (1-λ) * similarity.

export interface MmrCandidate {
  id: string;
  score: number;
  text: string;
}

export interface MmrOptions {
  /** 1 keeps pure score order; lower values trade relevance for diversity. */
  lambda: number;
  /** Most candidates to return. */
  limit: number;
}

interface PreparedText {
  tokens: ReadonlySet<string>;
  /** Set only for token-less text, which compares by literal equality. */
  emptyTokenText: string | undefined;
}

interface PreparedCandidate<T extends MmrCandidate> {
  candidate: T;
  text: PreparedText;
  relevance: number;
}

/**
 * Picks up to `limit` candidates by maximal marginal relevance. Relevance is the
 * min-max normalized score; similarity is token Jaccard over the text (the same
 * tokens the BM25 ranker uses, so CJK text compares by character bigrams). Ties
 * on the MMR score go to the higher raw score. The input is not modified.
 */
export function selectByMmr<T extends MmrCandidate>(candidates: readonly T[], options: MmrOptions): T[] {
  const limit = Math.max(0, Math.floor(options.limit));
  if (limit === 0 || candidates.length === 0) {
    return [];
  }
  const valid = candidates.filter((candidate) => Number.isFinite(candidate.score));
  if (!Number.isFinite(options.lambda) || options.lambda >= 1 || valid.length <= 1) {
    return valid.sort((left, right) => right.score - left.score).slice(0, limit);
  }
  let maxScore = -Infinity;
  let minScore = Infinity;
  for (const { score } of valid) {
    maxScore = Math.max(maxScore, score);
    minScore = Math.min(minScore, score);
  }
  const range = maxScore - minScore;
  const remaining: PreparedCandidate<T>[] = valid.map((candidate) => ({
    candidate,
    text: prepareText(candidate.text),
    relevance: range === 0 ? 1 : (candidate.score - minScore) / range,
  }));
  const maxSimilarity = new Map<PreparedCandidate<T>, number>(remaining.map((item) => [item, 0]));
  const selected: T[] = [];
  while (remaining.length > 0 && selected.length < limit) {
    let bestIndex = -1;
    let bestMmr = Number.NEGATIVE_INFINITY;
    for (let index = 0; index < remaining.length; index += 1) {
      const item = remaining[index]!;
      const mmr = options.lambda * item.relevance - (1 - options.lambda) * (maxSimilarity.get(item) ?? 0);
      const best = remaining[bestIndex];
      if (mmr > bestMmr || (mmr === bestMmr && item.candidate.score > (best?.candidate.score ?? -Infinity))) {
        bestMmr = mmr;
        bestIndex = index;
      }
    }
    if (bestIndex < 0) break;
    const [picked] = remaining.splice(bestIndex, 1);
    if (!picked) {
      break;
    }
    selected.push(picked.candidate);
    // A selected item's contribution never changes, so update each running
    // maximum once per pair instead of rescanning the selected items.
    for (const item of remaining) {
      const similarity = textSimilarity(item.text, picked.text);
      if (similarity > (maxSimilarity.get(item) ?? 0)) {
        maxSimilarity.set(item, similarity);
      }
    }
  }
  return selected;
}

function prepareText(text: string): PreparedText {
  const tokens = new Set(tokenizeMemoryText(text.normalize("NFC")));
  return { tokens, emptyTokenText: tokens.size === 0 ? text.trim().toLowerCase() : undefined };
}

// Distinct text outside the tokenizer's alphabet must not collapse as two empty sets.
function textSimilarity(left: PreparedText, right: PreparedText): number {
  if (left.tokens.size === 0 && right.tokens.size === 0) {
    return left.emptyTokenText === right.emptyTokenText ? 1 : 0;
  }
  const [smaller, larger] = left.tokens.size <= right.tokens.size ? [left, right] : [right, left];
  let intersection = 0;
  for (const token of smaller.tokens) {
    if (larger.tokens.has(token)) {
      intersection += 1;
    }
  }
  const union = left.tokens.size + right.tokens.size - intersection;
  return union === 0 ? 0 : intersection / union;
}
