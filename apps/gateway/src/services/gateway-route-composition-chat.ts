import { readChatModelDefaults } from "./agent-model-runtime.js";
import { composeBackgroundHelperRoutes } from "./chat-background-helpers-service.js";
import { composePlanLimitRetryRoutes } from "./chat-plan-limit-retry-service.js";
import { composeChatArtifactRenderDependencies } from "./gateway-route-composition-artifact-renders.js";
import { composeContextUsageRoutes } from "./chat-context-usage-service.js";
import { composeWorkCoordinationRoutes } from "./chat-work-coordination-service.js";
import { createAssistantReadinessForGateway } from "./assistant-readiness-composition.js";
import { ChatAssistantSupportRouteService } from "./chat-assistant-support-route-service.js";
import { createFollowThroughForGateway } from "./follow-through-composition.js";
import {
  createChatLearningReceiptForGateway,
  createLearnedSkillChatForGateway,
} from "./chat-learning-receipt-composition.js";
import { createChatContinuationForGateway } from "./chat-continuation-composition.js";
import { createFollowThroughSetupForGateway } from "./follow-through-setup-composition.js";
import fs from "node:fs/promises";
import path from "node:path";
import { CHAT_ROUTED_CONTEXT_TOOL_NAMES, ConflictError, NotFoundError } from "@goatcitadel/contracts";
import { assertWritePathInJail } from "@goatcitadel/policy-engine";
import { createAgentSharingForGateway, createAgentTestsForGateway } from "./agent-test-composition.js";
import { createAgentsRoutePort } from "./agents-route-service.js";
import * as chatAttachmentService from "./chat-attachment-service.js";
import * as chatCommandService from "./chat-command-service.js";
import * as chatGeneratedArtifactService from "./chat-generated-artifact-service.js";
import * as chatHistoryService from "./chat-history-service.js";
import { logger } from "@goatcitadel/gateway-core";

/** Critique turns dispatched from the artifact route, tracked until each settles. */
const artifactCritiqueTasks = new Set<Promise<unknown>>();
const artifactCritiqueLog = logger.child("html-artifact-critique");
import * as chatMessageRouteRuntime from "./chat-message-route-runtime.js";
import * as chatMessagingService from "./chat-messaging-service.js";
import * as chatSessionService from "./chat-session-service.js";
import { inspectAdmittedChatRoutedContext, inspectAdmittedChatWorkPassport } from "./chat-routed-context-inspection.js";
import { assertCallerPolicyScopeBound } from "./chat-policy-scope-service.js";
import {
  buildWorkspaceExplorerReport,
  isReadOnlyWorkspaceExplorerRun,
  READ_ONLY_EXPLORER_WORKFLOW_TEMPLATE,
} from "./chat-delegation-service.js";
import {
  handleChatGoalClearRequest,
  handleChatGoalSetRequest,
  handleChatGoalStatusRequest,
  handleChatSteerRequest,
} from "./chat-steer-route.js";
import * as chatThreadKnowledgeService from "./chat-thread-knowledge-service.js";
import * as chatToolArtifactService from "./chat-tool-artifact-service.js";
import * as chatWorkbenchService from "./chat-workbench-service.js";
import { DocumentEditingService } from "./document-editing-service.js";
import { createManagedProjectFileOperator } from "./chat-managed-project-files.js";
import { createManagedProjectPublisher } from "./managed-project-file-publisher.js";
import { resolveProjectRootForToolContext } from "./tool-path-resolution.js";
import { createWorkflowSkillCaptureForGateway } from "./workflow-skill-capture-composition.js";
import { resolveEffectiveRuntimeScopeFromStorage } from "./effective-runtime-scope-service.js";
import { createSessionControlRouteService } from "./session-control-route-service.js";
import { getSessionControlRuntimeOwner } from "./session-control-runtime-owner.js";
import type { GatewayRouteServiceDependencies } from "./gateway-route-services.js";
import type { ChatStreamMutationLifecycle } from "./chat-turn-types.js";
import type { GatewayRouteCompositionPort, RouteDependencyDomain } from "./gateway-route-composition-port.js";
import { createChatThreadKnowledgeDependenciesForGateway } from "./gateway-route-composition-shared.js";

export function composeChatAssistantSupport(gateway: GatewayRouteCompositionPort): ChatAssistantSupportRouteService {
  const { goalRuns, learnedFacts, setupPlans } = gateway.chatAssistant;
  return new ChatAssistantSupportRouteService({
    assistantReadiness: createAssistantReadinessForGateway(gateway),
    followThrough: createFollowThroughForGateway(gateway),
    learningReceipt: createChatLearningReceiptForGateway(gateway),
    learnedSkills: createLearnedSkillChatForGateway(gateway),
    goalRuns: goalRuns.service,
    learnedFacts,
    continuations: createChatContinuationForGateway(gateway, setupPlans),
    followThroughSetup: createFollowThroughSetupForGateway(gateway),
  });
}

export function composeChatRouteDependencies(
  gateway: GatewayRouteCompositionPort,
): RouteDependencyDomain<
  | "agents"
  | "chatArtifactRenders"
  | "chatAttachments"
  | "chatCompactionBreakerActions"
  | "chatDelegate"
  | "chatMessages"
  | "chatProjects"
  | "sessionControl"
  | "chatSessions"
  | "chatSupport"
  | "chatTools"
> {
  const { storage, config, chatCompactionBreakerActionService, chatSessionStatusService, llmService } = gateway;
  const agents = createAgentsRoutePort({
    storage,
    normalizeWorkspaceId: (workspaceId) => gateway.normalizeWorkspaceId(workspaceId),
    getSession: (sessionId) => gateway.getSession(sessionId),
    getChatSessionPrefs: (sessionId) => gateway.getChatSessionPrefs(sessionId),
    createChatSessionSpecialistCandidate: (sessionId, input) =>
      gateway.createChatSessionSpecialistCandidate(sessionId, input),
    publishRealtime: (eventType, source, payload) => gateway.publishRealtime(eventType, source, payload ?? {}),
    requireTypedRunVariables: () => gateway.requireFeatureEnabled("typedRunVariablesV1Enabled"),
    readAgentPreviewSources: async () => ({
      loadableSkillIds: (await gateway.capabilitySystemService.listCatalog("callable")).flatMap(
        (entry) => entry.skillId ?? [],
      ),
      llm: llmService,
    }),
  });
  const chatAttachmentHost: chatAttachmentService.ChatAttachmentHost = {
    config: gateway.config,
    storage,
    getSession: (sessionId) => gateway.getSession(sessionId),
    normalizeWorkspaceId: (workspaceId) => gateway.normalizeWorkspaceId(workspaceId),
    publishRealtime: (eventType, source, payload) => gateway.publishRealtime(eventType, source, payload),
    createMediaJob: (input) => gateway.mediaVoiceService.createMediaJob(input),
  };
  const ChatSessionDependencies: chatSessionService.ChatSessionDependencies = {
    storage,
    operatorSummaryCache: gateway.operatorSummaryCache,
    hooksService: gateway.hooksService,
    normalizeWorkspaceId: (workspaceId) => gateway.normalizeWorkspaceId(workspaceId),
    ensureChatSessionRuntimeGrants: (sessionId) => gateway.ensureChatSessionRuntimeGrants(sessionId),
    requireChatSession: async (sessionId) => gateway.requireChatSession(sessionId),
    getSession: (sessionId) => gateway.getSession(sessionId),
    publishRealtime: async (eventType, source, payload) => {
      await gateway.publishRealtime(eventType, source, payload);
    },
    clearChatTurnWriteLease: (sessionId) => gateway.clearChatTurnWriteLease(sessionId),
    removeChatSessionStoredFile: async (storageRelPath) => {
      const normalized = storageRelPath.trim();
      if (!normalized) {
        return;
      }
      const fullPath = resolvePortablePath(gateway.config.rootDir, gateway.config.assistant.workspaceDir, normalized);
      assertWritePathInJail(fullPath, gateway.config.toolPolicy.sandbox.writeJailRoots);
      await fs.rm(fullPath, { force: true });
    },
    copyChatSessionStoredFile: async (storageRelPath, copyId) => {
      const normalized = storageRelPath.trim().replaceAll("\\", "/");
      if (!normalized) {
        throw new Error("Attachment storage path is empty.");
      }
      const sourcePath = resolvePortablePath(gateway.config.rootDir, gateway.config.assistant.workspaceDir, normalized);
      const destinationRelPath = path.posix.join(
        path.posix.dirname(normalized),
        "forks",
        `${copyId}-${path.posix.basename(normalized)}`,
      );
      const destinationPath = resolvePortablePath(
        gateway.config.rootDir,
        gateway.config.assistant.workspaceDir,
        destinationRelPath,
      );
      assertWritePathInJail(destinationPath, gateway.config.toolPolicy.sandbox.writeJailRoots);
      await fs.mkdir(path.dirname(destinationPath), { recursive: true });
      await fs.copyFile(sourcePath, destinationPath);
      return destinationRelPath;
    },
    getChatSessionModelDefaults: () => readChatModelDefaults(llmService),
    llmService,
    ensureChatSessionModelDefaults: (sessionId, prefs) => gateway.ensureChatSessionModelDefaults(sessionId, prefs),
    hydrateChatPrefsWithAutonomy: (sessionId, prefs) => gateway.hydrateChatPrefsWithAutonomy(sessionId, prefs),
    patchSessionAutonomyPrefs: (sessionId, patch) => gateway.patchSessionAutonomyPrefs(sessionId, patch),
  };
  const ChatMessagingDependencies: chatMessagingService.ChatMessagingDeps = {
    ...ChatSessionDependencies,
    listChatSessions: (query) => chatSessionService.listChatSessions(ChatSessionDependencies, query),
  };
  const ChatGeneratedArtifactDependencies: chatGeneratedArtifactService.ChatGeneratedArtifactDependencies = {
    storage,
    requireChatSession: async (sessionId) => await gateway.requireChatSession(sessionId),
  };
  let documentEditing: DocumentEditingService | undefined;
  const getDocumentEditing = (): DocumentEditingService => {
    documentEditing ??= new DocumentEditingService({
      storage,
      requireChatSession: async (sessionId) => await gateway.requireChatSession(sessionId),
    });
    return documentEditing;
  };
  const ChatWorkbenchDependencies: chatWorkbenchService.ChatWorkbenchDependencies = {
    config: gateway.config,
    storage,
    requireChatSession: async (sessionId) => await gateway.requireChatSession(sessionId),
    listCodeModeRuns: (options) => gateway.capabilitySystemService.listCodeModeRuns(options),
    publishRealtime: (channel, topic, payload, options) => gateway.publishRealtime(channel, topic, payload, options),
  };
  const chatMessageRouteRuntimeHost = gateway.chatMessageRouteRuntimeHost;
  const chatHistoryHost: chatHistoryService.ChatHistoryServiceDependencies = {
    storage,
    ensureChatMessageProjection: (sessionId) => gateway.ensureChatMessageProjection(sessionId),
  };
  const ChatThreadKnowledgeDependencies = createChatThreadKnowledgeDependenciesForGateway(gateway);
  const chatAttachments: GatewayRouteServiceDependencies["chatAttachments"] = {
    getChatAttachment: (attachmentId) => chatAttachmentService.getChatAttachment(chatAttachmentHost, attachmentId),
    readChatAttachmentContent: (
      attachmentId: string,
      options?: Parameters<typeof chatAttachmentService.readChatAttachmentContent>[2],
    ) => chatAttachmentService.readChatAttachmentContent(chatAttachmentHost, attachmentId, options),
    uploadChatAttachment: (input) => chatAttachmentService.uploadChatAttachment(chatAttachmentHost, input),
  };
  const chatArtifactRenders = composeChatArtifactRenderDependencies(
    gateway,
    ChatGeneratedArtifactDependencies,
    chatAttachmentHost,
    artifactCritiqueTasks,
    artifactCritiqueLog,
  );
  const chatAutoApprovalEnabled = chatSessionService.isChatAutoApprovalEnabled(storage);
  const managedFiles = createManagedProjectFileOperator({
    storage,
    chatAutoApprovalEnabled,
    publisher: createManagedProjectPublisher(() => config.toolPolicy.sandbox),
    resolvePublishRoot: (projectWorkspacePath) =>
      resolveProjectRootForToolContext({
        workspaceRoot: path.resolve(config.rootDir, config.assistant.workspaceDir),
        repoRoot: config.rootDir,
        projectWorkspacePath,
      }),
    checkPolicy: async (sessionId, scope, actorId, toolName, args) => {
      const { citadelId } = await resolveChatRuntimeScope(gateway, { sessionId, ...scope });
      await storage.citadels.getAccessSnapshot(citadelId);
      const policyContext = await gateway.resolveToolPolicyContext({
        sessionId,
        workspaceId: scope.workspaceId,
        operatorId: actorId,
        authActorId: actorId,
        surface: "chat",
      });
      const decision = await gateway.policyEngine.inspectAccess({
        sessionId,
        workspaceId: scope.workspaceId,
        citadelId,
        agentId: "operator",
        toolName,
        args,
        policyContext,
      });
      // These explicit operator actions do not spend agent-scoped grants or
      // satisfy a Ward that requires a separate approval or output redaction.
      if (
        !decision.allowed ||
        decision.matchedGrantId ||
        decision.wardEffect === "require_approval" ||
        decision.wardEffect === "require_dry_run" ||
        decision.wardEffect === "redact"
      ) {
        throw new ConflictError({ message: "Current policy does not allow this managed file operation." });
      }
    },
  });
  const chatSessions: GatewayRouteServiceDependencies["chatSessions"] = {
    listManagedProjectFiles: managedFiles.list,
    downloadManagedProjectFile: managedFiles.download,
    restoreManagedProjectFile: managedFiles.restore,
    publishManagedProjectFile: managedFiles.publish,
    getChatApprovalMode: (sessionId) =>
      chatSessionService.getChatApprovalMode(
        {
          storage,
          chatAutoApprovalEnabled,
        },
        sessionId,
      ),
    updateChatApprovalMode: (sessionId, input) =>
      chatSessionService.updateChatApprovalMode(
        {
          storage,
          chatAutoApprovalEnabled,
        },
        sessionId,
        input,
      ),
    archiveChatSession: (sessionId, expectedRevision) =>
      chatSessionService.archiveChatSession(ChatSessionDependencies, sessionId, expectedRevision),
    archiveChatSessionsBulk: async (input) => {
      const { citadelId, ...sessionInput } = input ?? {};
      const scope = await resolveChatRuntimeScope(gateway, {
        citadelId,
        workspaceId: sessionInput.workspaceId,
      });
      return chatSessionService.archiveChatSessionsBulk(ChatSessionDependencies, {
        ...sessionInput,
        workspaceId: scope.workspaceId,
      });
    },
    applyChatSessionWorkbenchPatch: (sessionId, input) =>
      chatWorkbenchService.applyChatSessionWorkbenchPatch(ChatWorkbenchDependencies, sessionId, input),
    assignChatSessionProject: (sessionId, projectId, expectedRevision) =>
      chatSessionService.assignChatSessionProject(ChatSessionDependencies, sessionId, projectId, expectedRevision),
    attachChatThreadKnowledgeAttachment: (sessionId, input) =>
      chatThreadKnowledgeService.attachChatThreadKnowledgeAttachment(ChatThreadKnowledgeDependencies, sessionId, input),
    createChatGeneratedArtifactFromTurn: (input) =>
      chatGeneratedArtifactService.createChatGeneratedArtifactFromTurn(ChatGeneratedArtifactDependencies, input),
    createChatGeneratedArtifactVersion: async (artifactId, input) => {
      await gateway.requireFeatureEnabled("documentEditingV1Enabled");
      return getDocumentEditing().createArtifactVersion(artifactId, input);
    },
    createDocumentPatchProposal: async (input, actorId) => {
      await gateway.requireFeatureEnabled("documentEditingV1Enabled");
      return getDocumentEditing().createProposal(input, actorId);
    },
    createAssistantDocumentPatchProposal: async (input, binding) => {
      await gateway.requireFeatureEnabled("documentEditingV1Enabled");
      return getDocumentEditing().createAssistantProposal(input, binding);
    },
    applyDocumentPatchProposal: async (proposalId, workspaceId, actorId) => {
      await gateway.requireFeatureEnabled("documentEditingV1Enabled");
      return getDocumentEditing().applyProposal(proposalId, workspaceId, actorId);
    },
    createChatSideChat: (sessionId, input) =>
      chatSessionService.createChatSideChat(ChatSessionDependencies, sessionId, input),
    createChatTimer: async (sessionId, input, actorId, attempt?: { key: string; replayOnly: boolean }) => {
      if (!(await gateway.isFeatureEnabled("chatTimersV1Enabled"))) {
        throw new NotFoundError({ entity: "Chat timer", id: sessionId });
      }
      return gateway.chatTimerService.create(sessionId, input, actorId, attempt);
    },
    createChatSession: async (input) => {
      const { citadelId, ...sessionInput } = input ?? {};
      const scope = await resolveChatRuntimeScope(gateway, {
        citadelId,
        workspaceId: sessionInput.workspaceId,
        projectId: sessionInput.projectId,
      });
      return chatSessionService.createChatSession(ChatSessionDependencies, {
        ...sessionInput,
        workspaceId: scope.workspaceId,
      });
    },
    forkChatSessionFromTurn: async (sessionId, turnId, input, actorId) => {
      if (!(await gateway.isFeatureEnabled("conversationForksV1Enabled"))) {
        throw new NotFoundError({ entity: "Chat session fork", id: turnId });
      }
      return chatSessionService.forkChatSessionFromTurn(ChatSessionDependencies, sessionId, turnId, input, actorId);
    },
    createChatSessionWorkbenchWorktree: (sessionId, input) =>
      chatWorkbenchService.createChatSessionWorkbenchWorktree(ChatWorkbenchDependencies, sessionId, input),
    deleteChatSession: (sessionId, expectedRevision) =>
      chatSessionService.deleteChatSession(ChatSessionDependencies, sessionId, expectedRevision),
    exportChatSessionWorkbenchPatch: (sessionId) =>
      chatWorkbenchService.exportChatSessionWorkbenchPatch(ChatWorkbenchDependencies, sessionId),
    getChatGeneratedArtifact: async (artifactId, options) => {
      const scope = await resolveChatRuntimeScope(gateway, {
        citadelId: options?.citadelId,
        workspaceId: options?.workspaceId,
      });
      return chatGeneratedArtifactService.getChatGeneratedArtifact(ChatGeneratedArtifactDependencies, artifactId, {
        workspaceId: scope.workspaceId,
      });
    },
    getChatSessionBinding: (sessionId) => chatSessionService.getChatSessionBinding(ChatSessionDependencies, sessionId),
    ...composeContextUsageRoutes(chatSessionStatusService, chatCompactionBreakerActionService),
    ...composeWorkCoordinationRoutes(storage),
    getChatSessionStatus: async (sessionId) => {
      if (!(await gateway.isFeatureEnabled("chatSessionStatusV1Enabled"))) {
        throw new NotFoundError({ entity: "Chat session status", id: sessionId });
      }
      return chatSessionStatusService.getOperatorStatus(sessionId);
    },
    getChatSessionWorkbench: (sessionId, options) =>
      chatWorkbenchService.getChatSessionWorkbench(ChatWorkbenchDependencies, sessionId, options),
    getChatSessionWorkbenchDiff: (sessionId) =>
      chatWorkbenchService.getChatSessionWorkbenchDiff(ChatWorkbenchDependencies, sessionId),
    getChatSessionWorkbenchFile: (sessionId, relativePath, options) =>
      chatWorkbenchService.getChatSessionWorkbenchFile(ChatWorkbenchDependencies, sessionId, relativePath, options),
    getChatSessionWorkbenchFileDiff: (sessionId, relativePath) =>
      chatWorkbenchService.getChatSessionWorkbenchFileDiff(ChatWorkbenchDependencies, sessionId, relativePath),
    getChatSessionWorkbenchOutput: (sessionId) =>
      chatWorkbenchService.getChatSessionWorkbenchOutput(ChatWorkbenchDependencies, sessionId),
    getChatSessionWorkbenchTree: (sessionId, options) =>
      chatWorkbenchService.getChatSessionWorkbenchTree(ChatWorkbenchDependencies, sessionId, options),
    getChatSideChat: (sessionId) => chatSessionService.getChatSideChat(ChatSessionDependencies, sessionId),
    listChatGeneratedArtifacts: async (input) => {
      const { citadelId, ...artifactInput } = input ?? {};
      const scope = await resolveChatRuntimeScope(gateway, {
        citadelId,
        sessionId: artifactInput.sessionId,
        workspaceId: artifactInput.workspaceId,
        projectId: artifactInput.projectId,
      });
      return chatGeneratedArtifactService.listChatGeneratedArtifacts(ChatGeneratedArtifactDependencies, {
        ...artifactInput,
        workspaceId: scope.workspaceId,
      });
    },
    getDocumentPatchProposal: async (proposalId, workspaceId) => {
      await gateway.requireFeatureEnabled("documentEditingV1Enabled");
      return getDocumentEditing().getProposal(proposalId, workspaceId);
    },
    listDocumentPatchProposals: async (input) => {
      await gateway.requireFeatureEnabled("documentEditingV1Enabled");
      return getDocumentEditing().listProposals(input);
    },
    listChatMessaging: async (input) => {
      const scope = await resolveChatRuntimeScope(gateway, { workspaceId: input.workspaceId });
      return chatMessagingService.listChatMessaging(ChatMessagingDependencies, {
        workspaceId: scope.workspaceId,
        actor: input.actor,
      });
    },
    listChatSessions: async (query) => {
      const { citadelId, ...sessionQuery } = query ?? {};
      const scope = await resolveChatRuntimeScope(gateway, {
        citadelId,
        workspaceId: sessionQuery.workspaceId,
        projectId: sessionQuery.projectId,
      });
      return chatSessionService.listChatSessions(ChatSessionDependencies, {
        ...sessionQuery,
        workspaceId: scope.workspaceId,
        // Same gate as the session status route: turn activity is session status, read once per list.
        // The flag read is async: an un-awaited Promise is never `true`, so activity would never be returned.
        includeActivity:
          sessionQuery.includeActivity === true && (await gateway.isFeatureEnabled("chatSessionStatusV1Enabled")),
      });
    },
    listChatTimers: async (sessionId) => {
      if (!(await gateway.isFeatureEnabled("chatTimersV1Enabled"))) {
        throw new NotFoundError({ entity: "Chat timer", id: sessionId });
      }
      return gateway.chatTimerService.list(sessionId);
    },
    listChatThreadKnowledgeAttachments: (sessionId) =>
      chatThreadKnowledgeService.listChatThreadKnowledgeAttachments(ChatThreadKnowledgeDependencies, sessionId),
    listRecentCrossProjectSessions: async (input) => {
      const { citadelId, ...sessionInput } = input;
      const scope = await resolveChatRuntimeScope(gateway, {
        citadelId,
        workspaceId: sessionInput.workspaceId,
      });
      return chatSessionService.listRecentCrossProjectSessions(ChatSessionDependencies, {
        ...sessionInput,
        workspaceId: scope.workspaceId,
      });
    },
    // The read route names only the session; its workspace is the one its canonical metadata records.
    markChatSessionRead: (input) => chatMessagingService.markChatSessionRead(ChatMessagingDependencies, input),
    pinChatSession: (sessionId, expectedRevision) =>
      chatSessionService.pinChatSession(ChatSessionDependencies, sessionId, expectedRevision),
    removeChatThreadKnowledgeAttachment: (sessionId, attachmentId) =>
      chatThreadKnowledgeService.removeChatThreadKnowledgeAttachment(
        ChatThreadKnowledgeDependencies,
        sessionId,
        attachmentId,
      ),
    rejectDocumentPatchProposal: async (proposalId, workspaceId, actorId) => {
      await gateway.requireFeatureEnabled("documentEditingV1Enabled");
      return getDocumentEditing().rejectProposal(proposalId, workspaceId, actorId);
    },
    restoreChatSession: (sessionId, expectedRevision) =>
      chatSessionService.restoreChatSession(ChatSessionDependencies, sessionId, expectedRevision),
    revertChatSessionWorkbenchChanges: (sessionId, input) =>
      chatWorkbenchService.revertChatSessionWorkbenchChanges(ChatWorkbenchDependencies, sessionId, input),
    revertChatSessionWorkbenchFile: (sessionId, input) =>
      chatWorkbenchService.revertChatSessionWorkbenchFile(ChatWorkbenchDependencies, sessionId, input),
    runChatSessionWorkbenchCommand: (sessionId, input) =>
      chatWorkbenchService.runChatSessionWorkbenchCommand(ChatWorkbenchDependencies, sessionId, input),
    previewChatSessionWorkbenchFileOperation: (sessionId, input) =>
      chatWorkbenchService.previewChatSessionWorkbenchFileOperation(ChatWorkbenchDependencies, sessionId, input),
    runChatSessionWorkbenchFileOperation: (sessionId, input) =>
      chatWorkbenchService.runChatSessionWorkbenchFileOperation(ChatWorkbenchDependencies, sessionId, input),
    saveChatSessionWorkbenchFile: (sessionId, input) =>
      chatWorkbenchService.saveChatSessionWorkbenchFile(ChatWorkbenchDependencies, sessionId, input),
    searchChatSessions: async (input) => {
      const { citadelId, ...searchInput } = input;
      const scope = await resolveChatRuntimeScope(gateway, {
        citadelId,
        workspaceId: searchInput.workspaceId,
      });
      return chatSessionService.searchChatSessions(ChatSessionDependencies, {
        ...searchInput,
        workspaceId: scope.workspaceId,
        // The same gate as the sessions list: turn activity is session status.
        includeActivity:
          searchInput.includeActivity === true && (await gateway.isFeatureEnabled("chatSessionStatusV1Enabled")),
      });
    },
    setChatSessionBinding: (input) => chatSessionService.setChatSessionBinding(ChatSessionDependencies, input),
    unpinChatSession: (sessionId, expectedRevision) =>
      chatSessionService.unpinChatSession(ChatSessionDependencies, sessionId, expectedRevision),
    updateChatSession: (sessionId, input, expectedRevision) =>
      chatSessionService.updateChatSession(ChatSessionDependencies, sessionId, input, expectedRevision),
    cancelChatTimer: async (sessionId, timerId, expectedRevision) => {
      if (!(await gateway.isFeatureEnabled("chatTimersV1Enabled"))) {
        throw new NotFoundError({ entity: "Chat timer", id: timerId });
      }
      return gateway.chatTimerService.cancel(sessionId, timerId, expectedRevision);
    },
    ...composePlanLimitRetryRoutes(gateway.chatTimerService),
  };
  const chatDelegate: GatewayRouteServiceDependencies["chatDelegate"] = {
    acceptChatDelegation: (sessionId, input) => gateway.acceptChatDelegation(sessionId, input),
    getChatDelegationRun: async (sessionId, runId) => {
      await gateway.storage.chatDelegationRuns.reconcileSupersededRunningRunsForSession?.(sessionId);
      let run = await gateway.storage.chatDelegationRuns.get(runId);
      if (run.sessionId !== sessionId) {
        throw new NotFoundError(`Delegation run ${runId} not found for session ${sessionId}`);
      }
      if (isReadOnlyWorkspaceExplorerRun(run)) {
        await gateway.reconcilePersistedWorkspaceExplorer({
          sessionId,
          delegationRunId: run.runId,
        });
        run = await gateway.storage.chatDelegationRuns.get(runId);
      }
      const steps = await gateway.storage.chatDelegationSteps.listByRun(runId);
      return {
        run,
        steps,
        ...(isReadOnlyWorkspaceExplorerRun(run) ? { explorer: buildWorkspaceExplorerReport(run, steps) } : {}),
      };
    },
    getLatestChatWorkspaceExplorer: async (sessionId) => {
      await gateway.storage.chatDelegationRuns.reconcileSupersededRunningRunsForSession?.(sessionId);
      let run = await gateway.storage.chatDelegationRuns.findLatestBySessionAndWorkflowTemplate(
        sessionId,
        READ_ONLY_EXPLORER_WORKFLOW_TEMPLATE,
      );
      if (!run) return {};
      await gateway.reconcilePersistedWorkspaceExplorer({
        sessionId,
        delegationRunId: run.runId,
      });
      run = await gateway.storage.chatDelegationRuns.get(run.runId);
      const steps = await gateway.storage.chatDelegationSteps.listByRun(run.runId);
      return {
        item: {
          run,
          steps,
          explorer: buildWorkspaceExplorerReport(run, steps),
        },
      };
    },
    listChatDelegatedScopeCandidates: (input) => gateway.listChatDelegatedScopeCandidates(input),
    requestChatDelegatedScopeExpansion: (input) => gateway.requestChatDelegatedScopeExpansion(input),
    runChatDelegation: (sessionId, input) => gateway.runChatDelegation(sessionId, input),
    runChatDelegationStream: (sessionId, input, options) => gateway.runChatDelegationStream(sessionId, input, options),
    suggestChatDelegation: (sessionId, input) => gateway.suggestChatDelegation(sessionId, input),
    ...composeBackgroundHelperRoutes(gateway.chatBackgroundHelpers),
  };
  const chatTools: GatewayRouteServiceDependencies["chatTools"] = {
    getChatToolArtifactContent: (artifactId, options) =>
      chatToolArtifactService.getChatToolArtifactContent(gateway, artifactId, options),
    listChatPendingApprovals: (sessionId) => gateway.capabilitySystemService.listChatPendingApprovals(sessionId),
    resolveChatToolApproval: (sessionId, approvalId, decision, options) =>
      gateway.approvalRuntime.resolveChatToolApproval(sessionId, approvalId, decision, options),
  };
  const skillCapture = createWorkflowSkillCaptureForGateway(gateway);
  const chatMessages: GatewayRouteServiceDependencies["chatMessages"] = {
    prepareWorkflowSkillCapture: (sessionId, input, actor) => skillCapture.prepare(sessionId, input, actor),
    stageWorkflowSkillCapture: (sessionId, input, actor) => skillCapture.stage(sessionId, input, actor),
    agentSendChatMessage: async (
      sessionId,
      input,
      authenticatedOperator,
      externalCompanion,
      mutationLifecycle?: ChatStreamMutationLifecycle,
    ) =>
      await gateway.chatTurnRuntime.agentSendChatMessage(
        sessionId,
        await gateway.resolveChatRunVariableInput(sessionId, input),
        authenticatedOperator || externalCompanion || mutationLifecycle
          ? {
              ...(mutationLifecycle ? { mutationLifecycle } : {}),
              ...(authenticatedOperator ? { authenticatedOperator } : {}),
              ...(externalCompanion ? { externalCompanion } : {}),
            }
          : undefined,
      ),
    agentSendChatMessageStream: async function* (
      sessionId,
      input,
      signal?: AbortSignal,
      mutationLifecycle?: ChatStreamMutationLifecycle,
      authenticatedOperator?,
      externalCompanion?,
    ) {
      yield* gateway.chatTurnRuntime.agentSendChatMessageStream(
        sessionId,
        await gateway.resolveChatRunVariableInput(sessionId, input),
        {
          abortSignal: signal,
          ...(mutationLifecycle ? { mutationLifecycle } : {}),
          ...(authenticatedOperator ? { authenticatedOperator } : {}),
          ...(externalCompanion ? { externalCompanion } : {}),
        },
      );
    },
    answerChatUserInputPrompt: (sessionId, turnId, promptId, input, responder) =>
      chatMessageRouteRuntime.answerChatUserInputPrompt(
        chatMessageRouteRuntimeHost,
        sessionId,
        turnId,
        promptId,
        input,
        responder,
      ),
    cancelChatTurn: (sessionId, turnId, cancelledBy) =>
      gateway.chatTurnRuntime.cancelChatTurn(sessionId, turnId, cancelledBy),
    editChatTurn: (sessionId, turnId, input, authenticatedOperator) =>
      gateway.chatTurnRuntime.editChatTurn(
        sessionId,
        turnId,
        input,
        authenticatedOperator ? { authenticatedOperator } : undefined,
      ),
    editChatTurnStream: (
      sessionId,
      turnId,
      input,
      signal?: AbortSignal,
      mutationLifecycle?: ChatStreamMutationLifecycle,
      authenticatedOperator?,
    ) =>
      gateway.chatTurnRuntime.editChatTurnStream(sessionId, turnId, input, {
        abortSignal: signal,
        ...(mutationLifecycle ? { mutationLifecycle } : {}),
        ...(authenticatedOperator ? { authenticatedOperator } : {}),
      }),
    getChatThread: (sessionId, options) =>
      chatMessageRouteRuntime.getChatThread(chatMessageRouteRuntimeHost, sessionId, options),
    getChatTurnRoutedContext: (
      sessionId: string,
      turnId: string,
      options?: { workspaceId?: string; operatorId?: string },
    ) => inspectAdmittedChatRoutedContext(gateway, sessionId, turnId, options),
    getChatTurnWorkPassport: (sessionId: string, turnId: string, options?: { workspaceId?: string }) =>
      inspectAdmittedChatWorkPassport(gateway, sessionId, turnId, options),
    getChatTurnCapabilityProfile: (
      sessionId: string,
      turnId: string,
      options?: { workspaceId?: string; operatorId?: string },
    ) => {
      return (async () => {
        const trace = await gateway.storage.chatTurnTraces.get(turnId);
        if (trace.sessionId !== sessionId) {
          throw new NotFoundError({ entity: "Chat turn", id: turnId });
        }
        const sessionMeta = await gateway.storage.chatSessionMeta.get(sessionId);
        if (!sessionMeta) {
          throw new NotFoundError({ entity: "Chat session", id: sessionId });
        }
        const workspaceId = gateway.normalizeWorkspaceId(sessionMeta.workspaceId);
        if (options?.workspaceId && gateway.normalizeWorkspaceId(options.workspaceId) !== workspaceId) {
          throw new NotFoundError({ entity: "Chat turn capability profile", id: turnId });
        }
        // Authorize against narrow indexed columns before loading profile_json,
        // which contains full provider definitions and source provenance.
        const scope = await gateway.storage.chatTurnCapabilityProfiles.findScopeByTurn(turnId);
        if (!scope) {
          return { state: "legacy_missing" as const };
        }
        if (
          scope.turnId !== turnId ||
          scope.sessionId !== sessionId ||
          scope.workspaceId !== workspaceId ||
          (trace.capabilityProfileId !== undefined && trace.capabilityProfileId !== scope.profileId) ||
          (trace.capabilityProfileHash !== undefined && trace.capabilityProfileHash !== scope.profileHash)
        ) {
          throw new NotFoundError({ entity: "Chat turn capability profile", id: turnId });
        }
        const actorId = options?.operatorId?.trim();
        const boundActorIds = [scope.operatorId, scope.authActorId].filter((value): value is string => Boolean(value));
        if (boundActorIds.length > 0 && (!actorId || !boundActorIds.includes(actorId))) {
          throw new NotFoundError({ entity: "Chat turn capability profile", id: turnId });
        }
        const envelope = await gateway.storage.chatTurnCapabilityProfiles.inspectByTurn(turnId);
        if (envelope.state !== "available" || !envelope.profile) {
          return envelope;
        }
        const profile = envelope.profile;
        if (
          profile.profileId !== scope.profileId ||
          profile.hashes.profileHash !== scope.profileHash ||
          profile.identity.turnId !== scope.turnId ||
          profile.identity.sessionId !== scope.sessionId ||
          profile.identity.workspaceId !== scope.workspaceId
        ) {
          throw new NotFoundError({ entity: "Chat turn capability profile", id: turnId });
        }
        const snapshot = await gateway.storage.routedContextSnapshots.findByTurn(turnId);
        if (!snapshot) {
          return envelope;
        }
        if (
          snapshot.turnId !== turnId ||
          snapshot.sessionId !== sessionId ||
          snapshot.workspaceId !== workspaceId ||
          snapshot.capabilityProfileId !== profile.profileId ||
          snapshot.capabilityProfileHash !== profile.hashes.profileHash
        ) {
          throw new NotFoundError({ entity: "Chat routed context snapshot", id: turnId });
        }
        const traceBinding = trace.routing.routedContext;
        if (
          !traceBinding ||
          traceBinding.snapshotId !== snapshot.snapshotId ||
          traceBinding.snapshotHash !== snapshot.snapshotHash ||
          traceBinding.sourceRequestHash !== snapshot.sourceRequestHash ||
          traceBinding.contentHash !== snapshot.contentHash
        ) {
          throw new NotFoundError({ entity: "Chat routed context snapshot", id: turnId });
        }
        const routedContext = await gateway.storage.routedContextSnapshots.inspectByTurn(turnId);
        if (
          !routedContext ||
          routedContext.snapshotId !== snapshot.snapshotId ||
          routedContext.snapshotHash !== snapshot.snapshotHash
        ) {
          throw new NotFoundError({ entity: "Chat routed context snapshot", id: turnId });
        }
        const contextToolNames = new Set<string>(CHAT_ROUTED_CONTEXT_TOOL_NAMES);
        const snapshotHasEligibleText = (snapshot.entries ?? []).some(
          (entry) =>
            (entry.disposition === "included" || entry.disposition === "truncated") &&
            entry.admittedBytes > 0 &&
            entry.admittedText.length > 0,
        );
        const availableContextTools = snapshotHasEligibleText
          ? profile.selection.tools
              .map((tool) => tool.canonicalName)
              .filter((toolName) => contextToolNames.has(toolName))
          : [];
        return { ...envelope, routedContext, availableContextTools };
      })();
    },
    getTurnContextManifestForSession: (sessionId, turnId) =>
      chatMessageRouteRuntime.getTurnContextManifestForSession(chatMessageRouteRuntimeHost, sessionId, turnId),
    listChatMessagePage: (input) => chatHistoryService.listChatMessagePage(chatHistoryHost, input),
    listChatMessages: (sessionId, limit, cursor) => gateway.listChatMessages(sessionId, limit, cursor),
    readChatHistoryWindow: (anchor, limit) => chatHistoryService.readChatHistoryWindow(chatHistoryHost, anchor, limit),
    readChatHistoryContinuation: (input) => chatHistoryService.readChatHistoryContinuation(chatHistoryHost, input),
    resumeAgentChatTurnStream: (sessionId, turnId, sinceEventId, signal?: AbortSignal) =>
      gateway.chatTurnRuntime.resumeAgentChatTurnStream(sessionId, turnId, sinceEventId, { abortSignal: signal }),
    retryChatTurn: (sessionId, turnId, input, authenticatedOperator) =>
      gateway.chatTurnRuntime.retryChatTurn(
        sessionId,
        turnId,
        input,
        authenticatedOperator ? { authenticatedOperator } : undefined,
      ),
    retryChatTurnStream: (
      sessionId,
      turnId,
      input,
      signal?: AbortSignal,
      mutationLifecycle?: ChatStreamMutationLifecycle,
      authenticatedOperator?,
    ) =>
      gateway.chatTurnRuntime.retryChatTurnStream(sessionId, turnId, input, {
        abortSignal: signal,
        ...(mutationLifecycle ? { mutationLifecycle } : {}),
        ...(authenticatedOperator ? { authenticatedOperator } : {}),
      }),
    routePreflight: (sessionId, input) => gateway.chatTurnRuntime.routePreflight(sessionId, input),
    selectChatBranchTurn: (sessionId, turnId) =>
      chatMessageRouteRuntime.selectChatBranchTurn(chatMessageRouteRuntimeHost, sessionId, turnId),
  };

  return {
    agents: {
      ...agents,
      tests: createAgentTestsForGateway(gateway, ChatSessionDependencies),
      sharing: createAgentSharingForGateway(gateway),
    },
    chatArtifactRenders,
    chatAttachments,
    chatCompactionBreakerActions: chatCompactionBreakerActionService,
    chatDelegate,
    chatMessages,
    // HX-411 controller-protocol owner. Sourced from the same storage-keyed
    // memoized runtime owner the gateway uses for turn admission, so the control
    // routes and the canonical send path share one durable authority — projected
    // down to the controller-protocol subset so the route layer never reaches the
    // owner's turn-admission, request-lease, or durable-binding methods.
    sessionControl: createSessionControlRouteService(getSessionControlRuntimeOwner(gateway.storage)),
    chatProjects: {
      archiveChatProject: (projectId, expectedRevision) =>
        gateway.chatProjectService.archiveChatProject(projectId, expectedRevision),
      createChatProject: async (input) => {
        const { citadelId, ...projectInput } = input;
        const scope = await resolveChatRuntimeScope(gateway, {
          citadelId,
          workspaceId: projectInput.workspaceId,
        });
        return gateway.chatProjectService.createChatProject({ ...projectInput, workspaceId: scope.workspaceId });
      },
      hardDeleteChatProject: (projectId, expectedRevision) =>
        gateway.chatProjectService.hardDeleteChatProject(projectId, expectedRevision),
      importChatProject: async (input) => {
        const { citadelId, ...projectInput } = input;
        const scope = await resolveChatRuntimeScope(gateway, {
          citadelId,
          workspaceId: projectInput.workspaceId,
        });
        return gateway.chatProjectService.importChatProject({ ...projectInput, workspaceId: scope.workspaceId });
      },
      listChatProjects: async (view, limit, workspaceId, citadelId) => {
        const scope = await resolveChatRuntimeScope(gateway, { citadelId, workspaceId });
        return gateway.chatProjectService.listChatProjects(view, limit, scope.workspaceId);
      },
      restoreChatProject: (projectId, expectedRevision) =>
        gateway.chatProjectService.restoreChatProject(projectId, expectedRevision),
      updateChatProject: async (projectId, input, expectedRevision) => {
        const { citadelId, ...projectInput } = input;
        const scope = await resolveChatRuntimeScope(gateway, {
          citadelId,
          projectId,
          workspaceId: projectInput.workspaceId,
        });
        return gateway.chatProjectService.updateChatProject(
          projectId,
          {
            ...projectInput,
            workspaceId: scope.workspaceId,
          },
          expectedRevision,
        );
      },
    },
    chatSessions,
    chatSupport: {
      changePlans: {
        create: (sessionId, input) => gateway.chatAssistant.changePlans.create(sessionId, input),
        list: (sessionId, limit) => gateway.chatAssistant.changePlans.list(sessionId, limit),
        confirm: (sessionId, planId, expectedRevision) =>
          gateway.chatAssistant.changePlans.confirm(sessionId, planId, expectedRevision),
        cancel: (sessionId, planId, expectedRevision) =>
          gateway.chatAssistant.changePlans.cancel(sessionId, planId, expectedRevision),
      },
      commands: {
        listChatCommandCatalog: () => chatCommandService.listChatCommandCatalog(),
        parseChatCommand: (sessionId, commandText, options) =>
          gateway.parseChatCommand(sessionId, commandText, options),
      },
      learnedMemory: {
        listChatSessionLearnedMemory: async (sessionId, limit) =>
          gateway.memoryLifecycleService.listSessionLearnedMemory(sessionId, limit),
        rebuildChatSessionLearnedMemory: (sessionId) =>
          gateway.memoryLifecycleService.rebuildSessionLearnedMemory(sessionId),
        updateChatSessionLearnedMemory: async (sessionId, itemId, input) =>
          gateway.memoryLifecycleService.updateSessionLearnedMemory(sessionId, itemId, input),
      },
      prefs: {
        getChatSessionPrefs: (sessionId) => gateway.getChatSessionPrefs(sessionId),
        updateChatSessionPrefs: (sessionId, input) => gateway.updateChatSessionPrefs(sessionId, input),
      },
      proactive: {
        getChatSessionProactiveStatus: (sessionId) =>
          gateway.chatProactiveService.getChatSessionProactiveStatus(sessionId),
        listChatSessionProactiveRuns: (sessionId, limit) =>
          gateway.chatProactiveService.listChatSessionProactiveRuns(sessionId, limit),
        triggerChatSessionProactive: (sessionId, input) =>
          gateway.chatProactiveService.triggerChatSessionProactive(sessionId, input),
        updateChatSessionProactivePolicy: (sessionId, input) =>
          gateway.chatProactiveService.updateChatSessionProactivePolicy(sessionId, input),
      },
      research: {
        getChatResearchRun: async (sessionId, runId) => gateway.researchService.getRun(sessionId, runId),
        runChatResearch: (sessionId, input) => gateway.runChatResearch(sessionId, input),
      },
      specialists: {
        createChatSessionSpecialistCandidate: (sessionId, input) =>
          gateway.createChatSessionSpecialistCandidate(sessionId, input),
        listChatSessionSpecialistCandidates: async (sessionId, limit = 200) => {
          await gateway.getSession(sessionId);
          return {
            items: await gateway.storage.chatSpecialistCandidates.listBySession(sessionId, limit),
          };
        },
        updateChatSessionSpecialistCandidate: async (sessionId, candidateId, input) => {
          await gateway.getSession(sessionId);
          const current = await gateway.storage.chatSpecialistCandidates.get(candidateId);
          if (current.sessionId !== sessionId) {
            throw new Error("Specialist candidate does not belong to this session.");
          }
          return await gateway.storage.chatSpecialistCandidates.patch(candidateId, input);
        },
      },
      steer: {
        submitChatSteerInstruction: (sessionId, body) =>
          handleChatSteerRequest({ sessionId, body, steerService: gateway.steerService }),
      },
      goal: {
        getChatSessionGoal: (sessionId) =>
          handleChatGoalStatusRequest({ sessionId, chatSessionMeta: gateway.storage.chatSessionMeta }),
        setChatSessionGoal: (sessionId, body) =>
          handleChatGoalSetRequest({ sessionId, body, chatSessionMeta: gateway.storage.chatSessionMeta }),
        clearChatSessionGoal: (sessionId, expectedRevision) =>
          handleChatGoalClearRequest({ sessionId, expectedRevision, chatSessionMeta: gateway.storage.chatSessionMeta }),
      },
      policyScope: {
        assertCallerPolicyScope: (sessionId, scope) => assertCallerPolicyScopeBound(gateway.storage, sessionId, scope),
      },
    },
    chatTools,
  };
}

async function resolveChatRuntimeScope(
  gateway: GatewayRouteCompositionPort,
  source: Parameters<typeof resolveEffectiveRuntimeScopeFromStorage>[1],
): Promise<Awaited<ReturnType<typeof resolveEffectiveRuntimeScopeFromStorage>>> {
  return await resolveEffectiveRuntimeScopeFromStorage(
    {
      storage: gateway.storage,
      normalizeWorkspaceId: (workspaceId) => gateway.normalizeWorkspaceId(workspaceId),
    },
    source,
  );
}

function resolvePortablePath(rootDir: string, workspaceDir: string, relativePath: string): string {
  return isWindowsAbsolutePath(rootDir)
    ? path.win32.resolve(rootDir, workspaceDir, relativePath)
    : path.resolve(rootDir, workspaceDir, relativePath);
}

function isWindowsAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value.trim());
}
