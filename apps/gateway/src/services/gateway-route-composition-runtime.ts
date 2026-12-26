import { ModelComparisonRunRepository } from "@goatcitadel/storage";
import { logger } from "@goatcitadel/gateway-core";
import { DEFAULT_CITADEL_ID } from "@goatcitadel/contracts";
import { getStartupPhaseRecorder } from "../diagnostics/startup-phases.js";
import type { RuntimeSettings } from "./gateway/runtime-settings.js";
import { CapabilityPluginStore } from "./capability-plugin-store.js";
import { reportCapabilityScopeFault } from "./capability-scope-resolver.js";
import { createCronRoutePort } from "./cron-route-service.js";
import { createDashboardRoutePort } from "./dashboard-route-service.js";
import { createFilesRoutePort } from "./files-route-service.js";
import { createHooksRoutePort } from "./hooks-route-service.js";
import { createLocalAiRouteService as createLocalAiRoutePort } from "./local-ai-route-service.js";
import { createLlamaCppRoutePort } from "./llama-cpp-route-service.js";
import { acquireBoundLlamaCppEmbeddingLease } from "./llama-cpp-provider-lease.js";
import { managedEmbeddingLeaseRuntimes } from "./llama-cpp-embedding-runtime.js";
import { createMeshRoutePort } from "./mesh-route-service.js";
import { COMPANION_SIGNED_APPROVALS_ENABLED } from "./companion-signed-approval.js";
import { MobileApprovalKeyService } from "./mobile-approval-key-service.js";
import { createMobileRoutePort } from "./mobile-route-service.js";
import { createConfiguredMobilePushProvider } from "./mobile-push-provider.js";
import { MobilePushService } from "./mobile-push-service.js";
import {
  createModelComparisonRoutePort,
  ModelComparisonExecutionService,
} from "./model-comparison-execution-service.js";
import { ModelComparisonService } from "./model-comparison-service.js";
import { createNpuRoutePort } from "./npu-route-service.js";
import { ResearchSearchBrokerService } from "./research-search-broker-service.js";
import { composeRemoteWorkerRouteDependencies } from "./remote-worker-route-composition.js";
import { RunningWorkService } from "./running-work-service.js";
import { createSessionsListRoutePort } from "./sessions-list-route-service.js";
import { UpdateScoutService } from "./update-scout-service.js";
import { WorkflowRecipeService } from "./workflow-recipe-service.js";
import * as onboardingStateService from "./onboarding-state-service.js";
import { readOnboardingFirstTaskEvidence } from "./onboarding-first-task-service.js";
import * as settingsAuthService from "./settings-auth-service.js";
import { serializePathWithinRoot } from "./security-utils.js";
import type { GatewayRouteCompositionPort, RouteDependencyDomain } from "./gateway-route-composition-port.js";
import {
  createSettingsAuthRuntimeDependenciesForGateway,
  createSettingsRuntimeDependenciesForGateway,
  createWorkspacesRoutePortForGateway,
  getLlmConfigForGateway,
  getProviderSecretStatusForGateway,
} from "./gateway-route-composition-shared.js";
import { isAuthoritativeModelUsageAccountingError } from "@goatcitadel/gateway-core";

const DEV_VERIFICATION_VAULT_KEY_ENV = "GOATCITADEL_VERIFY_VAULT_KEY_BASE64";
const VAULT_KEY_BYTES = 32;
const modelComparisonLog = logger.child("model-comparison-service");

export function resolveDevVerificationVaultKey(
  devVerificationEnabled: boolean,
  encodedKey: string | undefined,
): Buffer | undefined {
  if (!devVerificationEnabled || encodedKey === undefined || encodedKey.trim() === "") {
    return undefined;
  }
  const normalized = encodedKey.trim();
  if (!/^[A-Za-z0-9+/]{43}=$/u.test(normalized)) {
    throw new Error(`${DEV_VERIFICATION_VAULT_KEY_ENV} must be a canonical base64-encoded 32-byte key.`);
  }
  const key = Buffer.from(normalized, "base64");
  if (key.byteLength !== VAULT_KEY_BYTES || key.toString("base64") !== normalized) {
    throw new Error(`${DEV_VERIFICATION_VAULT_KEY_ENV} must be a canonical base64-encoded 32-byte key.`);
  }
  return key;
}

export function composeRuntimeAdminRouteDependencies(
  gateway: GatewayRouteCompositionPort,
): RouteDependencyDomain<
  | "authAdmin"
  | "approvals"
  | "capabilityScope"
  | "citadels"
  | "masonInterpret"
  | "vaultKey"
  | "vaultCryptoAvailability"
  | "cron"
  | "dashboard"
  | "daemon"
  | "devDiagnostics"
  | "devVerification"
  | "durable"
  | "files"
  | "gatewayEvents"
  | "health"
  | "hooks"
  | "localAi"
  | "llamaCpp"
  | "mesh"
  | "mobile"
  | "modelComparisons"
  | "npu"
  | "onboarding"
  | "orchestration"
  | "promptPacks"
  | "realtimeEvents"
  | "researchSearch"
  | "remoteWorkers"
  | "runtimeLifecycle"
  | "sessionsList"
  | "updateScout"
> {
  const settingsRuntimeDeps = createSettingsRuntimeDependenciesForGateway(gateway);
  const settingsAuthDeps = createSettingsAuthRuntimeDependenciesForGateway(gateway);
  const workspaces = createWorkspacesRoutePortForGateway(gateway);
  const onboardingStateHost = gateway.onboardingStateHost;
  const backupRetentionService = gateway.backupRetentionService;
  const devVerificationVaultKey = resolveDevVerificationVaultKey(
    gateway.devDiagnostics.isEnabled(),
    process.env[DEV_VERIFICATION_VAULT_KEY_ENV],
  );
  const workflowRecipes = new WorkflowRecipeService({
    listSkills: () => gateway.listSkills(),
    listToolNames: () => {
      const catalog = gateway.policyEngine?.listCatalog?.() ?? [];
      return catalog.map((entry: { name?: string; toolName?: string; id?: string }) =>
        String(entry.name ?? entry.toolName ?? entry.id ?? ""),
      );
    },
    createOrchestrationPlan: (plan, policyContext) => gateway.createOrchestrationPlan(plan, policyContext),
  });
  const researchSearch = new ResearchSearchBrokerService();
  const updateScout = new UpdateScoutService();
  const mobilePush = new MobilePushService({
    storage: gateway.storage,
    secretStore: gateway.secretStore ?? {
      isAvailable: () => false,
      isWriteCustodySafe: () => false,
      setSecret: () => {
        throw new Error("OS keychain is unavailable.");
      },
      getSecret: () => {
        throw new Error("OS keychain is unavailable.");
      },
      deleteSecret: () => {
        throw new Error("OS keychain is unavailable.");
      },
    },
    // Absent-by-default credential seam: with no operator-provisioned Expo
    // access token this resolves to the explicit unavailable provider and the
    // registration API keeps reporting deliveryAvailability "unavailable".
    provider: createConfiguredMobilePushProvider({ env: process.env, secretStore: gateway.secretStore }),
    isGrantActive: async (grantId) =>
      Boolean(await settingsAuthService.getActiveAuthDeviceGrantById(settingsAuthDeps, grantId)),
    recordDiagnostic: (diagnostic) =>
      gateway.recordDevDiagnostic({
        level: "warn",
        category: "runtime",
        event: diagnostic.event,
        message: diagnostic.message,
        context: diagnostic.context,
      }),
  });
  const mobileApprovalKeys = new MobileApprovalKeyService({
    storage: gateway.storage,
    isGrantActive: async (grantId) =>
      Boolean(await settingsAuthService.getActiveAuthDeviceGrantById(settingsAuthDeps, grantId)),
  });
  const warnedOutsideRootPathFingerprints = new Set<string>();
  const modelComparisonRepository = new ModelComparisonRunRepository(gateway.storage.gatewaySql);

  return {
    authAdmin: {
      getAuthCredentialPlan: () => settingsAuthService.getAuthRuntimeSettings(settingsRuntimeDeps).plan,
      createDeviceAccessRequest: (input, metadata) =>
        settingsAuthService.createDeviceAccessRequest(settingsAuthDeps, input, metadata),
      exchangeCompanionSessionFromDeviceGrant: (grantId, input) =>
        settingsAuthService.exchangeCompanionSessionFromDeviceGrant(settingsAuthDeps, grantId, input),
      getCompanionSessionInfo: (sessionId) => settingsAuthService.getCompanionSessionInfo(settingsAuthDeps, sessionId),
      getCompanionSessionRecord: (sessionId) =>
        settingsAuthService.getCompanionSessionRecord(settingsAuthDeps, sessionId),
      getDeviceAccessRequestStatus: (requestId, secret) =>
        settingsAuthService.getDeviceAccessRequestStatus(settingsAuthDeps, requestId, secret),
      getRetentionPolicy: () => backupRetentionService.getRetentionPolicy(),
      listBackups: (limit) => backupRetentionService.listBackups(limit),
      listCompanionAuditEvents: (input) => settingsAuthService.listCompanionAuditEvents(settingsAuthDeps, input),
      listCompanionSessions: (input) => settingsAuthService.listCompanionSessions(settingsAuthDeps, input),
      listDeviceAccessGrants: () => settingsAuthService.listDeviceAccessGrants(settingsAuthDeps),
      pruneRetention: (input) => backupRetentionService.pruneRetention(input),
      resolveGatewayInstallToken: (input) => gateway.resolveGatewayInstallToken(input),
      revokeCompanionSession: (sessionId, actorId, options) =>
        settingsAuthService.revokeCompanionSession(settingsAuthDeps, sessionId, actorId, options),
      revokeDeviceAccessGrant: async (grantId, actorId, options) => {
        const revoked = await settingsAuthService.revokeDeviceAccessGrant(settingsAuthDeps, grantId, actorId, options);
        try {
          await mobilePush.revokeGrant(revoked.grantId);
        } catch {
          try {
            gateway.recordDevDiagnostic({
              level: "warn",
              category: "runtime",
              event: "mobile_push.grant_revoke_projection_failed",
              message: "Device grant was revoked, but mobile push metadata cleanup requires reconciliation.",
              context: { grantId: revoked.grantId },
            });
          } catch (diagnosticError) {
            void diagnosticError;
            // The canonical auth grant revoke must not be rolled back by auxiliary diagnostics.
          }
        }
        try {
          await mobileApprovalKeys.revokeGrant(revoked.grantId);
        } catch {
          try {
            gateway.recordDevDiagnostic({
              level: "warn",
              category: "runtime",
              event: "mobile_approval_key.grant_revoke_projection_failed",
              message: "Device grant was revoked, but mobile approval key cleanup requires reconciliation.",
              context: { grantId: revoked.grantId },
            });
          } catch (diagnosticError) {
            void diagnosticError;
            // The canonical auth grant revoke must not be rolled back by auxiliary diagnostics.
          }
        }
        return revoked;
      },
      rotateCompanionSession: (input) => settingsAuthService.rotateCompanionSession(settingsAuthDeps, input),
      runDatabaseCutover: (input) => gateway.runDatabaseCutover(input),
      updateRetentionPolicy: (patch) => backupRetentionService.updateRetentionPolicy(patch),
      createBackup: (input) => backupRetentionService.createBackup(input),
      verifyBackup: (input) => gateway.verifyBackup(input),
      verifyDatabaseCutover: (input) => gateway.verifyDatabaseCutover(input),
    },
    approvals: gateway.approvalRuntime,
    capabilityScope: {
      repo: gateway.storage.capabilityScope,
      resolver: gateway.capabilityScopeResolver,
      listRegistry: async (type) => {
        if (type === "skill") {
          return (await gateway.listSkills()).map((s) => ({ ref: s.skillId, label: s.name }));
        }
        if (type === "integration") {
          return (await gateway.storage.integrationConnections.list(undefined, 1000)).map((c) => ({
            ref: c.connectionId,
            label: c.label,
          }));
        }
        // mcp_server
        return (await gateway.listMcpServers()).map((s) => ({ ref: s.serverId, label: s.label }));
      },
      resolveCitadelId: async (workspaceId) =>
        (await gateway.storage.workspaces?.find(workspaceId))?.citadelId ?? DEFAULT_CITADEL_ID,
      onError: reportCapabilityScopeFault((input) => gateway.recordDevDiagnostic(input)),
    },
    citadels: gateway.storage.citadels,
    masonInterpret: async (prompt, attribution): Promise<string> => {
      // Best-effort extraction. If no model/provider is configured, chatCompletions
      // throws — we swallow it so the Mason degrades to the structured answers path.
      try {
        const response = await gateway.llmService.chatCompletions(
          {
            messages: [{ role: "user", content: prompt }],
          },
          attribution,
        );
        const content = response.choices?.[0]?.message?.content;
        return typeof content === "string" ? content : "";
      } catch (error) {
        if (isAuthoritativeModelUsageAccountingError(error)) {
          throw error;
        }
        return "";
      }
    },
    vaultCryptoAvailability: devVerificationVaultKey ? "available" : "release_hold",
    vaultKey: (): Buffer | undefined => {
      // The deterministic key is accepted only while the private dev-verification
      // surface is enabled. It keeps exact usability proof hermetic without
      // reading or writing the operator's OS keychain.
      if (devVerificationVaultKey) {
        return Buffer.from(devVerificationVaultKey);
      }
      // Keychain-held per-Citadel master keys wait for the operator's approval:
      // a lookup miss would mint a replacement key and orphan every sealed
      // secret, and the macOS adapter would put the key on argv. Until then the
      // Vault fails closed (never a plaintext fallback).
      return undefined;
    },
    cron: createCronRoutePort(gateway.cronAutomationService),
    dashboard: createDashboardRoutePort({
      backupRetentionService,
      durableOperatorService: gateway.durableOperatorService,
      isFeatureEnabled: (flag) => gateway.isFeatureEnabled(flag as keyof RuntimeSettings["features"]),
      memoryLifecycleService: gateway.memoryLifecycleService,
      operatorSummaryCache: gateway.operatorSummaryCache,
      promptPackService: gateway.promptPackService,
      realtimeEventService: gateway.realtimeEventService,
      rootDir: gateway.config.rootDir,
      runtimeLifecycleReadService: gateway.runtimeLifecycleReadService,
      storage: gateway.storage,
    }),
    daemon: {
      runningWork: new RunningWorkService(gateway.storage),
      systemSettings: gateway.storage.systemSettings,
    },
    devDiagnostics: {
      isDevDiagnosticsEnabled: () => gateway.devDiagnostics.isEnabled(),
      getStartupPhaseSnapshot: () => getStartupPhaseRecorder().snapshot(),
      listDevDiagnostics: (input) => gateway.devDiagnostics.list(input),
      subscribeDevDiagnostics: (listener) => gateway.devDiagnostics.subscribe(listener),
    },
    devVerification: {
      storage: gateway.storage,
      acquireLocalEmbeddingLease: (request) => {
        gateway.readSettingsRevision();
        return acquireBoundLlamaCppEmbeddingLease({
          request,
          runtimes: managedEmbeddingLeaseRuntimes({
            baseUrl: gateway.config.assistant.llamaCpp.server.baseUrl,
            runtime: gateway.llamaCppRuntime,
          }),
        });
      },
      createApproval: (input) => gateway.createApproval(input),
      createChatCompletion: (input, attribution) => gateway.createChatCompletion(input, attribution),
      createChatCompletionStream: (input, attribution) => gateway.createChatCompletionStream(input, attribution),
      createChatSession: (input) => gateway.createChatSession(input),
      createWorkspace: (input) => workspaces.createWorkspace(input),
      getLlmConfig: () => getLlmConfigForGateway(gateway),
      getProviderSecretStatus: (providerId) => getProviderSecretStatusForGateway(gateway, providerId),
      getRealtimeEventSequenceBounds: () => gateway.realtimeEventService.getRealtimeEventSequenceBounds(),
      isDevDiagnosticsEnabled: () => gateway.devDiagnostics.isEnabled(),
      listDevDiagnostics: (input) => gateway.devDiagnostics.list(input),
      publishRealtime: (eventType, source, payload, options) =>
        gateway.publishRealtime(eventType, source, payload, options),
      reconcileGeneralChatPostCommit: (runId) => gateway.reconcileGeneralChatPostCommit(runId),
    },
    durable: gateway.durableOperatorService,
    files: createFilesRoutePort({
      rootDir: gateway.config.rootDir,
      workspaceDir: gateway.config.assistant.workspaceDir,
      writeJailRoots: gateway.config.toolPolicy.sandbox.writeJailRoots,
      readOnlyRoots: gateway.config.toolPolicy.sandbox.readOnlyRoots,
      serializeRootPath: (fullPath) =>
        serializePathWithinRoot(gateway.config.rootDir, fullPath, warnedOutsideRootPathFingerprints, (warning) => {
          gateway.recordDevDiagnostic({
            level: "warn",
            category: "security",
            event: "filesystem.outside_root_path_redacted",
            message: "Refused to expose a filesystem path outside the workspace root.",
            context: {
              fingerprint: warning.fingerprint,
              baseName: warning.baseName,
            },
          });
        }),
      publishRealtime: (eventType, source, payload) => gateway.publishRealtime(eventType, source, payload ?? {}),
    }),
    gatewayEvents: {
      ingestEvent: (idempotencyKey, payload) => gateway.ingestEvent(idempotencyKey, payload),
    },
    health: {
      getDatabaseHealthSnapshot: () => gateway.databaseCutoverService.getHealthSnapshot(),
      getConfigGenerationHealthSnapshot: () => gateway.getConfigGenerationHealthSnapshot(),
    },
    hooks: createHooksRoutePort({
      hooksService: gateway.hooksService,
      normalizeWorkspaceId: (workspaceId) => gateway.normalizeWorkspaceId(workspaceId),
      listPlugins: () => new CapabilityPluginStore(gateway.storage.systemSettings).list(),
    }),
    localAi: createLocalAiRoutePort({
      createApproval: (input) => gateway.createApproval(input),
    }),
    llamaCpp: createLlamaCppRoutePort({
      llamaCppRuntime: gateway.llamaCppRuntime,
      setup: gateway.llamaCppSetupService,
      publishRealtime: (eventType, source, payload) => gateway.publishRealtime(eventType, source, payload),
    }),
    mesh: createMeshRoutePort({
      meshService: gateway.meshService,
      publishRealtime: (eventType, source, payload) => gateway.publishRealtime(eventType, source, payload),
    }),
    mobile: createMobileRoutePort({
      storage: gateway.storage,
      mobilePush,
      mobileApprovalKeys,
      publishRealtime: (eventType, source, payload) => gateway.publishRealtime(eventType, source, payload),
      signedCompanionApprovalsEnabled: COMPANION_SIGNED_APPROVALS_ENABLED,
    }),
    modelComparisons: createModelComparisonRoutePort(
      new ModelComparisonService({
        repository: modelComparisonRepository,
        listPromptPackTests: (packId, limit) => gateway.promptPackService.listPromptPackTests(packId, limit),
        listPromptPackRunsByTest: (testId, limit) => gateway.storage.promptPackRuns.listByTest(testId, limit),
      }),
      new ModelComparisonExecutionService({
        repository: modelComparisonRepository,
        runPromptPackTest: (packId, testId, input) =>
          gateway.promptPackService.runPromptPackTest(packId, testId, input),
        onBackgroundError: (comparisonId, error) =>
          modelComparisonLog.error("Model comparison background status or lease write failed", {
            comparisonId,
            error: error instanceof Error ? error.message : String(error),
          }),
      }),
    ),
    npu: createNpuRoutePort({
      npuSidecar: gateway.npuSidecar,
      publishRealtime: (eventType, source, payload) => gateway.publishRealtime(eventType, source, payload),
    }),
    onboarding: {
      bootstrapOnboarding: (input) => onboardingStateService.bootstrapOnboarding(onboardingStateHost, input),
      getOnboardingStartupState: () => onboardingStateService.getOnboardingStartupState(onboardingStateHost),
      getOnboardingState: async () => {
        const state = await gateway.llmService.withPublicCodexStatusSnapshot(() =>
          onboardingStateService.getOnboardingState(onboardingStateHost),
        );
        const firstTask = await readOnboardingFirstTaskEvidence(gateway.storage, state);
        return {
          ...state,
          firstTask,
          firstRunChecklist: state.firstRunChecklist?.map((item) =>
            item.id === "first_chat" && firstTask.status === "verified"
              ? {
                  ...item,
                  status: "complete" as const,
                  detail: "A real model response is recorded in Chat.",
                  proofRefs: [
                    {
                      kind: "runtime_evidence" as const,
                      label: "Verified response",
                      ref: `chat.turn:${firstTask.turnId}`,
                    },
                  ],
                }
              : item,
          ),
        };
      },
      markOnboardingComplete: async (completedBy) =>
        await onboardingStateService.markOnboardingComplete(onboardingStateHost, completedBy),
    },
    orchestration: {
      createOrchestrationPlan: (plan, policyContext) => gateway.createOrchestrationPlan(plan, policyContext),
      createPlanFromRecipe: (input, policyContext) => workflowRecipes.createPlanFromRecipe(input, policyContext),
      draftAutomationRecipe: (input) => workflowRecipes.draftAutomationRecipe(input),
      exportActivepiecesTemplate: (input) => workflowRecipes.exportActivepiecesTemplate(input),
      exportN8nTemplate: (input) => workflowRecipes.exportN8nTemplate(input),
      listRecipeTemplates: () => ({ items: workflowRecipes.listTemplates() }),
      previewRecipe: (input) => workflowRecipes.previewRecipe(input),
      runOrchestrationPlan: (planId, policyContext) => gateway.runOrchestrationPlan(planId, policyContext),
      cancelOrchestrationRun: (runId, actorId, workspaceId) =>
        gateway.cancelOrchestrationRun(runId, actorId, workspaceId),
      approvePhase: (runId, phaseId, approvedBy, costIncrementUsd, workspaceId) =>
        gateway.approvePhase(runId, phaseId, approvedBy, costIncrementUsd, workspaceId),
      getRun: (runId, workspaceId) => gateway.getRun(runId, workspaceId),
      listRunCheckpoints: (runId, workspaceId) => gateway.listRunCheckpoints(runId, workspaceId),
      getRunTrace: (runId, workspaceId) => gateway.getRunTrace(runId, workspaceId),
      listRunContexts: (runId) => gateway.memoryLifecycleService.listRunContexts(runId),
    },
    promptPacks: gateway.promptPackService,
    realtimeEvents: gateway.realtimeEventService,
    researchSearch: {
      search: (input) => researchSearch.search(input),
    },
    remoteWorkers: composeRemoteWorkerRouteDependencies(gateway),
    runtimeLifecycle: {
      getRuntimeLifecycle: (input) => gateway.runtimeLifecycleReadService.getRuntimeLifecycle(input),
      getTranscript: (sessionId) => gateway.getTranscript(sessionId),
      listSessionTimeline: (sessionId, limit) => gateway.listSessionTimeline(sessionId, limit),
    },
    sessionsList: createSessionsListRoutePort({
      storage: gateway.storage,
      getSessionSummary: (sessionId) => gateway.getSessionSummary(sessionId),
      listSessionTimeline: (sessionId, limit) => gateway.listSessionTimeline(sessionId, limit),
    }),
    updateScout: {
      scout: (input) => updateScout.scout(input),
    },
  };
}
