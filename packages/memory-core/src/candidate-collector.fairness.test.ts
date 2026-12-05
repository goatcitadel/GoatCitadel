import { expect, it } from "vitest";
import { collectMemoryCandidates } from "./candidate-collector.js";
import { rankMemoryCandidates } from "./candidate-ranker.js";

it("lets each file compete before one long file consumes the chunk budget", () => {
  const candidates = collectMemoryCandidates(
    [
      { type: "file", relativePath: "long.md", content: "Unrelated material. ".repeat(30), modifiedAt: "2026-11-18" },
      {
        type: "file",
        relativePath: "decision.md",
        content: "The amber region was selected.",
        modifiedAt: "2026-11-18",
      },
    ],
    { maxTranscriptEvents: 0, maxFileCandidates: 2, maxCharsPerCandidate: 80 },
  );
  expect(candidates).toHaveLength(2);
  expect(candidates.some((candidate) => candidate.sourceRef === "decision.md")).toBe(true);
});

it("offers a query-relevant late file chunk before unrelated earlier chunks", () => {
  const candidates = collectMemoryCandidates(
    [
      {
        type: "file",
        relativePath: "long.md",
        content: "Unrelated material. ".repeat(30) + " The heliotrope decision uses the amber region.",
        modifiedAt: "2026-11-18",
      },
    ],
    { maxTranscriptEvents: 0, maxFileCandidates: 1, maxCharsPerCandidate: 80, query: "heliotrope amber region" },
  );
  expect(candidates[0]?.text).toContain("heliotrope");
});

it("caps the merged corpus without letting one source type consume every slot", () => {
  const sources = Array.from({ length: 20 }, (_, i) => ({
    type: "memory_item" as const,
    itemId: `m${i}`,
    namespace: "notes",
    title: "Distractor",
    content: "Unrelated notes",
    updatedAt: "2026-11-18",
  }));
  const candidates = collectMemoryCandidates(
    [
      ...sources,
      { type: "file", relativePath: "answer.md", content: "Kestrel uses the amber region", modifiedAt: "2026-11-18" },
    ],
    {
      maxTranscriptEvents: 20,
      maxFileCandidates: 20,
      maxMemoryItems: 20,
      maxCharsPerCandidate: 200,
      maxCandidates: 4,
      query: "Kestrel amber region",
    },
  );
  expect(candidates).toHaveLength(4);
  expect(candidates.some((candidate) => candidate.sourceRef === "answer.md")).toBe(true);
});

it("keeps a strong semantic-only candidate when its source group exceeds the budget", () => {
  const common = { type: "memory_item" as const, namespace: "notes", title: "Note", updatedAt: "2026-12-05" };
  const candidates = collectMemoryCandidates(
    [
      { ...common, itemId: "lexical", content: "Dog name" },
      { ...common, itemId: "semantic", content: "Our puppy is called Biscuit.", indexedSemanticScore: 0.9 },
    ],
    { maxCandidates: 1, maxTranscriptEvents: 0, maxFileCandidates: 0, maxCharsPerCandidate: 200, query: "dog name" },
  );
  expect(candidates.map((candidate) => candidate.sourceRef)).toEqual(["semantic"]);
});

it("counts worker cosine only under a real-provider ranking receipt", () => {
  const candidate = {
    candidateId: "k:1",
    sourceType: "knowledge_chunk" as const,
    sourceRef: "1",
    text: "The amber region",
    indexedSemanticScore: 1,
  };
  expect(
    rankMemoryCandidates("deployment choice", [candidate], { maxCandidates: 1, embeddingProviderIsReal: false })[0]
      ?.rankSignals.embeddingScore,
  ).toBeUndefined();
  expect(
    rankMemoryCandidates("deployment choice", [candidate], { maxCandidates: 1, embeddingProviderIsReal: true })[0]
      ?.rankSignals.embeddingScore,
    // Weighted hybrid path: the embedding term is the 0.7 vector share.
  ).toBe(0.7);
});

it("carries the pinned flag from memory items for the decay exemption", () => {
  const candidates = collectMemoryCandidates(
    [
      {
        type: "memory_item",
        itemId: "p",
        namespace: "notes",
        title: "Pet",
        content: "Biscuit",
        updatedAt: "2025-01-01",
        pinned: true,
      },
      {
        type: "memory_item",
        itemId: "u",
        namespace: "notes",
        title: "Pet",
        content: "Biscuit",
        updatedAt: "2025-01-01",
      },
    ],
    { maxTranscriptEvents: 0, maxFileCandidates: 0, maxCharsPerCandidate: 200 },
  );
  expect(candidates.map((candidate) => [candidate.sourceRef, candidate.pinned])).toEqual([
    ["p", true],
    ["u", undefined],
  ]);
});

it("carries the indexed semantic score of a learning found by meaning", () => {
  const candidates = collectMemoryCandidates(
    [
      {
        type: "memory_learning",
        learningId: "l1",
        sourceHash: "h1",
        title: "trace.fact.puppy",
        content: "Our puppy is named Biscuit.",
        updatedAt: "2026-12-04",
        indexedSemanticScore: 0.82,
      },
    ],
    { maxTranscriptEvents: 0, maxFileCandidates: 0, maxCharsPerCandidate: 200 },
  );
  expect(candidates[0]?.indexedSemanticScore).toBe(0.82);
});
