import { ChatConversationStarters } from "./ChatConversationStarters";
import { lazy, memo, type RefObject } from "react";
import { canRetryTurn } from "@goatcitadel/mission-control-shared/components/chat/chat-display-helpers";
import {
  CHAT_ATTACHMENT_PROMPT_PREVIEW_CHARS,
  chatAttachmentPromptIsPartial,
  getChatTurnRecoveryActionSummary,
  isChatTurnTerminalStatus,
  type ChatCapabilityUpgradeSuggestion,
  type ChatThreadTurnRecord,
} from "@goatcitadel/contracts";
import { NativeMessageRenderer as AssistantMessageRenderer } from "./NativeMessageRenderer";
import { getWorkflowSkillCaptureDisplay } from "@goatcitadel/mission-control-shared/components/chat/workflow-skill-capture-display";
import { ActorTimestamp } from "@goatcitadel/mission-control-shared/components/chat/ChatThreadReadingPrimitives";
import { presentChatTurnStatus } from "@goatcitadel/mission-control-shared/content/status-vocabulary";
import { formatBytes } from "@goatcitadel/mission-control-shared/content/format";
import { liveTurnStatusLabel, presentAttachmentType } from "./chat-vocabulary";
import { describeChannelMessageSource, type ChannelConversationContext } from "./channel-conversation";
import { useInChannelConversation } from "./channel-conversation-scope";
import { ChannelNewMessagesDivider } from "./ChannelNewMessagesDivider";
import { useChatStreamingPreviewSnapshot } from "@goatcitadel/mission-control-shared/state/chat-streaming-preview-store";
import type {
  MissionThreadedActiveSessionSurfaceProps,
  MissionThreadedRenderSurfaceInput,
} from "@goatcitadel/threaded-surface-core";
import { StatusBadge } from "../../ui/StatusBadge";
import { ChatBlockers } from "./ChatBlockers";
import { DeferredChatCapabilitySuggestionLine } from "./DeferredChatCapabilitySuggestionLine";
import {
  DeferredCodeModeRequestCard,
  DeferredBrowserErrandCards,
  DeferredChatLeaf,
  DeferredChatChangePlanReceipt,
  DeferredChatStreamErrorNotice,
} from "./DeferredChatLeaves";
import { DeferredChatLearning } from "./DeferredChatLearning";
import { ChatClampedUserMessage, turnAccessibleName } from "./ChatClampedUserMessage";
import { ChatRunCard } from "./ChatRunCard";
import { ChatTranscriptNotices } from "./ChatTranscriptNotices";
import { ChatTurnDetails } from "./ChatTurnDetails";
import { DeferredGeneratedMedia, getGeneratedMedia } from "./DeferredChatMedia";
import { turnReadsDraft, type TurnActions } from "./use-turn-actions";
import { useTurnSkillCapture } from "./use-turn-skill-capture";

const ChatContinueAction = lazy(async () => ({ default: (await import("./ChatContinueAction")).ChatContinueAction }));
const FailureCard = lazy(async () => ({ default: (await import("./ChatTurnFailureCard")).ChatTurnFailureCard }));
const ChatTurnThinking = lazy(async () => ({ default: (await import("./ChatTurnAnnotations")).ChatTurnThinking }));
const TurnReceipt = lazy(async () => ({ default: (await import("./ChatTurnAnnotations")).TurnReceipt }));
const ChatReminderReview = lazy(async () => ({ default: (await import("./ChatReminderReview")).ChatReminderReview }));

const RUN_DETAILS_HINT = "Use Run details under More, below this message.";

/**
 * Where a failed or partial answer's note points. A turn that cannot be resent (a channel message, or any turn of a
 * channel conversation) is not pointed at Retry or at a recovery that says to retry or resend.
 */
function recoveryHint(turn: ChatThreadTurnRecord, resendable: boolean): string {
  if (!resendable) return RUN_DETAILS_HINT;
  const recommended = turn.trace.failure?.recommendedAction;
  if (recommended) return getChatTurnRecoveryActionSummary(recommended);
  return canRetryTurn(turn) ? "Use Retry, or Run details under More, below this message." : RUN_DETAILS_HINT;
}

/**
 * Memoized so a streaming preview flush, a composer keystroke or a reasoning chunk re-renders only the turn whose
 * props changed. Callers must pass stable `actions` and callbacks.
 */
export const Turn = memo(function Turn({
  turn,
  position,
  isLatest = false,
  inlineApprovalId,
  previewText,
  streaming,
  actions,
  capabilitySuggestions,
  draftEmpty,
  continueActions,
  channel,
  newMessageCount,
  onInspectTurn,
  onOpenArtifact,
  onNewConversation,
}: {
  turn: ChatThreadTurnRecord;
  /** One-based position in the conversation, when known. */
  position?: number;
  /** The newest turn in the conversation; only it can offer Continue. */
  isLatest?: boolean;
  inlineApprovalId?: string;
  previewText: string | null;
  streaming: boolean;
  actions: TurnActions;
  /**
   * The capability suggestions this turn offers (`selectTurnCapabilitySuggestions`): the selection arrives per turn, so
   * moving it re-renders only the turns it leaves and reaches. Callers pass one shared empty list to every other turn.
   */
  capabilitySuggestions: ChatCapabilityUpgradeSuggestion[];
  /** Whether the composer is empty; it matters only to a turn that `turnReadsDraft`. */
  draftEmpty: boolean;
  /**
   * The live session surface, passed only to a stopped latest turn: Continue follows the composer's draft and send
   * state, so that one turn re-renders as the draft changes.
   */
  continueActions?: MissionThreadedActiveSessionSurfaceProps;
  /** Set in a channel conversation, so each message can say where it came from. Callers keep it stable. */
  channel?: ChannelConversationContext;
  /** When set, this turn's message is the first new one since the reader was last here. */
  newMessageCount?: number;
  onInspectTurn?: (turnId: string) => void;
  onOpenArtifact?: (turnId: string, artifactId?: string) => void;
  /** Opens a fresh conversation, offered when this one has grown too long for the model. Callers keep it stable. */
  onNewConversation?: () => void;
}) {
  const assistantText = previewText ?? turn.assistantMessage?.content ?? "";
  const generatedMedia = getGeneratedMedia(turn.generatedArtifacts);

  const failed = turn.trace.status === "failed";
  const partial = turn.trace.status === "partial";
  const stopped = turn.trace.status === "cancelled";
  const capture = getWorkflowSkillCaptureDisplay(turn.userMessage.content);
  // What someone else wrote through a channel is theirs: it is neither retried, edited nor captured as a workflow.
  const fromChannel = turn.userMessage.sourceAuthority === "external_channel";
  // In a channel conversation Retry, Edit and Continue would send words through the channel again, even the operator's
  // own desk question, so no turn offers them. The session says so before the Messaging overview has loaded.
  const inChannel = useInChannelConversation() || channel !== undefined;
  const resendable = !fromChannel && !inChannel;
  const eligibleForSkill = !actions.historicalReadOnly && !fromChannel && !streaming && turnReadsDraft(turn);
  const skillCapture = useTurnSkillCapture(turn, actions, eligibleForSkill, draftEmpty);
  const source = channel ? describeChannelMessageSource(channel, turn.userMessage.sourceAuthority) : null;
  return (
    <article
      className="group/turn mx-auto w-full max-w-3xl space-y-4 px-3 py-5 sm:px-6"
      aria-label={turnAccessibleName(capture?.summary ?? turn.userMessage.content, position)}
      data-turn-id={turn.turnId}
    >
      {newMessageCount ? <ChannelNewMessagesDivider count={newMessageCount} /> : null}
      {/* Heading navigation moves message by message; the visible "You" and "Assistant" labels stay as they are. */}
      <h2 className="sr-only">{source?.heading ?? "You said"}</h2>
      <div
        data-turn-prompt
        className="cockpit-chat-user-bubble ml-auto rounded-lg border border-line-subtle bg-raised p-3"
      >
        <p className="mb-1 text-xs font-medium text-fg-muted">
          {source?.label ?? "You"} · <ActorTimestamp timestamp={turn.userMessage.timestamp ?? ""} />
        </p>
        <ChatClampedUserMessage text={capture?.summary ?? turn.userMessage.content}>
          <AssistantMessageRenderer role="user" content={capture?.summary ?? turn.userMessage.content} />
        </ChatClampedUserMessage>
        {capture ? (
          <details>
            <summary>Captured task</summary>
            <p>{capture.request}</p>
            <p>{capture.result}</p>
          </details>
        ) : null}
        {turn.userMessage.attachments?.length ? (
          <ul aria-label="Sent attachments">
            {turn.userMessage.attachments.map((file) => (
              <li key={file.attachmentId}>
                {file.fileName} · {presentAttachmentType(file)} · {formatBytes(file.sizeBytes)}
                {chatAttachmentPromptIsPartial(file)
                  ? ` · Only its first ${CHAT_ATTACHMENT_PROMPT_PREVIEW_CHARS.toLocaleString("en-US")} characters may have been read`
                  : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      {assistantText || streaming || turn.thinking?.trim() || generatedMedia?.length ? (
        <div className="max-w-full">
          <h2 className="sr-only">Assistant reply</h2>
          <div className="mb-2 flex items-center gap-2">
            <p className="text-xs font-medium text-fg-muted">
              Assistant{" "}
              {turn.assistantMessage?.timestamp ? <ActorTimestamp timestamp={turn.assistantMessage.timestamp} /> : null}
            </p>
            {streaming ? <StatusBadge status={{ label: liveTurnStatusLabel(turn.trace), tone: "running" }} /> : null}
            {!streaming && (stopped || failed || partial) ? (
              <StatusBadge status={presentChatTurnStatus(turn.trace.status)} />
            ) : null}
          </div>
          {turn.thinking?.trim() ? (
            <DeferredChatLeaf
              label="Thought process"
              identity={turn.turnId}
              fallback={
                <p className="mb-2 text-xs text-fg-muted">
                  {!assistantText && (streaming || !isChatTurnTerminalStatus(turn.trace.status))
                    ? "Thinking…"
                    : "Loading thought process…"}
                </p>
              }
            >
              <ChatTurnThinking
                thinking={turn.thinking}
                live={streaming || !isChatTurnTerminalStatus(turn.trace.status)}
                answerStarted={Boolean(assistantText)}
              />
            </DeferredChatLeaf>
          ) : null}
          {assistantText ? (
            <AssistantMessageRenderer
              role="assistant"
              content={assistantText}
              running={streaming}
              previewPaced={previewText !== null}
              streamTurnId={turn.turnId}
            />
          ) : streaming && !turn.thinking?.trim() ? (
            <p className="text-sm text-fg-muted">Preparing response…</p>
          ) : null}
          {generatedMedia?.length ? <DeferredGeneratedMedia turnId={turn.turnId} artifacts={generatedMedia} /> : null}
          {stopped && assistantText && !streaming ? (
            <p className="mt-1 text-xs text-fg-muted" role="note">
              Stopped — partial answer
            </p>
          ) : null}
          {/* Continue sends a message, which a channel conversation would deliver or post to the channel. */}
          {continueActions && isLatest && stopped && assistantText && !streaming && resendable ? (
            <DeferredChatLeaf
              label="Continue"
              identity={turn.turnId}
              fallback={
                <p aria-busy="true" className="mt-2 text-xs text-fg-muted">
                  Loading continuation controls…
                </p>
              }
            >
              <ChatContinueAction turn={turn} isLatest={isLatest} actions={continueActions} />
            </DeferredChatLeaf>
          ) : null}
          {turn.assistantMessage && !streaming ? (
            <DeferredChatLeaf
              label="Message details"
              identity={turn.turnId}
              fallback={<p className="mt-2 text-xs text-fg-muted">{presentChatTurnStatus(turn.trace.status).label}</p>}
            >
              <TurnReceipt turn={turn} onInspectTurn={onInspectTurn} />
            </DeferredChatLeaf>
          ) : null}
        </div>
      ) : !failed && !partial ? (
        <p className="text-xs text-fg-muted">{presentChatTurnStatus(turn.trace.status).label}</p>
      ) : null}
      {failed || partial ? (
        <DeferredChatLeaf
          label="Response recovery"
          identity={turn.turnId}
          fallback={
            <p aria-busy="true" className="text-sm text-fg-muted">
              Loading response recovery…
            </p>
          }
        >
          <FailureCard
            failed={failed}
            answered={Boolean(assistantText)}
            failureClass={turn.trace.failure?.failureClass}
            hint={recoveryHint(turn, resendable)}
            providerId={turn.trace.routing?.effectiveProviderId}
            onNewConversation={actions.historicalReadOnly ? undefined : onNewConversation}
          />
        </DeferredChatLeaf>
      ) : null}
      {/* Its own row, not inside the reply: the request waits for the operator before any reply text exists. */}
      <DeferredCodeModeRequestCard
        turn={turn}
        workspaceId={actions.workspaceId}
        onRefreshThread={actions.onRefreshThread}
      />
      <DeferredBrowserErrandCards toolRuns={turn.toolRuns} approvals={actions} />
      {actions.onCapabilitySuggestionAction && actions.onDismissCapabilitySuggestion ? (
        <DeferredChatCapabilitySuggestionLine
          turnId={turn.turnId}
          suggestions={capabilitySuggestions}
          onAction={actions.onCapabilitySuggestionAction}
          onDismiss={actions.onDismissCapabilitySuggestion}
        />
      ) : null}
      {turn.assistantMessage ||
      turn.toolRuns.length ||
      turn.citations.length ||
      turn.generatedArtifacts?.length ||
      turn.trace.failure ||
      isChatTurnTerminalStatus(turn.trace.status) ? (
        <ChatTurnDetails
          turn={turn}
          inlineApprovalId={inlineApprovalId}
          answerContent={assistantText}
          streaming={streaming}
          readOnly={actions.historicalReadOnly}
          resendBlocked={!resendable}
          latest={isLatest}
          actions={{
            ...actions,
            onSaveAsSkill: skillCapture.onSaveAsSkill,
            onOpenRunDetails: onInspectTurn ?? actions.onOpenRunDetails,
            onOpenGeneratedArtifact: onOpenArtifact ?? actions.onOpenGeneratedArtifact,
          }}
        />
      ) : null}
      {skillCapture.control}
      <DeferredChatLearning
        turn={turn}
        workspaceId={actions.workspaceId}
        streaming={streaming}
        readOnly={actions.historicalReadOnly}
      />
    </article>
  );
});

export type TranscriptFooterContext = {
  renderedTurns?: readonly ChatThreadTurnRecord[];
  props: MissionThreadedActiveSessionSurfaceProps;
  receipt?: MissionThreadedRenderSurfaceInput["changePlanReceipt"];
  gatewayUnavailable?: boolean;
  preview: ReturnType<typeof useChatStreamingPreviewSnapshot>;
  pendingTurnId: string | null | undefined;
  hasPreviewTurn: boolean;
  visibleTurns: ChatThreadTurnRecord[];
  latestTurn?: ChatThreadTurnRecord;
  onInspectTurn?: (turnId: string) => void;
  onInspectRun?: (turnId: string) => void;
  threadEndRef: RefObject<HTMLDivElement | null>;
  jumpToLatest: () => void;
};

export function ChatTranscriptEmpty({ context }: { context?: TranscriptFooterContext }) {
  const props = context?.props;
  // CH-04: while the first message is sending, the footer shows the pending turn; nothing else belongs here.
  if (props && (props.hasActiveStream || props.optimisticUserMessage || context?.pendingTurnId)) return null;
  if (!props || props.loading || context?.gatewayUnavailable || !props.selectedSessionId || !props.thread)
    return (
      <p className="p-5 text-center text-sm text-fg-muted">
        {props?.loading
          ? "Loading messages…"
          : context?.gatewayUnavailable
            ? "Messages can’t load while GoatCitadel is unreachable."
            : "No messages in this view."}
      </p>
    );
  return <ChatConversationStarters props={props} />;
}

export function ChatTranscriptFooter({ context }: { context?: TranscriptFooterContext }) {
  if (!context) return null;
  const {
    props,
    receipt,
    preview,
    pendingTurnId,
    hasPreviewTurn,
    visibleTurns,
    latestTurn,
    onInspectRun,
    onInspectTurn,
  } = context;
  const renderedTurns = context.renderedTurns ?? visibleTurns;
  const hasRenderedPreviewTurn = context.renderedTurns
    ? renderedTurns.some((turn) => turn.turnId === pendingTurnId)
    : hasPreviewTurn;
  return (
    <>
      <div className="mx-auto max-w-3xl px-3 pb-3 sm:px-6">
        {props.optimisticUserMessage &&
        !renderedTurns.some(
          (turn) => turn.userMessage.messageId === props.optimisticUserMessage?.canonicalMessageId,
        ) ? (
          // The message being sent looks like the user bubble it becomes, with a Sending badge until it is saved.
          <div className="cockpit-chat-user-bubble ml-auto rounded-lg border border-line-subtle bg-raised p-3">
            <h2 className="sr-only">You said</h2>
            <div className="mb-1 flex items-center gap-2">
              <p className="text-xs font-medium text-fg-muted">You</p>
              <StatusBadge status={{ label: "Sending", tone: "running" }} />
            </div>
            <AssistantMessageRenderer role="user" content={props.optimisticUserMessage.content} />
          </div>
        ) : null}
        {pendingTurnId && !hasRenderedPreviewTurn && preview?.visibleText ? (
          <div className="py-4">
            <AssistantMessageRenderer
              role="assistant"
              content={preview.visibleText}
              running
              previewPaced
              streamTurnId={pendingTurnId}
            />
          </div>
        ) : null}
        <ChatRunCard
          props={props}
          turnId={latestTurn?.turnId}
          durableRunId={latestTurn?.trace.durable?.runId}
          onInspect={
            latestTurn && (onInspectRun ?? onInspectTurn)
              ? () => (onInspectRun ?? onInspectTurn)?.(latestTurn.turnId)
              : undefined
          }
        />
        <ChatTranscriptNotices notices={props.notices} selectedSessionId={props.selectedSessionId} />
        {receipt && !receipt.dismissed ? (
          <DeferredChatChangePlanReceipt
            receipt={receipt}
            sessionId={props.selectedSessionId ?? undefined}
            pendingApprovalId={props.pendingApproval?.approvalId}
            draftControls={props}
            onUpdated={props.onRefreshThread}
          />
        ) : null}
        {props.onReviewReminder &&
        !props.historicalReadOnly &&
        latestTurn &&
        latestTurn.trace.sessionId === props.selectedSessionId &&
        latestTurn.toolRuns.some((run) => run.toolName === "chat.reminder.preview" && run.status === "executed") ? (
          <DeferredChatLeaf label="Reminder review" identity={latestTurn.turnId} loadingVisible={false}>
            <ChatReminderReview turn={latestTurn} onReview={props.onReviewReminder} />
          </DeferredChatLeaf>
        ) : null}
        <ChatBlockers key={props.selectedSessionId} props={props} latestTurn={latestTurn} />
        {props.streamError && latestTurn?.trace.status !== "failed" && latestTurn?.trace.status !== "partial" ? (
          <DeferredChatStreamErrorNotice
            sessionId={props.selectedSessionId}
            error={props.streamError}
            source={props.streamErrorSource}
            onReload={props.onRefreshThread}
          />
        ) : null}
      </div>
      <div ref={context.threadEndRef} aria-hidden="true" className="h-px" />
    </>
  );
}
