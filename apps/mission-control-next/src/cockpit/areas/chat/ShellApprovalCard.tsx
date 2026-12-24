import { ShieldAlert } from "lucide-react";
import {
  canOfferChatToolRepeatGrant,
  type ApprovalRequest,
  type ChatToolRepeatGrantScope,
} from "@goatcitadel/contracts";
import { isPracticeGateway } from "@goatcitadel/mission-control-shared/api/gateway-transport";
import { Button } from "../../ui/Button";
import { TimeText } from "../../ui/TimeText";
import { ApprovalDecisionHelp } from "../inbox/ApprovalDecisionHelp";
import { AlwaysAsksNote, RememberCommandChoices } from "../inbox/RememberCommandChoices";
import { hasExpired, useMinuteClock } from "../inbox/use-minute-clock";

export type ShellApprovalChoice = "approve" | "deny" | "details" | ChatToolRepeatGrantScope;

/** False for a shell request from before GoatCitadel recorded where its command runs: approving it takes a review first. */
export function showsShellFolder({ kind, preview }: ApprovalRequest): boolean {
  return kind !== "shell.exec" || (typeof preview?.workingPath === "string" && preview.workingPath.length > 0);
}

/** Whether the command is the whole preview and nothing else about the request needs the full review. */
export function fitsShellApprovalCard(
  approval: ApprovalRequest | undefined,
  context: {
    workspaceId: string;
    sessionId?: string;
    inlineDangerReview?: boolean;
    specialistEvidence?: unknown;
    reviewAgain?: boolean;
    withholdApprove?: boolean;
    focusAction?: unknown;
  },
): boolean {
  const { linkage, preview } = approval ?? {};
  return Boolean(
    approval?.kind === "shell.exec" &&
    approval.riskLevel === "danger" &&
    typeof preview?.command === "string" &&
    preview.command &&
    showsShellFolder(approval) &&
    context.inlineDangerReview &&
    context.sessionId !== undefined &&
    (linkage?.actionType === undefined || linkage.actionType === "tool.invoke") &&
    linkage?.workspaceId === context.workspaceId &&
    linkage.sessionId === context.sessionId &&
    !context.specialistEvidence &&
    !context.reviewAgain &&
    !context.withholdApprove &&
    !context.focusAction,
  );
}

/**
 * A shell approval that opens with the chat: the exact command and its buttons, without the decision code, which
 * loads when a button is used. The Gateway already hid any secrets in the command.
 */
export function ShellApprovalCard({
  approval,
  workspaceId,
  sessionId,
  busy,
  onChoose,
}: {
  approval: ApprovalRequest;
  workspaceId: string;
  /** The chat a remembered command belongs to. Absent where a command can't be remembered. */
  sessionId?: string;
  /** A button was used and its code is loading. */
  busy: boolean;
  onChoose: (choice: ShellApprovalChoice, trigger: HTMLButtonElement) => void;
}) {
  const expired = hasExpired(approval.expiresAt, useMinuteClock(approval.expiresAt));
  const canRemember =
    sessionId !== undefined && !isPracticeGateway() && canOfferChatToolRepeatGrant(approval, sessionId, workspaceId);
  return (
    <div className="space-y-3 border-t border-line-subtle pt-3">
      <section
        aria-label="Exact approval review"
        className="min-w-0 max-w-full space-y-2 wrap-anywhere text-sm text-fg-secondary"
      >
        <pre
          tabIndex={0}
          className="max-h-72 min-w-0 max-w-full overflow-auto whitespace-pre-wrap break-words rounded-md bg-sunken p-2"
        >
          {String(approval.preview?.command)}
        </pre>
        <p>
          <strong>Working folder:</strong> {String(approval.preview?.workingPath)}
        </p>
        {canRemember ? null : (
          <p>
            <strong>Scope:</strong> This decision authorizes this command once.
          </p>
        )}
        {approval.expiresAt ? (
          <p>
            <strong>Expiry:</strong> <TimeText value={approval.expiresAt} absolute />
          </p>
        ) : null}
      </section>
      {expired ? (
        <p className="text-fg-muted">This approval has expired and can no longer be decided.</p>
      ) : (
        <div role="group" aria-label="Approval decisions" className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="danger"
            size="sm"
            aria-disabled={busy || undefined}
            onClick={(event) => onChoose("approve", event.currentTarget)}
          >
            <ShieldAlert aria-hidden="true" className="size-4 shrink-0" />
            Approve once
          </Button>
          <Button
            type="button"
            size="sm"
            aria-disabled={busy || undefined}
            onClick={(event) => onChoose("deny", event.currentTarget)}
          >
            Deny
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-disabled={busy || undefined}
            onClick={(event) => onChoose("details", event.currentTarget)}
          >
            More details
          </Button>
        </div>
      )}
      {expired ? null : canRemember ? (
        <RememberCommandChoices busy={busy} onChoose={onChoose} />
      ) : (
        <AlwaysAsksNote approval={approval} />
      )}
      {busy ? <p aria-busy="true">Loading approval controls…</p> : null}
      <ApprovalDecisionHelp />
    </div>
  );
}
