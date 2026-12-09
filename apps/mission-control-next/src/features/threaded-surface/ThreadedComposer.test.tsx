import React, { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmModal } from "@goatcitadel/mission-control-shared/components/ConfirmModal";
import { ThreadedComposer } from "./ThreadedComposer";

vi.mock("./ChatOptionsPopover", () => ({
  ChatOptionsPopover: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@goatcitadel/mission-control-shared/components/ChatComposerPlusMenu", async () => {
  const ReactModule = await import("react");
  return {
    ChatComposerPlusMenu: ({ disabled, onAttachFiles, actions = [], children }: any) =>
      ReactModule.createElement(
        "div",
        { className: "chat-plus-menu" },
        ReactModule.createElement(
          "button",
          { type: "button", disabled, "aria-label": "Open chat actions", onClick: () => undefined },
          "+",
        ),
        onAttachFiles
          ? ReactModule.createElement(
              "button",
              {
                type: "button",
                disabled,
                "aria-label": "Attach files",
                className: "chat-plus-action",
                onClick: () => {
                  if (!disabled) {
                    onAttachFiles();
                  }
                },
              },
              "Add files or photos",
            )
          : null,
        ...actions.map((action: any) =>
          ReactModule.createElement(
            "button",
            {
              key: action.label,
              type: "button",
              disabled: action.disabled,
              className: `chat-plus-action${action.active ? " active" : ""}`,
              onClick: action.onSelect,
            },
            action.label,
          ),
        ),
        children,
      ),
  };
});

function buildProps(overrides: Partial<any> = {}) {
  return {
    mode: "chat",
    queueItems: [],
    editingTurnId: null,
    planningMode: "off",
    streamError: null,
    streamErrorSource: null,
    draft: "",
    commandSuggestions: [],
    commandIndex: 0,
    pendingAttachments: [],
    threadKnowledgeAttachments: [],
    delegationSuggestion: null,
    presetOptions: [],
    selectedPresetId: "",
    presetApplyWarning: null,
    selectedTurnRecovery: null,
    selectedTurn: null,
    selectedSessionId: "session-1",
    thread: { sessionId: "session-1", turns: [] },
    selectedContextTurnIds: [],
    outboundContext: null,
    contextSelection: null,
    trust: {
      workspaceLabel: "Test workspace",
      gatewayTone: "muted",
      gatewayLabel: "Gateway ready",
      approvalsSummary: "Decisions clear",
      activeModeLabel: "Chat",
      providerModelSummary: "OpenAI / gpt-test",
      runtimeSummary: "Runtime ready",
    },
    currentWebMode: "auto",
    currentReviewDepth: "off",
    modelCouncilEnabled: false,
    workspaceSnapshotRequest: undefined,
    delegatedScopeControls: null,
    fullWebAccess: false,
    routePreflight: null,
    routePreflightLoading: false,
    routePreflightError: null,
    routeBoundaryAckRequired: false,
    routeBoundaryAcknowledged: false,
    pendingApproval: null,
    pendingUserInput: null,
    workspaceId: "default",
    approvalPending: false,
    userInputPending: false,
    sending: false,
    canSend: true,
    hasActiveStream: false,
    activeStreamTurnAssigned: false,
    composerRef: createRef<HTMLTextAreaElement>(),
    audioInputRef: createRef<HTMLInputElement>(),
    onResumeAll: vi.fn(),
    onRemoveQueuedItem: vi.fn(),
    onCancelEdit: vi.fn(),
    onDismissError: vi.fn(),
    onTogglePlanningMode: vi.fn(),
    onToggleResearchMode: vi.fn(),
    onToggleReviewMode: vi.fn(),
    onToggleModelCouncil: vi.fn(),
    onToggleWorkspaceSnapshot: vi.fn(),
    onRefreshWorkspaceSnapshot: vi.fn(),
    onDismissPresetWarning: vi.fn(),
    onAcknowledgeRouteBoundary: vi.fn(),
    onApprovePending: vi.fn(),
    onDenyPending: vi.fn(),
    onSubmitUserInput: vi.fn(),
    onRetryTurn: vi.fn(),
    onToggleContextTurn: vi.fn(),
    onClearContextSelection: vi.fn(),
    onStartNewThreadFromTurn: vi.fn(),
    onSetDeepMode: vi.fn(),
    onFullWebAccessChange: vi.fn(),
    onReviewRunDetails: vi.fn(),
    onDraftChange: vi.fn(),
    onComposerKeyDown: vi.fn(),
    onComposerPaste: vi.fn(),
    onApplyDraftCommand: vi.fn(),
    onRemoveAttachment: vi.fn(),
    onRemoveThreadKnowledgeAttachment: vi.fn(),
    onAttachFiles: vi.fn(),
    onRunQuickResearch: vi.fn(),
    onOpenPersonalitiesSettings: vi.fn(),
    onAudioFileSelected: vi.fn(),
    onToggleVoiceTalk: vi.fn(),
    onOpenAudioTranscribe: vi.fn(),
    onToggleSpeakResponses: vi.fn(),
    onGenerateImage: vi.fn(),
    onEditImage: vi.fn(),
    onAttachKnowledgeUrl: vi.fn(),
    onKnowledgeUrlDraftChange: vi.fn(),
    onKnowledgeUrlModeChange: vi.fn(),
    onPresetChange: vi.fn(),
    onApplyPreset: vi.fn(),
    onAcceptDelegation: vi.fn(async () => undefined),
    onDismissDelegationSuggestion: vi.fn(),
    onStopActiveTurn: vi.fn(),
    onSend: vi.fn(),
    voiceInputAvailable: false,
    voiceOutputAvailable: false,
    voiceBusy: false,
    voiceTalkActive: false,
    speakResponsesEnabled: false,
    imageGenerationAvailable: true,
    imageEditAvailable: true,
    imageBusy: false,
    knowledgeUrlDraft: "",
    knowledgeUrlMode: "retrieval",
    currentThinkingLevel: "standard",
    currentSpeedMode: "standard",
    currentSubagentPolicy: "off",
    onSetThinkingLevel: vi.fn(),
    onSetSpeedMode: vi.fn(),
    onSetSubagentPolicy: vi.fn(),
    ...overrides,
  } as any;
}

function buildMarkup(overrides: Partial<any> = {}) {
  const props = buildProps(overrides);

  return renderToStaticMarkup(<ThreadedComposer props={props as any} />);
}

async function renderComposer(overrides: Partial<any> = {}): Promise<ReactTestRenderer> {
  let renderer: ReactTestRenderer | null = null;
  await act(async () => {
    renderer = create(<ThreadedComposer props={buildProps(overrides)} />);
  });
  return renderer!;
}

/** True when the element carries the class token (shared elements carry both Classic and cockpit classes). */
function hasClass(node: ReactTestInstance, name: string): boolean {
  return typeof node.props.className === "string" && node.props.className.split(/\s+/).includes(name);
}

function collectText(node: ReactTestInstance): string {
  return node.children
    .map((child) => {
      if (typeof child === "string" || typeof child === "number") {
        return String(child);
      }
      return collectText(child);
    })
    .join(" ");
}

function findButton(root: ReactTestInstance, label: string): ReactTestInstance {
  const button = root.findAll((node) => node.type === "button" && collectText(node).includes(label))[0];
  if (!button) {
    const available = root
      .findAll((node) => node.type === "button")
      .map((node) => collectText(node) || node.props["aria-label"])
      .join(", ");
    throw new Error(`Unable to find button: ${label}. Available buttons: ${available}`);
  }
  return button;
}

function findSuggestionButton(root: ReactTestInstance, label: string): ReactTestInstance {
  const button = root.findAll(
    (node) =>
      node.type === "button" &&
      node.props.className === "mc-next-composer-suggestion" &&
      collectText(node).trim() === label,
  )[0];
  if (!button) {
    throw new Error(`Unable to find suggestion button: ${label}`);
  }
  return button;
}

function findButtons(root: ReactTestInstance, label: string): ReactTestInstance[] {
  return root.findAll((node) => node.type === "button" && collectText(node).includes(label));
}

async function click(node: ReactTestInstance): Promise<void> {
  await act(async () => {
    node.props.onClick({
      defaultPrevented: false,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    });
  });
}

function stubObjectUrls() {
  const createObjectURL = vi.fn(() => "blob:preview");
  const revokeObjectURL = vi.fn();
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: createObjectURL,
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    value: revokeObjectURL,
  });
  return { createObjectURL, revokeObjectURL };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ThreadedComposer", () => {
  it("shows a readable prepared skill request while preserving its exact submit payload", () => {
    const draft =
      "WORKFLOW_SKILL_CAPTURE_V1 " +
      JSON.stringify({ sourceTurnId: "source", guidance: "Keep the checks", actorSha256: "private-binding" }) +
      "\n\nDraft instructions.\n\n<workflow_evidence>\n\n" +
      JSON.stringify({ request: "Review the task", result: "All checks passed" }) +
      "\n\n</workflow_evidence>";
    const markup = buildMarkup({ draft });
    expect(markup).toContain("Draft reusable skill instructions");
    expect(markup).toContain("Keep the checks");
    expect(markup).toContain("Review the source task");
    expect(markup).toContain("All checks passed");
    expect(markup).toContain("Clear prepared request");
    expect(markup).not.toContain("WORKFLOW_SKILL_CAPTURE_V1");
    expect(markup).not.toContain("private-binding");
  });
  it("renders an inline preview shell for pending image attachments", () => {
    const markup = buildMarkup({
      pendingAttachments: [
        {
          attachmentId: "attachment-image-1",
          sessionId: "session-1",
          fileName: "generated-creature.png",
          mimeType: "image/png",
          mediaType: "image",
          sizeBytes: 1024,
          sha256: "hash",
          storageRelPath: "chat/default/generated-creature.png",
          extractStatus: "ready",
          createdAt: "2026-04-22T00:00:00.000Z",
        },
      ],
    });

    expect(markup).toContain("mc-next-composer-image-shell");
    expect(markup).toContain("/api/v1/chat/attachments/attachment-image-1/content?disposition=inline");
    expect(markup).toContain("Open");
    expect(markup).toContain("Download");
  });

  it("surfaces provider detail from the shared error mapper", () => {
    const markup = buildMarkup({
      streamError:
        'API error 500: {"error":"image generation failed (500 Internal Server Error): {\\"error\\": {\\"message\\": \\"Upstream timeout while contacting the provider.\\"}}"}',
      streamErrorSource: "send",
    });

    expect(markup).toContain("Upstream timeout while contacting the provider.");
    expect(markup).toContain("Your prompt was kept in the composer so you can edit and resend it.");
  });

  it("offers the retained-prompt Chat recovery only when the host provides it", async () => {
    const onSendRetainedPromptAsChat = vi.fn();
    const renderer = await renderComposer({
      draft: "Generate an image of a launch console",
      streamError: "Image generation timed out.",
      streamErrorSource: "image_generate",
      onSendRetainedPromptAsChat,
    });

    await click(findButton(renderer.root, "Send as chat"));

    expect(onSendRetainedPromptAsChat).toHaveBeenCalledTimes(1);
  });

  it("surfaces route preflight failures once, beside the disabled Send", () => {
    const markup = buildMarkup({
      canSend: false,
      routePreflightError: "No active provider configured.",
    });

    const visibleText = markup.replace(/<[^>]+>/g, " ");
    expect(visibleText.split("No active provider configured.")).toHaveLength(2);
    expect(markup).not.toContain("Route blocked");
    expect(markup).not.toContain('role="alert"');
  });

  it("keeps waiting-turn recovery copy with the active work panel", () => {
    const waiting = buildMarkup({
      pendingApproval: {
        approvalId: "approval-1",
        toolName: "shell.exec",
        reason: "Waiting for verification approval.",
      },
      selectedTurn: { turnId: "turn-1", trace: { status: "waiting_for_approval" } },
      selectedTurnRecovery: { summary: "Review the pending approval so the turn can continue.", action: "none" },
    });
    expect(waiting).not.toContain("Review the pending approval so the turn can continue.");
    expect(waiting).not.toContain("waiting_for_approval");

    const interrupted = buildMarkup({
      selectedTurn: { turnId: "turn-2", trace: { status: "waiting_for_user_input" } },
      selectedTurnRecovery: { summary: "Answer the pending question to continue.", action: "none" },
    });
    expect(interrupted).not.toContain("Answer the pending question to continue.");
    expect(interrupted).not.toContain("Waiting for your answer");
    expect(interrupted).not.toContain("waiting_for_user_input");
  });

  it("explains a chat with no connected model without a dead Configure destination", async () => {
    const renderer = await renderComposer({
      canSend: false,
      providerOptions: [{ providerId: "llamacpp", label: "llama.cpp", models: ["gemma-4-local"] }],
      routePreflight: {
        selectionSource: "global",
        blockedReason: "No model provider is configured yet. Open Configure and connect a provider first.",
      },
    });
    const send = renderer.root
      .findAllByType("button")
      .find((button) => button.props.className === "mc-next-composer-primary")!;
    const hint = renderer.root.findByProps({ id: send.props["aria-describedby"] });
    expect(collectText(hint)).toBe("No model is connected yet.");
    expect(String(hint.props.className).split(" ")).toContain("mc-next-composer-send-block");
    expect(collectText(renderer.root)).not.toContain("Configure");
  });

  it("renders the composer with the default chat affordances when planning mode is off", () => {
    const markup = buildMarkup({
      planningMode: "off",
    });

    // The dense selectors moved to the Context Drawer's Assist tab; the
    // composer keeps lightweight quick actions for the common paths.
    expect(markup).not.toContain("Shift+Tab");
    expect(markup).toContain(">Plan<");
    expect(markup).toContain(">Research<");
    expect(markup).toContain(">Review<");
    // Council appears only while the Gateway reports it available.
    expect(markup).not.toContain(">Council<");
    expect(buildMarkup({ planningMode: "off", modelCouncilAvailable: true })).toContain(">Council<");
    expect(markup).toContain(">Attach context<");
    expect(markup).not.toContain("Subagent policy");
    expect(markup).not.toContain("Thinking level");
    expect(markup).toContain("OpenAI / gpt-test");
    expect(markup).toContain("Tokens unavailable / Cost unavailable");
    expect(markup).toContain("Attach files");
    expect(markup).toContain("Send");
    expect(markup).not.toContain(">Delegate<");
    expect(markup).not.toContain(">Implement<");
    expect(markup).not.toContain("Start talk");
    expect(markup).not.toContain("Planning mode is on");
  });

  it("arms quick send options without submitting until Send is clicked", async () => {
    const callbacks = {
      onTogglePlanningMode: vi.fn(),
      onToggleResearchMode: vi.fn(),
      onToggleReviewMode: vi.fn(),
      onToggleModelCouncil: vi.fn(),
      onAttachFiles: vi.fn(),
      onRunQuickResearch: vi.fn(),
      onReviewRunDetails: vi.fn(),
      onSend: vi.fn(),
    };
    const renderer = await renderComposer({
      draft: "Summarize this with sources",
      planningMode: "advisory",
      currentWebMode: "quick",
      currentReviewDepth: "standard",
      modelCouncilEnabled: true,
      pendingAttachments: [
        {
          attachmentId: "attachment-brief",
          fileName: "brief.md",
          mimeType: "text/markdown",
          sizeBytes: 42,
        },
      ],
      ...callbacks,
    });

    expect(findSuggestionButton(renderer.root, "Plan").props["aria-pressed"]).toBe(true);
    expect(findSuggestionButton(renderer.root, "Research").props["aria-pressed"]).toBe(true);
    expect(findSuggestionButton(renderer.root, "Review").props["aria-pressed"]).toBe(true);
    expect(findSuggestionButton(renderer.root, "Council").props["aria-pressed"]).toBe(true);
    expect(findSuggestionButton(renderer.root, "Attach context").props["aria-pressed"]).toBe(true);

    await click(findSuggestionButton(renderer.root, "Plan"));
    await click(findSuggestionButton(renderer.root, "Research"));
    await click(findSuggestionButton(renderer.root, "Review"));
    await click(findSuggestionButton(renderer.root, "Council"));
    await click(findSuggestionButton(renderer.root, "Attach context"));

    expect(callbacks.onTogglePlanningMode).toHaveBeenCalledTimes(1);
    expect(callbacks.onToggleResearchMode).toHaveBeenCalledTimes(1);
    expect(callbacks.onToggleReviewMode).toHaveBeenCalledTimes(1);
    expect(callbacks.onToggleModelCouncil).toHaveBeenCalledTimes(1);
    expect(callbacks.onAttachFiles).toHaveBeenCalledTimes(1);
    expect(callbacks.onRunQuickResearch).not.toHaveBeenCalled();
    expect(callbacks.onReviewRunDetails).not.toHaveBeenCalled();
    expect(callbacks.onSend).not.toHaveBeenCalled();

    await click(findButton(renderer.root, "Send"));
    expect(callbacks.onSend).toHaveBeenCalledTimes(1);
  });

  it("arms an available Council, and keeps a stale arming removable when it is unavailable", async () => {
    const onToggleModelCouncil = vi.fn();
    const available = await renderComposer({ modelCouncilAvailable: true, onToggleModelCouncil });
    const council = findSuggestionButton(available.root, "Council");
    expect(council.props.disabled).toBe(false);
    expect(council.props["aria-pressed"]).toBe(false);
    expect(council.props.title).toBe("Ask a model council with the next send");
    await click(council);
    expect(onToggleModelCouncil).toHaveBeenCalledTimes(1);
    available.unmount();

    const stale = await renderComposer({
      modelCouncilEnabled: true,
      modelCouncilAvailable: false,
      onToggleModelCouncil,
    });
    const staleCouncil = findSuggestionButton(stale.root, "Council");
    expect(staleCouncil.props.disabled).toBe(false);
    expect(staleCouncil.props["aria-pressed"]).toBe(true);
    expect(staleCouncil.props.title).toBe("Model council is temporarily unavailable; click to turn it off");
    stale.unmount();
  });

  it("requests an available workspace snapshot and explains what the Gateway records", async () => {
    const onToggleWorkspaceSnapshot = vi.fn();
    const unarmed = await renderComposer({ workspaceSnapshotAvailable: true, onToggleWorkspaceSnapshot });
    const include = findButton(unarmed.root, "Include workspace snapshot");
    expect(include.props.disabled).toBeFalsy();
    await click(include);
    expect(onToggleWorkspaceSnapshot).toHaveBeenCalledTimes(1);
    unarmed.unmount();

    const armed = await renderComposer({
      workspaceSnapshotAvailable: true,
      workspaceSnapshotRequest: { capture: true, requestId: "snapshot-request-1" },
      onToggleWorkspaceSnapshot,
    });
    const text = collectText(armed.root);
    expect(text).toContain("Workspace snapshot requested.");
    expect(text).toContain("no file names or contents");
    expect(text).not.toContain("temporarily unavailable");
    expect(findButtons(armed.root, "Remove workspace snapshot")).toHaveLength(1);
    await click(findButton(armed.root, "Remove snapshot"));
    expect(onToggleWorkspaceSnapshot).toHaveBeenCalledTimes(2);
    armed.unmount();
  });

  it("hides new workspace snapshots while unavailable and lets a saved request be removed", async () => {
    const onToggleWorkspaceSnapshot = vi.fn();
    const onRefreshWorkspaceSnapshot = vi.fn();
    const unarmed = await renderComposer({ onToggleWorkspaceSnapshot, onRefreshWorkspaceSnapshot });
    expect(findButtons(unarmed.root, "Include workspace snapshot")).toHaveLength(0);
    expect(findButtons(unarmed.root, "Refresh snapshot")).toHaveLength(0);
    expect(collectText(unarmed.root)).not.toContain("Workspace snapshot");
    expect(onToggleWorkspaceSnapshot).not.toHaveBeenCalled();
    unarmed.unmount();

    const armed = await renderComposer({
      workspaceSnapshotRequest: { capture: true, requestId: "snapshot-request-1" },
      onToggleWorkspaceSnapshot,
      onRefreshWorkspaceSnapshot,
    });
    const text = collectText(armed.root);
    expect(text).toContain("Workspace snapshot is temporarily unavailable");
    expect(text).toContain("Remove this saved request before sending");
    expect(findSuggestionButton(armed.root, "Attach context").props["aria-pressed"]).toBe(true);
    expect(findButtons(armed.root, "Refresh snapshot")).toHaveLength(0);
    await click(findButton(armed.root, "Remove snapshot"));
    expect(onRefreshWorkspaceSnapshot).not.toHaveBeenCalled();
    expect(onToggleWorkspaceSnapshot).toHaveBeenCalledTimes(1);
    armed.unmount();
  });

  it("explains why a saved routed-context selection blocks Send", () => {
    const markup = buildMarkup({
      canSend: false,
      profileDependentAdmissionBlockReason:
        "Routed documents are temporarily unavailable. Remove the document selection to send.",
    });
    expect(markup).toContain("Routed documents are temporarily unavailable.");
    expect(markup).toContain("Remove the document selection to send.");
  });

  it("requests only a selected server-owned delegated scope candidate", async () => {
    const onRequest = vi.fn();
    const onReload = vi.fn();
    const renderer = await renderComposer({
      delegatedScopeControls: {
        stepLabel: "Workspace explorer",
        candidates: [
          { candidateId: "a".repeat(64), label: "docs", scopeHash: "1".repeat(64) },
          { candidateId: "b".repeat(64), label: "packages", scopeHash: "1".repeat(64) },
        ],
        loading: false,
        requesting: false,
        error: null,
        onReload,
        onRequest,
      },
    });

    const text = collectText(renderer.root);
    expect(text).toContain("Request additional scope for");
    expect(text).toContain("Workspace explorer");
    expect(text).toContain("server-owned workspace path");
    expect(text).toContain("cannot grant arbitrary host-folder access");
    expect(renderer.root.findAllByProps({ "aria-label": "Host folder path" })).toHaveLength(0);
    const select = renderer.root.findByProps({ "aria-label": "Eligible workspace path" });
    await act(async () => select.props.onChange({ target: { value: "b".repeat(64) } }));
    await click(findButton(renderer.root, "Request additional scope"));
    expect(onRequest).toHaveBeenCalledWith("b".repeat(64));
    expect(onRequest).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });

  it("keeps governed scope expansion actionable during a live delegation stream but not through blockers", async () => {
    const candidate = { candidateId: "a".repeat(64), label: "docs", scopeHash: "1".repeat(64) };
    const onRequest = vi.fn();
    const controls = {
      stepLabel: "Workspace explorer",
      candidates: [candidate],
      loading: false,
      requesting: false,
      error: null,
      onReload: vi.fn(),
      onRequest,
    };
    const streaming = await renderComposer({
      sending: true,
      hasActiveStream: true,
      delegatedScopeControls: controls,
    });
    expect(streaming.root.findByProps({ "aria-label": "Eligible workspace path" }).props.disabled).toBe(false);
    expect(findButton(streaming.root, "Request additional scope").props.disabled).toBe(false);
    await click(findButton(streaming.root, "Request additional scope"));
    expect(onRequest).toHaveBeenCalledWith(candidate.candidateId);
    streaming.unmount();

    const blocked = await renderComposer({
      sending: true,
      delegatedScopeControls: controls,
      pendingApproval: {
        approvalId: "approval-existing",
        kind: "tool_call",
        reason: "Resolve the current approval first.",
      },
    });
    expect(blocked.root.findByProps({ "aria-label": "Eligible workspace path" }).props.disabled).toBe(true);
    expect(findButton(blocked.root, "Request additional scope").props.disabled).toBe(true);
    blocked.unmount();

    const historical = await renderComposer({ historicalReadOnly: true, delegatedScopeControls: controls });
    expect(findButton(historical.root, "Request additional scope").props.disabled).toBe(true);
    historical.unmount();

    const requesting = await renderComposer({
      delegatedScopeControls: { ...controls, requesting: true },
    });
    expect(requesting.root.findByProps({ "aria-label": "Eligible workspace path" }).props.disabled).toBe(true);
    expect(findButton(requesting.root, "Requesting…").props.disabled).toBe(true);
    requesting.unmount();
  });

  it("shows canonical approval wait and unavailable scope states without a raw path field", async () => {
    const pending = await renderComposer({
      delegatedScopeControls: {
        stepLabel: "Coder",
        candidates: [],
        loading: false,
        requesting: false,
        pendingApprovalId: "approval-1",
        error: null,
        onReload: vi.fn(),
        onRequest: vi.fn(),
      },
    });
    expect(collectText(pending.root)).toContain("Waiting for the canonical scope-expansion approval decision");
    expect(findButtons(pending.root, "Request additional scope")).toHaveLength(0);
    expect(pending.root.findAllByProps({ "aria-label": "Eligible workspace path" })).toHaveLength(0);
    pending.unmount();

    const unavailable = await renderComposer({
      delegatedScopeControls: {
        stepLabel: "Coder",
        candidates: [],
        loading: false,
        requesting: false,
        error: "Eligible scope is unavailable.",
        onReload: vi.fn(),
        onRequest: vi.fn(),
      },
    });
    expect(collectText(unavailable.root)).toContain("No additional eligible workspace paths are available");
    expect(collectText(unavailable.root)).toContain("Eligible scope is unavailable");
    expect(unavailable.root.findAllByProps({ "aria-label": "Host folder path" })).toHaveLength(0);
    unavailable.unmount();
  });

  it("renders the active personality presence when runtime truth is available", () => {
    const markup = buildMarkup({
      activePersonality: {
        name: "Calm Operator",
        tone: "Concise and warm",
        scope: "thread_override",
        avatarLabel: "CO",
        animation: "ambient",
      },
    });

    expect(markup).toContain("mc-next-personality-chip");
    expect(markup).toContain("Calm Operator");
    expect(markup).toContain("Thread override");
    expect(markup).toContain("Concise and warm");
    expect(markup).toContain('data-animated="true"');
    expect(markup).not.toContain("/settings/personalities");
  });

  it("does not invent a personality presence when runtime truth is unavailable", () => {
    expect(buildMarkup()).not.toContain("mc-next-personality-chip");
    expect(
      buildMarkup({
        presetOptions: [{ value: "review", label: "Review preset" }],
        selectedPresetId: "review",
      }),
    ).not.toContain("mc-next-personality-chip");
  });

  it("keeps the personality catalog discoverable when no personality is active", async () => {
    const onOpenPersonalitiesSettings = vi.fn();
    const renderer = await renderComposer({ onOpenPersonalitiesSettings });

    await act(async () => {
      renderer.root
        .findAllByType("button")
        .find((button) => button.children.includes("Browse personalities"))
        ?.props.onClick();
    });

    expect(onOpenPersonalitiesSettings).toHaveBeenCalledTimes(1);
  });

  it("opens personality settings through the host callback instead of a raw link", async () => {
    const onOpenPersonalitiesSettings = vi.fn();
    const renderer = await renderComposer({
      activePersonality: {
        name: "Calm Operator",
        scope: "citadel_default",
      },
      onOpenPersonalitiesSettings,
    });

    await act(async () => {
      renderer.root.findByProps({ className: "mc-next-personality-chip" }).props.onClick();
    });

    expect(onOpenPersonalitiesSettings).toHaveBeenCalledTimes(1);
  });

  it("surfaces memory as historical last-turn state and omits empty or in-progress memory", () => {
    const completedMemory = buildMarkup({
      thread: {
        sessionId: "session-1",
        turns: [{ turnId: "turn-1", trace: { status: "completed", memoryMode: "workspace" } }],
      },
    });
    expect(completedMemory).toContain("Last turn: workspace");

    const runningMemory = buildMarkup({
      thread: {
        sessionId: "session-1",
        turns: [{ turnId: "turn-1", trace: { status: "running", memoryMode: "workspace" } }],
      },
    });
    expect(runningMemory).not.toContain("Last turn: workspace");

    const emptyMemory = buildMarkup({
      thread: {
        sessionId: "session-1",
        turns: [{ turnId: "turn-1", trace: { status: "completed", memoryMode: "off" } }],
      },
    });
    expect(emptyMemory).not.toContain("Last turn:");
  });

  it("shows selected context and capability chips beside the composer title", async () => {
    const onClearContextSelection = vi.fn();
    const renderer = await renderComposer({
      selectedContextTurnIds: ["turn-1"],
      contextSelection: { label: "2 selected turns", turnCount: 2, sourceLabel: "Launch plan" },
      onClearContextSelection,
      thread: {
        sessionId: "session-1",
        turns: [
          {
            turnId: "turn-1",
            trace: { status: "completed" },
            toolRuns: [
              { toolRunId: "skill-run", toolName: "skill.run", args: { skillId: "planner" } },
              { toolRunId: "connector-run", toolName: "integration.send", args: { connectionId: "slack" } },
              { toolRunId: "mcp-run", toolName: "mcp.invoke", args: { serverId: "github" } },
            ],
          },
        ],
      },
    });

    const text = collectText(renderer.root);
    expect(text).toMatch(/Context:\s+2 selected turns/);
    expect(text).toContain("Skills: planner");
    expect(text).toContain("Connectors: slack");
    expect(text).toContain("MCP: github");

    await click(findButton(renderer.root, "Context:"));
    expect(onClearContextSelection).toHaveBeenCalledTimes(1);
  });

  it.each(["off", "false", "0", "no", "disabled", " OFF "])(
    "honors %s as a composer v2 kill switch false value",
    (value) => {
      const getItem = vi.fn(() => value);
      const previousWindow = globalThis.window;
      Object.defineProperty(globalThis, "window", {
        value: {
          localStorage: { getItem },
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
        configurable: true,
      });

      try {
        const markup = buildMarkup();
        expect(markup).not.toContain("mc-next-context-strip");
      } finally {
        Object.defineProperty(globalThis, "window", { value: previousWindow, configurable: true });
      }
    },
  );

  it("shows an explicit action to leave planning mode", () => {
    const markup = buildMarkup({
      planningMode: "advisory",
    });

    // The advisory-mode banner stays in the composer so the operator notices
    // the posture even while the underlying toggle now lives in the drawer.
    expect(markup).toContain("Planning mode is on");
    expect(markup).toContain("Turn planning off");
  });

  it("keeps approval decisions out of the docked composer", () => {
    const markup = buildMarkup({
      pendingApproval: {
        approvalId: "approval-1",
        kind: "tool_call",
        toolName: "filesystem.write",
        reason: "Needs permission to update a file.",
        affectedResources: ["README.md"],
      },
    });

    expect(markup).not.toContain("mc-next-composer-blocking-prompt");
    expect(markup).not.toContain("Approval required");
    expect(markup).not.toContain("Action type: tool_call");
    expect(markup).not.toContain("Touches: README.md");
  });

  it("keeps durable user-input forms out of the docked composer", () => {
    const markup = buildMarkup({
      pendingUserInput: {
        turnId: "turn-1",
        promptId: "prompt-1",
        kind: "text",
        title: "Need a constraint",
        question: "What budget should Cowork optimize for?",
        placeholder: "Budget",
        dismissible: false,
      },
    });

    expect(markup).not.toContain("mc-next-composer-blocking-prompt");
    expect(markup).not.toContain("Need a constraint");
    expect(markup).not.toContain("Answer required");
  });

  it("keeps the blocked composer free of a second decision card", () => {
    const approvalMarkup = buildMarkup({
      pendingApproval: {
        approvalId: "approval-1",
        kind: "tool_call",
        toolName: "browser.search",
        reason: "Needs approval.",
      },
    });
    expect(approvalMarkup).not.toContain("mc-next-composer-blocking-prompt");
    expect(approvalMarkup).not.toContain("mc-next-composer-blocked-actions");
    expect(approvalMarkup).not.toContain("Approval required");
    expect(approvalMarkup).not.toContain(">Research<");
    expect(approvalMarkup).not.toContain(">Attach context<");

    const userInputMarkup = buildMarkup({
      pendingUserInput: {
        turnId: "turn-1",
        promptId: "prompt-1",
        kind: "text",
        title: "Need input",
        question: "Continue?",
      },
    });
    expect(userInputMarkup).not.toContain("Answer required");
    expect(userInputMarkup).not.toContain("mc-next-composer-blocked-actions");
    expect(userInputMarkup).not.toContain(">Research<");
  });

  it("disables side-effecting composer controls while blockers are active", async () => {
    const callbacks = {
      onAttachFiles: vi.fn(),
      onAudioFileSelected: vi.fn(),
      onPresetChange: vi.fn(),
      onApplyPreset: vi.fn(),
      onKnowledgeUrlDraftChange: vi.fn(),
      onKnowledgeUrlModeChange: vi.fn(),
      onAttachKnowledgeUrl: vi.fn(),
    };
    const renderer = await renderComposer({
      draft: "Research this",
      pendingApproval: {
        approvalId: "approval-1",
        kind: "tool_call",
        toolName: "browser.search",
        reason: "Needs approval.",
      },
      presetOptions: [{ value: "review", label: "Review preset" }],
      selectedPresetId: "review",
      knowledgeUrlDraft: "https://example.test/source",
      knowledgeUrlMode: "retrieval",
      voiceInputAvailable: true,
      imageGenerationAvailable: true,
      ...callbacks,
    });

    expect(renderer.root.findByProps({ "aria-label": "Open chat actions" }).props.disabled).toBe(true);

    const attachFilesButton = renderer.root.findByProps({ "aria-label": "Attach files" });
    expect(attachFilesButton.props.disabled).toBe(true);
    await click(attachFilesButton);

    const presetSelect = renderer.root.findByProps({ id: "threaded-composer-preset" });
    const applyPresetButton = findButton(renderer.root, "Apply");
    const knowledgeInput = renderer.root.findByProps({ id: "threaded-composer-knowledge-url" });
    const knowledgeModeSelect = renderer.root.findAllByType("select").find((node) => node.props.value === "retrieval")!;
    const attachSourceButton = findButton(renderer.root, "Attach source");
    const audioInput = renderer.root.findByProps({ accept: "audio/*" });

    expect(presetSelect.props.disabled).toBe(true);
    expect(applyPresetButton.props.disabled).toBe(true);
    expect(knowledgeInput.props.disabled).toBe(true);
    expect(knowledgeModeSelect.props.disabled).toBe(true);
    expect(attachSourceButton.props.disabled).toBe(true);
    expect(audioInput.props.disabled).toBe(true);

    await act(async () => {
      presetSelect.props.onChange({ target: { value: "daily" } });
      knowledgeInput.props.onChange({ target: { value: "https://example.test/next" } });
      knowledgeModeSelect.props.onChange({ target: { value: "full_text" } });
      audioInput.props.onChange({ target: { files: ["audio-file"] } });
    });
    await click(applyPresetButton);
    await click(attachSourceButton);

    expect(callbacks.onAttachFiles).not.toHaveBeenCalled();
    expect(callbacks.onPresetChange).not.toHaveBeenCalled();
    expect(callbacks.onApplyPreset).not.toHaveBeenCalled();
    expect(callbacks.onKnowledgeUrlDraftChange).not.toHaveBeenCalled();
    expect(callbacks.onKnowledgeUrlModeChange).not.toHaveBeenCalled();
    expect(callbacks.onAttachKnowledgeUrl).not.toHaveBeenCalled();
    expect(callbacks.onAudioFileSelected).not.toHaveBeenCalled();

    await act(async () => {
      renderer.update(
        <ThreadedComposer
          props={buildProps({
            pendingApproval: null,
            pendingUserInput: {
              turnId: "turn-1",
              promptId: "prompt-1",
              kind: "text",
              title: "Need input",
              question: "Continue?",
            },
          })}
        />,
      );
    });
    expect(renderer.root.findByProps({ "aria-label": "Open chat actions" }).props.disabled).toBe(true);
  });

  it("uses the compact suggestion popover for dollar skill mentions", () => {
    const markup = buildMarkup({
      commandSuggestions: [
        {
          key: "mention-react-expert",
          command: "$react-expert",
          description: "enabled · React Expert",
          applyValue: "$react-expert",
        },
      ],
    });

    expect(markup).toContain('aria-label="Composer suggestions"');
    expect(markup).toContain("$react-expert");
  });

  it("renders one searchable palette with source truth, failure isolation, and keyboard selection", async () => {
    const onOpen = vi.fn();
    const onClose = vi.fn();
    const onQueryChange = vi.fn();
    const onIndexChange = vi.fn();
    const onSelect = vi.fn();
    const renderer = await renderComposer({
      commandSuggestions: [
        {
          key: "model-openai-test",
          command: "gpt-test",
          description: "Use the configured test model.",
          applyValue: "/model openai/gpt-test",
          source: "models",
          sourceLabel: "Model",
          availabilityLabel: "Available",
          action: { type: "select_model", providerId: "openai", model: "gpt-test" },
        },
      ],
      composerPalette: {
        enabled: true,
        globalOpen: true,
        query: "gpt",
        loading: false,
        failures: [{ source: "files", sourceLabel: "Workspace files", message: "offline" }],
        onOpen,
        onClose,
        onQueryChange,
        onIndexChange,
        onSelect,
      },
    });

    const search = renderer.root.findByProps({
      placeholder: "Commands, models, agents, skills, projects, files, URLs…",
    });
    const paletteText = collectText(renderer.root).replace(/\s+/gu, " ");
    expect(renderer.root.findByProps({ role: "dialog", "aria-label": "Command Palette" })).toBeTruthy();
    expect(findButton(renderer.root, "Close").props["aria-label"]).toBe("Close Chat command palette");
    expect(paletteText).toContain("Model");
    expect(paletteText).not.toContain("Model · Available");
    expect(paletteText).toContain("Workspace files unavailable; other sources remain available.");

    await act(async () => {
      search.props.onChange({ target: { value: "new query" } });
      search.props.onKeyDown({ key: "ArrowDown", preventDefault: vi.fn() });
      search.props.onKeyDown({ key: "Enter", preventDefault: vi.fn() });
    });

    expect(onQueryChange).toHaveBeenCalledWith("new query");
    expect(onIndexChange).toHaveBeenCalledWith(0);
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ key: "model-openai-test" }));
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("labels palette rows only with source and availability that add information", async () => {
    const renderer = await renderComposer({
      commandSuggestions: [
        {
          key: "cmd-model",
          command: "/model",
          description: "Override provider/model for this session.",
          applyValue: "/model ",
          sourceLabel: "Command",
          availabilityLabel: "Available",
        },
        {
          key: "model-local",
          command: "gemma-4-local",
          description: "Use gemma-4-local from llama.cpp.",
          applyValue: "/model llamacpp/gemma-4-local",
          sourceLabel: "Model",
          availabilityLabel: "Local endpoint",
        },
        {
          key: "agent-reviewer",
          command: "@reviewer",
          description: "Code reviewer preset.",
          applyValue: "@reviewer",
          sourceLabel: "Agent preset",
          availabilityLabel: "Available",
        },
      ],
      commandIndex: 0,
      composerPalette: {
        enabled: true,
        globalOpen: true,
        query: "",
        loading: false,
        failures: [],
        onOpen: vi.fn(),
        onClose: vi.fn(),
        onQueryChange: vi.fn(),
        onIndexChange: vi.fn(),
        onSelect: vi.fn(),
      },
    });
    const rowMeta = (key: string) => {
      const row = renderer.root.findAll(
        (node) => node.props.role === "option" && String(node.props.id).endsWith(key),
      )[0]!;
      return row.findAllByType("small").map((node) => collectText(node).replace(/\s+/gu, " ").trim());
    };
    expect(rowMeta("cmd-model")).toEqual([]);
    expect(rowMeta("model-local")).toEqual(["Model · Local endpoint"]);
    expect(rowMeta("agent-reviewer")).toEqual(["Agent preset"]);
  });

  it("keeps palette keyboard selection and the active option in sync", async () => {
    const onIndexChange = vi.fn();
    const renderer = await renderComposer({
      commandSuggestions: ["first", "second", "third"].map((key) => ({
        key,
        command: `/${key}`,
        description: `${key} command`,
        applyValue: `/${key}`,
      })),
      commandIndex: 1,
      composerPalette: {
        enabled: true,
        globalOpen: true,
        query: "",
        loading: false,
        failures: [],
        onOpen: vi.fn(),
        onClose: vi.fn(),
        onQueryChange: vi.fn(),
        onIndexChange,
        onSelect: vi.fn(),
      },
    });
    const options = renderer.root.findAll((node) => node.props.role === "option");
    expect(options.map((option) => option.props["aria-selected"])).toEqual([false, true, false]);
    expect(String(options[1]!.props.className)).toContain("active");
    const search = renderer.root.findByProps({
      placeholder: "Commands, models, agents, skills, projects, files, URLs…",
    });
    expect(search.props["aria-activedescendant"]).toBe(options[1]!.props.id);
    await act(async () => {
      for (const key of ["ArrowUp", "ArrowDown", "Home", "End"])
        search.props.onKeyDown({ key, preventDefault: vi.fn() });
    });
    expect(onIndexChange.mock.calls).toEqual([[0], [2], [0], [2]]);
  });

  it("keeps drafting enabled while explaining a provider-blocked Send action", async () => {
    const renderer = await renderComposer({
      draft: "Keep this draft while setting up a provider.",
      canSend: false,
      routePreflightError: "No provider is configured.",
    });
    const composer = renderer.root.findByProps({ "aria-label": "Message composer" });
    const send = renderer.root
      .findAllByType("button")
      .find((button) => button.props.className === "mc-next-composer-primary")!;
    expect(composer.props.disabled).not.toBe(true);
    expect(composer.props.value).toBe("Keep this draft while setting up a provider.");
    expect(send.props.disabled).toBe(true);
    expect(send.props["aria-describedby"]).toBeTruthy();
    expect(collectText(renderer.root)).not.toContain("Sending is unavailable:");
    expect(collectText(renderer.root)).toContain("No provider is configured.");
  });

  it("closes the Chat palette with Escape or its visible control and restores composer focus", async () => {
    const focus = vi.fn();
    const onClose = vi.fn();
    const palette = {
      enabled: true,
      globalOpen: true,
      query: "",
      loading: false,
      failures: [],
      onOpen: vi.fn(),
      onClose,
      onQueryChange: vi.fn(),
      onIndexChange: vi.fn(),
      onSelect: vi.fn(),
    };
    const composerRef = React.createRef<HTMLTextAreaElement>();
    const props = buildProps({ composerPalette: palette, composerRef });
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<ThreadedComposer props={props} />);
    });

    const closeButton = renderer.root.findByProps({ "aria-label": "Close Chat command palette" });
    await click(closeButton);
    expect(onClose).toHaveBeenCalledTimes(1);
    (composerRef as any).current = { focus };
    await act(async () => {
      renderer.update(<ThreadedComposer props={{ ...props, composerPalette: { ...palette, globalOpen: false } }} />);
    });
    await act(async () => new Promise((resolve) => globalThis.setTimeout(resolve, 0)));
    expect(focus).toHaveBeenCalled();

    const reopenProps = { ...props, composerPalette: palette };
    await act(async () => renderer.update(<ThreadedComposer props={reopenProps} />));
    const dialog = renderer.root.findByProps({ role: "dialog", "aria-label": "Command Palette" });
    await act(async () => {
      dialog.props.onKeyDown({ key: "Escape", preventDefault: vi.fn() });
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("keeps Tab navigation within the open Chat command palette", async () => {
    vi.stubGlobal("document", { activeElement: null });
    const renderer = await renderComposer({
      composerPalette: {
        enabled: true,
        globalOpen: true,
        query: "",
        loading: false,
        failures: [],
        onOpen: vi.fn(),
        onClose: vi.fn(),
        onQueryChange: vi.fn(),
        onIndexChange: vi.fn(),
        onSelect: vi.fn(),
      },
    });
    const first = { focus: vi.fn(), getAttribute: () => null };
    const last = { focus: vi.fn(), getAttribute: () => null };
    (document as any).activeElement = last;
    const preventDefault = vi.fn();
    const dialog = renderer.root.findByProps({ role: "dialog", "aria-label": "Command Palette" });
    await act(async () =>
      dialog.props.onKeyDown({
        key: "Tab",
        shiftKey: false,
        preventDefault,
        currentTarget: {
          querySelectorAll: () => [first, last],
          contains: (node: unknown) => node === first || node === last,
        },
      }),
    );
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(first.focus).toHaveBeenCalledTimes(1);
  });

  it("confirms project switches before applying the palette action", async () => {
    const onSelect = vi.fn();
    const projectItem = {
      key: "project-goatcitadel",
      command: "GoatCitadel",
      description: "F:/code/personal-ai",
      applyValue: "project-1",
      source: "projects",
      sourceLabel: "Project",
      availabilityLabel: "Switch with confirmation",
      action: { type: "switch_project", projectId: "project-1", projectName: "GoatCitadel" },
    };
    const renderer = await renderComposer({
      commandSuggestions: [projectItem],
      projectSwitchContext: {
        workspaceId: "default",
        session: { sessionId: "session-1", workspaceId: "default", revision: 7 },
        projects: [
          {
            projectId: "project-1",
            workspaceId: "default",
            revision: 1,
            name: "GoatCitadel",
            workspacePath: "F:/code/goat",
            lifecycleStatus: "active",
          },
        ],
        mutationPending: false,
      },
      composerPalette: {
        enabled: true,
        globalOpen: true,
        query: "",
        loading: false,
        failures: [],
        onOpen: vi.fn(),
        onClose: vi.fn(),
        onQueryChange: vi.fn(),
        onIndexChange: vi.fn(),
        onSelect,
      },
    });

    await click(findButton(renderer.root, "GoatCitadel"));
    expect(onSelect).not.toHaveBeenCalled();
    const confirm = renderer.root.findAllByType(ConfirmModal).find((modal) => modal.props.open);
    expect(confirm?.props.message).toContain("Switch to GoatCitadel in workspace default?");
    await act(async () => confirm?.props.onConfirm());
    expect(onSelect).toHaveBeenCalledWith(projectItem);
  });

  it("uses surface-specific primary action labels", () => {
    expect(buildMarkup({ mode: "cowork" })).toContain("Delegate");
    expect(buildMarkup({ mode: "code" })).toContain("Implement");
  });

  it("shows saved subagent suggestions as unavailable and dismissible", async () => {
    const onAcceptDelegation = vi.fn(async () => undefined);
    const onDismissDelegationSuggestion = vi.fn();
    const renderer = await renderComposer({
      mode: "cowork",
      delegationSuggestion: {
        suggestionId: "suggestion-1",
        sessionId: "session-1",
        objective: "Research launch options, verify sources, and synthesize the final brief.",
        roles: ["Researcher", "QA"],
        mode: "parallel",
        confidence: 0.82,
        reason: "Independent research and verification can run side by side.",
        source: "heuristic",
        createdAt: "2026-05-16T00:00:00.000Z",
      },
      onAcceptDelegation,
      onDismissDelegationSuggestion,
    });

    const text = collectText(renderer.root);
    expect(text).toContain("Subagent approval");
    expect(text).toContain("Subagents unavailable");
    expect(text).toContain("Subagent delegation is temporarily unavailable");
    expect(text).toContain("82% confidence");
    expect(text).toContain("Researcher");
    expect(text).toContain("QA");

    expect(findButton(renderer.root, "Subagents unavailable").props.disabled).toBe(true);
    await click(findButton(renderer.root, "Keep single run"));

    expect(onAcceptDelegation).not.toHaveBeenCalled();
    expect(onDismissDelegationSuggestion).toHaveBeenCalledTimes(1);
  });

  it("offers explicit approval for an available supervised delegation", async () => {
    const onAcceptDelegation = vi.fn(async () => undefined);
    const renderer = await renderComposer({
      supervisedDelegationAvailable: true,
      onAcceptDelegation,
      delegationSuggestion: {
        suggestionId: "suggestion-1",
        sessionId: "session-1",
        objective: "Review the change",
        roles: ["QA"],
        mode: "parallel",
        confidence: 0.8,
        source: "heuristic",
        createdAt: "2026-10-11T00:00:00Z",
      },
    });
    const button = findButton(renderer.root, "Approve delegation");
    expect(button.props.disabled).toBe(false);
    await click(button);
    expect(onAcceptDelegation).toHaveBeenCalledOnce();
    expect(collectText(renderer.root)).not.toContain("Subagents unavailable");
  });

  it("covers residual route, mode, and primary label branches", async () => {
    expect(buildMarkup({ editingTurnId: "turn-chat-edit" })).toContain("Send branch");
    expect(buildMarkup({ currentWebMode: "deep" })).toContain("Deep web");
    expect(buildMarkup({ currentWebMode: "quick" })).toContain("Quick web");
    expect(buildMarkup({ fullWebAccess: true })).toContain("Full web");
    expect(
      buildMarkup({
        routePreflight: {
          effectiveProviderId: "local",
          effectiveModel: "llama-3.1",
        },
      }),
    ).toContain("local / llama-3.1");
    expect(buildMarkup({ imageEditAvailable: false })).not.toContain("Edit image");

    const onRetryTurn = vi.fn();
    const onSetDeepMode = vi.fn();
    const withoutSelectedTurn = buildMarkup({
      selectedTurn: null,
      selectedTurnRecovery: {
        label: "Retry unavailable",
        summary: "No selected turn is available.",
        action: "retry_narrower",
      },
      onReviewRunDetails: undefined,
    });
    expect(withoutSelectedTurn).not.toContain("Retry turn");

    let renderer = await renderComposer({
      selectedTurn: {
        turnId: "turn-narrow",
        trace: { status: "completed" },
      },
      selectedTurnRecovery: {
        label: "Retry narrower",
        summary: "Try a narrower request.",
        action: "retry_narrower",
      },
      onRetryTurn,
      onReviewRunDetails: undefined,
    });
    await click(findButton(renderer.root, "Retry turn"));
    expect(onRetryTurn).toHaveBeenCalledWith("turn-narrow");

    renderer = await renderComposer({
      currentWebMode: "quick",
      selectedTurnRecovery: {
        label: "Deep mode needed",
        summary: "The next attempt needs broader retrieval.",
        action: "switch_to_deep_mode",
      },
      onSetDeepMode,
      onReviewRunDetails: undefined,
    });
    await click(findButton(renderer.root, "Set Deep mode"));
    expect(onSetDeepMode).toHaveBeenCalledTimes(1);

    renderer = await renderComposer({ fullWebAccess: true });
    expect(renderer.root.findAllByProps({ title: "Allow public-web search and page reads for this run" })).toHaveLength(
      0,
    );
  });

  it("keeps retry and a fresh next send available after a cancelled turn", async () => {
    const onRetryTurn = vi.fn();
    const onSend = vi.fn();
    const renderer = await renderComposer({
      draft: "Start a different next turn",
      selectedTurn: {
        turnId: "turn-cancelled",
        trace: { status: "cancelled" },
      },
      selectedTurnRecovery: {
        action: "retry",
        label: "Retry the turn",
        summary: "Run the same turn again once.",
      },
      canSend: true,
      onRetryTurn,
      onSend,
    });

    const retryButton = findButton(renderer.root, "Retry turn");
    const sendButton = findButton(renderer.root, "Send");
    expect(retryButton.props.disabled).not.toBe(true);
    expect(sendButton.props.disabled).toBe(false);

    await click(retryButton);
    await click(sendButton);
    expect(onRetryTurn).toHaveBeenCalledWith("turn-cancelled");
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("wires queue, draft, suggestion, recovery, editing, and attachment actions", async () => {
    const callbacks = {
      onResumeAll: vi.fn(),
      onRemoveQueuedItem: vi.fn(),
      onCancelEdit: vi.fn(),
      onRetryTurn: vi.fn(),
      onReviewRunDetails: vi.fn(),
      onDraftChange: vi.fn(),
      onComposerKeyDown: vi.fn(),
      onComposerPaste: vi.fn(),
      onApplyDraftCommand: vi.fn(),
      onRemoveAttachment: vi.fn(),
      onRemoveThreadKnowledgeAttachment: vi.fn(),
      onSend: vi.fn(),
    };
    const renderer = await renderComposer({
      mode: "cowork",
      queueItems: [
        {
          id: "queue-1",
          action: "retry",
          label: "Retry the plan",
          createdAt: "2026-05-01T00:00:00.000Z",
          paused: true,
        },
      ],
      editingTurnId: "turn-edit-abcdef",
      draft: "Coordinate the work",
      commandSuggestions: [
        {
          key: "mention-research",
          command: "$researcher",
          description: "enabled · Researcher",
          applyValue: "$researcher",
        },
      ],
      selectedTurn: {
        turnId: "turn-failed-123456",
        trace: {
          status: "failed",
        },
      },
      selectedTurnRecovery: {
        label: "Recover this run",
        summary: "The previous step failed after a provider timeout.",
        action: "retry",
      },
      pendingAttachments: [
        {
          attachmentId: "attachment-note",
          sessionId: "session-1",
          fileName: "notes.txt",
          mimeType: "text/plain",
          mediaType: "file",
          sizeBytes: 300,
          sha256: "hash-note",
          storageRelPath: "chat/default/notes.txt",
          extractStatus: "ready",
          createdAt: "2026-04-22T00:00:00.000Z",
        },
      ],
      threadKnowledgeAttachments: [
        {
          attachmentId: "knowledge-1",
          title: "Project brief",
          retrievalMode: "full_text",
          ingestStatus: "ready",
        },
      ],
      thread: {
        sessionId: "session-1",
        turns: [
          {
            turnId: "turn-1",
            userMessage: { tokenInput: 1200, tokenOutput: 0, costUsd: 0.002 },
            assistantMessage: { tokenInput: 0, tokenOutput: 600, costUsd: 0.003 },
          },
        ],
      },
      ...callbacks,
    });

    expect(collectText(renderer.root)).toContain("Queued messages");
    // Sub-cent costs now report three significant figures instead of the
    // flat "<$0.01" placeholder, so a 0.005 total reads as $0.005.
    expect(collectText(renderer.root)).toContain("1,800 tokens / $0.005");
    expect(collectText(renderer.root)).toContain("Delegate branch");

    await click(findButton(renderer.root, "Resume queued messages"));
    await click(findButton(renderer.root, "Cancel branch"));
    await click(findButton(renderer.root, "Retry run step"));
    await click(findButton(renderer.root, "Review run details"));

    const textarea = renderer.root.findByType("textarea");
    expect(textarea.props["aria-label"]).toBe("Message composer");
    await act(async () => {
      textarea.props.onChange({ target: { value: "Next prompt" } });
      textarea.props.onKeyDown({ key: "Enter" });
      textarea.props.onPaste({ clipboardData: "image" });
    });

    await click(findButton(renderer.root, "$researcher"));
    for (const button of findButtons(renderer.root, "Remove")) {
      await click(button);
    }
    await click(findButton(renderer.root, "Delegate branch"));

    expect(callbacks.onResumeAll).toHaveBeenCalledTimes(1);
    expect(callbacks.onRemoveQueuedItem).toHaveBeenCalledWith("queue-1");
    expect(callbacks.onCancelEdit).toHaveBeenCalledTimes(1);
    expect(callbacks.onRetryTurn).toHaveBeenCalledWith("turn-failed-123456");
    expect(callbacks.onReviewRunDetails).toHaveBeenCalledTimes(1);
    expect(callbacks.onDraftChange).toHaveBeenCalledWith("Next prompt");
    expect(callbacks.onComposerKeyDown).toHaveBeenCalledWith({ key: "Enter" });
    expect(callbacks.onComposerPaste).toHaveBeenCalledWith({ clipboardData: "image" });
    expect(callbacks.onApplyDraftCommand).toHaveBeenCalledWith("$researcher");
    expect(callbacks.onRemoveAttachment).toHaveBeenCalledWith("attachment-note");
    expect(callbacks.onRemoveThreadKnowledgeAttachment).toHaveBeenCalledWith("knowledge-1");
    expect(callbacks.onSend).toHaveBeenCalledTimes(1);
  });

  it("wires route banners, preset controls, plus-menu actions, and composer selectors", async () => {
    const callbacks = {
      onDismissPresetWarning: vi.fn(),
      onAcknowledgeRouteBoundary: vi.fn(),
      onToggleLiveVoice: vi.fn(),
      onToggleVoiceTalk: vi.fn(),
      onOpenAudioTranscribe: vi.fn(),
      onToggleSpeakResponses: vi.fn(),
      onGenerateImage: vi.fn(),
      onEditImage: vi.fn(),
      onRunQuickResearch: vi.fn(),
      onReviewRunDetails: vi.fn(),
      onAttachFiles: vi.fn(),
      onAudioFileSelected: vi.fn(),
      onPresetChange: vi.fn(),
      onApplyPreset: vi.fn(),
      onKnowledgeUrlDraftChange: vi.fn(),
      onKnowledgeUrlModeChange: vi.fn(),
      onAttachKnowledgeUrl: vi.fn(),
      onSetThinkingLevel: vi.fn(),
      onSetSpeedMode: vi.fn(),
      onSetSubagentPolicy: vi.fn(),
      onTogglePlanningMode: vi.fn(),
      onToggleResearchMode: vi.fn(),
      onToggleReviewMode: vi.fn(),
    };
    const renderer = await renderComposer({
      draft: "Draw the diagram",
      selectedSessionId: null,
      currentWebMode: "off",
      routePreflightLoading: true,
      routeBoundaryAckRequired: true,
      routeBoundaryAcknowledged: false,
      presetApplyWarning: "Preset changed the composer.",
      presetOptions: [{ value: "review", label: "Review preset" }],
      selectedPresetId: "review",
      liveVoiceAvailable: true,
      voiceInputAvailable: true,
      voiceOutputAvailable: true,
      speakResponsesEnabled: true,
      knowledgeUrlDraft: "https://example.test/source",
      knowledgeUrlMode: "retrieval",
      ...callbacks,
    });

    expect(collectText(renderer.root)).toContain("New chat");
    expect(collectText(renderer.root)).toContain("Checking the selected provider/model route before send.");

    await click(findButton(renderer.root, "Plan"));
    await click(findButton(renderer.root, "Research"));
    await click(findSuggestionButton(renderer.root, "Review"));
    await click(findButton(renderer.root, "Attach context"));
    await click(findButton(renderer.root, "Dismiss"));
    await click(findButton(renderer.root, "Acknowledge fallback"));
    await click(renderer.root.findByProps({ "aria-label": "Open chat actions" }));
    await click(findButton(renderer.root, "Live voice"));
    await click(findButton(renderer.root, "Push-to-talk"));
    await click(findButton(renderer.root, "Transcribe audio"));
    await click(findButton(renderer.root, "Stop speaking replies"));
    await click(findButton(renderer.root, "Create image"));
    await click(findButton(renderer.root, "Edit image"));
    await click(findButton(renderer.root, "Quick web research"));
    await click(findButton(renderer.root, "Review run details"));
    await click(renderer.root.findByProps({ "aria-label": "Attach files" }));
    await click(findButton(renderer.root, "Apply"));
    await click(findButton(renderer.root, "Attach source"));

    const presetSelect = renderer.root.findByProps({ id: "threaded-composer-preset" });
    const knowledgeInput = renderer.root.findByProps({ id: "threaded-composer-knowledge-url" });
    const knowledgeModeSelect = renderer.root.findAllByType("select").find((node) => node.props.value === "retrieval")!;
    const audioInput = renderer.root.findByProps({ accept: "audio/*" });
    await act(async () => {
      presetSelect.props.onChange({ target: { value: "daily" } });
      knowledgeInput.props.onChange({ target: { value: "https://example.test/next" } });
      knowledgeModeSelect.props.onChange({ target: { value: "full_text" } });
      audioInput.props.onChange({ target: { files: ["audio-file"] } });
    });

    expect(callbacks.onDismissPresetWarning).toHaveBeenCalledTimes(1);
    expect(callbacks.onAcknowledgeRouteBoundary).toHaveBeenCalledTimes(1);
    expect(callbacks.onToggleLiveVoice).toHaveBeenCalledTimes(1);
    expect(callbacks.onToggleVoiceTalk).toHaveBeenCalledTimes(1);
    expect(callbacks.onOpenAudioTranscribe).toHaveBeenCalledTimes(1);
    expect(callbacks.onToggleSpeakResponses).toHaveBeenCalledTimes(1);
    expect(callbacks.onGenerateImage).toHaveBeenCalledTimes(1);
    expect(callbacks.onEditImage).toHaveBeenCalledTimes(1);
    expect(callbacks.onTogglePlanningMode).toHaveBeenCalledTimes(1);
    expect(callbacks.onToggleResearchMode).toHaveBeenCalledTimes(1);
    expect(callbacks.onToggleReviewMode).toHaveBeenCalledTimes(1);
    expect(callbacks.onRunQuickResearch).toHaveBeenCalledTimes(1);
    expect(callbacks.onReviewRunDetails).toHaveBeenCalledTimes(1);
    expect(callbacks.onAttachFiles).toHaveBeenCalledTimes(2);
    expect(callbacks.onPresetChange).toHaveBeenCalledWith("daily");
    expect(callbacks.onApplyPreset).toHaveBeenCalledTimes(1);
    expect(callbacks.onKnowledgeUrlDraftChange).toHaveBeenCalledWith("https://example.test/next");
    expect(callbacks.onKnowledgeUrlModeChange).toHaveBeenCalledWith("full_text");
    expect(callbacks.onAttachKnowledgeUrl).toHaveBeenCalledTimes(1);
    expect(callbacks.onAudioFileSelected).toHaveBeenCalledWith(["audio-file"]);
    // Thinking level, speed mode, and subagent policy are exercised in
    // ThreadedContextDrawer.test.tsx now that they live in the Assist tab.
  });

  it("uses blocker, sending, and stream-stop labels for primary actions", async () => {
    const onSend = vi.fn();
    const onStopActiveTurn = vi.fn();
    const waitingForApproval = {
      turnId: "turn-blocked",
      trace: { status: "waiting_for_approval" },
    };

    let renderer = await renderComposer({
      mode: "cowork",
      selectedTurn: waitingForApproval,
      onSend,
    });
    await click(findButton(renderer.root, "Resolve blocker"));
    expect(onSend).toHaveBeenCalledTimes(1);

    renderer = await renderComposer({
      mode: "code",
      editingTurnId: "turn-edit",
      onSend,
    });
    expect(collectText(renderer.root)).toContain("Implement branch");

    renderer = await renderComposer({
      mode: "code",
      sending: true,
      hasActiveStream: false,
      onSend,
    });
    expect(collectText(renderer.root)).toContain("Implementing...");

    renderer = await renderComposer({
      sending: true,
      hasActiveStream: true,
      activeStreamTurnAssigned: false,
      onStopActiveTurn,
    });
    await click(findButton(renderer.root, "Stop turn"));

    renderer = await renderComposer({
      sending: true,
      hasActiveStream: true,
      activeStreamTurnAssigned: true,
      onStopActiveTurn,
    });
    await click(findButton(renderer.root, "Stop turn"));
    expect(onStopActiveTurn).toHaveBeenCalledTimes(2);
  });

  it("disables the composer Stop action while cancellation awaits confirmation", async () => {
    const renderer = await renderComposer({ sending: true, hasActiveStream: true, isStopPending: true });
    expect(findButton(renderer.root, "Stopping…").props.disabled).toBe(true);
  });

  it("surfaces a cowork Stop run control beside the composer with honest state-only copy", async () => {
    const onCoworkStopRun = vi.fn();
    const renderer = await renderComposer({
      mode: "cowork",
      coworkStopRunControl: {
        id: "cancel",
        action: "cancel",
        title: "Cancel",
        enabled: true,
        status: "available",
        runtimeEffect: "state_only",
        note: "Plan run has no attached durable run; cancel records intent only.",
      },
      coworkStopRunPending: false,
      onCoworkStopRun,
    });

    const text = collectText(renderer.root);
    expect(text).toContain("Stop run");
    // The disabled-reason from the control's `note` is surfaced as helper text.
    expect(text).toContain("Plan run has no attached durable run; cancel records intent only.");
    // State-only runs must be honest that this only records operator stop intent.
    expect(text).toContain("records operator stop intent");

    // Clicking opens a confirm modal rather than firing the control directly.
    await click(findButton(renderer.root, "Stop run"));
    expect(onCoworkStopRun).not.toHaveBeenCalled();

    const openConfirm = renderer.root.findAllByType(ConfirmModal).find((modal) => modal.props.open);
    expect(openConfirm).toBeTruthy();
    expect(String(openConfirm?.props.message)).toContain("does not terminate the worker");
    act(() => {
      openConfirm?.props.onConfirm();
    });
    expect(onCoworkStopRun).toHaveBeenCalledWith(expect.objectContaining({ action: "cancel" }));
  });

  it("disables the cowork Stop run control when the control is not enabled and reflects pending state", async () => {
    const onCoworkStopRun = vi.fn();
    const disabledRenderer = await renderComposer({
      mode: "cowork",
      coworkStopRunControl: {
        id: "cancel",
        action: "cancel",
        title: "Cancel",
        enabled: false,
        status: "disabled",
        runtimeEffect: "state_only",
        note: "No active run attached.",
      },
      onCoworkStopRun,
    });
    const disabledStop = findButton(disabledRenderer.root, "Stop run");
    expect(disabledStop.props.disabled).toBe(true);
    await click(disabledStop);
    expect(disabledRenderer.root.findAllByType(ConfirmModal).find((modal) => modal.props.open)).toBeFalsy();

    const pendingRenderer = await renderComposer({
      mode: "cowork",
      coworkStopRunPending: true,
      coworkStopRunControl: {
        id: "cancel",
        action: "cancel",
        title: "Cancel",
        enabled: true,
        status: "available",
        runtimeEffect: "state_only",
      },
      onCoworkStopRun,
    });
    expect(collectText(pendingRenderer.root)).toContain("Stopping...");
  });

  it("omits the cowork Stop run control outside cowork or without an active control", () => {
    expect(buildMarkup({ mode: "chat", coworkStopRunControl: null })).not.toContain("Stop run");
    expect(
      buildMarkup({
        mode: "cowork",
        coworkStopRunControl: null,
      }),
    ).not.toContain("Stop run");
  });

  it("falls back to authenticated image loading and surfaces preview failures", async () => {
    const { createObjectURL, revokeObjectURL } = stubObjectUrls();
    const fetchMock = vi.fn(async () => ({
      ok: true,
      blob: async () => new Blob(["image"], { type: "image/png" }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const renderer = await renderComposer({
      pendingAttachments: [
        {
          attachmentId: "attachment-image-2",
          sessionId: "session-1",
          fileName: "screenshot.png",
          mimeType: "",
          mediaType: "file",
          sizeBytes: 2048,
          sha256: "hash-image",
          storageRelPath: "chat/default/screenshot.png",
          extractStatus: "ready",
          createdAt: "2026-04-22T00:00:00.000Z",
        },
      ],
    });

    await act(async () => {
      renderer.root.findByType("img").props.onError();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/api/v1/chat/attachments/attachment-image-2/content?disposition=inline"),
      expect.objectContaining({ headers: expect.any(Object) }),
    );
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(renderer.root.findByType("img").props.src).toBe("blob:preview");
    expect(revokeObjectURL).not.toHaveBeenCalledWith("blob:preview");

    await act(async () => {
      renderer.root.findByType("img").props.onError();
    });

    expect(collectText(renderer.root)).toContain("Preview unavailable: Preview unavailable.");
  });

  it("revokes active authenticated image object URLs on attachment removal", async () => {
    const { revokeObjectURL } = stubObjectUrls();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        blob: async () => new Blob(["image"], { type: "image/png" }),
      })),
    );

    const firstAttachment = {
      attachmentId: "attachment-image-active",
      sessionId: "session-1",
      fileName: "active.png",
      mimeType: "image/png",
      mediaType: "image",
      sizeBytes: 2048,
      sha256: "hash-image",
      storageRelPath: "chat/default/active.png",
      extractStatus: "ready",
      createdAt: "2026-04-22T00:00:00.000Z",
    };

    const renderer = await renderComposer({
      pendingAttachments: [firstAttachment],
    });

    await act(async () => {
      renderer.root.findByType("img").props.onError();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(renderer.root.findByType("img").props.src).toBe("blob:preview");
    expect(revokeObjectURL).not.toHaveBeenCalledWith("blob:preview");

    await act(async () => {
      renderer.update(<ThreadedComposer props={buildProps({ pendingAttachments: [] })} />);
      await Promise.resolve();
    });

    expect(revokeObjectURL).toHaveBeenCalledWith("blob:preview");
  });

  it("surfaces authenticated image fetch errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 503,
        text: async () => "preview unavailable",
      })),
    );

    const renderer = await renderComposer({
      pendingAttachments: [
        {
          attachmentId: "attachment-image-error",
          sessionId: "session-1",
          fileName: "failed.webp",
          mimeType: "image/webp",
          mediaType: "image",
          sizeBytes: 2048,
          sha256: "hash-image",
          storageRelPath: "chat/default/failed.webp",
          extractStatus: "ready",
          createdAt: "2026-04-22T00:00:00.000Z",
        },
      ],
    });

    await act(async () => {
      renderer.root.findByType("img").props.onError();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(collectText(renderer.root)).toContain("Preview unavailable: Something went wrong. Try again.");
    expect(collectText(renderer.root)).not.toContain("API error 503");
  });

  it("revokes authenticated image object URLs when a preview resolves after unmount", async () => {
    const { revokeObjectURL } = stubObjectUrls();
    let resolveBlob: ((blob: Blob) => void) | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        blob: () =>
          new Promise<Blob>((resolve) => {
            resolveBlob = resolve;
          }),
      })),
    );

    const renderer = await renderComposer({
      pendingAttachments: [
        {
          attachmentId: "attachment-image-late",
          sessionId: "session-1",
          fileName: "late.png",
          mimeType: "image/png",
          mediaType: "image",
          sizeBytes: 2048,
          sha256: "hash-image",
          storageRelPath: "chat/default/late.png",
          extractStatus: "ready",
          createdAt: "2026-04-22T00:00:00.000Z",
        },
      ],
    });

    await act(async () => {
      renderer.root.findByType("img").props.onError();
      await Promise.resolve();
    });
    await act(async () => {
      renderer.unmount();
    });
    await act(async () => {
      resolveBlob?.(new Blob(["late"], { type: "image/png" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(revokeObjectURL).toHaveBeenCalledWith("blob:preview");
  });
});

describe("ThreadedComposer external source strip (HX-407 C3)", () => {
  const FULL_SHA = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";

  function externalAttachment(id: string, overrides: Partial<Record<string, unknown>> = {}) {
    return {
      schemaVersion: "goatcitadel.external-source.v1",
      attachmentId: id,
      workspaceId: "default",
      sessionId: "session-1",
      sourceId: "source-1",
      importId: "import-1",
      itemId: `item-${id}`,
      normalizedArtifactSha256: FULL_SHA,
      mode: "read_only_external",
      status: "attached",
      revision: 1,
      attachedByActorId: "operator-1",
      attachedAt: "2026-07-14T08:00:00.000Z",
      ...overrides,
    };
  }

  function externalControls(overrides: Partial<Record<string, unknown>> = {}) {
    return {
      attachments: [externalAttachment("attachment-1")],
      candidates: [
        {
          schemaVersion: "goatcitadel.external-source.v1",
          workspaceId: "default",
          sourceId: "source-2",
          sourceLabel: "Imported Codex sessions",
          sourceRevision: 4,
          importId: "import-2",
          itemId: "item-picker-1",
          normalizedArtifactSha256: "b".repeat(64),
          normalizedByteCount: 512,
          importedAt: "2026-07-14T08:00:00.000Z",
          artifactsVerifiedAt: "2026-07-14T08:01:00.000Z",
        },
      ],
      candidatesSupported: true,
      loading: false,
      selectedAttachmentIds: [],
      busyAttachmentId: null,
      canMutate: true,
      error: null,
      onToggleSelect: vi.fn(),
      onClearSelection: vi.fn(),
      onAttach: vi.fn(),
      onReload: vi.fn(),
      onDetach: vi.fn(),
      onRequestKnowledgeSnapshot: vi.fn(),
      ...overrides,
    };
  }

  it("renders nothing at all while the capability is absent (pre-C4 degradation)", () => {
    const markup = buildMarkup({ externalSourceControls: null });
    expect(markup).not.toContain("External sources");
    expect(markup).not.toContain("mc-next-composer-external-strip");
  });

  it("keeps an empty source strip hidden until the attach action is opened and closes cleanly", async () => {
    const controls = externalControls({ attachments: [], candidates: [], candidatesSupported: true });
    const renderer = await renderComposer({ externalSourceControls: controls });
    expect(
      renderer.root.findAll((node) => node.type === "section" && hasClass(node, "mc-next-composer-external-strip")),
    ).toHaveLength(0);

    await click(findButton(renderer.root, "Attach imported item"));
    expect(renderer.root.findAll((node) => node.props.role === "dialog")).toHaveLength(1);
    expect(collectText(renderer.root)).toContain("No read-only sources are attached to this chat yet.");
    await click(findButton(renderer.root, "Close"));

    expect(renderer.root.findAll((node) => node.props.role === "dialog")).toHaveLength(0);
    expect(
      renderer.root.findAll((node) => node.type === "section" && hasClass(node, "mc-next-composer-external-strip")),
    ).toHaveLength(0);
    renderer.unmount();
  });

  it("keeps technical source bindings out of the collapsed source summary", () => {
    const markup = buildMarkup({
      externalSourceControls: externalControls({ selectedAttachmentIds: ["attachment-1"] }),
    });

    expect(markup).toContain("Read-only sources");
    expect(markup).toContain("1 retained source selection(s). Clear the selection to send.");
    expect(markup).not.toContain("item-attachment-1");
    expect(markup).not.toContain(FULL_SHA);
    expect(markup).not.toContain('"attachmentId"');
    expect(markup).not.toContain('"normalizedArtifactSha256"');
  });

  it("lets an existing external source selection be removed", async () => {
    const controls = externalControls({ selectedAttachmentIds: ["attachment-1"] });
    const renderer = await renderComposer({ externalSourceControls: controls });
    await click(findButton(renderer.root, "Choose sources"));

    const checkbox = renderer.root.find(
      (node) => node.type === "input" && node.props["aria-label"] === "Include Read-only source in the next turn",
    );
    expect(checkbox.props.checked).toBe(true);
    expect(checkbox.props.disabled).toBe(false);
    await act(async () => {
      checkbox.props.onChange({ target: { checked: false } });
    });
    expect(controls.onToggleSelect).toHaveBeenCalledWith("attachment-1");

    await click(findButton(renderer.root, "Clear selection"));
    expect(controls.onClearSelection).toHaveBeenCalledTimes(1);
    await click(findButton(renderer.root, "Done reviewing sources"));
    expect(renderer.root.findAll((node) => node.props.role === "dialog")).toHaveLength(0);
    renderer.unmount();
  });

  it("keeps detach and knowledge-copy disabled while the incarnation is missing, with an honest hint", async () => {
    const controls = externalControls({ canMutate: false });
    const renderer = await renderComposer({ externalSourceControls: controls });
    await click(findButton(renderer.root, "Choose sources"));

    const detach = findButton(renderer.root, "Detach");
    const knowledge = findButton(renderer.root, "Request knowledge copy");
    expect(detach.props.disabled).toBe(true);
    expect(knowledge.props.disabled).toBe(true);
    expect(collectText(renderer.root)).toContain("Chat is still preparing this session");
    const liveRenderer = await renderComposer({ externalSourceControls: externalControls({ canMutate: true }) });
    await click(findButton(liveRenderer.root, "Choose sources"));
    expect(collectText(liveRenderer.root)).not.toContain("Chat is still preparing");
    liveRenderer.unmount();
    renderer.unmount();
  });

  it("routes detach and governed knowledge-copy actions to the host controls", async () => {
    const controls = externalControls();
    const renderer = await renderComposer({ externalSourceControls: controls });
    await click(findButton(renderer.root, "Choose sources"));

    await click(findButton(renderer.root, "Request knowledge copy"));
    expect(controls.onRequestKnowledgeSnapshot).toHaveBeenCalledWith("attachment-1");
    await click(findButton(renderer.root, "Detach"));
    expect(controls.onDetach).toHaveBeenCalledWith("attachment-1");
    renderer.unmount();
  });

  it("attaches a server-filtered imported item from the picker and never renders raw identifier fields", async () => {
    const controls = externalControls({ attachments: [] });
    const onOpenLibraryImports = vi.fn();
    const renderer = await renderComposer({ externalSourceControls: controls, onOpenLibraryImports });

    expect(
      renderer.root.findAll((node) => node.type === "p" && collectText(node).includes("Import them in the Library")),
    ).toHaveLength(0);
    await click(findButton(renderer.root, "Choose sources"));
    const attachDetails = renderer.root.findAll(
      (node) => node.type === "details" && hasClass(node, "mc-next-source-picker-attach"),
    )[0]!;
    await act(async () => attachDetails.props.onToggle({ currentTarget: { open: true } }));
    const attachForm = renderer.root.findAll(
      (node) => node.type === "div" && hasClass(node, "mc-next-composer-external-attach-form"),
    )[0]!;
    expect(attachForm.props.id).toContain("-attach-form");
    expect(collectText(renderer.root)).toContain("Attach a verified import for read-only inspection");
    expect(collectText(renderer.root)).toContain("Imported Codex sessions");
    expect(renderer.root.findAll((node) => node.type === "input" && node.props.id?.includes("-source"))).toHaveLength(
      0,
    );
    await click(findButton(renderer.root, "Attach read-only"));
    expect(controls.onAttach).toHaveBeenCalledWith({
      sourceId: "source-2",
      importId: "import-2",
      itemId: "item-picker-1",
    });
    await click(findButton(renderer.root, "Manage Library imports"));
    expect(onOpenLibraryImports).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });

  it("shows an honest unavailable picker state and keeps Library as the recovery route", async () => {
    const controls = externalControls({ candidates: [], candidatesSupported: false });
    const renderer = await renderComposer({ externalSourceControls: controls });
    await click(findButton(renderer.root, "Choose sources"));
    const attachDetails = renderer.root.findAll(
      (node) => node.type === "details" && hasClass(node, "mc-next-source-picker-attach"),
    )[0]!;
    await act(async () => attachDetails.props.onToggle({ currentTarget: { open: true } }));
    expect(collectText(renderer.root)).toContain("Verified import selection is unavailable here");
    await click(findButton(renderer.root, "Refresh imports"));
    expect(controls.onReload).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });

  it("keeps an attached import inspectable but unavailable for new turn selection", async () => {
    const controls = externalControls({ attachments: [] });
    const renderer = await renderComposer({ externalSourceControls: controls });
    await click(findButton(renderer.root, "Choose sources"));
    const attachDetails = renderer.root.findAll(
      (node) => node.type === "details" && hasClass(node, "mc-next-source-picker-attach"),
    )[0]!;
    await act(async () => attachDetails.props.onToggle({ currentTarget: { open: true } }));
    await click(findButton(renderer.root, "Attach read-only"));
    expect(controls.onAttach).toHaveBeenCalledWith({
      sourceId: "source-2",
      importId: "import-2",
      itemId: "item-picker-1",
    });

    const confirmed = externalControls({
      attachments: [
        externalAttachment("attachment-confirmed", {
          sourceId: "source-2",
          importId: "import-2",
          itemId: "item-picker-1",
        }),
      ],
      candidates: [],
    });
    await act(async () => {
      renderer.update(<ThreadedComposer props={buildProps({ externalSourceControls: confirmed })} />);
    });
    const sourceCheckbox = renderer.root.find(
      (node) =>
        node.type === "input" && node.props["aria-label"] === "Include Imported Codex sessions in the next turn",
    );
    expect(collectText(renderer.root)).toContain("Imported");
    expect(sourceCheckbox.props.disabled).toBe(true);
    expect(confirmed.onToggleSelect).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it("arms the Attach context chip when an external selection exists", () => {
    const armed = buildMarkup({
      externalSourceControls: externalControls({ selectedAttachmentIds: ["attachment-1"] }),
    });
    const unarmed = buildMarkup({ externalSourceControls: externalControls() });
    const armedIndex = armed.indexOf(">Attach context<");
    const unarmedIndex = unarmed.indexOf(">Attach context<");
    expect(armedIndex).toBeGreaterThan(-1);
    expect(unarmedIndex).toBeGreaterThan(-1);
    const armedButton = armed.slice(armed.lastIndexOf("<button", armedIndex), armedIndex);
    const unarmedButton = unarmed.slice(unarmed.lastIndexOf("<button", unarmedIndex), unarmedIndex);
    expect(armedButton).toContain('aria-pressed="true"');
    expect(unarmedButton).toContain('aria-pressed="false"');
  });
});

describe("ThreadedComposer hands-free talk strip", () => {
  it("shows what talking is doing and stops it from the strip", async () => {
    const onToggleVoiceTalk = vi.fn();
    const renderer = await renderComposer({ voiceTalkStrip: "listening", onToggleVoiceTalk });
    // The strip loads lazily; let its module settle before reading it.
    await act(async () => {
      await import("../../cockpit/areas/chat/ChatTalkStrip");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const markup = JSON.stringify(renderer.toJSON());
    expect(markup).toContain("Listening");
    expect(markup).toContain("Sends after 3 seconds of quiet.");
    const stop = renderer.root.find((node) => node.type === "button" && node.props["aria-label"] === "Stop talking");
    await act(async () => stop.props.onClick());
    expect(onToggleVoiceTalk).toHaveBeenCalledTimes(1);
  });

  it("shows no strip while not talking", () => {
    expect(buildMarkup({ voiceTalkStrip: null })).not.toContain("Stop talking");
  });
});
