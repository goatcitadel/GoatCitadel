import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { useEventStreamStatus } from "@goatcitadel/mission-control-shared/state/event-stream-status-store";
import type { ButtonProps } from "./Button";
import { HeaderAction } from "./HeaderAction";

/** How long a first connection may take before a page offers Refresh instead. */
const FIRST_CONNECTION_GRACE_MS = 4_000;

/**
 * Whether a page needs a manual Refresh: it does not update itself, or live updates are lost. A first connection gets a
 * few seconds, and an outage lasts until the stream is open again, so the button never blinks on load or on a retry.
 */
export function usePageRefreshNeeded(live: boolean): boolean {
  const { state, reconnectAttempts } = useEventStreamStatus();
  const open = state === "open";
  const lost = state === "error" || state === "retrying" || (!open && reconnectAttempts > 0);
  const [disconnected, setDisconnected] = useState(lost);
  useEffect(() => {
    if (open || lost) {
      setDisconnected(lost);
      return;
    }
    const timer = window.setTimeout(() => setDisconnected(true), FIRST_CONNECTION_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, [open, lost]);
  return !live || lost || (!open && disconnected);
}

/**
 * A page's Refresh. `live` means every record the page shows is refreshed by an event (`data/event-map.ts`) or read again
 * within a minute; such a page passes `live` as "no read has failed" and shows the button only after a failed read or while live updates
 * are lost. Recovery buttons inside a record
 * ("Refresh change status") are not page refreshes and do not use this.
 */
export function PageRefresh({
  onRefresh,
  busy,
  live,
  ...button
}: {
  onRefresh: () => void;
  busy: boolean;
  live: boolean;
} & Pick<ButtonProps, "className" | "disabled" | "size">) {
  const needed = usePageRefreshNeeded(live);
  // Unmounting a focused button would drop the operator's place, so it leaves once focus does.
  const [focused, setFocused] = useState(false);
  if (!needed && !focused) return null;
  return (
    <HeaderAction
      size="sm"
      {...button}
      icon={RefreshCw}
      label="Refresh"
      wideIcon
      loading={busy}
      onClick={onRefresh}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    />
  );
}
