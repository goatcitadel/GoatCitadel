import { Minimize2 } from "lucide-react";
import type { ReactNode } from "react";
import { Dialog } from "../ui/Dialog";
import { IconButton } from "../ui/IconButton";
import { DeferredSheet } from "../ui/DeferredSheet";

export function InspectorModal({
  title,
  children,
  close,
  phone,
  currentWork,
  restore,
  returnFocus,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
  phone: boolean;
  currentWork?: boolean;
  restore?: () => void;
  returnFocus: (event: Event) => void;
}) {
  const onOpenChange = (open: boolean) => {
    if (!open) close();
  };
  if (phone) {
    return (
      <DeferredSheet
        open
        onOpenChange={onOpenChange}
        title={title}
        backNavigation={currentWork}
        closeLabel={currentWork ? "Back to chat" : "Close inspector"}
        contentClassName={currentWork ? "cockpit-work-screen h-dvh max-h-dvh! rounded-t-none" : undefined}
        onCloseAutoFocus={returnFocus}
      >
        {children}
      </DeferredSheet>
    );
  }
  return (
    <Dialog
      open
      title={title}
      contentClassName="inset-y-4 flex max-w-5xl flex-col sm:top-4"
      closeLabel="Close inspector"
      actions={
        restore ? (
          <IconButton
            label="Restore docked inspector"
            icon={<Minimize2 className="size-4" aria-hidden="true" />}
            onClick={restore}
          />
        ) : undefined
      }
      onOpenChange={onOpenChange}
      onCloseAutoFocus={returnFocus}
    >
      {children}
    </Dialog>
  );
}
