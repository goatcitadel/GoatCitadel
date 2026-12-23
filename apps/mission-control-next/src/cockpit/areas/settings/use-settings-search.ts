import { useLayoutEffect, useState } from "react";
import { readCockpitLocation } from "../../app/cockpit-back-guard";
import { cockpitHref } from "../../app/cockpit-history";

// Selecting the current address is a navigation no-op. Reveal the mounted setting without
// manufacturing a history entry, a leave review or a remount of its unsaved controls.
const currentSetting = new EventTarget();

export function openPaletteDestination(href: string, navigate: (path: string) => void) {
  const { pathname, search, hash } = readCockpitLocation();
  if (href.startsWith("/settings/") && cockpitHref(pathname + search + hash) === cockpitHref(href)) {
    currentSetting.dispatchEvent(new Event("reveal"));
  } else navigate(href);
}

/** Scrolls to a setting on the page that is already open, opening the closed group that holds it. */
export function revealSetting(anchor: string): number {
  return requestAnimationFrame(() => {
    const setting = document.getElementById(anchor);
    const group = setting?.closest("details");
    if (group) group.open = true;
    setting?.scrollIntoView?.({ block: "start" });
  });
}

/** `reveals`: the anchor names a control within a tab. A tab's own address opens it with the tabs still in view. */
export function useSettingsSearch(pathname: string, search: string, anchor: string, reveals: boolean) {
  const [query, setQuery] = useState("");
  useLayoutEffect(() => {
    setQuery("");
    let frame: number | undefined;
    const reveal = () => {
      setQuery("");
      if (frame !== undefined) cancelAnimationFrame(frame);
      if (reveals) frame = revealSetting(anchor);
    };
    currentSetting.addEventListener("reveal", reveal);
    return () => {
      currentSetting.removeEventListener("reveal", reveal);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [pathname, search, anchor, reveals]);
  return [query, setQuery] as const;
}
