import type { TraceMemoryCandidateRecord } from "@goatcitadel/contracts";
import { describe, expect, it } from "vitest";
import { reviewedReplacement } from "./memory-replacement.js";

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
});
