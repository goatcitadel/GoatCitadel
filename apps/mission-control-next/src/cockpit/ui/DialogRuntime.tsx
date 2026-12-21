import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useRef } from "react";
import { X } from "lucide-react";
import { cn } from "../lib/cn";
import { IconButton } from "./IconButton";
import type { DialogProps } from "./Dialog";
import { NoFocusTooltips } from "./tooltip-focus";

export function DialogRuntime({
  open,
  onOpenChange,
  title,
  description,
  children,
  onCloseAutoFocus,
  getReturnFocus,
  onOpenAutoFocus,
  contentClassName,
  portalContainer,
  closeLabel = "Close dialog",
  actions,
}: DialogProps) {
  const returnFocus = useRef<HTMLElement | null>(null);
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal container={portalContainer}>
        <div data-cockpit-dialog-layer="" className="fixed inset-0 z-50">
          <DialogPrimitive.Overlay className="absolute inset-0 bg-scrim" />
          <DialogPrimitive.Content
            aria-modal="true"
            // Radix links a Description automatically; without one it needs an explicit undefined to stay silent.
            {...(description ? {} : { "aria-describedby": undefined })}
            onOpenAutoFocus={(event) => {
              returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
              onOpenAutoFocus?.(event);
            }}
            onCloseAutoFocus={
              onCloseAutoFocus ??
              ((event) => {
                event.preventDefault();
                const target = getReturnFocus?.() ?? returnFocus.current;
                if (target?.isConnected) target.focus();
              })
            }
            className={cn(
              // SH-07: a 1rem gutter and a short top offset on phones; centred by auto margins between the insets.
              "cockpit-dialog fixed inset-x-4 top-4 mx-auto max-w-xl rounded-lg border border-line bg-overlay p-4 shadow-overlay sm:top-24",
              contentClassName,
            )}
          >
            <NoFocusTooltips>
              <div className="mb-3 flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <DialogPrimitive.Title className="font-display text-lg font-semibold wrap-anywhere text-fg">
                    {title}
                  </DialogPrimitive.Title>
                  {description ? (
                    <DialogPrimitive.Description className="mt-1 text-sm text-fg-secondary">
                      {description}
                    </DialogPrimitive.Description>
                  ) : null}
                </div>
                {actions}
                <DialogPrimitive.Close asChild>
                  <IconButton label={closeLabel} icon={<X aria-hidden="true" className="size-4" />} />
                </DialogPrimitive.Close>
              </div>
              {children}
            </NoFocusTooltips>
          </DialogPrimitive.Content>
        </div>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
