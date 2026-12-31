import React, { useRef, useState } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  cancelChatTurn: vi.fn(),
  fetchChatAttachment: vi.fn(),
  recordClientDiagnostic: vi.fn(),
}));

vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({
  cancelChatTurn: apiMocks.cancelChatTurn,
  fetchChatAttachment: apiMocks.fetchChatAttachment,
}));

vi.mock("@goatcitadel/mission-control-shared/state/dev-diagnostics-store", () => ({
  recordClientDiagnostic: apiMocks.recordClientDiagnostic,
}));

import {
  resolveOutboundDraftContent,
  resolveOutboundContentWithContext,
  useChatSurfaceOrchestration,
  type OutboundContextBlock,
  type OutboundQueueItem,
  type OutboundRequestPrefsSnapshot,
} from "./useChatSurfaceOrchestration";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface HarnessSnapshot {
  queuedOutbound: OutboundQueueItem[];
  editingTurnId: string | null;
  draft: string;
  pendingAttachments: unknown[];
  councilArmed: boolean;
}

interface HarnessApi {
  controller: ReturnType<typeof useChatSurfaceOrchestration>;
  snapshot: () => HarnessSnapshot;
  executeOutbound: ReturnType<typeof vi.fn>;
  tryBegin: ReturnType<typeof vi.fn>;
  pushNotice: ReturnType<typeof vi.fn>;
  setError: ReturnType<typeof vi.fn>;
  setPendingApproval: ReturnType<typeof vi.fn>;
  abortActiveChatStream: ReturnType<typeof vi.fn>;
  loadSessionCoreState: ReturnType<typeof vi.fn>;
  composerFocus: ReturnType<typeof vi.fn>;
  activeStreamRef: React.RefObject<{
    sessionId: string;
    streamToken: string;
    turnId?: string;
    controller: AbortController;
  } | null>;
  armCouncil: () => void;
  setDraft: (value: string) => void;
  setAttachments: (value: unknown[]) => void;
  setRequestPrefs: (value: OutboundRequestPrefsSnapshot) => void;
}

const DEFAULT_REQUEST_PREFS: OutboundRequestPrefsSnapshot = {
  mode: "chat",
  providerId: "openai-codex",
  model: "gpt-5.5",
  webMode: "auto",
  memoryMode: "auto",
  thinkingLevel: "standard",
  speedMode: "standard",
  subagentPolicy: "ask_when_useful",
  fullWebAccess: false,
};

let latest: HarnessApi | null = null;

function Harness(props: {
  initialDraft?: string;
  initialAttachments?: unknown[];
  sourceAttachments?: Array<{ attachmentId: string; fileName: string; mimeType: string; sizeBytes: number }>;
  selectedSessionId?: string | null;
  turnStatus?: "completed" | "waiting_for_approval" | "waiting_for_user_input";
  outboundContext?: OutboundContextBlock | null;
  onOutboundContextConsumed?: ReturnType<typeof vi.fn>;
  sending?: boolean;
  canBegin?: boolean;
  activeStream?: { sessionId: string; streamToken: string; turnId?: string; controller: AbortController } | null;
  initialCouncilArmed?: boolean;
  initialRequestPrefs?: OutboundRequestPrefsSnapshot;
  captureOutboundExternalContextRefs?: () => NonNullable<OutboundQueueItem["externalContextRefs"]>;
  captureOutboundTemplateInvocation?: () => NonNullable<OutboundQueueItem["templateInvocation"]>;
  onCaptureRequestPrefs?: (action: OutboundQueueItem["action"]) => void;
}) {
  const [draft, setDraft] = useState(props.initialDraft ?? "");
  const [pendingAttachments, setPendingAttachments] = useState<unknown[]>(props.initialAttachments ?? []);
  const [councilArmed, setCouncilArmed] = useState(Boolean(props.initialCouncilArmed));
  const [requestPrefs, setRequestPrefs] = useState(props.initialRequestPrefs ?? DEFAULT_REQUEST_PREFS);
  const tryBegin = useRef(vi.fn(() => props.canBegin ?? true));
  tryBegin.current.mockImplementation(() => props.canBegin ?? true);
  const executeOutbound = useRef(vi.fn(async (_item: OutboundQueueItem) => undefined));
  const pushNotice = useRef(vi.fn());
  const setError = useRef(vi.fn());
  const setPendingApproval = useRef(vi.fn());
  const abortActiveChatStream = useRef(vi.fn());
  const loadSessionCoreState = useRef(vi.fn(async () => undefined));
  const activeStreamRef = useRef(props.activeStream ?? null);
  const composerFocus = useRef(vi.fn());
  const composerRef = useRef({ focus: composerFocus.current } as unknown as HTMLTextAreaElement);
  const controller = useChatSurfaceOrchestration({
    draft,
    pendingAttachments: pendingAttachments as never,
    outboundContext: props.outboundContext ?? null,
    selectedSessionId: props.selectedSessionId === undefined ? "session-1" : props.selectedSessionId,
    thread: {
      turns: [
        {
          turnId: "turn-1",
          trace: { status: props.turnStatus ?? "completed" },
          userMessage: { content: "Original prompt", attachments: props.sourceAttachments },
        },
      ],
    } as never,
    sending: props.sending ?? false,
    composerRef,
    activeStreamRef,
    tryBeginOutboundExecutionRef: tryBegin,
    executeOutboundItemRef: executeOutbound,
    pushLocalNoticeRef: pushNotice,
    setDraft,
    setPendingAttachments: setPendingAttachments as never,
    setPendingApproval: setPendingApproval.current,
    setPendingUserInput: vi.fn(),
    setError: setError.current,
    onOutboundContextConsumed: props.onOutboundContextConsumed,
    consumeModelCouncilArming: () => {
      if (!councilArmed) return undefined;
      setCouncilArmed(false);
      return { enabled: true };
    },
    captureOutboundRequestPrefs: (action) => {
      props.onCaptureRequestPrefs?.(action);
      return requestPrefs;
    },
    captureOutboundExternalContextRefs: props.captureOutboundExternalContextRefs,
    captureOutboundTemplateInvocation: props.captureOutboundTemplateInvocation,
    loadSessionCoreStateRef: loadSessionCoreState,
    abortActiveChatStream: abortActiveChatStream.current,
  });

  latest = {
    controller,
    snapshot: () => ({
      queuedOutbound: controller.queuedOutbound,
      editingTurnId: controller.editingTurnId,
      draft,
      pendingAttachments,
      councilArmed,
    }),
    executeOutbound: executeOutbound.current,
    tryBegin: tryBegin.current,
    pushNotice: pushNotice.current,
    setError: setError.current,
    setPendingApproval: setPendingApproval.current,
    abortActiveChatStream: abortActiveChatStream.current,
    loadSessionCoreState: loadSessionCoreState.current,
    composerFocus: composerFocus.current,
    activeStreamRef,
    armCouncil: () => setCouncilArmed(true),
    setDraft,
    setAttachments: setPendingAttachments,
    setRequestPrefs,
  };
  return null;
}

function mountHarness(props: Parameters<typeof Harness>[0] = {}): ReactTestRenderer {
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(<Harness {...props} />);
  });
  return renderer;
}

describe("useChatSurfaceOrchestration", () => {
  beforeEach(() => {
    latest = null;
    apiMocks.cancelChatTurn.mockReset();
    apiMocks.fetchChatAttachment.mockReset();
    apiMocks.recordClientDiagnostic.mockReset();
  });

  it("resolves attachment-only draft content only for send actions", () => {
    expect(resolveOutboundDraftContent("  hello  ", 0)).toBe("hello");
    expect(resolveOutboundDraftContent("   ", 1, "send")).toBe("Please review the attached files and continue.");
    expect(resolveOutboundDraftContent("   ", 1, "edit")).toBe("");
    expect(resolveOutboundDraftContent("   ", 0, "send")).toBe("");
    expect(
      resolveOutboundContentWithContext(" Follow up ", { label: "1 selected turn", content: " Prior answer " }),
    ).toBe("[Selected conversation context]\nPrior answer\n\n[New message]\nFollow up");
  });

  it("sends selected conversation context with the next message and clears it", async () => {
    const onOutboundContextConsumed = vi.fn();
    mountHarness({
      initialDraft: "What should I do next?",
      outboundContext: {
        label: "1 selected turn",
        sourceLabel: "Launch plan",
        sourceSessionId: "session-source",
        turnIds: ["turn-1"],
        content:
          "Source thread: Launch plan\n\nTurn turn-1\nYou: Build the launch plan\nGoatCitadel: Launch plan ready.",
      },
      onOutboundContextConsumed,
    });

    await act(async () => {
      await latest!.controller.handleSend();
    });

    const item = latest!.executeOutbound.mock.calls[0]?.[0] as OutboundQueueItem;
    expect(item.content).toContain("[Selected conversation context]");
    expect(item.content).toContain("Source thread: Launch plan");
    expect(item.content).toContain("[New message]");
    expect(item.content).toContain("What should I do next?");
    expect(item.displayContent).toBe("What should I do next?");
    expect(onOutboundContextConsumed).toHaveBeenCalledTimes(1);
  });

  it("sends immediately when execution can begin and queues when it cannot", async () => {
    mountHarness({ initialDraft: "   " });
    await act(async () => {
      await latest!.controller.handleSend();
    });
    expect(latest!.executeOutbound).not.toHaveBeenCalled();

    mountHarness({ initialDraft: " Coordinate rollout ", initialAttachments: [{ attachmentId: "a1" }] });
    await act(async () => {
      await latest!.controller.handleSend();
    });
    expect(latest!.executeOutbound).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "send",
        sessionId: "session-1",
        content: "Coordinate rollout",
        attachments: [{ attachmentId: "a1" }],
      }),
    );
    expect(latest!.snapshot()).toMatchObject({ draft: "", pendingAttachments: [] });
    expect(latest!.setPendingApproval).toHaveBeenCalledWith(null);

    mountHarness({ initialDraft: "Queue me", canBegin: false });
    await act(async () => {
      await latest!.controller.handleSend();
    });
    expect(latest!.executeOutbound).not.toHaveBeenCalled();
    expect(latest!.snapshot().queuedOutbound[0]).toMatchObject({
      action: "send",
      content: "Queue me",
    });
    expect(latest!.snapshot().queuedOutbound[0]).not.toHaveProperty("paused");
    expect(latest!.pushNotice).toHaveBeenCalledWith("Message queued while the current turn finishes.");
  });

  it("captures Council as an immutable one-shot on immediate and queued items", async () => {
    mountHarness({ initialDraft: "Immediate council", initialCouncilArmed: true });
    await act(async () => {
      await latest!.controller.handleSend();
    });
    expect(latest!.executeOutbound.mock.calls[0]?.[0]).toMatchObject({
      content: "Immediate council",
      modelCouncil: { enabled: true },
    });
    expect(latest!.snapshot().councilArmed).toBe(false);

    await act(async () => {
      latest!.setDraft("Ordinary next turn");
    });
    await act(async () => {
      await latest!.controller.handleSend();
    });
    expect(latest!.executeOutbound.mock.calls[1]?.[0]).not.toHaveProperty("modelCouncil");

    mountHarness({ initialDraft: "Queued council", initialCouncilArmed: true, canBegin: false, sending: true });
    await act(async () => {
      await latest!.controller.handleSend();
    });
    expect(latest!.snapshot().queuedOutbound[0]).toMatchObject({
      content: "Queued council",
      modelCouncil: { enabled: true },
    });
    expect(latest!.snapshot().councilArmed).toBe(false);
  });

  it("captures bounded request prefs once for immediate, queued, edit, retry, and external queue items", async () => {
    mountHarness({ initialDraft: "Immediate prefs" });
    await act(async () => latest!.controller.handleSend());
    expect(latest!.executeOutbound.mock.calls[0]?.[0]).toMatchObject({ requestPrefs: DEFAULT_REQUEST_PREFS });

    const anthropicPrefs: OutboundRequestPrefsSnapshot = {
      ...DEFAULT_REQUEST_PREFS,
      providerId: "anthropic",
      model: "claude-next",
      thinkingLevel: "deep",
      speedMode: "fast",
      fullWebAccess: true,
    };
    mountHarness({ initialDraft: "Queued prefs", initialRequestPrefs: DEFAULT_REQUEST_PREFS, canBegin: false });
    await act(async () => latest!.controller.handleSend());
    act(() => latest!.setRequestPrefs(anthropicPrefs));
    expect(latest!.snapshot().queuedOutbound[0]).toMatchObject({ requestPrefs: DEFAULT_REQUEST_PREFS });

    await act(async () => {
      await latest!.controller.handleBeginEditTurn("turn-1");
    });
    await act(async () => latest!.controller.handleSend());
    expect(latest!.snapshot().queuedOutbound[1]).toMatchObject({
      action: "edit",
      requestPrefs: anthropicPrefs,
    });

    const localPrefs: OutboundRequestPrefsSnapshot = {
      ...anthropicPrefs,
      providerId: "ollama",
      model: "qwen-local",
      thinkingLevel: "standard",
      fullWebAccess: false,
    };
    act(() => latest!.setRequestPrefs(localPrefs));
    await act(async () => latest!.controller.handleRetryTurn("turn-1"));
    expect(latest!.snapshot().queuedOutbound[2]).toMatchObject({
      action: "retry",
      requestPrefs: localPrefs,
    });

    act(() =>
      latest!.controller.setQueuedOutbound((current) => [
        ...current,
        {
          id: "external-retry",
          action: "retry",
          targetTurnId: "turn-1",
          content: "",
          attachments: [],
          createdAt: "2026-05-03T12:45:00.000Z",
        },
      ]),
    );
    expect(latest!.snapshot().queuedOutbound[3]).toMatchObject({ requestPrefs: localPrefs });
  });

  it("names the action whose settings it captures", async () => {
    const onCaptureRequestPrefs = vi.fn();
    mountHarness({ initialDraft: "New message", canBegin: false, onCaptureRequestPrefs });
    await act(async () => latest!.controller.handleSend());
    await act(async () => latest!.controller.handleBeginEditTurn("turn-1"));
    await act(async () => latest!.controller.handleSend());
    await act(async () => latest!.controller.handleRetryTurn("turn-1"));
    act(() =>
      latest!.controller.setQueuedOutbound([
        {
          id: "saved-retry",
          action: "retry",
          targetTurnId: "turn-1",
          content: "",
          attachments: [],
          createdAt: "2026-05-03T12:45:00.000Z",
        },
      ]),
    );
    expect(onCaptureRequestPrefs.mock.calls.flat()).toEqual(["send", "edit", "retry", "retry"]);
  });

  it("keeps the hydration setter stable across rerenders while binding external items to the latest prefs", () => {
    const renderer = mountHarness({ initialRequestPrefs: DEFAULT_REQUEST_PREFS, canBegin: false });
    const initialSetter = latest!.controller.setQueuedOutbound;
    const laterPrefs: OutboundRequestPrefsSnapshot = {
      ...DEFAULT_REQUEST_PREFS,
      providerId: "fireworks",
      model: "accounts/fireworks/models/deepseek-v3",
      thinkingLevel: "deep",
      fullWebAccess: true,
    };

    act(() => latest!.setRequestPrefs(laterPrefs));
    expect(latest!.controller.setQueuedOutbound).toBe(initialSetter);

    act(() =>
      latest!.controller.setQueuedOutbound([
        {
          id: "hydrated-legacy-item",
          action: "send",
          content: "Hydrated work",
          attachments: [],
          createdAt: "2026-07-13T20:00:00.000Z",
          paused: true,
        },
      ]),
    );
    expect(latest!.snapshot().queuedOutbound[0]).toMatchObject({ requestPrefs: laterPrefs });
    act(() => renderer.unmount());
  });

  it("retains the visible approval mode in the queued item and refuses an uncertain Auto send", async () => {
    const observed = {
      ...DEFAULT_REQUEST_PREFS,
      approvalModeIntent: "auto" as const,
      expectedChatApprovalModeRevision: "a".repeat(64),
    };
    const renderer = mountHarness({ initialDraft: "Queued Auto", initialRequestPrefs: observed, canBegin: false });
    await act(async () => latest!.controller.handleSend());
    act(() => {
      latest!.setRequestPrefs({ ...observed, expectedChatApprovalModeRevision: null });
      latest!.setDraft("Uncertain Auto");
    });
    await act(async () => latest!.controller.handleSend());
    expect(latest!.snapshot().queuedOutbound).toHaveLength(1);
    expect(latest!.snapshot().queuedOutbound[0]?.requestPrefs).toEqual(observed);
    expect(latest!.snapshot().draft).toBe("Uncertain Auto");
    expect(latest!.pushNotice).toHaveBeenCalledWith("Check the Chat approval mode before sending.", "warning");
    act(() => renderer.unmount());
  });

  it("requires fresh Council arming for every retry and edit", async () => {
    mountHarness({ initialDraft: "", initialCouncilArmed: true, canBegin: false });
    await act(async () => {
      await latest!.controller.handleBeginEditTurn("turn-1");
    });
    await act(async () => latest!.controller.handleSend());
    expect(latest!.snapshot().queuedOutbound[0]).toMatchObject({
      action: "edit",
      modelCouncil: { enabled: true },
    });

    await act(async () => latest!.controller.handleRetryTurn("turn-1"));
    expect(latest!.snapshot().queuedOutbound[1]).not.toHaveProperty("modelCouncil");

    act(() => latest!.armCouncil());
    await act(async () => latest!.controller.handleRetryTurn("turn-1"));
    expect(latest!.snapshot().queuedOutbound[2]).toMatchObject({
      action: "retry",
      modelCouncil: { enabled: true },
    });
    expect(latest!.snapshot().councilArmed).toBe(false);
  });

  it("supports edit and retry queue flows", async () => {
    mountHarness({ initialDraft: "", canBegin: false });
    await act(async () => {
      await latest!.controller.handleBeginEditTurn("turn-1");
    });
    expect(latest!.snapshot().editingTurnId).toBe("turn-1");
    expect(latest!.snapshot().draft).toBe("Original prompt");
    expect(latest!.composerFocus).toHaveBeenCalled();

    await act(async () => {
      await latest!.controller.handleSend();
    });
    expect(latest!.snapshot().queuedOutbound[0]).toMatchObject({
      action: "edit",
      targetTurnId: "turn-1",
      content: "Original prompt",
    });
    expect(latest!.pushNotice).toHaveBeenCalledWith("Edit queued while the current turn finishes.");

    await act(async () => {
      await latest!.controller.handleRetryTurn("turn-1");
    });
    expect(latest!.snapshot().queuedOutbound[1]).toMatchObject({
      action: "retry",
      targetTurnId: "turn-1",
    });
    expect(latest!.snapshot().queuedOutbound[0]?.id).not.toBe(latest!.snapshot().queuedOutbound[1]?.id);
    expect(latest!.pushNotice).toHaveBeenCalledWith("Retry queued while the current turn finishes.");

    mountHarness({ canBegin: true });
    await act(async () => {
      await latest!.controller.handleRetryTurn("turn-1");
    });
    expect(latest!.executeOutbound).toHaveBeenCalledWith(
      expect.objectContaining({ action: "retry", targetTurnId: "turn-1" }),
    );
  });

  it("drains unpaused queue items when sending stops and execution can begin", async () => {
    const renderer = mountHarness({ initialDraft: "Queue then drain", canBegin: false, sending: true });
    await act(async () => {
      await latest!.controller.handleSend();
    });
    expect(latest!.snapshot().queuedOutbound).toHaveLength(1);

    await act(async () => {
      renderer.update(<Harness initialDraft="" canBegin sending={false} />);
      await Promise.resolve();
    });
    expect(latest!.executeOutbound).toHaveBeenCalledWith(expect.objectContaining({ content: "Queue then drain" }));
    expect(latest!.snapshot().queuedOutbound).toHaveLength(0);
  });

  it("says there was nothing to stop when the reply had already finished", async () => {
    apiMocks.cancelChatTurn.mockResolvedValue({
      sessionId: "session-1",
      turnId: "turn-active-123456",
      cancelled: false,
      trace: { status: "completed" },
    });
    mountHarness({
      activeStream: {
        sessionId: "session-1",
        streamToken: "stream-1",
        turnId: "turn-active-123456",
        controller: new AbortController(),
      },
    });

    await act(async () => {
      await latest!.controller.handleStopActiveTurn();
    });
    expect(latest!.pushNotice).toHaveBeenCalledWith(
      "The reply had already finished, so there was nothing to stop.",
      "neutral",
    );
    expect(latest!.setError).not.toHaveBeenCalled();
  });

  it("stops active turns and reports cancel errors", async () => {
    apiMocks.cancelChatTurn.mockResolvedValue({
      sessionId: "session-1",
      turnId: "turn-active-123456",
      cancelled: true,
      trace: { status: "cancelled" },
    });
    mountHarness({
      activeStream: {
        sessionId: "session-1",
        streamToken: "stream-1",
        turnId: "turn-active-123456",
        controller: new AbortController(),
      },
    });

    await act(async () => {
      await latest!.controller.handleStopActiveTurn();
    });
    expect(apiMocks.cancelChatTurn).toHaveBeenCalledWith("session-1", "turn-active-123456", "mission-control");
    expect(latest!.pushNotice).toHaveBeenCalledWith(
      "You stopped this reply. What was written so far is kept.",
      "neutral",
    );
    expect(latest!.loadSessionCoreState).toHaveBeenCalledWith("session-1", {
      background: true,
      includeThread: true,
    });
    expect(latest!.abortActiveChatStream).toHaveBeenCalledWith(
      expect.objectContaining({ turnId: "turn-active-123456" }),
    );
    expect(latest!.setPendingApproval).toHaveBeenCalledWith(null);

    const admittingStream = {
      sessionId: "session-1",
      streamToken: "stream-2",
      controller: new AbortController(),
      turnId: undefined as string | undefined,
    };
    mountHarness({ activeStream: admittingStream });
    await act(async () => {
      const stopped = latest!.controller.handleStopActiveTurn();
      expect(latest!.abortActiveChatStream).not.toHaveBeenCalled();
      admittingStream.turnId = "turn-active-123456";
      await stopped;
    });
    expect(latest!.pushNotice).toHaveBeenCalledWith(
      "You stopped this reply. What was written so far is kept.",
      "neutral",
    );

    apiMocks.cancelChatTurn.mockRejectedValue(new Error("cancel failed"));
    mountHarness({
      activeStream: {
        sessionId: "session-1",
        streamToken: "stream-3",
        turnId: "turn-fail",
        controller: new AbortController(),
      },
    });
    await act(async () => {
      await latest!.controller.handleStopActiveTurn();
    });
    expect(latest!.setError).toHaveBeenCalledWith("cancel failed");
    expect(latest!.abortActiveChatStream).not.toHaveBeenCalled();

    mountHarness({ selectedSessionId: null });
    await act(async () => {
      await latest!.controller.handleStopActiveTurn();
    });
    expect(latest!.abortActiveChatStream).not.toHaveBeenCalled();

    mountHarness();
    await act(async () => {
      await latest!.controller.handleStopActiveTurn();
    });
    expect(latest!.abortActiveChatStream).not.toHaveBeenCalled();

    await act(async () => {
      await latest!.controller.handleBeginEditTurn("missing-turn");
    });
    expect(latest!.snapshot().editingTurnId).toBeNull();
  });

  it("keeps the stream alive until cancellation is confirmed and deduplicates pending requests", async () => {
    let settle!: (result: unknown) => void;
    apiMocks.cancelChatTurn.mockImplementation(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    mountHarness({
      activeStream: {
        sessionId: "session-1",
        streamToken: "pending-stop",
        turnId: "turn-1",
        controller: new AbortController(),
      },
    });
    let stop!: Promise<void>;
    act(() => {
      stop = latest!.controller.handleStopActiveTurn();
    });
    expect(latest!.controller.isStopPending).toBe(true);
    expect(latest!.abortActiveChatStream).not.toHaveBeenCalled();
    await act(async () => {
      await latest!.controller.handleStopActiveTurn();
    });
    expect(apiMocks.cancelChatTurn).toHaveBeenCalledTimes(1);
    await act(async () => {
      settle({ sessionId: "session-1", turnId: "turn-1", cancelled: false, trace: { status: "running" } });
      await stop;
    });
    expect(latest!.controller.isStopPending).toBe(false);
    expect(latest!.abortActiveChatStream).not.toHaveBeenCalled();
    expect(latest!.pushNotice).not.toHaveBeenCalledWith(expect.stringContaining("Stopped turn"), "warning");
  });

  it.each(["waiting_for_approval", "waiting_for_user_input"] as const)(
    "stops a reloaded %s turn without a local stream",
    async (turnStatus) => {
      let settle!: (result: unknown) => void;
      apiMocks.cancelChatTurn.mockImplementation(
        () =>
          new Promise((resolve) => {
            settle = resolve;
          }),
      );
      mountHarness({ turnStatus });
      let stop!: Promise<void>;
      act(() => {
        stop = latest!.controller.handleStopActiveTurn();
      });
      expect(latest!.controller.isStopPending).toBe(true);
      expect(latest!.setPendingApproval).not.toHaveBeenCalled();
      await act(async () => {
        await latest!.controller.handleStopActiveTurn();
      });
      expect(apiMocks.cancelChatTurn).toHaveBeenCalledExactlyOnceWith("session-1", "turn-1", "mission-control");
      await act(async () => {
        settle({ sessionId: "session-1", turnId: "turn-1", cancelled: true, trace: { status: "cancelled" } });
        await stop;
      });
      expect(latest!.controller.isStopPending).toBe(false);
      expect(latest!.loadSessionCoreState).toHaveBeenCalled();
      expect(latest!.setPendingApproval).toHaveBeenCalledWith(null);
      expect(latest!.abortActiveChatStream).not.toHaveBeenCalled();
    },
  );

  it("records resume and remove queue diagnostics", async () => {
    mountHarness({ initialDraft: "Queue diagnostics", canBegin: false });
    await act(async () => {
      await latest!.controller.handleSend();
    });
    act(() => {
      latest!.controller.setQueuedOutbound((current) => current.map((item) => ({ ...item, paused: true })));
    });

    act(() => {
      latest!.controller.handleResumeQueue();
    });
    expect(apiMocks.recordClientDiagnostic).toHaveBeenLastCalledWith(
      expect.objectContaining({
        event: "queue.resume",
        context: { queuedCount: 1 },
      }),
    );
    expect(latest!.snapshot().queuedOutbound[0]?.paused).toBe(false);

    const id = latest!.snapshot().queuedOutbound[0]!.id;
    act(() => {
      latest!.controller.handleRemoveQueuedItem(id);
    });
    expect(apiMocks.recordClientDiagnostic).toHaveBeenLastCalledWith(
      expect.objectContaining({
        event: "queue.remove",
        context: { id },
      }),
    );
    expect(latest!.snapshot().queuedOutbound).toEqual([]);
  });

  it("freezes the external-source selection into the send item without clearing it at enqueue", async () => {
    const externalRefs = [
      { kind: "external_attachment" as const, ref: "attachment-1", label: "External item-1" },
      { kind: "external_attachment" as const, ref: "attachment-2", label: "External item-2" },
    ];
    const captureOutboundExternalContextRefs = vi.fn(() => externalRefs);
    mountHarness({ initialDraft: "Use the imported context", captureOutboundExternalContextRefs });

    await act(async () => {
      await latest!.controller.handleSend();
    });

    const item = latest!.executeOutbound.mock.calls[0]?.[0] as OutboundQueueItem;
    expect(item.externalContextRefs).toEqual(externalRefs);
    // Enqueue must NOT consume the selection: only a successful send (in the
    // execution hook) does, so a failed/aborted send retains it.
    expect(captureOutboundExternalContextRefs).toHaveBeenCalledTimes(1);
  });

  it("queues the frozen external refs so a later drain cannot re-derive the selection", async () => {
    const captureOutboundExternalContextRefs = vi
      .fn()
      .mockReturnValueOnce([{ kind: "external_attachment" as const, ref: "attachment-1" }])
      .mockReturnValue([{ kind: "external_attachment" as const, ref: "attachment-late" }]);
    mountHarness({ initialDraft: "Queued external send", canBegin: false, captureOutboundExternalContextRefs });

    await act(async () => {
      await latest!.controller.handleSend();
    });

    expect(latest!.executeOutbound).not.toHaveBeenCalled();
    expect(latest!.snapshot().queuedOutbound[0]?.externalContextRefs).toEqual([
      { kind: "external_attachment", ref: "attachment-1" },
    ]);
  });

  it("does not attach external refs to edit actions", async () => {
    const captureOutboundExternalContextRefs = vi.fn(() => [
      { kind: "external_attachment" as const, ref: "attachment-1" },
    ]);
    mountHarness({ captureOutboundExternalContextRefs });
    await act(async () => {
      await latest!.controller.handleBeginEditTurn("turn-1");
    });
    await act(async () => {
      await latest!.controller.handleSend();
    });

    const item = latest!.executeOutbound.mock.calls[0]?.[0] as OutboundQueueItem;
    expect(item.action).toBe("edit");
    expect(item.externalContextRefs).toBeUndefined();
    expect(captureOutboundExternalContextRefs).not.toHaveBeenCalled();
  });

  it("freezes a structured template invocation only onto a new send", async () => {
    const invocation = {
      ownerKind: "prompt_pack" as const,
      ownerId: "pack-1",
      ownerRevision: "revision-1",
      templateId: "test-1",
      schemaHash: "a".repeat(64),
      values: { topic: "leases" },
    };
    const captureOutboundTemplateInvocation = vi.fn(() => invocation);
    mountHarness({ initialDraft: "Explain leases", captureOutboundTemplateInvocation });
    await act(async () => latest!.controller.handleSend());
    expect((latest!.executeOutbound.mock.calls[0]?.[0] as OutboundQueueItem).templateInvocation).toEqual(invocation);
    expect(captureOutboundTemplateInvocation).toHaveBeenCalledTimes(1);
  });
});

describe("editing attached prompts", () => {
  const sourceFile = { attachmentId: "source-pdf", fileName: "source.pdf", mimeType: "application/pdf", sizeBytes: 42 };
  const sourceRecord = {
    ...sourceFile,
    sessionId: "session-1",
    sha256: "fixture-hash",
    storageRelPath: "source.pdf",
    extractStatus: "ready",
    createdAt: "2026-11-02T00:00:00.000Z",
  };
  it.each([{ initialAttachments: [] }, { initialAttachments: [{ attachmentId: "unrelated" }] }])(
    "hydrates original files instead of the current composer set $initialAttachments",
    async ({ initialAttachments }) => {
      apiMocks.fetchChatAttachment.mockResolvedValue(sourceRecord);
      const renderer = mountHarness({ initialAttachments, sourceAttachments: [sourceFile] });
      await act(async () => {
        await latest!.controller.handleBeginEditTurn("turn-1");
      });
      expect(latest!.snapshot().pendingAttachments).toEqual([sourceRecord]);
      await act(async () => latest!.controller.handleSend());
      expect(latest!.executeOutbound.mock.calls[0]?.[0]).toMatchObject({ action: "edit", attachments: [sourceRecord] });
      act(() => renderer.unmount());
    },
  );
  it("restores pre-edit text and files only on cancellation in the original conversation", async () => {
    const files = [{ attachmentId: "unsent" }];
    const renderer = mountHarness({ initialDraft: "Unsent draft", initialAttachments: files });
    try {
      await act(async () => latest!.controller.handleBeginEditTurn("turn-1"));
      act(() => latest!.setDraft("Changed message"));
      act(() => {
        latest!.controller.restorePreEditDraft();
        latest!.controller.setEditingTurnId(null);
      });
      expect(latest!.snapshot()).toMatchObject({
        editingTurnId: null,
        draft: "Unsent draft",
        pendingAttachments: files,
      });
      await act(async () => latest!.controller.handleBeginEditTurn("turn-1"));
      act(() => renderer.update(<Harness selectedSessionId="session-2" />));
      act(() => latest!.setDraft("Other conversation"));
      act(() => latest!.controller.restorePreEditDraft());
      expect(latest!.snapshot()).toMatchObject({ draft: "Other conversation", pendingAttachments: [] });
    } finally {
      act(() => renderer.unmount());
    }
  });

  it("allows removing the original file deliberately before resend", async () => {
    apiMocks.fetchChatAttachment.mockResolvedValue(sourceRecord);
    const renderer = mountHarness({ sourceAttachments: [sourceFile] });
    await act(async () => {
      await latest!.controller.handleBeginEditTurn("turn-1");
    });
    expect(latest!.snapshot().pendingAttachments).toEqual([sourceRecord]);
    act(() => latest!.setAttachments([]));
    await act(async () => latest!.controller.handleSend());
    expect(latest!.executeOutbound.mock.calls[0]?.[0]).toMatchObject({ action: "edit", attachments: [] });
    act(() => renderer.unmount());
  });
  it.each(["draft", "session"] as const)(
    "does not overwrite the composer after its %s changes during metadata hydration",
    async (change) => {
      let resolveMetadata!: (value: typeof sourceRecord) => void;
      apiMocks.fetchChatAttachment.mockReturnValue(
        new Promise((resolve) => {
          resolveMetadata = resolve;
        }),
      );
      const renderer = mountHarness({ initialDraft: "Unsent draft", sourceAttachments: [sourceFile] });
      let editing: Promise<void>;
      act(() => {
        editing = Promise.resolve(latest!.controller.handleBeginEditTurn("turn-1"));
      });
      if (change === "draft") act(() => latest!.setDraft("Newer draft"));
      else
        act(() =>
          renderer.update(
            <Harness initialDraft="Unsent draft" selectedSessionId="session-2" sourceAttachments={[sourceFile]} />,
          ),
        );
      await act(async () => {
        resolveMetadata(sourceRecord);
        await editing!;
      });
      expect(latest!.snapshot()).toMatchObject({
        editingTurnId: null,
        draft: change === "draft" ? "Newer draft" : "Unsent draft",
        pendingAttachments: [],
      });
      act(() => renderer.unmount());
    },
  );
  it("cancels pending edit hydration through the public edit setter", async () => {
    let resolveMetadata!: (value: typeof sourceRecord) => void;
    apiMocks.fetchChatAttachment.mockReturnValue(
      new Promise((resolve) => {
        resolveMetadata = resolve;
      }),
    );
    const renderer = mountHarness({ initialDraft: "Unsent draft", sourceAttachments: [sourceFile] });
    let editing!: Promise<void>;
    act(() => {
      editing = latest!.controller.handleBeginEditTurn("turn-1");
    });
    act(() => latest!.controller.setEditingTurnId(null));
    await act(async () => {
      resolveMetadata(sourceRecord);
      await editing;
    });
    expect(latest!.snapshot()).toMatchObject({ editingTurnId: null, draft: "Unsent draft", pendingAttachments: [] });
    act(() => renderer.unmount());
  });
  it("leaves the composer intact when original metadata is unavailable", async () => {
    apiMocks.fetchChatAttachment.mockRejectedValue(new Error("File unavailable"));
    const renderer = mountHarness({
      initialDraft: "Unsent draft",
      initialAttachments: [{ attachmentId: "unrelated" }],
      sourceAttachments: [sourceFile],
    });
    await act(async () => {
      await latest!.controller.handleBeginEditTurn("turn-1");
    });
    expect(latest!.snapshot()).toMatchObject({
      editingTurnId: null,
      draft: "Unsent draft",
      pendingAttachments: [{ attachmentId: "unrelated" }],
    });
    expect(latest!.setError).toHaveBeenCalledWith(expect.stringContaining("File unavailable"));
    act(() => renderer.unmount());
  });
});
