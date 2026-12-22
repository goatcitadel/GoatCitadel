import { useOperatorInbox } from "../../data/use-operator-inbox";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { inboxCountIsExact, inboxMatchesWorkspace } from "../inbox/inbox-presentation";
import { openDecisionCount } from "../inbox/inbox-triage";
import { useMinuteClock } from "../inbox/use-minute-clock";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { plural } from "@goatcitadel/mission-control-shared/content/format";

/** Points to the Inbox, which owns every decision; Work shows only how many are waiting there. */
export function WorkWaitingDecisions({ workspaceId }: { workspaceId: string }) {
  const inbox = useOperatorInbox(workspaceId);
  const projection = !inbox.isError && inboxMatchesWorkspace(inbox.data, workspaceId) ? inbox.data : undefined;
  // The shared expiry clock re-renders at the earliest upcoming deadline, so a decision leaves the count when it
  // expires rather than at the next Inbox read.
  const nextDeadline = projection?.items
    .map((item) => item.expiresAt)
    .filter((at): at is string => Boolean(at) && Date.parse(at!) > Date.now())
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  const now = useMinuteClock(nextDeadline);
  const count = projection ? openDecisionCount(projection, now) : 0;
  // A snapshot for another workspace is not counted, so nothing is known to be checked here.
  const exact = projection ? inboxCountIsExact(projection, projection.counts.needs_decision.complete) : false;
  if (projection && exact && count === 0) return null;

  const openInbox = (
    <NativeOwnerLink
      href="/inbox"
      scope={[workspaceId, "waiting-decisions"]}
      className="inline-flex min-h-8 items-center max-sm:min-h-11"
    >
      Open Inbox
    </NativeOwnerLink>
  );
  return (
    <section className="grid gap-1 text-sm text-fg-muted" aria-label="Decisions waiting">
      {inbox.isError ? (
        <p role="alert" className="text-status-failed">
          Decisions unavailable: {describeApiError(inbox.error).summary}
        </p>
      ) : !inbox.data ? (
        <p role="status">Checking current decisions…</p>
      ) : null}
      {count > 0 ? (
        <div className="flex flex-wrap items-center gap-x-3">
          <p className="text-fg">{`${exact ? "" : "At least "}${plural(count, "decision")} waiting`}</p>
          {openInbox}
        </div>
      ) : null}
      {inbox.data && !inbox.isError && !exact ? (
        <div className="flex flex-wrap items-center gap-x-3">
          <p className="text-xs">Some decisions couldn&apos;t be checked, so a decision may still be waiting.</p>
          {count > 0 ? null : openInbox}
        </div>
      ) : null}
    </section>
  );
}
