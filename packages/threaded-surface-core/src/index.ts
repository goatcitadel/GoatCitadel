export { MissionThreadedControllerHost } from "./MissionThreadedControllerHost";
export {
  formatSessionLabel,
  getCapabilitySuggestionConfirmationCopy,
  getDeleteSessionConfirmationMessage,
  groupDelegatedSessionsForRail,
  looksMachineSessionLabel,
  revealGeneratedArtifactInSurface,
  resolveChatRefreshPlan,
  resolveMissionControlMessageMode,
  resolveOptimisticChatPrefs,
  resolveSelectedTurnId,
  shouldApplyFetchedMessagesAfterStream,
  shouldExecuteLocalChatCommand,
  shouldShowLearnedMemoryPanel,
  shouldShowSuggestionsPanel,
  shouldShowTracePanel,
} from "./pure-helpers";
export {
  describeChatUiError,
  formatChatUiError,
  isGatewayUnreachableChatError,
  type ChatErrorSource,
  type ChatUiErrorDescriptor,
} from "./chat/chat-error-copy";
export {
  parseGoalCommand,
  parseBtwCommand,
  resolveMidTurnDisposition,
  type BtwCommand,
  type GoalCommand,
  type MidTurnDisposition,
} from "./chat/chat-page-pure-helpers";
export type { MissionThreadedBtwSideChatProps } from "./chat/useBtwSideChatController";
export { createAttachmentStorageKey, createDraftStorageKey } from "./chat/useChatLocalPersistence";
export { MAX_HYDRATED_MESSAGE_CHARS } from "./chat/hydrated-storage-validation";
export { buildOrchestrationCommandSuggestions } from "./chat-command-suggestions";
export {
  ComposerPaletteSourceRegistry,
  createUrlPaletteItem,
  detectComposerPaletteTrigger,
  rankComposerPaletteItems,
  type ComposerPaletteAction,
  type ComposerPaletteItem,
  type ComposerPaletteMode,
  type ComposerPaletteSearchResult,
  type ComposerPaletteSourceDefinition,
  type ComposerPaletteSourceFailure,
  type ComposerPaletteSourceId,
} from "./chat/composer-palette";
export type { ChatStreamingPreview, ChatVisualStreamMode } from "./chat/chat-streaming-preview";
export type { ThreadedDelegatedScopeControls } from "./chat/useChatDelegatedScopeControls";
export type { VoiceTalkStripState } from "./chat/useVoiceTalkLoop";
export { verifyChatCapabilityProfileAgainstTurn } from "./chat/chat-capability-profile-inspection";
export type {
  ChatCapabilityProfileInspection,
  ChatCapabilityProfileInspectionStatus,
} from "./chat/useChatCapabilityProfileInspection";
export {
  deriveSessionControlBannerViewModel,
  type MissionThreadedSessionControlBannerProps,
  type SessionControlBannerActionPending,
  type SessionControlBannerTone,
  type SessionControlBannerViewModel,
} from "./chat/session-control-banner";

export type {
  MissionThreadedActiveSessionSurfaceProps,
  MissionThreadedCodeWorkflowPanelProps,
  MissionThreadedContextDockProps,
  MissionThreadedDropTargetProps,
  MissionThreadedEmptyStateProps,
  MissionThreadedRenderSurfaceInput,
  MissionThreadedSessionRailData,
  MissionThreadedWorkflowPanel,
} from "./MissionThreadedControllerHost";
