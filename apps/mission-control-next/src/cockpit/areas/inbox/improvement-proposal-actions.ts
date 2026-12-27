import type {
  CuratorReviewItem,
  ImprovementCandidateLifecycleResult,
  OperatorInboxItem,
  OperatorInboxResponse,
} from "@goatcitadel/contracts";
import {
  approveImprovementCandidate,
  fetchCuratorReviewItem,
  rejectImprovementCandidate,
  snoozeImprovementCandidate,
  validateImprovementCandidate,
} from "@goatcitadel/mission-control-shared/api/improvement";
import { fetchOperatorInbox } from "@goatcitadel/mission-control-shared/api/operator-inbox";
import { formatDate } from "@goatcitadel/mission-control-shared/content/format";

export type ImprovementProposalAction = "approve" | "reject" | "snooze" | "validate";

const REMIND_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const SAVED_STATUS: Readonly<Record<ImprovementProposalAction, ImprovementCandidateLifecycleResult["status"]>> = {
  approve: "approved",
  reject: "rejected",
  snooze: "snoozed",
  validate: "validated",
};

export function canDecideImprovementProposal(
  item: OperatorInboxItem,
  review: CuratorReviewItem | undefined,
  workspaceId: string,
  action: ImprovementProposalAction,
): boolean {
  const binding = review?.reviewPrecondition;
  return Boolean(
    item.kind === "improvement_proposal" &&
    item.source.workspaceId === workspaceId &&
    item.source.proposalId &&
    review?.candidate.candidateId === item.source.proposalId &&
    review.candidate.workspaceId === workspaceId &&
    review.actionStatuses[action] === "ready" &&
    review.corruptionStatus === "clean" &&
    binding?.workspaceId === workspaceId &&
    binding.expectedStatus === review.candidate.status &&
    binding.expectedRevisionId === (review.candidate.currentRevisionId ?? null) &&
    binding.expectedRevisionId === (review.currentRevision?.revisionId ?? null) &&
    binding.expectedChangeHash === (review.currentRevision?.changeHash ?? null) &&
    (!review.currentRevision || review.currentRevision.candidateId === item.source.proposalId),
  );
}

/** Keeping waits only for the check of this version, and the check can run now. */
export function needsProposalCheck(review: CuratorReviewItem): boolean {
  return (
    review.actionStatuses.approve === "blocked" &&
    review.actionStatuses.validate === "ready" &&
    review.candidate.status !== "rejected"
  );
}

/**
 * The review, still in this workspace's Inbox. Opening the detail checks the cached Inbox; the decision
 * re-reads the Inbox once (no `cached`) so it never acts on a superseded item.
 */
export async function readCurrentReview(
  item: OperatorInboxItem,
  workspaceId: string,
  cached?: OperatorInboxResponse,
): Promise<CuratorReviewItem | null> {
  if (!item.source.proposalId) return null;
  const projection = cached ?? (await fetchOperatorInbox(workspaceId));
  if (
    projection.workspaceId !== workspaceId ||
    !projection.items.some(
      (current) =>
        current.id === item.id &&
        current.kind === item.kind &&
        current.source.workspaceId === workspaceId &&
        current.source.proposalId === item.source.proposalId,
    )
  )
    return null;
  const review = await fetchCuratorReviewItem(item.source.proposalId);
  return review.candidate.workspaceId === workspaceId && review.candidate.candidateId === item.source.proposalId
    ? review
    : null;
}

function savedNotice(action: ImprovementProposalAction, saved: CuratorReviewItem, snoozeUntil: string): string {
  if (action === "approve") return "Proposal kept. It is not active yet; turning it on is a separate step.";
  if (action === "reject") return "Proposal discarded.";
  if (action === "snooze") return `You'll see it here again on ${formatDate(snoozeUntil)}.`;
  return needsProposalCheck(saved) ? "Checked, but this version didn't pass." : "Checked. You can decide now.";
}

/** Runs one action on the reviewed version and says what was saved. An answer about anything else is an error. */
export async function runProposalAction(
  action: ImprovementProposalAction,
  reviewed: CuratorReviewItem,
): Promise<{ notice: string; review: CuratorReviewItem }> {
  const { candidateId, workspaceId, currentRevisionId } = reviewed.candidate;
  const binding = { reviewPrecondition: reviewed.reviewPrecondition };
  const snoozeUntil = new Date(Date.now() + REMIND_AFTER_MS).toISOString();
  const result =
    action === "approve"
      ? await approveImprovementCandidate(candidateId, binding)
      : action === "reject"
        ? await rejectImprovementCandidate(candidateId, binding)
        : action === "snooze"
          ? await snoozeImprovementCandidate(candidateId, { ...binding, snoozeUntil })
          : await validateImprovementCandidate(candidateId, {});
  const saved = result.review.candidate;
  if (
    result.action !== action ||
    result.status !== SAVED_STATUS[action] ||
    saved.candidateId !== candidateId ||
    saved.workspaceId !== workspaceId ||
    saved.currentRevisionId !== currentRevisionId ||
    result.review.currentRevision?.changeHash !== reviewed.currentRevision?.changeHash ||
    ((action === "approve" || action === "reject") && saved.status !== result.status) ||
    (action === "snooze" && Date.parse(result.review.reminderAt ?? "") !== Date.parse(snoozeUntil))
  )
    throw new Error("The saved result did not match the reviewed proposal.");
  return { notice: savedNotice(action, result.review, snoozeUntil), review: result.review };
}
