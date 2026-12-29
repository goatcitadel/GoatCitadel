import type { ApprovalRequest, OperatorInboxItem, ToolGrantRecord } from "@goatcitadel/contracts";
import type { ReactNode } from "react";
import type { PrepareApprove } from "./prepare-approve";
import type { SpecialistEvidence } from "./specialist-approval-evidence";
import type { DeferredApprovalDecision } from "./use-deferred-approval-decision";

export interface ApprovalDecisionBarProps {
  specialistEvidence?: SpecialistEvidence;
  item?: OperatorInboxItem;
  sessionId?: string;
  approval: ApprovalRequest;
  /**
   * The workspace the approval belongs to. `null` is an approval that belongs to none (a skill change): it is read
   * without a workspace, since a read scoped to one would not find it, and the active workspace stands in everywhere
   * else (the review, the attempt lock, the Inbox it refreshes).
   */
  workspaceId: string | null;
  focusAction?: "approve" | "deny";
  /**
   * The owner record is being re-read in the background. Decisions stay available: every decision re-reads
   * the pending record before dispatch, so a background refetch is not a reason to swallow the click.
   * Owners may keep passing it; it no longer disables the controls.
   */
  checking?: boolean;
  /** The surrounding view already states the expiry (Inbox approval detail), so the review summary leaves it out. */
  expiryShownNearby?: boolean;
  /** Chat and Inbox name the action in their own header. */
  actionShownNearby?: boolean;
  /** A reviewer directly above the decision bar already presents the exact request. */
  summaryShownNearby?: boolean;
  /** An in-row decision: the buttons and their outcome only. The detail panel keeps the full review. */
  compact?: boolean;
  /** Pin the Approve/Deny buttons to the bottom of the scrolling panel so they never need a scroll to reach. */
  stickyDecisions?: boolean;
  /**
   * The approval's full review is already in front of the operator, so a danger-level Approve is one click: the bar
   * sits inside a dialog that is this approval's review (Settings), or in the Inbox inspector, below the full review of
   * a skill change that belongs to no workspace and that the operator asked for themselves.
   */
  reviewedInPlace?: boolean;
  /**
   * The caller is a Settings change dialog, whose change applies to the whole installation. Only an approval that is
   * also the exact install-wide Settings shape (see isInstallationSettingsApproval) is then decided from any selected
   * workspace; it is still read and decided in the workspace it was created in.
   */
  installationSetting?: boolean;
  /**
   * Lets the buttons join the caller's own wrapping line of controls, without a divider. What the bar says about the
   * decision takes the full width under that line.
   */
  inline?: boolean;
  /** The id of the heading that names this request, where several requests share a page: it joins the group's name. */
  labelledBy?: string;
  /** Keeps a decision that is already running, or whose outcome is uncertain, in view after the request expires. */
  keepAttemptPastExpiry?: boolean;
  /** Lets the conversation card open its ordinary danger review without an overlay. */
  inlineDangerReview?: boolean;
  /** Shows that danger review from the start, so approving is one click. A request that changes meanwhile is closed. */
  dangerReviewShown?: boolean;
  /** A decision clicked on Chat's light card before this code was loaded. */
  deferredIntent?: DeferredApprovalDecision;
  /** The conversation refreshed an MCP action after a stale decision. */
  reviewAgain?: boolean;
  /** Wording for the one-click approve button, when the action has its own ("Run it"). */
  approveLabel?: string;
  /** Styles the approve button as a danger action with a shield. */
  approveDanger?: boolean;
  /** Leaves out the approve button, so only Deny is offered (the action cannot run here). */
  withholdApprove?: boolean;
  /**
   * Runs after the record is re-read and before the approval is sent (see PrepareApprove). If it throws, nothing is
   * approved and the error is shown beside the buttons. It may change things the operator asked for, so a click it
   * outlives (the review remounted for a changed record) goes to `onInvalidated`, never silence.
   */
  prepareApprove?: PrepareApprove;
  onResolved: (message: string) => void;
  onApproved?: () => void;
  onTemporaryGrantResolved?: (message: string, grant?: ToolGrantRecord) => void;
  /** Chat owns this receipt so it can outlive the pending review when another tab settles it. */
  conflictRecovery?: {
    isCurrent: () => boolean;
    onDecision: (decision: "approve" | "reject", message: string) => void;
  };
  /**
   * The click was not sent. `message` says why when it is not that the record changed, and `line` is that message as
   * the bar shows it, with the link to its next step when there is one.
   */
  onInvalidated: (message?: string, line?: ReactNode) => void;
}

export type ApprovalDecisionReviewProps = Omit<ApprovalDecisionBarProps, "workspaceId"> & {
  workspaceId: string;
  /** The approval belongs to no workspace, so it is re-read without one. */
  detached: boolean;
  activeWorkspaceId: string;
};
