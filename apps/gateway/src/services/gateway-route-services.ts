import { createRemoteWorkerRouteService } from "./remote-worker-route-composition.js";
import { AuthAdminRouteService, type AuthAdminRoutePort } from "./auth-admin-route-service.js";
import {
  createAgentAreaRouteService,
  type AgentAreaRouteDependencies,
  type AgentAreaRouteService,
} from "./agent-test-composition.js";
import { A2ARouteService, type A2ARouteServiceDependencies } from "./a2a-route-service.js";
import {
  createAssemblyRouteService,
  type AssemblyRoutePort,
  type AssemblyRouteService,
} from "./assembly-route-service.js";
import type { ApprovalRuntime } from "./approval-runtime-service.js";
import { ApprovalsRouteService } from "./approvals-route-service.js";
import { CitadelsRouteService, type CitadelsRoutePort, type MasonInterpret } from "./citadels-route-service.js";
import { CapabilitiesRouteService, type CapabilitiesRoutePort } from "./capabilities-route-service.js";
import type { CapabilityConnectorsService } from "./capability-connectors-service.js";
import type { CapabilityPluginsRouteService } from "./capability-plugins-route-service.js";
import type { CapabilitySkillActionsService } from "./capability-skill-actions-service.js";
import type { CapabilitySkillDiscoverService } from "./capability-skill-discover-service.js";
import type { CapabilitySkillUsageService } from "./capability-skill-usage-service.js";
import type { CapabilitySkillsService } from "./capability-skills-service.js";
import type { CapabilityToolUsageService } from "./capability-tool-usage-service.js";
import type { CapabilityToolsService } from "./capability-tools-service.js";
import type { SkillTestService } from "./skill-tests/skill-test-service.js";
import { CapabilityScopeRouteService, type CapabilityScopeRouteServiceDeps } from "./capability-scope-route-service.js";
import {
  createChatAttachmentsRouteService,
  type ChatAttachmentsRoutePort,
  type ChatAttachmentsRouteService,
} from "./chat-attachments-route-service.js";
import {
  createChatArtifactRendersRouteService,
  type ChatArtifactRendersRoutePort,
  type ChatArtifactRendersRouteService,
} from "./chat-artifact-renders-route-service.js";
import type { ChatCompactionRecoveryRoutes } from "./chat-compaction-breaker-action-service.js";
import {
  createChatDelegateRouteService,
  type ChatDelegateRoutePort,
  type ChatDelegateRouteService,
} from "./chat-delegate-route-service.js";
import {
  createChatMessagesRouteService,
  type ChatMessagesRoutePort,
  type ChatMessagesRouteService,
} from "./chat-messages-route-service.js";
import {
  createChatProjectsRouteService,
  type ChatProjectsRoutePort,
  type ChatProjectsRouteService,
} from "./chat-projects-route-service.js";
import { ChatSupportRouteService, type ChatSupportRouteDependencies } from "./chat-support-route-service.js";
import type { ChatAssistantSupportRouteService } from "./chat-assistant-support-route-service.js";
import {
  createChatSessionsRouteService,
  type ChatSessionsRoutePort,
  type ChatSessionsRouteService,
} from "./chat-sessions-route-service.js";
import {
  createChatToolsRouteService,
  type ChatToolsRoutePort,
  type ChatToolsRouteService,
} from "./chat-tools-route-service.js";
import {
  createChannelSetupRouteService,
  type ChannelSetupRoutePort,
  type ChannelSetupRouteService,
} from "./channel-setup-route-service.js";
import { createCommsRouteService, type CommsRoutePort, type CommsRouteService } from "./comms-route-service.js";
import { createComplianceRouteService, type ComplianceRouteService } from "./compliance-export-route-service.js";
import type { ComplianceExportServiceDeps } from "./compliance-export-service.js";
import {
  createConnectorsRouteService,
  type ConnectorsRoutePort,
  type ConnectorsRouteService,
} from "./connectors-route-service.js";
import { createCostsRouteService, type CostsRoutePort, type CostsRouteService } from "./costs-route-service.js";
import { CuratorRouteService, type CuratorRoutePort } from "./curator-route-service.js";
import { createCronRouteService, type CronRoutePort, type CronRouteService } from "./cron-route-service.js";
import {
  createDashboardRouteService,
  type DashboardRoutePort,
  type DashboardRouteService,
} from "./dashboard-route-service.js";
import { createDaemonRouteService, type DaemonRoutePort, type DaemonRouteService } from "./daemon-route-service.js";
import {
  DevVerificationRouteService,
  type DevVerificationRouteDependencies,
} from "./dev-verification-route-service.js";
import {
  createDevDiagnosticsRouteService,
  type DevDiagnosticsRoutePort,
  type DevDiagnosticsRouteService,
} from "./dev-diagnostics-route-service.js";
import type { DurableOperatorService } from "./durable-operator-service.js";
import { DurableRouteService } from "./durable-route-service.js";
import { createFilesRouteService, type FilesRoutePort, type FilesRouteService } from "./files-route-service.js";
import {
  createEvidenceRouteService,
  type EvidenceRoutePort,
  type EvidenceRouteService,
} from "./evidence-route-service.js";
import {
  createEvidenceReceiptsRouteService,
  type EvidenceReceiptsRouteService,
} from "./evidence-receipts-route-service.js";
import type { EvidenceReceiptServiceDeps } from "./evidence-receipt-service.js";
import type { CitadelVaultCrypto } from "./citadel-vault-keys.js";
import {
  createProtectedKeyIssuesService,
  type ProtectedKeyIssuesDeps,
  type ProtectedKeyIssuesRouteService,
} from "./protected-key-issues-service.js";
import {
  createGatewayEventsRouteService,
  type GatewayEventsRoutePort,
  type GatewayEventsRouteService,
} from "./gateway-events-route-service.js";
import { createHealthRouteService, type HealthRoutePort, type HealthRouteService } from "./health-route-service.js";
import { createHooksRouteService, type HooksRoutePort, type HooksRouteService } from "./hooks-route-service.js";
import { ImprovementRouteService, type ImprovementRouteDependencies } from "./improvement-route-service.js";
import {
  createIntegrationRouteService,
  type IntegrationRoutePort,
  type IntegrationRouteService,
} from "./integration-route-service.js";
import {
  createIntegrationWebhookRouteService,
  type IntegrationWebhookRoutePort,
  type IntegrationWebhookRouteService,
} from "./integration-webhook-route-service.js";
import { InboxProjectionService, type InboxProjectionDependencies } from "./inbox-projection-service.js";
import {
  createKnowledgeRouteService,
  type KnowledgeRoutePort,
  type KnowledgeRouteService,
} from "./knowledge-route-service.js";
import type { JourneyTimelineRouteService } from "./journey-timeline-route-service.js";
import type { LocalAiRouteService } from "./local-ai-route-service.js";
import {
  createLlamaCppRouteService,
  type LlamaCppRoutePort,
  type LlamaCppRouteService,
} from "./llama-cpp-route-service.js";
import { createLlmRouteService, type LlmRoutePort, type LlmRouteService } from "./llm-route-service.js";
import type { MemoryLifecycleService } from "./memory-lifecycle-service.js";
import { MemoryRouteService } from "./memory-route-service.js";
import { McpRouteService, type McpRoutePort } from "./mcp-route-service.js";
import type { ModelComparisonRoutePort } from "./model-comparison-route-service.js";
import { createMediaRouteService, type MediaRoutePort, type MediaRouteService } from "./media-route-service.js";
import { createMeshRouteService, type MeshRoutePort, type MeshRouteService } from "./mesh-route-service.js";
import { createMobileRouteService, type MobileRoutePort, type MobileRouteService } from "./mobile-route-service.js";
import { createNpuRouteService, type NpuRoutePort, type NpuRouteService } from "./npu-route-service.js";
import type { PersonalOpsRouteService } from "./personal-ops-route-service.js";
import type { OpsSavedBoardService } from "./ops-saved-board-service.js";
import type { RuntimeRepairsRuntime } from "./runtime-repair/runtime-repair-composition.js";
import type {
  CommunicationsMailDraftRecovery,
  CommunicationsMailDraftStore,
} from "./communications-dashboard-service.js";
import {
  createOnboardingRouteService,
  type OnboardingRoutePort,
  type OnboardingRouteService,
} from "./onboarding-route-service.js";
import {
  createObsidianRouteService,
  type ObsidianRoutePort,
  type ObsidianRouteService,
} from "./obsidian-route-service.js";
import { OrchestrationRouteService, type OrchestrationRoutePort } from "./orchestration-route-service.js";
import { PromptPacksRouteService, type PromptPacksRoutePort } from "./prompt-packs-route-service.js";
import type { SessionControlRouteService } from "./session-control-route-service.js";
import {
  createRealtimeEventsRouteService,
  type RealtimeEventsRoutePort,
  type RealtimeEventsRouteService,
} from "./realtime-events-route-service.js";
import { ResearchSearchRouteService, type ResearchSearchRoutePort } from "./research-search-broker-service.js";
import {
  RemoteWorkersRouteService,
  type RemoteWorkerOperatorControlDependencies,
  type RemoteWorkerAssignmentStore,
  type RemoteWorkerRegistryStore,
  type RemoteWorkerRuntimeReadStore,
} from "./remote-workers-route-service.js";
import { RuntimeLifecycleRouteService, type RuntimeLifecycleRoutePort } from "./runtime-lifecycle-route-service.js";
import {
  createSessionsListRouteService,
  type SessionsListRoutePort,
  type SessionsListRouteService,
} from "./sessions-list-route-service.js";
import { createSecretsRouteService, type SecretsRoutePort, type SecretsRouteService } from "./secrets-route-service.js";
import {
  createSettingsRouteService,
  type SettingsRoutePort,
  type SettingsRouteService,
} from "./settings-route-service.js";
import {
  createAutonomyControlRouteService,
  type AutonomyControlRoutePort,
  type AutonomyControlRouteService,
} from "./autonomy-control-route-service.js";
import { SkillsRouteService, type SkillsRoutePort } from "./skills-route-service.js";
import { TasksRouteService, type TasksRoutePort } from "./tasks-route-service.js";
import {
  createToolsInvokeRouteService,
  type ToolsInvokeRoutePort,
  type ToolsInvokeRouteService,
} from "./tools-invoke-route-service.js";
import { createToolsRouteService, type ToolsRoutePort, type ToolsRouteService } from "./tools-route-service.js";
import { UpdateScoutRouteService, type UpdateScoutRoutePort } from "./update-scout-service.js";
import { createVoiceRouteService, type VoiceRoutePort, type VoiceRouteService } from "./voice-route-service.js";
import {
  createWorkspacesRouteService,
  type WorkspacesRoutePort,
  type WorkspacesRouteService,
} from "./workspaces-route-service.js";
import type { WorkspacePathBridgeRouteService } from "../routes/workspace-path-bridge.js";
import type { ExternalSourceRouteService } from "./external-source-route-service.js";
import type { MeshCapabilityActivationService } from "./mesh-capability-activation-service.js";
import type { MeshCapabilityInvocationService } from "./mesh-capability-invocation-service.js";
import type { MeshCapabilityPublicationService } from "./mesh-capability-publication-service.js";
import type { EvolutionControlPlaneActor, EvolutionControlPlaneService } from "./evolution-control-plane-service.js";
import type { OpenAICodexDevicePollResponse, OpenAICodexDeviceStartResponse } from "./openai-codex-oauth-service.js";

export interface EvolutionProviderConnectionRouteService {
  submitSecret(input: {
    actor: EvolutionControlPlaneActor;
    planId: string;
    expectedRevision: number;
    actionId: string;
    actionNonce: string;
    apiKey: string;
  }): Promise<ChangePlanRecord>;
  startOAuth(input: {
    actor: EvolutionControlPlaneActor;
    planId: string;
    expectedRevision: number;
    actionId: string;
    actionNonce: string;
  }): Promise<OpenAICodexDeviceStartResponse>;
  pollOAuth(input: {
    actor: EvolutionControlPlaneActor;
    planId: string;
    expectedRevision: number;
    actionId: string;
    actionNonce: string;
    flowId: string;
  }): Promise<OpenAICodexDevicePollResponse>;
  completeOAuth(input: {
    actor: EvolutionControlPlaneActor;
    planId: string;
    expectedRevision: number;
    actionId: string;
    actionNonce: string;
  }): Promise<ChangePlanRecord>;
}
export interface EvolutionChannelConnectionRouteService {
  submitSecrets(input: {
    actor: EvolutionControlPlaneActor;
    planId: string;
    expectedRevision: number;
    actionId: string;
    actionNonce: string;
    values: Readonly<Record<string, string>>;
  }): Promise<ChangePlanRecord>;
}
export interface EvolutionRuntimeConfigurationRouteService {
  submitGatewayAuthCredential(input: {
    actor: EvolutionControlPlaneActor;
    planId: string;
    expectedRevision: number;
    actionId: string;
    actionNonce: string;
    credential: string;
  }): Promise<ChangePlanRecord>;
  submitWebSearchCredential?(input: {
    actor: EvolutionControlPlaneActor;
    planId: string;
    expectedRevision: number;
    actionId: string;
    actionNonce: string;
    apiKey: string;
  }): Promise<ChangePlanRecord>;
}
export type WebSearchCredentialsRouteService = Pick<
  import("./web-search-credential-service.js").WebSearchCredentialService,
  "listStatuses" | "listStatusesAsync" | "status" | "store" | "clear" | "checkFirecrawl"
>;
export interface EvolutionManagedSourceRouteService {
  submitSelection(input: {
    actor: EvolutionControlPlaneActor;
    planId: string;
    expectedRevision: number;
    actionId: string;
    actionNonce: string;
    rootPath: string;
  }): Promise<ChangePlanRecord>;
}
export interface GatewayRouteServices {
  canvasWidgets?: Pick<import("./canvas-widget-service.js").CanvasWidgetService, "document" | "list" | "pin">;
  scripts?: import("./scripts-service.js").ScriptsService;
  a2a: A2ARouteService;
  agents: AgentAreaRouteService;
  assembly: AssemblyRouteService;
  authAdmin: AuthAdminRouteService;
  autonomyControl: AutonomyControlRouteService;
  approvals: ApprovalsRouteService;
  capabilityScope: CapabilityScopeRouteService;
  /** The merged Capabilities app list. Composed by the gateway service over the other owners, so partial hosts omit it. */
  capabilityConnectors?: Pick<CapabilityConnectorsService, "list">;
  /** The Capabilities Tools tab's call counts. Composed by the gateway service from the chat tool run history. */
  capabilityToolUsage?: Pick<CapabilityToolUsageService, "read">;
  /** The Capabilities Skills tab. Composed by the gateway service over the skill, catalog, Skill Hub and approval owners. */
  capabilitySkills?: {
    usage: Pick<CapabilitySkillUsageService, "read">;
    skills: Pick<CapabilitySkillsService, "list" | "detail" | "installs">;
    actions: Pick<
      CapabilitySkillActionsService,
      "setState" | "reactivate" | "checkSource" | "requestStep" | "requestRemoval" | "readRemoval"
    >;
    discover: Pick<CapabilitySkillDiscoverService, "list">;
    /** Applied removals whose moved-aside folder is still in the skills folder, for System › Health. */
    removalCleanup?: { countLeftovers(): Promise<number> };
  };
  /** A person's own tests for a skill. The gateway service closes it, which ends the runs that are going on. */
  capabilitySkillTests?: SkillTestService;
  /**
   * The Capabilities Plugins tab, its install and its uninstall. Composed by the gateway service over the plugin store
   * and each piece's owner; startup awaits `loadToolGroupHolds` before any chat runs.
   */
  capabilityPlugins?: Pick<
    CapabilityPluginsRouteService,
    | "list"
    | "detail"
    | "inspect"
    | "inspection"
    | "namePluginOwnedError"
    | "install"
    | "uninstall"
    | "loadToolGroupHolds"
  >;
  /** The Capabilities Tools tab's tool groups. Composed by the gateway service over the policy probe and the switches. */
  capabilityTools?: Pick<CapabilityToolsService, "list">;
  citadels: CitadelsRouteService;
  compliance: ComplianceRouteService;
  capabilities: CapabilitiesRouteService;
  chatArtifactRenders: ChatArtifactRendersRouteService;
  chatAttachments: ChatAttachmentsRouteService;
  chatCompactionBreakerActions: ChatCompactionRecoveryRoutes;
  chatDelegate: ChatDelegateRouteService;
  chatMessages: ChatMessagesRouteService;
  chatProjects: ChatProjectsRouteService;
  chatSessions: ChatSessionsRouteService;
  chatSupport: ChatSupportRouteService;
  chatAssistantSupport: ChatAssistantSupportRouteService;
  chatTools: ChatToolsRouteService;
  channelSetup: ChannelSetupRouteService;
  comms: CommsRouteService;
  connectors: ConnectorsRouteService;
  costs: CostsRouteService;
  cron: CronRouteService;
  curator: CuratorRouteService;
  dashboard: DashboardRouteService;
  daemon: DaemonRouteService;
  devDiagnostics: DevDiagnosticsRouteService;
  devVerification: DevVerificationRouteService;
  durable: DurableRouteService;
  evidence: EvidenceRouteService;
  evidenceReceipts: EvidenceReceiptsRouteService;
  protectedKeys: ProtectedKeyIssuesRouteService;
  evolution?: EvolutionControlPlaneService;
  evolutionChannelConnection?: EvolutionChannelConnectionRouteService;
  evolutionManagedSource?: EvolutionManagedSourceRouteService;
  evolutionProviderConnection?: EvolutionProviderConnectionRouteService;
  evolutionRuntimeConfiguration?: EvolutionRuntimeConfigurationRouteService;
  webSearchCredentials?: WebSearchCredentialsRouteService;
  externalSources?: ExternalSourceRouteService;
  files: FilesRouteService;
  gatewayEvents: GatewayEventsRouteService;
  health: HealthRouteService;
  hooks: HooksRouteService;
  improvement: ImprovementRouteService;
  inbox: InboxProjectionService;
  integrations: IntegrationRouteService;
  integrationWebhooks: IntegrationWebhookRouteService;
  knowledge: KnowledgeRouteService;
  journeyTimeline?: JourneyTimelineRouteService;
  localAi: LocalAiRouteService;
  llamaCpp: LlamaCppRouteService;
  llm: LlmRouteService;
  memory: MemoryRouteService;
  mcp: McpRouteService;
  modelComparisons: ModelComparisonRoutePort;
  media: MediaRouteService;
  mesh: MeshRouteService;
  /**
   * HX-408: the authenticated mesh capability publication owner. Composed
   * directly from storage by the gateway service (like `externalSources`),
   * so the base composition port does not carry it.
   */
  meshCapabilityPublication?: MeshCapabilityPublicationService;
  /**
   * HX-408 M2: the governed mesh capability activation owner (operator
   * request/revoke routes). Composed directly by the gateway service.
   */
  meshCapabilityActivation?: MeshCapabilityActivationService;
  /**
   * HX-408 M3: the generation-fenced mesh invocation owner (node-facing
   * input/progress/settlement routes). Composed directly by the gateway
   * service over the existing mesh replication transport.
   */
  meshCapabilityInvocation?: MeshCapabilityInvocationService;
  /** Durable mail drafts for the communications routes. Composed from storage; absent in partial test hosts. */
  mailDrafts?: CommunicationsMailDraftStore;
  /** Approval lookup and audit for releasing an interrupted draft. Composed from storage; absent in partial test hosts. */
  mailDraftRecovery?: CommunicationsMailDraftRecovery;
  mobile: MobileRouteService;
  npu: NpuRouteService;
  personalOps: PersonalOpsRouteService;
  opsSavedBoards?: OpsSavedBoardService;
  /** Detect-only Runtime Repair Sweep findings. Absent in partial test hosts. */
  runtimeRepairs?: RuntimeRepairsRuntime;
  onboarding: OnboardingRouteService;
  obsidian: ObsidianRouteService;
  orchestration: OrchestrationRouteService;
  promptPacks: PromptPacksRouteService;
  realtimeEvents: RealtimeEventsRouteService;
  researchSearch: ResearchSearchRouteService;
  remoteWorkers: RemoteWorkersRouteService;
  runtimeLifecycle: RuntimeLifecycleRouteService;
  secrets: SecretsRouteService;
  sessionControl: SessionControlRouteService;
  settings: SettingsRouteService;
  sessionsList: SessionsListRouteService;
  skills: SkillsRouteService;
  tasks: TasksRouteService;
  tools: ToolsRouteService;
  toolsInvoke: ToolsInvokeRouteService;
  updateScout: UpdateScoutRouteService;
  voice: VoiceRouteService;
  workspacePathBridge?: WorkspacePathBridgeRouteService;
  workspaces: WorkspacesRouteService;
}

export interface GatewayRouteServiceDependencies {
  scripts: NonNullable<GatewayRouteServices["scripts"]>;
  a2a: A2ARouteServiceDependencies;
  agents: AgentAreaRouteDependencies;
  assembly: AssemblyRoutePort;
  authAdmin: AuthAdminRoutePort;
  autonomyControl: AutonomyControlRoutePort;
  approvals: ApprovalRuntime;
  capabilityScope: CapabilityScopeRouteServiceDeps;
  citadels: CitadelsRoutePort;
  masonInterpret?: MasonInterpret;
  citadelVault?: CitadelVaultCrypto;
  protectedKeys: ProtectedKeyIssuesDeps;
  compliance: ComplianceExportServiceDeps;
  capabilities: CapabilitiesRoutePort;
  chatArtifactRenders: ChatArtifactRendersRoutePort;
  chatAttachments: ChatAttachmentsRoutePort;
  chatCompactionBreakerActions: ChatCompactionRecoveryRoutes;
  chatDelegate: ChatDelegateRoutePort;
  chatMessages: ChatMessagesRoutePort;
  chatProjects: ChatProjectsRoutePort;
  chatSessions: ChatSessionsRoutePort;
  chatSupport: ChatSupportRouteDependencies;
  chatTools: ChatToolsRoutePort;
  channelSetup: ChannelSetupRoutePort;
  comms: CommsRoutePort;
  connectors: ConnectorsRoutePort;
  costs: CostsRoutePort;
  cron: CronRoutePort;
  curator: CuratorRoutePort;
  dashboard: DashboardRoutePort;
  daemon: DaemonRoutePort;
  devDiagnostics: DevDiagnosticsRoutePort;
  devVerification: DevVerificationRouteDependencies;
  durable: DurableOperatorService;
  evidence: EvidenceRoutePort;
  evidenceReceipts: EvidenceReceiptServiceDeps;
  files: FilesRoutePort;
  gatewayEvents: GatewayEventsRoutePort;
  health: HealthRoutePort;
  hooks: HooksRoutePort;
  improvement: ImprovementRouteDependencies;
  inbox: InboxProjectionDependencies;
  integrations: IntegrationRoutePort;
  integrationWebhooks: IntegrationWebhookRoutePort;
  knowledge: KnowledgeRoutePort;
  localAi: LocalAiRouteService;
  llamaCpp: LlamaCppRoutePort;
  llm: LlmRoutePort;
  memory: MemoryLifecycleService;
  mcp: McpRoutePort;
  modelComparisons: ModelComparisonRoutePort;
  media: MediaRoutePort;
  mesh: MeshRoutePort;
  mobile: MobileRoutePort;
  npu: NpuRoutePort;
  personalOps: PersonalOpsRouteService;
  onboarding: OnboardingRoutePort;
  obsidian: ObsidianRoutePort;
  orchestration: OrchestrationRoutePort;
  promptPacks: PromptPacksRoutePort;
  realtimeEvents: RealtimeEventsRoutePort;
  researchSearch: ResearchSearchRoutePort;
  remoteWorkers: {
    registry: RemoteWorkerRegistryStore;
    assignments: RemoteWorkerAssignmentStore;
    operatorControl: RemoteWorkerOperatorControlDependencies;
    runtimeReads?: RemoteWorkerRuntimeReadStore;
    nativeFiles?: RemoteWorkersRouteService["nativeFiles"];
    nativeRuntime?: RemoteWorkersRouteService["nativeRuntime"];
  };
  runtimeLifecycle: RuntimeLifecycleRoutePort;
  secrets: SecretsRoutePort;
  sessionControl: SessionControlRouteService;
  settings: SettingsRoutePort;
  sessionsList: SessionsListRoutePort;
  skills: SkillsRoutePort;
  tasks: TasksRoutePort;
  tools: ToolsRoutePort;
  toolsInvoke: ToolsInvokeRoutePort;
  updateScout: UpdateScoutRoutePort;
  voice: VoiceRoutePort;
  workspaces: WorkspacesRoutePort;
}

export function createGatewayRouteServices(
  deps: GatewayRouteServiceDependencies,
): Omit<GatewayRouteServices, "chatAssistantSupport"> {
  return {
    scripts: deps.scripts,
    a2a: new A2ARouteService(deps.a2a),
    agents: createAgentAreaRouteService(deps.agents),
    assembly: createAssemblyRouteService(deps.assembly),
    authAdmin: new AuthAdminRouteService(deps.authAdmin),
    autonomyControl: createAutonomyControlRouteService(deps.autonomyControl),
    approvals: new ApprovalsRouteService(deps.approvals),
    capabilityScope: new CapabilityScopeRouteService(deps.capabilityScope),
    citadels: new CitadelsRouteService(deps.citadels, deps.masonInterpret, deps.citadelVault),
    compliance: createComplianceRouteService(deps.compliance),
    capabilities: new CapabilitiesRouteService(deps.capabilities),
    chatArtifactRenders: createChatArtifactRendersRouteService(deps.chatArtifactRenders),
    chatAttachments: createChatAttachmentsRouteService(deps.chatAttachments),
    chatCompactionBreakerActions: deps.chatCompactionBreakerActions,
    chatDelegate: createChatDelegateRouteService(deps.chatDelegate),
    chatMessages: createChatMessagesRouteService(deps.chatMessages),
    chatProjects: createChatProjectsRouteService(deps.chatProjects),
    chatSessions: createChatSessionsRouteService(deps.chatSessions),
    chatSupport: new ChatSupportRouteService(deps.chatSupport),
    chatTools: createChatToolsRouteService(deps.chatTools),
    channelSetup: createChannelSetupRouteService(deps.channelSetup),
    comms: createCommsRouteService(deps.comms),
    connectors: createConnectorsRouteService(deps.connectors),
    costs: createCostsRouteService(deps.costs),
    cron: createCronRouteService(deps.cron),
    curator: new CuratorRouteService(deps.curator),
    dashboard: createDashboardRouteService(deps.dashboard),
    daemon: createDaemonRouteService(deps.daemon),
    devDiagnostics: createDevDiagnosticsRouteService(deps.devDiagnostics),
    devVerification: new DevVerificationRouteService(deps.devVerification),
    durable: new DurableRouteService(deps.durable),
    evidence: createEvidenceRouteService(deps.evidence),
    evidenceReceipts: createEvidenceReceiptsRouteService(deps.evidenceReceipts),
    protectedKeys: createProtectedKeyIssuesService(deps.protectedKeys),
    files: createFilesRouteService(deps.files),
    gatewayEvents: createGatewayEventsRouteService(deps.gatewayEvents),
    health: createHealthRouteService(deps.health),
    hooks: createHooksRouteService(deps.hooks),
    improvement: new ImprovementRouteService(deps.improvement),
    inbox: new InboxProjectionService(deps.inbox),
    integrations: createIntegrationRouteService(deps.integrations),
    integrationWebhooks: createIntegrationWebhookRouteService(deps.integrationWebhooks),
    knowledge: createKnowledgeRouteService(deps.knowledge),
    localAi: deps.localAi,
    llamaCpp: createLlamaCppRouteService(deps.llamaCpp),
    llm: createLlmRouteService(deps.llm),
    memory: new MemoryRouteService(deps.memory),
    mcp: new McpRouteService(deps.mcp),
    modelComparisons: deps.modelComparisons,
    media: createMediaRouteService(deps.media),
    mesh: createMeshRouteService(deps.mesh),
    mobile: createMobileRouteService(deps.mobile),
    npu: createNpuRouteService(deps.npu),
    personalOps: deps.personalOps,
    onboarding: createOnboardingRouteService(deps.onboarding),
    obsidian: createObsidianRouteService(deps.obsidian),
    orchestration: new OrchestrationRouteService(deps.orchestration),
    promptPacks: new PromptPacksRouteService(deps.promptPacks),
    realtimeEvents: createRealtimeEventsRouteService(deps.realtimeEvents),
    researchSearch: new ResearchSearchRouteService(deps.researchSearch),
    remoteWorkers: createRemoteWorkerRouteService(deps.remoteWorkers),
    runtimeLifecycle: new RuntimeLifecycleRouteService(deps.runtimeLifecycle),
    secrets: createSecretsRouteService(deps.secrets),
    sessionControl: deps.sessionControl,
    settings: createSettingsRouteService(deps.settings),
    sessionsList: createSessionsListRouteService(deps.sessionsList),
    skills: new SkillsRouteService(deps.skills),
    tasks: new TasksRouteService(deps.tasks),
    tools: createToolsRouteService(deps.tools),
    toolsInvoke: createToolsInvokeRouteService(deps.toolsInvoke),
    updateScout: new UpdateScoutRouteService(deps.updateScout),
    voice: createVoiceRouteService(deps.voice),
    workspaces: createWorkspacesRouteService(deps.workspaces),
  };
}
import type { ChangePlanRecord } from "@goatcitadel/contracts";
