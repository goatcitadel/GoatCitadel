import type {
  ApprovalCreateInput,
  ApprovalRequest,
  ChangePlanRecord,
  ChatSessionPrefsPatch,
  ChatSessionPrefsRecord,
  RealtimeEvent,
} from "@goatcitadel/contracts";
import { ConflictError, NotFoundError, ValidationError } from "@goatcitadel/contracts";
import type { AsyncStorage as Storage } from "@goatcitadel/storage";
import type { GatewayRuntimeConfig } from "../../config.js";
import type { CapabilitySystemService } from "../capability-system-service.js";
import { CapabilityCandidateChangePlanAdapter } from "../capability-candidate-change-plan-adapter.js";
import { ChannelConnectionChangePlanAdapter } from "../channel-connection-change-plan-adapter.js";
import {
  createChannelSetupDraft,
  discardChannelSetupDraft,
  finalizeChannelSetupDraft,
  getChannelSetupDefinition,
  updateChannelSetupDraft,
  validateChannelSetupDraft,
} from "../channel-setup-service.js";
import {
  createConnectorInstallChangePlanAdapter,
  type ConnectorInstallGateway,
} from "../connector-install-change-plan-adapter.js";
import { EvolutionControlPlaneAdapterRegistry } from "../evolution-control-plane-adapter.js";
import { readChangePlanApprovalDisposition } from "../evolution-control-plane-approval-disposition.js";
import { EvolutionControlPlaneService } from "../evolution-control-plane-service.js";
import type { createChannelSetupHostForGateway } from "../gateway-route-composition-integrations.js";
import {
  createRuntimeConfigurationOwnerChecks,
  type GatewayRouteCompositionPort,
} from "../gateway-route-service-composition.js";
import { ImprovementCandidateChangePlanAdapter } from "../improvement-candidate-change-plan-adapter.js";
import type { ImprovementService } from "../improvement-service.js";
import type { LlamaCppRuntimeService } from "../llama-cpp-runtime-service.js";
import type { LlamaCppSetupSelectionService } from "../llama-cpp-setup-selection-service.js";
import type { LlmService } from "../llm-service.js";
import type { ManagedSourceInstallService } from "../managed-source-install-service.js";
import { ManagedSourceRegistrationChangePlanAdapter } from "../managed-source-registration-change-plan-adapter.js";
import type { McpServerAdminHost } from "../mcp-server-admin-service.js";
import { ModelChangePlanAdapter } from "../model-change-plan-adapter.js";
import { allowsOperatorApprovalSkip } from "../operator-approval-skip.js";
import {
  ProductSourceApplySupervisor,
  readProductSourceApplySupervisorConfiguration,
} from "../product-source-apply-supervisor.js";
import { ProductSourceUpdateChangePlanAdapter } from "../product-source-update-change-plan-adapter.js";
import type { ProductSourceUpdateService } from "../product-source-update-service.js";
import {
  ProviderConnectionChangePlanAdapter,
  type ProviderConnectionChangePlanAdapterDependencies,
} from "../provider-connection-change-plan-adapter.js";
import { verifyProviderConnection } from "../provider-readiness-service.js";
import type { DeleteProviderSecretInput, ProviderSecretMutationResponse } from "../provider-secret-persistence.js";
import { RetiredCapabilityPackChangePlanAdapter } from "../retired-capability-pack-change-plan-adapter.js";
import {
  RuntimeConfigurationChangePlanAdapter,
  runtimeTemporaryAuthAccount,
} from "../runtime-configuration-change-plan-adapter.js";
import { RuntimeRemediationChangePlanAdapter } from "../runtime-remediation-change-plan-adapter.js";
import type { SecretStoreService } from "../secret-store-service.js";
import { bindRuntimeConfigurationSettings } from "../settings-auth-service.js";
import type { WebSearchCredentialService } from "../web-search-credential-service.js";
import type { RuntimeSettings } from "./runtime-settings.js";

/** The public GatewayService members the Change Plan adapters reach. */
export interface EvolutionControlPlaneGateway extends ConnectorInstallGateway {
  readonly config: GatewayRuntimeConfig;
  readonly storage: Storage;
  readonly llmService: LlmService;
  readonly secretStore: SecretStoreService;
  readonly llamaCppSetupSelection: LlamaCppSetupSelectionService;
  readonly llamaCppRuntime: LlamaCppRuntimeService;
  readonly webSearchCredentials: WebSearchCredentialService;
  getChatSessionPrefs(sessionId: string): Promise<ChatSessionPrefsRecord>;
  updateChatSessionPrefs(sessionId: string, input: ChatSessionPrefsPatch): Promise<ChatSessionPrefsRecord>;
  readSettingsRevision(): number;
  updateSettings(
    input: Parameters<ConnectorInstallGateway["updateSettings"]>[0],
    onCommit?: (revision: number) => void,
  ): Promise<RuntimeSettings>;
  deleteProviderSecret(input: DeleteProviderSecretInput): Promise<ProviderSecretMutationResponse>;
  getProviderSecretStatus: ProviderConnectionChangePlanAdapterDependencies["getProviderApiKeyStatus"];
  isFeatureEnabled(flag: keyof RuntimeSettings["features"]): Promise<boolean>;
  createApproval(input: ApprovalCreateInput): Promise<ApprovalRequest>;
  publishRealtime(
    eventType: string,
    source: string,
    payload: Record<string, unknown>,
    options?: Pick<RealtimeEvent, "eventClass" | "eventAuthority" | "links" | "correlationId">,
  ): Promise<RealtimeEvent>;
}

/** Owners that are private on GatewayService, passed beside it. */
export interface EvolutionControlPlaneOwners {
  readonly mcpAdministration: McpServerAdminHost;
  readonly capabilitySystem: CapabilitySystemService;
  readonly improvements: ImprovementService;
  readonly managedSources: ManagedSourceInstallService;
  readonly productSourceUpdates: ProductSourceUpdateService;
  readonly routeCompositionPort: () => GatewayRouteCompositionPort;
  readonly channelSetupHost: ReturnType<typeof createChannelSetupHostForGateway>;
  readonly hasTemporaryProviderSecret: ProviderConnectionChangePlanAdapterDependencies["hasTemporarySecret"];
  readonly hasTemporaryProviderOAuthCredential: NonNullable<
    ProviderConnectionChangePlanAdapterDependencies["hasTemporaryOAuthCredential"]
  >;
  readonly promoteTemporaryProviderSecret: ProviderConnectionChangePlanAdapterDependencies["promoteTemporarySecret"];
  readonly promoteTemporaryProviderOAuthCredential: NonNullable<
    ProviderConnectionChangePlanAdapterDependencies["promoteTemporaryOAuthCredential"]
  >;
  readonly discardTemporaryProviderSecret: ProviderConnectionChangePlanAdapterDependencies["discardTemporarySecret"];
  readonly discardTemporaryProviderOAuthCredential: NonNullable<
    ProviderConnectionChangePlanAdapterDependencies["discardTemporaryOAuthCredential"]
  >;
}

/** Registers every Change Plan adapter and builds the control plane over them; moved out of GatewayService unchanged. */
export function composeEvolutionControlPlane(
  gateway: EvolutionControlPlaneGateway,
  owners: EvolutionControlPlaneOwners,
): { adapters: EvolutionControlPlaneAdapterRegistry; service: EvolutionControlPlaneService } {
  const productSourceApplySupervisor = new ProductSourceApplySupervisor({
    rootDir: gateway.config.rootDir,
    sourceOwner: owners.managedSources,
    ...readProductSourceApplySupervisorConfiguration(),
  });
  const evolutionAdapters = new EvolutionControlPlaneAdapterRegistry([
    new RetiredCapabilityPackChangePlanAdapter(),
    createConnectorInstallChangePlanAdapter(gateway, owners.mcpAdministration),
    new ModelChangePlanAdapter({
      getChatSessionPrefs: (sessionId) => gateway.getChatSessionPrefs(sessionId),
      updateChatSessionPrefs: (sessionId, input) => gateway.updateChatSessionPrefs(sessionId, input),
      getSettings: () => gateway.getSettings(),
      updateSettings: (input) => gateway.updateSettings(input),
      listModels: (providerId) => gateway.llmService.listModels(providerId),
      getDispatchReasoningEfforts: (providerId, model) =>
        gateway.llmService.getDispatchReasoningEfforts(providerId, model),
    }),
    new RuntimeConfigurationChangePlanAdapter({
      ...bindRuntimeConfigurationSettings(gateway, () => gateway.config),
      listModels: (providerId) => gateway.llmService.listModels(providerId),
      previewLlamaModels: (baseUrl) => gateway.llmService.previewModels({ providerId: "llamacpp", baseUrl }),
      resolveManagedSelection: (selectionId, workspaceId) =>
        gateway.llamaCppSetupSelection.resolve(selectionId, workspaceId),
      discardManagedSelection: (selectionId) => gateway.llamaCppSetupSelection.discard(selectionId),
      refreshLlamaRuntime: () => gateway.llamaCppRuntime.refresh(),
      ...createRuntimeConfigurationOwnerChecks(() => owners.routeCompositionPort()),
      hasTemporaryAuthCredential: (planId) =>
        Boolean(gateway.secretStore.getSecret(runtimeTemporaryAuthAccount(planId))?.trim()),
      consumeTemporaryAuthCredential: (planId) => {
        const account = runtimeTemporaryAuthAccount(planId);
        const secret = gateway.secretStore.getSecret(account);
        if (!secret?.trim()) throw new ValidationError({ message: "Temporary Gateway credential is unavailable." });
        gateway.secretStore.deleteSecret(account);
        return secret;
      },
      discardTemporaryAuthCredential: (planId) => gateway.secretStore.deleteSecret(runtimeTemporaryAuthAccount(planId)),
      webSearchCredentials: gateway.webSearchCredentials,
    }),
    new ProviderConnectionChangePlanAdapter({
      getSettings: () => gateway.getSettings(),
      getProviderConfig: (providerId) =>
        gateway.llmService.exportConfigFile().providers.find((provider) => provider.providerId === providerId),
      updateSettings: (input) => gateway.updateSettings(input),
      hasTemporarySecret: (planId, providerId) => owners.hasTemporaryProviderSecret(planId, providerId),
      hasTemporaryOAuthCredential: (...args) => owners.hasTemporaryProviderOAuthCredential(...args),
      promoteTemporarySecret: (planId, providerId, expectedRevision, storage, envVar) =>
        owners.promoteTemporaryProviderSecret(planId, providerId, expectedRevision, storage, envVar),
      promoteTemporaryOAuthCredential: (...args) => owners.promoteTemporaryProviderOAuthCredential(...args),
      removeProviderApiKey: async (providerId, expectedRevision, storage) => {
        const result = await gateway.deleteProviderSecret({ providerId, expectedRevision, storage });
        return {
          revision: result.revision,
          evidenceRefs: [`provider:${providerId}:secret_owner_revision:${result.revision}:removed:${storage ?? "all"}`],
        };
      },
      removeProviderOAuthCredential: async (providerId, expectedRevision) => {
        const settings = await gateway.getSettings();
        if (settings.revision !== expectedRevision) {
          throw new ConflictError({
            code: "WRITE_CONFLICT",
            message: "Provider settings changed before OAuth removal.",
            details: { expectedRevision, currentRevision: settings.revision },
          });
        }
        if (providerId !== "openai-codex") {
          throw new ValidationError({ message: "This OAuth provider does not expose a governed credential owner." });
        }
        gateway.llmService.deleteOpenAICodexOAuthCredential();
        return {
          revision: settings.revision,
          evidenceRefs: [`provider:${providerId}:oauth_owner_removed:settings_revision:${settings.revision}`],
        };
      },
      getProviderApiKeyStatus: (providerId) => gateway.getProviderSecretStatus(providerId),
      getProviderOAuthCredentialStatus: (providerId) => {
        if (providerId !== "openai-codex") {
          return { connected: false };
        }
        return gateway.llmService.getOpenAICodexOAuthStatus();
      },
      discardTemporarySecret: (planId, providerId) => owners.discardTemporaryProviderSecret(planId, providerId),
      discardTemporaryOAuthCredential: (planId, providerId) =>
        owners.discardTemporaryProviderOAuthCredential(planId, providerId),
      refreshLocalLoginReadiness: () => gateway.llmService.refreshClaudeCodeCliReadiness(),
      verifyProvider: (providerId) =>
        verifyProviderConnection(
          {
            getSettings: () => gateway.getSettings(),
            listModelsWithSource: (id) => gateway.llmService.listModelsWithSource(id),
            readSecretStatus: (id) => gateway.llmService.getProviderSecretStatus(id, { useCache: false }),
          },
          providerId,
        ),
    }),
    new ChannelConnectionChangePlanAdapter({
      getDefinition: (catalogId) => getChannelSetupDefinition(owners.channelSetupHost, catalogId),
      createDraft: (input) => createChannelSetupDraft(owners.channelSetupHost, input),
      getDraft: async (draftId) => await gateway.storage.channelSetupDrafts.get(draftId),
      updateDraft: (draftId, input) => updateChannelSetupDraft(owners.channelSetupHost, draftId, input),
      validateDraft: (draftId, expectedRevision) =>
        validateChannelSetupDraft(owners.channelSetupHost, draftId, expectedRevision),
      finalizeDraft: (draftId, expectedRevision) =>
        finalizeChannelSetupDraft(owners.channelSetupHost, draftId, expectedRevision),
      discardDraft: (draftId, expectedRevision) =>
        discardChannelSetupDraft(owners.channelSetupHost, draftId, expectedRevision),
      getConnection: async (connectionId) => await gateway.storage.integrationConnections.get(connectionId),
    }),
    new RuntimeRemediationChangePlanAdapter({
      getState: (remediationId) => gateway.storage.governedRemediations.getState(remediationId),
    }),
    new CapabilityCandidateChangePlanAdapter({
      getProposalDetail: (proposalId) => owners.capabilitySystem.getProposalDetail(proposalId),
      getCandidateDetail: (candidateId) => owners.capabilitySystem.getCandidateDetail(candidateId),
      promoteCandidate: (candidateId, expectedRevision, versionId, requesterId) =>
        owners.capabilitySystem.promoteCandidate(candidateId, expectedRevision, versionId, requesterId),
      revokeCandidate: (candidateId, expectedRevision, versionId, requesterId) =>
        owners.capabilitySystem.revokeCandidate(candidateId, expectedRevision, versionId, requesterId),
      rollbackCandidate: (candidateId, targetVersionId, expectedRevision, requesterId) =>
        owners.capabilitySystem.rollbackCandidate(candidateId, targetVersionId, expectedRevision, requesterId),
    }),
    new ImprovementCandidateChangePlanAdapter({
      getReview: (candidateId) => owners.improvements.getCuratorReviewItem(candidateId),
      activateCandidate: (candidateId, input) => owners.improvements.activateImprovementCandidate(candidateId, input),
      requestRollbackApproval: (activationId, input) =>
        owners.improvements.requestImprovementRollbackApproval(activationId, input),
    }),
    new ManagedSourceRegistrationChangePlanAdapter(owners.managedSources),
    new ProductSourceUpdateChangePlanAdapter({
      sourceUpdates: owners.productSourceUpdates,
      supervisor: productSourceApplySupervisor,
      isEnabled: async () => await gateway.isFeatureEnabled("productSourceEvolutionV1Enabled"),
      acceptAppliedBaseline: (input) => owners.managedSources.acceptAppliedBaseline(input),
      createProtectedApproval: async (plan, manifest) => {
        const approval = await gateway.createApproval({
          kind: "change_plan_protected_source_update",
          riskLevel: "danger",
          payload: {
            planId: plan.planId,
            manifestId: manifest.manifestId,
            manifestSha256: manifest.manifestSha256,
            patchSha256: manifest.patchSha256,
            rollbackSha256: manifest.rollbackSha256,
            protectedAreas: manifest.protectedAreas,
            priorApprovalRefs: plan.approvalRefs,
          },
          preview: {
            title: "Protected-core GoatCitadel source update",
            summary: plan.summary,
            changedFiles: manifest.changedFiles.map((item) => item.path),
            protectedAreas: manifest.protectedAreas,
          },
          rollbackNote: "Automatic compensation is limited to the exact rollback patch bound to this manifest.",
          linkage: changePlanApprovalLinkage(plan.origin, "change_plan_protected_source_update"),
          ...(plan.expiresAt ? { expiresAt: plan.expiresAt } : {}),
        });
        return approval.approvalId;
      },
    }),
  ]);
  const service = new EvolutionControlPlaneService({
    repository: gateway.storage.changePlans,
    adapters: evolutionAdapters,
    isEnabled: async () => await gateway.isFeatureEnabled("evolutionControlPlaneV1Enabled"),
    // The operator's opt-in never applies to a remote_hardened install, which never reads it.
    allowsOperatorApprovalSkip: () =>
      allowsOperatorApprovalSkip(gateway.config.assistant.deploymentProfile, () =>
        gateway.isFeatureEnabled("settingsApprovalSkipEnabled"),
      ),
    appendAudit: async (event, payload) => {
      await gateway.storage.audit.append("approvals", { event, ...payload });
    },
    publishRealtime: async (event, payload) => {
      await gateway.publishRealtime(event, "evolution_control_plane", payload, {
        eventClass: "operational_signal",
        eventAuthority: "retained_stream",
        links: {
          workspaceId: typeof payload.workspaceId === "string" ? payload.workspaceId : undefined,
          sessionId: typeof payload.sessionId === "string" ? payload.sessionId : undefined,
        },
      });
    },
    getApprovalDisposition: async (approvalId) => {
      try {
        return await readChangePlanApprovalDisposition(gateway.storage.approvals, approvalId);
      } catch (error) {
        if (error instanceof NotFoundError) return undefined;
        throw error;
      }
    },
    createApproval: async (plan) => {
      const approval = await gateway.createApproval({
        kind: "change_plan_effect",
        riskLevel: plan.risk === "danger" ? "danger" : "caution",
        payload: {
          planId: plan.planId,
          kind: plan.kind,
          scope: plan.scope,
          intentHash: plan.intentHash,
          targetOwnerId: plan.target.ownerId,
          targetResourceId: plan.target.resourceId,
          targetRevision: plan.target.expectedRevision,
          targetHash: plan.target.expectedHash,
          adapterId: plan.adapter.adapterId,
          adapterVersion: plan.adapter.version,
          actionSnapshotHash: plan.actionSnapshotHash,
          evidenceRefs: plan.evidenceRefs,
          rollbackRefs: plan.rollbackRefs,
        },
        preview: {
          title: plan.title,
          summary: plan.summary,
          impact: plan.impact,
          risk: plan.risk,
        },
        rollbackNote:
          "If this plan saved a way to undo the change, you can roll it back once the change has run. Rolling back uses only what this plan saved, and asks you to confirm first.",
        linkage: changePlanApprovalLinkage(plan.origin, "change_plan_effect"),
        ...(plan.expiresAt ? { expiresAt: plan.expiresAt } : {}),
      });
      return approval.approvalId;
    },
  });
  return { adapters: evolutionAdapters, service };
}

function changePlanApprovalLinkage(origin: ChangePlanRecord["origin"], actionType: string) {
  return {
    workspaceId: origin.workspaceId,
    ...(origin.sessionId ? { sessionId: origin.sessionId } : {}),
    ...(origin.turnId ? { turnId: origin.turnId } : {}),
    ...(origin.actorId ? { operatorId: origin.actorId } : {}),
    actionType,
  };
}
