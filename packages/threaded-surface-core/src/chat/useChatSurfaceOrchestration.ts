import type {
  ChatAttachmentRecord,
  ChatModelCouncilRequest,
  ChatRoutedContextRef,
  ChatSessionPrefsRecord,
  ChatThreadResponse,
  ChatWorkspaceSnapshotRequest,
  RunTemplateInvocation,
} from "@goatcitadel/contracts";
import { cancelChatTurn, fetchChatAttachment } from "@goatcitadel/mission-control-shared/api/client";
import { isChatTurnActiveStatus } from "@goatcitadel/contracts";
import { recordClientDiagnostic } from "@goatcitadel/mission-control-shared/state/dev-diagnostics-store";
import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { ChatThreadNotice } from "@goatcitadel/mission-control-shared/components/chat/ChatThreadPrimitives";

const ATTACHMENT_ONLY_SEND_PLACEHOLDER = "Please review the attached files and continue.";
let fallbackQueueItemIdCounter = 0;

function createQueueItemId(): string {
  const randomUUID = globalThis.crypto?.randomUUID?.();
  if (randomUUID) {
    return `queue-${randomUUID}`;
  }
  fallbackQueueItemIdCounter = (fallbackQueueItemIdCounter + 1) % Number.MAX_SAFE_INTEGER;
  return `queue-${Date.now()}-${fallbackQueueItemIdCounter}`;
}

export function resolveOutboundDraftContent(
  draft: string,
  attachmentCount: number,
  action: OutboundQueueItem["action"] = "send",
): string {
  const trimmed = draft.trim();
  if (trimmed) {
    return trimmed;
  }
  if (action === "send" && attachmentCount > 0) {
    return ATTACHMENT_ONLY_SEND_PLACEHOLDER;
  }
  return "";
}

export interface OutboundQueueItem {
  id: string;
  action: "send" | "edit" | "retry";
  sessionId?: string;
  targetTurnId?: string;
  content: string;
  /** Operator-visible draft before selected-context wrappers are added. */
  displayContent?: string;
  attachments: ChatAttachmentRecord[];
  createdAt: string;
  paused?: boolean;
  /** Immutable one-shot Council decision captured when this item is enqueued. */
  modelCouncil?: ChatModelCouncilRequest;
  /** Bounded request prefs captured once so queue drain cannot reroute the item. */
  requestPrefs?: OutboundRequestPrefsSnapshot;
  /**
   * HX-407 C3: explicit per-turn external-source selection frozen at enqueue
   * time as routed-context refs, so queue drain can never re-derive or widen
   * the selection. Selection state itself clears only after a successful send.
   */
  externalContextRefs?: readonly ChatRoutedContextRef[];
  /** Structured template invocation frozen with the exact resolved draft. */
  templateInvocation?: RunTemplateInvocation;
  /** One-shot, path-free intent frozen with this exact outbound turn. */
  workspaceSnapshot?: ChatWorkspaceSnapshotRequest;
}

export interface OutboundRequestPrefsSnapshot {
  readonly mode: "chat";
  readonly approvalModeIntent?: "standard" | "auto";
  /** Null means the displayed Auto mode could not be refreshed. This snapshot must not be dispatched. */
  readonly expectedChatApprovalModeRevision?: string | null;
  readonly providerId?: string;
  readonly model?: string;
  readonly webMode: ChatSessionPrefsRecord["webMode"];
  readonly memoryMode: ChatSessionPrefsRecord["memoryMode"];
  readonly thinkingLevel: ChatSessionPrefsRecord["thinkingLevel"];
  readonly speedMode: NonNullable<ChatSessionPrefsRecord["speedMode"]>;
  readonly subagentPolicy: NonNullable<ChatSessionPrefsRecord["subagentPolicy"]>;
  /** Absent on a retry or an edit when nobody used the switch. The message then keeps the web access it was sent with. */
  readonly fullWebAccess?: boolean;
}

export interface OutboundContextBlock {
  label: string;
  content: string;
  sourceLabel?: string;
  sourceSessionId?: string;
  turnIds?: string[];
  sessionId?: string;
  createdAt?: string;
}

export function resolveOutboundContentWithContext(content: string, context?: OutboundContextBlock | null): string {
  const trimmedContent = content.trim();
  const trimmedContext = context?.content.trim();
  if (!trimmedContext) {
    return trimmedContent;
  }
  return ["[Selected conversation context]", trimmedContext, "", "[New message]", trimmedContent].join("\n");
}

export function useChatSurfaceOrchestration(input: {
  draft: string;
  pendingAttachments: ChatAttachmentRecord[];
  outboundContext?: OutboundContextBlock | null;
  selectedSessionId: string | null;
  thread: ChatThreadResponse | null;
  sending: boolean;
  composerRef: RefObject<HTMLTextAreaElement | null>;
  activeStreamRef: RefObject<{
    sessionId: string;
    streamToken: string;
    turnId?: string;
    controller: AbortController;
  } | null>;
  tryBeginOutboundExecutionRef: RefObject<() => boolean>;
  executeOutboundItemRef: RefObject<(item: OutboundQueueItem) => Promise<void>>;
  pushLocalNoticeRef: RefObject<(message: string, tone?: ChatThreadNotice["tone"]) => void>;
  setDraft: (value: string) => void;
  setPendingAttachments: (
    value: ChatAttachmentRecord[] | ((current: ChatAttachmentRecord[]) => ChatAttachmentRecord[]),
  ) => void;
  setPendingApproval: (value: null) => void;
  setPendingUserInput: (value: null) => void;
  setError: (value: string | null) => void;
  onOutboundContextConsumed?: () => void;
  consumeModelCouncilArming?: () => ChatModelCouncilRequest | undefined;
  captureOutboundRequestPrefs: (action: OutboundQueueItem["action"]) => OutboundRequestPrefsSnapshot;
  /**
   * HX-407 C3: freezes the current explicit external-source selection into the
   * queue item on send. Absent (pre-C4 or degraded surface) means no refs.
   */
  captureOutboundExternalContextRefs?: () => readonly ChatRoutedContextRef[];
  captureOutboundTemplateInvocation?: () => RunTemplateInvocation | undefined;
  consumeWorkspaceSnapshotRequest?: () => ChatWorkspaceSnapshotRequest | undefined;
  loadSessionCoreStateRef: RefObject<
    (sessionId: string, options?: { background?: boolean; includeThread?: boolean }) => Promise<void>
  >;
  abortActiveChatStream: (
    stream: {
      sessionId: string;
      streamToken: string;
      turnId?: string;
      controller: AbortController;
    } | null,
  ) => void;
}) {
  const [queuedOutbound, setQueuedOutboundState] = useState<OutboundQueueItem[]>([]);
  const [editingTurnId, setEditingTurnId] = useState<string | null>(null);
  const [queueDrainSignal, setQueueDrainSignal] = useState(0);
  const drainingQueueItemIdRef = useRef<string | null>(null);
  const stopRequestRef = useRef<string | null>(null);
  const [stoppingStreamToken, setStoppingStreamToken] = useState<string | null>(null);
  const latestInputRef = useRef(input);
  latestInputRef.current = input;
  const editHydrationAttemptRef = useRef(0);
  // Only an explicit cancel restores the draft. Session changes, queueing, and submit discard the snapshot.
  const preEditDraft = useRef<{ sessionId: string; text: string; attachments: ChatAttachmentRecord[] } | null>(null);
  const restorePreEditDraft = useCallback(() => {
    const saved = preEditDraft.current;
    preEditDraft.current = null;
    const current = latestInputRef.current;
    if (!saved || saved.sessionId !== current.selectedSessionId) return;
    current.setDraft(saved.text);
    current.setPendingAttachments(saved.attachments);
  }, []);
  const setEditingTurnIdAndCancelHydration = useCallback<Dispatch<SetStateAction<string | null>>>((value) => {
    editHydrationAttemptRef.current += 1;
    preEditDraft.current = null;
    setEditingTurnId(value);
  }, []);
  useEffect(
    () => () => {
      editHydrationAttemptRef.current += 1;
      preEditDraft.current = null;
    },
    [input.selectedSessionId],
  );

  // The controller intentionally supplies this as a render-current callback.
  // Keep the callback in a ref so the public queue setter remains stable for
  // localStorage hydration effects while still reading the newest prefs when
  // a legacy/external queue item first enters the owned queue.
  const captureOutboundRequestPrefsRef = useRef(input.captureOutboundRequestPrefs);
  captureOutboundRequestPrefsRef.current = input.captureOutboundRequestPrefs;

  const bindRequestPrefs = useCallback(
    (item: OutboundQueueItem): OutboundQueueItem =>
      item.requestPrefs ? item : { ...item, requestPrefs: captureOutboundRequestPrefsRef.current(item.action) },
    [],
  );
  const setQueuedOutbound = useCallback<Dispatch<SetStateAction<OutboundQueueItem[]>>>(
    (value) => {
      setQueuedOutboundState((current) => {
        const next = typeof value === "function" ? value(current) : value;
        return next.map(bindRequestPrefs);
      });
    },
    [bindRequestPrefs],
  );

  const handleSend = useCallback(async () => {
    const action: OutboundQueueItem["action"] = editingTurnId ? "edit" : "send";
    const draftContent = resolveOutboundDraftContent(input.draft, input.pendingAttachments.length, action);
    if (!draftContent) {
      return;
    }
    const requestPrefs = input.captureOutboundRequestPrefs(action);
    if (requestPrefs.expectedChatApprovalModeRevision === null) {
      input.pushLocalNoticeRef.current?.("Check the Chat approval mode before sending.", "warning");
      return;
    }
    if (action === "edit" && requestPrefs.approvalModeIntent === "auto") {
      input.pushLocalNoticeRef.current?.("To change this message in Auto mode, send a new message.", "warning");
      return;
    }
    editHydrationAttemptRef.current += 1;
    const content =
      action === "send" ? resolveOutboundContentWithContext(draftContent, input.outboundContext) : draftContent;
    const modelCouncil = input.consumeModelCouncilArming?.();
    // Freeze the explicit external-source selection with the item (send only):
    // the selection itself is cleared later by the execution success path.
    const externalContextRefs = action === "send" ? (input.captureOutboundExternalContextRefs?.() ?? []) : [];
    const templateInvocation = action === "send" ? input.captureOutboundTemplateInvocation?.() : undefined;
    const workspaceSnapshot = action === "send" ? input.consumeWorkspaceSnapshotRequest?.() : undefined;
    const nextItem: OutboundQueueItem = {
      id: createQueueItemId(),
      action,
      sessionId: input.selectedSessionId ?? undefined,
      targetTurnId: editingTurnId ?? undefined,
      content,
      ...(action === "send" ? { displayContent: draftContent } : {}),
      attachments: input.pendingAttachments,
      createdAt: new Date().toISOString(),
      requestPrefs,
      ...(modelCouncil ? { modelCouncil } : {}),
      ...(externalContextRefs.length > 0 ? { externalContextRefs } : {}),
      ...(templateInvocation ? { templateInvocation } : {}),
      ...(workspaceSnapshot ? { workspaceSnapshot } : {}),
    };
    preEditDraft.current = null;
    input.setDraft("");
    input.setPendingAttachments([]);
    input.setPendingApproval(null);
    if (action === "send" && input.outboundContext) {
      input.onOutboundContextConsumed?.();
    }
    if (!input.tryBeginOutboundExecutionRef.current?.()) {
      setQueuedOutbound((current) => [...current, nextItem]);
      input.pushLocalNoticeRef.current?.(
        `${editingTurnId ? "Edit" : "Message"} queued while the current turn finishes.`,
      );
      return;
    }
    await input.executeOutboundItemRef.current?.(nextItem);
  }, [editingTurnId, input, setQueuedOutbound]);

  const handleRetryTurn = useCallback(
    async (turnId: string) => {
      const requestPrefs = input.captureOutboundRequestPrefs("retry");
      if (requestPrefs.approvalModeIntent === "auto") {
        input.pushLocalNoticeRef.current?.("To try this request again in Auto mode, send a new message.", "warning");
        return;
      }
      const modelCouncil = input.consumeModelCouncilArming?.();
      const nextItem: OutboundQueueItem = {
        id: createQueueItemId(),
        action: "retry",
        sessionId: input.selectedSessionId ?? undefined,
        targetTurnId: turnId,
        content: "",
        attachments: [],
        createdAt: new Date().toISOString(),
        requestPrefs,
        ...(modelCouncil ? { modelCouncil } : {}),
      };
      if (!input.tryBeginOutboundExecutionRef.current?.()) {
        setQueuedOutbound((current) => [...current, nextItem]);
        input.pushLocalNoticeRef.current?.("Retry queued while the current turn finishes.");
        return;
      }
      await input.executeOutboundItemRef.current?.(nextItem);
    },
    [input, setQueuedOutbound],
  );

  const handleStopActiveTurn = useCallback(async () => {
    if (!input.selectedSessionId) {
      return;
    }
    const activeStream = input.activeStreamRef.current;
    const waitingTurn = !activeStream
      ? [...(input.thread?.turns ?? [])]
          .reverse()
          .find((turn) => turn.trace && isChatTurnActiveStatus(turn.trace.status))
      : undefined;
    if (!activeStream && !waitingTurn) return;
    const sessionId = input.selectedSessionId;
    const requestKey = activeStream?.streamToken ?? `${sessionId}:${waitingTurn!.turnId}`;
    if ((activeStream && activeStream.sessionId !== sessionId) || stopRequestRef.current === requestKey) return;
    stopRequestRef.current = requestKey;
    setStoppingStreamToken(requestKey);
    const isCurrent = () =>
      latestInputRef.current.selectedSessionId === sessionId &&
      (activeStream
        ? input.activeStreamRef.current === activeStream
        : !input.activeStreamRef.current || input.activeStreamRef.current.turnId === waitingTurn!.turnId);
    try {
      // A Send can already be admitted while its identity is still in flight.
      // Keep observing until that identity arrives, then stop the Gateway run.
      while (isCurrent() && activeStream && !activeStream.turnId && !activeStream.controller.signal.aborted) {
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
      if (!isCurrent() || activeStream?.controller.signal.aborted) return;
      const turnId = activeStream?.turnId ?? waitingTurn?.turnId;
      if (turnId) {
        const result = await cancelChatTurn(sessionId, turnId, "mission-control");
        if (!isCurrent()) return;
        if (result.sessionId !== sessionId || result.turnId !== turnId) {
          throw new Error("Cancellation response did not match the active turn. Refresh its status before retrying.");
        }
        const confirmed = result.cancelled && result.trace.status === "cancelled";
        const alreadyFinished = !result.cancelled && result.trace.status === "completed";
        input.pushLocalNoticeRef.current?.(
          confirmed
            ? "You stopped this reply. What was written so far is kept."
            : alreadyFinished
              ? "The reply had already finished, so there was nothing to stop."
              : "Cancellation was not confirmed. Refreshing the turn status.",
          confirmed || alreadyFinished ? "neutral" : "warning",
        );
        const reloadSession = input.loadSessionCoreStateRef.current;
        if (reloadSession) {
          void reloadSession(input.selectedSessionId, {
            background: true,
            includeThread: true,
          }).catch(() => undefined);
        }
        if (confirmed) {
          input.setPendingApproval(null);
          input.setPendingUserInput(null);
          if (activeStream) input.abortActiveChatStream(activeStream);
        }
      }
    } catch (err) {
      if (isCurrent()) input.setError((err as Error).message);
    } finally {
      if (stopRequestRef.current === requestKey) {
        stopRequestRef.current = null;
        setStoppingStreamToken(null);
      }
    }
  }, [input]);

  const handleBeginEditTurn = useCallback(
    async (turnId: string) => {
      const attempt = ++editHydrationAttemptRef.current;
      const turn = input.thread?.turns.find((item) => item.turnId === turnId);
      if (!turn || !input.selectedSessionId) {
        return;
      }
      const isCurrent = () =>
        attempt === editHydrationAttemptRef.current &&
        latestInputRef.current.selectedSessionId === input.selectedSessionId &&
        latestInputRef.current.draft === input.draft &&
        latestInputRef.current.pendingAttachments === input.pendingAttachments;
      try {
        // Transcript files are summaries; hydrate their existing records so the
        // composer shows the exact original set and removal stays deliberate.
        const sourceAttachments = turn.userMessage.attachments ?? [];
        const attachments =
          sourceAttachments.length > 0
            ? await Promise.all(
                sourceAttachments.map(async ({ attachmentId }) => {
                  const attachment = await fetchChatAttachment(attachmentId);
                  if (attachment.attachmentId !== attachmentId) {
                    throw new Error("The saved file did not match the requested attachment.");
                  }
                  return attachment;
                }),
              )
            : [];
        if (!isCurrent()) return;
        if (preEditDraft.current?.sessionId !== input.selectedSessionId) {
          preEditDraft.current = {
            sessionId: input.selectedSessionId,
            text: input.draft,
            attachments: input.pendingAttachments,
          };
        }
        setEditingTurnId(turnId);
        input.setDraft(turn.userMessage.content);
        input.setPendingAttachments(attachments);
        input.setError(null);
        input.composerRef.current?.focus();
      } catch (error) {
        if (isCurrent()) {
          input.setError(
            "Could not load the files for this edit. " + (error instanceof Error ? error.message : String(error)),
          );
        }
      }
    },
    [input],
  );

  const handleResumeQueue = useCallback(() => {
    recordClientDiagnostic({
      level: "info",
      category: "chat",
      event: "queue.resume",
      message: "Resuming queued outbound chat items",
      sessionId: input.selectedSessionId ?? undefined,
      context: {
        queuedCount: queuedOutbound.length,
      },
    });
    setQueuedOutbound((current) => current.map((item) => ({ ...item, paused: false })));
  }, [input.selectedSessionId, queuedOutbound.length, setQueuedOutbound]);

  const handleRemoveQueuedItem = useCallback(
    (id: string) => {
      recordClientDiagnostic({
        level: "info",
        category: "chat",
        event: "queue.remove",
        message: "Removed queued outbound chat item",
        sessionId: input.selectedSessionId ?? undefined,
        context: { id },
      });
      setQueuedOutbound((current) => current.filter((item) => item.id !== id));
    },
    [input.selectedSessionId, setQueuedOutbound],
  );

  useEffect(() => {
    if (drainingQueueItemIdRef.current) {
      return;
    }
    const nextItem = queuedOutbound.find((item) => !item.paused);
    if (input.sending || !nextItem) {
      return;
    }
    const executeOutboundItem = input.executeOutboundItemRef.current;
    if (!executeOutboundItem || !input.tryBeginOutboundExecutionRef.current?.()) {
      return;
    }
    drainingQueueItemIdRef.current = nextItem.id;
    setQueuedOutbound((current) => current.filter((item) => item.id !== nextItem.id));
    void executeOutboundItem(nextItem)
      .catch(() => undefined)
      .finally(() => {
        if (drainingQueueItemIdRef.current === nextItem.id) {
          drainingQueueItemIdRef.current = null;
        }
        setQueueDrainSignal((current) => current + 1);
      });
  }, [
    input.executeOutboundItemRef,
    input.sending,
    input.tryBeginOutboundExecutionRef,
    queueDrainSignal,
    queuedOutbound,
    setQueuedOutbound,
  ]);

  return {
    queuedOutbound,
    setQueuedOutbound,
    editingTurnId,
    setEditingTurnId: setEditingTurnIdAndCancelHydration,
    handleSend,
    handleRetryTurn,
    handleStopActiveTurn,
    isStopPending:
      stoppingStreamToken !== null &&
      (stoppingStreamToken === input.activeStreamRef.current?.streamToken ||
        stoppingStreamToken.startsWith(`${input.selectedSessionId}:`)),
    handleBeginEditTurn,
    restorePreEditDraft,
    handleResumeQueue,
    handleRemoveQueuedItem,
  };
}
