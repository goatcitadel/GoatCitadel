import { useLayoutEffect } from "react";

/** On phones the keyboard can shrink only the visual viewport. Ignore pinch zoom and browser chrome. */
export function useKeyboardViewport() {
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement;
    const clear = () => {
      root.style.removeProperty("--cockpit-visible-height");
      root.style.removeProperty("--cockpit-visible-top");
    };
    const update = () => {
      const field = document.activeElement;
      if (
        viewport.scale !== 1 ||
        window.innerHeight - viewport.height < 96 ||
        !(
          field instanceof HTMLTextAreaElement ||
          field instanceof HTMLInputElement ||
          (field instanceof HTMLElement && field.isContentEditable)
        )
      ) {
        clear();
        return;
      }
      root.style.setProperty("--cockpit-visible-height", Math.round(viewport.height) + "px");
      root.style.setProperty("--cockpit-visible-top", Math.round(viewport.offsetTop) + "px");
    };
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    document.addEventListener("focusin", update);
    document.addEventListener("focusout", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
      document.removeEventListener("focusin", update);
      document.removeEventListener("focusout", update);
      clear();
    };
  }, []);
}
