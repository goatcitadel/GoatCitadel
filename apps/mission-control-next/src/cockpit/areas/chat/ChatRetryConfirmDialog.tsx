import type { ChatThreadTurnRecord } from "@goatcitadel/contracts";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { mayChangeThingsOnRetry } from "./chat-tool-run-summary";

/**
 * How many of an answer's tools a retry may run again with effect. Only a tool recorded as a read, or known to explore
 * with nothing recorded, retries without asking.
 */
export function countEffectfulTools(turn: Pick<ChatThreadTurnRecord, "toolRuns">): number {
  return (turn.toolRuns ?? []).filter(mayChangeThingsOnRetry).length;
}

/** Asks before an answer whose tools may have changed things is retried, now or later. */
export function ChatRetryConfirmDialog({
  effectfulTools,
  open,
  onOpenChange,
  onConfirm,
}: {
  effectfulTools: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Retry this answer?">
      <p className="mb-3 text-sm text-fg-secondary">
        {effectfulTools === 1
          ? "1 tool in this answer may change things outside the chat."
          : `${effectfulTools} tools in this answer may change things outside the chat.`}{" "}
        Retrying may run them again. Approvals still apply.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" onClick={onConfirm}>
          Retry answer
        </Button>
        <Button onClick={() => onOpenChange(false)}>Cancel</Button>
      </div>
    </Dialog>
  );
}
