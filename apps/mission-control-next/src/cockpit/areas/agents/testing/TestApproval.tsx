import { useQuery } from "@tanstack/react-query";
import { fetchApproval } from "@goatcitadel/mission-control-shared/api/approvals";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { Callout } from "../../../ui/Callout";
import { ApprovalDecisionBar } from "../../inbox/ApprovalDecisionBar";
import { APPROVAL_DECIDED } from "./test-words";

/** The approval one agent waits for, decided here with the same review as in Chat and the Inbox. */
export function TestApproval({
  approvalId,
  workspaceId,
  label,
  onDecided,
}: {
  approvalId: string;
  workspaceId: string;
  label: string;
  onDecided: () => void;
}) {
  const query = useQuery({
    queryKey: ["approvals", "record", workspaceId, approvalId],
    queryFn: ({ signal }) => fetchApproval(approvalId, { workspaceId, signal }),
    staleTime: 0,
  });
  const settle = () => {
    void query.refetch();
    onDecided();
  };
  return (
    <section aria-label={`Approval for ${label}`} className="grid gap-2">
      {query.isPending ? <p className="text-sm text-fg-muted">Reading what it asks for…</p> : null}
      {query.error ? (
        <Callout announce={false} tone="error">
          {describeApiError(query.error).summary}
        </Callout>
      ) : null}
      {query.data?.status === "pending" ? (
        <ApprovalDecisionBar
          approval={query.data}
          workspaceId={workspaceId}
          onResolved={settle}
          onInvalidated={settle}
        />
      ) : query.data ? (
        <p className="text-sm text-fg-muted">{APPROVAL_DECIDED[query.data.status]}</p>
      ) : null}
    </section>
  );
}
