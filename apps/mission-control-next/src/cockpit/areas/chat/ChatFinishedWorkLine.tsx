import { Fragment } from "react";
import type { ChatThreadTurnRecord } from "@goatcitadel/contracts";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { Hand, TriangleAlert } from "lucide-react";
import { ChatContinueAction } from "./ChatContinueAction";
import { replyStopReason } from "./chat-continue";
import { finishedWorkOf, nameThings, UNSETTLED, type UnsettledState } from "./chat-finished-work";

const STATES = Object.keys(UNSETTLED) as UnsettledState[];

/** Under an ended reply: what is missing, what no result shows and what waits for the person, beside Continue. */
export function ChatFinishedWorkLine({
  turn,
  continueActions,
}: {
  turn: ChatThreadTurnRecord;
  /** Set on the latest reply, where a message can be sent from here. */
  continueActions?: MissionThreadedActiveSessionSurfaceProps;
}) {
  const things = finishedWorkOf(turn)?.things ?? [];
  const states = STATES.filter((state) => things.some((thing) => thing.state === state));
  if (!states.length) return null;
  const Icon = states[0] === "waiting" ? Hand : TriangleAlert;
  return (
    <div className="flex items-center gap-2 border-b border-line-subtle py-2 text-xs text-fg-secondary">
      <Icon aria-hidden="true" className="size-4 shrink-0 text-status-waiting" />
      <p className="min-w-0 flex-1 wrap-anywhere">
        {states.map((state, index) => (
          <Fragment key={state}>
            {index ? ". " : null}
            <span className="font-medium text-fg">{UNSETTLED[state]}:</span>{" "}
            {nameThings(things.filter((thing) => thing.state === state))}
          </Fragment>
        ))}
      </p>
      {/* The card of a reply that ended early offers Continue itself. */}
      {continueActions && !replyStopReason(turn) ? (
        <ChatContinueAction turn={turn} isLatest actions={continueActions} className="shrink-0" />
      ) : null}
    </div>
  );
}
