import type { ComposerProps } from "./ChatTextComposer.types";
export type { ComposerProps } from "./ChatTextComposer.types";
import { getWorkflowSkillCaptureDisplay } from "@goatcitadel/mission-control-shared/components/chat/workflow-skill-capture-display";
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { ArrowUp, Plus } from "lucide-react";
import { Button } from "../../ui/Button";
import { IconButton } from "../../ui/IconButton";
import { warmControlWave } from "../../ui/use-control-wave";
import {
  ChatComposerEditNotice,
  ChatComposerPhoneActions,
  ChatComposerTools,
  ChatComposerVoiceAction,
  composerControlsProps,
  useComposerSources,
} from "./ChatComposerTools";
import type { ModelOptionsRequest } from "./ChatModelOptionsButton";
import { ChatComposerMenus } from "./ChatComposerPlusMenu";
import { useAgentChoice } from "./ChatAgentSlots";
import { ComposerSuggestionsHint, composerDescribedBy } from "./ChatComposerSuggestionsHint";
import { useComposerSuggestions } from "./use-composer-suggestions";
import { channelReplyBlock, channelReplyPlaceholder } from "./channel-composer";
import { composerSubmitLabel } from "./composer-submit-label";
import { ChatRunVariables } from "./ChatRunVariables";
import { committedCommandDraft, composerSendBlock, GATEWAY_UNAVAILABLE_BLOCK } from "./composer-send-block";
import { isImeEnter } from "./ime";
import type { StartupDraftContext } from "./startup-draft-bridge";
import { NativeChromeShareDraftGate, NativeStartupDraftGate } from "./NativeStartupDraftGate";
import { useProjectSwitchReview } from "../../../features/threaded-surface/useProjectSwitchReview";
import { useChatSelectionReview } from "./use-chat-owner-navigation";
import { DeferredSessionControlBanner } from "./DeferredChatLeaves";
import { DeferredEscapeToStop } from "./DeferredEscapeToStop";
import { DeferredCapturedWorkflowReview, DeferredComposerPalette } from "./DeferredComposerNotices";
import { useAutoGrowTextarea } from "../../../features/threaded-surface/useAutoGrowTextarea";
import type { ChatCompletionReasoningEffort } from "@goatcitadel/contracts";
import { ChatLegacyInputNotice } from "./ChatLegacyInputNotice";
import { Dialog } from "../../ui/Dialog";
import { RESPONSIVE_QUERIES } from "@goatcitadel/mission-control-shared/hooks/responsive-breakpoints";
import { useMediaQuery } from "@goatcitadel/mission-control-shared/hooks/useMediaQuery";
import { ChatLongInputNotice } from "./ChatLongInputNotice";
import { ChatComposerSendReason, COMPOSER_SEND_REASON_ID, useSettledSendReason } from "./ChatComposerNotices";
import { DeferredChatTalkStrip } from "./DeferredChatTalkStrip";
import { useCoarsePointer } from "../../lib/use-coarse-pointer";
import { useChatSendWave } from "./use-chat-send-wave";
import { useChatGoalUi } from "./chat-goal-ui";

/** Short route checks are not worth announcing; only a check that outlasts this delay is shown. */
export const ROUTE_CHECK_HINT_DELAY_MS = 700;

export function ChatTextComposer({
  props: surface,
  onOpenSchedules,
  gatewayUnavailable = false,
  approvalClosed = false,
  reasoningEfforts,
  startupDraftContext,
  chooseModelRef,
}: {
  props: ComposerProps;
  onOpenSchedules?: () => void;
  gatewayUnavailable?: boolean;
  approvalClosed?: boolean;
  reasoningEfforts?: ChatCompletionReasoningEffort[];
  startupDraftContext?: StartupDraftContext;
  /** Lets the conversation open the model choice: the model button's popover, or the phone's options sheet. */
  chooseModelRef?: ModelOptionsRequest;
}) {
  const { props, agentChoice } = useAgentChoice(surface);
  const capture = getWorkflowSkillCaptureDisplay(props.draft);
  const sourcesPanelId = useId();
  // A phone in landscape needs the same compact controls even after it crosses the width breakpoint.
  const narrow = useMediaQuery(RESPONSIVE_QUERIES.phone);
  const short = useMediaQuery("(height <= 480px)");
  const phone = narrow || short;
  useAutoGrowTextarea(props.composerRef, props.draft, { minLines: 1, maxLines: short ? 2 : 8 });
  // In landscape the browser can scroll the caret before the pasted draft grows. Keep the last two lines in view
  // without moving the viewport during a selection or an edit further up the draft.
  useLayoutEffect(() => {
    const draft = props.composerRef.current;
    if (short && draft && draft === document.activeElement && draft.selectionStart === draft.value.length) {
      draft.scrollTop = draft.scrollHeight;
    }
  }, [short, props.composerRef, props.draft]);
  const coarse = useCoarsePointer();
  const { sendButton, requestSendWave } = useChatSendWave(phone, props);
  const [optionsOpen, setOptionsOpen] = useState(false);
  useEffect(() => {
    if (!phone) setOptionsOpen(false);
  }, [phone]);
  const modelOptionsRequest: ModelOptionsRequest = useRef(null);
  useEffect(() => {
    if (!chooseModelRef) return;
    chooseModelRef.current = () => (phone ? setOptionsOpen(true) : modelOptionsRequest.current?.());
    return () => {
      chooseModelRef.current = null;
    };
  }, [chooseModelRef, phone]);
  const channelConversation = Boolean(props.channelReply || props.channelCheck);
  const sources = useComposerSources(
    JSON.stringify([props.selectedSessionId, phone, channelConversation, Boolean(props.externalSourceControls)]),
    sourcesPanelId,
    props.externalSourceControls?.attachments.length,
  );
  const openSourcePicker = () => {
    if (phone) setOptionsOpen(true);
    sources.openPicker();
  };
  const changeOptionsOpen = (open: boolean) => {
    if (!open) sources.close();
    setOptionsOpen(open);
  };
  const controlsProps = composerControlsProps(props);
  const goalRunning = useChatGoalUi().runningSessionId === (props.selectedSessionId ?? null);
  const [composing, setComposing] = useState(false);
  const projectReview = useProjectSwitchReview(props, composing);
  const reviewTransition = useChatSelectionReview(projectReview.identity);
  const selectPaletteItem = (item: ComposerProps["commandSuggestions"][number]) => {
    if (projectReview.begin(item)) return;
    if (item.action?.type === "launch_external_source") {
      props.composerPalette?.onClose();
      if (props.externalSourceControls) {
        // The palette returns focus to the draft. Capture that destination before the deferred picker starts loading.
        props.composerRef.current?.focus();
        openSourcePicker();
      } else props.onOpenLibraryImports?.();
      return;
    }
    props.composerPalette?.onSelect(item);
  };
  const command = props.draft.trim().toLowerCase();
  const { slashDismissed, commandSuggestions, ownsSuggestions, dismissPalette, changeDraft, paletteHandlesKey } =
    useComposerSuggestions(props);
  const localCommand =
    !props.editingTurnId &&
    !props.composerPalette?.globalOpen &&
    !props.pendingAttachments.length &&
    ((command === "/schedule" && Boolean(onOpenSchedules)) ||
      (command === "/timer" && (props.chatTimerAvailable ?? Boolean(props.chatTimerPanel))) ||
      (command === "/status" && Boolean(props.sessionStatusPanel)));
  const localReady =
    localCommand &&
    !gatewayUnavailable &&
    !props.sending &&
    !props.hasActiveStream &&
    !props.historicalReadOnly &&
    !props.sessionControlBanner;
  const sendAllowed = props.canSend || Boolean(props.hasActiveStream && props.canSendWhileRunning);
  const block = gatewayUnavailable
    ? GATEWAY_UNAVAILABLE_BLOCK
    : localReady
      ? null
      : composerSendBlock({ ...props, commandSuggestions, canSend: sendAllowed, approvalClosed });
  const routeChecking = block?.kind === "route-checking";
  // The controller performs a fresh, authoritative preflight before dispatch. Let an explicit
  // send start that path while the display preflight is still debouncing this draft.
  const routeCheckingSend = routeChecking && !props.sending && !props.hasActiveStream;
  const canSubmit = Boolean(
    localReady ||
    (Boolean(props.draft.trim() || props.pendingAttachments.length) && ((sendAllowed && !block) || routeCheckingSend)),
  );
  // A route check that settles quickly never flashes or re-announces its hint.
  const showRouteHint = useSettledSendReason(routeChecking, ROUTE_CHECK_HINT_DELAY_MS);
  const visibleReason = block && (!routeChecking || showRouteHint) ? block : null;
  const submitLabel = composerSubmitLabel(props, { ready: localReady, command });
  const iconSend = submitLabel === "Send";
  // On wider layouts a plain "why not" sits beside Send, where the eye already is; the long form keeps its own line.
  const reasonBesideSend = !phone && visibleReason !== null && visibleReason.kind !== "historical";
  const reasonNode = (
    <ChatComposerSendReason
      reason={visibleReason}
      besideSend={reasonBesideSend}
      onReturnToLatest={props.onReturnToLatest}
    />
  );
  const send = () => {
    if (!canSubmit) return;
    if (localReady && command === "/schedule") {
      props.onDraftChange("");
      onOpenSchedules?.();
      return;
    }
    // Wait for the stable, committed streaming controls after preflight. The send follows its normal path.
    if (!localReady && !channelConversation && !props.hasActiveStream) requestSendWave();
    props.onSend();
    props.composerRef.current?.focus();
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    send();
  };
  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (paletteHandlesKey(event)) return;
    if (event.key === "Enter") {
      if (isImeEnter(event) || (event.shiftKey && !event.ctrlKey && !event.metaKey)) return;
      // A committed command (`/help`, `/help args`) sends; only a partial token applies the highlighted suggestion.
      const applies =
        commandSuggestions.length && !localReady && !committedCommandDraft(props.draft, commandSuggestions);
      // On touch, a plain Enter is a new line and Send is the button; Ctrl or Cmd+Enter still sends.
      if (coarse && !applies && !event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      if (applies) {
        const selected = commandSuggestions[props.commandIndex];
        if (selected) {
          if (props.composerPalette?.enabled) selectPaletteItem(selected);
          else props.onApplyDraftCommand(selected.applyValue);
        }
      } else send();
      return;
    }
    props.onComposerKeyDown(event, slashDismissed);
  };

  return (
    <form
      onSubmit={submit}
      onDragEnter={props.onDragEnter}
      onDragOver={props.onDragOver}
      onDragLeave={props.onDragLeave}
      onDrop={props.onDrop}
      className={`border-t bg-raised ${phone ? "p-2" : "px-3 pb-3 pt-2"} ${props.isDragActive ? "border-accent" : "border-transparent"}`}
    >
      <NativeStartupDraftGate
        destination={startupDraftContext}
        allowed={!gatewayUnavailable && !channelConversation && !composing && !props.editingTurnId && !props.sending}
        composer={props}
      />
      <DeferredEscapeToStop {...props} />
      {props.sessionControlBanner ? <DeferredSessionControlBanner {...props.sessionControlBanner} /> : null}
      <div className="mx-auto max-w-3xl">
        <NativeChromeShareDraftGate
          destination={channelConversation ? undefined : startupDraftContext}
          allowed={
            !gatewayUnavailable &&
            !composing &&
            !props.editingTurnId &&
            !props.sending &&
            !props.hasActiveStream &&
            !props.historicalReadOnly &&
            !props.sessionControlBanner
          }
          composer={props}
        />
        {props.editingTurnId ? <ChatComposerEditNotice props={props} /> : null}
        <ChatLegacyInputNotice
          workspaceId={props.projectSwitchContext?.workspaceId}
          sessionId={props.selectedSessionId}
          draft={props.draft}
          onRestore={props.onDraftChange}
          disabled={props.historicalReadOnly || props.sending || Boolean(props.sessionControlBanner)}
        />
        <ChatLongInputNotice draft={props.draft} />
        <ChatRunVariables panel={props.runVariablePanel} />
        {!slashDismissed ? (
          <DeferredComposerPalette props={props} onSelect={selectPaletteItem} onDismiss={dismissPalette} />
        ) : null}
        {projectReview.notice ? (
          <p role="status" className="mb-2 text-sm text-fg-secondary">
            {projectReview.notice}
          </p>
        ) : null}
        <Dialog
          open={projectReview.candidate !== null}
          onOpenChange={(open) => {
            if (!open) projectReview.cancel();
          }}
          title="Switch this Chat to another project?"
          description={projectReview.candidate?.message}
        >
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="secondary" onClick={projectReview.cancel}>
              Cancel
            </Button>
            <Button type="button" onClick={() => projectReview.confirm(reviewTransition)}>
              Switch project
            </Button>
          </div>
        </Dialog>
        <ChatComposerTools
          props={props}
          phone={phone}
          reasoningEfforts={reasoningEfforts}
          sources={sources}
          optionsOpen={optionsOpen}
          onOptionsOpenChange={changeOptionsOpen}
          onChooseModel={() => modelOptionsRequest.current?.()}
        />
        {agentChoice(phone)}
        <DeferredChatTalkStrip state={props.voiceTalkStrip ?? null} onToggle={() => props.onToggleVoiceTalk?.()} />
        <label htmlFor="cockpit-chat-draft" className="sr-only">
          Message
        </label>
        <ComposerSuggestionsHint open={ownsSuggestions} />
        <div
          className={`cockpit-chat-composer rounded-md border border-line-control bg-canvas focus-within:border-accent ${phone ? "flex items-end *:my-1" : ""}`}
        >
          {phone && !channelConversation ? (
            <IconButton
              label="Attach files"
              icon={<Plus aria-hidden="true" className="size-5" />}
              className="size-11 shrink-0"
              disabled={
                controlsProps.historicalReadOnly || controlsProps.sending || Boolean(props.sessionControlBanner)
              }
              onClick={props.onAttachFiles}
            />
          ) : null}
          <textarea
            id="cockpit-chat-draft"
            data-session={props.selectedSessionId}
            ref={props.composerRef}
            rows={1}
            aria-autocomplete="list"
            aria-controls={ownsSuggestions ? "cockpit-composer-suggestions" : undefined}
            aria-activedescendant={
              ownsSuggestions && commandSuggestions[props.commandIndex]
                ? `cockpit-suggestion-${props.commandIndex}`
                : undefined
            }
            value={capture?.summary ?? props.draft}
            readOnly={Boolean(capture)}
            // A removed or switched-off channel takes no reply, so its box is off and its placeholder says why.
            disabled={
              props.historicalReadOnly ||
              Boolean(props.sessionControlBanner) ||
              channelReplyBlock(props.channelReply) !== null
            }
            aria-describedby={composerDescribedBy(visibleReason ? COMPOSER_SEND_REASON_ID : null, ownsSuggestions)}
            onChange={(event) => changeDraft(event.target.value)}
            onKeyDown={keyDown}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onPaste={props.onComposerPaste}
            placeholder={`${channelReplyPlaceholder(props.channelReply, props.channelCheck)}${
              goalRunning ? " (your message goes first, then the goal carries on)" : ""
            }`}
            title={coarse || channelConversation ? undefined : "Enter to send. Shift+Enter for a new line."}
            className={`cockpit-chat-draft block min-h-11 resize-none field-sizing-content bg-transparent text-md text-fg outline-none placeholder:text-fg-muted disabled:opacity-60 ${short && props.draft.includes("\n") ? "py-0" : "py-2.5"} ${phone ? "min-w-0 flex-1 first:pl-2" : "w-full rounded-t-md px-3"}`}
          />
          {phone ? (
            <ChatComposerPhoneActions
              props={props}
              canSubmit={canSubmit}
              submitLabel={submitLabel}
              sendButton={sendButton}
              optionsOpen={optionsOpen}
              onOpenOptions={() => setOptionsOpen(true)}
            />
          ) : (
            <div
              role="group"
              aria-label="Composer controls"
              className="flex flex-wrap items-center gap-1 px-2 pb-2 text-sm text-fg-secondary"
            >
              <ChatComposerMenus
                props={controlsProps}
                {...{ channelConversation, sources, reasoningEfforts, modelOptionsRequest }}
              />
              <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
                {reasonBesideSend ? reasonNode : null}
                {channelConversation ? null : <ChatComposerVoiceAction props={controlsProps} />}
                <Button
                  ref={sendButton}
                  type="submit"
                  variant="primary"
                  size="sm"
                  className={iconSend ? "size-9 shrink-0 px-0" : "max-w-64"}
                  title={submitLabel}
                  disabled={!canSubmit}
                  onPointerEnter={warmControlWave}
                  onFocus={warmControlWave}
                >
                  {iconSend ? <ArrowUp aria-hidden="true" className="size-5" /> : null}
                  <span className={iconSend ? "sr-only" : "truncate whitespace-nowrap"}>{submitLabel}</span>
                </Button>
                {props.hasActiveStream ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    title="Stop response (Esc)"
                    disabled={props.isStopPending}
                    onClick={() => {
                      props.onStopActiveTurn();
                      props.composerRef.current?.focus();
                    }}
                  >
                    {props.isStopPending ? "Stopping…" : "Stop response"}
                  </Button>
                ) : null}
              </div>
            </div>
          )}
        </div>
        {capture ? (
          <DeferredCapturedWorkflowReview
            {...capture}
            disabled={props.sending || props.historicalReadOnly || Boolean(props.sessionControlBanner)}
            onClear={() => props.onDraftChange("")}
          />
        ) : null}
        <div className="mt-1 empty:hidden">
          {localReady ? (
            <p role="status" className="text-xs text-fg-secondary">
              {command === "/schedule"
                ? "Open Work schedules to review and create a scheduled job."
                : command === "/timer"
                  ? "Open a reminder that stays with this conversation."
                  : "Show the current status of this conversation."}{" "}
              Nothing is sent to the model.
            </p>
          ) : null}
          {reasonBesideSend ? null : reasonNode}
        </div>
      </div>
    </form>
  );
}
