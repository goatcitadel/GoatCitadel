import { describe, expect, it } from "vitest";
import type { ReviewModelReceipt, ReviewOmissionReason, ReviewRunRecord } from "@goatcitadel/contracts";
import { describeOutcome, describePlace, modelsHint } from "./review-text";
import { OPUS, TERRA, projectReview, reviewFinding } from "./review.test-support";

describe("describePlace", () => {
  const path = "src/refunds.ts";

  it.each([
    [{ path, startLine: 41, endLine: 58 }, "src/refunds.ts, lines 41 to 58"],
    [{ path, startLine: 112, endLine: 112 }, "src/refunds.ts, line 112"],
    [{ path, startLine: 112 }, "src/refunds.ts, line 112"],
    [{ path }, "src/refunds.ts"],
  ])("names the file and the lines it knows", (place, words) => {
    expect(describePlace(reviewFinding({ evidence: [place] }))).toBe(words);
  });

  it("falls back to the files a finding names, and says nothing without any", () => {
    expect(describePlace(reviewFinding({ files: ["a.ts", "b.ts"] }))).toBe("a.ts, b.ts");
    expect(describePlace(reviewFinding({ files: [] }))).toBeUndefined();
  });
});

describe("describeOutcome", () => {
  const open = reviewFinding();
  const handled = reviewFinding({ status: "accepted" });
  const ruledOut = reviewFinding({ status: "dismissed", rejectedBy: { providerId: "openai", model: "gpt" } });

  it.each([
    ["completed", [open, handled, open], "2 findings to look at", "waiting"],
    ["completed", [open], "1 finding to look at", "waiting"],
    ["completed", [handled, ruledOut], "All handled", "done"],
    ["completed", [], "Nothing found", "done"],
    ["completed", [ruledOut], "Nothing found", "done"],
    ["queued", [], "Running", "running"],
    ["running", [open], "Running", "running"],
    ["failed", [], "Didn't finish", "failed"],
    ["failed", [open], "Didn't finish · 1 finding to look at", "failed"],
    ["cancelled", [handled], "Stopped", "neutral"],
    ["cancelled", [open], "Stopped · 1 finding to look at", "waiting"],
  ] as const)("says of a %s review with %j: %s", (status, findings, label, tone) => {
    expect(describeOutcome(projectReview({ status, findings: [...findings] }))).toEqual({ label, tone });
  });

  const base = projectReview();
  const leftOut = (reasons: ReviewOmissionReason[]) => ({
    project: { ...base.project!, omittedFiles: reasons.map((reason, at) => ({ path: `src/${at}.ts`, reason })) },
  });
  const checkedBy = (second: Partial<ReviewModelReceipt>) => ({
    project: {
      ...base.project!,
      participants: [OPUS, TERRA].map((model, at) => ({ participantId: `${at}`, ...model })),
    },
    modelReceipts: [...base.modelReceipts, { role: "checks", ...TERRA, progress: "done", ...second } as const],
  });

  it.each<[string, Partial<ReviewRunRecord>, string]>([
    ["long files were left out", leftOut(["too_large", "too_large"]), "Nothing found · 2 files not read"],
    [
      "files could not be read",
      { ...leftOut(["unreadable", "conflict", "binary"]), findings: [handled] },
      "All handled · 2 files not read",
    ],
    [
      "a later model failed",
      checkedBy({ progress: "failed", detail: "No answer." }),
      "Nothing found · not checked by every model",
    ],
    ["an answer had gaps", checkedBy({ detail: "It skipped some." }), "Nothing found · an answer had gaps"],
  ])("doesn't show a review as clean when %s", (_gap, review, label) => {
    expect(describeOutcome(projectReview(review))).toEqual({ label, tone: "neutral" });
  });

  it("doesn't count what is never sent, such as images and files with secrets, as a gap", () => {
    const review = projectReview({ ...checkedBy({}), ...leftOut(["sensitive", "binary", "not_a_file"]) });
    expect(describeOutcome(review)).toEqual({ label: "Nothing found", tone: "done" });
  });
});

describe("modelsHint", () => {
  it("says what each model does, also when there are more than two", () => {
    const upToTwo = "One reads the changes; a second checks the first one's findings and adds what it missed.";
    expect([0, 1, 2].map(modelsHint)).toEqual([upToTwo, upToTwo, upToTwo]);
    expect(modelsHint(3)).toBe(
      "The first reads the changes; each one after it checks the findings so far and adds what was missed.",
    );
  });
});
