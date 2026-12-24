import { useEffect, useRef, useState, type RefObject } from "react";

/** How far a page scrolls before its header may shrink to the title row. */
export const COLLAPSE_AFTER_PX = 80;
/** Smaller movements are jitter, not a change of direction. */
const DIRECTION_PX = 6;

/**
 * Whether the phone header shows only its title row: after 80 px of scrolling down, until the page scrolls up again.
 * `controls` is the part that hides; while keyboard focus is in it, it stays. The scroller is the shell's main region.
 */
export function useHeaderCollapse(controls: RefObject<HTMLElement | null>, enabled: boolean): [boolean, () => void] {
  const [collapsed, setCollapsed] = useState(false);
  const last = useRef(0);
  useEffect(() => {
    const scroller = controls.current?.closest<HTMLElement>("#main-content");
    if (!enabled || !scroller) return undefined;
    last.current = scroller.scrollTop;
    const onScroll = () => {
      const top = scroller.scrollTop;
      if (top <= COLLAPSE_AFTER_PX) {
        last.current = top;
        setCollapsed(false);
        return;
      }
      if (Math.abs(top - last.current) < DIRECTION_PX) return;
      const down = top > last.current;
      last.current = top;
      setCollapsed(down && !controls.current?.querySelector(":focus-visible"));
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      setCollapsed(false);
    };
  }, [controls, enabled]);
  return [collapsed, () => setCollapsed(false)];
}
