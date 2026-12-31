import { lazy, Suspense, useCallback, useEffect, useMemo, type ComponentType, type RefObject } from "react";
import type { VirtuosoHandle } from "react-virtuoso";
import type { ChatThreadTurnRecord } from "@goatcitadel/contracts";
import { ChatStickyPrompt } from "./ChatStickyPrompt";
import type { ChatTurnRailProps } from "./ChatTurnRail";
import { turnPromptStart, useTranscriptPosition } from "./use-transcript-position";

/** The rail starts at this many messages; below it the whole conversation fits a glance. */
const TURN_RAIL_MIN_TURNS = 3;

// Scrolling reaches every message without the rail, so a failed load is silent.
const ChatTurnRail = lazy(
  (): Promise<{ default: ComponentType<ChatTurnRailProps> }> =>
    import("./ChatTurnRail").then(
      (module) => ({ default: module.ChatTurnRail }),
      () => ({ default: () => null }),
    ),
);

/**
 * The sticky question bar and the turn rail over the transcript. It owns the scroll-position reads, so scrolling
 * re-renders only this layer and never the turns themselves.
 */
export function ChatTranscriptNavigation({
  scroller,
  turns,
  turnKeys,
  virtuoso,
  onReaderJump,
}: {
  scroller: HTMLElement | null;
  turns: ChatThreadTurnRecord[];
  turnKeys: string[];
  /** Set while the transcript is virtualized, to reach a turn that is not rendered. */
  virtuoso: RefObject<VirtuosoHandle | null>;
  /** Marks the jump as the reader moving, so the transcript stops following new output. */
  onReaderJump: () => void;
}) {
  const position = useTranscriptPosition(scroller, turnKeys);
  const entries = useMemo(
    () => turns.map((turn) => ({ turnId: turn.turnId, promptStart: turnPromptStart(turn) })),
    [turns],
  );
  const jumpToTurn = useCallback(
    (turnId: string, index: number) => {
      if (!scroller) return;
      onReaderJump();
      const article = [...scroller.querySelectorAll<HTMLElement>("article[data-turn-id]")].find(
        (candidate) => candidate.dataset.turnId === turnId,
      );
      if (article) {
        scroller.scrollTop += article.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        return;
      }
      virtuoso.current?.scrollToIndex({ index, align: "start" });
    },
    [scroller, onReaderJump, virtuoso],
  );
  const stickyIndex = position.promptHidden ? turnKeys.indexOf(position.currentTurnId ?? "") : -1;
  const sticky = stickyIndex >= 0 ? entries[stickyIndex] : undefined;
  const stickyShown = Boolean(sticky);
  // While the bar covers the top edge, scrolling a turn into view leaves room for it (styles/chat-display.css).
  useEffect(() => {
    if (!scroller || !stickyShown) return undefined;
    scroller.setAttribute("data-sticky-prompt", "");
    return () => scroller.removeAttribute("data-sticky-prompt");
  }, [scroller, stickyShown]);
  return (
    <>
      {sticky ? (
        <ChatStickyPrompt
          position={stickyIndex + 1}
          promptStart={sticky.promptStart}
          onJump={() => jumpToTurn(sticky.turnId, stickyIndex)}
        />
      ) : null}
      {entries.length >= TURN_RAIL_MIN_TURNS ? (
        <Suspense fallback={null}>
          <ChatTurnRail entries={entries} currentTurnId={position.currentTurnId} onJump={jumpToTurn} />
        </Suspense>
      ) : null}
    </>
  );
}
