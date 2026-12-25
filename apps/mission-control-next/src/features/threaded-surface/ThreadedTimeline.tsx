import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { WorkflowSkillCaptureControl } from "./WorkflowSkillCaptureControl";
import { type ChatThreadSystemNoticeRecord, type ChatThreadTurnRecord } from "@goatcitadel/contracts";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { ChatOptimisticUserMessage } from "@goatcitadel/mission-control-shared/components/chat/ChatOptimisticUserMessage";
import { SurfaceReconnectBanner } from "@goatcitadel/mission-control-shared/components/chat/SurfaceReconnectBanner";
import { focusPendingUserInputControl } from "@goatcitadel/mission-control-shared/components/chat/ChatPendingUserInputPanel";
import { toTitleCase } from "@goatcitadel/mission-control-shared/components/chat/chat-display-helpers";
import {
  ChatThreadDelegationSummary,
  ChatThreadNotices,
  ChatThreadSystemNoticeCard,
  ChatThreadTurnCard,
  ChatThreadWindowGap,
  THREAD_WINDOW_SIZE,
  buildThreadWindow,
  resolveEffectiveWindowStart,
  stepWindowStartBack,
  type ChatThreadWindowItem,
} from "@goatcitadel/mission-control-shared/components/chat/ChatThreadPrimitives";
import { useScrollToBottom } from "@goatcitadel/mission-control-shared/components/chat/useScrollToBottom";
import {
  useChannelActivitySnapshot,
  type ChannelActivitySnapshot,
} from "@goatcitadel/mission-control-shared/state/channel-activity-store";
import { useChatStreamingPreviewSnapshot } from "@goatcitadel/mission-control-shared/state/chat-streaming-preview-store";
import { useEscapeToStopStream } from "./useEscapeToStopStream";
import { useOptionalStableHandler, useStableHandler } from "./useStableHandler";
import { FocusedActiveWorkSummary, deriveFocusedActiveWorkState } from "./FocusedActiveWorkSummary";
import { ThreadBlockingPrompt } from "./ThreadBlockingPrompt";
import { ChatFirstMessageCanvas } from "./ChatFirstMessageCanvas";
import { CanvasPinnedPanel, CanvasTurnWidgets } from "../../cockpit/areas/chat/canvas/CanvasSession";
import { useSessionCanvas } from "../../cockpit/areas/chat/canvas/use-session-canvas";
import { ThreadCitationList } from "./ThreadCitationList";
import "./styles/focused-active-work.css";
import "./styles/tool-result-preview.css";

/**
 * The persisted turn array retains branch siblings, so its tail is not
 * necessarily the conversation branch the operator is currently following.
 * Keep chronological-tail reads for timeline ordering and scroll signals, but
 * derive the single focused work projection from the selected/active branch.
 */
export function resolveFocusedActiveTurn(
  thread:
    | {
        selectedTurnId?: string | null;
        activeLeafTurnId?: string | null;
        turns: readonly ChatThreadTurnRecord[];
      }
    | null
    | undefined,
): ChatThreadTurnRecord | null {
  if (!thread) {
    return null;
  }
  const currentTurnId = thread.selectedTurnId ?? thread.activeLeafTurnId;
  return thread.turns.find((turn) => turn.turnId === currentTurnId) ?? thread.turns.at(-1) ?? null;
}

export function resolvePendingBlockerTurnId(
  thread: MissionThreadedActiveSessionSurfaceProps["thread"],
  pendingApproval: MissionThreadedActiveSessionSurfaceProps["pendingApproval"],
  pendingUserInput: MissionThreadedActiveSessionSurfaceProps["pendingUserInput"],
): string | null {
  if (!thread || (!pendingApproval && !pendingUserInput)) {
    return null;
  }
  if (pendingUserInput?.turnId && thread.turns.some((turn) => turn.turnId === pendingUserInput.turnId)) {
    return pendingUserInput.turnId;
  }
  if (pendingApproval?.approvalId) {
    const approvalTurn = [...thread.turns]
      .reverse()
      .find((turn) =>
        [...turn.toolRuns, ...turn.trace.toolRuns].some((toolRun) => toolRun.approvalId === pendingApproval.approvalId),
      );
    if (approvalTurn) {
      return approvalTurn.turnId;
    }
  }
  return thread.activeLeafTurnId ?? thread.selectedTurnId ?? thread.turns.at(-1)?.turnId ?? null;
}

function ChannelActivityBadge({ activity }: { activity: ChannelActivitySnapshot | null }) {
  if (!activity) {
    return null;
  }
  return (
    <span
      className={`mc-next-thread-channel-activity phase-${activity.phase}`}
      title={`${activity.label} on ${activity.channelKey ?? "channel"}`}
      aria-label={`Channel activity: ${activity.label}`}
    >
      <span aria-hidden="true">{activity.emoji}</span>
      <span>{activity.label}</span>
    </span>
  );
}

/*
 * Each turn subscribes to channel activity on its own. Keeping the store
 * subscription out of ThreadedTimeline keeps `renderUserMetaAddon` stable, so
 * a realtime activity event (possibly for another session) no longer
 * invalidates the memo of every visible turn card.
 */
function TurnChannelActivityBadge({ sessionId, messageId }: { sessionId: string | null; messageId: string }) {
  const activity = useChannelActivitySnapshot(sessionId, messageId);
  return <ChannelActivityBadge activity={activity} />;
}

const GROUPING_WINDOW_MS = 2 * 60 * 1000;
const STREAM_SCROLL_CHARACTER_BUCKET = 128;

function isTurnGroupedWith(previous: ChatThreadTurnRecord, current: ChatThreadTurnRecord): boolean {
  const previousActor = previous.userMessage.actorId;
  const currentActor = current.userMessage.actorId;
  if (!previousActor || previousActor !== currentActor) {
    return false;
  }
  const previousTime = Date.parse(previous.userMessage.timestamp);
  const currentTime = Date.parse(current.userMessage.timestamp);
  if (Number.isNaN(previousTime) || Number.isNaN(currentTime)) {
    return false;
  }
  return Math.abs(currentTime - previousTime) <= GROUPING_WINDOW_MS;
}

// Counts lines without split("\n")'s per-call array allocation: this runs on
// every streaming-preview flush (~60/s) against text that grows all turn, so
// the signal computation must stay allocation-free.
export function countVisibleLines(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  let lines = 1;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    lines += 1;
  }
  return lines;
}

export function resolveStreamingPreviewScrollSignal(
  preview: MissionThreadedActiveSessionSurfaceProps["streamingPreview"],
  activeStreamingTurnId: string | null | undefined,
): string | null {
  if (!preview) {
    return activeStreamingTurnId ?? null;
  }
  const visibleLineCount = countVisibleLines(preview.visibleText);
  const visibleCharacterBucket = Math.floor(preview.visibleText.length / STREAM_SCROLL_CHARACTER_BUCKET);
  return [preview.turnId, visibleLineCount, visibleCharacterBucket].join(":");
}

export interface StreamPhaseState {
  turnId: string | null;
  thinkingLength: number;
  textLength: number;
  phase: "thinking" | "answering" | "idle";
}

export const INITIAL_STREAM_PHASE: StreamPhaseState = { turnId: null, thinkingLength: 0, textLength: 0, phase: "idle" };

/**
 * Advances the streaming turn's current phase from how its reasoning and answer text grew.
 * Whichever grew last decides the phase, so a later reasoning pass after intermediate answer
 * text (multi-pass tool turns) is announced again. Same inputs return the same state.
 */
export function advanceStreamPhase(
  previous: StreamPhaseState,
  turnId: string | null,
  thinkingLength: number,
  textLength: number,
): StreamPhaseState {
  if (turnId !== previous.turnId) {
    const phase = textLength > 0 ? "answering" : thinkingLength > 0 ? "thinking" : "idle";
    return { turnId, thinkingLength, textLength, phase };
  }
  if (thinkingLength === previous.thinkingLength && textLength === previous.textLength) {
    return previous;
  }
  // When both grew in one update the order is unknown; answer text is the safer announcement.
  const phase =
    textLength > previous.textLength
      ? "answering"
      : thinkingLength > previous.thinkingLength
        ? "thinking"
        : previous.phase;
  return { turnId, thinkingLength, textLength, phase };
}

export type ThreadedTimelineItem =
  | ChatThreadWindowItem
  | { kind: "system_notice"; key: string; notice: ChatThreadSystemNoticeRecord }
  | { kind: "system_notice_gap"; key: string; hiddenCount: number };

export const THREAD_TIMELINE_CONTENT_LIMIT = 100;
const EMPTY_SYSTEM_NOTICES: ChatThreadSystemNoticeRecord[] = [];

/**
 * Merges retained system notices into the selected, windowed conversation
 * path without reordering turns or making notices branch participants.
 */
export function mergeSystemNoticesIntoThreadWindow(
  windowItems: ChatThreadWindowItem[],
  systemNotices: ChatThreadSystemNoticeRecord[],
  alreadyHiddenSystemNoticeCount = 0,
): ThreadedTimelineItem[] {
  const orderedNotices = [...systemNotices].sort((left, right) => {
    const timestampOrder = toTimelineTimestamp(left.message.timestamp) - toTimelineTimestamp(right.message.timestamp);
    return timestampOrder || left.noticeId.localeCompare(right.noticeId);
  });
  const visibleTurnCount = windowItems.filter((item) => item.kind === "turn").length;
  const noticeBudget = Math.max(0, Math.min(THREAD_WINDOW_SIZE, THREAD_TIMELINE_CONTENT_LIMIT - visibleTurnCount));
  const locallyHiddenNoticeCount = Math.max(0, orderedNotices.length - noticeBudget);
  const hiddenNoticeCount = Math.max(0, alreadyHiddenSystemNoticeCount) + locallyHiddenNoticeCount;
  const notices = locallyHiddenNoticeCount > 0 ? orderedNotices.slice(locallyHiddenNoticeCount) : orderedNotices;
  const merged: ThreadedTimelineItem[] = hiddenNoticeCount
    ? [{ kind: "system_notice_gap", key: "system-notice-gap", hiddenCount: hiddenNoticeCount }]
    : [];
  let noticeIndex = 0;
  for (const item of windowItems) {
    if (item.kind === "gap") {
      merged.push(item);
      continue;
    }
    const turnTimestamp = toTimelineTimestamp(item.turn.userMessage.timestamp);
    while (
      noticeIndex < notices.length &&
      toTimelineTimestamp(notices[noticeIndex]!.message.timestamp) <= turnTimestamp
    ) {
      const notice = notices[noticeIndex++]!;
      merged.push({ kind: "system_notice", key: `system-notice:${notice.noticeId}`, notice });
    }
    merged.push(item);
  }
  while (noticeIndex < notices.length) {
    const notice = notices[noticeIndex++]!;
    merged.push({ kind: "system_notice", key: `system-notice:${notice.noticeId}`, notice });
  }
  return merged;
}

function toTimelineTimestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

export function ThreadedTimeline({
  props,
  onOpenActivity,
  onOpenUniversalRunDetail,
  onReviewChangePlan,
}: {
  props: MissionThreadedActiveSessionSurfaceProps;
  onOpenActivity?: (turnId?: string) => void;
  onOpenUniversalRunDetail?: (runId: string) => void;
  onReviewChangePlan?: (plan: import("@goatcitadel/contracts").ChangePlanRecord) => void;
}) {
  const shellRef = useRef<HTMLDivElement | null>(null);
  const [manualWindowStart, setManualWindowStart] = useState<number | null>(null);
  const lastTurn = props.thread?.turns.at(-1) ?? null;
  const activeWorkTurn = resolveFocusedActiveTurn(props.thread);
  const threadTurnCount = props.thread?.turns.length ?? 0;
  const systemNotices = props.thread?.systemNotices ?? EMPTY_SYSTEM_NOTICES;
  const latestSystemNotice = systemNotices.at(-1) ?? null;
  const optimisticUserMessage = props.optimisticUserMessage ?? null;
  const canonicalMessageIds = useMemo(
    () => new Set((props.thread?.turns ?? []).map((turn) => turn.userMessage.messageId)),
    [props.thread?.turns],
  );
  const visibleOptimisticUserMessage =
    optimisticUserMessage &&
    !canonicalMessageIds.has(optimisticUserMessage.messageId) &&
    (!optimisticUserMessage.canonicalMessageId || !canonicalMessageIds.has(optimisticUserMessage.canonicalMessageId))
      ? optimisticUserMessage
      : null;
  const hasThreadContent = threadTurnCount > 0 || systemNotices.length > 0 || Boolean(visibleOptimisticUserMessage);
  const latestConversationTimestamp = lastTurn
    ? toTimelineTimestamp(lastTurn.assistantMessage?.timestamp ?? lastTurn.userMessage.timestamp)
    : Number.NEGATIVE_INFINITY;
  const latestSystemNoticeTimestamp = latestSystemNotice
    ? toTimelineTimestamp(latestSystemNotice.message.timestamp)
    : Number.NEGATIVE_INFINITY;
  const systemNoticeIsLatest = Boolean(
    latestSystemNotice && latestSystemNoticeTimestamp >= latestConversationTimestamp,
  );
  const latestTurnId = visibleOptimisticUserMessage
    ? `optimistic:${visibleOptimisticUserMessage.messageId}`
    : systemNoticeIsLatest
      ? `system-notice:${latestSystemNotice!.noticeId}`
      : (props.thread?.activeLeafTurnId ?? lastTurn?.turnId ?? null);
  const latestTraceStatus = visibleOptimisticUserMessage
    ? props.streamStatus
    : systemNoticeIsLatest
      ? "completed"
      : (lastTurn?.trace.status ?? null);
  const sessionId = props.thread?.sessionId ?? visibleOptimisticUserMessage?.sessionId ?? null;
  const canvas = useSessionCanvas(
    props.mode === "chat" ? (props.thread?.sessionId ?? null) : null,
    props.workspaceId,
    props.mode === "chat" &&
      Boolean(
        props.thread?.hasCanvasWidgets ||
        props.thread?.turns.some((turn) => turn.generatedArtifacts?.some((artifact) => artifact.kind === "canvas")),
      ),
  );
  const addCanvasDraft = (text: string) => {
    if (props.draft?.trim() || props.historicalReadOnly || props.sending) return false;
    props.onDraftChange(text);
    props.composerRef.current?.focus();
    return true;
  };
  const pendingBlockerTurnId = useMemo(
    () => resolvePendingBlockerTurnId(props.thread, props.pendingApproval, props.pendingUserInput),
    [props.pendingApproval, props.pendingUserInput, props.thread],
  );
  /*
   * The host's `props.streamingPreview` only updates on stream start/stop now
   * (see useChatStreamingPreviewState.ts) -- the live, per-flush value comes
   * from this subscription instead, so only this component (and the turn
   * card it feeds) re-renders per flush rather than the whole host+shell.
   * `props.streamingPreview` is kept as the deprecated fallback for the
   * moment nothing has been published yet for this session (e.g. the very
   * first render before message_start, or a test harness that still passes
   * the prop directly instead of publishing to the store).
   */
  const subscribedStreamingPreview = useChatStreamingPreviewSnapshot(sessionId);
  const streamingPreview = subscribedStreamingPreview ?? props.streamingPreview;
  const selectedContextTurnIdSet = useMemo(
    () => new Set(props.selectedContextTurnIds ?? []),
    [props.selectedContextTurnIds],
  );
  const windowPinnedTurnIds = useMemo(() => {
    const selectedContextTurnIds = props.selectedContextTurnIds ?? [];
    return pendingBlockerTurnId && !selectedContextTurnIds.includes(pendingBlockerTurnId)
      ? [...selectedContextTurnIds, pendingBlockerTurnId]
      : selectedContextTurnIds;
  }, [pendingBlockerTurnId, props.selectedContextTurnIds]);
  const renderUserMetaAddon = useCallback(
    (turn: ChatThreadTurnRecord) => (
      <TurnChannelActivityBadge sessionId={sessionId} messageId={turn.userMessage.messageId} />
    ),
    [sessionId],
  );
  const renderCitationList = useCallback(
    (turn: ChatThreadTurnRecord) => <ThreadCitationList citations={turn.citations} />,
    [],
  );

  /*
   * The controller host rebuilds every handler per render (and renders at
   * animation-frame cadence during streaming). Stable wrappers keep
   * ChatThreadTurnCard's memo effective so only the streaming card re-renders
   * per preview flush.
   */
  const onToggleContextTurn = useStableHandler(props.onToggleContextTurn);
  const onSelectTurn = useStableHandler(props.onSelectTurn);
  const onStartNewThreadFromTurn = useStableHandler(props.onStartNewThreadFromTurn);
  const onSwitchBranch = useStableHandler(props.onSwitchBranch);
  const onRetryTurn = useStableHandler(props.onRetryTurn);
  const onEditTurn = useStableHandler(props.onEditTurn);
  const onOpenRunDetails = useStableHandler(props.onOpenRunDetails);
  const onOpenGeneratedArtifact = useStableHandler(props.onOpenGeneratedArtifact);
  const onCreateGeneratedArtifact = useStableHandler(props.onCreateGeneratedArtifact);
  const onCreateGeneratedArtifactVersion = useStableHandler(props.onCreateGeneratedArtifactVersion);
  const onStopStreamingTurn = useStableHandler(props.onStopActiveTurn);
  const onOpenUniversalRunDetailStable = useOptionalStableHandler(onOpenUniversalRunDetail);
  const onReviewChangePlanStable = useOptionalStableHandler(onReviewChangePlan);
  const prepareSkillCapture = useStableHandler((prompt: string) => {
    props.onDraftChange(prompt);
    props.composerRef.current?.focus();
  });
  const draftEmpty = !props.draft.trim();
  const renderSkillCapture = useCallback(
    (turn: ChatThreadTurnRecord) =>
      sessionId ? (
        <WorkflowSkillCaptureControl
          turn={turn}
          sessionId={sessionId}
          workspaceId={props.workspaceId}
          draftEmpty={draftEmpty}
          onReviewPlan={onReviewChangePlanStable}
          onPrepare={prepareSkillCapture}
        />
      ) : null,
    [sessionId, props.workspaceId, draftEmpty, onReviewChangePlanStable, prepareSkillCapture],
  );
  useEscapeToStopStream({
    enabled: Boolean(props.sending && props.hasActiveStream),
    onStop: onStopStreamingTurn,
  });
  const defaultWindowStart = Math.max(0, threadTurnCount - THREAD_WINDOW_SIZE);

  /*
   * While the operator has scrolled away from the bottom (followOutput ===
   * false), the window start must freeze so newly appended turns don't
   * unmount the oldest turn under the reader and defeat scroll anchoring.
   *
   * `unfrozenWindowStartRef` mirrors `defaultWindowStart` only while
   * `props.followOutput` is true for THIS render (a plain render-time write,
   * not an effect), so it always holds "the live default as of the most
   * recent render where the operator was still following."
   *
   * React 18 auto-batches same-task updates, so a single commit can carry
   * BOTH `followOutput: true -> false` AND turn-count growth (e.g. an
   * IntersectionObserver flip and a stream turn arrival landing in one
   * browser task). Gating the mirror write on the CURRENT render's
   * `followOutput` (rather than writing unconditionally every render) means
   * the render that first observes the flip to false leaves the mirror
   * holding the value from the last render where following was still true —
   * the pre-growth anchor — instead of overwriting it with this render's own
   * post-growth default.
   *
   * The freeze is captured synchronously in the render body (not in an
   * effect) so this same render's `effectiveWindowStart` immediately reads
   * the frozen value: an effect-only capture would still display the live
   * (post-growth) default for one render, since effects commit after render.
   * This mirrors how release below already works (read directly from
   * `props.followOutput`, not gated behind an effect).
   */
  const unfrozenWindowStartRef = useRef(defaultWindowStart);
  if (props.followOutput) {
    unfrozenWindowStartRef.current = defaultWindowStart;
  }
  const frozenWindowStartRef = useRef<number | null>(null);
  if (props.followOutput) {
    frozenWindowStartRef.current = null;
  } else if (frozenWindowStartRef.current === null) {
    frozenWindowStartRef.current = unfrozenWindowStartRef.current;
  }

  const effectiveWindowStart = resolveEffectiveWindowStart({
    manualWindowStart,
    frozenWindowStart: props.followOutput ? null : frozenWindowStartRef.current,
    defaultWindowStart,
  });
  const windowedThreadItems = useMemo(
    () =>
      buildThreadWindow({
        turns: props.thread?.turns ?? [],
        windowStart: effectiveWindowStart,
        selectedTurnId: props.selectedTurnId,
        contextTurnIds: windowPinnedTurnIds,
        streamingTurnId: props.activeStreamingTurnId ?? streamingPreview?.turnId ?? null,
      }),
    [
      effectiveWindowStart,
      props.activeStreamingTurnId,
      props.selectedTurnId,
      streamingPreview?.turnId,
      props.thread?.turns,
      windowPinnedTurnIds,
    ],
  );
  const timelineItems = useMemo(
    () =>
      mergeSystemNoticesIntoThreadWindow(
        windowedThreadItems,
        systemNotices,
        props.thread?.systemNoticeHiddenCount ?? 0,
      ),
    [props.thread?.systemNoticeHiddenCount, systemNotices, windowedThreadItems],
  );
  // `streamError` is the controller's single UI-error channel, so it also
  // carries failures from model changes, attachments, exports, and other
  // non-stream controls. Only outbound chat transport failures belong in the
  // compact active-work and live-status projections. An explicit stream error
  // remains authoritative even when a legacy caller did not provide a source.
  const hasExplicitNonStreamError = Boolean(
    props.streamErrorSource && props.streamErrorSource !== "send" && props.streamErrorSource !== "edit",
  );
  const streamTransportError =
    props.streamErrorSource === "send" || props.streamErrorSource === "edit" ? props.streamError : null;
  // A legacy caller can report an error stream without a source, so preserve
  // that as authoritative. An explicit non-stream source, however, must not
  // turn its global UI error into a failed Chat response even if an older host
  // still reports streamStatus="error".
  const effectiveStreamStatus =
    hasExplicitNonStreamError && props.streamStatus === "error" ? "idle" : props.streamStatus;
  const hasStreamError = effectiveStreamStatus === "error" || Boolean(streamTransportError?.trim());
  // Streamed reasoning gets one stable phase announcement in this single live
  // region (the thinking disclosure itself stays non-live): the string only
  // changes when the phase does, never per reasoning delta.
  const streamingTurnId = props.activeStreamingTurnId ?? streamingPreview?.turnId ?? null;
  const streamingTurn = streamingTurnId
    ? props.thread?.turns.find((turn) => turn.turnId === streamingTurnId)
    : undefined;
  // "Adjust state while rendering": the phase depends on how the previous render's lengths grew.
  const [streamPhase, setStreamPhase] = useState(INITIAL_STREAM_PHASE);
  const nextStreamPhase = advanceStreamPhase(
    streamPhase,
    streamingTurnId,
    streamingTurn?.thinking?.length ?? 0,
    streamingPreview?.turnId === streamingTurnId && streamingPreview?.visibleText
      ? streamingPreview.visibleText.length
      : (streamingTurn?.assistantMessage?.content?.length ?? 0),
  );
  if (nextStreamPhase !== streamPhase) {
    setStreamPhase(nextStreamPhase);
  }
  const streamingTurnIsThinking = nextStreamPhase.phase === "thinking";
  const queuedSuffix = props.queuedCount > 0 ? ` with ${props.queuedCount} queued` : "";
  const liveStatus = props.isStopPending
    ? "Stopping response. Waiting for confirmation."
    : hasStreamError
      ? "Chat response could not be completed. Use the composer to try again or open Activity for details."
      : effectiveStreamStatus === "streaming" && streamingTurnIsThinking
        ? `${toTitleCase(props.mode)} model is thinking${queuedSuffix}.`
        : effectiveStreamStatus === "streaming"
          ? `${toTitleCase(props.mode)} response streaming${queuedSuffix}.`
          : effectiveStreamStatus === "queued"
            ? `${toTitleCase(props.mode)} turn queued.`
            : effectiveStreamStatus === "connecting"
              ? `${toTitleCase(props.mode)} stream connecting.`
              : "";
  const streamingPreviewSignal = resolveStreamingPreviewScrollSignal(streamingPreview, props.activeStreamingTurnId);
  const activeWorkState = deriveFocusedActiveWorkState({
    // A locally submitted message is new work; a previous terminal turn must
    // not suppress its admission feedback or become its retry target.
    turn: visibleOptimisticUserMessage ? null : activeWorkTurn,
    streamStatus: effectiveStreamStatus,
    streamError: streamTransportError,
    pendingApproval: props.pendingApproval,
    pendingUserInput: props.pendingUserInput,
  });
  const displayActiveWorkState = activeWorkState
    ? {
        ...activeWorkState,
        ...(props.isStopPending
          ? { kind: "running" as const, title: "Stopping…", detail: "Waiting for the Gateway to confirm cancellation." }
          : visibleOptimisticUserMessage && activeWorkState.kind === "running"
            ? { title: "Sending…", detail: "Waiting for your request to be accepted." }
            : {}),
        canStop:
          activeWorkState.canStop && (props.hasActiveStream || Boolean(activeWorkState.turnId)) && !props.isStopPending,
      }
    : null;
  const openActivity = () => {
    if (onOpenActivity) {
      onOpenActivity(activeWorkState?.turnId);
      return;
    }
    if (activeWorkState?.turnId) {
      onOpenRunDetails(activeWorkState.turnId);
    }
  };
  const previewHasText = Boolean(streamingPreview?.visibleText);
  const conversationMessageIds = useMemo(
    () =>
      (props.thread?.turns ?? [])
        .filter((turn) => turn.branch?.isSelectedPath !== false)
        .flatMap((turn) => [
          `${turn.turnId}:user`,
          ...(turn.assistantMessage || (streamingPreview?.turnId === turn.turnId && previewHasText)
            ? [`${turn.turnId}:assistant`]
            : []),
        ]),
    [props.thread?.turns, streamingPreview?.turnId, previewHasText],
  );
  const { scrollRef, threadEndRef, handleThreadScroll, jumpToLatest, newMessageCount } = useScrollToBottom({
    followOutput: props.followOutput,
    onBottomStateChange: props.onBottomStateChange,
    signals: {
      sessionId,
      conversationMessageIds,
      threadTurnCount: threadTurnCount + systemNotices.length + (visibleOptimisticUserMessage ? 1 : 0),
      latestTurnId,
      latestTraceStatus,
      latestTurnToolRunCount: lastTurn?.toolRuns.length ?? 0,
      noticeCount: props.notices.length,
      queuedCount: props.queuedCount,
      streamStatus: effectiveStreamStatus,
      streamingPreviewSignal,
      streamError: streamTransportError,
    },
  });
  const jumpToLatestLabel = props.pendingApproval
    ? "Jump to approval"
    : props.pendingUserInput
      ? "Jump to answer prompt"
      : newMessageCount > 0
        ? `Jump to latest · ${newMessageCount} new message${newMessageCount === 1 ? "" : "s"}`
        : "Jump to latest";
  const jumpToCurrentTarget = useCallback(() => {
    if (!pendingBlockerTurnId) {
      jumpToLatest();
      return;
    }
    const turnElement = Array.from(scrollRef.current?.querySelectorAll<HTMLElement>("[data-turn-id]") ?? []).find(
      (element) => element.dataset.turnId === pendingBlockerTurnId,
    );
    if (!turnElement) {
      jumpToLatest();
      return;
    }
    turnElement.scrollIntoView({ block: "center", behavior: "auto" });
    onSelectTurn(pendingBlockerTurnId);
  }, [jumpToLatest, onSelectTurn, pendingBlockerTurnId, scrollRef]);

  const showHiddenTurns = useCallback(() => {
    // Step back one page rather than jumping to index 0: expanding history should
    // stay bounded instead of abandoning the window and mounting the whole thread.
    setManualWindowStart((current) => stepWindowStartBack(current, effectiveWindowStart));
  }, [effectiveWindowStart]);

  /*
   * Reset windowing state on an actual session change, not on mount: the
   * render-body freeze capture above (lines ~348-357) also runs on the mount
   * render — like all render-body writes, not just effects — so it may
   * already have populated `frozenWindowStartRef` for this session by the
   * time this effect first runs. Comparing against the previous session id
   * (rather than keying off identity alone) ensures this only clears state
   * when the session genuinely switches, not on the initial mount.
   *
   * Deliberately not cleared here: `unfrozenWindowStartRef`. Its stale value
   * survives the session switch, but that's safe because
   * useChatThreadController.ts re-arms `props.followOutput` to true on
   * session change, which (a) makes the render-body capture above rewrite
   * `unfrozenWindowStartRef` from the new session's live default on the very
   * next render, and (b) forces `frozenWindowStartRef` back to null in the
   * same pass. Any interim frame that could still read the stale value is
   * further guarded by `resolveEffectiveWindowStart`'s `Math.min` clamp
   * against the new session's `defaultWindowStart`.
   */
  const previousSessionIdRef = useRef(sessionId);
  useEffect(() => {
    if (previousSessionIdRef.current === sessionId) {
      return;
    }
    previousSessionIdRef.current = sessionId;
    setManualWindowStart(null);
    frozenWindowStartRef.current = null;
  }, [sessionId]);

  return (
    <div ref={shellRef} className={`mc-next-thread-shell mode-${props.mode}`}>
      {/*
        The region stays permanently polite and only its CONTENT changes:
        flipping aria-live off->polite in the same commit that populates the
        text is a known screen-reader failure mode (several AT skip the
        announcement when the region becomes live and filled at once).
      */}
      <div className="mc-next-thread-live-region" role="status" aria-live="polite" aria-atomic="true">
        {liveStatus}
      </div>
      <div ref={scrollRef} className="mc-next-thread-scroll" onScroll={handleThreadScroll}>
        <div className="mc-next-thread-status-lane">
          <CanvasPinnedPanel key={sessionId} canvas={canvas} onDraft={addCanvasDraft} />
          <SurfaceReconnectBanner
            mode={props.mode}
            status={props.eventStreamStatus}
            onRefresh={props.onRefreshThread}
          />
          <FocusedActiveWorkSummary
            state={displayActiveWorkState}
            approvalActionsInComposer={Boolean(props.pendingApproval)}
            onFocusComposer={() => props.composerRef.current?.focus()}
            onFocusPendingInput={() => {
              // Fall back to the composer only when no prompt panel is mounted.
              if (!focusPendingUserInputControl()) {
                props.composerRef.current?.focus();
              }
            }}
            onOpenActivity={openActivity}
            onOpenApprovals={props.onOpenApprovals}
            onRetry={onRetryTurn}
            onStop={onStopStreamingTurn}
          />
        </div>
        {props.loading ? (
          <div className="mc-next-thread-empty">Loading thread...</div>
        ) : props.mode === "chat" && props.thread && !hasThreadContent ? (
          <ChatFirstMessageCanvas props={props} />
        ) : !hasThreadContent ? (
          <div className="mc-next-thread-empty">
            <p className="mc-next-thread-meta">
              <strong>GoatCitadel</strong>
            </p>
            <p>
              {props.mode === "cowork"
                ? "Describe the objective, constraints, and desired output. Chat will create a visible run plan here."
                : props.mode === "code"
                  ? "Describe a focused implementation or review task. Chat will show diffs, validation results, and governed code runs as evidence appears."
                  : "Start with a plain request, or type /help to see commands."}
            </p>
          </div>
        ) : (
          <div className="mc-next-thread-view">
            <div className="mc-next-thread-list">
              <ChatThreadDelegationSummary
                delegationRun={props.delegationRun ?? null}
                mode={props.mode}
                onOpenRunDetails={onOpenRunDetails}
              />
              {timelineItems.map((item, itemIndex) => {
                if (item.kind === "gap") {
                  return (
                    <ChatThreadWindowGap key={item.key} hiddenCount={item.hiddenCount} onExpand={showHiddenTurns} />
                  );
                }
                if (item.kind === "system_notice_gap") {
                  return (
                    <div key={item.key} className="mc-next-thread-window-gap">
                      <span>
                        {item.hiddenCount} earlier system notice{item.hiddenCount === 1 ? "" : "s"} hidden for
                        performance.
                      </span>
                    </div>
                  );
                }
                if (item.kind === "system_notice") {
                  return <ChatThreadSystemNoticeCard key={item.key} notice={item.notice} />;
                }
                const previousItem = itemIndex > 0 ? timelineItems[itemIndex - 1] : null;
                const previousTurn = previousItem && previousItem.kind === "turn" ? previousItem.turn : null;
                const groupedWithPrevious = previousTurn ? isTurnGroupedWith(previousTurn, item.turn) : false;
                return (
                  <div key={item.turn.turnId} className="canvas-turn">
                    <ChatThreadTurnCard
                      mode={props.mode}
                      turn={item.turn}
                      selected={props.selectedTurnId === item.turn.turnId}
                      contextSelected={selectedContextTurnIdSet.has(item.turn.turnId)}
                      groupedWithPrevious={groupedWithPrevious}
                      streamingPreview={streamingPreview?.turnId === item.turn.turnId ? streamingPreview : null}
                      visualStreamMode={props.visualStreamMode}
                      renderUserMetaAddon={renderUserMetaAddon}
                      renderCitationList={renderCitationList}
                      onToggleContextTurn={onToggleContextTurn}
                      onSelectTurn={onSelectTurn}
                      onStartNewThreadFromTurn={onStartNewThreadFromTurn}
                      onSwitchBranch={onSwitchBranch}
                      onRetryTurn={onRetryTurn}
                      renderSkillCapture={renderSkillCapture}
                      onEditTurn={onEditTurn}
                      onOpenRunDetails={onOpenRunDetails}
                      onOpenUniversalRunDetail={onOpenUniversalRunDetailStable}
                      onOpenGeneratedArtifact={onOpenGeneratedArtifact}
                      onCreateGeneratedArtifact={onCreateGeneratedArtifact}
                      onCreateGeneratedArtifactVersion={onCreateGeneratedArtifactVersion}
                      onStopStreamingTurn={onStopStreamingTurn}
                      hidePendingIndicator={item.turn.turnId === activeWorkState?.turnId}
                      hideRecoveryAction={
                        item.turn.turnId === activeWorkState?.turnId &&
                        ["folder_failure", "failure", "stream_error"].includes(activeWorkState?.kind ?? "")
                      }
                      hideApprovedToolFailureOutput={props.mode === "chat"}
                    />
                    <CanvasTurnWidgets canvas={canvas} turnId={item.turn.turnId} onDraft={addCanvasDraft} />
                  </div>
                );
              })}
              {visibleOptimisticUserMessage ? (
                <ChatOptimisticUserMessage message={visibleOptimisticUserMessage} />
              ) : null}
              <ChatThreadNotices notices={props.notices} scopeKey={sessionId} />
            </div>
          </div>
        )}
        <ThreadBlockingPrompt props={props} />
        <div ref={threadEndRef} aria-hidden="true" />
        {/*
          Inside the scroll container (matching the chat demo): position:
          sticky needs a scrolling ancestor to float against. As a sibling of
          the scroller it degraded to static and sat in its own row below the
          transcript instead of hovering over it.
        */}
        {!props.followOutput && props.thread && hasThreadContent ? (
          <button type="button" className="mc-next-thread-jump-latest" onClick={jumpToCurrentTarget}>
            {jumpToLatestLabel}
          </button>
        ) : null}
      </div>
    </div>
  );
}
