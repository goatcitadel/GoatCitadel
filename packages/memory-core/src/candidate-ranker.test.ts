import { describe, expect, it } from "vitest";
import { rankMemoryCandidates } from "./candidate-ranker.js";
import type { MemoryCandidate } from "./types.js";

describe("rankMemoryCandidates", () => {
  it("ranks lexical-only candidates with BM25-style signals", () => {
    const ranked = rankMemoryCandidates(
      "release verification checklist",
      [
        {
          candidateId: "m:release",
          sourceType: "memory_item",
          sourceRef: "release",
          text: "Release verification checklist requires docs check and smoke proof.",
          timestamp: "2026-05-07T12:00:00.000Z",
        },
        {
          candidateId: "m:meeting",
          sourceType: "memory_item",
          sourceRef: "meeting",
          text: "Meeting notes about design polish.",
          timestamp: "2026-05-07T12:00:00.000Z",
        },
      ],
      { maxCandidates: 2, nowIso: "2026-05-07T12:00:00.000Z" },
    );

    expect(ranked[0]?.candidateId).toBe("m:release");
    expect(ranked[0]?.rankSignals).toMatchObject({
      lexicalScore: expect.any(Number),
      lexicalBm25Score: expect.any(Number),
      recencyScore: 0.25,
      diversityScore: 0.08,
    });
    expect(ranked[0]?.rankSignals.embeddingScore).toBeUndefined();
  });

  it("uses explicit embeddings when both query and candidate vectors are present", () => {
    const ranked = rankMemoryCandidates(
      "deployment rollout validation",
      [
        {
          candidateId: "m:embedding-match",
          sourceType: "memory_item",
          sourceRef: "embedding-match",
          text: "Unrelated maintenance note.",
          embedding: [1, 0, 0],
        },
        {
          candidateId: "m:lexical-match",
          sourceType: "memory_item",
          sourceRef: "lexical-match",
          text: "Deployment notes.",
          embedding: [0, 1, 0],
        },
      ],
      {
        maxCandidates: 2,
        queryEmbedding: [1, 0, 0],
        embeddingProviderIsReal: true,
        nowIso: "2026-05-07T12:00:00.000Z",
      },
    );

    expect(ranked[0]?.candidateId).toBe("m:embedding-match");
    // Weighted hybrid path: the vector score is the raw cosine and the embedding
    // term is its 0.7 share.
    expect(ranked[0]?.rankSignals).toMatchObject({
      embeddingScore: 0.7,
      embeddingStatus: "used",
      embeddingDimensions: { query: 3, candidate: 3 },
      semanticVectorScore: 1,
    });
  });

  it("suppresses the embedding term under a pseudo provider so ranking stays lexical (P0-#3)", () => {
    const ranked = rankMemoryCandidates(
      "deployment rollout validation",
      [
        {
          candidateId: "m:vector-only",
          sourceType: "memory_item",
          sourceRef: "vector-only",
          // Unrelated lexically, but a perfect vector match to the query.
          text: "Unrelated maintenance note.",
          embedding: [1, 0, 0],
        },
        {
          candidateId: "m:lexical-only",
          sourceType: "memory_item",
          sourceRef: "lexical-only",
          text: "Deployment rollout validation notes.",
          embedding: [0, 1, 0],
        },
      ],
      // embeddingProviderIsReal omitted → pseudo default → embedding term suppressed.
      { maxCandidates: 2, queryEmbedding: [1, 0, 0], nowIso: "2026-05-07T12:00:00.000Z" },
    );

    // With the pseudo embedding gated off, the genuine lexical match wins instead
    // of the relevance-uncorrelated vector match.
    expect(ranked[0]?.candidateId).toBe("m:lexical-only");
    expect(ranked.every((candidate) => candidate.rankSignals.embeddingScore === undefined)).toBe(true);
    expect(ranked.every((candidate) => candidate.rankSignals.embeddingStatus === "missing")).toBe(true);
  });

  it("does not treat substring token matches as lexical or semantic-hint hits", () => {
    const ranked = rankMemoryCandidates(
      "mem",
      [
        {
          candidateId: "partial",
          sourceType: "memory_item",
          sourceRef: "partial",
          text: "Memory memoir memoization notes.",
          retrievalHints: ["memory memoir"],
          timestamp: "2026-05-07T12:00:00.000Z",
        },
        {
          candidateId: "exact",
          sourceType: "memory_item",
          sourceRef: "exact",
          text: "Use the mem budget for local context.",
          retrievalHints: ["mem budget"],
          timestamp: "2026-05-07T12:00:00.000Z",
        },
      ],
      { maxCandidates: 2, nowIso: "2026-05-07T12:00:00.000Z" },
    );

    expect(ranked[0]?.candidateId).toBe("exact");
    expect(ranked.find((candidate) => candidate.candidateId === "partial")?.rankSignals).toMatchObject({
      lexicalScore: 0,
      lexicalBm25Score: 0,
      semanticHintScore: 0,
    });
    expect(ranked.find((candidate) => candidate.candidateId === "exact")?.rankSignals.lexicalScore).toBeGreaterThan(0);
  });

  it("falls back cleanly when embeddings are missing or incompatible", () => {
    const ranked = rankMemoryCandidates(
      "approval evidence",
      [
        {
          candidateId: "m:missing",
          sourceType: "memory_item",
          sourceRef: "missing",
          text: "Approval evidence envelope.",
        },
        {
          candidateId: "m:wrong-dimensions",
          sourceType: "memory_item",
          sourceRef: "wrong",
          text: "Other note.",
          embedding: [1, 0],
        },
      ],
      {
        maxCandidates: 2,
        queryEmbedding: [1, 0, 0],
        embeddingProviderIsReal: true,
        nowIso: "2026-05-07T12:00:00.000Z",
      },
    );

    expect(ranked[0]?.candidateId).toBe("m:missing");
    expect(ranked.every((candidate) => candidate.rankSignals.embeddingScore === undefined)).toBe(true);
    expect(ranked.map((candidate) => candidate.rankSignals.embeddingStatus)).toEqual(["missing", "dimension_mismatch"]);
    expect(ranked[1]?.rankSignals.embeddingDimensions).toEqual({ query: 3, candidate: 2 });
  });

  it("keeps search-after-write deterministic when embedding providers fail or change dimensions", () => {
    const ranked = rankMemoryCandidates(
      "operator rollback evidence",
      [
        {
          candidateId: "m:fresh-write",
          sourceType: "memory_item",
          sourceRef: "fresh-write",
          text: "Operator rollback evidence was written after approval.",
          timestamp: "2026-05-07T12:00:00.000Z",
        },
        {
          candidateId: "m:stale-vector",
          sourceType: "memory_item",
          sourceRef: "stale-vector",
          text: "Rollback note from old embedding index.",
          timestamp: "2026-05-07T11:00:00.000Z",
          embedding: [1, 0],
        },
        {
          candidateId: "m:invalid-vector",
          sourceType: "memory_item",
          sourceRef: "invalid-vector",
          text: "Other approval note.",
          embedding: [Number.NaN, 0, 1],
        },
      ],
      {
        maxCandidates: 3,
        queryEmbedding: [1, 0, 0],
        embeddingProviderIsReal: true,
        nowIso: "2026-05-07T12:00:00.000Z",
      },
    );

    expect(ranked[0]?.candidateId).toBe("m:fresh-write");
    expect(ranked.map((candidate) => candidate.rankSignals.embeddingStatus)).toEqual([
      "missing",
      "dimension_mismatch",
      "invalid",
    ]);
    expect(ranked.every((candidate) => candidate.rankSignals.embeddingScore === undefined)).toBe(true);
  });

  it("uses recency as a transparent tie-break signal", () => {
    const ranked = rankMemoryCandidates(
      "launch",
      [
        {
          candidateId: "old",
          sourceType: "file",
          sourceRef: "old.md",
          text: "launch",
          timestamp: "2026-04-01T00:00:00.000Z",
        },
        {
          candidateId: "fresh",
          sourceType: "file",
          sourceRef: "fresh.md",
          text: "launch",
          timestamp: "2026-05-07T12:00:00.000Z",
        },
      ],
      { maxCandidates: 2, nowIso: "2026-05-07T12:00:00.000Z" },
    );

    expect(ranked.map((candidate) => candidate.candidateId)).toEqual(["fresh", "old"]);
    expect(ranked[0]?.rankSignals.recencyScore).toBe(0.25);
  });

  it("keeps source diversity visible in rank signals", () => {
    const ranked = rankMemoryCandidates(
      "operator approval",
      [
        {
          candidateId: "m:memory",
          sourceType: "memory_item",
          sourceRef: "memory",
          text: "operator approval",
        },
        {
          candidateId: "f:file",
          sourceType: "file",
          sourceRef: "file.md",
          text: "operator approval",
        },
      ],
      { maxCandidates: 2, nowIso: "2026-05-07T12:00:00.000Z" },
    );

    expect(ranked[0]?.candidateId).toBe("m:memory");
    expect(ranked[0]?.rankSignals.diversityScore).toBe(0.08);
  });

  it("uses candidateId as a deterministic tiebreaker", () => {
    const candidates: MemoryCandidate[] = [
      {
        candidateId: "t:beta",
        sourceType: "transcript",
        sourceRef: "beta",
        text: "shared launch context",
        timestamp: "2026-05-07T12:00:00.000Z",
      },
      {
        candidateId: "t:alpha",
        sourceType: "transcript",
        sourceRef: "alpha",
        text: "shared launch context",
        timestamp: "2026-05-07T12:00:00.000Z",
      },
    ];

    const ranked = rankMemoryCandidates("launch context", candidates, {
      maxCandidates: 2,
      nowIso: "2026-05-07T12:00:00.000Z",
    });

    expect(ranked.map((candidate) => candidate.candidateId)).toEqual(["t:alpha", "t:beta"]);
  });

  it("clamps future timestamps into the freshest recency band", () => {
    const ranked = rankMemoryCandidates(
      "launch",
      [
        {
          candidateId: "future",
          sourceType: "file",
          sourceRef: "future.md",
          text: "launch",
          timestamp: "2026-05-07T13:00:00.000Z",
        },
        {
          candidateId: "old",
          sourceType: "file",
          sourceRef: "old.md",
          text: "launch",
          timestamp: "2026-04-01T00:00:00.000Z",
        },
      ],
      { maxCandidates: 2, nowIso: "2026-05-07T12:00:00.000Z" },
    );

    expect(ranked[0]).toMatchObject({
      candidateId: "future",
      rankSignals: expect.objectContaining({
        recencyScore: 0.25,
      }),
    });
  });

  it("uses the current clock when no reference timestamp is supplied", () => {
    const ranked = rankMemoryCandidates(
      "launch",
      [
        {
          candidateId: "current-clock",
          sourceType: "file",
          sourceRef: "current.md",
          text: "launch",
          timestamp: new Date().toISOString(),
        },
      ],
      { maxCandidates: 1 },
    );

    expect(ranked[0]?.candidateId).toBe("current-clock");
  });

  describe("weighted hybrid ranking with a real embedding provider", () => {
    const NOW = "2026-05-07T12:00:00.000Z";
    const DAY_MS = 24 * 60 * 60 * 1000;
    const daysAgo = (days: number) => new Date(Date.parse(NOW) - days * DAY_MS).toISOString();
    // Fixture embedder: a fixed map from a label to a unit vector.
    const VECTORS: Record<string, number[]> = {
      "pet-name-query": [1, 0, 0],
      "pet-name": [0.75, Math.sqrt(1 - 0.75 * 0.75), 0],
      schedule: [0.1, 0, Math.sqrt(1 - 0.1 * 0.1)],
      exact: [1, 0, 0],
    };
    const vec = (label: string): number[] => [...(VECTORS[label] ?? [])];
    const memoryItem = (
      id: string,
      text: string,
      extra: Partial<Pick<MemoryCandidate, "embedding" | "timestamp" | "pinned">> = {},
    ): MemoryCandidate => ({
      candidateId: `m:${id}`,
      sourceType: "memory_item",
      sourceRef: id,
      text,
      ...extra,
    });

    it("paraphrase query ranks the paraphrased memory first", () => {
      const ranked = rankMemoryCandidates(
        "what's my dog called",
        [
          memoryItem("m1", "Our puppy is named Biscuit", { embedding: vec("pet-name") }),
          memoryItem("m2", "The dog park closes at 6pm, dog owners must leash", { embedding: vec("schedule") }),
        ],
        { maxCandidates: 5, queryEmbedding: vec("pet-name-query"), embeddingProviderIsReal: true, nowIso: NOW },
      );
      expect(ranked[0]?.candidateId).toContain("m1");
      expect(ranked[0]?.rankSignals).toMatchObject({
        embeddingStatus: "used",
        semanticVectorScore: 0.75,
        embeddingScore: 0.525,
      });
    });

    it("decay orders equal matches by age", () => {
      const ranked = rankMemoryCandidates(
        "unrelated words",
        [
          memoryItem("old", "Biscuit likes the beach", { embedding: vec("exact"), timestamp: daysAgo(20) }),
          memoryItem("new", "Biscuit likes the beach", { embedding: vec("exact"), timestamp: daysAgo(1) }),
        ],
        { maxCandidates: 5, queryEmbedding: vec("exact"), embeddingProviderIsReal: true, nowIso: NOW },
      );
      expect(ranked.map((candidate) => candidate.candidateId)).toEqual(["m:new", "m:old"]);
      expect(ranked[1]?.rankScore).toBeCloseTo(0.7 * 2 ** (-20 / 30) + 0.08, 6);
    });

    it("pinned items are not decayed in ranking", () => {
      const ranked = rankMemoryCandidates(
        "unrelated words",
        [
          memoryItem("plain", "Biscuit likes the beach", { embedding: vec("exact"), timestamp: daysAgo(400) }),
          memoryItem("pinned", "Biscuit likes the beach", {
            embedding: vec("exact"),
            timestamp: daysAgo(400),
            pinned: true,
          }),
        ],
        { maxCandidates: 5, queryEmbedding: vec("exact"), embeddingProviderIsReal: true, nowIso: NOW },
      );
      // The floor is checked before decay, so the old unpinned match stays, ranked below.
      expect(ranked.map((candidate) => candidate.candidateId)).toEqual(["m:pinned", "m:plain"]);
      expect(ranked[0]?.rankScore).toBeCloseTo(0.7 + 0.08, 6);
    });

    it("old strong matches survive the score floor", () => {
      const ranked = rankMemoryCandidates(
        "unrelated words",
        [
          memoryItem("old-strong", "Our puppy is named Biscuit", {
            embedding: [0.8, 0.6, 0],
            timestamp: daysAgo(90),
          }),
          memoryItem("recent-weak", "Picked up salmon kibble yesterday", {
            embedding: [0.6, 0, 0.8],
            timestamp: daysAgo(1),
          }),
        ],
        { maxCandidates: 5, queryEmbedding: vec("exact"), embeddingProviderIsReal: true, nowIso: NOW },
      );
      expect(ranked.map((candidate) => candidate.candidateId)).toEqual(["m:recent-weak", "m:old-strong"]);
      expect(ranked[1]?.rankScore).toBeCloseTo(0.7 * 0.8 * 2 ** (-90 / 30) + 0.08, 6);
    });

    it("drops a candidate whose pre-decay score is below the floor", () => {
      const ranked = rankMemoryCandidates(
        "unrelated words",
        [
          memoryItem("strong", "Our puppy is named Biscuit", { embedding: vec("exact"), timestamp: daysAgo(1) }),
          memoryItem("weak", "Picked up salmon kibble yesterday", {
            embedding: [0.3, 0, Math.sqrt(1 - 0.3 * 0.3)],
            timestamp: daysAgo(1),
          }),
        ],
        { maxCandidates: 5, queryEmbedding: vec("exact"), embeddingProviderIsReal: true, nowIso: NOW },
      );
      expect(ranked.map((candidate) => candidate.candidateId)).toEqual(["m:strong"]);
    });

    it("fills spare slots with keyword-only candidates after the strict set", () => {
      const ranked = rankMemoryCandidates(
        "biscuit kibble",
        [
          memoryItem("vector", "Our puppy is named Biscuit", { embedding: vec("exact") }),
          memoryItem("keyword", "Kibble brand notes"),
          memoryItem("nothing", "Meeting notes about design polish."),
        ],
        { maxCandidates: 5, queryEmbedding: vec("exact"), embeddingProviderIsReal: true, nowIso: NOW },
      );
      expect(ranked.map((candidate) => candidate.candidateId)).toEqual(["m:vector", "m:keyword"]);
    });

    it("falls back to the lexical order when nothing clears the minimum score", () => {
      const candidates = [
        memoryItem("release", "Release verification checklist requires docs check.", { embedding: vec("schedule") }),
        memoryItem("meeting", "Meeting notes about design polish.", { embedding: vec("schedule") }),
      ];
      const options = { maxCandidates: 5, queryEmbedding: vec("exact"), nowIso: NOW };
      const real = rankMemoryCandidates("release verification checklist", candidates, {
        ...options,
        embeddingProviderIsReal: true,
      });
      expect(real.map((candidate) => candidate.candidateId)).toEqual(["m:release", "m:meeting"]);
    });

    it("pseudo provider keeps the lexical order unchanged", () => {
      const candidates = [
        memoryItem("m1", "Our puppy is named Biscuit", { embedding: vec("pet-name"), timestamp: daysAgo(2) }),
        memoryItem("m2", "The dog park closes at 6pm, dog owners must leash", {
          embedding: vec("schedule"),
          timestamp: daysAgo(90),
        }),
        memoryItem("m3", "Dog food order arrives Friday", { timestamp: "2026-05-07T11:30:00.000Z" }),
      ];
      const ranked = rankMemoryCandidates("what's my dog called", candidates, {
        maxCandidates: 5,
        queryEmbedding: vec("pet-name-query"),
        nowIso: NOW,
      });
      expect(ranked.map((candidate) => [candidate.candidateId, candidate.rankScore, candidate.rankSignals]))
        .toMatchInlineSnapshot(`
        [
          [
            "m:m3",
            0.44208758637838685,
            {
              "diversityScore": 0.08,
              "embeddingStatus": "missing",
              "lexicalBm25Score": 0.112,
              "lexicalScore": 0.112,
              "recencyScore": 0.25,
              "semanticHintScore": 0,
              "totalScore": 0.442,
            },
          ],
          [
            "m:m2",
            0.20590660387709203,
            {
              "diversityScore": 0.08,
              "embeddingStatus": "missing",
              "lexicalBm25Score": 0.126,
              "lexicalScore": 0.126,
              "recencyScore": 0,
              "semanticHintScore": 0,
              "totalScore": 0.206,
            },
          ],
          [
            "m:m1",
            0.13,
            {
              "diversityScore": 0.08,
              "embeddingStatus": "missing",
              "lexicalBm25Score": 0,
              "lexicalScore": 0,
              "recencyScore": 0.05,
              "semanticHintScore": 0,
              "totalScore": 0.13,
            },
          ],
        ]
      `);
    });
  });

  describe("non-English text", () => {
    const candidate = (id: string, text: string): MemoryCandidate => ({
      candidateId: id,
      sourceType: "memory_item",
      sourceRef: id,
      text,
      timestamp: "2026-05-07T12:00:00.000Z",
    });
    const rank = (prompt: string, texts: Record<string, string>) =>
      rankMemoryCandidates(
        prompt,
        Object.entries(texts).map(([id, text]) => candidate(id, text)),
        { maxCandidates: 5, nowIso: "2026-05-07T12:00:00.000Z" },
      );

    it("matches CJK text through character bigrams", () => {
      const ranked = rank("部署流程检查", { m1: "发布前的部署流程检查清单", m2: "会议记录与设计讨论" });
      expect(ranked[0]?.candidateId).toBe("m1");
      expect(ranked[0]?.rankSignals.lexicalScore).toBeGreaterThan(ranked[1]?.rankSignals.lexicalScore ?? 0);
    });

    it("keeps accented words whole instead of cutting them at the accent", () => {
      const ranked = rank("café menu", { m1: "Le café du coin sert un menu simple", m2: "caf unrelated words here" });
      expect(ranked[0]?.candidateId).toBe("m1");
      expect(ranked[0]?.rankSignals.lexicalScore).toBeGreaterThan(ranked[1]?.rankSignals.lexicalScore ?? 0);
    });

    it("tokenizes two-letter Cyrillic words", () => {
      const ranked = rank("мы тут", { m1: "мы были тут вчера", m2: "ничего общего" });
      expect(ranked[0]?.candidateId).toBe("m1");
      expect(ranked[0]?.rankSignals.lexicalScore).toBeGreaterThan(0);
    });
  });
});
