import type { ReviewFindingRecord, ReviewRunRecord } from "@goatcitadel/contracts";

export type FindingGroupId = "before_ship" | "worth_fixing" | "fix_made" | "handled";

/** Where a finding belongs on the findings page. */
export function findingGroup({ status, severity, savedSinceFixRequest }: ReviewFindingRecord): FindingGroupId {
  if (!isLeft(status)) return "handled";
  if (status === "fix_requested" && savedSinceFixRequest) return "fix_made";
  return severity === "p0" || severity === "p1" ? "before_ship" : "worth_fixing";
}

/** `keptIn` names the group a finding stays in although it was handled, so that it doesn't jump away under the person's hands. */
export function groupFindings(
  findings: readonly ReviewFindingRecord[],
  keptIn: ReadonlyMap<string, FindingGroupId> = new Map(),
): Record<FindingGroupId, ReviewFindingRecord[]> {
  const sorted = [...findings].sort(compareFindings);
  const inGroup = (group: FindingGroupId) =>
    sorted.filter((finding) => (keptIn.get(finding.findingId) ?? findingGroup(finding)) === group);
  return {
    before_ship: inGroup("before_ship"),
    worth_fixing: inGroup("worth_fixing"),
    fix_made: inGroup("fix_made"),
    handled: inGroup("handled"),
  };
}

/** Findings that still wait for the person. */
export function countLeft(findings: readonly ReviewFindingRecord[]): number {
  return findings.filter(({ status }) => isLeft(status)).length;
}

/** Findings that the review stands by: one that a later model ruled out is not among them. */
export function countFound(findings: readonly ReviewFindingRecord[]): number {
  return findings.filter(({ rejectedBy, status }) => !rejectedBy || status !== "dismissed").length;
}

/** The newest finished review that began after the fix was asked for. `reviews` come newest first. */
export function closingReview(
  { status, fixRequestedAt }: ReviewFindingRecord,
  reviews: readonly ReviewRunRecord[],
): ReviewRunRecord | undefined {
  if (status !== "fix_requested" || !fixRequestedAt) return undefined;
  return reviews.find((review) => review.status === "completed" && review.createdAt > fixRequestedAt);
}

function isLeft(status: ReviewFindingRecord["status"]): boolean {
  return status === "open" || status === "fix_requested";
}

function compareFindings(left: ReviewFindingRecord, right: ReviewFindingRecord): number {
  return (
    left.severity.localeCompare(right.severity) ||
    placeOf(left).path.localeCompare(placeOf(right).path) ||
    placeOf(left).line - placeOf(right).line ||
    left.findingId.localeCompare(right.findingId)
  );
}

function placeOf({ evidence, files }: ReviewFindingRecord): { path: string; line: number } {
  const [place] = evidence ?? [];
  return { path: place?.path ?? files[0] ?? "", line: place?.startLine ?? 0 };
}
