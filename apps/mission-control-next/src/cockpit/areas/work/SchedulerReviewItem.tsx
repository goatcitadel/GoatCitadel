import { useState, type ReactNode } from "react";
import type { CronReviewItem, DurableRunStatus } from "@goatcitadel/contracts";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { presentRunStatus } from "@goatcitadel/mission-control-shared/content/status-vocabulary";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { StatusBadge } from "../../ui/StatusBadge";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
import { TimeText } from "../../ui/TimeText";
import {
  REVIEW_CHILD_STATE_FALLBACK,
  REVIEW_SEVERITY_LABELS,
  SCHEDULER_REVIEW_STATUSES,
  presentFrom,
  presentReviewRetry,
  presentRunFailure,
  reviewProfileLabel,
  reviewTriggerLabel,
} from "./work-vocabulary";

export type ReviewAction = "retry" | "dismiss";

export const needsReview = ({ status }: CronReviewItem): boolean => status === "open" || status === "retrying";

function summaryString(summary: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = summary[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

const FOUND_COUNTS = [
  ["outdatedDependencyCount", "outdated dependency", "outdated dependencies"],
  ["changedSkillSourceCount", "changed skill source", "changed skill sources"],
  ["warningCount", "warning", "warnings"],
] as const;

/** What there is to look at. A run nobody can confirm records codes for the log, so those stay in technical details. */
function reviewFinding(summary: Record<string, unknown>): string | undefined {
  if (summary.trigger === "run_unconfirmed") return "It isn't known whether this run finished.";
  const text = summaryString(summary, "message", "warning", "profileWarning", "summary");
  if (text) return presentRunFailure(text);
  const counts = FOUND_COUNTS.flatMap(([key, one, many]) => {
    const count = summary[key];
    return typeof count === "number" && count > 0 ? [plural(count, one, many)] : [];
  });
  return counts.length ? `Found ${new Intl.ListFormat("en").format(counts)}.` : undefined;
}

const WAITING = "It is waiting. Open it to see what it needs.";

/** What came of the last retry or dismissal, for the line that announces it. */
export function reviewOutcome(item: CronReviewItem): string {
  if (item.status === "ignored") return "Dismissed.";
  if (item.status === "retrying") return `Running again now.${item.lastRetry?.waiting ? ` ${WAITING}` : ""}`;
  const retry = item.lastRetry ? presentReviewRetry(item.lastRetry) : "";
  return item.status === "resolved" ? `${retry} This item is resolved.`.trim() : retry;
}

const Line = ({ children }: { children: ReactNode }) => (
  <p className="whitespace-pre-line text-fg-secondary">{children}</p>
);

/**
 * One flagged run in plain words. Trigger and profile posture are open strings from the scheduler: each known value
 * has a label, an unknown one reads as Other and its raw value goes to technical details with the job, run and
 * turn ids.
 */
export function SchedulerReviewItem({
  item,
  scheduleName,
  problem,
  acting,
  onAct,
  onFocusRow,
}: {
  item: CronReviewItem;
  scheduleName?: string;
  /** Why the last click here led to nothing. */
  problem?: string;
  /** The change this page is waiting for. Its button stays, busy, whatever the queue says in the meantime. */
  acting?: ReviewAction;
  onAct?: (action: ReviewAction) => void;
  /** The keyboard moved into this row, or into the question it asks. */
  onFocusRow?: (row: HTMLElement) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const summary = item.summary ?? {};
  const trigger = summaryString(summary, "trigger");
  const childRunId = summaryString(summary, "childDurableRunId", "durableRunId");
  const childStatus = summaryString(summary, "childDurableStatus");
  const childTurnId = summaryString(summary, "childTurnId", "turnId");
  const posture = summaryString(summary, "profilePosture");
  const finding = reviewFinding(summary);
  const recorded = summaryString(summary, "reason", "message");
  const childLabel = childStatus
    ? ((presentRunStatus(childStatus as DurableRunStatus) as ReturnType<typeof presentRunStatus> | undefined)?.label ??
      REVIEW_CHILD_STATE_FALLBACK)
    : "Accepted";
  const { lastRetry } = item;
  const retryRunId = lastRetry?.childDurableRunId;
  const named = scheduleName ?? "scheduled job";
  // Nobody can say how far the earlier run got, so running the schedule again may do some of its work twice.
  const mayRepeat = item.holdsSchedule || trigger === "run_unconfirmed" || lastRetry?.outcome === "unconfirmed";
  const canRetry = item.status === "open" && !item.retryBlocked && !acting;
  const act = (action: ReviewAction) => {
    if (action === "retry" && mayRepeat) setConfirming(true);
    else onAct?.(action);
  };
  const actionButton = (action: ReviewAction, label: string, loadingLabel: string) => (
    <Button
      size="sm"
      // Busy rather than disabled while it works, so the keyboard keeps its place.
      loading={acting === action}
      loadingLabel={loadingLabel}
      disabled={acting !== undefined && acting !== action}
      aria-label={acting === action ? undefined : `${label} ${named}`}
      onClick={() => act(action)}
    >
      {label}
    </Button>
  );
  return (
    <li
      tabIndex={onAct ? -1 : undefined}
      className="grid min-w-0 gap-1 py-3 text-sm wrap-anywhere"
      onFocus={({ currentTarget }) => onFocusRow?.(currentTarget)}
    >
      <strong className="text-fg">
        {scheduleName ?? "A scheduled job"}
        {trigger ? ` · ${reviewTriggerLabel(trigger)}` : ""}
      </strong>
      <span className="flex flex-wrap items-center gap-2 text-fg-secondary">
        {needsReview(item) ? `${REVIEW_SEVERITY_LABELS[item.severity] ?? "Unknown"} severity · ` : ""}
        <TimeText value={item.updatedAt} prefix="Updated" />
        <StatusBadge status={presentFrom(SCHEDULER_REVIEW_STATUSES, item.status)} />
      </span>
      {finding ? <Line>{finding}</Line> : null}
      {childRunId ? <Line>Child run: {childLabel}.</Line> : null}
      {posture ? <Line>Profile: {reviewProfileLabel(posture)}.</Line> : null}
      {lastRetry?.outcome ? (
        <Line>
          Retried <TimeText value={lastRetry.settledAt ?? lastRetry.startedAt} />. {presentReviewRetry(lastRetry)}
        </Line>
      ) : null}
      {item.status === "retrying" && !acting ? (
        <Line>
          Running again, started <TimeText value={lastRetry?.startedAt} />. {lastRetry?.waiting ? `${WAITING} ` : ""}
          {retryRunId ? (
            <NativeOwnerLink
              href={`/work/runs/${encodeURIComponent(retryRunId)}`}
              scope={retryRunId}
              aria-label={`Open run of ${named}`}
              className="font-medium underline"
            >
              Open run
            </NativeOwnerLink>
          ) : null}
        </Line>
      ) : null}
      {item.holdsSchedule ? <Line>The schedule is on hold until you retry or dismiss this.</Line> : null}
      {item.retryBlocked && !acting ? <Line>{item.retryBlocked}</Line> : null}
      {problem && problem !== item.retryBlocked ? <p className="text-status-failed">{problem}</p> : null}
      {onAct && (item.status === "open" || acting) ? (
        <div className="mt-1 flex flex-wrap gap-2">
          {item.retryBlocked && acting !== "retry" ? null : actionButton("retry", "Retry", "Retrying…")}
          {actionButton("dismiss", "Dismiss", "Dismissing…")}
        </div>
      ) : null}
      {onAct && mayRepeat ? (
        <Dialog
          // The queue can change while this is open: a retry that can't work any more is never sent.
          open={confirming && canRetry}
          onOpenChange={setConfirming}
          title={`Run ${scheduleName ?? "this schedule"} again?`}
        >
          <p className="mb-3 text-sm text-fg-secondary">
            It isn't known whether the earlier run finished. Running it again starts over, so anything it already did,
            such as sending a message, can happen twice.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="primary"
              onClick={() => {
                setConfirming(false);
                if (canRetry) onAct("retry");
              }}
            >
              Run it again
            </Button>
            <Button onClick={() => setConfirming(false)}>Cancel</Button>
          </div>
        </Dialog>
      ) : null}
      <TechnicalDetails>
        <ul className="grid gap-1 font-mono text-xs">
          <li>Job: {item.jobId}</li>
          <li>Scheduler run: {item.runId}</li>
          {childRunId ? <li>Child run: {childRunId}</li> : null}
          {childTurnId ? <li>Child turn: {childTurnId}</li> : null}
          {trigger ? <li>Trigger: {trigger}</li> : null}
          {posture ? <li>Profile: {posture}</li> : null}
          {childStatus ? <li>Child state: {childStatus}</li> : null}
          {recorded && recorded !== finding ? <li>Recorded: {recorded}</li> : null}
          {lastRetry ? <li>Run before the retry: {lastRetry.previousRunId}</li> : null}
          {lastRetry?.startedBy ? <li>Retried by: {lastRetry.startedBy}</li> : null}
          {item.dismissedBy ? <li>Dismissed by: {item.dismissedBy}</li> : null}
        </ul>
      </TechnicalDetails>
    </li>
  );
}
