import { createContext, useContext, useEffect, useLayoutEffect, useRef } from "react";
import { registerCockpitSheetBack } from "../app/cockpit-back-guard";
import type { SheetProps } from "./sheet-owner-types";

/** The opening gesture owns one history entry, even when the sheet module is still in flight. */
export const DeferredSheetTrigger = createContext<{
  onOpenChange: SheetProps["onOpenChange"];
  controls: ReturnType<typeof useOwnSheetTrigger>;
} | null>(null);

export function useSheetTrigger(
  open: boolean,
  onOpenChange: SheetProps["onOpenChange"],
  onCloseAutoFocus: SheetProps["onCloseAutoFocus"],
) {
  const deferred = useContext(DeferredSheetTrigger);
  const inherited = deferred?.onOpenChange === onOpenChange ? deferred.controls : undefined;
  const own = useOwnSheetTrigger(open && !inherited, onOpenChange, onCloseAutoFocus);
  return inherited ?? own;
}

export function useOwnSheetTrigger(
  open: boolean,
  onOpenChange: SheetProps["onOpenChange"],
  onCloseAutoFocus: SheetProps["onCloseAutoFocus"],
) {
  const close = useRef(onOpenChange);
  close.current = onOpenChange;
  const trigger = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!open) return;
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return registerCockpitSheetBack(() => close.current(false));
  }, [open]);

  const sdkClose = useRef<HTMLButtonElement>(null);
  // The exiting panel can remain mounted for the slide-out. Release its focus as soon as the trap is inactive,
  // unless the caller owns the handoff or the user has already moved to another control.
  useEffect(() => {
    if (open || onCloseAutoFocus || !trigger.current?.isConnected) return;
    if (sdkClose.current?.closest("[data-vaul-drawer]")?.contains(document.activeElement)) {
      trigger.current.focus({ preventScroll: true });
    }
  }, [open, onCloseAutoFocus]);

  const restoreFocus: NonNullable<SheetProps["onCloseAutoFocus"]> = (event) => {
    // A click on another page control while the sheet animates closed keeps its focus there.
    const active = document.activeElement;
    const kept = active instanceof HTMLElement && active !== document.body && !active.closest("[data-vaul-drawer]");
    if (kept || trigger.current?.isConnected) event.preventDefault();
    if (!kept && trigger.current?.isConnected) trigger.current.focus();
  };
  return { trigger, sdkClose, restoreFocus: onCloseAutoFocus ?? restoreFocus };
}
