import type { ComponentProps, ReactNode, RefObject } from "react";
import { X } from "lucide-react";
import { Drawer } from "vaul";
import { cn } from "../lib/cn";
import { IconButton } from "./IconButton";
import { NoFocusTooltips } from "./tooltip-focus";

export function SheetDrawerRuntime({
  open,
  onOpenChange,
  onOpenAutoFocus,
  onCloseAutoFocus,
  sdkClose,
  closeLabel,
  title,
  headerAction,
  side,
  contentClassName,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenAutoFocus: ComponentProps<typeof Drawer.Content>["onOpenAutoFocus"];
  onCloseAutoFocus: ComponentProps<typeof Drawer.Content>["onCloseAutoFocus"];
  sdkClose: RefObject<HTMLButtonElement | null>;
  closeLabel: string;
  title: string;
  headerAction?: ReactNode;
  side: boolean;
  contentClassName?: string;
  children: ReactNode;
}) {
  return (
    <Drawer.Root open={open} onOpenChange={onOpenChange} direction={side ? "right" : "bottom"}>
      <Drawer.Portal>
        {/* While the drawer animates closed its backdrop and panel stay mounted; they must not take the next click. Radix
            sets an inline pointer-events: auto on them, so the rule is !important. */}
        <Drawer.Overlay className="fixed inset-0 z-40 bg-scrim data-[state=closed]:pointer-events-none!" />
        <Drawer.Content
          // A sheet has a title and no description.
          aria-describedby={undefined}
          onOpenAutoFocus={onOpenAutoFocus}
          onCloseAutoFocus={onCloseAutoFocus}
          className={cn(
            "data-[state=closed]:pointer-events-none!",
            side
              ? "fixed inset-y-0 right-0 z-50 flex h-full w-full max-w-2xl flex-col overflow-hidden border-l border-line bg-overlay"
              : "cockpit-sheet cockpit-safe-bottom fixed inset-x-0 bottom-0 z-50 flex flex-col overflow-hidden rounded-t-lg border border-line bg-overlay",
            contentClassName,
          )}
        >
          <NoFocusTooltips>
            {side ? null : <Drawer.Handle className="mx-auto mt-2 shrink-0" />}
            {/* The title and close button sit outside the scroller so a long sheet never scrolls them away. */}
            <div data-sheet-header="" className="flex shrink-0 items-center gap-2 px-4 pb-3 pt-4">
              <Drawer.Title className="min-w-0 flex-1 font-display text-md font-semibold text-fg">{title}</Drawer.Title>
              {headerAction}
              <Drawer.Close asChild>
                <IconButton ref={sdkClose} label={closeLabel} icon={<X aria-hidden="true" className="size-4" />} />
              </Drawer.Close>
            </div>
            <div
              className={
                side
                  ? "min-h-0 flex-1 overflow-y-auto px-4 pb-4"
                  : "cockpit-sheet-scroll min-h-0 flex-1 overflow-y-auto px-4 pb-4"
              }
            >
              {children}
            </div>
          </NoFocusTooltips>
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}
