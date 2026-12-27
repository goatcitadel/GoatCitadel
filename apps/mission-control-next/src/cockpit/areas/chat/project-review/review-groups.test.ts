import { describe, expect, it } from "vitest";
import type { ReviewFindingRecord } from "@goatcitadel/contracts";
import { closingReview, countFound, countLeft, findingGroup, groupFindings } from "./review-groups";
import { projectReview, reviewFinding } from "./review.test-support";

const titles = (findings: ReviewFindingRecord[]) => findings.map((finding) => finding.title);

describe("findingGroup", () => {
  it.each([
    ["p0", "before_ship"],
    ["p1", "before_ship"],
    ["p2", "worth_fixing"],
    ["p3", "worth_fixing"],
  ] as const)("puts an open %s finding under %s", (severity, group) => {
    expect(findingGroup(reviewFinding({ severity }))).toBe(group);
  });

  it("keeps a finding in its group until one of its files was saved after the fix was asked for", () => {
    const asked = { status: "fix_requested", severity: "p2" } as const;
    expect(findingGroup(reviewFinding(asked))).toBe("worth_fixing");
    expect(findingGroup(reviewFinding({ ...asked, savedSinceFixRequest: false }))).toBe("worth_fixing");
    expect(findingGroup(reviewFinding({ ...asked, savedSinceFixRequest: true }))).toBe("fix_made");
  });

  it.each(["accepted", "dismissed", "closed", "verified"] as const)("folds a finding that is %s away", (status) => {
    expect(findingGroup(reviewFinding({ status, savedSinceFixRequest: true }))).toBe("handled");
  });
});

describe("groupFindings", () => {
  it("lists the most severe first, then by file and line", () => {
    const at = (path: string, startLine?: number) => ({ files: [path], evidence: [{ path, startLine }] });
    const groups = groupFindings([
      reviewFinding({ title: "b, line 9", severity: "p1", ...at("b.ts", 9) }),
      reviewFinding({ title: "b, line 10", severity: "p1", ...at("b.ts", 10) }),
      reviewFinding({ title: "a, no line", severity: "p1", ...at("a.ts") }),
      reviewFinding({ title: "worst", severity: "p0", ...at("z.ts", 1) }),
      reviewFinding({ title: "small", severity: "p3" }),
    ]);

    expect(titles(groups.before_ship)).toEqual(["worst", "a, no line", "b, line 9", "b, line 10"]);
    expect(titles(groups.worth_fixing)).toEqual(["small"]);
    expect(groups.fix_made).toEqual([]);
    expect(groups.handled).toEqual([]);
  });

  it("leaves a finding where it was when the person handled it on this page", () => {
    const dismissed = reviewFinding({ findingId: "here", status: "dismissed" });
    const earlier = reviewFinding({ findingId: "earlier", status: "dismissed" });
    const groups = groupFindings([dismissed, earlier], new Map([["here", "before_ship"]]));

    expect(groups.before_ship).toEqual([dismissed]);
    expect(groups.handled).toEqual([earlier]);
  });
});

describe("counts", () => {
  const ruledOut = reviewFinding({ status: "dismissed", rejectedBy: { providerId: "openai", model: "gpt" } });

  it("counts what is left to look at", () => {
    const findings = [
      reviewFinding(),
      reviewFinding({ status: "fix_requested" }),
      reviewFinding({ status: "accepted" }),
      reviewFinding({ status: "closed" }),
      ruledOut,
    ];
    expect(countLeft(findings)).toBe(2);
  });

  it("does not count what a later model ruled out, unless the person brought it back", () => {
    expect(countFound([reviewFinding({ status: "dismissed" }), ruledOut])).toBe(1);
    expect(countFound([{ ...ruledOut, status: "open" }])).toBe(1);
  });
});

describe("closingReview", () => {
  const asked = reviewFinding({ status: "fix_requested", fixRequestedAt: "2026-12-26T17:00:00.000Z" });
  const later = projectReview({ reviewRunId: "later", createdAt: "2026-12-26T18:00:00.000Z" });
  const latest = projectReview({ reviewRunId: "latest", createdAt: "2026-12-26T19:00:00.000Z" });

  it("is the newest finished review that began after the fix was asked for", () => {
    expect(closingReview(asked, [latest, later, projectReview()])?.reviewRunId).toBe("latest");
    expect(closingReview(asked, [{ ...latest, status: "running" }, later])?.reviewRunId).toBe("later");
  });

  it("is missing without such a review, or when no fix was asked for", () => {
    expect(closingReview(asked, [projectReview(), { ...latest, status: "failed" }])).toBeUndefined();
    expect(closingReview(reviewFinding(), [latest])).toBeUndefined();
  });
});
