import { MEMORY_HYBRID_DEFAULTS, scaleKeywordScores } from "./hybrid-score.js";
import { selectByMmr } from "./mmr.js";
import { applyTemporalDecay } from "./temporal-decay.js";
import { tokenizeMemoryText } from "./tokenize.js";
import type { MemoryCandidate, RankedMemoryCandidate } from "./types.js";

export interface CandidateRankerOptions {
  maxCandidates: number;
  nowIso?: string;
  queryEmbedding?: number[];
  /**
   * Whether the active embedding provider produces real semantic vectors. The
   * default `pseudo` provider is a char-bucket hash with no semantic signal:
   * its cosine between unrelated strings is high enough to clear the 0.65 gate,
   * so counting it injects relevance-uncorrelated noise that degrades the BM25
   * ordering. When this is not `true`, the embedding term contributes nothing
   * (ranking stays lexical + recency). Defaults to off (safe) when omitted.
   * When it is `true`, ranking uses the weighted hybrid score (vector 0.7, text
   * 0.3), a 30-day half-life (pinned items exempt), a 0.35 minimum and MMR.
   */
  embeddingProviderIsReal?: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function rankMemoryCandidates(
  prompt: string,
  candidates: MemoryCandidate[],
  options: CandidateRankerOptions,
): RankedMemoryCandidate[] {
  if (options.embeddingProviderIsReal === true) {
    const hybrid = rankHybridCandidates(prompt, candidates, options);
    if (hybrid) {
      return hybrid;
    }
  }
  return rankLexicalCandidates(prompt, candidates, options);
}

/**
 * Weighted hybrid ranking for a real embedding provider. Returns `undefined`
 * when no candidate clears the minimum score, so the caller keeps the lexical
 * order instead of returning nothing.
 */
function rankHybridCandidates(
  prompt: string,
  candidates: MemoryCandidate[],
  options: CandidateRankerOptions,
): RankedMemoryCandidate[] | undefined {
  const maxCandidates = Math.max(0, Math.floor(options.maxCandidates));
  if (maxCandidates === 0) {
    return [];
  }
  const { vectorWeight, textWeight, minScore, candidateMultiplier, mmrLambda, halfLifeDays } = MEMORY_HYBRID_DEFAULTS;
  const terms = tokenizeMemoryText(prompt);
  const now = Date.parse(options.nowIso ?? new Date().toISOString());
  const bm25 = calculateBm25Scores(terms, candidates);
  const sourceCounts = countSourceRefs(candidates);
  const vectors = candidates.map((candidate) => hybridVectorSignal(options.queryEmbedding, candidate));
  const texts = candidates.map((candidate, index) =>
    Math.min(1, (bm25[index] ?? 0) + semanticHintScore(terms, candidate.retrievalHints)),
  );
  const scaledTexts = scaleKeywordScores(texts, Math.max(0, ...vectors.map((vector) => vector.score)));

  const scored = candidates.map((candidate, index) => {
    const lexical = bm25[index] ?? 0;
    const vector = vectors[index]!;
    // The score floor is checked on the pre-decay content, so a durable old fact
    // that matches strongly is never dropped for its age; decay only orders.
    const content = vectorWeight * vector.score + textWeight * (scaledTexts[index] ?? 0);
    const decayed = applyTemporalDecay(content, ageInDays(now, candidate.timestamp), {
      halfLifeDays,
      exempt: candidate.pinned === true,
    });
    const diversity = sourceDiversityScore(candidate, sourceCounts);
    const rankScore = decayed + diversity;
    const ranked = {
      ...candidate,
      rankScore,
      rankSignals: {
        lexicalScore: roundScore(lexical),
        lexicalBm25Score: roundScore(lexical),
        semanticHintScore: roundScore(semanticHintScore(terms, candidate.retrievalHints)),
        embeddingStatus: vector.status,
        ...(vector.dimensions ? { embeddingDimensions: vector.dimensions } : {}),
        ...(vector.score > 0
          ? {
              semanticVectorScore: roundScore(vector.score),
              embeddingScore: roundScore(vectorWeight * vector.score),
            }
          : {}),
        // The stepped recency bonus is replaced by temporal decay on this path.
        recencyScore: 0,
        diversityScore: roundScore(diversity),
        totalScore: roundScore(rankScore),
      },
    } satisfies RankedMemoryCandidate;
    return { ranked, content, vector: vector.score, lexical };
  });

  const strict = scored.filter((entry) => entry.content >= minScore);
  if (strict.length === 0) {
    return undefined;
  }
  const pool = strict
    .map((entry) => entry.ranked)
    .sort(compareRanked)
    .slice(0, maxCandidates * candidateMultiplier);
  const picked = selectByMmr(
    pool.map((ranked) => ({ id: ranked.candidateId, score: ranked.rankScore, text: ranked.text, ranked })),
    { lambda: mmrLambda, limit: maxCandidates },
  ).map((entry) => entry.ranked);
  const keywordOnly = scored
    .filter((entry) => entry.content < minScore && entry.vector === 0 && entry.lexical > 0)
    .map((entry) => entry.ranked)
    .sort(compareRanked);
  return [...picked, ...keywordOnly].slice(0, maxCandidates);
}

function hybridVectorSignal(
  queryEmbedding: number[] | undefined,
  candidate: MemoryCandidate,
): ReturnType<typeof embeddingSignal> {
  const indexedScore = candidate.indexedSemanticScore;
  if (typeof indexedScore === "number" && Number.isFinite(indexedScore) && indexedScore >= 0 && indexedScore <= 1) {
    return { score: indexedScore, status: "used" };
  }
  return embeddingSignal(queryEmbedding, candidate.embedding, true, { gated: false });
}

function ageInDays(nowMs: number, timestamp?: string): number {
  if (!timestamp) {
    return Number.NaN;
  }
  const ts = Date.parse(timestamp);
  return Number.isNaN(ts) ? Number.NaN : (nowMs - ts) / DAY_MS;
}

function compareRanked(left: RankedMemoryCandidate, right: RankedMemoryCandidate): number {
  const scoreDelta = right.rankScore - left.rankScore;
  if (scoreDelta !== 0) {
    return scoreDelta;
  }
  if (left.candidateId < right.candidateId) {
    return -1;
  }
  if (left.candidateId > right.candidateId) {
    return 1;
  }
  return 0;
}

/** Today's lexical + recency ranking; unchanged for word-match-only recall. */
function rankLexicalCandidates(
  prompt: string,
  candidates: MemoryCandidate[],
  options: CandidateRankerOptions,
): RankedMemoryCandidate[] {
  const terms = tokenizeMemoryText(prompt);
  const now = Date.parse(options.nowIso ?? new Date().toISOString());
  const bm25 = calculateBm25Scores(terms, candidates);
  const sourceCounts = countSourceRefs(candidates);

  const scored = candidates.map((candidate, index) => {
    const lexical = bm25[index] ?? 0;
    const semanticHint = semanticHintScore(terms, candidate.retrievalHints);
    const indexedScore = candidate.indexedSemanticScore;
    const embedding =
      options.embeddingProviderIsReal === true &&
      typeof indexedScore === "number" &&
      Number.isFinite(indexedScore) &&
      indexedScore >= 0.65 &&
      indexedScore <= 1
        ? { score: Math.min(0.35, indexedScore - 0.65), status: "used" as const }
        : embeddingSignal(options.queryEmbedding, candidate.embedding, options.embeddingProviderIsReal === true);
    const recency = recencyScore(now, candidate.timestamp);
    const diversity = sourceDiversityScore(candidate, sourceCounts);
    const rankScore = lexical + semanticHint + embedding.score + recency + diversity;
    return {
      ...candidate,
      rankScore,
      rankSignals: {
        lexicalScore: roundScore(lexical),
        lexicalBm25Score: roundScore(lexical),
        semanticHintScore: roundScore(semanticHint),
        embeddingStatus: embedding.status,
        ...(embedding.dimensions ? { embeddingDimensions: embedding.dimensions } : {}),
        ...(embedding.score > 0
          ? { semanticVectorScore: roundScore(embedding.score), embeddingScore: roundScore(embedding.score) }
          : {}),
        recencyScore: roundScore(recency),
        diversityScore: roundScore(diversity),
        totalScore: roundScore(rankScore),
      },
    } satisfies RankedMemoryCandidate;
  });

  scored.sort(compareRanked);
  const maxCandidates = Math.max(0, Math.floor(options.maxCandidates));
  return maxCandidates === 0 ? [] : scored.slice(0, maxCandidates);
}

function roundScore(value: number): number {
  return Number(value.toFixed(3));
}

function semanticHintScore(terms: string[], hints?: string[]): number {
  if (terms.length === 0 || !hints?.length) {
    return 0;
  }
  const hintTerms = hints.flatMap((hint) => tokenizeMemoryText(hint));
  if (hintTerms.length === 0) {
    return 0;
  }
  let hits = 0;
  for (const term of terms) {
    if (hintTerms.some((hint) => hint === term)) {
      hits += 1;
    }
  }
  return Math.min(0.2, (hits / terms.length) * 0.2);
}

function calculateBm25Scores(queryTerms: string[], candidates: MemoryCandidate[]): number[] {
  if (queryTerms.length === 0 || candidates.length === 0) {
    return candidates.map(() => 0);
  }
  const uniqueQueryTerms = Array.from(new Set(queryTerms));
  const documents = candidates.map((candidate) => tokenizeMemoryText(candidate.text));
  const averageLength = documents.reduce((sum, doc) => sum + doc.length, 0) / documents.length || 1;

  const N = candidates.length;
  const termFreqs = Array.from({ length: N }, () => new Int32Array(uniqueQueryTerms.length));
  const docFreqs = new Int32Array(uniqueQueryTerms.length);

  for (let i = 0; i < N; i++) {
    const doc = documents[i];
    if (!doc || doc.length === 0) {
      continue;
    }
    const freqs = termFreqs[i];
    if (!freqs) {
      continue;
    }
    for (let j = 0; j < uniqueQueryTerms.length; j++) {
      const term = uniqueQueryTerms[j];
      if (term === undefined) {
        continue;
      }
      let count = 0;
      for (let k = 0; k < doc.length; k++) {
        const token = doc[k];
        if (token !== undefined && token === term) {
          count++;
        }
      }
      if (count > 0) {
        freqs[j] = count;
        const currentDf = docFreqs[j];
        if (currentDf !== undefined) {
          docFreqs[j] = currentDf + 1;
        }
      }
    }
  }

  const k1 = 1.2;
  const b = 0.75;
  const scores = new Float64Array(N);

  for (let i = 0; i < N; i++) {
    const doc = documents[i];
    if (!doc || doc.length === 0) {
      scores[i] = 0;
      continue;
    }
    const freqs = termFreqs[i];
    if (!freqs) {
      scores[i] = 0;
      continue;
    }
    let rawScore = 0;
    for (let j = 0; j < uniqueQueryTerms.length; j++) {
      const termFrequency = freqs[j] ?? 0;
      if (termFrequency === 0) {
        continue;
      }
      const df = docFreqs[j] ?? 0;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      rawScore +=
        idf * ((termFrequency * (k1 + 1)) / (termFrequency + k1 * (1 - b + b * (doc.length / averageLength))));
    }
    scores[i] = Math.min(1, rawScore / Math.max(1, uniqueQueryTerms.length * 1.5));
  }

  return Array.from(scores);
}

function embeddingSignal(
  queryEmbedding: number[] | undefined,
  candidateEmbedding: number[] | undefined,
  providerIsReal: boolean,
  options: { gated: boolean } = { gated: true },
): {
  score: number;
  status: "used" | "missing" | "invalid" | "dimension_mismatch";
  dimensions?: { query?: number; candidate?: number };
} {
  // The default pseudo-hash provider has no semantic signal — counting its
  // cosine degrades the lexical ordering. Treat it as no usable embedding so the
  // rank stays lexical + recency, and downstream reporting honestly avoids
  // "semantic_vector"/"hybrid_rank" (those require embeddingScore > 0).
  if (!providerIsReal) {
    return { score: 0, status: "missing" };
  }
  const queryPresent = Array.isArray(queryEmbedding) && queryEmbedding.length > 0;
  const candidatePresent = Array.isArray(candidateEmbedding) && candidateEmbedding.length > 0;
  if (!queryPresent || !candidatePresent) {
    return {
      score: 0,
      status: "missing",
      dimensions: {
        ...(queryPresent ? { query: queryEmbedding.length } : {}),
        ...(candidatePresent ? { candidate: candidateEmbedding.length } : {}),
      },
    };
  }
  if (!isFiniteEmbedding(queryEmbedding) || !isFiniteEmbedding(candidateEmbedding)) {
    return {
      score: 0,
      status: "invalid",
      dimensions: {
        query: queryEmbedding.length,
        candidate: candidateEmbedding.length,
      },
    };
  }
  if (queryEmbedding.length !== candidateEmbedding.length) {
    return {
      score: 0,
      status: "dimension_mismatch",
      dimensions: {
        query: queryEmbedding.length,
        candidate: candidateEmbedding.length,
      },
    };
  }
  const similarity = cosine(queryEmbedding, candidateEmbedding);
  if (!options.gated) {
    // Weighted hybrid path: the raw cosine, clamped to [0, 1], is the vector score.
    return {
      score: Math.min(1, Math.max(0, similarity)),
      status: "used",
      dimensions: { query: queryEmbedding.length, candidate: candidateEmbedding.length },
    };
  }
  if (similarity < 0.65) {
    return {
      score: 0,
      status: "used",
      dimensions: {
        query: queryEmbedding.length,
        candidate: candidateEmbedding.length,
      },
    };
  }
  return {
    score: Math.min(0.35, ((similarity - 0.65) / 0.35) * 0.35),
    status: "used",
    dimensions: {
      query: queryEmbedding.length,
      candidate: candidateEmbedding.length,
    },
  };
}

function recencyScore(nowMs: number, timestamp?: string): number {
  if (!timestamp) {
    return 0;
  }
  const ts = Date.parse(timestamp);
  if (Number.isNaN(ts)) {
    return 0;
  }
  const ageMs = Math.max(0, nowMs - ts);
  const ageHours = ageMs / (60 * 60 * 1000);
  if (ageHours <= 1) {
    return 0.25;
  }
  if (ageHours <= 24) {
    return 0.15;
  }
  if (ageHours <= 24 * 7) {
    return 0.05;
  }
  return 0;
}

function sourceDiversityScore(candidate: MemoryCandidate, sourceCounts: Map<string, number>): number {
  const base = candidate.sourceType === "transcript" ? 0.1 : candidate.sourceType === "memory_item" ? 0.08 : 0;
  if (base === 0) {
    return 0;
  }
  const count = sourceCounts.get(`${candidate.sourceType}:${candidate.sourceRef}`) ?? 1;
  return base / Math.sqrt(count);
}

function countSourceRefs(candidates: MemoryCandidate[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const candidate of candidates) {
    const key = `${candidate.sourceType}:${candidate.sourceRef}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function isFiniteEmbedding(value: number[] | undefined): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.every((item) => Number.isFinite(item));
}

function cosine(left: number[], right: number[]): number {
  if (left.length !== right.length) {
    return 0;
  }
  const length = Math.min(left.length, right.length);
  let dot = 0;
  let leftMagnitude = 0;
  let rightMagnitude = 0;
  for (let index = 0; index < length; index += 1) {
    const leftValue = left[index] ?? 0;
    const rightValue = right[index] ?? 0;
    dot += leftValue * rightValue;
    leftMagnitude += leftValue * leftValue;
    rightMagnitude += rightValue * rightValue;
  }
  return dot / (Math.sqrt(leftMagnitude) * Math.sqrt(rightMagnitude) || 1);
}
