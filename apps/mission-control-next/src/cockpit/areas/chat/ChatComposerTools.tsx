import type { ChatCompletionReasoningEffort } from "@goatcitadel/contracts";
import {
  createDeferredDialogRuntime,
  useDeferredDialogRuntime,
} from "@goatcitadel/mission-control-shared/components/ui/deferred-dialog";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { lazy, useCallback, useEffect, useRef, useState, type Ref } from "react";
import { useDeferredOverlay } from "../../ui/deferred-overlay-owner";
import { ArrowUp, Command, ListPlus, Mic, MicOff, SlidersHorizontal, Square } from "lucide-react";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { IconButton } from "../../ui/IconButton";
import { Sheet } from "../../ui/Sheet";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
import { warmControlWave } from "../../ui/use-control-wave";
import { ChatOptionRow } from "./ChatOptionRow";
import { ChatComposerNotices } from "./ChatComposerNotices";
import { attachmentUploadErrorText } from "./chat-upload-error-copy";
import { DeferredChatLeaf } from "./DeferredChatLeaves";
import { loadChatComposerSources } from "./load-chat-composer-sources";
import type { ComposerProps } from "./ChatTextComposer.types";

/** Loads with the first queued message. */
const ChatQueueBar = lazy(async () => ({
  default: (await import("@goatcitadel/mission-control-shared/components/chat/ChatQueueBar")).ChatQueueBar,
}));
const phoneOptionsRuntime = createDeferredDialogRuntime(() => import("./ChatComposerPhoneOptions"));

export function useComposerSources(scopeKey: string, panelId: string, attachmentCount: number | undefined) {
  const [attachIntent, setAttachIntent] = useState<{ owner: object; token: number }>();
  const onOpenChange = useCallback((open: boolean) => {
    if (!open) setAttachIntent(undefined);
  }, []);
  const view = useDeferredOverlay({ scopeKey, load: loadChatComposerSources, onOpenChange });
  const [warmOwner, setWarmOwner] = useState<typeof view.owner>();
  const nextToken = useRef(0);
  useEffect(() => {
    if (view.open && view.runtime) setWarmOwner(view.owner);
  }, [view.open, view.owner, view.runtime]);
  const consume = useCallback((token: number) => {
    setAttachIntent((pending) => (pending?.token === token ? undefined : pending));
  }, []);
  const open = () => {
    const active = document.activeElement;
    view.trigger.current = active instanceof HTMLElement ? active : null;
    view.request(true);
  };
  const openPicker = () => {
    setAttachIntent({ owner: view.owner, token: ++nextToken.current });
    open();
  };
  const close = () => {
    setAttachIntent(undefined);
    view.close(true);
  };
  return {
    open: view.open,
    panelId,
    openToken: attachIntent?.owner === view.owner && view.open ? attachIntent.token : 0,
    onToggle: () => {
      if (view.open || attachmentCount === undefined) close();
      else if (attachmentCount === 0) openPicker();
      else open();
    },
    openPicker,
    close,
    consume,
    view,
    Strip: view.open || warmOwner === view.owner ? view.runtime?.ExternalSourceStrip : undefined,
  };
}
export type ComposerSources = ReturnType<typeof useComposerSources>;

/** Attach and the other controls stay usable while an attachment uploads; only an actual send locks them. */
export const composerControlsProps = (props: ComposerProps): ComposerProps =>
  props.attachmentUpload?.pending ? { ...props, sending: false } : props;

/**
 * Everything above the draft: sources, queue, notices and upload status. Wider layouts keep the controls in the draft
 * box's own row (the + panel, modes, model and Send). On a phone advanced controls move into one
 * "Message options" sheet so the transcript keeps the screen.
 */
export function ChatComposerTools({
  props,
  phone,
  reasoningEfforts,
  sources,
  optionsOpen,
  onOptionsOpenChange,
  onChooseModel,
}: {
  props: ComposerProps;
  phone: boolean;
  reasoningEfforts?: ChatCompletionReasoningEffort[];
  sources: ComposerSources;
  optionsOpen: boolean;
  onOptionsOpenChange: (open: boolean) => void;
  /** Wider layouts: opens the model chip's popover from a notice's "Choose another model". */
  onChooseModel?: () => void;
}) {
  const controlsProps = composerControlsProps(props);
  const restoreDraftFocus = () => props.composerRef.current?.focus({ preventScroll: true });
  // A channel conversation sends through its own route and never offers model, media, or source controls here.
  const channelConversation = Boolean(props.channelReply || props.channelCheck);
  const { runtime: phoneOptions, failed: phoneOptionsFailed } = useDeferredDialogRuntime(
    phone && optionsOpen && !channelConversation,
    phoneOptionsRuntime,
  );
  const { Strip, view } = sources;
  const reloadCancel = useRef<HTMLButtonElement>(null);
  const sourcesPanel = props.externalSourceControls ? (
    <div
      id={sources.panelId}
      hidden={!sources.open}
      ref={(element) => {
        view.content.current = element;
      }}
    >
      {view.loading || view.failure ? (
        <span ref={view.status} role="status" className="text-sm text-fg-muted">
          {view.failure ? (
            <>
              Sources could not load.{" "}
              <Button
                size="sm"
                className="cockpit-deferred-recovery-control min-h-8 max-sm:min-h-11"
                onClick={(event) => view.requestReload(event.currentTarget)}
              >
                Reload app
              </Button>{" "}
              <Button size="sm" className="min-h-8 max-sm:min-h-11" onClick={sources.close}>
                Cancel Sources
              </Button>
            </>
          ) : (
            "Loading sources…"
          )}
        </span>
      ) : null}
      <Dialog
        open={Boolean(view.reloadReview && view.reloadCurrent(view.reloadReview))}
        onOpenChange={(open) => {
          if (!open) view.cancelReload(view.reloadReview);
        }}
        title="Reload app?"
        description="Reloading keeps the recorded conversation. Unsent question answers and unsaved edits may be lost."
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          if (view.reloadReview && view.reloadCurrent(view.reloadReview))
            reloadCancel.current?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          view.restoreReloadFocus();
        }}
      >
        <div ref={view.registerRecoveryHost} className="flex justify-end gap-2">
          <Button ref={reloadCancel} onClick={() => view.cancelReload(view.reloadReview)}>
            Cancel
          </Button>
          <Button
            variant="danger"
            disabled={!view.reloadReview || !view.reloadCurrent(view.reloadReview)}
            onClick={() => view.confirmReload(view.reloadReview)}
          >
            Reload app
          </Button>
        </div>
      </Dialog>
      {Strip ? (
        <Strip
          controls={props.externalSourceControls}
          disabled={props.historicalReadOnly || Boolean(props.sessionControlBanner)}
          openAttachFormToken={sources.openToken}
          onAttachIntentHandled={sources.consume}
          onOpenLibrary={props.onOpenLibraryImports}
          onRestoreFocus={restoreDraftFocus}
        />
      ) : null}
    </div>
  ) : null;
  const queue = props.queueItems?.length ? (
    <DeferredChatLeaf label="Queued messages" identity={props.selectedSessionId ?? ""}>
      <ChatQueueBar
        items={props.queueItems}
        title="Queued messages"
        onResumeAll={props.onResumeAll}
        onRemove={props.onRemoveQueuedItem}
      />
    </DeferredChatLeaf>
  ) : null;
  if (!phone)
    return (
      <>
        {channelConversation ? null : sourcesPanel}
        {queue}
        <ChatComposerNotices
          props={controlsProps}
          onRestoreFocus={restoreDraftFocus}
          onChooseModel={channelConversation ? undefined : onChooseModel}
        />
        <ChatUploadStatus upload={props.attachmentUpload} />
      </>
    );
  const commands = (
    <ChatOptionRow
      icon={<Command aria-hidden="true" className="size-4 shrink-0" />}
      label="Commands and context"
      hint="/ @ $"
      disabled={!props.composerPalette?.enabled}
      onClick={() => {
        onOptionsOpenChange(false);
        props.composerPalette?.onOpen();
      }}
    />
  );
  return (
    <>
      {queue}
      <ChatComposerNotices
        props={controlsProps}
        onRestoreFocus={restoreDraftFocus}
        onChooseModel={channelConversation ? undefined : () => onOptionsOpenChange(true)}
      />
      <ChatUploadStatus upload={props.attachmentUpload} />
      <Sheet open={optionsOpen} onOpenChange={onOptionsOpenChange} title="Message options">
        {channelConversation ? null : phoneOptions ? (
          <>
            <phoneOptions.ChatComposerPhoneOptions
              props={controlsProps}
              reasoningEfforts={reasoningEfforts}
              sources={sources}
              sourcesPanel={sourcesPanel}
              commands={commands}
              onClose={() => onOptionsOpenChange(false)}
            />
            <div className="mt-2 border-t border-line-subtle pt-2">
              <phoneOptions.ChatMediaControls props={props} />
            </div>
          </>
        ) : phoneOptionsFailed ? (
          <p role="alert" className="text-sm text-status-failed">
            Message options could not load. Close the sheet and try again, or reload the app.
          </p>
        ) : (
          <p aria-busy="true" className="text-sm text-fg-muted">
            Loading message options…
          </p>
        )}
        {channelConversation || !phoneOptions ? commands : null}
      </Sheet>
    </>
  );
}

export function ChatComposerEditNotice({ props }: { props: Pick<ComposerProps, "onCancelEdit" | "composerRef"> }) {
  return (
    <div
      role="status"
      className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-sunken px-3 py-2 text-xs text-fg-secondary"
    >
      <span>Editing a new version of this message.</span>
      <button
        type="button"
        onClick={() => {
          props.onCancelEdit();
          props.composerRef.current?.focus({ preventScroll: true });
        }}
        className="min-h-8 rounded-md px-2 font-medium text-accent hover:underline max-sm:min-h-11 pointer-coarse:min-h-11"
      >
        Cancel edit
      </button>
    </div>
  );
}

/** A running microphone always remains stoppable, including while the voice route is busy. */
export function ChatComposerVoiceAction({ props }: { props: ComposerProps }) {
  const active = props.voiceTalkActive;
  if (!props.onToggleVoiceTalk || (!props.voiceInputAvailable && !active)) return null;
  const Icon = active ? MicOff : Mic;
  return (
    <IconButton
      label={active ? "Stop talking" : props.voiceTalkLoopEnabled ? "Talk" : "Push-to-talk"}
      icon={<Icon aria-hidden="true" className="size-5" />}
      className="size-9"
      disabled={
        !active && (props.historicalReadOnly || props.sending || Boolean(props.sessionControlBanner) || props.voiceBusy)
      }
      onClick={props.onToggleVoiceTalk}
    />
  );
}

/** The compact row uses icons with the same accessible names as the desktop controls. */
export function ChatComposerPhoneActions({
  props,
  canSubmit,
  submitLabel,
  sendButton,
  optionsOpen,
  onOpenOptions,
}: {
  props: ComposerProps;
  canSubmit: boolean;
  submitLabel: string;
  sendButton: Ref<HTMLButtonElement>;
  optionsOpen: boolean;
  onOpenOptions: () => void;
}) {
  const submitIcon = props.hasActiveStream ? (
    <ListPlus aria-hidden="true" className="size-5" />
  ) : (
    <ArrowUp aria-hidden="true" className="size-5" />
  );
  return (
    <div role="group" aria-label="Composer controls" className="mr-1 flex shrink-0 items-center gap-1">
      <IconButton
        label="Options"
        aria-haspopup="dialog"
        aria-expanded={optionsOpen}
        icon={<SlidersHorizontal aria-hidden="true" className="size-5" />}
        className="size-11"
        onClick={onOpenOptions}
      />
      {props.hasActiveStream ? (
        <IconButton
          label={props.isStopPending ? "Stopping…" : "Stop response"}
          icon={<Square aria-hidden="true" className="size-4" />}
          className="size-11 border border-line-control"
          disabled={props.isStopPending}
          onClick={() => {
            props.onStopActiveTurn();
            props.composerRef.current?.focus();
          }}
        />
      ) : null}
      <Button
        ref={sendButton}
        type="submit"
        variant="primary"
        className="size-11 px-0"
        disabled={!canSubmit}
        title={submitLabel}
        onPointerEnter={warmControlWave}
        onFocus={warmControlWave}
      >
        {submitIcon}
        <span className="sr-only">{submitLabel}</span>
      </Button>
    </div>
  );
}

function ChatUploadStatus({ upload }: { upload: ComposerProps["attachmentUpload"] }) {
  return (
    <>
      {upload?.pending ? (
        <p role="status" className="text-sm text-fg-secondary">
          Uploading {plural(upload.pending, "attachment")}…
        </p>
      ) : null}
      {upload?.error ? (
        <div role="alert" className="text-sm text-status-failed">
          <p>{attachmentUploadErrorText(upload.error)}</p>
          <TechnicalDetails>
            <p className="font-mono text-xs wrap-anywhere">{upload.error}</p>
          </TechnicalDetails>
        </div>
      ) : null}
    </>
  );
}
