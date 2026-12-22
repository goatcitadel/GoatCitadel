import type { OperatorInboxItem } from "@goatcitadel/contracts";
import {
  presentApprovalOutcome,
  presentRiskLevel,
} from "@goatcitadel/mission-control-shared/content/status-vocabulary";
import { Button } from "../../ui/Button";
import { StatusBadge } from "../../ui/StatusBadge";
import { TimeText } from "../../ui/TimeText";
import { approvalExpiryLabel } from "./approval-preview";
import { inboxItemKindLabel, inboxItemTitle, inboxMemorySubject } from "./inbox-presentation";
import { InboxOwnerLink } from "./InboxOwnerLink";
import { canDecideInRow } from "./inbox-row-action";
import { InboxRowDecision, type InboxRowView } from "./InboxRowDecision";
import { InboxSourceContext } from "./InboxSourceContext";
import { hasExpired, useMinuteClock } from "./use-minute-clock";

export function InboxItemCard({
  item,
  workspaceId,
  selected,
  contextOpen,
  loadReview = false,
  onDetails,
  onToggleContext,
  onDecision,
}: {
  item: OperatorInboxItem;
  workspaceId: string;
  selected: boolean;
  contextOpen: boolean;
  /** Read this approval's record on sight, so the row can show and decide it (the first few rows only). */
  loadReview?: boolean;
  onDetails: () => void;
  onToggleContext: () => void;
  /** Reports an in-row decision to the page, which announces it and moves focus once. */
  onDecision?: (message: string, settled: boolean) => void;
}) {
  const now = useMinuteClock(item.expiresAt);
  const expired = hasExpired(item.expiresAt, now);
  const isApproval = item.kind === "approval";
  const layout = (row?: InboxRowView) => {
    const quiet = row?.phase === "shown" || row?.phase === "idle";
    return (
      <article
        data-selected={selected}
        aria-current={selected ? "true" : undefined}
        className="border-b border-line-subtle px-3 py-4 data-[selected=true]:bg-accent/8"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h3 className="text-md font-semibold text-fg">{row?.heading ?? inboxItemTitle(item)}</h3>
            <p className="mt-1 text-xs font-medium text-fg-muted">
              {inboxItemKindLabel(item.kind)} · <TimeText value={item.createdAt} />
              {selected ? <span className="font-semibold text-accent"> · Selected</span> : null}
            </p>
            {/* The exact action below replaces the list's shortened line. */}
            {inboxMemorySubject(item) || row?.phase === "shown" ? null : (
              <p className="mt-1 text-sm text-fg-secondary">{item.summary}</p>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            {expired ? <StatusBadge status={presentApprovalOutcome("expired")} /> : null}
            {item.riskLevel ? <StatusBadge status={presentRiskLevel(item.riskLevel)} /> : null}
          </div>
        </div>
        {item.expiresAt || item.group === "needs_decision" ? (
          <p className="mt-2 text-xs text-fg-muted">
            {approvalExpiryLabel(item.expiresAt, now) ?? "No expiry time was given."}
          </p>
        ) : null}
        {row?.content}
        <div className="mt-3 flex flex-wrap items-center gap-3">
          {row?.showRequest}
          <Button
            size="sm"
            variant={quiet ? "ghost" : isApproval && !expired && row?.phase !== "loading" ? "primary" : "secondary"}
            data-inbox-detail
            onClick={onDetails}
          >
            {isApproval && !expired && !quiet ? "Review request" : "Details"}
          </Button>
          <InboxOwnerLink item={item} workspaceId={workspaceId} />
          {!isApproval && item.source.sessionId ? (
            <Button size="sm" aria-expanded={contextOpen} onClick={onToggleContext}>
              {contextOpen ? "Hide source context" : "Show source context"}
            </Button>
          ) : null}
        </div>
        {!isApproval && contextOpen ? (
          <div className="mt-3">
            <InboxSourceContext item={item} workspaceId={workspaceId} />
          </div>
        ) : null}
      </article>
    );
  };
  if (!onDecision || expired || !canDecideInRow(item)) return layout();
  return (
    <InboxRowDecision item={item} workspaceId={workspaceId} loadReview={loadReview} onDecision={onDecision}>
      {layout}
    </InboxRowDecision>
  );
}
