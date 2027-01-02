import type {
  ChatAttachmentRecord,
  ChatCompletionReasoningEffort,
  ChatCapabilityUpgradeSuggestion,
  ChatDelegationSuggestionRecord,
  ChatGeneratedArtifactRecord,
  ChatHistoryWindowResponse,
  ChatMode,
  ChatOrchestrationReviewDepth,
  ChatSessionRecord,
  ChatSessionStatusResponse,
  ChatTimerRecord,
  RunVariableBindings,
  RunVariableSchema,
  RunVariableValue,
  ChatThinkingLevel,
  ChatThreadResponse,
  ChatUserInputPromptResponse,
  ChatWebMode,
  ChatWorkspaceSnapshotRequest,
  ExternalSessionAttachmentRecord,
  ExternalSourceAttachmentCandidateRecord,
  RoutingPreflightResult,
  ThreadKnowledgeAttachmentRecord,
  ThreadKnowledgeRetrievalMode,
} from "@goatcitadel/contracts";
import type { ClipboardEventHandler, DragEventHandler, KeyboardEvent, RefObject } from "react";
import type { EventStreamStatus } from "@goatcitadel/mission-control-shared/api/shell-client";
import type { ChatModelProviderOption } from "@goatcitadel/mission-control-shared/components/ChatModelPicker";
import type { ChatPendingApprovalState } from "@goatcitadel/mission-control-shared/components/chat/ChatPendingApprovalPanel";
import type { ChatQueueItemView } from "@goatcitadel/mission-control-shared/components/chat/ChatQueueBar";
import type { ChatStreamStatus } from "@goatcitadel/mission-control-shared/components/chat/ChatStreamStatusBar";
import type { ChatThreadNotice } from "@goatcitadel/mission-control-shared/components/chat/ChatThreadPrimitives";
import type { CoworkAgenticControlItem } from "@goatcitadel/mission-control-shared/components/cowork-view-model";
import type { ActiveChatDelegationRun } from "./useChatDelegationPolicyActions";
import type { ThreadedDelegatedScopeControls } from "./useChatDelegatedScopeControls";
import type { OptimisticChatUserMessage, PendingUserInputState } from "./useChatOutboundExecution";
import type { ChatStreamingPreview, ChatVisualStreamMode } from "./chat-streaming-preview";
import type { WorkTrustDescriptor } from "./work-trust";
import type { ChatErrorSource } from "./chat-error-copy";
import type { MidTurnDisposition } from "./chat-page-pure-helpers";
import type { OutboundContextBlock } from "./useChatSurfaceOrchestration";
import type { ChatCapabilityProfileInspection } from "./useChatCapabilityProfileInspection";
import type { MissionThreadedSessionControlBannerProps } from "./session-control-banner";
import type { CommandSuggestionItem } from "../chat-command-suggestions";
import type { ComposerPaletteSourceFailure } from "./composer-palette";
import type { VoiceTalkStripState } from "./useVoiceTalkLoop";

/** What a model choice can change at once: the provider, the model and the effort. Fields left out stay as they are. */
export interface ModelChoice {
  providerId?: string;
  model?: string;
  thinkingLevel?: ChatThinkingLevel;
}

export interface ThreadedContextSelectionState {
  label: string;
  turnCount: number;
  sourceLabel?: string;
}

export interface ThreadedPersonalityPresence {
  name: string;
  tone?: string;
  scope: "citadel_default" | "thread_override";
  avatarLabel?: string;
  animation?: "ambient" | "still" | "none";
}

/**
 * HX-407 C3 composer controls for read-only external-source attachments.
 * `null`/absent means the capability is not composed (pre-C4) and the surface
 * renders nothing for it; `canMutate: false` keeps attach/detach/knowledge
 * actions disabled while chips and per-turn selection stay live.
 */
export interface ThreadedExternalSourceControls {
  onLoadCandidates?: () => void;
  contextInclusionEnabled?: boolean;
  /** Live read-only attachments (content-free records; no transcript bytes). */
  attachments: readonly ExternalSessionAttachmentRecord[];
  /** Server-filtered verified applied items eligible to attach to this session. */
  candidates: readonly ExternalSourceAttachmentCandidateRecord[];
  /** False only when the bounded picker endpoint is absent on an older Gateway. */
  candidatesSupported: boolean | null;
  loading: boolean;
  /** Explicit per-turn selection (attachment ids) frozen into the next send. */
  selectedAttachmentIds: readonly string[];
  busyAttachmentId: string | null;
  /** True once the runtime exposes the session incarnation (C4); gates mutations only. */
  canMutate: boolean;
  error: string | null;
  onToggleSelect: (attachmentId: string) => void;
  onClearSelection: () => void;
  onAttach: (seed: { sourceId: string; importId: string; itemId: string }) => void;
  onReload: () => void;
  onDetach: (attachmentId: string) => void;
  onRequestKnowledgeSnapshot: (attachmentId: string) => void;
}

export interface MissionControlActiveSessionSurfaceProps {
  mode: ChatMode;
  sessionTitle: string;
  summary: string;
  trust: WorkTrustDescriptor;
  providerOptions: ChatModelProviderOption[];
  selectedProviderId?: string;
  selectedModel?: string;
  modelSwitchDisabled: boolean;
  sessionLifecycleStatus: ChatSessionRecord["lifecycleStatus"];
  sessionArchivePending: boolean;
  dockOpen: boolean;
  onToggleDock: () => void;
  onToggleArchiveSession: () => void;
  onNavigateSurface: (surface: ChatMode) => void;
  onModeOverride?: (mode: ChatMode) => void;
  modeOverridePending?: ChatMode | null;
  onRequestProviderChange: (providerId: string) => void;
  onRequestModelChange: (model: string) => void;
  /**
   * One deliberate choice of provider, model and effort, sent as one change. A surface that collects the choice (the
   * model popover, until Done) uses it so each step of a pick is not applied on its own; without it the
   * single-field callbacks above are used one by one.
   */
  onRequestModelChoice?: (choice: ModelChoice) => void;
  /**
   * The efforts a provider and model pair can be sent with, from the same catalog as the selected model's own list.
   * Undefined when the catalog does not know them. A surface that holds a pick before sending it reads it for the held
   * pair, so its effort choices match the model it is about to send.
   */
  reasoningEffortsFor?: (providerId: string, model: string) => ChatCompletionReasoningEffort[] | undefined;
  loading: boolean;
  historicalWindow: ChatHistoryWindowResponse | null;
  historicalWindowLoading: boolean;
  historicalWindowError: string | null;
  onReturnToLatest: () => void;
  historicalContinuationLoading: "older" | "newer" | null;
  historicalContinuationError: string | null;
  onLoadHistoricalContinuation: (direction: "older" | "newer") => void;
  historicalReadOnly: boolean;
  thread: ChatThreadResponse | null;
  selectedTurnId: string | null;
  selectedContextTurnIds: string[];
  outboundContext: OutboundContextBlock | null;
  contextSelection: ThreadedContextSelectionState | null;
  delegationRun: ActiveChatDelegationRun | null;
  delegationSuggestion: ChatDelegationSuggestionRecord | null;
  supervisedDelegationAvailable?: boolean;
  notices: ChatThreadNotice[];
  sessionStatusPanel?: {
    open: boolean;
    loading: boolean;
    error: string | null;
    status: ChatSessionStatusResponse | null;
    onRefresh: () => void;
    /** Narrow aggregate-only control; individual child retries stay unavailable. */
    onStopFanout?: (invocationId: string) => void;
    onClose: () => void;
  };
  chatTimerAvailable?: boolean;
  onReviewReminder?: (preview: import("@goatcitadel/contracts").ChatReminderPreview) => void;
  chatTimerPanel?: {
    open: boolean;
    busy: boolean;
    error: string | null;
    delayMs?: number;
    dueAt: string;
    timezone: string;
    message: string;
    notificationRuleId: string;
    cancelOnNextReply: boolean;
    rules: Array<{ ruleId: string; label: string }>;
    timers: ChatTimerRecord[];
    onDueAtChange: (value: string) => void;
    onTimezoneChange: (value: string) => void;
    onMessageChange: (value: string) => void;
    onNotificationRuleChange: (value: string) => void;
    onCancelOnNextReplyChange: (value: boolean) => void;
    onCreate: () => void;
    onCancelTimer: (timerId: string, revision: number) => void;
    onClose: () => void;
  };
  runVariablePanel?: {
    open: boolean;
    title: string;
    schema: RunVariableSchema;
    values: RunVariableBindings;
    preview: string;
    error: string | null;
    onValueChange: (fieldId: string, value: RunVariableValue | undefined) => void;
    onApply: () => void;
    onClose: () => void;
  };
  /**
   * HX-411 controller banner data + operator actions, present only while an
   * external session_control_client owns this session. Content-free (no secret);
   * the surface renders it above the conversation with mutation controls disabled.
   */
  sessionControlBanner?: MissionThreadedSessionControlBannerProps | null;
  followOutput: boolean;
  streamStatus: ChatStreamStatus;
  visualStreamMode: ChatVisualStreamMode;
  activePersonality?: ThreadedPersonalityPresence | null;
  /**
   * @deprecated Host passthrough only updates on stream start/stop, not per
   * flush (see useChatStreamingPreviewState.ts). Consumers that need the
   * live, per-flush preview should subscribe to the chat-streaming-preview-store
   * (useChatStreamingPreviewSnapshot) instead of reading this prop.
   */
  streamingPreview: ChatStreamingPreview | null;
  activeStreamingTurnId: string | null;
  optimisticUserMessage?: OptimisticChatUserMessage | null;
  queuedCount: number;
  streamError: string | null;
  streamErrorSource?: ChatErrorSource | null;
  pendingApproval: ChatPendingApprovalState | null;
  pendingUserInput: PendingUserInputState | null;
  workspaceId: string;
  approvalPending: boolean;
  approvalsCount: number;
  userInputPending: boolean;
  eventStreamStatus: EventStreamStatus;
  onBottomStateChange: (next: boolean) => void;
  onSelectTurn: (turnId: string | null) => void;
  onToggleContextTurn: (turnId: string) => void;
  onClearContextSelection: () => void;
  onStartNewThreadFromTurn: (turnId: string) => void;
  onSwitchBranch: (turnId: string) => void;
  onRetryTurn: (turnId: string) => void;
  onEditTurn: (turnId: string) => void;
  onOpenRunDetails: (turnId: string) => void;
  onExportRunBundle?: () => void;
  onOpenGeneratedArtifact: (turnId: string, artifactId?: string) => void | Promise<void>;
  onCreateGeneratedArtifact: (turnId: string) => void;
  onCreateGeneratedArtifactVersion: (turnId: string) => void;
  onOpenPersonalitiesSettings?: () => void;
  onOpenProviderSettings?: () => void;
  onOpenLocalAiSettings?: () => void;
  onOpenLibraryArtifacts?: () => void;
  onOpenLibraryImports?: () => void;
  onOpenOpsRuntime?: () => void;
  onAcceptDelegation: () => Promise<void>;
  onDismissDelegationSuggestion: () => void;
  /** Capability suggestions for the selected turn, offered inline under its reply. */
  capabilitySuggestions?: ChatCapabilityUpgradeSuggestion[];
  onCapabilitySuggestionAction?: (suggestion: ChatCapabilityUpgradeSuggestion) => void;
  onDismissCapabilitySuggestion?: (suggestion: ChatCapabilityUpgradeSuggestion) => void;
  onApprovePending: (allowScope: "once" | "session" | "workspace") => void;
  onDenyPending: () => void;
  onOpenApprovals: () => void;
  onSubmitUserInput: (response: ChatUserInputPromptResponse) => void;
  onRefreshThread: () => Promise<boolean>;
  isDragActive: boolean;
  queueItems: ChatQueueItemView[];
  editingTurnId: string | null;
  planningMode: "off" | "advisory";
  effectiveToolAutonomy?: string;
  draft: string;
  /** The selected conversation's browser draft has been restored. */
  draftHydrated?: boolean;
  commandSuggestions: CommandSuggestionItem[];
  commandIndex: number;
  composerPalette?: {
    enabled: boolean;
    globalOpen: boolean;
    query: string;
    loading: boolean;
    failures: ComposerPaletteSourceFailure[];
    onOpen: () => void;
    onClose: () => void;
    onQueryChange: (value: string) => void;
    onIndexChange: (value: number) => void;
    onSelect: (item: CommandSuggestionItem) => void;
  };
  /** Canonical records for a client-side project reassignment review; mutations remain Gateway-owned. */
  attachmentUpload?: { pending: number; error: string | null };
  projectSwitchContext?: {
    workspaceId: string;
    session: Pick<ChatSessionRecord, "sessionId" | "workspaceId" | "projectId" | "revision">;
    projects: Array<
      Pick<
        import("@goatcitadel/contracts").ChatProjectRecord,
        "projectId" | "workspaceId" | "revision" | "name" | "workspacePath" | "lifecycleStatus"
      >
    >;
    mutationPending: boolean;
  };
  pendingAttachments: Array<Pick<ChatAttachmentRecord, "attachmentId" | "fileName" | "mimeType" | "sizeBytes">>;
  pendingAttachmentModes?: Record<string, "message" | ThreadKnowledgeRetrievalMode>;
  threadKnowledgeAttachments?: ThreadKnowledgeAttachmentRecord[];
  /** HX-407 C3: absent/null until C4 composes the Chat attachment routes. */
  externalSourceControls?: ThreadedExternalSourceControls | null;
  /** Governed server-owned scope candidates for the active explorer/code child. */
  delegatedScopeControls?: ThreadedDelegatedScopeControls | null;
  /**
   * Release only the local foreground observer after the durable watcher has
   * successfully moved to background attention. Canonical execution is not cancelled.
   */
  onContinueExplorerInBackground?: (input: { parentRunId: string; watcherId: string }) => boolean;
  /** Rehydrate a terminal background Explorer from its exact persisted delegation identity. */
  onBackgroundExplorerSettled?: (input: {
    parentRunId: string;
    delegationRunId: string;
    delegationStepId: string;
    childRunId: string;
  }) => Promise<boolean>;
  presetOptions?: Array<{
    value: string;
    label: string;
    summary?: string;
    routeHint?: ChatMode;
    toolsPosture?: "safe_auto" | "manual";
  }>;
  selectedPresetId?: string;
  presetApplyWarning?: string | null;
  selectedTurnRecovery: {
    action?: string;
    label: string;
    summary: string;
  } | null;
  selectedTurn: ChatThreadResponse["turns"][number] | null;
  capabilityProfileInspection: ChatCapabilityProfileInspection;
  selectedSessionId: string | null;
  currentWebMode: ChatWebMode;
  /** The saved agent the next message uses. */
  currentAgentId?: string;
  currentReviewDepth: ChatOrchestrationReviewDepth;
  modelCouncilEnabled?: boolean;
  /** Effective rollout availability for arming Council on the next send (`chatFeatureAvailability.modelCouncil`). */
  modelCouncilAvailable?: boolean;
  /** Effective rollout availability for requesting a workspace snapshot on the next new send. */
  workspaceSnapshotAvailable?: boolean;
  /** One-shot, point-in-time workspace context captured by the Gateway for the next send. */
  workspaceSnapshotRequest?: ChatWorkspaceSnapshotRequest;
  onToggleWorkspaceSnapshot: () => void;
  onRefreshWorkspaceSnapshot: () => void;
  fullWebAccess: boolean;
  currentThinkingLevel: ChatThinkingLevel;
  currentSpeedMode: "standard" | "fast";
  currentSubagentPolicy: "off" | "ask_when_useful" | "auto_when_useful";
  routePreflight: RoutingPreflightResult | null;
  routePreflightLoading: boolean;
  routePreflightError: string | null;
  /** Recompute the frozen preflight after an explicit Work Passport correction. */
  onWorkPassportBaselineChanged?: () => Promise<void>;
  routeBoundaryAckRequired: boolean;
  routeBoundaryAcknowledged: boolean;
  sending: boolean;
  canSend: boolean;
  /** Same canonical composer admission gates, while an existing stream owns send. */
  canSendWhileRunning?: boolean;
  profileDependentAdmissionBlockReason?: string;
  hasActiveStream: boolean;
  activeStreamTurnAssigned: boolean;
  composerRef: RefObject<HTMLTextAreaElement | null>;
  fileInputRef: RefObject<HTMLInputElement | null>;
  audioInputRef?: RefObject<HTMLInputElement | null>;
  onDragEnter: DragEventHandler<HTMLElement>;
  onDragOver: DragEventHandler<HTMLElement>;
  onDragLeave: DragEventHandler<HTMLElement>;
  onDrop: DragEventHandler<HTMLElement>;
  onResumeAll: () => void;
  onRemoveQueuedItem: (id: string) => void;
  onCancelEdit: () => void;
  onDismissError: () => void;
  onSendRetainedPromptAsChat?: () => void;
  onAcknowledgeRouteBoundary: () => void;
  onTogglePlanningMode: () => void;
  onToggleResearchMode: () => void;
  /** Sets web search directly. The research toggle cannot reach every mode. */
  onSetWebMode?: (mode: ChatWebMode) => void;
  onToggleReviewMode: () => void;
  onToggleModelCouncil?: () => void;
  onSetDeepMode: () => void;
  onFullWebAccessChange: (value: boolean) => void;
  onSetThinkingLevel: (level: ChatThinkingLevel) => void;
  /** Chooses the agent for the next message, or none with `null`. A reply in progress keeps its own. */
  onSetAgent?: (agentId: string | null) => void;
  onSetSpeedMode: (mode: "standard" | "fast") => void;
  onSetSubagentPolicy: (policy: "off" | "ask_when_useful" | "auto_when_useful") => void;
  onReviewRunDetails: () => void;
  onDraftChange: (next: string) => void;
  onComposerKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>, suggestionsDismissed?: boolean) => void;
  onComposerPaste: ClipboardEventHandler<HTMLTextAreaElement>;
  onApplyDraftCommand: (command: string) => void;
  onPresetChange?: (value: string) => void;
  onApplyPreset?: () => void;
  onDismissPresetWarning?: () => void;
  onSetAttachmentMode?: (attachmentId: string, mode: "message" | ThreadKnowledgeRetrievalMode) => void;
  onRemoveThreadKnowledgeAttachment?: (attachmentId: string) => void;
  knowledgeUrlDraft?: string;
  knowledgeUrlMode?: ThreadKnowledgeRetrievalMode;
  onKnowledgeUrlDraftChange?: (value: string) => void;
  onKnowledgeUrlModeChange?: (value: ThreadKnowledgeRetrievalMode) => void;
  onAttachKnowledgeUrl?: () => void;
  onRemoveAttachment: (attachmentId: string) => void;
  onAttachFiles: () => void;
  onUploadFiles: (files: FileList | null) => void | Promise<boolean>;
  onRunQuickResearch: () => void;
  onMediaControlsOpenChange?: (open: boolean) => void;
  voiceBusy?: boolean;
  liveVoiceActive?: boolean;
  liveVoiceAvailable?: boolean;
  liveVoiceMuted?: boolean;
  liveVoiceState?: string;
  liveVoiceStatusLabel?: string;
  liveVoiceUnavailableReason?: string | null;
  voiceInputAvailable?: boolean;
  voiceOutputAvailable?: boolean;
  voiceTalkActive?: boolean;
  /** Talk listens hands-free (`voiceTalkLoopV1Enabled`); the button reads "Talk" instead of "Push-to-talk". */
  voiceTalkLoopEnabled?: boolean;
  /** What hands-free talk is doing, for the strip above the message box. */
  voiceTalkStrip?: VoiceTalkStripState | null;
  voiceStatusLabel?: string;
  voiceUnavailableReason?: string | null;
  speakResponsesEnabled?: boolean;
  imageBusy?: boolean;
  imageGenerationAvailable?: boolean;
  imageEditAvailable?: boolean;
  imageProviderOptions?: ChatModelProviderOption[];
  selectedImageProviderId?: string;
  selectedImageModel?: string;
  imageRouteSwitchDisabled?: boolean;
  imageRouteLabel?: string | null;
  onRequestImageProviderChange?: (providerId: string) => void;
  onRequestImageModelChange?: (model: string) => void;
  onToggleLiveVoice?: () => void;
  onToggleLiveVoiceMute?: () => void;
  onToggleVoiceTalk?: () => void;
  /** Stops Talk, also while it is still starting. Never starts it. */
  onStopVoiceTalk?: () => void;
  onOpenAudioTranscribe?: () => void;
  onAudioFileSelected?: (files: FileList | null) => void;
  onToggleSpeakResponses?: () => void;
  onGenerateImage?: () => void;
  onEditImage?: () => void;
  activeGeneratedArtifact?: ChatGeneratedArtifactRecord | null;
  onCloseGeneratedArtifact?: () => void;
  onStopActiveTurn: () => void;
  isStopPending?: boolean;
  onSend: () => void;
  pinnedGoal?: string;
  midTurnDisposition?: MidTurnDisposition;
  onSteerMidTurn?: (instruction: string) => Promise<void>;
  onSetGoal?: (goal: string, turnBudget?: number) => Promise<void>;
  onClearGoal?: () => Promise<void>;
  onGoalStatus?: () => Promise<void>;
  /**
   * Active delegation run cancel control, surfaced beside the composer so an
   * operator can stop a running delegation from the chat window without opening
   * the workflow/run-tree panel. `null` unless a running delegation run exposes
   * a cancel control. A disabled control is still passed (rendered disabled with
   * its reason) rather than omitted.
   */
  coworkStopRunControl?: CoworkAgenticControlItem | null;
  /**
   * Record operator stop intent for the active delegation run via the existing
   * agentic run control endpoint (`controlAgenticRun(runId, { action: "cancel" })`).
   * For a run with no attached durable run this is state-only: it records intent
   * and does not terminate the worker.
   */
  onCoworkStopRun?: (control: CoworkAgenticControlItem) => void;
  /** True while a stop (cancel) control request is in flight. */
  coworkStopRunPending?: boolean;
}
