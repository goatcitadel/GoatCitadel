import { useEscapeToStopStream } from "../../../features/threaded-surface/useEscapeToStopStream";
import { ESCAPE_OWNERS, INSPECTOR_SURFACE } from "../../app/escape-owners";
import type { ComposerProps } from "./ChatTextComposer.types";

/** Fields, menus, the inspector, and a question or approval waiting for an answer keep Escape for themselves. */
const KEEPS_ESCAPE = `${ESCAPE_OWNERS}, ${INSPECTOR_SURFACE}, [data-chat-waiting-decision]`;

/**
 * Escape stops the running reply. The message box hands the key on once it has nothing of its own to close, and an open
 * tooltip takes one press to close first. Loaded only while a reply runs, to keep it out of the first page load.
 */
export default function EscapeToStopResponse({
  hasActiveStream,
  isStopPending,
  onStopActiveTurn,
  composerRef,
}: Pick<ComposerProps, "hasActiveStream" | "isStopPending" | "onStopActiveTurn" | "composerRef">): null {
  useEscapeToStopStream({
    enabled: hasActiveStream && !isStopPending,
    onStop: onStopActiveTurn,
    ownsEscape: (target) =>
      document.querySelector('[role="tooltip"]') !== null ||
      (target !== composerRef.current && target.closest(KEEPS_ESCAPE) !== null),
  });
  return null;
}
