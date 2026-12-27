import { provisionCanonicalChatBrowserSession } from "../browser-runtime-guardrails.js";
import { composeGatewayNativeWorkerHandler } from "./remote-worker-gateway-handler-composition.js";
import type { CompanionPrincipalPurpose, DatabaseCutoverRequest, LlmRuntimeConfig } from "@goatcitadel/contracts";
import type { GatewayRuntimeConfig } from "../config.js";
import type { GatewayRouteServices } from "./gateway-route-services.js";
import { GatewayService } from "./gateway-service.js";
import { createTriggerWebhookService, type TriggerWebhookService } from "./trigger-webhook-service.js";
import { getChannelStreamRuntime } from "./channel-stream-runtime-registry.js";
import { createGmailTriggerScheduler } from "./gmail-trigger-poller.js";
import { createTriggerDispatchService } from "./trigger-dispatch-service.js";
import { createTriggerManagementService, type TriggerManagementService } from "./trigger-management-service.js";
import type { McpRequesterResolverRegistryInput } from "./mcp-requester-resolution.js";
import type { CronRunSnapshot } from "./gateway/cron-automation-service.js";
import type { BrowserSessionRuntimeService } from "./browser-session-runtime-service.js";
import type { BrowserErrandService } from "./browser-errands/browser-errand-service.js";
import type { DesktopErrandHostPort } from "./desktop-errands/desktop-errand-service.js";
import type { LocalMcpFixtureTestService } from "../dev-diagnostics/local-mcp-fixture-test.js";
import type { ReviewReadinessService } from "./review-readiness-service.js";
import type { ProjectCodeReviewService } from "./project-code-review-service.js";
import type { RuntimeAuthorityProjectionService } from "./runtime-authority-projection-service.js";
import type { MutationIdempotencyStore } from "./mutation-idempotency-store.js";
import type { SharedHostLifecycleAdmissionPort } from "./shared-host-lifecycle-service.js";
import type { WorkPassportService } from "./work-passport-service.js";
import type { EngineeringLearningService } from "./engineering-learning-service.js";
import type { RemoteWorkerNativeRequestHandler } from "./remote-worker-native-tls-listener.js";
import type { EnabledRemoteWorkerRuntimeConfig } from "./remote-worker-runtime-config.js";

type GatewayLogger = {
  debug: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
};

export interface GatewayRuntimePort {
  readonly browserSessionRuntimeService: BrowserSessionRuntimeService;
  provisionChatBrowserSession(
    sessionId: string,
    actorId: string,
  ): ReturnType<BrowserSessionRuntimeService["provisionForChat"]>;
  readonly browserErrandService: Pick<
    BrowserErrandService,
    "getStatus" | "stop" | "finish" | "continuation" | "canReadChromeHandoff" | "remote"
  >;
  readonly localMcpFixtureTest: LocalMcpFixtureTestService;
  readonly mutationIdempotencyStore: MutationIdempotencyStore;
  inboundTriggersEnabled(): Promise<boolean>;
  readonly triggerWebhookService: TriggerWebhookService;
  readonly triggerManagementService: TriggerManagementService;
  readonly reviewReadinessService: ReviewReadinessService;
  readonly projectCodeReviewService: ProjectCodeReviewService;
  readonly runtimeAuthorityProjectionService: RuntimeAuthorityProjectionService;
  readonly workPassportService: WorkPassportService;
  readonly engineeringLearningService: EngineeringLearningService;
  readonly routeServices: GatewayRouteServices;
  createRemoteWorkerAdmissionNativeRequestHandler(
    config: EnabledRemoteWorkerRuntimeConfig,
  ): Promise<RemoteWorkerNativeRequestHandler | undefined>;
  attachDevDiagnosticsLogger(logger: GatewayLogger): void;
  init(): Promise<void>;
  initCritical(): Promise<void>;
  startDeferredInit(signal?: AbortSignal): Promise<void>;
  recordDevDiagnostic(input: unknown): void;
  getOnboardingStartupState(): { completed?: boolean };
  stopExternalAdmission?(): Promise<void>;
  close(): Promise<void>;
}

export interface GatewayAuthValidationPort {
  getOnboardingStartupState(): { completed?: boolean };
  validateDeviceAccessToken(
    token: string,
  ): Promise<
    { actorId: string; deviceId: string; grantId: string; principalPurpose: CompanionPrincipalPurpose } | undefined
  >;
  validateCompanionAccessToken(token: string): Promise<
    | {
        actorId: string;
        deviceId: string;
        grantId: string;
        sessionId: string;
        principalPurpose: CompanionPrincipalPurpose;
      }
    | undefined
  >;
  verifyCompanionRequestSignature(input: unknown): Promise<void>;
}

export type GatewayRuntimeInstance = GatewayRuntimePort & GatewayAuthValidationPort;

export interface GatewayAdminPort extends GatewayRuntimePort, GatewayAuthValidationPort {
  createBackup(input: { name?: string; outputPath?: string }): Promise<unknown>;
  findCronRunById(runId: string): Promise<CronRunSnapshot | undefined>;
  getAuthCredentialPlan(): unknown;
  getLlmConfig(): LlmRuntimeConfig;
  getRetentionPolicy(): unknown;
  listBackups(limit?: number): Promise<unknown>;
  pruneRetention(input: { dryRun?: boolean }): Promise<unknown>;
  readSettingsRevision(): number;
  resolveGatewayInstallToken(input: {
    token?: string;
    generateWhenMissing?: boolean;
    persistToEnv?: boolean;
  }): Promise<unknown>;
  runCronJobNow(jobId: string): Promise<{ jobId: string; runId: string; status: "ok" | "pending" }>;
  runDatabaseCutover(input: DatabaseCutoverRequest): Promise<unknown>;
  updateRetentionPolicy(input: {
    realtimeEventsDays?: number;
    backupsKeep?: number;
    transcriptsDays?: number;
    auditDays?: number;
  }): unknown;
  verifyDatabaseCutover(input: { source: string; target?: string }): Promise<unknown>;
}

export interface GatewayRuntimeFactoryOptions {
  sharedHostLifecycle?: SharedHostLifecycleAdmissionPort;
  /** Trusted composition input only; the stock application registers no resolvers. */
  mcpRequesterResolvers?: McpRequesterResolverRegistryInput;
  /** Local launcher composition only. Standalone gateways supply no Windows host. */
  desktopErrandHost?: DesktopErrandHostPort;
}

export function createGatewayRuntime(
  config: GatewayRuntimeConfig,
  options: GatewayRuntimeFactoryOptions = {},
): GatewayRuntimeInstance {
  return createGatewayRuntimeFacade(new GatewayService(config, options));
}

export function createGatewayAdminRuntime(config: GatewayRuntimeConfig): GatewayAdminPort {
  const gateway = new GatewayService(config);
  return {
    ...createGatewayRuntimeFacade(gateway),
    createBackup: (input) => gateway.createBackup(input),
    findCronRunById: (runId) => gateway.cronAutomationService.findCronRunById(runId),
    getAuthCredentialPlan: () => gateway.getAuthCredentialPlan(),
    getLlmConfig: () => gateway.getLlmConfig(),
    getRetentionPolicy: () => gateway.getRetentionPolicy(),
    listBackups: (limit) => gateway.listBackups(limit),
    pruneRetention: (input) => gateway.pruneRetention(input),
    readSettingsRevision: () => gateway.readSettingsRevision(),
    resolveGatewayInstallToken: (input) => gateway.resolveGatewayInstallToken(input),
    runCronJobNow: (jobId) => gateway.cronAutomationService.runCronJobNow(jobId),
    runDatabaseCutover: (input) => gateway.runDatabaseCutover(input),
    updateRetentionPolicy: (input) => gateway.updateRetentionPolicy(input),
    verifyDatabaseCutover: (input) => gateway.verifyDatabaseCutover(input),
  };
}

function createGatewayRuntimeFacade(gateway: GatewayService): GatewayRuntimeInstance {
  // Resolved at call time so admin/cron runtimes that only init() never construct the stream runtime.
  const channelStreams = () => getChannelStreamRuntime(gateway);
  const triggerDispatch = createTriggerDispatchService(gateway);
  const inboundTriggersEnabled = triggerDispatch.enabled;
  const gmailTriggers = createGmailTriggerScheduler(gateway, triggerDispatch.accept, fetch, inboundTriggersEnabled);
  return {
    get browserSessionRuntimeService() {
      return gateway.browserSessionRuntimeService;
    },
    async provisionChatBrowserSession(sessionId, actorId) {
      return provisionCanonicalChatBrowserSession(gateway, sessionId, actorId);
    },
    get browserErrandService() {
      return gateway.browserErrandService;
    },
    get localMcpFixtureTest() {
      return gateway.localMcpFixtureTest;
    },
    inboundTriggersEnabled,
    triggerWebhookService: createTriggerWebhookService(gateway, triggerDispatch.accept),
    triggerManagementService: createTriggerManagementService(gateway, triggerDispatch.accept),
    get mutationIdempotencyStore() {
      return gateway.mutationIdempotencyStore;
    },
    get reviewReadinessService() {
      return gateway.reviewReadinessService;
    },
    get projectCodeReviewService() {
      return gateway.projectCodeReviewService;
    },
    get runtimeAuthorityProjectionService() {
      return gateway.runtimeAuthorityProjectionService;
    },
    get workPassportService() {
      return gateway.workPassportService;
    },
    get engineeringLearningService() {
      return gateway.engineeringLearningService;
    },
    get routeServices() {
      return gateway.routeServices;
    },
    createRemoteWorkerAdmissionNativeRequestHandler: (config) => composeGatewayNativeWorkerHandler(gateway, config),
    attachDevDiagnosticsLogger: (logger) => gateway.attachDevDiagnosticsLogger(logger),
    close: async () => {
      await Promise.all([gmailTriggers.close(), triggerDispatch.close()]);
      await channelStreams().close();
      await gateway.close();
    },
    getOnboardingStartupState: () => gateway.getOnboardingStartupState(),
    init: () => gateway.init(),
    initCritical: () => gateway.initCritical(),
    recordDevDiagnostic: (input) =>
      gateway.recordDevDiagnostic(input as Parameters<GatewayService["recordDevDiagnostic"]>[0]),
    stopExternalAdmission: async () => {
      await Promise.all([gmailTriggers.close(), triggerDispatch.close()]);
      await channelStreams().close();
      await gateway.stopExternalAdmission();
    },
    startDeferredInit: async (signal) => {
      const { discordRuntimeService } = gateway;
      // Serving path only, installed before deferred init connects Discord:
      // voice-only Discord messages are dropped before pairing/allowlist side
      // effects unless inbound channel voice is on (the bridge re-checks).
      discordRuntimeService.setVoiceInboundGate(
        async () => await gateway.isFeatureEnabled("channelVoiceInboundV1Enabled"),
      );
      // A saved Discord bot token is a secure-storage reference; the runtime reads this connection's own key through
      // the same custody read a send uses, and an unset reader leaves such a connection down.
      discordRuntimeService.setSecretReferenceReader((secretRef, owner) =>
        gateway.resolveConnectionSecret({ ref: secretRef }, "ref", "refEnv", undefined, owner),
      );
      await gateway.startDeferredInit(signal);
      // Persistent channel streams start only on the serving path, never for admin/cron CLIs that call init().
      if (!signal?.aborted) {
        await channelStreams().sync();
        if (!signal?.aborted) {
          triggerDispatch.start();
          gmailTriggers.start();
        }
      }
    },
    validateCompanionAccessToken: (token) => gateway.validateCompanionAccessToken(token),
    validateDeviceAccessToken: (token) => gateway.validateDeviceAccessToken(token),
    verifyCompanionRequestSignature: (input) =>
      gateway.verifyCompanionRequestSignature(
        input as Parameters<GatewayService["verifyCompanionRequestSignature"]>[0],
      ),
  };
}
