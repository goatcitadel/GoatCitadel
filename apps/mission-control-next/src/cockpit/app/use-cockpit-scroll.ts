import { useLayoutEffect, useRef } from "react";
import { COCKPIT_LOCATION_EVENT, readCockpitLocation, samePage } from "./cockpit-back-guard";

// App-session view state only. Key includes installation, caller, scope and exact URL.
// How long a started navigation may take to replace this page before the page is taken to be staying.
const NAVIGATION_WAIT_MS = 600;
const positions = new Map<string, number>();
export function useCockpitScroll(key: string) {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const target = positions.get(key) ?? 0;
    const anchor = readCockpitLocation().hash.slice(1);
    let frame: number | undefined;
    let restoring = true;
    // Set once navigation starts: the next page may clamp this shared scroller before React swaps it in.
    let leaving = false;
    const restore = () => {
      if (!restoring) return;
      // An opted-in deep link takes precedence over the old page offset. Controls and the
      // sections above them can arrive in separate commits, including after the tab moves.
      const control = anchor ? document.getElementById(anchor) : null;
      if (
        control &&
        element.contains(control) &&
        control.closest<HTMLElement>("[data-cockpit-scroll-target]")?.dataset.cockpitScrollTarget === anchor
      ) {
        if (frame !== undefined) cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => {
          if (restoring && !leaving && element.contains(control)) control.scrollIntoView?.({ block: "start" });
        });
      } else element.scrollTop = target;
    };
    restore();
    // Lazy area content may arrive after the first layout. Stop restoring on operator input.
    const observer = new MutationObserver(restore);
    observer.observe(element, {
      childList: true,
      subtree: true,
      ...(anchor ? { attributeFilter: ["data-cockpit-scroll-target"] } : {}),
    });
    const interact = () => {
      leaving = false;
      restoring = false;
      if (frame !== undefined) cancelAnimationFrame(frame);
      observer.disconnect();
    };
    const remember = () => {
      if (leaving) return;
      if (!restoring || element.scrollTop === target) positions.set(key, element.scrollTop);
    };
    // Both fire before React renders the next page, so this is the last honest position of this one (U-GL-049).
    // A navigation that never happens (a swallowed Back, a sheet that closes) leaves the address where this page is,
    // so once the wait below ends with the address back here the page counts as current again and keeps saving its
    // position. An address that moved is a real navigation, however slow its page is to arrive (a lazy route chunk):
    // the flag then stays until the cleanup that comes with the new key.
    const home = window.location.href;
    let stay: ReturnType<typeof setTimeout> | undefined;
    const leave = () => {
      remember();
      leaving = true;
      clearTimeout(stay);
      stay = setTimeout(() => {
        if (samePage(home, window.location.href)) leaving = false;
      }, NAVIGATION_WAIT_MS);
    };
    window.addEventListener(COCKPIT_LOCATION_EVENT, leave);
    window.addEventListener("popstate", leave);
    element.addEventListener("wheel", interact, { passive: true });
    element.addEventListener("touchstart", interact, { passive: true });
    element.addEventListener("pointerdown", interact);
    element.addEventListener("keydown", interact);
    element.addEventListener("scroll", remember, { passive: true });
    return () => {
      clearTimeout(stay);
      if (frame !== undefined) cancelAnimationFrame(frame);
      observer.disconnect();
      element.removeEventListener("wheel", interact);
      element.removeEventListener("touchstart", interact);
      element.removeEventListener("pointerdown", interact);
      element.removeEventListener("keydown", interact);
      element.removeEventListener("scroll", remember);
      window.removeEventListener(COCKPIT_LOCATION_EVENT, leave);
      window.removeEventListener("popstate", leave);
    };
  }, [key]);
  return ref;
}
