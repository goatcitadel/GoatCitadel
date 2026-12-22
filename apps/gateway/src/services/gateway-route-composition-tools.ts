import type {
  McpInvokeRequest,
  McpServerCreateInput,
  McpServerConnectionReview,
  McpServerPolicyUpdateRequest,
  McpServerUpdateRequest,
} from "@goatcitadel/contracts";
import type { RuntimeSettings } from "./gateway/runtime-settings.js";
import * as connectorDiagnosticsHelpers from "./connector-diagnostics-helpers.js";
import { buildLlmProviderAdvice } from "./llm-provider-advice-service.js";
import { inferRuntimeEngineKind, LlmRuntimeTruthService } from "./llm-runtime-truth-service.js";
import * as mcpDiagnosticsService from "./mcp-diagnostics-service.js";
import * as mcpServerAdminService from "./mcp-server-admin-service.js";
import type { McpServerStore } from "./mcp-server-store.js";
import type { GatewayRouteCompositionPort, RouteDependencyDomain } from "./gateway-route-composition-port.js";
import { DEFAULT_WORKSPACE_ID, getLlmConfigForGateway } from "./gateway-route-composition-shared.js";
import { updateLlmConfigWithTransportReceipt } from "./provider-transport-receipt.js";
import { readMcpServerTestEvidence } from "./mcp-server-test-evidence.js";
import {
  createVideoApprovalRoute,
  createVideoAwareToolGrantReader,
} from "./media-generation/gateway-video-governance.js";
import { createBudgetedImageGenerator } from "./media-generation/chat-image-tool.js";

export function composeMcpAdministration(
  store: Pick<
    McpServerStore,
    | "readServers"
    | "writeServers"
    | "patchServerState"
    | "completeConnection"
    | "readTools"
    | "writeTools"
    | "requireServer"
    | "readAuthState"
    | "writeAuthState"
  >,
  callbacks: Pick<
    mcpServerAdminService.McpServerAdminHost,
    | "storage"
    | "captureMcpServerSessionCloser"
    | "prepareMcpStaticEnvironment"
    | "resolveMcpOAuthClientId"
    | "discoverMcpOAuthAuthorization"
    | "resolveConnectedMcpTools"
    | "exchangeMcpOAuthCode"
    | "publishRealtime"
    | "appendApprovalsAudit"
  >,
): mcpServerAdminService.McpServerAdminHost {
  return {
    ...callbacks,
    readMcpServers: () => store.readServers(),
    writeMcpServers: (...args) => store.writeServers(...args),
    patchMcpServerState: (...args) => store.patchServerState(...args),
    completeMcpServerConnection: (...args) => store.completeConnection(...args),
    readMcpTools: () => store.readTools(),
    writeMcpTools: (tools) => store.writeTools(tools),
    requireMcpServer: (serverId) => store.requireServer(serverId),
    readMcpAuthState: () => store.readAuthState(),
    writeMcpAuthState: (update) => store.writeAuthState(update),
  };
}

export function composeToolsMcpRouteDependencies(
  gateway: GatewayRouteCompositionPort,
): RouteDependencyDomain<"llm" | "mcp" | "secrets" | "tools" | "toolsInvoke"> {
  const mcpAdminDeps = gateway.mcpAdministration;
  // The port's storage is readonly, so one read serves every use below.
  const storage = gateway.storage;
  // The engine is assigned once and readonly on the port, so one read serves the catalog and the switch list.
  const policyEngine = gateway.policyEngine;
  const llmService = gateway.llmService;
  const mcpDiagnosticsDeps: mcpDiagnosticsService.McpDiagnosticsHost = {
    requireFeatureEnabled: (flag) => gateway.requireFeatureEnabled(flag as keyof RuntimeSettings["features"]),
    listMcpTemplates: async () => await gateway.listMcpTemplates(),
    requireMcpServer: async (serverId) => {
      const server = await mcpAdminDeps.requireMcpServer(serverId);
      const binding = server.requesterResolution;
      if (server.connectionMode !== "requester_scoped" || !binding) return server;
      const resolverRegistration =
        gateway.mcpRequesterScopedRuntime?.requesterScopeDiagnostics.resolveRegistrationPosture(binding);
      return { ...server, resolverRegistration };
    },
    pickConnectorDiagnosticAction: (checks) => connectorDiagnosticsHelpers.pickConnectorDiagnosticAction(checks),
    recordConnectorHealthRun: async (report) =>
      await connectorDiagnosticsHelpers.recordConnectorHealthRun({ gatewaySql: storage.gatewaySql }, report),
  };
  const llmRuntimeTruth = new LlmRuntimeTruthService({
    storage,
    listProviders: () => llmService.listProviders(),
  });

  return {
    llm: {
      approveVideoFollowUps: createVideoApprovalRoute(gateway),
      createChatCompletion: (request, attribution) => gateway.createChatCompletion(request, attribution),
      generateImage: createBudgetedImageGenerator({
        costLedger: storage.costLedger,
        readDailyUsdHardCap: () => gateway.config.assistant.budgets.dailyUsdHardCap,
        runWithDispatchGuard: (guard, operation) => llmService.runWithDispatchGuard(guard, operation),
        generate: (input, attribution) => llmService.generateImage(input, attribution),
      }),
      getOpenAICodexOAuthStatus: () => llmService.getOpenAICodexOAuthStatus(),
      getLlmConfigWithDetails: () =>
        llmService.withPublicCodexStatusSnapshot(() => ({
          revision: gateway.readSettingsRevision(),
          ...getLlmConfigForGateway(gateway),
          providerConfigs: llmService.exportConfigFile().providers,
        })),
      getProviderAdvice: async (input) => {
        const providers = await llmService.listProvidersWithProbedReadiness();
        const latestMeasurements = new Map(
          await Promise.all(
            providers.map(
              async (provider) =>
                [
                  `${provider.providerId}\u0000${provider.defaultModel}`,
                  await llmRuntimeTruth.latestMeasurement(provider.providerId, provider.defaultModel),
                ] as const,
            ),
          ),
        );
        return buildLlmProviderAdvice(input, providers, {
          latestMeasurement: (providerId, model) => latestMeasurements.get(`${providerId}\u0000${model}`),
          inferEngineKind: inferRuntimeEngineKind,
        });
      },
      exportLlmEvalProofRuns: (limit) => llmRuntimeTruth.exportEvalProofRuns(limit),
      listLlmEvalProofRuns: (limit) => llmRuntimeTruth.listEvalProofRuns(limit),
      listLlmLocalEngines: () => llmRuntimeTruth.listLocalEngines(),
      listLlmModels: (providerId) => llmService.listModelsWithSource(providerId),
      listLlmProviders: () => llmService.listProviders({ warmProbedReadiness: true }),
      listLlmRuntimeMeasurements: (query) => llmRuntimeTruth.listMeasurements(query),
      pollOpenAICodexOAuthDeviceFlow: (flowId) => llmService.pollOpenAICodexOAuthDeviceFlow(flowId),
      previewLlmModels: (input) => llmService.previewModels(input),
      runLlmEvalProof: (input) => llmRuntimeTruth.runEvalProof(input),
      startOpenAICodexOAuthDeviceFlow: () => llmService.startOpenAICodexOAuthDeviceFlow(),
      deleteOpenAICodexOAuthCredential: () => llmService.deleteOpenAICodexOAuthCredential(),
      updateLlmConfig: (input) =>
        updateLlmConfigWithTransportReceipt(
          {
            llmService,
            readSettingsRevision: gateway.readSettingsRevision,
            updateSettings: gateway.settingsRuntime.updateSettings,
          },
          input,
        ),
    },
    mcp: {
      elicitations: gateway.mcpElicitationService,
      completeMcpOAuth: async (
        serverId: string,
        code: string,
        state?: string,
        review?: McpServerConnectionReview,
        onCommitted?: () => void | Promise<void>,
      ) =>
        await mcpServerAdminService.completeMcpOAuth.apply(
          undefined,
          review
            ? [mcpAdminDeps, serverId, code, state, { ...review, onCommitted }]
            : [mcpAdminDeps, serverId, code, state],
        ),
      connectMcpServer: async (
        serverId: string,
        review?: McpServerConnectionReview,
        onCommitted?: () => void | Promise<void>,
      ) =>
        await mcpServerAdminService.connectMcpServer(
          mcpAdminDeps,
          serverId,
          review ? { ...review, onCommitted } : undefined,
        ),
      createMcpServer: async (input: McpServerCreateInput, onCommitted?: () => void | Promise<void>) =>
        await mcpServerAdminService.createMcpServer(mcpAdminDeps, input, undefined, undefined, onCommitted),
      deleteMcpServer: async (serverId: string, expectedRevision: string, onCommitted?: () => void | Promise<void>) =>
        await mcpServerAdminService.deleteMcpServer(mcpAdminDeps, serverId, { expectedRevision, onCommitted }),
      disconnectMcpServer: async (
        serverId: string,
        review?: McpServerConnectionReview,
        onCommitted?: () => void | Promise<void>,
      ) =>
        await mcpServerAdminService.disconnectMcpServer(
          mcpAdminDeps,
          serverId,
          review ? { ...review, onCommitted } : undefined,
        ),
      // Route through the guarded public method (enrich → capability-scope assert → coordinator)
      // so the REST /mcp/invoke surface is subject to the same workspace/citadel scope as the
      // autonomous-model path (spec §7a: "covers every caller (model and REST)").
      invokeMcpTool: (input: McpInvokeRequest) => gateway.invokeMcpTool(input),
      listMcpServers: async () => await gateway.listMcpServers(),
      listMcpTemplateDiscovery: async () => await mcpDiagnosticsService.listMcpTemplateDiscovery(mcpDiagnosticsDeps),
      listMcpTemplates: async () => await gateway.listMcpTemplates(),
      listMcpTools: async (serverId: string) => await gateway.listMcpTools(serverId),
      readMcpServerTestEvidence: (serverId, scope) =>
        readMcpServerTestEvidence(
          {
            storage,
            readServer: async (id) => (await gateway.listMcpServers()).find((server) => server.serverId === id),
            readTools: (id) => gateway.listMcpTools(id),
          },
          serverId,
          scope,
        ),
      runMcpServerHealthCheck: async (serverId: string) =>
        await mcpDiagnosticsService.runMcpServerHealthCheck(mcpDiagnosticsDeps, serverId),
      startMcpOAuth: async (
        serverId: string,
        review?: McpServerConnectionReview,
        onCommitted?: () => void | Promise<void>,
      ) =>
        await mcpServerAdminService.startMcpOAuth.apply(
          undefined,
          review ? [mcpAdminDeps, serverId, { ...review, onCommitted }] : [mcpAdminDeps, serverId],
        ),
      updateMcpServer: async (
        serverId: string,
        input: McpServerUpdateRequest,
        onCommitted?: () => void | Promise<void>,
      ) =>
        await mcpServerAdminService.updateMcpServer(mcpAdminDeps, serverId, input, undefined, {
          expectedRevision: input.expectedRevision,
          onCommitted,
        }),
      updateMcpServerPolicy: async (
        serverId: string,
        input: McpServerPolicyUpdateRequest,
        onCommitted?: () => void | Promise<void>,
        actor?: { actorId: string },
      ) => {
        const { expectedRevision, ...policy } = input;
        return await mcpServerAdminService.updateMcpServerPolicy(mcpAdminDeps, serverId, policy, {
          expectedRevision,
          onCommitted,
          actorId: actor?.actorId,
        });
      },
    },
    secrets: {
      deleteProviderSecret: (providerId, expectedRevision, storage) =>
        gateway.deleteProviderSecret({ providerId, expectedRevision, storage }),
      getProviderSecretStatus: (providerId) => {
        const status = llmService.getProviderSecretStatus(providerId);
        return {
          providerId: status.providerId,
          hasSecret: status.hasApiKey,
          source: status.apiKeySource,
        };
      },
      saveProviderSecret: (providerId, apiKey, expectedRevision, storage, envVar) =>
        gateway.saveProviderSecret({ providerId, apiKey, expectedRevision, storage, envVar }),
    },
    tools: {
      activatePermissionProfile: (input) => gateway.activatePermissionProfile(input),
      reviewPermissionProfileSelection: (input) => gateway.reviewPermissionProfileSelection(input),
      archivePermissionProfile: (profileId, archivedBy, expectedRevision) =>
        gateway.archivePermissionProfile(profileId, archivedBy, expectedRevision),
      createLocalOperatorOverride: (input) => gateway.createLocalOperatorOverride(input),
      createPermissionProfile: (input) => gateway.createPermissionProfile(input),
      createToolGrant: (input) => gateway.approvalRuntime.createToolGrant(input),
      evaluateToolAccess: async (input) =>
        await gateway.evaluateToolAccess({
          ...input,
          workspaceId:
            input.workspaceId ??
            (await storage.chatSessionMeta.get(input.sessionId))?.workspaceId ??
            DEFAULT_WORKSPACE_ID,
        }),
      listPermissionProfiles: (includeArchived) => gateway.listPermissionProfiles(includeArchived),
      listActiveLocalOperatorOverrides: (operatorId) => gateway.listActiveLocalOperatorOverrides(operatorId),
      listSwitchedOffToolNames: () => policyEngine.listSwitchedOffToolNames(),
      listToolCatalog: () => policyEngine.listCatalog(),
      listToolGrants: createVideoAwareToolGrantReader(gateway),
      resolveToolPolicyContext: (input) => gateway.resolveToolPolicyContext(input),
      revokeLocalOperatorOverride: (overrideId, revokedBy) =>
        gateway.revokeLocalOperatorOverride(overrideId, revokedBy),
      revokeToolGrant: (grantId, revokedBy) => gateway.approvalRuntime.revokeToolGrant(grantId, revokedBy),
      updatePermissionProfile: (profileId, input) => gateway.updatePermissionProfile(profileId, input),
    },
    toolsInvoke: {
      getDeploymentProfile: () => gateway.config.assistant.deploymentProfile,
      invokeTool: (input) => gateway.invokeTool(input),
      isFeatureEnabled: (flag) => gateway.isFeatureEnabled(flag as keyof RuntimeSettings["features"]),
    },
  };
}
