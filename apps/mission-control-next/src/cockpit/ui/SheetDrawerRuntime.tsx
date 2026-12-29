import type { ComponentProps, ReactNode, RefObject } from "react";
import { ArrowLeft, X } from "lucide-react";
import { Drawer } from "vaul";
import { cn } from "../lib/cn";
import { Button } from "./Button";
import { IconButton } from "./IconButton";
import { NoFocusTooltips } from "./tooltip-focus";

export function SheetDrawerRuntime({
  open,
  onOpenChange,
  onOpenAutoFocus,
  onCloseAutoFocus,
  sdkClose,
  closeLabel,
  backNavigation,
  title,
  headerAction,
  side,
  navigation = false,
  contentClassName,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenAutoFocus: ComponentProps<typeof Drawer.Content>["onOpenAutoFocus"];
  onCloseAutoFocus: ComponentProps<typeof Drawer.Content>["onCloseAutoFocus"];
  sdkClose: RefObject<HTMLButtonElement | null>;
  closeLabel: string;
  backNavigation?: boolean;
  title: string;
  headerAction?: ReactNode;
  side: boolean;
  navigation?: boolean;
  contentClassName?: string;
  children: ReactNode;
}) {
  function changeOpen(next: boolean) {
    // While a newer dialog loads, it uses native modality outside Radix's layer stack. Its Escape belongs to it.
    if (!next && document.querySelector('dialog[open][aria-modal="true"]')) return;
    onOpenChange(next);
  }
  return (
    // Vaul suppresses Radix's initial focus by default. Without it, reopening leaves Tab on the page behind the sheet.
    <Drawer.Root
      autoFocus
      open={open}
      onOpenChange={changeOpen}
      direction={navigation ? "left" : side ? "right" : "bottom"}
    >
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
            navigation
              ? "cockpit-drawer fixed inset-y-0 left-0 z-50 flex flex-col overflow-hidden border-r border-line bg-sunken"
              : side
                ? "fixed inset-y-0 right-0 z-50 flex h-full w-full max-w-2xl flex-col overflow-hidden border-l border-line bg-overlay"
                : "cockpit-sheet cockpit-safe-bottom fixed inset-x-0 bottom-0 z-50 flex flex-col overflow-hidden rounded-t-lg border border-line bg-overlay",
            contentClassName,
          )}
        >
          <NoFocusTooltips>
            {side || navigation || backNavigation ? null : <Drawer.Handle className="mx-auto mt-2 shrink-0" />}
            {/* The title and close button sit outside the scroller so a long sheet never scrolls them away. */}
            <div
              data-sheet-header=""
              className={cn(
                "flex shrink-0 items-center gap-2 px-4 pb-3",
                backNavigation ? "flex-wrap pt-2" : navigation ? "pt-2 pb-1" : "pt-4",
              )}
            >
              {backNavigation ? (
                <div className="w-full">
                  <Drawer.Close asChild>
                    <Button
                      ref={sdkClose}
                      variant="ghost"
                      className="-ml-2 min-h-11 px-2 text-accent hover:text-accent"
                    >
                      <ArrowLeft aria-hidden="true" className="size-5" />
                      {closeLabel}
                    </Button>
                  </Drawer.Close>
                </div>
              ) : null}
              <Drawer.Title
                className={cn(
                  "min-w-0 flex-1 font-display font-semibold text-fg",
                  backNavigation ? "text-xl" : "text-md",
                  navigation && "sr-only",
                )}
              >
                {title}
              </Drawer.Title>
              {headerAction}
              {backNavigation ? null : (
                <Drawer.Close asChild>
                  <IconButton
                    ref={sdkClose}
                    className={navigation ? "size-11 shrink-0" : undefined}
                    label={closeLabel}
                    icon={<X aria-hidden="true" className="size-4" />}
                  />
                </Drawer.Close>
              )}
            </div>
            <div
              className={
                navigation
                  ? "min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-4 [scrollbar-width:thin]"
                  : side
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
