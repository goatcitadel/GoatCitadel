import type { MemoryLearningRecord, TraceMemoryCandidateRecord } from "@goatcitadel/contracts";
import { describe, expect, it } from "vitest";
import { replaceableLessons, reviewedReplacement } from "./memory-replacement.js";

describe("reviewedReplacement", () => {
  it("names the saved lesson the operator saw being replaced", () => {
    const candidate = {
      promotionEligibility: {
        allowed: true,
        replaces: { learningId: "lesson-1", insight: "I prefer Spanish replies.", sourceHash: "b".repeat(64) },
      },
    } as TraceMemoryCandidateRecord;
    expect(reviewedReplacement(candidate)).toEqual({
      resolution: { kind: "replace", learningId: "lesson-1", expectedSourceHash: "b".repeat(64) },
    });
  });

  it("adds nothing when a suggestion replaces nothing", () => {
    expect(reviewedReplacement({ promotionEligibility: { allowed: true } } as TraceMemoryCandidateRecord)).toEqual({});
    expect(reviewedReplacement({} as TraceMemoryCandidateRecord)).toEqual({});
  });

  it("sends the operator's choice when a suggestion needs one, and nothing they did not see", () => {
    const needsChoice = { promotionEligibility: { allowed: false, needsChoice: true } } as TraceMemoryCandidateRecord;
    expect(reviewedReplacement(needsChoice, { kind: "new" })).toEqual({ resolution: { kind: "new" } });
    expect(reviewedReplacement(needsChoice)).toEqual({});
    expect(reviewedReplacement({ promotionEligibility: { allowed: true } }, { kind: "new" })).toEqual({});
  });
});

describe("replaceableLessons", () => {
  const claim = (predicate: string) => ({
    identity: {
      subject: "operator",
      predicate,
      scope: { kind: "workspace" as const, id: "one" },
      cardinality: "scalar" as const,
    },
    value: "x",
  });
  const lesson = {
    learningId: "plain",
    workspaceId: "one",
    status: "trusted",
    insight: "Use npm.",
    sourceHash: "b".repeat(64),
  } as MemoryLearningRecord;

  it("offers only saved lessons of this workspace that the Gateway would let this suggestion replace", () => {
    const candidate = { workspaceId: "one", metadata: { memoryIntent: "correction" } } as TraceMemoryCandidateRecord;
    const lessons: MemoryLearningRecord[] = [
      lesson,
      { ...lesson, learningId: "language", claim: claim("reply_language") },
      { ...lesson, learningId: "elsewhere", workspaceId: "two" },
      { ...lesson, learningId: "old", status: "superseded" },
      { ...lesson, learningId: "unversioned", sourceHash: undefined },
    ];
    expect(replaceableLessons(candidate, lessons).map((item) => item.learningId)).toEqual(["plain"]);
    const aboutLanguage = { ...candidate, metadata: { ...candidate.metadata, claim: claim("reply_language") } };
    expect(replaceableLessons(aboutLanguage, lessons).map((item) => item.learningId)).toEqual(["plain", "language"]);
  });
});
