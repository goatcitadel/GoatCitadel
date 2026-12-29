import { connectorSetupHref } from "../../app/routes";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { approvalDecisionMessage, approvalResolutionLine } from "./approval-settlement";
import { isGoogleWorkspaceReadTool, type ApprovalRequest } from "@goatcitadel/contracts";
import { ApprovalReviewSummaryContent } from "./ApprovalReviewSummaryContent";
import type { useApprovalReviewEvidence } from "./use-approval-review-evidence";

export function ApprovalDecisionPreview({
  approval,
  workspaceId,
  review,
  loading,
  unavailable,
  showSummary,
  actionShownNearby,
  modelInHelp,
  hasPreview,
  offersAllowance,
  showExpiry,
}: {
  approval: ApprovalRequest;
  workspaceId: string;
  review: ReturnType<typeof useApprovalReviewEvidence>;
  loading: boolean;
  unavailable: boolean;
  showSummary: boolean;
  actionShownNearby: boolean;
  modelInHelp: boolean;
  hasPreview: boolean;
  offersAllowance?: boolean;
  showExpiry: boolean;
}) {
  return review.loading || loading ? (
    <p aria-busy="true">Loading the exact approval preview…</p>
  ) : review.unavailable || unavailable || !hasPreview ? (
    <p role="alert">
      {review.unavailable || unavailable
        ? "The approval preview could not load. Reopen the review or use Deny."
        : isGoogleWorkspaceReadTool(approval.kind) && !approval.payload.connectionId
          ? "This read is missing the Google connection. Deny this request and retry from Chat."
          : "The exact action preview is unavailable. Retry from its source. You can still deny it."}
    </p>
  ) : !showSummary ? null : (
    <ApprovalReviewSummaryContent
      approval={approval}
      workspaceId={workspaceId}
      evidence={review.evidence}
      offersAllowance={offersAllowance}
      actionShownNearby={actionShownNearby}
      modelInHelp={modelInHelp}
      showExpiry={showExpiry}
    />
  );
}

export { ApprovalDecisionHelp } from "./ApprovalDecisionHelp";

export function RecordedApprovalDecision({
  approval,
  workspaceId,
  evidence,
  showExpiry,
}: {
  approval: ApprovalRequest;
  workspaceId: string;
  evidence: ReturnType<typeof useApprovalReviewEvidence>["evidence"];
  showExpiry: boolean;
}) {
  const resolution = approvalResolutionLine(approval);
  return (
    <section aria-label="Recorded approval decision" className="space-y-2">
      <ApprovalReviewSummaryContent
        approval={approval}
        workspaceId={workspaceId}
        evidence={evidence}
        showExpiry={showExpiry}
      />
      <p>{approvalDecisionMessage(approval)}</p>
      {resolution ? <p className="text-fg-secondary">{resolution}</p> : null}
    </section>
  );
}

export function McpApprovalDecisionNotice({
  approval,
  workspaceId,
  evidence,
  showExpiry,
}: {
  approval: ApprovalRequest;
  workspaceId: string;
  evidence: ReturnType<typeof useApprovalReviewEvidence>["evidence"];
  showExpiry: boolean;
}) {
  return (
    <>
      <ApprovalReviewSummaryContent
        approval={approval}
        workspaceId={workspaceId}
        evidence={evidence}
        showExpiry={showExpiry}
      />
      <p className="text-fg-muted">
        This request carries an MCP server question, which can&apos;t be decided here. Pending MCP server requests are
        listed in Capabilities › Connectors › Advanced setup.{" "}
        <NativeOwnerLink
          href={connectorSetupHref("mcp")}
          scope={[workspaceId, approval.approvalId]}
          className="font-medium text-accent hover:underline"
        >
          Open MCP servers
        </NativeOwnerLink>
      </p>
    </>
  );
}
