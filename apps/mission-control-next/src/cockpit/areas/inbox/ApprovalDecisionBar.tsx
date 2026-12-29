import { useDeferredApprovalDecision } from "./use-deferred-approval-decision";
import { useActionUnchanged } from "./use-action-unchanged";
import { useApprovalDecisionFocus } from "./use-approval-decision-focus";
import { useChatAllowanceControls, type ChatAllowanceChoice } from "./use-chat-allowance-controls";
import { isPracticeGateway } from "@goatcitadel/mission-control-shared/api/gateway-transport";
import { useProjectAccess } from "../../../features/native-routes/projects/use-project-access";
import { specialistEvidenceKey } from "./specialist-approval-key";
import { specialistApprovalCode } from "./load-specialist-approval-code";
import { useDeferredApprovalCode } from "./use-deferred-approval-code";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { scopeDiffers } from "./installation-settings-approval";
import { canOfferChatToolGrant, canOfferChatToolRepeatGrant, canonicalJsonString } from "@goatcitadel/contracts";
import { fetchApproval } from "@goatcitadel/mission-control-shared/api/approvals";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { RiskApprovalAction } from "../chat/RiskApprovalAction";
import { queryKeys } from "../../data/query-keys";
import { Button } from "../../ui/Button";
import { hasExpired, useMinuteClock } from "./use-minute-clock";
import { approvalReviewRecord, CHANGED_APPROVAL_RECORD, canResolveInboxApproval } from "./inbox-approval-guard";
import {
  ApprovalDecisionPreview,
  ApprovalDecisionHelp,
  McpApprovalDecisionNotice,
  RecordedApprovalDecision,
} from "./ApprovalDecisionPreview";
import { ApprovalDecisionLayout } from "./ApprovalDecisionLayout";
import { ApprovalDecisionStatus } from "./ApprovalDecisionStatus";
import { useApprovalReviewEvidence } from "./use-approval-review-evidence";
import { splitApprovalExplanation } from "./approval-preview";
import { approvalDecisionMessage } from "./approval-settlement";
import { nullWhenMissing } from "./inbox-record-read";
import type { ApprovalDecisionBarProps, ApprovalDecisionReviewProps } from "./approval-decision-types";
import {
  beginInboxApprovalAttempt,
  releaseInboxApprovalCheck,
  releaseUncertainInboxApprovalAttempt,
  settleUncertainInboxApprovalAttempt,
  useInboxApprovalAttempt,
} from "./inbox-approval-attempts";

const STILL_PENDING = "The approval is still pending and unchanged. Decide again when ready.";

export function ApprovalDecisionBar(props: ApprovalDecisionBarProps) {
  const { activeWorkspaceId } = useUiPreferences();
  const scope = activeWorkspaceId ?? "default";
  const access = useProjectAccess(scope);
  return (
    <ApprovalDecisionReview
      key={canonicalJsonString([
        props.item,
        approvalReviewRecord(props.approval),
        props.workspaceId,
        scope,
        props.sessionId,
        access.identity,
        props.specialistEvidence ? specialistEvidenceKey(props.specialistEvidence) : undefined,
      ])}
      {...props}
      dangerReviewShown={useActionUnchanged(props.approval) && props.dangerReviewShown}
      // A detached approval is shown in the active workspace: the scope check below then follows only the session,
      // and the review remounts (by its key) when the active workspace changes.
      workspaceId={props.workspaceId ?? scope}
      detached={props.workspaceId === null}
      activeWorkspaceId={scope}
    />
  );
}

function ApprovalDecisionReview({
  item,
  specialistEvidence,
  sessionId,
  approval,
  workspaceId,
  focusAction,
  expiryShownNearby = false,
  actionShownNearby = false,
  summaryShownNearby = false,
  compact = false,
  stickyDecisions = false,
  reviewedInPlace = false,
  installationSetting = false,
  inline = false,
  labelledBy,
  keepAttemptPastExpiry = false,
  inlineDangerReview = false,
  dangerReviewShown = false,
  deferredIntent,
  reviewAgain = false,
  approveLabel,
  approveDanger = false,
  withholdApprove = false,
  prepareApprove,
  onResolved,
  onApproved,
  onTemporaryGrantResolved,
  conflictRecovery,
  onInvalidated,
  detached,
  activeWorkspaceId,
}: ApprovalDecisionReviewProps) {
  const access = useProjectAccess(workspaceId);
  const queryClient = useQueryClient();
  const attempt = useInboxApprovalAttempt(workspaceId, approval.approvalId);
  const [error, setError] = useState<ReactNode>("");
  const [notice, setNotice] = useState("");
  const [rechecking, setRechecking] = useState(false);
  const current = useRef(true);
  // The selected-workspace comparison is the one check an install-wide Settings approval skips; the rest still apply.
  const scopeChanged =
    scopeDiffers(installationSetting, approval, activeWorkspaceId, workspaceId) ||
    Boolean(sessionId && approval.linkage?.sessionId && sessionId !== approval.linkage.sessionId);
  const specialist = useDeferredApprovalCode(specialistApprovalCode, Boolean(specialistEvidence));
  const specialistReady = Boolean(
    specialistEvidence && specialist.code?.specialistEvidenceMatches(approval, specialistEvidence),
  );
  const review = useApprovalReviewEvidence(approval);
  const hasPreview = Boolean(review.evidence) || specialistReady;
  const offerTemporaryGrant = Boolean(
    onTemporaryGrantResolved &&
    sessionId &&
    hasPreview &&
    !withholdApprove &&
    canOfferChatToolGrant(approval, sessionId, workspaceId),
  );
  const offerRepeatGrant = Boolean(
    offerTemporaryGrant &&
    // A danger action is remembered in one click only where approving it once also takes one: after its review.
    (approval.riskLevel !== "danger" || dangerReviewShown) &&
    !isPracticeGateway() &&
    canOfferChatToolRepeatGrant(approval, sessionId ?? "", workspaceId),
  );
  const specializedReview =
    Boolean(approval.mcpElicitation) || ["remote_worker.native_runtime", "code_mode.run"].includes(approval.kind);
  // One shared minute clock plus a single re-render at the expiry moment, instead of a per-second re-render (IN-05).
  const expired = hasExpired(approval.expiresAt, useMinuteClock(approval.expiresAt));
  useLayoutEffect(() => {
    current.current = true;
    return () => {
      current.current = false;
    };
  }, []);
  const { approveRef, denyRef } = useApprovalDecisionFocus(
    focusAction,
    approval.approvalId,
    // A withheld Approve may still be offered (Code Mode is being checked), so the request waits for it.
    hasPreview && !withholdApprove,
    specialistReady,
  );

  /** The current record, read where it lives: in its workspace, or unscoped for a detached approval. */
  function readCurrent() {
    return nullWhenMissing(fetchApproval(approval.approvalId, detached ? {} : { workspaceId }));
  }

  function invalidateOwnerReads() {
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox(workspaceId) });
    void queryClient.invalidateQueries({
      queryKey: ["approvals", "record", detached ? null : workspaceId, approval.approvalId],
    });
    void queryClient.invalidateQueries({ queryKey: ["approval-settlement", workspaceId, approval.approvalId] });
  }

  async function decide(decision: "approve" | "reject", allowanceChoice?: ChatAllowanceChoice) {
    const repeat = allowanceChoice === "session" || allowanceChoice === "workspace";
    if (
      !current.current ||
      !access.current() ||
      (!hasPreview && decision !== "reject") ||
      scopeChanged ||
      (allowanceChoice &&
        (!(repeat ? offerRepeatGrant : offerTemporaryGrant) || decision !== "approve" || !sessionId)) ||
      !canResolveInboxApproval(
        item,
        approval,
        approval,
        workspaceId,
        Date.now(),
        specialistReady || decision === "reject",
      )
    )
      return;
    const token = beginInboxApprovalAttempt(workspaceId, approval.approvalId);
    if (!token) return;
    setError("");
    setNotice("");
    let result: Awaited<ReturnType<typeof import("./submit-inbox-approval").submitInboxApproval>>;
    try {
      const { submitInboxApproval } = await import("./submit-inbox-approval");
      result = await submitInboxApproval({
        approval,
        decision,
        workspaceId,
        item,
        token,
        specializedReview,
        specialistReady,
        specialistEvidence,
        specialistCode: specialist.code,
        prepareApprove,
        readCurrent,
        isCurrent: () => current.current && access.current(),
        canRecoverConflict: conflictRecovery?.isCurrent,
        allowance: allowanceChoice && sessionId ? { sessionId, choice: allowanceChoice } : undefined,
        onError: setError,
        onInvalidated,
      });
    } catch (cause) {
      if (current.current && access.current()) {
        setError(`Could not check the current approval. ${describeApiError(cause).summary}`);
      }
    } finally {
      releaseInboxApprovalCheck(workspaceId, approval.approvalId, token);
    }
    if (result) {
      if (result.decisionElsewhere) {
        if (conflictRecovery?.isCurrent()) conflictRecovery.onDecision(result.decisionElsewhere, result.message);
      } else {
        if (decision === "approve" && access.current()) onApproved?.();
        if (allowanceChoice) onTemporaryGrantResolved?.(result.message, result.grant);
        else if (current.current) onResolved(result.message);
      }
      invalidateOwnerReads();
    }
  }

  /**
   * After an uncertain outcome, read the owner record again. Still pending means the earlier dispatch did not
   * settle it, so the lock is released (an unchanged record can be decided again; a changed one goes back to
   * review). A settled record keeps the lock and shows the Gateway's recorded outcome. Nothing is dispatched.
   */
  async function checkAgain() {
    if (!current.current || !access.current() || attempt?.phase !== "uncertain" || rechecking) return;
    setRechecking(true);
    setError("");
    setNotice("");
    try {
      const latest = await readCurrent();
      if (!current.current || !access.current()) return;
      if (latest?.status === "pending") {
        releaseUncertainInboxApprovalAttempt(workspaceId, approval.approvalId);
        if (canResolveInboxApproval(item, approval, latest, workspaceId, Date.now(), true)) {
          setNotice(STILL_PENDING);
        } else {
          setError(CHANGED_APPROVAL_RECORD);
          onInvalidated();
        }
        return;
      }
      if (latest) {
        settleUncertainInboxApprovalAttempt(workspaceId, approval.approvalId, approvalDecisionMessage(latest));
        invalidateOwnerReads();
        return;
      }
      setError(CHANGED_APPROVAL_RECORD);
      onInvalidated();
    } catch (cause) {
      if (current.current) setError(`Could not check the current approval. ${describeApiError(cause).summary}`);
    } finally {
      if (current.current) setRechecking(false);
    }
  }

  useDeferredApprovalDecision(deferredIntent, hasPreview, (decision, remember) => void decide(decision, remember));
  const modelInHelp = actionShownNearby && !compact && approval.riskLevel === "safe";
  const helpInOptions = modelInHelp && offerTemporaryGrant && approval.kind !== "shell.exec";
  const allowance = useChatAllowanceControls(
    offerTemporaryGrant,
    offerRepeatGrant,
    Boolean(attempt),
    (duration) => void decide("approve", duration),
    approval,
    helpInOptions ? <ApprovalDecisionHelp approval={approval} expanded /> : null,
  );
  if (scopeChanged)
    return (
      <p role="alert" className="text-fg-secondary">
        The selected workspace changed. Open this item again in the current Inbox.
      </p>
    );
  if (approval.status !== "pending")
    return (
      <RecordedApprovalDecision
        approval={approval}
        workspaceId={workspaceId}
        evidence={review.evidence}
        showExpiry={!expiryShownNearby}
      />
    );
  if (approval.mcpElicitation)
    return (
      <McpApprovalDecisionNotice
        approval={approval}
        workspaceId={workspaceId}
        evidence={review.evidence}
        showExpiry={!expiryShownNearby}
      />
    );
  if (expired && !(keepAttemptPastExpiry && attempt))
    return (
      // The surrounding detail or card shows the Expired badge; the bar says only what it means (IN-R04).
      <p className="text-fg-muted">This approval has expired and can no longer be decided.</p>
    );
  // Without the exact action preview nothing can be approved, but denying withholds the action, so Deny stays.
  const canApprove = (hasPreview || specializedReview) && !withholdApprove;
  const paired = actionShownNearby && canApprove && (approval.riskLevel === "safe" || approval.riskLevel === "caution");
  const reviewInCard =
    inlineDangerReview && approval.riskLevel === "danger" && !specializedReview && !reviewedInPlace && canApprove;

  const preview = (
    <ApprovalDecisionPreview
      approval={approval}
      workspaceId={workspaceId}
      review={review}
      loading={specialist.loading}
      unavailable={specialist.unavailable}
      showSummary={!compact && !reviewInCard && !summaryShownNearby}
      actionShownNearby={actionShownNearby}
      modelInHelp={modelInHelp}
      hasPreview={hasPreview || specializedReview}
      offersAllowance={offerTemporaryGrant}
      showExpiry={!expiryShownNearby}
    />
  );
  const status = (
    <>
      <ApprovalDecisionStatus
        message={attempt?.message ?? notice}
        uncertain={attempt?.phase === "uncertain"}
        error={reviewAgain && error === CHANGED_APPROVAL_RECORD ? undefined : error}
        rechecking={rechecking}
        checkAgain={checkAgain}
      />
      {compact || helpInOptions ? null : <ApprovalDecisionHelp approval={modelInHelp ? approval : undefined} />}
    </>
  );

  return (
    <ApprovalDecisionLayout
      inline={inline}
      sticky={stickyDecisions}
      inCard={actionShownNearby}
      labelledBy={labelledBy}
      preview={preview}
      status={status}
    >
      {canApprove ? (
        <div
          ref={approveRef}
          className={
            reviewInCard
              ? "contents"
              : paired
                ? "inline-flex max-sm:min-w-0 max-sm:basis-2/5 max-sm:grow max-sm:[&>button]:w-full"
                : "inline-flex"
          }
        >
          <RiskApprovalAction
            workspaceId={workspaceId}
            approval={{
              approvalId: approval.approvalId,
              kind: approval.kind,
              riskLevel: approval.riskLevel,
              toolName: approval.linkage?.toolName,
              // A model-written explanation is advisory; the review summary labels it instead (#499).
              reason: splitApprovalExplanation(approval).owner?.riskExplanation,
              expiresAt: approval.expiresAt,
            }}
            reviewedApproval={approval}
            reviewEvidence={review.evidence}
            specialistReview={
              specialistReady && specialistEvidence && specialist.code ? (
                <specialist.code.SpecialistApprovalReview approval={approval} evidence={specialistEvidence} />
              ) : undefined
            }
            pending={Boolean(attempt) || (specializedReview && !specialistReady)}
            reviewedInPlace={reviewedInPlace}
            inlineDangerReview={reviewInCard}
            reviewShown={dangerReviewShown}
            reviewLabel={reviewAgain ? "Review again" : undefined}
            approveLabel={approveLabel}
            approveDanger={approveDanger}
            onApprove={() => void decide("approve")}
          />
        </div>
      ) : null}
      <Button
        ref={denyRef}
        type="button"
        size="sm"
        className={paired ? "max-sm:min-w-0 max-sm:basis-2/5 max-sm:grow" : undefined}
        disabled={Boolean(attempt)}
        onClick={() => void decide("reject")}
      >
        Deny
      </Button>
      {allowance}
    </ApprovalDecisionLayout>
  );
}
