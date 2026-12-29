import { useEffect, useState } from "react";
import type { ComposerSendBlock } from "./composer-send-block";
import { useModelLabel } from "../../data/use-model-label";
import { Button } from "../../ui/Button";
import { ChatAttachmentChips } from "./ChatAttachmentChips";
import type { Controls } from "./ChatComposerControls";
import { routeMatchesSelection } from "./ChatModelOptionsButton";
import { presentPreflightReason } from "./chat-model-reason";
import { DeferredChatRouteNotices } from "./DeferredComposerNotices";

/** Attached files, the route fallback acknowledgement and the file input stay beside the draft at every width. */
export function ChatComposerNotices({
  props,
  onChooseModel,
  onRestoreFocus,
}: {
  props: Controls;
  onChooseModel?: () => void;
  onRestoreFocus?: () => void;
}) {
  const route = props.routePreflight;
  const routeLabel = useModelLabel(
    route?.effectiveProviderId,
    route?.effectiveModel,
    Boolean(route?.effectiveProviderId || route?.effectiveModel),
  );
  return (
    <>
      <ChatAttachmentChips
        attachments={props.pendingAttachments}
        disabled={props.historicalReadOnly || props.sending}
        onRemove={(id) => {
          props.onRemoveAttachment(id);
          onRestoreFocus?.();
        }}
      />
      {(props.routeBoundaryAckRequired && !props.routeBoundaryAcknowledged) || route?.fileOutputNotice ? (
        <DeferredChatRouteNotices {...{ props, routeLabel, onChooseModel }} />
      ) : null}
      {/* Uses the preflight already fetched for the composer; the notice above explains a fallback on its own. When the
          route is simply the model on the chip, the chip's tooltip carries the reason and this line stays away. */}
      {route?.effectiveModel && !props.routeBoundaryAckRequired && !routeMatchesSelection(props) ? (
        <p className="mb-1 text-xs text-fg-muted">
          Will use {routeLabel} — {presentPreflightReason(route)}
        </p>
      ) : null}
      <input
        ref={props.fileInputRef}
        type="file"
        multiple
        className="sr-only"
        tabIndex={-1}
        aria-label="Choose files to attach"
        onChange={(event) => {
          props.onUploadFiles(event.target.files);
          event.target.value = "";
        }}
      />
    </>
  );
}

export const COMPOSER_SEND_REASON_ID = "cockpit-chat-send-reason";

/** True only once `active` has stayed true for `delayMs`. */
export function useSettledSendReason(active: boolean, delayMs: number): boolean {
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (!active) return;
    const timer = window.setTimeout(() => setSettled(true), delayMs);
    return () => {
      window.clearTimeout(timer);
      setSettled(false);
    };
  }, [active, delayMs]);
  return active && settled;
}

export function ChatComposerSendReason({
  reason,
  besideSend,
  onReturnToLatest,
}: {
  reason: ComposerSendBlock | null;
  besideSend: boolean;
  onReturnToLatest?: () => void;
}) {
  return reason ? (
    <div
      id={COMPOSER_SEND_REASON_ID}
      role={reason.kind === "blocked" && reason.announcedByTranscript ? undefined : "status"}
      className={`flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-fg-secondary${besideSend ? " ml-auto justify-end text-right" : ""}`}
    >
      <p className="min-w-0">{reason.message}</p>
      {reason.kind === "historical" && onReturnToLatest ? (
        <Button size="sm" onClick={onReturnToLatest}>
          Back to latest
        </Button>
      ) : null}
    </div>
  ) : null;
}
