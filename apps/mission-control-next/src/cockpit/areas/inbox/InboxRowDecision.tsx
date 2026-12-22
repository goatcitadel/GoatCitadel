import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { OperatorInboxItem } from "@goatcitadel/contracts";
import { queryKeys } from "../../data/query-keys";
import { Button } from "../../ui/Button";
import {
  CODE_MODE_READINESS_KEY,
  readinessState,
  useCodeModeReadiness,
  type ReadinessState,
} from "../chat/useCodeModeReadiness";
import { ApprovalDecisionBar } from "./ApprovalDecisionBar";
import { approvalDecisionMessage } from "./approval-settlement";
import { currentInboxApprovalAttempt, useInboxApprovalAttempt } from "./inbox-approval-attempts";
import { codeHeading, inboxRowAction } from "./inbox-row-action";
import { InboxRowRequest } from "./InboxRowRequest";
import { useInboxApprovalReview } from "./use-inbox-approval-review";
import { hasExpired, useMinuteClock } from "./use-minute-clock";

/** What the row's card shows around the decision. */
export interface InboxRowView {
  /** `review`: the request is decided in the panel. `shown`: the row shows the exact action, or what was decided. */
  phase: "idle" | "loading" | "review" | "shown";
  /** Replaces the item's title once the record says more. */
  heading?: string;
  /** The exact action, and what became of its decision. */
  content: ReactNode;
  /** The decision buttons, which join the line of the row's other controls. */
  decision: ReactNode;
  /** The button that reads a record this row has not read yet. */
  showRequest: ReactNode;
}

const CHANGED = "The approval changed. Review the refreshed record before deciding.";
const NOT_READY: Readonly<Record<Exclude<ReadinessState, "ready">, string>> = {
  checking: "Checking Code Mode…",
  failed: "Couldn't check Code Mode.",
  off: "Code Mode is off, so this code can't run yet.",
  unsupported: "This computer can't run Code Mode.",
};

/**
 * Decides an approval in its Inbox row, once the row shows all of what it would do. It reads the same owner record as
 * the detail panel (same cache key) and mounts the same decision bar, so the pre-dispatch re-read, risk gate,
 * idempotency lock and settlement are identical. A request it cannot show whole stays with the panel.
 */
export function InboxRowDecision({
  item,
  workspaceId,
  loadReview,
  headingId,
  onDecision,
  children = (view) => (
    <>
      {view.content}
      {view.decision}
    </>
  ),
}: {
  item: OperatorInboxItem;
  workspaceId: string;
  /** Read the record on sight; otherwise the row waits for "Show request". */
  loadReview: boolean;
  /** The row's heading, which names its request and its decision buttons for assistive technology. */
  headingId?: string;
  onDecision: (message: string, settled: boolean) => void;
  children?: (view: InboxRowView) => ReactNode;
}) {
  const queryClient = useQueryClient();
  // A record this row has read stays shown when other rows move ahead of it.
  const [requested, setRequested] = useState(loadReview);
  if (loadReview && !requested) setRequested(true);
  const review = useInboxApprovalReview(item, workspaceId, { enabled: requested });
  const { approval, state, queryKey } = review;
  const expired = hasExpired(approval?.expiresAt, useMinuteClock(approval?.expiresAt));
  const attempt = useInboxApprovalAttempt(workspaceId, item.source.approvalId!);
  // A decision that started in time stays on screen past the expiry until its result is known.
  const action = approval && (!expired || attempt) ? inboxRowAction(item, approval, workspaceId) : null;
  const readinessQuery = useCodeModeReadiness(action?.kind === "code");
  const readiness = action?.kind === "code" ? readinessState(readinessQuery) : "ready";

  const [notice, setNotice] = useState<{ message: string; takesFocus: boolean }>();
  const [outcome, setOutcome] = useState<string>();
  const decidingHere = useRef(false);
  const report = (message: string, settled: boolean) => {
    decidingHere.current = false;
    if (settled) setOutcome(message);
    setNotice(settled ? undefined : { message, takesFocus: true });
    onDecision(message, settled);
    void queryClient.resetQueries({ queryKey, exact: true });
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox(workspaceId) });
    if (review.query.data?.kind === "code_mode.request")
      void queryClient.invalidateQueries({ queryKey: CODE_MODE_READINESS_KEY });
  };

  // Approving can return only after the approved work ran (a code run). The live event re-reads the record first and
  // the decision bar unmounts before it hears back, so the row reports the recorded decision itself.
  const decided = review.query.data && review.query.data.status !== "pending" ? review.query.data : undefined;
  useEffect(() => {
    if (decided && decidingHere.current && attempt?.phase === "submitted")
      report(approvalDecisionMessage(decided), true);
  });

  // "Show request" is replaced by what it loaded, so focus moves there, or to the review button when nothing is shown.
  const rowRef = useRef<HTMLDivElement>(null);
  const requestRef = useRef<HTMLDivElement>(null);
  const [asked, setAsked] = useState(false);
  useEffect(() => {
    if (!asked || state === "idle" || state === "loading") return;
    setAsked(false);
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const target =
      requestRef.current ?? rowRef.current?.closest("article")?.querySelector<HTMLElement>("[data-inbox-detail]");
    target?.focus({ preventScroll: true });
  }, [asked, state]);

  // Code Mode may have been switched off since the row read it, and a refused run still spends the approval, so the
  // click asks again before anything is sent. The line above the buttons then says what is wrong.
  const requireCodeMode = async () => {
    if (readinessState(await readinessQuery.refetch()) !== "ready")
      throw new Error("Code Mode isn't available now, so nothing was sent.");
  };
  const recheckCodeMode = async (button: HTMLButtonElement) => {
    const latest = readinessState(await readinessQuery.refetch());
    // The button leaves once Code Mode is ready (or while a failed check repeats); focus stays in the row.
    const active = document.activeElement;
    if (!active || active === document.body || (latest === "ready" && active === button))
      requestRef.current?.focus({ preventScroll: true });
  };

  const settledLine = outcome ?? (decided ? approvalDecisionMessage(decided) : undefined);
  const shown = !settledLine && approval && action ? { approval, action } : undefined;
  const loading = !settledLine && state === "loading";
  const content = (
    <div ref={rowRef} className="mt-3 space-y-3 empty:hidden">
      {shown ? <InboxRowRequest action={shown.action} headingId={headingId} focusRef={requestRef} /> : null}
      {loading ? <p className="text-sm text-fg-muted">Loading the request…</p> : null}
      {settledLine ? <p className="text-sm text-fg-secondary">{settledLine}</p> : null}
      {notice && !settledLine ? (
        // Not a live region: the page announces the message and moves focus here once.
        <p
          tabIndex={-1}
          data-inbox-decision-notice={notice.takesFocus ? "" : undefined}
          onFocus={() => setNotice({ ...notice, takesFocus: false })}
          className="text-sm text-fg-secondary"
        >
          {notice.message}
        </p>
      ) : null}
      {shown && readiness !== "ready" ? (
        <p className="text-sm text-fg-muted">
          {NOT_READY[readiness]}{" "}
          {readiness !== "checking" ? (
            <button
              type="button"
              className="font-medium text-accent hover:underline"
              onClick={(event) => void recheckCodeMode(event.currentTarget)}
            >
              {readiness === "failed" ? "Try again" : "Check again"}
            </button>
          ) : null}
        </p>
      ) : null}
    </div>
  );
  const decision =
    shown && readiness !== "checking" ? (
      <div
        className="contents"
        onClick={() => {
          // Only a click that started a decision here; opening the danger review starts none.
          const started = currentInboxApprovalAttempt(workspaceId, shown.approval.approvalId);
          if (started && started.token !== attempt?.token) decidingHere.current = true;
        }}
      >
        <ApprovalDecisionBar
          compact
          inline
          inlineDangerReview
          keepAttemptPastExpiry
          labelledBy={headingId}
          item={item}
          approval={shown.approval}
          workspaceId={workspaceId}
          approveLabel={shown.action.kind === "code" ? "Run it" : undefined}
          withholdApprove={readiness !== "ready"}
          prepareApprove={shown.action.kind === "code" ? requireCodeMode : undefined}
          onResolved={(message) => report(message, true)}
          onInvalidated={(message) => report(message ?? CHANGED, false)}
        />
      </div>
    ) : null;
  // The button stays while it loads, so a click on it never drops keyboard focus.
  const waiting = !settledLine && (state === "idle" || (loading && asked));
  return children({
    phase: shown || settledLine ? "shown" : waiting ? "idle" : loading ? "loading" : "review",
    heading: shown?.action.kind === "code" ? codeHeading(shown.action.goal) : undefined,
    content,
    decision,
    showRequest: waiting ? (
      <Button
        size="sm"
        variant="primary"
        loading={loading}
        onClick={() => {
          setAsked(true);
          setRequested(true);
        }}
      >
        Show request
      </Button>
    ) : null,
  });
}
