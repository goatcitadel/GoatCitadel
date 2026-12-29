import type { ApprovalRequest } from "@goatcitadel/contracts";
import { splitApprovalExplanation } from "./approval-preview";

export function ApprovalDecisionHelp({
  approval,
  expanded = false,
}: {
  approval?: ApprovalRequest;
  expanded?: boolean;
}) {
  const model = approval && splitApprovalExplanation(approval).model;
  const content = (
    <div className="mt-1 space-y-1 text-xs text-fg-muted">
      {model && (model.summary || model.riskExplanation) ? (
        <p>
          <strong>Model explanation (advisory)</strong> {model.summary} {model.riskExplanation}
        </p>
      ) : null}
      <p>
        GoatCitadel checks the request again before recording your decision. One-time approval covers only this request.
        Deny withholds permission. Approval alone does not prove the action ran.
      </p>
      <p>
        To change this request, open its source and submit a new request. Editing an approval withdraws the original
        action. It does not authorize a replacement. Project-wide always-allow is unavailable here.
      </p>
    </div>
  );
  if (expanded) return content;
  return (
    <details className="text-xs text-fg-muted">
      <summary className="w-fit cursor-pointer py-1 font-medium text-fg-secondary hover:text-fg">
        What happens next
      </summary>
      {content}
    </details>
  );
}
