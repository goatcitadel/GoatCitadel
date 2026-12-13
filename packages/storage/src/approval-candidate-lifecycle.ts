import {
  APPROVAL_EXPIRY_ACTOR_ID,
  CAPABILITY_LIFECYCLE_APPROVAL_KIND,
  ValidationError,
  type ApprovalRequest,
} from "@goatcitadel/contracts";
import type { DatabaseClient } from "./db.js";

/** Read every candidate revision using the repository's database clock and canonical linkage mapping. */
export function createCandidateLifecycleDecisionReader(
  db: DatabaseClient,
  options: {
    expiresAtValue: string;
    databaseNowInstant: string;
    mapRows: (rows: unknown[]) => ApprovalRequest[];
  },
) {
  const { expiresAtValue, databaseNowInstant, mapRows } = options;
  const previewCandidateId =
    db.dialect === "postgres"
      ? "preview_doc ->> 'candidateId'"
      : "CASE WHEN json_valid(preview_json) THEN json_extract(preview_json, '$.candidateId') END";
  const statement = db.prepare(`
    SELECT * FROM approvals
    WHERE kind = @kind AND ${previewCandidateId} = @candidateId
      AND (status = 'rejected' OR (status = 'pending' AND (
        expires_at IS NULL OR (${expiresAtValue} IS NOT NULL AND ${expiresAtValue} > ${databaseNowInstant})
      )))
      AND approval_id > @afterId
    ORDER BY approval_id ASC LIMIT @limit
  `);

  return (candidateId: string, workspaceId: string) => {
    if (!candidateId.trim() || !workspaceId.trim())
      throw new ValidationError({ message: "Candidate and workspace are required for lifecycle decisions" });
    const decisions = { declined: false, expired: false, pending: false };
    const limit = 200;
    let afterId = "";
    for (;;) {
      const approvals = mapRows(
        statement.all({
          kind: CAPABILITY_LIFECYCLE_APPROVAL_KIND,
          candidateId,
          afterId,
          limit,
        }),
      );
      for (const approval of approvals) {
        if (approval.linkage?.workspaceId !== workspaceId || approval.preview.candidateId !== candidateId) continue;
        if (approval.status === "pending") decisions.pending = true;
        else if (approval.resolvedBy === APPROVAL_EXPIRY_ACTOR_ID) decisions.expired = true;
        else decisions.declined = true;
      }
      if (approvals.length < limit) return decisions;
      afterId = approvals[approvals.length - 1]!.approvalId;
    }
  };
}
