import { useEffect, useRef, type FocusEvent } from "react";
import { restoreFocus } from "../../../../ui/focus-return";

const CONTROL = "button:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href]";

/**
 * Keeps the keyboard's place when the control that had it goes away, such as a button that gives way to the form it
 * opens: focus goes to the first control of what is there instead. Spread the result on the element around it all.
 */
export function useKeptFocus() {
  const region = useRef<HTMLDivElement>(null);
  /** The control that has focus, then everything around it, from the inside out. */
  const place = useRef<HTMLElement[]>([]);
  useEffect(() => {
    if (!region.current) return undefined;
    const observer = new MutationObserver(() => {
      const [control, ...around] = place.current;
      if (!control || (document.activeElement && document.activeElement !== document.body)) return;
      // Moving a row takes focus from it too.
      if (control.isConnected) return control.focus({ preventScroll: true });
      place.current = [];
      const nearest = around.find((part) => part.isConnected && part.querySelector(CONTROL));
      if (nearest) restoreFocus(null, nearest);
    });
    observer.observe(region.current, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);
  return {
    ref: region,
    onFocus: ({ target }: FocusEvent<HTMLElement>) => {
      place.current = [target];
      for (let part = target.parentElement; part && region.current?.contains(part); part = part.parentElement) {
        place.current.push(part);
      }
    },
    // When another window comes to the front, this page keeps its place for the way back.
    onBlur: ({ target }: FocusEvent<HTMLElement>) => {
      if (document.activeElement !== target) place.current = [];
    },
  };
}
