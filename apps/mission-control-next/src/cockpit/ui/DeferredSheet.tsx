import { DeferredControlStatus } from "./DeferredControlStatus";
import { useEffect, useRef, useState, type ComponentType } from "react";
import {
  createDeferredDialogRuntime,
  PendingDialog,
  useDeferredDialogRuntime,
} from "@goatcitadel/mission-control-shared/components/ui/deferred-dialog";
import { useAccessBoundReview } from "@goatcitadel/mission-control-shared/hooks/use-access-bound-review";
import type { SheetProps } from "./sheet-owner-types";
import { DeferredSheetTrigger, useOwnSheetTrigger } from "./use-sheet-trigger";

type Controls = Pick<SheetProps, "open" | "onOpenChange" | "onCloseAutoFocus" | "closeLabel" | "contentClassName">;

/** Only code is cached. Keep the loaded owner mounted on close for its slide-out and focus handoff. */
export function deferSheet<P extends Controls>(load: () => Promise<ComponentType<P>>) {
  const loader = createDeferredDialogRuntime(load);
  return function DeferredSheetOwner(props: P & Pick<SheetProps, "title" | "navigation">) {
    const { open, onOpenChange, onCloseAutoFocus, closeLabel, contentClassName } = props;
    const controls = useOwnSheetTrigger(open, onOpenChange, onCloseAutoFocus);
    const current = useAccessBoundReview(open, () => onOpenChange(false));
    const { runtime: Ready, failed } = useDeferredDialogRuntime(open && current, loader);
    const [pressed, setPressed] = useState(false);
    const handoff = useRef(false);
    handoff.current = Boolean(open && current && Ready && !pressed);
    // Keep a pending Close button through the native click following pointer or Space release.
    useEffect(() => {
      if (!pressed) return;
      if (!open) {
        setPressed(false);
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const release = () => {
        clearTimeout(timer);
        timer = setTimeout(() => setPressed(false), 0);
      };
      const events = ["pointerup", "pointercancel", "keyup", "blur"];
      for (const event of events) window.addEventListener(event, release, true);
      return () => {
        clearTimeout(timer);
        for (const event of events) window.removeEventListener(event, release, true);
      };
    }, [pressed, open]);
    if (!current) return null;
    if (Ready && !pressed) {
      return (
        <DeferredSheetTrigger.Provider value={{ onOpenChange, controls }}>
          <Ready {...props} />
        </DeferredSheetTrigger.Provider>
      );
    }
    if (!open) return null;
    return (
      <div
        className="contents"
        onPointerDownCapture={(event) => {
          if (event.button === 0 && event.target instanceof HTMLButtonElement) setPressed(true);
        }}
        onKeyDownCapture={(event) => {
          if ((event.key === " " || event.key === "Enter") && event.target instanceof HTMLButtonElement)
            setPressed(true);
        }}
      >
        <PendingDialog
          title={props.title}
          closeLabel={closeLabel ?? "Close sheet"}
          onDismiss={() => onOpenChange(false)}
          onCloseAutoFocus={onCloseAutoFocus}
          handoff={handoff}
          className={`fixed m-0 w-full max-w-none overflow-y-auto border-line bg-overlay p-4 text-fg backdrop:bg-scrim ${
            props.navigation
              ? "cockpit-drawer inset-y-0 left-0 right-auto"
              : "cockpit-sheet cockpit-safe-bottom inset-x-0 top-auto bottom-0 rounded-t-lg border"
          } ${contentClassName ?? ""}`}
        >
          <DeferredControlStatus failed={failed}>
            {failed ? "Sheet controls could not load. Close the sheet and try again." : "Loading sheet controls…"}
          </DeferredControlStatus>
        </PendingDialog>
      </div>
    );
  };
}

export const DeferredSheet = deferSheet(() => import("./Sheet").then((module) => module.Sheet));
