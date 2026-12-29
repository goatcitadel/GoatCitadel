import type { ChatTranscriptProps } from "./use-transcript-announcement";
import { createContext, useContext, useEffect, useImperativeHandle, useRef, useState } from "react";
import { plural } from "@goatcitadel/mission-control-shared/content/format";

/** What the transcript is showing a card for: a decision that is waiting for you, or nothing. */
export type WaitingDecision = "approval" | "question" | null;

/** The transcript provides it; a decision card reports itself through it while it is rendered and waiting. */
export const WaitingDecisionContext = createContext<(kind: WaitingDecision) => void>(() => undefined);

export function useReportWaitingDecision(kind: WaitingDecision): void {
  const report = useContext(WaitingDecisionContext);
  useEffect(() => {
    report(kind);
    return () => report(null);
  }, [kind, report]);
}

/** The label names a decision only while its card is shown and waiting; the focus target comes from the same card. */
export function jumpLabel(waiting: WaitingDecision, unread: number): string {
  if (waiting === "approval") return "Jump to the approval waiting for you";
  if (waiting === "question") return "Jump to the question waiting for you";
  return `Jump to latest${unread ? ` · ${plural(unread, "new message")}` : ""}`;
}

/** After the jump the button is gone: focus the waiting decision's card in this transcript, else the composer. */
export function focusAfterJump(
  region: HTMLElement | null,
  composer: HTMLElement | null,
  scroller: HTMLElement | null,
  waiting: WaitingDecision,
): void {
  const card = waiting ? region?.querySelector<HTMLElement>("[data-chat-waiting-decision]") : null;
  if (card) {
    card.focus({ preventScroll: false });
    return;
  }
  if (composer && !(composer as HTMLTextAreaElement).disabled) composer.focus({ preventScroll: true });
  else scroller?.focus({ preventScroll: true });
}

export function useTranscriptJump({
  jumpToLatest,
  scrollRef,
  scopeKey,
  workJump,
  composer,
}: {
  jumpToLatest: () => void;
  scrollRef: React.RefObject<HTMLElement | null>;
  scopeKey: string;
  workJump: ChatTranscriptProps["workJump"];
  composer: ChatTranscriptProps["props"]["composerRef"];
}) {
  const region = useRef<HTMLDivElement>(null);
  const [waiting, setWaiting] = useState<WaitingDecision>(null);
  const mounted = useRef(true);
  // Owned here, not by the button: the jump can make the button unmount before the timer fires.
  const focusTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (focusTimer.current) clearTimeout(focusTimer.current);
    };
  }, [scopeKey]);
  useImperativeHandle(
    workJump,
    () => (target) => {
      jumpToLatest();
      const owner = region.current;
      if (focusTimer.current) clearTimeout(focusTimer.current);
      // The last row can still be virtualized and the mobile sheet can still own focus.
      let attempts = 0;
      const focusTarget = () => {
        if (!owner || owner !== region.current || !mounted.current) return;
        const card = [
          ...owner.querySelectorAll<HTMLElement>(
            "[data-chat-approval-id], [data-chat-browser-id], [data-chat-waiting-decision]",
          ),
        ].find(({ dataset }) =>
          "approvalId" in target
            ? dataset.chatApprovalId === target.approvalId
            : "browserId" in target
              ? dataset.chatBrowserId === target.browserId
              : dataset.chatWaitingDecision !== undefined && !dataset.chatApprovalId,
        );
        if (card && !owner.closest('[aria-hidden="true"]')) {
          card.focus({ preventScroll: true });
          card.scrollIntoView({ block: "nearest" });
        } else if (++attempts < 12) {
          focusTimer.current = setTimeout(focusTarget, 40);
        } else scrollRef.current?.focus({ preventScroll: true });
      };
      focusTimer.current = setTimeout(focusTarget, 0);
    },
    [jumpToLatest, scrollRef],
  );
  const jumpAndFocus = () => {
    jumpToLatest();
    // CH-18: the button unmounts once the reader is at the end, so focus moves on after the jump.
    focusTimer.current = setTimeout(
      () => focusAfterJump(region.current, composer?.current ?? null, scrollRef.current, waiting),
      0,
    );
  };
  return { region, waiting, setWaiting, mounted, jumpAndFocus };
}

/** The jump button. Moving focus afterwards is the transcript's job: this button unmounts when the jump follows output. */
export function JumpToLatestButton({
  waiting,
  unread,
  onJump,
}: {
  waiting: WaitingDecision;
  unread: number;
  onJump: () => void;
}) {
  return (
    <div className="flex shrink-0 justify-end border-t border-line-subtle px-3 py-1">
      <button
        type="button"
        onClick={onJump}
        className="absolute bottom-3 right-3 z-10 rounded-md border border-accent bg-overlay px-3 py-2 text-sm text-accent shadow-overlay"
      >
        {jumpLabel(waiting, unread)}
      </button>
    </div>
  );
}
