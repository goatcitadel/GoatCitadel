import type { ChatThreadTurnRecord } from "@goatcitadel/contracts";
import { useEffect, useState } from "react";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { Button } from "../../ui/Button";
import { canContinueTurn, continueMessage, continueSendDecision } from "./chat-continue";

/**
 * "Continue" under a reply that the user, their own limit or a full model context stopped, or that left something it was
 * asked for open. It puts the continuation in the composer and sends it through the normal send handler once the
 * composer holds it, so blocked states and approvals apply exactly as for a typed message.
 */
export function ChatContinueAction({
  turn,
  isLatest,
  actions,
  className = "mt-2",
}: {
  turn: ChatThreadTurnRecord;
  isLatest: boolean;
  actions: MissionThreadedActiveSessionSurfaceProps;
  className?: string;
}) {
  const [pending, setPending] = useState(false);
  const message = continueMessage(turn);
  const holdsMessage = actions.draft === message;
  useEffect(() => {
    if (!pending || !holdsMessage) return;
    setPending(false);
    if (continueSendDecision(actions) === "send") actions.onSend();
  }, [pending, holdsMessage, actions]);
  if (!pending && !canContinueTurn(turn, isLatest, actions)) return null;
  return (
    <Button
      size="sm"
      className={`${className} h-8 max-sm:h-11`}
      onClick={() => {
        setPending(true);
        actions.onDraftChange(message);
      }}
    >
      Continue
    </Button>
  );
}
