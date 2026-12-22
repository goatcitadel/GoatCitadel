import { describe, expect, it } from "vitest";
import { canReplaceLessonClaim, type MemoryClaim } from "./memory-claims.js";

const claim = (predicate: string, value = "x", workspaceId = "one"): MemoryClaim => ({
  identity: {
    subject: "operator",
    predicate,
    scope: { kind: "workspace", id: workspaceId },
    cardinality: "scalar",
  },
  value,
});

describe("canReplaceLessonClaim", () => {
  it("lets a suggestion replace a lesson that records no question", () => {
    expect(canReplaceLessonClaim("one", undefined, undefined)).toBe(true);
    expect(canReplaceLessonClaim("one", claim("reply_language"), undefined)).toBe(true);
  });

  it("lets a suggestion replace a lesson only when both answer the same question", () => {
    expect(canReplaceLessonClaim("one", claim("Reply_Language", "French"), claim("reply_language", "Spanish"))).toBe(
      true,
    );
    expect(canReplaceLessonClaim("one", claim("reply_length"), claim("reply_language"))).toBe(false);
    expect(canReplaceLessonClaim("one", undefined, claim("reply_language"))).toBe(false);
  });
});
