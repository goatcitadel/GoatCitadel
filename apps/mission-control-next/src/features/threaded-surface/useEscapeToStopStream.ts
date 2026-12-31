import { useEffect, useLayoutEffect, useRef } from "react";

/**
 * Wires a document-level, bubble-phase (non-capture) Escape shortcut that stops the
 * active streaming turn — the keyboard mirror of the rail's Stop control and the
 * composer's "Stop turn" button.
 *
 * Deliberately non-capture: ThreadedSurfacePage.tsx registers its own Escape handlers
 * in the CAPTURE phase for dismissing the session-rail drawer and the context/utility
 * dock (see the two `addEventListener("keydown", handler, { capture: true })` calls
 * there). Capture-phase listeners always run before bubble-phase ones (capture always
 * precedes bubble, independent of registration order), and, in this codebase, always
 * call `event.preventDefault()` when they act. Skipping here whenever
 * `event.defaultPrevented` is already true means an open rail drawer or context dock
 * always wins Escape first; this hook only fires when neither of those capture-phase
 * handlers claimed the key first.
 *
 * Other bubble-phase claimants (e.g. the right-panel/workbench "more" menus) are a
 * different story: they register on the SAME phase as this hook, and same-phase
 * listeners on one node fire strictly in registration order — `stopPropagation()`
 * does not suppress sibling listeners on that node, only later propagation to other
 * nodes. So whichever of "menu opens" or "stream starts" happens second registers
 * second, and a synchronous decision here would only be correct for one of the two
 * orderings (see the ordering regression this hook's history references). The fix is
 * to not decide synchronously at all: schedule a task that re-reads
 * `event.defaultPrevented` on the same event object after the FULL dispatch (every
 * phase, every listener on every node) has finished. A microtask is too early: for a
 * real key press the browser runs microtasks between two listeners of one dispatch.
 * `defaultPrevented` reflects the final state of the event regardless of which
 * listener ran first, so checking it after dispatch makes the outcome
 * ordering-independent. Because the task runs later (possibly after a re-render or
 * unmount), the enabled/onStop closed over here can go stale by the time it fires;
 * `latestRef` carries the most recently committed values so the task always acts on
 * live state, and re-checks `enabled` before calling `onStop`.
 *
 * `ownsEscape` names elements whose Escape is their own even though they never call
 * preventDefault. It is asked in the capture phase, before any listener can close such an
 * element (an open tooltip) and take it off the page. A repeated keydown is ignored: the first press of a held key may have
 * closed a menu or dialog, and the rest of that hold must not go on to stop the reply.
 */
export function useEscapeToStopStream(input: {
  enabled: boolean;
  onStop: () => void;
  ownsEscape?: (target: Element) => boolean;
}): void {
  const { enabled, onStop, ownsEscape } = input;

  const latestRef = useRef({ enabled, onStop, ownsEscape });
  useLayoutEffect(() => {
    latestRef.current = { enabled, onStop, ownsEscape };
  });

  useEffect(() => {
    if (!enabled || typeof document === "undefined" || typeof document.addEventListener !== "function") {
      return undefined;
    }

    const eventTarget = document;
    let torndown = false;
    let ownedPress: KeyboardEvent | null = null;

    const noteOwner = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const target = event.target as { closest?: unknown } | null;
      ownedPress = target?.closest && latestRef.current.ownsEscape?.(event.target as Element) ? event : null;
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") {
        return;
      }
      if (event.defaultPrevented || event.isComposing || event.repeat) {
        return;
      }
      const target = event.target as { closest?: (selector: string) => Element | null } | null;
      if (target?.closest?.('[role="dialog"]')) {
        return;
      }
      if (ownedPress === event) {
        return;
      }
      // Do not act (and do not preventDefault) yet: some other bubble-phase listener
      // on this same dispatch — registered before OR after this one — may still claim
      // the event. Defer to a new task so every listener has had its turn before we
      // look at `event.defaultPrevented`. (No point calling preventDefault ourselves
      // here anymore either: dispatch is over by the time we'd act, so it couldn't
      // suppress anything downstream — see the task body below.)
      setTimeout(() => {
        if (torndown || event.defaultPrevented) {
          return;
        }
        const latest = latestRef.current;
        if (!latest.enabled) {
          return;
        }
        latest.onStop();
      }, 0);
    };

    eventTarget.addEventListener("keydown", handleKeyDown);
    eventTarget.addEventListener("keydown", noteOwner, { capture: true });
    return () => {
      torndown = true;
      eventTarget.removeEventListener("keydown", handleKeyDown);
      eventTarget.removeEventListener("keydown", noteOwner, { capture: true });
    };
    // Not on `onStop`: a re-render between the press and the decision must not drop the press.
  }, [enabled]);
}
