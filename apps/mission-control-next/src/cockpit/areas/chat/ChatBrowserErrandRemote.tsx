import { useEffect, useState } from "react";
import { Button } from "../../ui/Button";
import { ChatBrowserErrandRemotePanel } from "./ChatBrowserErrandRemotePanel";

/**
 * The errand card's remote hand-over while it is paused on a bot check: the "Clear it here" button, then the panel.
 * `onOpenChange` tells the card when the panel stands in for its picture.
 */
export function ChatBrowserErrandRemote(props: {
  errandId: string;
  onOpenChange(open: boolean): void;
  onPauseEnded(): void;
}) {
  const { errandId, onOpenChange, onPauseEnded } = props;
  const [open, setOpen] = useState(false);
  useEffect(() => {
    onOpenChange(open);
  }, [open, onOpenChange]);
  // Unmounting ends the pause's panel, so the card shows its picture again.
  useEffect(() => () => onOpenChange(false), [onOpenChange]);
  if (!open) {
    return (
      <div className="mt-2.5">
        <Button size="sm" variant="primary" onClick={() => setOpen(true)}>
          Clear it here
        </Button>
      </div>
    );
  }
  return (
    <ChatBrowserErrandRemotePanel
      errandId={errandId}
      onClose={() => setOpen(false)}
      onPauseEnded={() => {
        setOpen(false);
        onPauseEnded();
      }}
    />
  );
}
