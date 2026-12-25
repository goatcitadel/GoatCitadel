import type { ChatBackgroundHelpersService } from "./chat-background-helpers-service.js";
import type { AsyncStorage as Storage } from "@goatcitadel/storage";
import type { ToolPolicyEngine } from "@goatcitadel/policy-engine";
import type { MeshService } from "@goatcitadel/mesh-core";
import type { GatewayRuntimeConfig } from "../config.js";
import type { GatewayRouteServiceDependencies } from "./gateway-route-services.js";
import type { CommsHost } from "./comms-service.js";
import type { IntegrationChannelPort as IntegrationChannelServicePort } from "./integration-channel-service.js";
import type * as chatSessionService from "./chat-session-service.js";
import type * as chatToolArtifactService from "./chat-tool-artifact-service.js";
import type * as chatMessageRouteRuntime from "./chat-message-route-runtime.js";
import type * as mcpServerAdminService from "./mcp-server-admin-service.js";
import type * as onboardingStateService from "./onboarding-state-service.js";
import type * as settingsAuthService from "./settings-auth-service.js";
import type { GatewayDevDiagnosticsService } from "../dev-diagnostics/service.js";
import type { ApprovalEffectsService } from "./approval-resolution-effects-service.js";
import type { ApprovalRuntimeService } from "./approval-runtime-service.js";
import type { AssemblyService } from "./assembly-service.js";
import type { BackupRetentionService } from "./backup-retention-service.js";
import type { CapabilitySystemService } from "./capability-system-service.js";
import type { ChatProjectService } from "./chat-project-service.js";
import type { ChatSessionStatusService } from "./chat-session-status-service.js";
import type { ChatGoalRunRuntime } from "./chat-goal-run-runtime.js";
import type { ChatTimerService } from "./chat-timer-service.js";
import type { ChatProactiveService } from "./chat-proactive-service.js";
import type { ChatSteerService } from "./chat-steer-service.js";
import type { ChatCompactionBreakerActionService } from "./chat-compaction-breaker-action-service.js";
import type { ChatTurnRuntimeService } from "./chat-turn-runtime-service.js";
import type { CronAutomationService } from "./gateway/cron-automation-service.js";
import type { DatabaseCutoverService } from "./database-cutover-service.js";
import type { DiscordRuntimeService } from "./discord-runtime-service.js";
import type { DurableOperatorService } from "./durable-operator-service.js";
import type { EvidenceEnvelopeService } from "./evidence-envelope-service.js";
import type { GuidanceService } from "./guidance-service.js";
import type { GoogleWorkspaceOAuthService } from "./google-workspace-oauth-service.js";
import type { HooksService } from "./hooks-service.js";
import type { ImprovementService } from "./improvement-service.js";
import type { AutonomyControlService } from "./autonomy-control-service.js";
import type { LearnedFactService } from "./learned-fact-service.js";
import type { LearnedSkillAutoActivationService } from "./learned-skill-auto-activation-service.js";
import type { LlamaCppRuntimeService } from "./llama-cpp-runtime-service.js";
import type { LlamaCppSetupService } from "./llama-cpp-setup-service.js";
import type { LlmService } from "./llm-service.js";
import type { McpElicitationService } from "./mcp-elicitation-service.js";
import type { McpRequesterScopeDiagnosticsReadPort } from "./mcp-diagnostics-service.js";
import type { MediaVoiceService } from "./media-voice-service.js";
import type { MemoryLifecycleService } from "./memory-lifecycle-service.js";
import type { MutationIdempotencyStore } from "./mutation-idempotency-store.js";
import type { NpuSidecarService } from "./npu-sidecar-service.js";
import type { ObsidianVaultService } from "./obsidian-vault-service.js";
import type { OperatorSummaryCache } from "./gateway/operator-summary-cache.js";
import type { PersonalityCatalogService } from "./channel-personalities.js";
import type { PromptPackService } from "./prompt-pack-service.js";
import type { RealtimeEventService } from "./realtime-event-service.js";
import type { ResearchService } from "./research-service.js";
import type { RuntimeLifecycleReadService } from "./runtime-lifecycle-read-service.js";
import type { SecretStoreService } from "./secret-store-service.js";
import type { DeviceTokenVault } from "./device-token-vault.js";
import type { TaskLifecycleService } from "./task-lifecycle-service.js";
import type { ToolInvocationCoordinatorService } from "./tool-invocation-coordinator-service.js";
import type { ChannelSetupRecentTestCacheEntry } from "./channel-setup-test-cache.js";
import type { CapabilityScopeResolver } from "./capability-scope-resolver.js";
import type { RuntimeSettings } from "./gateway/runtime-settings.js";
import type { ConfigGenerationHealthSnapshot } from "./config-generation-service.js";
import type { ChatChangePlanCompatibilityService } from "./chat-change-plan-compatibility-service.js";
import type { EvolutionControlPlaneService } from "./evolution-control-plane-service.js";
import type {
  DeleteProviderSecretInput,
  ProviderSecretMutationResponse,
  SaveProviderSecretInput,
} from "./provider-secret-persistence.js";

type RouteDependencyMethod<
  TDomain extends keyof GatewayRouteServiceDependencies,
  TMethod extends keyof GatewayRouteServiceDependencies[TDomain],
> = GatewayRouteServiceDependencies[TDomain][TMethod];

interface ChatAssistantRoutePort {
  goalRuns: Pick<ChatGoalRunRuntime, "service">;
  learnedSkills: Pick<LearnedSkillAutoActivationService, "whyOff">;
  learnedFacts: Pick<LearnedFactService, "list" | "change">;
  changePlans: Pick<ChatChangePlanCompatibilityService, "create" | "list" | "confirm" | "cancel">;
  setupPlans: Pick<EvolutionControlPlaneService, "get" | "create" | "cancel" | "findReplay" | "findByIdempotencyKey">;
  readLearningReadiness(input: {
    workspaceId: string;
    sessionId: string;
  }): Promise<import("@goatcitadel/contracts").BackgroundLearningReadiness>;
}

interface SettingsRuntimeRoutePort {
  getSettings(): Promise<RuntimeSettings>;
  updateSettings(input: settingsAuthService.UpdateSettingsInput): Promise<RuntimeSettings>;
}

export interface GatewayRouteCompositionPort {
  revalidateChatRoutedContextSnapshot(
    snapshot: import("@goatcitadel/contracts").ChatRoutedContextSnapshotRecord,
  ): Promise<void>;
  createRemoteWorkerExecutionOwners(): {
    readonly operatorNativeFiles: import("./remote-worker-native-file-operator.js").RemoteWorkerNativeFileOperator;
    readonly operatorNativeRuntime: import("./remote-worker-native-review-operator.js").RemoteWorkerNativeReviewOperator;
  };
  resolveChatRunVariableInput(
    sessionId: string,
    input: import("@goatcitadel/contracts").ChatSendMessageRequest,
  ): Promise<import("@goatcitadel/contracts").ChatSendMessageRequest>;
  readonly approvalEffectsService: ApprovalEffectsService;
  readonly approvalRuntime: ApprovalRuntimeService;
  /** Runs background cron work only when this Gateway is admitted to it on a shared host. */
  readonly runSharedHostCronWork: (label: string, work: () => Promise<void>) => Promise<unknown>;
  readonly assemblyService: AssemblyService;
  readonly backupRetentionService: BackupRetentionService;
  readonly capabilityScopeResolver: CapabilityScopeResolver;
  readonly capabilitySystemService: CapabilitySystemService;
  readonly chatCompactionBreakerActionService: ChatCompactionBreakerActionService;
  /** Narrow plan owner used by explicit Chat setup and recovery. Calls resolve
   * the service after Gateway's early composition phase has completed. */
  readonly chatAssistant: ChatAssistantRoutePort;
  readonly chatProactiveService: ChatProactiveService;
  readonly chatProjectService: ChatProjectService;
  readonly chatSessionStatusService: ChatSessionStatusService;
  readonly chatTimerService: ChatTimerService;
  readonly chatMessageRouteRuntimeHost: chatMessageRouteRuntime.ChatMessageRouteRuntimeHost;
  readonly chatTurnRuntime: ChatTurnRuntimeService;
  readonly steerService: ChatSteerService;
  readonly config: GatewayRuntimeConfig;
  readonly cronAutomationService: CronAutomationService;
  readonly databaseCutoverService: DatabaseCutoverService;
  readonly devDiagnostics: GatewayDevDiagnosticsService;
  readonly discordRuntimeService: DiscordRuntimeService;
  readonly durableOperatorService: DurableOperatorService;
  readonly evidenceEnvelopeService: EvidenceEnvelopeService;
  readonly guidanceService: GuidanceService;
  readonly googleWorkspaceOAuth: GoogleWorkspaceOAuthService;
  readonly hooksService: HooksService;
  readonly improvementService: ImprovementService;
  readonly autonomyControlService: AutonomyControlService;
  readonly llamaCppRuntime: LlamaCppRuntimeService;
  readonly llamaCppSetupService: LlamaCppSetupService;
  readonly llmService: LlmService;
  readonly mcpElicitationService: McpElicitationService;
  readonly mcpRequesterScopedRuntime?: {
    readonly requesterScopeDiagnostics: Pick<McpRequesterScopeDiagnosticsReadPort, "resolveRegistrationPosture">;
  };
  readonly mediaVoiceService: MediaVoiceService;
  get memoryLifecycleService(): MemoryLifecycleService;
  readonly meshService: MeshService;
  readonly mutationIdempotencyStore: MutationIdempotencyStore;
  readonly npuSidecar: NpuSidecarService;
  readonly obsidianVaultService: ObsidianVaultService;
  readonly onboardingStateHost: onboardingStateService.OnboardingStateHost;
  readonly operatorSummaryCache: OperatorSummaryCache;
  readonly personalityCatalogService: PersonalityCatalogService;
  readonly policyEngine: ToolPolicyEngine;
  readonly promptPackService: PromptPackService;
  readonly realtimeEventService: RealtimeEventService;
  readonly recentChannelSetupTests: Map<string, ChannelSetupRecentTestCacheEntry>;
  readonly researchService: ResearchService;
  readonly runtimeLifecycleReadService: RuntimeLifecycleReadService;
  readonly settingsRuntime: SettingsRuntimeRoutePort;
  /** The OS key store, present only while it can be used. Each reader decides whether it may write keys. */
  readonly secretStore?: SecretStoreService;
  /** The same key store, read by channel credential custody. */
  readonly channelSecretStore?: SecretStoreService;
  readonly deviceTokenVault: DeviceTokenVault;
  readonly storage: Storage;
  readonly taskLifecycleService: TaskLifecycleService;
  readonly toolInvocationCoordinator: ToolInvocationCoordinatorService;
  acceptChatDelegation: RouteDependencyMethod<"chatDelegate", "acceptChatDelegation">;
  reconcilePersistedWorkspaceExplorer(input: {
    sessionId: string;
    delegationRunId: string;
  }): Promise<{ repaired: boolean; reentered: boolean }>;
  listChatDelegatedScopeCandidates: RouteDependencyMethod<"chatDelegate", "listChatDelegatedScopeCandidates">;
  requestChatDelegatedScopeExpansion: RouteDependencyMethod<"chatDelegate", "requestChatDelegatedScopeExpansion">;
  acceptInboundChannelEvent: RouteDependencyMethod<"integrationWebhooks", "acceptInboundChannelEvent">;
  acceptInboundChannelEvents: RouteDependencyMethod<"integrationWebhooks", "acceptInboundChannelEvents">;
  approvePhase: RouteDependencyMethod<"orchestration", "approvePhase">;
  cancelOrchestrationRun: RouteDependencyMethod<"orchestration", "cancelOrchestrationRun">;
  assertDeploymentProfileUpdate: settingsAuthService.SettingsRuntimeDependencies["assertDeploymentProfileUpdate"];
  assertFirecrawlRuntimeUpdate: settingsAuthService.SettingsRuntimeDependencies["assertFirecrawlRuntimeUpdate"];
  buildApprovalRealtimeLinks: settingsAuthService.SettingsAuthRuntimeDependencies["buildApprovalRealtimeLinks"];
  bulkSetSkillState: RouteDependencyMethod<"skills", "bulkSetSkillState">;
  cancelLatestActiveChatTurnForSession: RouteDependencyMethod<
    "integrationWebhooks",
    "cancelLatestActiveChatTurnForSession"
  >;
  clearChatTurnWriteLease: chatSessionService.ChatSessionDependencies["clearChatTurnWriteLease"];
  commsActivity: RouteDependencyMethod<"comms", "commsActivity">;
  commsReply: RouteDependencyMethod<"comms", "commsReply">;
  commsSend: RouteDependencyMethod<"comms", "commsSend">;
  createApproval: ApprovalRuntimeService["createApproval"];
  listCuratorStatus: RouteDependencyMethod<"curator", "listCuratorStatus">;
  archiveCuratorSkill: RouteDependencyMethod<"curator", "archiveCuratorSkill">;
  pruneCuratorSkill: RouteDependencyMethod<"curator", "pruneCuratorSkill">;
  listCuratorArchived: RouteDependencyMethod<"curator", "listCuratorArchived">;
  runCurator: RouteDependencyMethod<"curator", "runCurator">;
  createChatCompletion: RouteDependencyMethod<"llm", "createChatCompletion">;
  createChatCompletionStream: RouteDependencyMethod<"devVerification", "createChatCompletionStream">;
  createChatSession: RouteDependencyMethod<"chatSessions", "createChatSession">;
  createChatSessionSpecialistCandidate: RouteDependencyMethod<
    "chatSupport",
    "specialists"
  >["createChatSessionSpecialistCandidate"];
  createOrchestrationPlan: RouteDependencyMethod<"orchestration", "createOrchestrationPlan">;
  enqueueApprovalResolutionEffects: settingsAuthService.SettingsAuthRuntimeDependencies["enqueueApprovalResolutionEffects"];
  ensureChatSessionModelDefaults: chatSessionService.ChatSessionDependencies["ensureChatSessionModelDefaults"];
  ensureChatMessageProjection(sessionId: string): Promise<void>;
  ensureChatSessionRuntimeGrants: chatSessionService.ChatSessionDependencies["ensureChatSessionRuntimeGrants"];
  fetchWithDiagnosticsTimeout: IntegrationChannelServicePort["fetchWithDiagnosticsTimeout"];
  getChatSessionPrefs: RouteDependencyMethod<"chatSupport", "prefs">["getChatSessionPrefs"];
  getRun: RouteDependencyMethod<"orchestration", "getRun">;
  getRunTrace: RouteDependencyMethod<"orchestration", "getRunTrace">;
  getSession: chatSessionService.ChatSessionDependencies["getSession"];
  getSessionSummary: RouteDependencyMethod<"sessionsList", "getSessionSummary">;
  getSkillActivationPolicy: RouteDependencyMethod<"skills", "getSkillActivationPolicy">;
  getTranscript: RouteDependencyMethod<"runtimeLifecycle", "getTranscript">;
  hasRunningTurn(sessionId: string): Promise<boolean>;
  hydrateChatPrefsWithAutonomy: chatSessionService.ChatSessionDependencies["hydrateChatPrefsWithAutonomy"];
  ingestChannelMessage: RouteDependencyMethod<"integrationWebhooks", "ingestChannelMessage">;
  ingestEvent: RouteDependencyMethod<"gatewayEvents", "ingestEvent">;
  installSkillImport: RouteDependencyMethod<"skills", "installSkillImport">;
  invokeAndUnwrap: CommsHost["invokeAndUnwrap"];
  invokeMcpTool: RouteDependencyMethod<"mcp", "invokeMcpTool">;
  invokeTool: RouteDependencyMethod<"toolsInvoke", "invokeTool">;
  isConnectionUrlAllowlisted: IntegrationChannelServicePort["isConnectionUrlAllowlisted"];
  isFeatureEnabled: RouteDependencyMethod<"toolsInvoke", "isFeatureEnabled">;
  activatePermissionProfile: RouteDependencyMethod<"tools", "activatePermissionProfile">;
  reviewPermissionProfileSelection: RouteDependencyMethod<"tools", "reviewPermissionProfileSelection">;
  archivePermissionProfile: RouteDependencyMethod<"tools", "archivePermissionProfile">;
  createLocalOperatorOverride: RouteDependencyMethod<"tools", "createLocalOperatorOverride">;
  createPermissionProfile: RouteDependencyMethod<"tools", "createPermissionProfile">;
  evaluateToolAccess: RouteDependencyMethod<"tools", "evaluateToolAccess">;
  listActiveLocalOperatorOverrides: RouteDependencyMethod<"tools", "listActiveLocalOperatorOverrides">;
  listPermissionProfiles: RouteDependencyMethod<"tools", "listPermissionProfiles">;
  resolveToolPolicyContext: RouteDependencyMethod<"tools", "resolveToolPolicyContext">;
  revokeLocalOperatorOverride: RouteDependencyMethod<"tools", "revokeLocalOperatorOverride">;
  updatePermissionProfile: RouteDependencyMethod<"tools", "updatePermissionProfile">;
  listChannelDeliveryRuntime: RouteDependencyMethod<"comms", "listChannelDeliveryRuntime">;
  listChatMessages: RouteDependencyMethod<"chatMessages", "listChatMessages">;
  listMcpServers: RouteDependencyMethod<"mcp", "listMcpServers">;
  listMcpTemplates: RouteDependencyMethod<"mcp", "listMcpTemplates">;
  listMcpTools: RouteDependencyMethod<"mcp", "listMcpTools">;
  listRunCheckpoints: RouteDependencyMethod<"orchestration", "listRunCheckpoints">;
  listSessionTimeline: RouteDependencyMethod<"runtimeLifecycle", "listSessionTimeline">;
  listSkillImportHistory: RouteDependencyMethod<"skills", "listSkillImportHistory">;
  listSkillSources: RouteDependencyMethod<"skills", "listSkillSources">;
  listSkills: RouteDependencyMethod<"skills", "listSkills">;
  listSkillExportTargets: RouteDependencyMethod<"skills", "listSkillExportTargets">;
  lookupSkillSources: RouteDependencyMethod<"skills", "lookupSkillSources">;
  packageSkillExport: RouteDependencyMethod<"skills", "packageSkillExport">;
  previewSkillExport: RouteDependencyMethod<"skills", "previewSkillExport">;
  prepareSkillHubRollbackReview: RouteDependencyMethod<"skills", "prepareSkillHubRollbackReview">;
  normalizeWorkspaceId: chatSessionService.ChatSessionDependencies["normalizeWorkspaceId"];
  parseChatCommand: RouteDependencyMethod<"chatSupport", "commands">["parseChatCommand"];
  patchSessionAutonomyPrefs: chatSessionService.ChatSessionDependencies["patchSessionAutonomyPrefs"];
  publishRealtime: RouteDependencyMethod<"devVerification", "publishRealtime">;
  reconcileGeneralChatPostCommit(runId: string): Promise<boolean>;
  readConnectionConfigValue: IntegrationChannelServicePort["readConnectionConfigValue"];
  readDiscordPairings: IntegrationChannelServicePort["readDiscordPairings"];
  readFeatureFlags: settingsAuthService.SettingsRuntimeDependencies["readFeatureFlags"];
  readSettingsRevision: NonNullable<settingsAuthService.SettingsRuntimeDependencies["readSettingsRevision"]>;
  getConfigGenerationHealthSnapshot(): ConfigGenerationHealthSnapshot;
  saveProviderSecret(input: SaveProviderSecretInput): Promise<ProviderSecretMutationResponse>;
  deleteProviderSecret(input: DeleteProviderSecretInput): Promise<ProviderSecretMutationResponse>;
  mcpAdministration: mcpServerAdminService.McpServerAdminHost;
  readMcpServers: mcpServerAdminService.McpServerAdminHost["readMcpServers"];
  readMcpTools: mcpServerAdminService.McpServerAdminHost["readMcpTools"];
  recordDevDiagnostic(input: Parameters<GatewayDevDiagnosticsService["record"]>[0]): void;
  reloadSkills: RouteDependencyMethod<"skills", "reloadSkills">;
  requireChatSession: chatToolArtifactService.ChatToolArtifactHost["requireChatSession"];
  requireFeatureEnabled: IntegrationChannelServicePort["requireFeatureEnabled"];
  resolveApproval: settingsAuthService.SettingsAuthRuntimeDependencies["resolveApproval"];
  resolveApprovalWithRemoteToken: RouteDependencyMethod<"integrationWebhooks", "resolveApprovalWithRemoteToken">;
  resolveApprovalWithRemoteTokenId: RouteDependencyMethod<"integrationWebhooks", "resolveApprovalWithRemoteTokenId">;
  awaitInboundChannelCommandResult: RouteDependencyMethod<"integrationWebhooks", "awaitInboundChannelCommandResult">;
  findRemoteActionTokenId: RouteDependencyMethod<"integrationWebhooks", "findRemoteActionTokenId">;
  resolveConnectionSecret: IntegrationChannelServicePort["resolveConnectionSecret"];
  resolveGatewayInstallToken: RouteDependencyMethod<"authAdmin", "resolveGatewayInstallToken">;
  resolveSkillActivation: RouteDependencyMethod<"skills", "resolveSkillActivation">;
  respondToExistingChatMessage: RouteDependencyMethod<"integrationWebhooks", "respondToExistingChatMessage">;
  runChatDelegation: RouteDependencyMethod<"chatDelegate", "runChatDelegation">;
  runChatDelegationStream: RouteDependencyMethod<"chatDelegate", "runChatDelegationStream">;
  chatBackgroundHelpers: Pick<ChatBackgroundHelpersService, "list" | "stop" | "stopGroup">;
  runChatResearch: RouteDependencyMethod<"chatSupport", "research">["runChatResearch"];
  runDatabaseCutover: RouteDependencyMethod<"authAdmin", "runDatabaseCutover">;
  runOrchestrationPlan: RouteDependencyMethod<"orchestration", "runOrchestrationPlan">;
  sendOperatorDeskMessage: RouteDependencyMethod<"integrationWebhooks", "sendOperatorDeskMessage">;
  setChatSessionBinding: RouteDependencyMethod<"chatSessions", "setChatSessionBinding">;
  setSkillState: RouteDependencyMethod<"skills", "setSkillState">;
  suggestChatDelegation: RouteDependencyMethod<"chatDelegate", "suggestChatDelegation">;
  syncDiscordRuntime: IntegrationChannelServicePort["syncChannelRuntimes"];
  updateChatSessionPrefs: RouteDependencyMethod<"chatSupport", "prefs">["updateChatSessionPrefs"];
  updateFeatureFlags: settingsAuthService.SettingsRuntimeDependencies["updateFeatureFlags"];
  updateSkillActivationPolicy: RouteDependencyMethod<"skills", "updateSkillActivationPolicy">;
  validateSkillImport: RouteDependencyMethod<"skills", "validateSkillImport">;
  reviewSkillHubSource: RouteDependencyMethod<"skills", "reviewSkillHubSource">;
  verifyBackup: RouteDependencyMethod<"authAdmin", "verifyBackup">;
  verifyDatabaseCutover: RouteDependencyMethod<"authAdmin", "verifyDatabaseCutover">;
  writeDiscordPairings: IntegrationChannelServicePort["writeDiscordPairings"];
}

export type GatewayRouteCompositionPrivateDependencies = Pick<
  GatewayRouteCompositionPort,
  | "mcpAdministration"
  | "approvalRuntime"
  | "runSharedHostCronWork"
  | "assemblyService"
  | "backupRetentionService"
  | "capabilityScopeResolver"
  | "capabilitySystemService"
  | "chatCompactionBreakerActionService"
  | "chatMessageRouteRuntimeHost"
  | "chatProjectService"
  | "chatAssistant"
  | "chatTurnRuntime"
  | "databaseCutoverService"
  | "devDiagnostics"
  | "durableOperatorService"
  | "evidenceEnvelopeService"
  | "guidanceService"
  | "improvementService"
  | "autonomyControlService"
  | "mediaVoiceService"
  | "obsidianVaultService"
  | "onboardingStateHost"
  | "promptPackService"
  | "realtimeEventService"
  | "researchService"
  | "runtimeLifecycleReadService"
  | "settingsRuntime"
  | "taskLifecycleService"
  | "toolInvocationCoordinator"
>;

export type GatewayRouteCompositionHost = Omit<
  GatewayRouteCompositionPort,
  keyof GatewayRouteCompositionPrivateDependencies
>;

export function createGatewayRouteCompositionPort(
  gateway: GatewayRouteCompositionHost,
  privateDependencies: GatewayRouteCompositionPrivateDependencies,
): GatewayRouteCompositionPort {
  // Read when composed, never at construction. Without a usable OS keychain every reader sees none and says so.
  const usableSecretStore = (): SecretStoreService | undefined => {
    const store = gateway.secretStore;
    return store?.isAvailable() ? store : undefined;
  };
  return {
    createRemoteWorkerExecutionOwners: () => gateway.createRemoteWorkerExecutionOwners(),
    mcpAdministration: privateDependencies.mcpAdministration,
    approvalRuntime: privateDependencies.approvalRuntime,
    runSharedHostCronWork: privateDependencies.runSharedHostCronWork,
    assemblyService: privateDependencies.assemblyService,
    backupRetentionService: privateDependencies.backupRetentionService,
    capabilityScopeResolver: privateDependencies.capabilityScopeResolver,
    capabilitySystemService: privateDependencies.capabilitySystemService,
    chatCompactionBreakerActionService: privateDependencies.chatCompactionBreakerActionService,
    chatAssistant: privateDependencies.chatAssistant,
    chatMessageRouteRuntimeHost: privateDependencies.chatMessageRouteRuntimeHost,
    chatProjectService: privateDependencies.chatProjectService,
    chatSessionStatusService: gateway.chatSessionStatusService,
    chatTimerService: gateway.chatTimerService,
    chatTurnRuntime: privateDependencies.chatTurnRuntime,
    databaseCutoverService: privateDependencies.databaseCutoverService,
    devDiagnostics: privateDependencies.devDiagnostics,
    durableOperatorService: privateDependencies.durableOperatorService,
    evidenceEnvelopeService: privateDependencies.evidenceEnvelopeService,
    guidanceService: privateDependencies.guidanceService,
    improvementService: privateDependencies.improvementService,
    autonomyControlService: privateDependencies.autonomyControlService,
    mediaVoiceService: privateDependencies.mediaVoiceService,
    obsidianVaultService: privateDependencies.obsidianVaultService,
    onboardingStateHost: privateDependencies.onboardingStateHost,
    promptPackService: privateDependencies.promptPackService,
    realtimeEventService: privateDependencies.realtimeEventService,
    researchService: privateDependencies.researchService,
    resolveChatRunVariableInput: gateway.resolveChatRunVariableInput.bind(gateway),
    runtimeLifecycleReadService: privateDependencies.runtimeLifecycleReadService,
    settingsRuntime: privateDependencies.settingsRuntime,
    taskLifecycleService: privateDependencies.taskLifecycleService,
    toolInvocationCoordinator: privateDependencies.toolInvocationCoordinator,
    approvalEffectsService: gateway.approvalEffectsService,
    chatProactiveService: gateway.chatProactiveService,
    get config() {
      return gateway.config;
    },
    cronAutomationService: gateway.cronAutomationService,
    discordRuntimeService: gateway.discordRuntimeService,
    googleWorkspaceOAuth: gateway.googleWorkspaceOAuth,
    hooksService: gateway.hooksService,
    llamaCppRuntime: gateway.llamaCppRuntime,
    get llamaCppSetupService() {
      return gateway.llamaCppSetupService;
    },
    llmService: gateway.llmService,
    mcpElicitationService: gateway.mcpElicitationService,
    get mcpRequesterScopedRuntime() {
      const requesterScopeDiagnostics = gateway.mcpRequesterScopedRuntime?.requesterScopeDiagnostics;
      return requesterScopeDiagnostics && { requesterScopeDiagnostics };
    },
    memoryLifecycleService: gateway.memoryLifecycleService,
    meshService: gateway.meshService,
    mutationIdempotencyStore: gateway.mutationIdempotencyStore,
    npuSidecar: gateway.npuSidecar,
    operatorSummaryCache: gateway.operatorSummaryCache,
    personalityCatalogService: gateway.personalityCatalogService,
    policyEngine: gateway.policyEngine,
    recentChannelSetupTests: gateway.recentChannelSetupTests,
    get secretStore() {
      return usableSecretStore();
    },
    // Channel credential custody reads its own member, under the same rule.
    get channelSecretStore() {
      return usableSecretStore();
    },
    deviceTokenVault: gateway.deviceTokenVault,
    steerService: gateway.steerService,
    storage: gateway.storage,
    acceptChatDelegation: gateway.acceptChatDelegation.bind(gateway),
    reconcilePersistedWorkspaceExplorer: gateway.reconcilePersistedWorkspaceExplorer.bind(gateway),
    listChatDelegatedScopeCandidates: gateway.listChatDelegatedScopeCandidates.bind(gateway),
    requestChatDelegatedScopeExpansion: gateway.requestChatDelegatedScopeExpansion.bind(gateway),
    acceptInboundChannelEvent: gateway.acceptInboundChannelEvent.bind(gateway),
    acceptInboundChannelEvents: gateway.acceptInboundChannelEvents.bind(gateway),
    approvePhase: gateway.approvePhase.bind(gateway),
    cancelOrchestrationRun: gateway.cancelOrchestrationRun.bind(gateway),
    assertDeploymentProfileUpdate: gateway.assertDeploymentProfileUpdate.bind(gateway),
    assertFirecrawlRuntimeUpdate: gateway.assertFirecrawlRuntimeUpdate.bind(gateway),
    buildApprovalRealtimeLinks: gateway.buildApprovalRealtimeLinks.bind(gateway),
    bulkSetSkillState: gateway.bulkSetSkillState.bind(gateway),
    cancelLatestActiveChatTurnForSession: gateway.cancelLatestActiveChatTurnForSession.bind(gateway),
    clearChatTurnWriteLease: gateway.clearChatTurnWriteLease.bind(gateway),
    commsActivity: gateway.commsActivity.bind(gateway),
    commsReply: gateway.commsReply.bind(gateway),
    commsSend: gateway.commsSend.bind(gateway),
    createApproval: gateway.createApproval.bind(gateway),
    listCuratorStatus: gateway.listCuratorStatus.bind(gateway),
    archiveCuratorSkill: gateway.archiveCuratorSkill.bind(gateway),
    pruneCuratorSkill: gateway.pruneCuratorSkill.bind(gateway),
    listCuratorArchived: gateway.listCuratorArchived.bind(gateway),
    runCurator: gateway.runCurator.bind(gateway),
    createChatCompletion: gateway.createChatCompletion.bind(gateway),
    createChatCompletionStream: gateway.createChatCompletionStream.bind(gateway),
    createChatSession: gateway.createChatSession.bind(gateway),
    createChatSessionSpecialistCandidate: gateway.createChatSessionSpecialistCandidate.bind(gateway),
    createOrchestrationPlan: gateway.createOrchestrationPlan.bind(gateway),
    enqueueApprovalResolutionEffects: gateway.enqueueApprovalResolutionEffects.bind(gateway),
    ensureChatSessionModelDefaults: gateway.ensureChatSessionModelDefaults.bind(gateway),
    ensureChatMessageProjection: gateway.ensureChatMessageProjection.bind(gateway),
    ensureChatSessionRuntimeGrants: gateway.ensureChatSessionRuntimeGrants.bind(gateway),
    fetchWithDiagnosticsTimeout: gateway.fetchWithDiagnosticsTimeout.bind(gateway),
    getChatSessionPrefs: gateway.getChatSessionPrefs.bind(gateway),
    getRun: gateway.getRun.bind(gateway),
    getRunTrace: gateway.getRunTrace.bind(gateway),
    getSession: gateway.getSession.bind(gateway),
    getSessionSummary: gateway.getSessionSummary.bind(gateway),
    getSkillActivationPolicy: gateway.getSkillActivationPolicy.bind(gateway),
    getTranscript: gateway.getTranscript.bind(gateway),
    hasRunningTurn: gateway.hasRunningTurn.bind(gateway),
    hydrateChatPrefsWithAutonomy: gateway.hydrateChatPrefsWithAutonomy.bind(gateway),
    ingestChannelMessage: gateway.ingestChannelMessage.bind(gateway),
    ingestEvent: gateway.ingestEvent.bind(gateway),
    installSkillImport: gateway.installSkillImport.bind(gateway),
    invokeAndUnwrap: gateway.invokeAndUnwrap.bind(gateway),
    invokeMcpTool: gateway.invokeMcpTool.bind(gateway),
    invokeTool: gateway.invokeTool.bind(gateway),
    isConnectionUrlAllowlisted: gateway.isConnectionUrlAllowlisted.bind(gateway),
    isFeatureEnabled: gateway.isFeatureEnabled.bind(gateway),
    activatePermissionProfile: gateway.activatePermissionProfile.bind(gateway),
    reviewPermissionProfileSelection: gateway.reviewPermissionProfileSelection.bind(gateway),
    archivePermissionProfile: gateway.archivePermissionProfile.bind(gateway),
    createLocalOperatorOverride: gateway.createLocalOperatorOverride.bind(gateway),
    createPermissionProfile: gateway.createPermissionProfile.bind(gateway),
    evaluateToolAccess: gateway.evaluateToolAccess.bind(gateway),
    listActiveLocalOperatorOverrides: gateway.listActiveLocalOperatorOverrides.bind(gateway),
    listPermissionProfiles: gateway.listPermissionProfiles.bind(gateway),
    resolveToolPolicyContext: gateway.resolveToolPolicyContext.bind(gateway),
    revokeLocalOperatorOverride: gateway.revokeLocalOperatorOverride.bind(gateway),
    updatePermissionProfile: gateway.updatePermissionProfile.bind(gateway),
    listChannelDeliveryRuntime: gateway.listChannelDeliveryRuntime.bind(gateway),
    listChatMessages: gateway.listChatMessages.bind(gateway),
    listMcpServers: gateway.listMcpServers.bind(gateway),
    listMcpTemplates: gateway.listMcpTemplates.bind(gateway),
    listMcpTools: gateway.listMcpTools.bind(gateway),
    listRunCheckpoints: gateway.listRunCheckpoints.bind(gateway),
    listSessionTimeline: gateway.listSessionTimeline.bind(gateway),
    listSkillImportHistory: gateway.listSkillImportHistory.bind(gateway),
    listSkillSources: gateway.listSkillSources.bind(gateway),
    listSkills: gateway.listSkills.bind(gateway),
    listSkillExportTargets: gateway.listSkillExportTargets.bind(gateway),
    lookupSkillSources: gateway.lookupSkillSources.bind(gateway),
    packageSkillExport: gateway.packageSkillExport.bind(gateway),
    prepareSkillHubRollbackReview: gateway.prepareSkillHubRollbackReview.bind(gateway),
    previewSkillExport: gateway.previewSkillExport.bind(gateway),
    normalizeWorkspaceId: gateway.normalizeWorkspaceId.bind(gateway),
    parseChatCommand: gateway.parseChatCommand.bind(gateway),
    patchSessionAutonomyPrefs: gateway.patchSessionAutonomyPrefs.bind(gateway),
    publishRealtime: gateway.publishRealtime.bind(gateway),
    reconcileGeneralChatPostCommit: gateway.reconcileGeneralChatPostCommit.bind(gateway),
    readConnectionConfigValue: gateway.readConnectionConfigValue.bind(gateway),
    readDiscordPairings: gateway.readDiscordPairings.bind(gateway),
    readFeatureFlags: gateway.readFeatureFlags.bind(gateway),
    readSettingsRevision: gateway.readSettingsRevision.bind(gateway),
    getConfigGenerationHealthSnapshot: gateway.getConfigGenerationHealthSnapshot.bind(gateway),
    saveProviderSecret: gateway.saveProviderSecret.bind(gateway),
    deleteProviderSecret: gateway.deleteProviderSecret.bind(gateway),
    readMcpServers: gateway.readMcpServers.bind(gateway),
    readMcpTools: gateway.readMcpTools.bind(gateway),
    recordDevDiagnostic: gateway.recordDevDiagnostic.bind(gateway),
    reloadSkills: gateway.reloadSkills.bind(gateway),
    requireChatSession: gateway.requireChatSession.bind(gateway),
    revalidateChatRoutedContextSnapshot: gateway.revalidateChatRoutedContextSnapshot.bind(gateway),
    requireFeatureEnabled: gateway.requireFeatureEnabled.bind(gateway),
    resolveApproval: gateway.resolveApproval.bind(gateway),
    resolveApprovalWithRemoteToken: gateway.resolveApprovalWithRemoteToken.bind(gateway),
    resolveApprovalWithRemoteTokenId: gateway.resolveApprovalWithRemoteTokenId.bind(gateway),
    awaitInboundChannelCommandResult: gateway.awaitInboundChannelCommandResult.bind(gateway),
    findRemoteActionTokenId: gateway.findRemoteActionTokenId.bind(gateway),
    resolveConnectionSecret: gateway.resolveConnectionSecret.bind(gateway),
    resolveGatewayInstallToken: gateway.resolveGatewayInstallToken.bind(gateway),
    resolveSkillActivation: gateway.resolveSkillActivation.bind(gateway),
    respondToExistingChatMessage: gateway.respondToExistingChatMessage.bind(gateway),
    runChatDelegation: gateway.runChatDelegation.bind(gateway),
    runChatDelegationStream: gateway.runChatDelegationStream.bind(gateway),
    chatBackgroundHelpers: gateway.chatBackgroundHelpers,
    runChatResearch: gateway.runChatResearch.bind(gateway),
    runDatabaseCutover: gateway.runDatabaseCutover.bind(gateway),
    runOrchestrationPlan: gateway.runOrchestrationPlan.bind(gateway),
    sendOperatorDeskMessage: gateway.sendOperatorDeskMessage.bind(gateway),
    setChatSessionBinding: gateway.setChatSessionBinding.bind(gateway),
    setSkillState: gateway.setSkillState.bind(gateway),
    suggestChatDelegation: gateway.suggestChatDelegation.bind(gateway),
    syncDiscordRuntime: gateway.syncDiscordRuntime.bind(gateway),
    updateChatSessionPrefs: gateway.updateChatSessionPrefs.bind(gateway),
    updateFeatureFlags: gateway.updateFeatureFlags.bind(gateway),
    updateSkillActivationPolicy: gateway.updateSkillActivationPolicy.bind(gateway),
    validateSkillImport: gateway.validateSkillImport.bind(gateway),
    reviewSkillHubSource: gateway.reviewSkillHubSource.bind(gateway),
    verifyBackup: gateway.verifyBackup.bind(gateway),
    verifyDatabaseCutover: gateway.verifyDatabaseCutover.bind(gateway),
    writeDiscordPairings: gateway.writeDiscordPairings.bind(gateway),
  };
}

export type RouteDependencyDomain<TKey extends keyof GatewayRouteServiceDependencies> = Pick<
  GatewayRouteServiceDependencies,
  TKey
>;
