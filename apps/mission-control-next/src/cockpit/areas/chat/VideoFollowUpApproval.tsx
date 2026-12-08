import { useEffect, useRef, useState } from "react";
import type { ApprovalRequest, ToolGrantRecord } from "@goatcitadel/contracts";
import { approvalTargetLine } from "@goatcitadel/contracts/approval-target";
import { approveVideoFollowUps } from "@goatcitadel/mission-control-shared/api/chat";
import { fetchApproval } from "@goatcitadel/mission-control-shared/api/approvals";
import { isPracticeGateway } from "@goatcitadel/mission-control-shared/api/gateway-transport";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { canResolveInboxApproval } from "../inbox/inbox-approval-guard";
import {
  beginInboxApprovalAttempt,
  releaseInboxApprovalCheck,
  updateInboxApprovalAttempt,
  useInboxApprovalAttempt,
} from "../inbox/inbox-approval-attempts";

const currency = new Intl.NumberFormat("en-US", { currency: "USD", style: "currency" });

export function VideoFollowUpApproval({
  approval,
  workspaceId,
  sessionId,
  disabled,
  isCurrent,
  onResolved,
  onRefresh,
}: {
  approval: ApprovalRequest;
  workspaceId: string;
  sessionId: string;
  disabled: boolean;
  isCurrent(): boolean;
  onResolved(message: string, grant?: ToolGrantRecord): void;
  onRefresh(): void;
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const errorRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);
  const { approvalId } = approval;
  const attempt = useInboxApprovalAttempt(workspaceId, approvalId);
  const quoteLabel = approvalTargetLine(approval.kind, approval.preview);
  const quote = approval.preview.videoGeneration;
  const estimate =
    quote && typeof quote === "object" && "estimatedCostUsd" in quote ? quote.estimatedCostUsd : undefined;
  const requestHash = approval.preview.videoRequestHash;
  if (
    approval.kind !== "video.generate" ||
    approval.status !== "pending" ||
    !quoteLabel ||
    approval.preview.videoPreapprovalOffered !== true ||
    isPracticeGateway() ||
    typeof requestHash !== "string" ||
    !/^[0-9a-f]{64}$/u.test(requestHash) ||
    typeof estimate !== "number" ||
    !Number.isFinite(estimate) ||
    estimate <= 0 ||
    approval.linkage?.sessionId !== sessionId ||
    approval.linkage.workspaceId !== workspaceId
  )
    return null;

  const busy = attempt?.phase === "checking" || attempt?.phase === "submitted";
  const blocked = disabled || Boolean(attempt);
  async function confirm() {
    if (blocked || !isCurrent() || typeof requestHash !== "string") return;
    const token = beginInboxApprovalAttempt(workspaceId, approvalId);
    if (!token) return;
    setError("");
    let sent = false;
    try {
      const current = await fetchApproval(approvalId, { workspaceId });
      if (!isCurrent()) return;
      if (!canResolveInboxApproval(undefined, approval, current, workspaceId, Date.now())) {
        setError("The approval changed. Check the current quote before deciding.");
        onRefresh();
        return;
      }
      updateInboxApprovalAttempt(workspaceId, approvalId, token, "submitted", "Recording the video approval…");
      sent = true;
      const result = await approveVideoFollowUps(sessionId, approvalId, requestHash);
      if (result.approvalId !== approvalId) throw new Error("Decision response did not match the approval.");
      const message =
        result.grantError ?? "Approved. This chat is authorized for up to two follow-up videos for one hour.";
      updateInboxApprovalAttempt(workspaceId, approvalId, token, "resolved", "Approved.");
      if (!isCurrent()) return;
      setOpen(false);
      onResolved(message, result.grant);
    } catch {
      if (sent) {
        updateInboxApprovalAttempt(
          workspaceId,
          approvalId,
          token,
          "uncertain",
          "Could not confirm the decision. Check the approval before trying again.",
        );
        if (isCurrent()) {
          setOpen(false);
          onRefresh();
        }
      } else if (isCurrent()) {
        setError("Could not check the approval. Try again before deciding.");
      }
    } finally {
      releaseInboxApprovalCheck(workspaceId, approvalId, token);
    }
  }

  return (
    <div className="mt-2">
      <Button
        size="sm"
        disabled={blocked}
        onClick={() => {
          setError("");
          setOpen(true);
        }}
      >
        Approve and allow 2 more…
      </Button>
      <Dialog
        title="Approve up to three videos"
        description="Authorize the current video and up to two follow-ups in this chat for one hour."
        open={open}
        onOpenChange={(next) => {
          if (!busy) setOpen(next);
        }}
        actions={
          <>
            <Button size="sm" disabled={busy} onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              size="sm"
              variant="primary"
              loading={busy}
              disabled={blocked && !busy}
              loadingLabel="Recording approval…"
              onClick={() => void confirm()}
            >
              Confirm approval
            </Button>
          </>
        }
      >
        <div className="space-y-2 text-sm text-fg-secondary">
          <p>{quoteLabel}</p>
          <p>Each follow-up uses the same provider and model, up to {currency.format(estimate)} estimated per video.</p>
          <p className="font-semibold text-fg">Estimated total up to {currency.format(estimate * 3)} USD.</p>
          <p>End the authorization in Tool Grants.</p>
          {error ? (
            <p ref={errorRef} tabIndex={-1} className="text-status-failed">
              {error}
            </p>
          ) : null}
        </div>
      </Dialog>
    </div>
  );
}
