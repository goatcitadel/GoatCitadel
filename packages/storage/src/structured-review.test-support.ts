import type { ReviewFindingRecord, ReviewRunRecord } from "@goatcitadel/contracts";

export type ProjectReviewRecord = ReviewRunRecord & Required<Pick<ReviewRunRecord, "project">>;

const CREATED_AT = "2026-12-27T08:00:00.000Z";
export const LATER = "2026-12-27T09:00:00.000Z";

/** A review of a project as it is saved when it starts. */
export function projectReview(
  reviewRunId: string,
  projectId: string,
  overrides: Partial<ReviewRunRecord> = {},
): ProjectReviewRecord {
  return {
    reviewRunId,
    source: "native",
    status: "queued",
    rootPath: "projects/shop",
    reviewedSha: "a".repeat(40),
    diffHash: "b".repeat(64),
    changedFiles: ["src/refunds.ts"],
    reviewerRoster: [],
    preflight: { participantCount: 1, reviewerLensCount: 0, estimatedReviewCalls: 1 },
    modelReceipts: [],
    findings: [],
    createdAt: CREATED_AT,
    ...overrides,
    project: {
      projectId,
      workspaceId: "default",
      name: "Shop",
      participants: [{ participantId: "1", providerId: "acme", model: "reader" }],
      omittedFiles: [],
      deletedFiles: [],
    },
  };
}

export function reviewFinding(findingId: string, reviewRunId: string): ReviewFindingRecord {
  return {
    findingId,
    reviewRunId,
    source: "code-review",
    component: "src/refunds.ts",
    title: "Sent twice",
    files: ["src/refunds.ts"],
    severity: "p1",
    priority: "high",
    confidence: 75,
    preExisting: false,
    fixClass: "approval_gated",
    requiresVerification: true,
    status: "open",
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
  };
}
