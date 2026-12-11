import type { MissionThreadedRenderSurfaceInput } from "@goatcitadel/threaded-surface-core";
import { Button } from "../../ui/Button";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { Callout } from "../../ui/Callout";

/** The frame props that make the Cockpit own the chat frame: no Classic page header, loading shell or status line. */
export const CHAT_SHELL_FRAME = {
  lockSurface: true,
  hidePageHeader: true,
  renderWhileLoading: true,
  ownsFrameStatus: true,
} as const;

/**
 * The chat host's own error and refresh state, drawn with Cockpit parts. Neither is a live region: the error
 * is already in the page where the operator is working, and the refresh line is polled state.
 */
export function ChatHostStatus({
  status,
  onRefresh,
}: {
  status?: MissionThreadedRenderSurfaceInput["hostStatus"];
  onRefresh?: () => void;
}) {
  if (!status?.error && !status?.refreshing) return null;
  return (
    <>
      {status.error ? (
        <div className="px-3 pt-2">
          <Callout tone="error" announce={false}>
            {status.error}
            {onRefresh ? (
              <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1">
                <Button size="sm" disabled={status.refreshing} onClick={onRefresh}>
                  Refresh Chat
                </Button>
                <NativeOwnerLink
                  href="/system/health"
                  scope="chat-recovery"
                  className="inline-flex items-center max-sm:min-h-11"
                >
                  Open System health
                </NativeOwnerLink>
              </div>
            ) : null}
          </Callout>
        </div>
      ) : null}
      {status.refreshing ? <p className="px-3 py-1 text-xs text-fg-muted">Refreshing the conversation…</p> : null}
    </>
  );
}
