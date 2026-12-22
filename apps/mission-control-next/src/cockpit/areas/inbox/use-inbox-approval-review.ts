import { useQuery } from "@tanstack/react-query";
import type { ApprovalRequest, OperatorInboxItem } from "@goatcitadel/contracts";
import {
  buildApprovalEvidenceModel,
  type ApprovalEvidenceModel,
} from "@goatcitadel/mission-control-shared/content/approval-helpers";
import { useProjectAccess } from "../../../features/native-routes/projects/use-project-access";
import { inboxApprovalRecordKey, readInboxApproval } from "./inbox-record-read";
import {
  readSpecialistEvidence,
  specialistEvidenceMatches,
  type SpecialistEvidence,
} from "./specialist-approval-evidence";

/** `unavailable`: the read failed, or found no pending approval. */
export type InboxApprovalReviewState = "idle" | "loading" | "ready" | "unavailable";

/**
 * The full authorized record behind an Inbox approval, read once for the row and the detail panel (one cache key, also
 * Chat's). `evidence` is the shortened model the panel lists; it never authorizes a decision by itself.
 */
export function useInboxApprovalReview(
  item: OperatorInboxItem,
  workspaceId: string,
  {
    enabled,
    specialist = false,
  }: { enabled: boolean; /** Also read a code or native run's review. */ specialist?: boolean },
) {
  const access = useProjectAccess(workspaceId);
  const approvalId = item.source.approvalId;
  // An approval of no workspace (a skill change) is read and decided without one; the Inbox's workspace stays the
  // scope for everything else.
  const installWide = item.source.installWide === true;
  // The same key as Chat's blocker card, so moving between them is a cache hit (IN-11).
  const queryKey = inboxApprovalRecordKey(workspaceId, installWide, approvalId!, access.identity);
  const reads = enabled && Boolean(approvalId);
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => readInboxApproval(approvalId!, { workspaceId, installWide, signal }),
    enabled: reads,
    staleTime: 0,
  });
  // Pending decisions and settled follow-on evidence are separate native views of the owner record.
  const approval: ApprovalRequest | undefined = query.data?.status === "pending" ? query.data : undefined;
  const evidence: ApprovalEvidenceModel | null = approval ? buildApprovalEvidenceModel(approval.preview) : null;
  const needsSpecialist = Boolean(
    approval && ["code_mode.run", "remote_worker.native_runtime"].includes(approval.kind),
  );
  const specialistQuery = useQuery({
    queryKey: ["approvals", "specialist", access.identity, approval],
    queryFn: () => readSpecialistEvidence(approval!),
    enabled: specialist && needsSpecialist,
    retry: false,
    staleTime: 0,
  });
  const specialistEvidence: SpecialistEvidence | undefined =
    approval &&
    !specialistQuery.isError &&
    specialistQuery.data &&
    specialistEvidenceMatches(approval, specialistQuery.data)
      ? specialistQuery.data
      : undefined;
  // A failed recheck keeps the last pending record: every decision re-reads it before anything is sent.
  const state: InboxApprovalReviewState = !reads
    ? "idle"
    : approval
      ? "ready"
      : query.isPending
        ? "loading"
        : "unavailable";
  return { approval, evidence, specialistEvidence, state, queryKey, query, specialistQuery, needsSpecialist };
}
