import { RESPONSIVE_QUERIES } from "@goatcitadel/mission-control-shared/hooks/responsive-breakpoints";
import type { ChatThreadTurnRecord } from "@goatcitadel/contracts";
import { canRetryTurn } from "@goatcitadel/mission-control-shared/components/chat/chat-display-helpers";
import { useMediaQuery } from "@goatcitadel/mission-control-shared/hooks/useMediaQuery";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { Check, MoreHorizontal } from "lucide-react";
import { useRef, useState } from "react";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../../ui/Menu";
import { ChatRetryConfirmDialog, countEffectfulTools } from "./ChatRetryConfirmDialog";

export type TurnActionHandlers = Pick<
  MissionThreadedActiveSessionSurfaceProps,
  | "onRetryTurn"
  | "onStartNewThreadFromTurn"
  | "onSwitchBranch"
  | "onEditTurn"
  | "onOpenRunDetails"
  | "onCreateGeneratedArtifact"
> & {
  /** Opens Save as skill for this answer. Set only when the answer can become a skill. */
  onSaveAsSkill?: () => void;
};

const INLINE = "inline-flex min-h-8 items-center px-1 text-fg-secondary hover:text-fg hover:underline";
const PHONE =
  "inline-flex min-h-11 items-center rounded-md px-2 text-sm font-medium text-fg-secondary hover:bg-sunken hover:text-fg";

/**
 * Turn actions. On a phone, Retry and Copy stay as 44 px buttons and the rest move into a
 * "More" menu; wider screens use the same compressed action menu.
 */
export function ChatTurnActions({
  turn,
  actions,
  streaming,
  readOnly,
  resendBlocked = false,
  hasAnswer,
  copied = false,
  onCopy,
}: {
  turn: ChatThreadTurnRecord;
  actions: TurnActionHandlers;
  streaming: boolean;
  readOnly: boolean;
  /**
   * No Retry and no Edit and resend: the message arrived through a channel (they would speak for someone else), or the
   * turn is in a channel conversation (they would send the words through the channel again).
   */
  resendBlocked?: boolean;
  hasAnswer: boolean;
  /** The answer was just copied; the button briefly reads "Copied". */
  copied?: boolean;
  onCopy: () => void;
}) {
  const phone = useMediaQuery(RESPONSIVE_QUERIES.phone);
  const [confirmRetry, setConfirmRetry] = useState(false);
  // Choosing Save as skill hands focus to the block it opens, so the menu must not give it back to its trigger.
  const handedFocusOn = useRef(false);
  const canRetry = canRetryTurn(turn) && !streaming && !readOnly && !resendBlocked;
  // A tool that can change things again on retry is confirmed first.
  const effectfulTools = countEffectfulTools(turn);
  const retry = () => actions.onRetryTurn(turn.turnId);
  const canBranch = !streaming && !readOnly;
  const canSave = Boolean(turn.assistantMessage) && turn.trace.status !== "failed" && !readOnly;
  const siblings = turn.branch.siblingTurnIds ?? [];
  const copyLabel = streaming ? "Copy answer so far" : "Copy answer";
  const saveAsSkill = () => {
    handedFocusOn.current = true;
    actions.onSaveAsSkill?.();
  };
  const secondary = [
    canBranch
      ? { label: "New conversation from here", run: () => actions.onStartNewThreadFromTurn(turn.turnId) }
      : null,
    canBranch && !resendBlocked
      ? { label: "Edit your message and resend", run: () => actions.onEditTurn(turn.turnId) }
      : null,
    { label: "Run details", run: () => actions.onOpenRunDetails(turn.turnId) },
    canSave ? { label: "Save answer", run: () => actions.onCreateGeneratedArtifact(turn.turnId) } : null,
    actions.onSaveAsSkill ? { label: "Save as skill…", run: saveAsSkill } : null,
  ].filter((item): item is { label: string; run: () => void } => Boolean(item));

  return (
    <div className={`flex flex-wrap items-center ${phone ? "gap-2" : "gap-x-2 gap-y-1"}`}>
      {canRetry ? (
        <button
          type="button"
          onClick={() => (effectfulTools ? setConfirmRetry(true) : retry())}
          className={phone ? PHONE : `${INLINE} font-medium`}
        >
          Retry
        </button>
      ) : null}
      {effectfulTools ? (
        <ChatRetryConfirmDialog
          effectfulTools={effectfulTools}
          open={confirmRetry && canRetry}
          onOpenChange={setConfirmRetry}
          onConfirm={() => {
            setConfirmRetry(false);
            // Retry eligibility can change while the dialog is open; never dispatch a stale retry.
            if (canRetry) retry();
          }}
        />
      ) : null}
      {hasAnswer ? (
        <button type="button" onClick={onCopy} className={phone ? PHONE : INLINE}>
          {copied ? (
            <>
              <Check aria-hidden="true" className="size-4" />
              <span className="ml-1">Copied</span>
            </>
          ) : (
            copyLabel
          )}
        </button>
      ) : null}
      {secondary.length ? (
        <Menu scopeKey={JSON.stringify([turn.trace.sessionId, turn.turnId])}>
          <MenuTrigger aria-label="More message actions" className={phone ? PHONE : INLINE}>
            <MoreHorizontal aria-hidden="true" className="size-4" />
            <span className="ml-1">More</span>
          </MenuTrigger>
          <MenuContent
            align="start"
            onCloseAutoFocus={(event) => {
              if (!handedFocusOn.current) return;
              handedFocusOn.current = false;
              event.preventDefault();
            }}
          >
            {secondary.map((item) => (
              <MenuItem key={item.label} className="min-h-11" onSelect={item.run}>
                {item.label}
              </MenuItem>
            ))}
          </MenuContent>
        </Menu>
      ) : null}
      {siblings.length > 1 ? (
        <span className="flex items-center gap-1 text-fg-muted">
          Version {turn.branch.activeSiblingIndex + 1} of {turn.branch.siblingCount}
          {siblings.map((siblingId, index) => (
            <button
              key={siblingId}
              type="button"
              disabled={siblingId === turn.turnId}
              aria-current={siblingId === turn.turnId ? "true" : undefined}
              onClick={() => actions.onSwitchBranch(siblingId)}
              aria-label={`Switch to version ${index + 1}`}
              className={`inline-flex items-center justify-center rounded-sm border border-line-control text-accent disabled:text-fg-muted ${phone ? "min-h-11 min-w-11" : "min-h-8 min-w-8"}`}
            >
              {index + 1}
            </button>
          ))}
        </span>
      ) : null}
    </div>
  );
}
