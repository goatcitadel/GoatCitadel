import {
  generateRegisteredImage,
  getImageProviderDescriptor,
  type PaidImageProviderId,
} from "./media-generation/image-providers.js";
import {
  getVideoProviderDescriptor,
  pollRegisteredVideo,
  submitRegisteredVideo,
  type VideoOperationHandle,
  type VideoProviderSend,
} from "./media-generation/video-providers.js";
import { isOpenEndedReply, markProgressOnlyFrame } from "./chat-open-ended-reply.js";
import { dispatchTrackedMultipartRequest } from "./llm-multipart-dispatch.js";
/* eslint-disable max-lines -- LLM transport and provider normalization are intentionally centralized until provider seams are split further. */
import { createHash, randomUUID } from "node:crypto";
import { lookup as nodeDnsLookup, type LookupAddress, type LookupOptions } from "node:dns";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import {
  logger,
  ModelUsageAccountingService,
  ModelUsageDispatchUncertainError,
  ModelUsageSettlementError,
  type ModelUsageAttemptHandle,
  type BeginModelUsageDispatchInput,
} from "@goatcitadel/gateway-core";
import { assertExistingPathRealpathAllowed, assertHostAllowed } from "@goatcitadel/policy-engine";
import { readBoundedResponseText } from "./bounded-response-reader.js";
import { parseProviderJsonResponse } from "./llm-response-parsing.js";
import { fetchLlmProvider } from "./llm-provider-fetch.js";
import { modelSupportsDeferredToolLoading, stripDeferredToolLoading } from "./llm-deferred-tool-loading.js";
import { attachRetryAfter } from "./provider-retry-after.js";
import { streamSsePayloads } from "./provider-sse-frames.js";
import {
  LlmDispatchGuardScope,
  LlmDispatchGuardRejectedError,
  type LlmDispatchGuard,
  type LlmDispatchGuardInput,
  type LlmDispatchLineage,
  type LlmDispatchRoute,
} from "./llm-dispatch-guard.js";
import type { DispatchBilling } from "./daily-spending-limit.js";
import { isRouteLocalProvider } from "./chat-route-local-ward.js";
import { extractProviderOwnedOutputCapErrorText, resolveOutputCapRecovery } from "./llm-output-cap-recovery.js";
import { Agent, ProxyAgent } from "undici";
import type { Dispatcher } from "undici";
import type {
  ChatCompletionRequest,
  ChatCompletionReasoningEffort,
  ChatCompletionReasoningReceipt,
  ChatCompletionResponse,
  ChatThinkingLevel,
  ChatProviderFailureRecord,
  ImageGenerationRequest,
  ImageGenerationResponse,
  VideoGenerationProviderId,
  VideoGenerationRequest,
  LlmProviderRequestAuthConfig,
  LlmProviderRequestConfig,
  LlmProviderRequestProxyAuthConfig,
  LlmProviderRequestTlsConfig,
  LlmApiStyle,
  LlmConfigFile,
  LlmModelDiscoverySource,
  LlmModelMetadataManifest,
  LlmModelReasoningMetadata,
  LlmModelRecord,
  LlmModelPreviewRequest,
  LlmModelPreviewResponse,
  LlamaCppRuntimeStatus,
  ModelUsageAttributionContext,
  LlmProviderConfig,
  LlmProviderAuthReadiness,
  LlmProviderCapabilities,
  ProviderModelCatalogSnapshot,
  LlmProviderSummary,
  LlmRuntimeConfig,
} from "@goatcitadel/contracts";
import {
  canonicalJsonString,
  CLAUDE_CODE_CLI_EGRESS_BASE_URL,
  ConflictError,
  describeAwsAuthModeApiStyleMismatch,
  describeClaudeCodeCliApiStyleMismatch,
  findProviderTemplate,
  inferProviderForModelId,
  isSubscriptionAuthMode,
  providerAllowsForeignModelIds,
  providerRecognizesModelId,
  SECRET_REDACTION_MARKER,
} from "@goatcitadel/contracts";
import { clampSummaryReserveTokens, type ClampSummaryReserveResult } from "./chat-compaction.js";
import { sanitizeMessages, stripInternalToolEffectMetadataForProvider } from "./chat-message-sanitize.js";
import { loadLlmModelMetadataManifest, lookupExactModelMetadata, lookupModelMetadata } from "./llm-model-metadata.js";
import {
  GoogleCloudAuthService,
  type GoogleCloudCredentialSource,
  type GoogleCloudCredentialType,
} from "./google-cloud-auth-service.js";
import { withSentAnthropicEffort } from "./anthropic-reasoning-budget.js";
import { withoutTemperatureProviderRefuses } from "./llm-preferred-temperature.js";
import { resolveLlmReasoningProfile, resolveReasoningCapability } from "./llm-reasoning-profile.js";
import {
  isLocalQwenModel,
  localModelReasoningEfforts,
  orderLocalChatMessages,
  QWEN_THINKING_OFF,
} from "./local-chat-prompt.js";
import { managedQwenPayload, readyQwenProbe } from "./qwen-chat-cache.js";
import { anthropicProviderAdapter } from "./llm-provider-anthropic.js";
import { bedrockProviderAdapter } from "./llm-provider-bedrock.js";
import {
  checkClaudeCodeCliReadiness,
  claudeCodeCliProviderAdapter,
  createClaudeCodeCliRuntime,
  isClaudeCodeCliToolBridgeEnabled,
  peekClaudeCodeCliReadiness,
  reapClaudeCodeCliWarm,
  type ClaudeCodeCliRuntime,
  type ClaudeCodeCliRuntimeOptions,
} from "./llm-provider-claude-code-cli.js";
import type { ClaudeCodeCliReadinessResult } from "./claude-code-cli-readiness.js";
import {
  createLlmProviderAdapterRegistry,
  type LlmProviderAdapterHost,
  type LlmProviderAdapterRegistry,
  type LlmProviderJsonRequestInput,
  type LlmProviderRequestTarget,
  type LlmProviderResolution,
  type LlmTrackedJsonDispatch,
  type LlmTrackedProcessDispatch,
  type LlmTrackedProcessDispatchInput,
} from "./llm-provider-adapter.js";
import {
  applyEstimatedCostToChatResponse,
  applyEstimatedCostToStreamChunk,
  observeProviderUsageWithTrustedEstimate,
  resolveModelPricingLineage,
} from "./llm-pricing.js";
import {
  OpenAICodexOAuthService,
  type OpenAICodexDevicePollResponse,
  type OpenAICodexDeviceStartResponse,
  type OpenAICodexOAuthStatus,
} from "./openai-codex-oauth-service.js";
import {
  isSecretStoreUnavailableLikeError,
  SecretStoreReadWouldBlockError,
  SecretStoreService,
  SecretStoreUnavailableError,
} from "./secret-store-service.js";

const log = logger.child("llm-service");
const MAX_PROVIDER_ERROR_BODY_BYTES = 64 * 1024;
const PROVIDER_ERROR_BODY_TIMEOUT_MS = 5000;
// How long an operator read waits for the background keychain-presence pass before
// showing what is already known; the pass keeps running.
const KEYCHAIN_PRESENCE_WAIT_MS = 3000;
// After a pass that could not read the keychain, the next operator read retries after this long.
const KEYCHAIN_PRESENCE_RETRY_MS = 60_000;
const MAX_PROVIDER_SSE_BYTES = 16 * 1024 * 1024;
// OpenAI-compatible and local servers send about one token per SSE event, and
// Responses Lite emits thousands of reasoning/control deltas before visible
// output. The byte cap above is the real memory bound.
const MAX_PROVIDER_SSE_EVENTS = 64 * 1024;
// The ChatGPT Codex catalog requires a semantic client version to select compatible models.
const OPENAI_CODEX_CATALOG_CLIENT_VERSION = "1.0.0";

export interface LlmRuntimeUpdateInput {
  activeProviderId?: string;
  activeModel?: string;
  defaultThinkingLevel?: ChatThinkingLevel;
  utilityProviderId?: string;
  utilityModel?: string;
  upsertProvider?: {
    providerId: string;
    label?: string;
    baseUrl?: string;
    apiStyle?: LlmApiStyle;
    defaultModel?: string;
    authMode?: LlmProviderConfig["authMode"];
    apiKey?: string;
    apiKeyEnv?: string;
    request?: LlmProviderRequestConfig;
    headers?: Record<string, string>;
    googleCloud?: LlmProviderConfig["googleCloud"];
    capabilities?: LlmProviderConfig["capabilities"];
  };
}

type ResolvedProvider = LlmProviderResolution & {
  apiKeyFromKeychain?: true;
  localDispatchKeySource?: LlmProviderSecretStatus["apiKeySource"];
  credentialType?: GoogleCloudCredentialType;
  credentialSource?: GoogleCloudCredentialSource;
};

interface ModelDiscoveryResult {
  items: LlmModelRecord[];
  source: LlmModelDiscoverySource;
  catalogStatus?: "fresh" | "stale";
  warning?: string;
}

interface ModelDiscoveryCacheEntry {
  cachedAt: number;
  result: ModelDiscoveryResult;
  origin: "memory" | "disk";
}

interface ModelDiscoveryCacheKeys {
  exact: string;
  persisted: string;
}

interface PersistedModelCatalogFile {
  version: 1;
  snapshots: ProviderModelCatalogSnapshot[];
}

export interface LlmServiceOptions {
  networkAllowlist?: string[];
  enforceNetworkAllowlist?: boolean;
  tlsPathPolicy?: {
    writeJailRoots: string[];
    readOnlyRoots: string[];
  };
  secretStore?: SecretStoreService;
  openAICodexOAuthFetch?: typeof fetch;
  /**
   * Explicit path to the LLM model metadata manifest. Highest precedence.
   * Falls back to `GOATCITADEL_LLM_MODEL_METADATA_PATH` then a default path
   * colocated with `configFilePath` (or `config/llm-model-metadata.json`).
   */
  modelMetadataPath?: string;
  /**
   * Optional path of the provider config file. Used to derive the default
   * model metadata manifest path when `modelMetadataPath` is unset.
   */
  configFilePath?: string;
  /**
   * Optional secret-free model catalog cache path. When present, startup can
   * serve a stale local catalog immediately and refresh provider metadata
   * after readiness instead of blocking on remote model discovery.
   */
  modelCatalogCachePath?: string;
  /**
   * Optional DNS lookup override used by the provider request dispatcher's
   * DNS-rebinding-safe guard. Defaults to Node's `dns.lookup`. Injected in
   * tests to simulate a host that resolves to a private/metadata address at
   * fetch time; production leaves this unset.
   */
  dnsLookup?: ProviderDnsLookupFn;
  /**
   * Process-local authority for the canonical llama.cpp runtime. The Gateway
   * implementation binds the configured provider endpoint to the runtime
   * endpoint before acquiring; arbitrary provider URLs never reach the owner.
   */
  localServiceLeaseAcquirer?: LlmLocalServiceLeaseAcquirer;
  /** A live, process-local observation from the same owner as the llama.cpp lease. */
  managedChat?: { status(): LlamaCppRuntimeStatus | undefined; reserve(): void };
  /** Canonical per-network-attempt accounting owner. */
  modelUsageAccounting?: ModelUsageAccountingService;
  /** Overrides for the local Claude Code CLI provider (`claude-code-cli`); tests inject a fake spawn. */
  claudeCli?: ClaudeCodeCliRuntimeOptions;
  /** Read per call: whether the Claude Code CLI provider may call Gateway tools through the MCP bridge. Absent means off. */
  claudeCliToolBridgeEnabled?: () => boolean;
  /** Read per call: whether a bridged Claude Code CLI tool step may park its process for a warm continuation. Absent means off. */
  claudeCliWarmContinuationEnabled?: () => boolean;
  /** Injected only for deterministic auth integration tests. */
  googleCloudAuthService?: GoogleCloudAuthService;
}

/**
 * Policy backstop evaluated before every tracked provider dispatch, whether or
 * not a governed dispatch scope is active (the Citadel Ward `model.chat.*`
 * check). It is shaped so it can also serve as an `LlmDispatchGuard`.
 */
export interface LlmDispatchWardInput {
  readonly attribution: ModelUsageAttributionContext;
  readonly route: Pick<LlmDispatchRoute, "providerId">;
  readonly providerBaseUrl?: string;
  readonly proxyOrigin?: string;
}

export type LlmDispatchWardGuard = (input: LlmDispatchWardInput) => Promise<void>;

export interface LlmLocalServiceLease {
  release(): void | Promise<void>;
}

export interface LlmLocalServiceLeaseRequest {
  providerId: string;
  baseUrl: string;
  purpose: "chat_completion" | "model_discovery";
  signal?: AbortSignal;
}

export type LlmLocalServiceLeaseAcquirer = (
  request: LlmLocalServiceLeaseRequest,
) => Promise<LlmLocalServiceLease | undefined>;

export interface LlmProviderSecretStatusOptions {
  includeKeychain?: boolean;
  useCache?: boolean;
  /**
   * Operator-facing views only (Settings, the Chat model picker). When the keychain is not
   * read live, report a keychain key known from one earlier read per provider or a Gateway
   * save/delete. Boot, catalog prewarm and runtime reads leave this off so they never add
   * keychain reads, which block on Windows.
   */
  includeKnownKeychainPresence?: boolean;
}

export interface LlmListProvidersOptions extends LlmProviderSecretStatusOptions {
  includeKeychainForProviderId?: string;
  /** Start a background probe for probe-backed readiness (the local Claude Code CLI) that has none yet. */
  warmProbedReadiness?: boolean;
}

interface RuntimeConfigReadOptions {
  includeKeychainForActiveProvider?: boolean;
  useCache?: boolean;
  includeKnownKeychainPresence?: boolean;
}

type ModelDefaults = Pick<LlmRuntimeConfig, "activeProviderId" | "activeModel" | "defaultThinkingLevel"> & {
  providers: Pick<LlmProviderSummary, "providerId" | "defaultModel" | "capabilities">[];
};

type ToolCatalogProviders = Pick<LlmRuntimeConfig, "activeProviderId"> & {
  providers: Pick<LlmProviderSummary, "providerId" | "baseUrl" | "hasApiKey">[];
};

export interface LlmProviderSecretStatus {
  providerId: string;
  hasApiKey: boolean;
  apiKeySource: "inline" | "env" | "keychain" | "none";
  hasKeychainSecret: boolean;
  apiKeyRef?: string;
}

interface SecretStatusCacheEntry {
  status: LlmProviderSecretStatus;
  cachedAt: number;
}

function normalizeConfiguredActiveModel(model: string | undefined): string | undefined {
  const trimmed = model?.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeConfiguredProviderId(providerId: string | undefined): string | undefined {
  const trimmed = providerId?.trim();
  return trimmed ? trimmed : undefined;
}

function resolveProviderEnvironmentValue(
  configured: string | undefined,
  envName: string | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const direct = configured?.trim();
  if (direct) return direct;
  const key = envName?.trim();
  return key ? env[key]?.trim() || undefined : undefined;
}

const DISALLOWED_BASE_HOSTS = new Set(["0.0.0.0", "169.254.169.254", "metadata.google.internal", "100.100.100.200"]);
const SECRET_STATUS_CACHE_TTL_MS = 60_000;
type UndiciAgentConnectOptions = Exclude<
  NonNullable<NonNullable<ConstructorParameters<typeof Agent>[0]>["connect"]>,
  (...args: unknown[]) => unknown
>;
type UndiciProxyTlsOptions = Extract<ConstructorParameters<typeof ProxyAgent>[0], object>["requestTls"];
type UndiciConnectOptions = UndiciAgentConnectOptions & UndiciProxyTlsOptions;
type FetchRequestInitWithDispatcher = RequestInit & { dispatcher?: Dispatcher };

// Node-style `dns.lookup` callback signature (what undici's `connect.lookup`
// expects). Kept structurally identical to `node:dns`'s `lookup` so the real
// resolver drops straight in and tests can inject a rebinding resolver.
export type ProviderDnsLookupFn = (
  hostname: string,
  options: LookupOptions,
  callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
) => void;

/** A server on this computer sends no bill, unless its model has a known price (a proxy in front of a paid one). */
function resolveUsagePool(provider: LlmProviderConfig, model: string): "standard" | "subscription" | "local" {
  if (isSubscriptionAuthMode(resolveProviderAuthMode(provider))) return "subscription";
  const { providerId } = provider;
  if (isLocalBillingProvider(providerId)) return "local";
  const priced = resolveModelPricingLineage(providerId, model) !== undefined;
  return isRouteLocalProvider(provider) && !priced ? "local" : "standard";
}

export class LlmService {
  private static readonly MODEL_DISCOVERY_TTL_MS = 60_000;
  private readonly providers = new Map<string, LlmProviderConfig>();
  private readonly secretStore: SecretStoreService;
  private readonly openAICodexOAuth: OpenAICodexOAuthService;
  private readonly googleCloudAuth: GoogleCloudAuthService;
  private readonly claudeCodeCli: ClaudeCodeCliRuntime;
  private readonly secretStatusCache = new Map<string, SecretStatusCacheEntry>();
  // Whether each provider has a keychain key, as of the last real keychain read or a
  // Gateway save/delete. The provider list reads the keychain only for the active
  // provider; this lets every other keychain-backed provider still show as configured
  // without a keychain read per list. Filled once, lazily, on the first list.
  private readonly keychainPresence = new Map<string, boolean>();
  // One background pass of off-thread keychain reads; a config replace starts a new epoch.
  private keychainPresenceWarm: Promise<void> | undefined;
  private keychainPresenceEpoch = 0;
  private keychainPresenceRetryAt = 0;
  private readonly modelDiscoveryCache = new Map<string, ModelDiscoveryCacheEntry>();
  private readonly modelCatalogRefreshAttemptAt = new Map<string, number>();
  private modelCatalogGeneration = 0;
  private openAICodexModelCatalogGeneration = 0;
  // Per-process opaque tokens that key the in-memory model-discovery cache by credential WITHOUT
  // deriving anything from the API key. A fast unsalted digest of a credential is exactly what CodeQL
  // js/insufficient-password-hash flags, and a slow KDF would be wrong on this hot, in-memory path;
  // this token is random, stable per key for cache hits, reveals nothing about the key, and is cleared
  // with the cache on config change.
  private readonly modelDiscoveryAuthTokens = new Map<string, string>();
  private readonly modelDiscoveryInFlight = new Map<string, Promise<ModelDiscoveryResult>>();
  private readonly requestDispatcherCache = new Map<string, Dispatcher>();
  private readonly providerAdapters: LlmProviderAdapterRegistry = createLlmProviderAdapterRegistry([
    anthropicProviderAdapter,
    bedrockProviderAdapter,
    claudeCodeCliProviderAdapter,
  ]);
  private readonly providerAdapterHost: LlmProviderAdapterHost = {
    claudeCodeCliRuntime: () => this.claudeCodeCli,
    beginTrackedDispatch: (input) => this.beginTrackedProcessDispatch(input),
    buildRequestTarget: (resolved, purpose, endpointUrl) => this.buildRequestTarget(resolved, purpose, endpointUrl),
    postJsonRequest: (input) => this.postTrackedJsonRequest(input),
    retryOutputCapFailure: (input) => this.retryTrackedOutputCapFailure(input),
  };
  private networkAllowlist: string[];
  private enforceNetworkAllowlist: boolean;
  private readonly tlsPathPolicy: LlmServiceOptions["tlsPathPolicy"];
  private readonly dnsLookup: ProviderDnsLookupFn;
  private activeProviderId: string;
  private activeModel: string;
  private defaultThinkingLevel: ChatThinkingLevel;
  private utilityProviderId: string;
  private utilityModel: string;
  private readonly modelMetadata: LlmModelMetadataManifest;
  private readonly modelCatalogCachePath: string | undefined;
  private modelCatalogWriteQueue: Promise<void> = Promise.resolve();
  private readonly localServiceLeaseAcquirer: LlmLocalServiceLeaseAcquirer | undefined;
  private readonly managedChat: LlmServiceOptions["managedChat"];
  private readonly modelUsageAccounting: ModelUsageAccountingService | undefined;
  private readonly dispatchGuardScope = new LlmDispatchGuardScope();
  private dispatchWardGuard: LlmDispatchWardGuard | undefined;

  public constructor(
    config: LlmConfigFile,
    private readonly env: NodeJS.ProcessEnv = process.env,
    options: LlmServiceOptions = {},
  ) {
    this.secretStore = options.secretStore ?? new SecretStoreService();
    this.openAICodexOAuth = new OpenAICodexOAuthService(this.secretStore, options.openAICodexOAuthFetch ?? fetch);
    this.googleCloudAuth = options.googleCloudAuthService ?? new GoogleCloudAuthService({ env: this.env });
    this.claudeCodeCli = createClaudeCodeCliRuntime(this.env, options);
    this.networkAllowlist = [...(options.networkAllowlist ?? [])];
    this.enforceNetworkAllowlist = options.enforceNetworkAllowlist ?? true;
    this.tlsPathPolicy = options.tlsPathPolicy;
    this.dnsLookup = options.dnsLookup ?? nodeDnsLookup;
    this.localServiceLeaseAcquirer = options.localServiceLeaseAcquirer;
    this.managedChat = options.managedChat;
    this.modelUsageAccounting = options.modelUsageAccounting;
    this.activeProviderId = "";
    this.activeModel = "";
    this.defaultThinkingLevel = config.defaultThinkingLevel ?? "standard";
    this.utilityProviderId = "";
    this.utilityModel = "";
    this.modelCatalogCachePath = options.modelCatalogCachePath ?? this.env.GOATCITADEL_LLM_MODEL_CATALOG_CACHE_PATH;

    const metadataPath =
      options.modelMetadataPath ??
      this.env.GOATCITADEL_LLM_MODEL_METADATA_PATH ??
      defaultModelMetadataPath(options.configFilePath);
    const { manifest, errors } = loadLlmModelMetadataManifest(metadataPath);
    for (const message of errors) {
      log.warn(message, { path: metadataPath });
    }
    this.modelMetadata = manifest;

    for (const provider of config.providers) {
      this.providers.set(provider.providerId, normalizeProvider(provider));
    }

    if (this.providers.size === 0) {
      throw new Error("LLM configuration must include at least one provider");
    }
    this.hydrateModelDiscoveryCacheFromDisk();

    const configuredUtilityProviderId = normalizeConfiguredProviderId(config.utilityProviderId);
    if (configuredUtilityProviderId && this.providers.has(configuredUtilityProviderId)) {
      this.utilityProviderId = configuredUtilityProviderId;
      this.utilityModel = config.utilityModel?.trim() ?? "";
    }

    const configuredActiveProviderId = normalizeConfiguredProviderId(config.activeProviderId);
    if (!configuredActiveProviderId) {
      return;
    }

    const active = this.providers.get(configuredActiveProviderId);
    if (!active) {
      throw new Error(`Unknown LLM provider: ${configuredActiveProviderId}`);
    }

    this.activeProviderId = active.providerId;
    this.activeModel =
      resolveConfiguredModelForProvider(active, config.activeModel, {
        fallbackModel: active.defaultModel,
        onMismatch: "fallback",
      }) ?? "";
  }

  public updateNetworkAllowlist(allowlist: string[], options?: { enforce?: boolean }): void {
    this.networkAllowlist = [...allowlist];
    if (options?.enforce !== undefined) {
      this.enforceNetworkAllowlist = options.enforce;
    }
    this.clearRequestDispatcherCache();
  }

  public listProviders(options: LlmListProvidersOptions = {}): LlmProviderSummary[] {
    return this.projectProviders(Array.from(this.providers.values()), options);
  }

  private projectProviders(configured: LlmProviderConfig[], options: LlmListProvidersOptions): LlmProviderSummary[] {
    const includeKeychainDefault = options.includeKeychain ?? false;
    return configured.map((provider) => {
      const includeKeychain =
        options.includeKeychainForProviderId === provider.providerId ? true : includeKeychainDefault;
      const authMode = resolveProviderAuthMode(provider);
      const oauthStatus = isOpenAICodexProvider(provider)
        ? this.openAICodexOAuth.getRecentStatus(options.useCache === false ? 0 : SECRET_STATUS_CACHE_TTL_MS)
        : undefined;
      const googleAuthReadiness =
        authMode === "google-adc"
          ? this.googleCloudAuth.inspectReadiness({
              providerId: provider.providerId,
              credentialMode: "adc",
              projectId: resolveProviderEnvironmentValue(
                provider.googleCloud?.projectId,
                provider.googleCloud?.projectIdEnv,
                this.env,
              ),
              location: resolveProviderEnvironmentValue(
                provider.googleCloud?.location,
                provider.googleCloud?.locationEnv,
                this.env,
              ),
              endpointId: provider.googleCloud?.endpointId,
            })
          : undefined;
      const cliAuthReadiness =
        authMode === "claude-code-cli-login"
          ? projectClaudeCodeCliAuthReadiness(peekClaudeCodeCliReadiness(this.claudeCodeCli))
          : undefined;
      if (cliAuthReadiness?.reasonCode === "claude_cli_not_probed" && options.warmProbedReadiness) {
        void checkClaudeCodeCliReadiness(this.claudeCodeCli).catch(() => undefined);
      }
      const status = cliAuthReadiness
        ? {
            providerId: provider.providerId,
            hasApiKey: cliAuthReadiness.status === "ready",
            apiKeySource: "none" as const,
            hasKeychainSecret: false,
            apiKeyRef: undefined,
          }
        : googleAuthReadiness
          ? {
              providerId: provider.providerId,
              hasApiKey: googleAuthReadiness.status === "configured" || googleAuthReadiness.status === "ready",
              apiKeySource: "none" as const,
              hasKeychainSecret: false,
              apiKeyRef: undefined,
            }
          : oauthStatus
            ? {
                providerId: provider.providerId,
                hasApiKey: oauthStatus.connected,
                apiKeySource: oauthStatus.connected ? ("keychain" as const) : ("none" as const),
                hasKeychainSecret: oauthStatus.connected,
                apiKeyRef: oauthStatus.connected ? "keychain:goatcitadel:provider:openai-codex:oauth" : undefined,
              }
            : this.getProviderSecretStatus(provider.providerId, {
                includeKeychain,
                useCache: options.useCache,
                includeKnownKeychainPresence: options.includeKnownKeychainPresence,
              });
      return {
        providerId: provider.providerId,
        label: provider.label,
        baseUrl: provider.baseUrl,
        apiStyle: provider.apiStyle,
        resolvedApiStyle: resolveProviderExecutionApiStyle(provider, provider.defaultModel),
        defaultModel: provider.defaultModel,
        authMode,
        googleCloud: provider.googleCloud,
        oauthStatus,
        authReadiness: cliAuthReadiness ?? googleAuthReadiness,
        hasApiKey: status.hasApiKey,
        apiKeySource: status.apiKeySource,
        hasKeychainSecret: status.hasKeychainSecret,
        apiKeyRef: status.apiKeyRef,
        capabilities: inferProviderCapabilities(provider, this.claudeCodeCli),
      };
    });
  }

  /** Populate probe-backed readiness (the local Claude Code CLI) before callers snapshot
   * `listProviders()`, so a freshly started Gateway does not freeze "auth missing"
   * evidence for a provider that is in fact signed in. Cached; other providers are no-ops. */
  /**
   * Operator-facing reads (the Settings view, the Chat route check) wait briefly for the
   * background keychain-presence pass, so a non-active provider's stored key counts on the
   * first read. The reads run off the event loop; a slow keychain only delays this caller,
   * up to `timeoutMs`, and the pass carries on in the background.
   */
  public async ensureKnownKeychainPresence(timeoutMs = KEYCHAIN_PRESENCE_WAIT_MS): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.warmKeychainPresence(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
  }

  public async ensureProviderReadiness(providerId: string | undefined): Promise<void> {
    const provider = providerId ? this.providers.get(providerId) : undefined;
    if (provider?.apiStyle !== "claude-code-cli") return;
    await checkClaudeCodeCliReadiness(this.claudeCodeCli);
  }

  /** `listProviders()` after any probe-backed readiness has been checked (cached), for flows such as
   * provider advice that filter on `hasApiKey`. */
  public async listProvidersWithProbedReadiness(options: LlmListProvidersOptions = {}): Promise<LlmProviderSummary[]> {
    if (Array.from(this.providers.values()).some((provider) => provider.apiStyle === "claude-code-cli")) {
      await checkClaudeCodeCliReadiness(this.claudeCodeCli);
    }
    return this.listProviders(options);
  }

  public async withPublicCodexStatusSnapshot<T>(read: () => T | Promise<T>): Promise<T> {
    if (Array.from(this.providers.values()).some(isOpenAICodexProvider)) {
      return this.openAICodexOAuth.withPublicStatusSnapshot(read);
    }
    return read();
  }

  /** Providers whose model catalogs boot warming loads, active first. The quick listing sees neither saved keychain
   * keys nor an unprobed Claude Code CLI login, so both are added for the active provider only: on Windows each
   * keychain read is a blocking PowerShell call, so other providers' saved keys stay unread. */
  public async resolveCatalogPrewarmTargets(): Promise<{ activeProviderId: string; providerIds: string[] }> {
    const activeProviderId = this.activeProviderId;
    await this.ensureProviderReadiness(activeProviderId);
    const runtime = await this.withPublicCodexStatusSnapshot(() =>
      this.getRuntimeConfig({ includeKeychainForActiveProvider: true, useCache: true }),
    );
    const providerIds = runtime.providers
      .filter((provider) => provider.hasApiKey)
      .map((provider) => provider.providerId)
      .sort((left, right) => Number(right === activeProviderId) - Number(left === activeProviderId));
    return { activeProviderId, providerIds };
  }

  /** Re-probe `claude auth status` for the local Claude Code CLI provider; listings only read the cache. */
  public async refreshClaudeCodeCliReadiness(): Promise<LlmProviderAuthReadiness> {
    return projectClaudeCodeCliAuthReadiness(await checkClaudeCodeCliReadiness(this.claudeCodeCli, { refresh: true }));
  }

  /** Resolve the per-model token-estimate multiplier from model metadata (default 1). */
  public getModelTokenMultiplier(providerId: string | undefined, model: string | undefined): number {
    if (!providerId || !model) {
      return 1;
    }
    const multiplier = lookupModelMetadata(this.modelMetadata, providerId, model)?.tokenMultiplier;
    return typeof multiplier === "number" && Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1;
  }

  /**
   * Return the server-owned context window for the exact frozen route.
   *
   * This deliberately does not consult provider discovery records or fall back
   * to the active model: routed-context admission must be budgeted against the
   * same provider/model pair that will cross the provider boundary.
   */
  public getModelContextWindow(providerId: string, model: string): number | undefined {
    const contextWindow = lookupModelMetadata(this.modelMetadata, providerId, model)?.contextWindow;
    return Number.isSafeInteger(contextWindow) && (contextWindow ?? 0) > 0 ? contextWindow : undefined;
  }

  /** Exact configured output ceiling for a selected route, when known. */
  public getModelOutputTokenLimit(providerId: string, model: string): number | undefined {
    const limit = lookupModelMetadata(this.modelMetadata, providerId, model)?.outputTokenLimit;
    return typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
  }

  /** The selected endpoint decides locality even when two providers serve the same model. */
  public isLocalProvider(providerId: string): boolean {
    const provider = this.providers.get(providerId);
    return Boolean(provider && isRouteLocalProvider(provider));
  }

  public getLocalChatCompaction(
    providerId: string,
    model: string,
  ): { percent: number; contextWindow: number; outputTokenLimit: number } | undefined {
    if (!this.isLocalProvider(providerId) || !model.trim()) return undefined;
    const contextWindow = this.getModelContextWindow(providerId, model);
    const outputTokenLimit = this.getModelOutputTokenLimit(providerId, model);
    if (!contextWindow || !outputTokenLimit) return undefined;
    const percent = lookupModelMetadata(this.modelMetadata, providerId, model)?.localCompactionPercent ?? 80;
    return { percent, contextWindow, outputTokenLimit };
  }

  /** Whether the Claude Code CLI provider may call Gateway tools through the MCP bridge (read per call). */
  public isClaudeCliToolBridgeEnabled(): boolean {
    return isClaudeCodeCliToolBridgeEnabled(this.claudeCodeCli);
  }

  /** Shuts down Claude Code CLI warm state (parked processes) when the Gateway closes. */
  public async close(): Promise<void> {
    await reapClaudeCodeCliWarm(this.claudeCodeCli, "shutdown");
  }

  /** Whether a configured provider can call Gateway tools (and so create files). */
  public describeProviderToolSupport(providerId: string): { label: string; toolCalling: boolean } | undefined {
    const provider = this.providers.get(providerId);
    return provider
      ? { label: provider.label, toolCalling: inferProviderCapabilities(provider, this.claudeCodeCli).toolCalling }
      : undefined;
  }

  /** Exact server-owned reasoning metadata used by Change Plan validation. */
  public getModelReasoningMetadata(providerId: string, model: string): LlmModelReasoningMetadata | undefined {
    const reasoning = lookupExactModelMetadata(this.modelMetadata, providerId, model)?.reasoning;
    return reasoning
      ? {
          supportedEfforts: [...reasoning.supportedEfforts],
          ...(reasoning.providerEffortMap ? { providerEffortMap: { ...reasoning.providerEffortMap } } : {}),
        }
      : undefined;
  }

  /** Secret-free fingerprint of every configured selector that can change an exact model transport route. */
  public getProviderRouteConfigFingerprint(providerId: string, model: string): string | undefined {
    const provider = this.providers.get(providerId);
    const contextWindowTokens = this.getModelContextWindow(providerId, model);
    if (!provider || !contextWindowTokens) {
      return undefined;
    }
    return fingerprintProviderRouteConfig(provider, model, contextWindowTokens, this.claudeCodeCli);
  }

  // These synchronous Chat projections must not launch Windows credential
  // helpers. Keep their return types separate from live readiness evidence.
  public getRuntimeConfig(options: { view: "model_defaults" }): ModelDefaults;
  public getRuntimeConfig(options: { view: "tool_catalog" }): ToolCatalogProviders;
  public getRuntimeConfig(options?: RuntimeConfigReadOptions): LlmRuntimeConfig;
  public getRuntimeConfig(
    options: RuntimeConfigReadOptions | { view: "model_defaults" | "tool_catalog" } = {},
  ): LlmRuntimeConfig | ModelDefaults | ToolCatalogProviders {
    if ("view" in options) {
      const activeProviderId = this.activeProviderId;
      if (options.view === "model_defaults") {
        return {
          activeProviderId,
          activeModel: this.activeModel,
          defaultThinkingLevel: this.defaultThinkingLevel,
          providers: Array.from(this.providers.values(), (provider) => ({
            providerId: provider.providerId,
            defaultModel: provider.defaultModel,
            capabilities: inferProviderCapabilities(provider, this.claudeCodeCli),
          })),
        };
      }
      return {
        activeProviderId,
        providers: Array.from(this.providers.values(), (provider) => ({
          providerId: provider.providerId,
          baseUrl: provider.baseUrl,
          hasApiKey: isOpenAICodexProvider(provider)
            ? this.openAICodexOAuth.hasKnownConnection()
            : this.getProviderSecretStatus(provider.providerId, {
                includeKeychain: false,
                includeKnownKeychainPresence: true,
                useCache: true,
              }).hasApiKey,
        })),
      };
    }
    return this.projectRuntime(
      this.listProviders({
        includeKeychain: false,
        includeKeychainForProviderId: options.includeKeychainForActiveProvider ? this.activeProviderId : undefined,
        useCache: options.useCache,
        includeKnownKeychainPresence: options.includeKnownKeychainPresence,
      }),
    );
  }

  /** Only for explicit loopback routes without fallback. Dispatch still resolves live credentials. */
  public getLocalChatRuntime(providerId: string): LlmRuntimeConfig | undefined {
    if (providerId !== "llamacpp" && providerId !== "ollama") return;
    const provider = this.providers.get(providerId);
    if (!provider || !isLocalChatEndpoint(provider)) return;
    return this.projectRuntime(this.projectProviders([provider], { useCache: true }));
  }

  /**
   * Reuse the runtime owner's health probe and completed warm-up only for
   * preflight. Dispatch still acquires its lease and verifies live credentials
   * and policy independently.
   */
  public hasReadyManagedChatModel(providerId: string, baseUrl: string, model: string): boolean {
    const { status: getStatus, reserve } = this.managedChat ?? {};
    if (providerId !== "llamacpp" || !getStatus || !reserve) return false;
    const provider = this.providers.get(providerId);
    if (
      !provider ||
      provider.baseUrl !== baseUrl ||
      !isLocalChatEndpoint(provider) ||
      provider.request ||
      !/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(baseUrl)
    ) {
      return false;
    }
    if (!readyQwenProbe(getStatus(), baseUrl, model)) return false;
    this.assertProviderHostAllowed(baseUrl);
    reserve();
    return true;
  }

  /** Selecting the memory distiller needs routing metadata, never connection status. */
  public getDistillerRoutingConfig() {
    return {
      activeProviderId: this.activeProviderId,
      activeModel: this.activeModel,
      providers: Array.from(this.providers.values(), (provider) => ({
        providerId: provider.providerId,
        apiStyle: provider.apiStyle,
        resolvedApiStyle: resolveProviderExecutionApiStyle(provider, provider.defaultModel),
      })),
    };
  }

  private projectRuntime(summaries: LlmProviderSummary[]): LlmRuntimeConfig {
    const activeMeta = this.activeProviderId
      ? lookupModelMetadata(this.modelMetadata, this.activeProviderId, this.activeModel)
      : undefined;
    const providers = summaries.map((provider) => {
      const providerModel = provider.providerId === this.activeProviderId ? this.activeModel : provider.defaultModel;
      const providerMeta = lookupModelMetadata(this.modelMetadata, provider.providerId, providerModel);
      return {
        ...provider,
        activeModelContextWindow: provider.activeModelContextWindow ?? providerMeta?.contextWindow,
        activeModelOutputTokenLimit: provider.activeModelOutputTokenLimit ?? providerMeta?.outputTokenLimit,
      };
    });
    return {
      activeProviderId: this.activeProviderId,
      activeModel: this.activeModel,
      defaultThinkingLevel: this.defaultThinkingLevel,
      utilityProviderId: this.utilityProviderId || undefined,
      utilityModel: this.utilityModel || undefined,
      activeModelContextWindow: activeMeta?.contextWindow,
      activeModelOutputTokenLimit: activeMeta?.outputTokenLimit,
      providers,
    };
  }

  public updateRuntimeConfig(input: LlmRuntimeUpdateInput): LlmRuntimeConfig {
    this.modelCatalogGeneration += 1;
    this.modelDiscoveryCache.clear();
    this.modelCatalogRefreshAttemptAt.clear();
    this.modelDiscoveryInFlight.clear();
    this.modelDiscoveryAuthTokens.clear();
    const defaultThinkingLevel = input.defaultThinkingLevel;
    if (defaultThinkingLevel !== undefined) {
      this.defaultThinkingLevel = defaultThinkingLevel;
    }
    if (input.upsertProvider) {
      const existing = this.providers.get(input.upsertProvider.providerId);
      const isCodexOAuthProvider = input.upsertProvider.providerId.trim().toLowerCase() === "openai-codex";
      const submittedApiKeyValue = input.upsertProvider.apiKey?.trim();
      const submittedApiKey =
        isCodexOAuthProvider || submittedApiKeyValue === SECRET_REDACTION_MARKER ? undefined : submittedApiKeyValue;
      // Validate the resulting apiStyle/authMode pairing before any credential is written.
      const resolvedAuthMode =
        input.upsertProvider.authMode ??
        existing?.authMode ??
        defaultAuthModeForProvider(input.upsertProvider.providerId);
      // Also refuses the claude-code-cli style or login mode on any other provider id.
      const resolvedApiStyle = normalizeProviderApiStyle(
        input.upsertProvider.providerId,
        input.upsertProvider.apiStyle ?? existing?.apiStyle,
        resolvedAuthMode,
      );
      const authModeMismatch = describeAwsAuthModeApiStyleMismatch(resolvedApiStyle, resolvedAuthMode);
      if (authModeMismatch) {
        throw new Error(`Provider "${input.upsertProvider.providerId}": ${authModeMismatch}`);
      }
      if (submittedApiKey) {
        this.setProviderApiKey(input.upsertProvider.providerId, submittedApiKey);
      }

      const merged: LlmProviderConfig = normalizeProvider({
        providerId: input.upsertProvider.providerId,
        label: input.upsertProvider.label ?? existing?.label ?? input.upsertProvider.providerId,
        baseUrl:
          preserveProjectedProviderString(existing?.baseUrl, input.upsertProvider.baseUrl) ??
          existing?.baseUrl ??
          "http://127.0.0.1:1234/v1",
        apiStyle: resolvedApiStyle,
        defaultModel:
          input.upsertProvider.defaultModel ??
          existing?.defaultModel ??
          defaultModelForProvider(input.upsertProvider.providerId),
        authMode: resolvedAuthMode,
        apiKey: isCodexOAuthProvider
          ? undefined
          : submittedApiKey
            ? undefined
            : (preserveProjectedProviderString(existing?.apiKey, input.upsertProvider.apiKey) ?? existing?.apiKey),
        apiKeyEnv: isCodexOAuthProvider ? undefined : (input.upsertProvider.apiKeyEnv ?? existing?.apiKeyEnv),
        googleCloud: mergeGoogleCloudConfig(existing?.googleCloud, input.upsertProvider.googleCloud),
        request: mergeProviderRequestConfig(existing?.request, input.upsertProvider.request),
        headers: mergeProviderHeaders(existing?.headers, input.upsertProvider.headers),
        capabilities: input.upsertProvider.capabilities ?? existing?.capabilities,
      });
      this.providers.set(merged.providerId, merged);
      this.googleCloudAuth.invalidate(merged.providerId);
      this.secretStatusCache.delete(merged.providerId);
      this.clearRequestDispatcherCache();
    }

    const hasActiveProviderId = Object.prototype.hasOwnProperty.call(input, "activeProviderId");
    const hasActiveModel = Object.prototype.hasOwnProperty.call(input, "activeModel");

    if (hasActiveProviderId) {
      const providerId = normalizeConfiguredProviderId(input.activeProviderId);
      if (!providerId) {
        this.activeProviderId = "";
        this.activeModel = "";
      } else {
        const provider = this.providers.get(providerId);
        if (!provider) {
          throw new Error(`Unknown LLM provider: ${providerId}`);
        }
        this.activeProviderId = provider.providerId;
        this.activeModel =
          resolveConfiguredModelForProvider(provider, hasActiveModel ? input.activeModel : undefined, {
            fallbackModel: provider.defaultModel,
            onMismatch: "throw",
          }) ?? "";
      }
    } else if (hasActiveModel) {
      if (!this.activeProviderId) {
        if (normalizeConfiguredActiveModel(input.activeModel)) {
          throw new Error("Select an active LLM provider before choosing a model.");
        }
        this.activeModel = "";
      } else {
        const provider = this.providers.get(this.activeProviderId);
        if (!provider) {
          throw new Error(`Unknown LLM provider: ${this.activeProviderId}`);
        }
        this.activeModel =
          resolveConfiguredModelForProvider(provider, input.activeModel, {
            fallbackModel: provider.defaultModel,
            onMismatch: "throw",
          }) ?? "";
      }
    }

    const hasUtilityProviderId = Object.prototype.hasOwnProperty.call(input, "utilityProviderId");
    const hasUtilityModel = Object.prototype.hasOwnProperty.call(input, "utilityModel");
    if (hasUtilityProviderId) {
      const utilityProviderId = normalizeConfiguredProviderId(input.utilityProviderId);
      if (!utilityProviderId) {
        this.utilityProviderId = "";
        this.utilityModel = "";
      } else {
        const provider = this.providers.get(utilityProviderId);
        if (!provider) {
          throw new Error(`Unknown LLM provider: ${utilityProviderId}`);
        }
        this.utilityProviderId = provider.providerId;
        if (hasUtilityModel) {
          this.utilityModel = input.utilityModel?.trim() ?? "";
        }
      }
    } else if (hasUtilityModel) {
      if (!this.utilityProviderId && input.utilityModel?.trim()) {
        throw new Error("Select a utility LLM provider before choosing a utility model.");
      }
      this.utilityModel = input.utilityModel?.trim() ?? "";
    }

    return this.getRuntimeConfig({
      includeKeychainForActiveProvider: true,
      useCache: true,
    });
  }

  /**
   * Replaces the complete provider/routing snapshot after validating it into
   * local state. Assignments happen only after every provider and active route
   * has been normalized, so callers can safely use the prior export for
   * deterministic rollback.
   */
  public replaceRuntimeConfig(config: LlmConfigFile): LlmRuntimeConfig {
    const nextProviders = new Map<string, LlmProviderConfig>();
    for (const provider of config.providers) {
      const normalized = normalizeProvider(provider);
      nextProviders.set(normalized.providerId, normalized);
    }
    if (nextProviders.size === 0) {
      throw new Error("LLM configuration must include at least one provider");
    }

    const nextActiveProviderId = normalizeConfiguredProviderId(config.activeProviderId) ?? "";
    const nextActiveProvider = nextActiveProviderId ? nextProviders.get(nextActiveProviderId) : undefined;
    if (nextActiveProviderId && !nextActiveProvider) {
      throw new Error(`Unknown LLM provider: ${nextActiveProviderId}`);
    }
    const nextActiveModel = nextActiveProvider
      ? (resolveConfiguredModelForProvider(nextActiveProvider, config.activeModel, {
          fallbackModel: nextActiveProvider.defaultModel,
          onMismatch: "throw",
        }) ?? "")
      : "";

    const nextUtilityProviderId = normalizeConfiguredProviderId(config.utilityProviderId) ?? "";
    if (nextUtilityProviderId && !nextProviders.has(nextUtilityProviderId)) {
      throw new Error(`Unknown utility LLM provider: ${nextUtilityProviderId}`);
    }
    const nextUtilityModel = nextUtilityProviderId ? (config.utilityModel?.trim() ?? "") : "";

    this.providers.clear();
    for (const [providerId, provider] of nextProviders) {
      this.providers.set(providerId, provider);
    }
    this.activeProviderId = nextActiveProviderId;
    this.activeModel = nextActiveModel;
    this.defaultThinkingLevel = config.defaultThinkingLevel ?? "standard";
    this.utilityProviderId = nextUtilityProviderId;
    this.utilityModel = nextUtilityModel;
    this.secretStatusCache.clear();
    // A replaced config can follow a key change made outside set/delete (a rolled-back
    // save restores the keychain directly), so known presence is re-read on the next list.
    this.keychainPresence.clear();
    this.keychainPresenceWarm = undefined;
    this.keychainPresenceEpoch += 1;
    this.keychainPresenceRetryAt = 0;
    this.modelCatalogGeneration += 1;
    this.modelDiscoveryCache.clear();
    this.modelCatalogRefreshAttemptAt.clear();
    this.modelDiscoveryInFlight.clear();
    this.modelDiscoveryAuthTokens.clear();
    this.clearRequestDispatcherCache();
    return this.getRuntimeConfig({ includeKeychainForActiveProvider: true, useCache: true });
  }

  public getProviderSecretStatus(
    providerId: string,
    options: LlmProviderSecretStatusOptions = {},
  ): LlmProviderSecretStatus {
    const provider = this.providers.get(providerId);
    if (!provider) {
      throw new Error(`Unknown LLM provider: ${providerId}`);
    }

    if (resolveProviderAuthMode(provider) === "google-adc") {
      const readiness = this.googleCloudAuth.inspectReadiness({
        providerId: provider.providerId,
        credentialMode: "adc",
        projectId: resolveProviderEnvironmentValue(
          provider.googleCloud?.projectId,
          provider.googleCloud?.projectIdEnv,
          this.env,
        ),
        location: resolveProviderEnvironmentValue(
          provider.googleCloud?.location,
          provider.googleCloud?.locationEnv,
          this.env,
        ),
        endpointId: provider.googleCloud?.endpointId,
      });
      return {
        providerId: provider.providerId,
        hasApiKey: readiness.status === "configured" || readiness.status === "ready",
        apiKeySource: "none",
        hasKeychainSecret: false,
      };
    }

    const includeKeychain = options.includeKeychain ?? true;
    const useCache = options.useCache ?? true;
    const cached = useCache ? this.getCachedSecretStatus(provider.providerId) : undefined;

    if (!includeKeychain) {
      if (cached?.apiKeySource === "keychain" && cached.hasApiKey) {
        return cached;
      }
      if (options.includeKnownKeychainPresence) {
        this.warmKeychainPresence().catch((error: unknown) => {
          log.warn("keychain presence pass failed", { errorName: (error as Error | undefined)?.name });
        });
        if (this.keychainPresence.get(provider.providerId) === true) {
          return keychainSecretStatus(provider.providerId);
        }
      }
      return this.buildQuickSecretStatus(provider);
    }

    if (cached) {
      return cached;
    }

    const keychainSecret = this.readKeychainApiKey(provider.providerId);
    this.keychainPresence.set(provider.providerId, Boolean(keychainSecret));
    let status: LlmProviderSecretStatus;
    if (keychainSecret) {
      status = keychainSecretStatus(provider.providerId);
    } else {
      status = this.buildQuickSecretStatus(provider);
    }
    if (useCache) {
      this.setCachedSecretStatus(status);
    }
    return status;
  }

  public setProviderApiKey(providerId: string, apiKey: string): void {
    const provider = this.providers.get(providerId);
    if (!provider) {
      throw new Error(`Unknown LLM provider: ${providerId}`);
    }
    if (isOpenAICodexProvider(provider)) {
      throw new Error("OpenAI Codex uses ChatGPT OAuth. Connect it through the OpenAI Codex OAuth flow.");
    }
    try {
      this.secretStore.setProviderApiKey(providerId, apiKey);
    } catch (error) {
      if (isSecretStoreUnavailableLikeError(error)) {
        throw new Error("Secure keychain is unavailable on this host. Use apiKeyEnv for env-backed secrets.", {
          cause: error,
        });
      }
      throw error;
    }
    this.keychainPresence.set(providerId, true);
    this.setCachedSecretStatus({
      providerId,
      hasApiKey: true,
      apiKeySource: "keychain",
      hasKeychainSecret: true,
      apiKeyRef: `keychain:goatcitadel:provider:${providerId}`,
    });
    this.googleCloudAuth.invalidate(providerId);
    this.modelCatalogGeneration += 1;
    this.modelDiscoveryCache.clear();
    this.modelCatalogRefreshAttemptAt.clear();
    this.modelDiscoveryInFlight.clear();
    this.modelDiscoveryAuthTokens.clear();
  }

  /** @internal Secret-owner seam. Never expose the returned value through a route or projection. */
  public readProviderKeychainApiKeyForPersistence(providerId: string): string | undefined {
    const provider = this.providers.get(providerId);
    if (!provider) {
      throw new Error(`Unknown LLM provider: ${providerId}`);
    }
    if (isOpenAICodexProvider(provider)) {
      throw new Error("OpenAI Codex uses ChatGPT OAuth. Connect it through the OpenAI Codex OAuth flow.");
    }
    return this.readKeychainApiKey(providerId, { failOnError: true });
  }

  /**
   * @internal Secret-owner seam for in-process consumers (OpenAI Realtime voice) that call a
   * provider's API outside chat dispatch. Same order as dispatch: keychain, env var, inline config.
   * Returns nothing unless the provider's baseUrl has `origin`, so a key for another endpoint never
   * reaches the caller's fixed host. Never expose the returned value through a route or projection.
   */
  public resolveProviderApiKeyForOrigin(providerId: string, origin: string): string | undefined {
    const provider = this.providers.get(providerId);
    if (!provider || !URL.canParse(provider.baseUrl) || new URL(provider.baseUrl).origin !== origin) {
      return undefined;
    }
    return this.resolveApiKey(provider);
  }

  /** @internal Read-only availability probe used to choose an explicit secret owner. */
  public isProviderKeychainAvailable(): boolean {
    return this.secretStore.isAvailable();
  }

  /** @internal Captures only the legacy inline API-key field for exact owner compensation. */
  public readInlineProviderApiKeyForPersistence(providerId: string): string | undefined {
    const provider = this.providers.get(providerId);
    if (!provider) {
      throw new Error(`Unknown LLM provider: ${providerId}`);
    }
    return provider.apiKey;
  }

  /** @internal Restores the exact pre-transaction inline API-key owner state. */
  public restoreInlineProviderApiKeyForPersistence(providerId: string, apiKey: string | undefined): void {
    const provider = this.providers.get(providerId);
    if (!provider) {
      throw new Error(`Unknown LLM provider: ${providerId}`);
    }
    this.providers.set(providerId, { ...provider, apiKey });
    this.secretStatusCache.delete(providerId);
    this.googleCloudAuth.invalidate(providerId);
  }

  /** @internal Invalidates source/status after an env-backed owner mutation. */
  public invalidateProviderSecretStatus(providerId: string): void {
    if (!this.providers.has(providerId)) {
      throw new Error(`Unknown LLM provider: ${providerId}`);
    }
    this.secretStatusCache.delete(providerId);
    this.googleCloudAuth.invalidate(providerId);
    this.modelCatalogGeneration += 1;
    this.modelDiscoveryCache.clear();
    this.modelCatalogRefreshAttemptAt.clear();
    this.modelDiscoveryInFlight.clear();
    this.modelDiscoveryAuthTokens.clear();
  }

  public deleteProviderApiKey(providerId: string): void {
    const provider = this.providers.get(providerId);
    if (!provider) {
      throw new Error(`Unknown LLM provider: ${providerId}`);
    }
    if (isOpenAICodexProvider(provider)) {
      throw new Error("OpenAI Codex uses ChatGPT OAuth. Disconnect it through the OpenAI Codex OAuth flow.");
    }
    try {
      this.secretStore.deleteProviderApiKey(providerId);
    } catch (error) {
      if (error instanceof SecretStoreUnavailableError) {
        throw new Error("Secure keychain is unavailable on this host.", { cause: error });
      }
      throw error;
    }
    this.keychainPresence.set(providerId, false);
    this.setCachedSecretStatus(this.buildQuickSecretStatus(provider));
    this.googleCloudAuth.invalidate(providerId);
    this.modelCatalogGeneration += 1;
    this.modelDiscoveryCache.clear();
    this.modelCatalogRefreshAttemptAt.clear();
    this.modelDiscoveryInFlight.clear();
    this.modelDiscoveryAuthTokens.clear();
  }

  public getOpenAICodexOAuthStatus(): OpenAICodexOAuthStatus {
    return this.openAICodexOAuth.getStatus();
  }

  public async startOpenAICodexOAuthDeviceFlow(
    options: {
      credentialAccount?: string;
      idempotencyKey?: string;
    } = {},
  ): Promise<OpenAICodexDeviceStartResponse> {
    this.assertKnownOpenAICodexProvider();
    return this.openAICodexOAuth.startDeviceFlow(options);
  }

  public async pollOpenAICodexOAuthDeviceFlow(
    flowId: string,
    options: { expectedCredentialAccount?: string } = {},
  ): Promise<OpenAICodexDevicePollResponse> {
    this.assertKnownOpenAICodexProvider();
    const result = await this.openAICodexOAuth.pollDeviceFlow(flowId, options);
    if (result.status === "connected") this.invalidateOpenAICodexModelCatalog();
    return result;
  }

  /** @internal Plan-scoped OAuth custody. Public provider projections never expose the account name. */
  public getOpenAICodexOAuthCredentialStatus(
    credentialAccount: string,
    sameAccountOnly = false,
  ): OpenAICodexOAuthStatus {
    return this.openAICodexOAuth.getStatus(credentialAccount, sameAccountOnly);
  }

  /** @internal Exact Change Plan apply seam; the OAuth service owns the credential move. */
  public promoteOpenAICodexOAuthCredential(credentialAccount: string, sameAccountOnly = false): OpenAICodexOAuthStatus {
    const status = this.openAICodexOAuth.promoteCredential(credentialAccount, sameAccountOnly);
    this.invalidateOpenAICodexModelCatalog();
    return status;
  }

  /** @internal Cancellation/expiry cleanup for a plan-scoped OAuth credential. */
  public discardOpenAICodexOAuthCredential(credentialAccount: string): void {
    this.openAICodexOAuth.discardCredential(credentialAccount);
  }

  public deleteOpenAICodexOAuthCredential(): OpenAICodexOAuthStatus {
    const status = this.openAICodexOAuth.deleteCredential();
    this.invalidateOpenAICodexModelCatalog();
    return status;
  }

  private invalidateOpenAICodexModelCatalog(): void {
    this.modelCatalogGeneration += 1;
    this.openAICodexModelCatalogGeneration += 1;
    for (const key of this.modelDiscoveryCache.keys()) {
      if (key.startsWith("openai-codex::")) this.modelDiscoveryCache.delete(key);
    }
    for (const key of this.modelDiscoveryInFlight.keys()) {
      if (key.startsWith("openai-codex::")) this.modelDiscoveryInFlight.delete(key);
    }
    this.modelCatalogRefreshAttemptAt.delete("openai-codex");
  }

  public clearInlineProviderApiKey(providerId: string): void {
    const provider = this.providers.get(providerId);
    if (!provider) {
      throw new Error(`Unknown LLM provider: ${providerId}`);
    }
    if (!provider.apiKey) {
      return;
    }
    this.providers.set(providerId, {
      ...provider,
      apiKey: undefined,
    });
    this.secretStatusCache.delete(providerId);
  }

  public exportConfigFile(): LlmConfigFile {
    return {
      activeProviderId: this.activeProviderId,
      activeModel: this.activeModel,
      defaultThinkingLevel: this.defaultThinkingLevel,
      utilityProviderId: this.utilityProviderId || undefined,
      utilityModel: this.utilityModel || undefined,
      providers: Array.from(this.providers.values()).map((provider) => ({
        ...provider,
        // SECURITY (codex finding #15): The LLM config endpoint serializes
        // this object. We must strip ALL secret-bearing transport fields,
        // not just `apiKey` and top-level `headers`. `provider.request` (and
        // `provider.proxy`, if present in the type) can hold inline
        // `request.auth.token`, `request.auth.value`, `request.proxy.auth.*`,
        // and `request.headers` with `Authorization`/`X-API-Key`-style
        // values. Without scrubbing them, a device/companion token could
        // read transport credentials that were never apiKey-redacted.
        apiKey: undefined,
        headers: undefined,
        request: scrubProviderRequestSecrets(provider.request),
      })),
    };
  }

  /** @internal Exact owner snapshot for candidate persistence and reverse compensation; never a public DTO. */
  public snapshotRuntimeConfigForPersistence(): LlmConfigFile {
    return {
      activeProviderId: this.activeProviderId,
      activeModel: this.activeModel,
      defaultThinkingLevel: this.defaultThinkingLevel,
      utilityProviderId: this.utilityProviderId || undefined,
      utilityModel: this.utilityModel || undefined,
      providers: Array.from(this.providers.values()).map((provider) => structuredClone(provider)),
    };
  }

  public async listModels(providerId?: string): Promise<LlmModelRecord[]> {
    const resolved = await this.resolveProvider(providerId);
    const result = await this.fetchModelsForResolvedProvider(resolved);
    return result.items.map((record) => this.enrichModelRecord(resolved.provider.providerId, record));
  }

  public async listModelsWithSource(providerId?: string): Promise<ModelDiscoveryResult> {
    const resolved = await this.resolveProvider(providerId);
    const result = await this.fetchModelsForResolvedProvider(resolved);
    return {
      ...result,
      items: result.items.map((record) => this.enrichModelRecord(resolved.provider.providerId, record)),
    };
  }

  public async previewModels(input: LlmModelPreviewRequest): Promise<LlmModelPreviewResponse> {
    const existing = this.providers.get(input.providerId);
    assertPreviewEnvironmentReferencesBound(existing, input);
    if (isOpenAICodexProvider({ providerId: input.providerId })) {
      // OAuth credentials may only travel through the saved Codex transport.
      // Preview inputs can contain caller-chosen proxy and auth settings.
      return existing
        ? this.listModelsWithSource(input.providerId)
        : {
            items: buildFallbackModelCatalog(input.providerId, defaultModelForProvider(input.providerId)),
            source: "error_fallback",
            warning: "Connect OpenAI Codex before loading its account model catalog.",
          };
    }
    // SECURITY (codex finding #25a, #30): The preview endpoint accepts an
    // arbitrary `baseUrl` and an existing `providerId`. Previously the code
    // happily fell back to the existing provider's stored apiKey/apiKeyEnv/
    // keychain entry when the caller omitted a key, even when the caller's
    // baseUrl pointed at an attacker-controlled host. That turned the
    // endpoint into a credential-exfil primitive: a lower-privileged actor
    // who knew a providerId but could not read its key could POST
    // `{providerId, baseUrl: "https://attacker.example"}` and the gateway
    // would Authorization-bearer that secret to the attacker.
    //
    // We now refuse to inherit secret material when the caller-supplied
    // baseUrl is on a different origin than the existing provider's
    // configured baseUrl. The caller may still preview an arbitrary baseUrl
    // — they just have to supply the secret value themselves. Environment
    // references remain bound to the saved provider and proxy configuration.
    const originsMatch = previewHostsMatch(existing?.baseUrl, input.baseUrl);
    const proxyRouteMatches = previewProxyRoutesMatch(existing?.request, input.request);
    const inheritFromExisting = !existing || (originsMatch && proxyRouteMatches);
    const provider = normalizeProvider({
      providerId: input.providerId,
      label: existing?.label ?? input.providerId,
      baseUrl: input.baseUrl,
      apiStyle: normalizeProviderApiStyle(input.providerId, input.apiStyle ?? existing?.apiStyle),
      defaultModel: existing?.defaultModel ?? defaultModelForProvider(input.providerId),
      apiKey: input.apiKey ?? (inheritFromExisting ? existing?.apiKey : undefined),
      apiKeyEnv: input.apiKeyEnv ?? (inheritFromExisting ? existing?.apiKeyEnv : undefined),
      request: input.request ?? (inheritFromExisting ? existing?.request : undefined),
      headers: input.headers ?? (inheritFromExisting ? existing?.headers : undefined),
    });
    const explicitPreviewApiKey =
      input.apiKey?.trim() || (input.apiKeyEnv ? this.env[input.apiKeyEnv]?.trim() : undefined);
    const resolved: ResolvedProvider = {
      provider,
      // When the caller's baseUrl host does not match the configured
      // provider, do NOT fall back to the keychain — `resolveApiKey`
      // checks keychain by providerId, which would otherwise return the
      // saved credential for the configured (matching) host.
      apiKey: explicitPreviewApiKey || (inheritFromExisting ? this.resolveApiKey(provider) : undefined),
    };
    const fallbackCatalog = buildFallbackModelCatalog(provider.providerId, provider.defaultModel);

    try {
      // An unsaved external endpoint must be checkable before the managed
      // runtime is enabled. Never acquire its process lease or reuse a stale
      // catalog for this preview.
      const result =
        provider.providerId === "llamacpp"
          ? await this.fetchModelsForResolvedProviderUncached(resolved, { skipLocalLease: true })
          : await this.fetchModelsForResolvedProvider(resolved);
      if (result.items.length > 0) {
        const items =
          result.source === "live" && (isOpenAICodexProvider(provider) || provider.providerId === "llamacpp")
            ? result.items
            : mergeModelCatalogs(result.items, fallbackCatalog);
        return {
          items: items.map((record) => this.enrichModelRecord(provider.providerId, record)),
          source: result.source,
          catalogStatus: result.catalogStatus,
          warning: result.warning,
        };
      }
      if (provider.providerId === "llamacpp" && result.source === "live") {
        return { items: [], source: "live", warning: "The llama.cpp server reported no models." };
      }
    } catch (error) {
      if (fallbackCatalog.length > 0) {
        return {
          items: fallbackCatalog.map((record) => this.enrichModelRecord(provider.providerId, record)),
          source: "error_fallback",
          warning: (error as Error).message,
        };
      }
      throw error;
    }

    return {
      items: fallbackCatalog.map((record) => this.enrichModelRecord(provider.providerId, record)),
      source: "template_fallback",
      warning: "Provider returned no models. Falling back to the recommended default model.",
    };
  }

  public clampActiveModelSummaryReserve(requested: number): ClampSummaryReserveResult {
    const meta = this.activeProviderId
      ? lookupModelMetadata(this.modelMetadata, this.activeProviderId, this.activeModel)
      : undefined;
    return clampSummaryReserveTokens(requested, meta?.outputTokenLimit);
  }

  private enrichModelRecord(providerId: string, record: LlmModelRecord): LlmModelRecord {
    const meta = lookupModelMetadata(this.modelMetadata, providerId, record.id);
    const provider = this.providers.get(providerId);
    if (provider && providerOmitsReasoningEffort(provider, record.id)) {
      // Never advertise selectable efforts the adapter would silently drop.
      const { reasoningEfforts: _droppedEfforts, ...withoutEfforts } = record;
      return {
        ...withoutEfforts,
        contextWindow: record.contextWindow ?? meta?.contextWindow,
        outputTokenLimit: record.outputTokenLimit ?? meta?.outputTokenLimit,
      };
    }
    const localEfforts = resolveLocalReasoningEfforts(providerId, provider, record.id);
    if (!meta) return localEfforts ? { ...record, reasoningEfforts: record.reasoningEfforts ?? localEfforts } : record;
    return {
      ...record,
      contextWindow: record.contextWindow ?? meta.contextWindow,
      outputTokenLimit: record.outputTokenLimit ?? meta.outputTokenLimit,
      reasoningEfforts: record.reasoningEfforts ?? meta.reasoning?.supportedEfforts ?? localEfforts,
    };
  }

  private getCatalogReasoningEfforts(
    provider: LlmProviderConfig,
    model: string,
  ): ChatCompletionReasoningEffort[] | undefined {
    return this.getLiveCatalogModel(provider, model)?.reasoningEfforts;
  }

  private resolveDispatchReasoningProfile(
    request: ChatCompletionRequest,
    provider: LlmProviderConfig,
    model: string,
    attribution: ModelUsageAttributionContext,
  ): ReturnType<typeof resolveLlmReasoningProfile> {
    const profile = resolveLlmReasoningProfile({
      request,
      providerId: provider.providerId,
      ...this.dispatchReasoningSources(provider, model),
      // A chat or job saved with another model's level still runs.
      lowerUnsupportedEffort: isLocalQwenModel(provider.providerId, model),
      attribution,
    });
    if (resolveProviderExecutionApiStyle(provider, model) === "anthropic-messages") {
      return withSentAnthropicEffort(profile, model);
    }
    return { ...profile, request: withoutTemperatureProviderRefuses(profile.request, provider.providerId, model) };
  }

  /** The efforts dispatch would honor for this exact model, resolved in dispatch's own order. */
  public getDispatchReasoningEfforts(providerId: string, model: string): ChatCompletionReasoningEffort[] | undefined {
    const provider = this.providers.get(providerId);
    if (!provider) return undefined;
    const sources = this.dispatchReasoningSources(provider, model);
    const capability = resolveReasoningCapability(
      sources.catalogReasoningEfforts,
      sources.modelMetadata,
      sources.providerCapabilities,
    );
    return [...capability.supportedEfforts];
  }

  private dispatchReasoningSources(provider: LlmProviderConfig, model: string) {
    // An adapter that never sends a reasoning field must not inherit efforts
    // from the catalog or model metadata, or the receipt would claim "honored".
    const omitsReasoning = providerOmitsReasoningEffort(provider, model);
    const providerCapabilities = inferProviderCapabilities(provider, this.claudeCodeCli);
    // Levels known here come last, as they do in the model list: after what the server and the metadata say.
    const localEfforts = omitsReasoning
      ? undefined
      : resolveLocalReasoningEfforts(provider.providerId, provider, model);
    return {
      providerCapabilities: localEfforts
        ? { ...providerCapabilities, reasoningEfforts: localEfforts }
        : providerCapabilities,
      modelMetadata: omitsReasoning
        ? undefined
        : lookupExactModelMetadata(this.modelMetadata, provider.providerId, model),
      catalogReasoningEfforts: omitsReasoning ? undefined : this.getCatalogReasoningEfforts(provider, model),
    };
  }

  public getCachedModelAvailability(
    providerId: string,
    model: string,
  ): "available" | "unavailable" | "stale_available" | "stale_unavailable" | "unverified" {
    const provider = this.providers.get(providerId);
    if (!provider) return "unverified";
    const cached = this.modelDiscoveryCache.get(buildPersistedModelDiscoveryCacheKey(providerId, provider.baseUrl));
    if (cached?.result.source !== "live" || cached.origin === "disk") {
      return "unverified";
    }
    const requested = normalizeRequestedModel(providerId, model);
    const listed = cached.result.items.some((item) => item.id === requested);
    const stale = Date.now() - cached.cachedAt >= LlmService.MODEL_DISCOVERY_TTL_MS;
    return stale ? (listed ? "stale_available" : "stale_unavailable") : listed ? "available" : "unavailable";
  }

  public refreshModelCatalogInBackground(providerId: string): void {
    const now = Date.now();
    const lastAttempt = this.modelCatalogRefreshAttemptAt.get(providerId);
    if (lastAttempt !== undefined && now - lastAttempt < LlmService.MODEL_DISCOVERY_TTL_MS) return;
    this.modelCatalogRefreshAttemptAt.set(providerId, now);
    void this.listModelsWithSource(providerId).catch((error: unknown) => {
      log.warn("model catalog refresh failed", {
        providerId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private getLiveCatalogModel(provider: LlmProviderConfig, model: string): LlmModelRecord | undefined {
    const cached = this.modelDiscoveryCache.get(
      buildPersistedModelDiscoveryCacheKey(provider.providerId, provider.baseUrl),
    );
    if (cached?.result.source !== "live") return undefined;
    return cached.result.items.find((item) => item.id === model);
  }

  private assertFastModeAvailable(provider: LlmProviderConfig, model: string, request: ChatCompletionRequest): void {
    if (provider.providerId !== "openai-codex" || !["fast", "priority"].includes(request.service_tier ?? "")) return;
    if (this.getLiveCatalogModel(provider, model)?.fastModeAvailable === false) {
      throw new Error(`Fast mode is not available for ${model} in the connected ChatGPT account.`);
    }
  }

  /** Same ward → usage intent → dispatch guard → accept order as an HTTP
   * attempt, for providers whose transport is a local process. The caller
   * starts the process only after this resolves. */
  private async beginTrackedProcessDispatch(input: LlmTrackedProcessDispatchInput): Promise<LlmTrackedProcessDispatch> {
    const resolved = input.resolved as ResolvedProvider;
    this.assertProviderHostAllowed(input.targetUrl);
    await this.authorizeDispatchWard(input.attribution, resolved.provider.providerId, input.targetUrl);
    // Shared owner: usage intent, then the dispatch guard; abandons the intent if the guard refuses.
    const reservation = await this.prepareScopedModelUsageDispatch(
      {
        source: "llm_service",
        attribution: input.attribution,
        requestedProviderId: input.requestedProviderId,
        requestedModelId: input.requestedModelId,
        effectiveProviderId: resolved.provider.providerId,
        effectiveModelId: input.model,
        effectiveApiStyle: resolveProviderExecutionApiStyle(resolved.provider, input.model),
        transportAttemptIndex: input.transportAttemptIndex,
        credential: this.resolveModelUsageCredentialLineage(resolved, input.model),
        pricing: resolveModelPricingLineage(resolved.provider.providerId, input.model),
      },
      { requestInputBytes: input.requestInputBytes },
    );
    try {
      const usage = await reservation?.accept();
      return usage ? { usage } : {};
    } catch (cause) {
      await reservation?.markDispatchUnknown();
      throw new ModelUsageDispatchUncertainError(
        "Provider dispatch outcome is uncertain; same-generation retry is blocked pending reconciliation",
        { eventId: reservation?.eventId, cause },
      );
    }
  }

  private async postTrackedJsonRequest(
    input: LlmProviderJsonRequestInput,
    options: { credentialRefreshed?: boolean } = {},
  ): Promise<LlmTrackedJsonDispatch> {
    const timeoutSignal = AbortSignal.timeout(input.timeoutMs);
    const dispatchAbort = new AbortController();
    const signal = input.signal
      ? AbortSignal.any([timeoutSignal, input.signal, dispatchAbort.signal])
      : AbortSignal.any([timeoutSignal, dispatchAbort.signal]);
    const requestInit: FetchRequestInitWithDispatcher = {
      method: "POST",
      headers: input.target.headers,
      body: JSON.stringify(managedQwenPayload(input, this.managedChat)),
      signal,
      redirect: "manual",
      dispatcher: input.target.dispatcher,
    };
    const outputCapField = resolveOutputCapPayloadField(input.payload);
    const minimumEffectiveOutputTokenCap = input.outputCapRecovery?.minimumEffectiveOutputTokenCap;
    if (
      minimumEffectiveOutputTokenCap !== undefined &&
      (!Number.isSafeInteger(minimumEffectiveOutputTokenCap) ||
        minimumEffectiveOutputTokenCap <= 0 ||
        !outputCapField ||
        minimumEffectiveOutputTokenCap > outputCapField.value)
    ) {
      throw new TypeError("Provider output-cap recovery semantic floor is invalid for the effective request payload.");
    }
    const requestedOutputTokenCap = outputCapField
      ? (input.outputCapRecovery?.requestedOutputTokenCap ?? outputCapField.value)
      : undefined;
    const { attribution, resolved, target } = input;
    // The ward backstop runs before any usage intent or network attempt, and it
    // judges locality by the exact model URL and the active proxy for this attempt.
    await this.authorizeDispatchWard(attribution, resolved.provider.providerId, target.url, target.proxyOrigin);
    const reservation = await this.modelUsageAccounting?.prepareDispatch({
      source: "llm_service",
      attribution: input.attribution,
      requestedProviderId: input.requestedProviderId,
      requestedModelId: input.requestedModelId,
      effectiveProviderId: input.resolved.provider.providerId,
      effectiveModelId: input.model,
      effectiveApiStyle: resolveProviderExecutionApiStyle(input.resolved.provider, input.model),
      transportAttemptIndex: input.transportAttemptIndex,
      ...(outputCapField && requestedOutputTokenCap
        ? {
            outputCap: {
              requestedOutputTokenCap,
              effectiveOutputTokenCap: outputCapField.value,
              disposition:
                input.transportRetry?.reason === "metadata_compatibility"
                  ? "preserved_retry"
                  : input.outputCapRecovery?.recoverySourceEventId
                    ? "reduced_retry"
                    : "initial",
              recoverySourceEventId: input.outputCapRecovery?.recoverySourceEventId,
              recoveryReasonCode: input.outputCapRecovery?.recoverySourceEventId ? "safe_lower_cap" : undefined,
              providerAvailableTokens: input.outputCapRecovery?.providerAvailableTokens,
              providerMinimumTokens: input.outputCapRecovery?.providerMinimumTokens,
              requestInputEstimate: input.outputCapRecovery?.requestInputEstimate,
              configuredContextWindowTokens: input.outputCapRecovery?.configuredContextWindowTokens,
              safetyMarginTokens: input.outputCapRecovery?.safetyMarginTokens,
              evidenceFormat: input.outputCapRecovery?.evidenceFormat,
            },
          }
        : {}),
      transportRetry: input.transportRetry,
      credential: this.resolveModelUsageCredentialLineage(input.resolved as ResolvedProvider, input.model),
      pricing: resolveModelPricingLineage(input.resolved.provider.providerId, input.model),
    });

    const guard = this.dispatchGuardScope.get();
    let pending: Promise<Response>;
    try {
      if (guard) {
        await this.authorizeModelUsageIntent(
          reservation?.eventId,
          input.attribution,
          this.dispatchRoute(resolved, input.model),
          input.transportAttemptIndex,
          outputCapField?.value,
          {
            ...(typeof requestInit.body === "string" ? { requestInputBytes: Buffer.byteLength(requestInit.body) } : {}),
            localTransport:
              !target.proxyOrigin &&
              isRouteLocalProvider({
                providerId: resolved.provider.providerId,
                baseUrl: target.url,
              }),
          },
        );
        signal.throwIfAborted();
      }
      pending = fetchLlmProvider(input.target.url, requestInit);
      // Usage acceptance is durably persisted before the response is consumed.
      // Observe the transport immediately so a fast rejection during that await
      // cannot surface as a process-level unhandled rejection. Awaiting the
      // original promise below still preserves the authoritative failure.
      void pending.catch(() => undefined);
    } catch (error) {
      await reservation?.abandon({ retainNoDispatchEvidence: guard !== undefined });
      rethrowIfProviderNetworkBlocked(error);
      throw error;
    }
    let usage: ModelUsageAttemptHandle | undefined;
    try {
      usage = await reservation?.accept(signal);
    } catch (cause) {
      dispatchAbort.abort();
      await reservation?.markDispatchUnknown();
      const error = new ModelUsageDispatchUncertainError(
        "Provider dispatch outcome is uncertain; same-generation retry is blocked pending reconciliation",
        { eventId: reservation?.eventId, cause },
      );
      throw error;
    }
    try {
      const response = await pending;
      const baseResult = {
        response,
        ...(usage ? { usage } : {}),
        lastTransportAttemptIndex: input.transportAttemptIndex,
        effectivePayload: input.payload,
        outputCapRetriesRemaining: input.outputCapRecovery?.retriesRemaining ?? 0,
        ...(requestedOutputTokenCap === undefined ? {} : { logicalRequestedOutputTokenCap: requestedOutputTokenCap }),
        ...(minimumEffectiveOutputTokenCap === undefined ? {} : { minimumEffectiveOutputTokenCap }),
      };
      if (response.status === 401 && !options.credentialRefreshed && isOpenAICodexProvider(resolved.provider)) {
        const refreshed = await this.retryAfterOpenAICodexTokenExpiry(input, baseResult);
        if (refreshed) {
          return refreshed;
        }
      }
      if (
        response.ok ||
        !isOutputCapRecoveryHttpStatus(response.status) ||
        !input.outputCapRecovery ||
        input.outputCapRecovery.retriesRemaining <= 0
      ) {
        return baseResult;
      }
      if (!outputCapField?.rewritable) {
        return baseResult;
      }
      let errorText: string;
      try {
        errorText = await readProviderErrorBody("provider output-cap probe", response.clone());
      } catch {
        return baseResult;
      }
      const providerErrorText = extractProviderOwnedOutputCapErrorText(errorText);
      if (!providerErrorText) {
        return baseResult;
      }
      return (
        (await this.retryTrackedOutputCapFailure({
          ...input,
          dispatched: baseResult,
          providerErrorText,
        })) ?? baseResult
      );
    } catch (error) {
      if (error instanceof ModelUsageSettlementError) throw error;
      await usage?.fail(error);
      rethrowIfProviderNetworkBlocked(error);
      throw error;
    }
  }

  /**
   * ChatGPT can revoke a Codex access token before its recorded expiry. On a
   * `token_expired` 401, force one refresh and resend with the new token. A
   * failed refresh marks the credential as needing reconnect (inside the OAuth
   * owner) and leaves the original 401 authoritative.
   */
  private async retryAfterOpenAICodexTokenExpiry(
    input: LlmProviderJsonRequestInput,
    dispatched: LlmTrackedJsonDispatch,
  ): Promise<LlmTrackedJsonDispatch | undefined> {
    let errorText: string;
    try {
      errorText = await readProviderErrorBody("OpenAI Codex auth probe", dispatched.response.clone());
    } catch {
      return undefined;
    }
    const rejectedAccessToken = input.resolved.apiKey;
    if (!rejectedAccessToken || !isOpenAICodexTokenExpiredError(errorText)) {
      return undefined;
    }
    let accessToken: string;
    try {
      // The refresh is shared across callers; this caller stops waiting at its
      // own cancel or timeout without aborting the exchange for the others.
      const waitSignal = input.signal
        ? AbortSignal.any([input.signal, AbortSignal.timeout(input.timeoutMs)])
        : AbortSignal.timeout(input.timeoutMs);
      accessToken = await raceAbortSignal(
        this.openAICodexOAuth.forceRefreshAccessToken(rejectedAccessToken),
        waitSignal,
      );
    } catch {
      return undefined;
    }
    const expiredError = new Error(`OpenAI Codex access token expired: ${errorText.slice(0, 400)}`);
    expiredError.name = "ProviderCredentialExpiredError";
    await dispatched.usage?.fail(expiredError);
    const usage = dispatched.usage;
    const retried = await this.postTrackedJsonRequest(
      {
        ...input,
        resolved: { ...input.resolved, apiKey: accessToken },
        target: { ...input.target, headers: { ...input.target.headers, Authorization: `Bearer ${accessToken}` } },
        transportAttemptIndex: (dispatched.lastTransportAttemptIndex ?? input.transportAttemptIndex) + 1,
      },
      { credentialRefreshed: true },
    );
    return {
      ...retried,
      priorModelUsageEventIds: [...(usage ? [usage.eventId] : []), ...(retried.priorModelUsageEventIds ?? [])],
    };
  }

  private async retryTrackedOutputCapFailure(
    input: LlmProviderJsonRequestInput & {
      dispatched: LlmTrackedJsonDispatch;
      providerErrorText: string;
      providerFailureEvidence?: unknown;
    },
  ): Promise<LlmTrackedJsonDispatch | undefined> {
    const outputCapField = resolveOutputCapPayloadField(input.dispatched.effectivePayload);
    if (!outputCapField?.rewritable || input.dispatched.outputCapRetriesRemaining <= 0) return undefined;
    const requestedOutputTokenCap = input.dispatched.logicalRequestedOutputTokenCap ?? outputCapField.value;
    const decision = resolveOutputCapRecovery({
      errorText: input.providerErrorText,
      requestedOutputTokenCap,
      effectiveOutputTokenCap: outputCapField.value,
      configuredContextWindowTokens: this.getModelContextWindow(input.resolved.provider.providerId, input.model),
      requestPayload: input.dispatched.effectivePayload,
      tokenMultiplier: this.getModelTokenMultiplier(input.resolved.provider.providerId, input.model),
    });
    if (!decision.retry) return undefined;
    if (
      input.dispatched.minimumEffectiveOutputTokenCap !== undefined &&
      decision.effectiveOutputTokenCap < input.dispatched.minimumEffectiveOutputTokenCap
    ) {
      // A generic context-window recovery must never reduce a provider request
      // below a semantic floor such as Anthropic's governed reasoning reserve.
      // Leave the original failure authoritative and do not dispatch a request
      // that cannot preserve the caller's requested reasoning posture.
      return undefined;
    }
    const outputCapError = new Error(input.providerErrorText);
    outputCapError.name = "ProviderOutputCapError";
    observeProviderFailureUsage(input.dispatched.usage, input.providerFailureEvidence, {
      providerId: input.resolved.provider.providerId,
      model: input.model,
    });
    await input.dispatched.usage?.fail(outputCapError);
    const retryPayload = {
      ...input.dispatched.effectivePayload,
      [outputCapField.field]: decision.effectiveOutputTokenCap,
    };
    const usage = input.dispatched.usage;
    const retried = await this.postTrackedJsonRequest({
      ...input,
      transportAttemptIndex: (input.dispatched.lastTransportAttemptIndex ?? input.transportAttemptIndex) + 1,
      payload: retryPayload,
      outputCapRecovery: {
        requestedOutputTokenCap,
        minimumEffectiveOutputTokenCap: input.dispatched.minimumEffectiveOutputTokenCap,
        retriesRemaining: input.dispatched.outputCapRetriesRemaining - 1,
        recoverySourceEventId: usage?.eventId,
        providerAvailableTokens: decision.providerAvailableOutputTokens,
        providerMinimumTokens: decision.providerMinimumOutputTokens,
        requestInputEstimate: decision.requestInputTokenEstimate,
        configuredContextWindowTokens: decision.configuredContextWindowTokens,
        safetyMarginTokens: decision.safetyMarginTokens,
        evidenceFormat: decision.evidenceFormat,
      },
      ...(usage
        ? {
            transportRetry: {
              parentEventId: usage.eventId,
              reason: "output_cap_recovery" as const,
            },
          }
        : {}),
    });
    return {
      ...retried,
      priorModelUsageEventIds: [...(usage ? [usage.eventId] : []), ...(retried.priorModelUsageEventIds ?? [])],
    };
  }

  private async postTrackedMultipartRequest(input: {
    resolved: ResolvedProvider;
    model: string;
    requestedProviderId?: string;
    requestedModelId?: string;
    attribution: ModelUsageAttributionContext;
    transportAttemptIndex: number;
    target: LlmProviderRequestTarget;
    formData: FormData;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<{ response: Response; usage?: ModelUsageAttemptHandle }> {
    const { model } = input;
    return await dispatchTrackedMultipartRequest(input, {
      prepare: async () =>
        await this.modelUsageAccounting?.prepareDispatch({
          source: "llm_service",
          attribution: input.attribution,
          requestedProviderId: input.requestedProviderId,
          requestedModelId: input.requestedModelId,
          effectiveProviderId: input.resolved.provider.providerId,
          effectiveModelId: model,
          effectiveApiStyle: resolveProviderExecutionApiStyle(input.resolved.provider, model),
          transportAttemptIndex: input.transportAttemptIndex,
          credential: this.resolveModelUsageCredentialLineage(input.resolved, model),
          pricing: resolveModelPricingLineage(input.resolved.provider.providerId, model),
        }),
      authorize: async (reservation) => {
        await this.authorizeModelUsageIntent(
          reservation?.eventId,
          input.attribution,
          this.dispatchRoute(input.resolved, model),
          input.transportAttemptIndex,
        );
      },
      retainNoDispatchEvidence: () => this.dispatchGuardScope.get() !== undefined,
      rethrowNetworkError: rethrowIfProviderNetworkBlocked,
    });
  }

  /** How a call to this provider and model is billed, read without resolving its credentials. */
  public describeCallBilling(providerId: string | undefined, model: string | undefined): DispatchBilling {
    const provider = this.selectConfiguredProvider(providerId);
    const requestModel = this.resolveRequestModel(provider, model);
    return {
      credential: { usagePool: resolveUsagePool(provider, requestModel) },
      pricing: resolveModelPricingLineage(provider.providerId, requestModel),
    };
  }

  private resolveModelUsageCredentialLineage(
    resolved: ResolvedProvider,
    model: string,
  ): {
    credentialType: "api_key" | "oauth" | "service_account" | "adc" | "unknown";
    usagePool: "standard" | "subscription" | "local" | "unknown";
    credentialSource: "inline" | "env" | "keychain" | "oauth" | "adc" | "none" | "unknown";
    credentialConfigFingerprint: string;
  } {
    const provider = resolved.provider;
    const subscriptionAuth = isSubscriptionAuthMode(resolveProviderAuthMode(provider));
    const local = isLocalBillingProvider(provider.providerId);
    const requestAuth = provider.request?.auth;
    const requestAuthSource = resolveRequestAuthSource(requestAuth);
    const source = resolved.apiKeyFromKeychain
      ? "keychain"
      : resolved.credentialType === "adc"
        ? "adc"
        : resolved.credentialType === "service_account"
          ? resolved.credentialSource === "env"
            ? "env"
            : "keychain"
          : subscriptionAuth
            ? "oauth"
            : requestAuthSource !== "none"
              ? requestAuthSource
              : (resolved.localDispatchKeySource ??
                this.getProviderSecretStatus(provider.providerId, { includeKeychain: true }).apiKeySource);
    return {
      credentialType:
        resolved.credentialType ??
        (subscriptionAuth ? "oauth" : resolved.apiKey || requestAuth ? "api_key" : "unknown"),
      usagePool: resolveUsagePool(provider, model),
      credentialSource: local && source === "none" ? "none" : source,
      credentialConfigFingerprint: fingerprintProviderCredentialConfig(provider),
    };
  }

  public async generateImage(
    request: ImageGenerationRequest,
    attributionInput: ModelUsageAttributionContext = {},
  ): Promise<ImageGenerationResponse> {
    const attribution = normalizeModelUsageAttribution(
      this.dispatchGuardScope.applyLineage(attributionInput),
      "image_generation",
    );
    return await generateRegisteredImage(request, attribution, {
      selectLegacyProvider: (id) => this.selectConfiguredProvider(id),
      resolveLegacyProvider: async (id) => {
        const resolved = await this.resolveProvider(id, { requireAuth: true });
        this.assertProviderHostAllowed(resolved.provider.baseUrl);
        return resolved;
      },
      resolvePaidProvider: (id) => this.resolvePaidImageProvider(id),
      buildRequestTarget: (resolved, purpose, endpoint, bodyKind) =>
        this.buildRequestTarget(resolved, purpose, endpoint, bodyKind),
      postJson: (input) => this.postTrackedJsonRequest(input),
      postMultipart: (input) => this.postTrackedMultipartRequest(input),
      selectCodexCoordinator: (provider) => this.resolveRequestModel(provider),
      codexEventLimit: (provider, model) =>
        usesOpenAICodexResponsesLite(provider, model) ? MAX_PROVIDER_SSE_EVENTS : 512,
      resolveTimeout: resolveChatCompletionTimeoutMs,
      buildHttpError,
      observeUsage: observeProviderPayloadUsage,
      observeFailureUsage: observeProviderFailureUsage,
      attachUsageEvidence: attachProviderUsageEvidence,
    });
  }

  /** Called by the video workflow after its operator authorization has been verified. */
  public async submitVideoGeneration(
    request: VideoGenerationRequest,
    attributionInput: ModelUsageAttributionContext,
    signal?: AbortSignal,
  ): Promise<{ handle: VideoOperationHandle; usageEventIds: string[] }> {
    const attribution = normalizeModelUsageAttribution(
      this.dispatchGuardScope.applyLineage(attributionInput),
      "video_generation",
    );
    const provider = await this.resolveVideoProvider(request.providerId);
    const usageEventIds: string[] = [];
    const handle = await submitRegisteredVideo(request, async (operation) => {
      this.assertProviderHostAllowed(operation.url);
      const target = this.buildRequestTarget(provider, "chat", operation.url);
      const dispatched = await this.postTrackedJsonRequest({
        resolved: provider,
        model: provider.provider.defaultModel,
        attribution,
        target,
        transportAttemptIndex: 0,
        payload: operation.body ?? {},
        requestedProviderId: request.providerId,
        requestedModelId: request.model,
        timeoutMs: 30_000,
        signal,
      });
      try {
        if (!dispatched.response.ok) {
          await dispatched.response.body?.cancel();
          throw new Error(`Video provider rejected submission (${dispatched.response.status}).`);
        }
        const response = await parseProviderJsonResponse("video submission", dispatched.response);
        const event = await dispatched.usage?.succeed();
        if (event) usageEventIds.push(event.eventId);
        return response;
      } catch (error) {
        if (error instanceof ModelUsageSettlementError) throw error;
        await dispatched.usage?.fail(error);
        throw error;
      }
    });
    return { handle, usageEventIds };
  }

  public async pollVideoGeneration(handle: VideoOperationHandle, signal?: AbortSignal) {
    const provider = await this.resolveVideoProvider(handle.providerId);
    return await pollRegisteredVideo(handle, async (operation: Parameters<VideoProviderSend>[0]) => {
      this.assertProviderHostAllowed(operation.url);
      const target = this.buildRequestTarget(provider, "chat", operation.url);
      const timeout = AbortSignal.timeout(30_000);
      const response = await fetchLlmProvider(target.url, {
        method: "GET",
        headers: target.headers,
        redirect: "manual",
        dispatcher: target.dispatcher,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Video provider rejected status polling (${response.status}).`);
      }
      return parseProviderJsonResponse("video status", response);
    });
  }

  public async openVideoGenerationResult(
    providerId: VideoGenerationProviderId,
    result: { url: string; providerAuth: boolean },
    signal?: AbortSignal,
  ): Promise<Response> {
    const descriptor = getVideoProviderDescriptor(providerId);
    const url = URL.parse(result.url);
    if (!descriptor || !url || url.protocol !== "https:" || url.username || url.password || url.hash) {
      throw new Error("Video provider returned an invalid result location.");
    }
    const trustedApi =
      result.providerAuth &&
      url.origin === descriptor.apiOrigin &&
      ((providerId === "google" && /^\/v1beta\/files\/[A-Za-z0-9_-]+:download$/u.test(url.pathname)) ||
        (providerId === "openrouter" && /^\/api\/v1\/videos\/[A-Za-z0-9_-]+\/content$/u.test(url.pathname)));
    if (result.providerAuth && !trustedApi) throw new Error("Video provider returned an invalid credential target.");

    const timeout = AbortSignal.timeout(120_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const openUncredentialed = async (target: URL): Promise<Response> => {
      if (target.protocol !== "https:" || target.username || target.password || target.hash) {
        throw new Error("Video download requires HTTPS without embedded credentials.");
      }
      assertHostAllowed(target.href, this.networkAllowlist);
      return await fetchLlmProvider(target.href, {
        redirect: "manual",
        dispatcher: this.resolveRequestDispatcher(target, undefined, undefined),
        signal: requestSignal,
      });
    };
    if (!trustedApi) return openUncredentialed(url);

    this.assertProviderHostAllowed(url.href);
    const resolved = await this.resolveVideoProvider(providerId);
    const target = this.buildRequestTarget(resolved, "chat", url.href);
    const response = await fetchLlmProvider(target.url, {
      headers: target.headers,
      redirect: "manual",
      dispatcher: target.dispatcher,
      signal: requestSignal,
    });
    if (response.status < 300 || response.status >= 400) return response;
    const location = response.headers.get("location");
    await response.body?.cancel();
    const redirect = location ? URL.parse(location, url) : null;
    if (!redirect) throw new Error("Video provider returned an invalid download redirect.");
    return openUncredentialed(redirect);
  }

  public isVideoProviderReady(id: VideoGenerationProviderId): boolean {
    const descriptor = getVideoProviderDescriptor(id);
    const provider = this.listProviders({ includeKnownKeychainPresence: true, useCache: true }).find(
      (entry) => entry.providerId === id,
    );
    const origin = provider && URL.parse(provider.baseUrl)?.origin;
    return Boolean(provider?.hasKeychainSecret && origin && descriptor?.configuredOrigins.includes(origin));
  }

  private async resolveVideoProvider(id: VideoGenerationProviderId): Promise<ResolvedProvider> {
    const descriptor = getVideoProviderDescriptor(id);
    const configured = this.selectConfiguredProvider(id);
    if (!descriptor || !descriptor.configuredOrigins.includes(new URL(configured.baseUrl).origin)) {
      throw new Error("Video generation requires an official configured provider endpoint.");
    }
    const { value } = await this.readKeychainApiKeyAsync(id, { offThreadOnly: false });
    if (!value?.trim()) throw new Error("Save the selected video provider's key in the keychain.");
    const request: LlmProviderRequestConfig | undefined =
      id === "openrouter"
        ? undefined
        : {
            auth:
              id === "google"
                ? { type: "header", headerName: "x-goog-api-key" }
                : { type: "header", headerName: "Authorization", scheme: "Key" },
          };
    return {
      provider: {
        providerId: id,
        label: configured.label,
        baseUrl: descriptor.apiOrigin,
        apiStyle: "openai-chat-completions",
        authMode: "api-key",
        defaultModel: descriptor.model,
        request,
      },
      apiKey: value.trim(),
      apiKeyFromKeychain: true,
    };
  }

  private async resolvePaidImageProvider(id: PaidImageProviderId): Promise<ResolvedProvider> {
    const configured = this.selectConfiguredProvider(id);
    const officialBase = id === "fal" ? "https://fal.run" : "https://openrouter.ai/api/v1";
    // Generic LLM configuration stores a root URL with an appended /v1.
    const configuredBase = id === "fal" ? `${officialBase}/v1` : officialBase;
    if (configured.baseUrl !== officialBase && configured.baseUrl !== configuredBase) {
      throw new Error("Paid image generation requires the official provider endpoint.");
    }
    this.assertProviderHostAllowed(officialBase);
    const { value: apiKey } = await this.readKeychainApiKeyAsync(id, { offThreadOnly: false });
    if (!apiKey?.trim()) throw new Error("Save a provider API key in the keychain before generating a paid image.");
    return {
      provider: {
        providerId: id,
        label: configured.label,
        baseUrl: officialBase,
        apiStyle: "openai-chat-completions",
        authMode: "api-key",
        defaultModel: getImageProviderDescriptor(id)!.defaultModel,
      },
      apiKey: apiKey.trim(),
      apiKeyFromKeychain: true,
    };
  }

  private assertKnownOpenAICodexProvider(): void {
    if (!this.providers.has("openai-codex")) {
      throw new Error("Unknown LLM provider: openai-codex");
    }
  }

  public async chatCompletions(
    request: ChatCompletionRequest,
    attributionInput: ModelUsageAttributionContext = {},
  ): Promise<ChatCompletionResponse> {
    if (!request.messages || request.messages.length === 0) {
      throw new Error("chat/completions requires at least one message");
    }

    // Provider-agnostic correctness pass: guarantee tool calls and tool results
    // are paired before any payload is built, so Anthropic / OpenAI-Responses
    // never 400 on an orphan tool_result or a tool_use with no matching result.
    // This is the single chokepoint every provider style funnels through.
    const sanitizedRequest = withSanitizedMessages(request);
    const attribution = normalizeModelUsageAttribution(
      this.dispatchGuardScope.applyLineage(attributionInput),
      "chat_initial",
    );

    const resolved = await this.resolveProvider(sanitizedRequest.providerId, { requireAuth: true });
    this.assertProviderHostAllowed(resolved.provider.baseUrl);
    const lease = await this.acquireLocalServiceLease(resolved, "chat_completion", sanitizedRequest.signal);
    try {
      const model = this.resolveRequestModel(resolved.provider, sanitizedRequest.model);
      this.assertFastModeAvailable(resolved.provider, model, sanitizedRequest);
      const reasoning = this.resolveDispatchReasoningProfile(
        this.providerSupportsDeferredToolLoading(resolved.provider, model)
          ? sanitizedRequest
          : stripDeferredToolLoading(sanitizedRequest),
        resolved.provider,
        model,
        attribution,
      );
      const apiStyle = resolveProviderExecutionApiStyle(resolved.provider, model);
      const providerAdapter = this.providerAdapters.get(apiStyle);
      let completion: ChatCompletionResponse;
      if (providerAdapter) {
        completion = await providerAdapter.chatCompletions(
          reasoning.request,
          resolved,
          model,
          this.providerAdapterHost,
          reasoning.attribution,
        );
      } else {
        switch (apiStyle) {
          case "openai-codex-responses":
          case "openai-responses":
            completion = await this.executeOpenAiResponses(reasoning.request, resolved, model, reasoning.attribution);
            break;
          default:
            completion = await this.executeChatCompletions(reasoning.request, resolved, model, reasoning.attribution);
        }
      }
      return attachReasoningReceipt(stripPrivateReasoningFromCompletion(completion), reasoning.receipt);
    } finally {
      await this.releaseLocalServiceLease(lease);
    }
  }

  /** Server-owned authority is rechecked before every HTTP attempt, including compatible retries. */
  public async chatCompletionsWithDispatchGuard(
    request: ChatCompletionRequest,
    attribution: ModelUsageAttributionContext,
    guard: LlmDispatchGuard,
  ): Promise<ChatCompletionResponse> {
    return await this.runWithDispatchGuard(guard, () => this.chatCompletions(request, attribution));
  }

  /** Server-owned scope over the complete workflow, including utility model
   * calls made by memory, hooks, planning and subsequent tool iterations. */
  public async runWithDispatchGuard<T>(guard: LlmDispatchGuard, operation: () => Promise<T>): Promise<T> {
    if (!this.modelUsageAccounting) throw new Error("Governed inference requires canonical model usage accounting.");
    return await this.dispatchGuardScope.run(guard, operation);
  }

  public async runWithDispatchAuthority<T>(
    lineage: LlmDispatchLineage,
    guard: LlmDispatchGuard,
    operation: () => Promise<T>,
  ): Promise<T> {
    if (!this.modelUsageAccounting) throw new Error("Governed inference requires canonical model usage accounting.");
    return await this.dispatchGuardScope.runWithLineage(lineage, guard, operation);
  }

  /** Embedding owners share canonical accounting and the current workflow
   * authority. Missing model bounds fail in the guard before any HTTP request;
   * they must never become an unmetered escape from a governed completion. */
  public async prepareScopedModelUsageDispatch(
    input: BeginModelUsageDispatchInput,
    transport: Pick<LlmDispatchGuardInput, "requestInputBytes"> = {},
  ) {
    input = { ...input, attribution: this.dispatchGuardScope.applyLineage(input.attribution) };
    const reservation = await this.modelUsageAccounting?.prepareDispatch(input);
    try {
      await this.authorizeModelUsageIntent(
        reservation?.eventId,
        input.attribution,
        {
          providerId: input.effectiveProviderId ?? "",
          modelId: input.effectiveModelId ?? "",
          apiStyle: input.effectiveApiStyle ?? "",
          configuredContextWindowTokens: input.outputCap?.configuredContextWindowTokens,
          credential: input.credential,
          pricing: input.pricing,
        },
        input.transportAttemptIndex,
        input.outputCap?.effectiveOutputTokenCap,
        transport,
      );
      return reservation;
    } catch (error) {
      await reservation?.abandon({ retainNoDispatchEvidence: true });
      throw error;
    }
  }

  /** Installs the Citadel Ward backstop that runs before every tracked JSON
   * provider dispatch, governed or not. The Gateway wires it after storage. */
  public setDispatchWardGuard(guard: LlmDispatchWardGuard | undefined): void {
    this.dispatchWardGuard = guard;
  }

  /** Whether the ward backstop would admit a dispatch to `providerId`; lets
   * fallback selection drop a refused target instead of failing on it. */
  public async admitsDispatchWard(attribution: ModelUsageAttributionContext, providerId: string): Promise<boolean> {
    try {
      const provider = this.providers.get(providerId);
      const baseUrl = provider?.baseUrl;
      const proxy = baseUrl
        ? selectActiveProviderProxy(new URL(baseUrl).hostname, provider?.request?.proxy)
        : undefined;
      await this.authorizeDispatchWard(attribution, providerId, baseUrl, readProxyOrigin(proxy));
      return true;
    } catch (error) {
      if (error instanceof LlmDispatchGuardRejectedError) return false;
      throw error;
    }
  }

  private async authorizeDispatchWard(
    attribution: ModelUsageAttributionContext,
    providerId: string,
    providerBaseUrl: string | undefined,
    proxyOrigin?: string,
  ): Promise<void> {
    const guard = this.dispatchWardGuard;
    if (!guard) return;
    try {
      await guard({ attribution, route: { providerId }, providerBaseUrl, proxyOrigin });
    } catch (error) {
      throw error instanceof LlmDispatchGuardRejectedError ? error : new LlmDispatchGuardRejectedError(error);
    }
  }

  private async authorizeModelUsageIntent(
    eventId: string | undefined,
    attribution: ModelUsageAttributionContext,
    route: LlmDispatchRoute,
    transportAttemptIndex: number,
    effectiveOutputTokenCap?: number,
    transport: Pick<LlmDispatchGuardInput, "requestInputBytes" | "localTransport"> = {},
  ): Promise<void> {
    const guard = this.dispatchGuardScope.get();
    if (!guard) return;
    try {
      if (!eventId) throw new Error("Governed inference requires a canonical usage intent.");
      await guard({
        usageEventId: eventId,
        attribution,
        route,
        transportAttemptIndex,
        effectiveOutputTokenCap,
        ...transport,
      });
    } catch (error) {
      throw error instanceof LlmDispatchGuardRejectedError ? error : new LlmDispatchGuardRejectedError(error);
    }
  }

  /** A lazy stream keeps its authority when next/return/throw run outside the
   * scope that created it. Parent authority remains cumulative. */
  public streamWithDispatchGuard<T, TReturn = void, TNext = unknown>(
    guard: LlmDispatchGuard,
    operation: () => AsyncGenerator<T, TReturn, TNext>,
  ): AsyncGenerator<T, TReturn, TNext> {
    if (!this.modelUsageAccounting) throw new Error("Governed inference requires canonical model usage accounting.");
    return this.dispatchGuardScope.stream(guard, operation);
  }

  /** Resolves the existing provider owner and returns only secret-free transport/pricing lineage. */
  public async resolveDispatchRoute(providerId: string, requestedModel: string): Promise<LlmDispatchRoute> {
    const resolved = await this.resolveProvider(providerId, { requireAuth: true });
    this.assertProviderHostAllowed(resolved.provider.baseUrl);
    const model = this.resolveRequestModel(resolved.provider, requestedModel);
    return this.dispatchRoute(resolved, model);
  }

  private dispatchRoute(resolved: ResolvedProvider, model: string): LlmDispatchRoute {
    return {
      providerId: resolved.provider.providerId,
      modelId: model,
      apiStyle: resolveProviderExecutionApiStyle(resolved.provider, model),
      configuredContextWindowTokens: this.getModelContextWindow(resolved.provider.providerId, model),
      credential: this.resolveModelUsageCredentialLineage(resolved, model),
      pricing: resolveModelPricingLineage(resolved.provider.providerId, model),
    };
  }

  public chatCompletionsStream(
    input: ChatCompletionRequest,
    attributionInput: ModelUsageAttributionContext = {},
  ): AsyncGenerator<Record<string, unknown>> {
    const operation = () => this.chatCompletionsStreamInternal(input, attributionInput);
    // Async generator bodies start on next(), potentially after a tool returns.
    // Capture any governed creation scope before handing out the iterator.
    return this.dispatchGuardScope.get() ? this.dispatchGuardScope.stream(async () => {}, operation) : operation();
  }

  private async *chatCompletionsStreamInternal(
    callerRequest: ChatCompletionRequest,
    attributionInput: ModelUsageAttributionContext = {},
  ): AsyncGenerator<Record<string, unknown>> {
    const { streamReasoningDeltas, ...request } = callerRequest;
    if (!request.messages || request.messages.length === 0) {
      throw new Error("chat/completions requires at least one message");
    }

    // See chatCompletions: pair tool calls/results once at the shared chokepoint
    // so every provider style sends an API-valid message list.
    const sanitizedRequest = withSanitizedMessages(request);
    const attribution = normalizeModelUsageAttribution(
      this.dispatchGuardScope.applyLineage(attributionInput),
      "chat_initial",
    );

    const resolved = await this.resolveProvider(sanitizedRequest.providerId, { requireAuth: true });
    this.assertProviderHostAllowed(resolved.provider.baseUrl);
    const lease = await this.acquireLocalServiceLease(resolved, "chat_completion", sanitizedRequest.signal);
    try {
      const model = this.resolveRequestModel(resolved.provider, sanitizedRequest.model);
      this.assertFastModeAvailable(resolved.provider, model, sanitizedRequest);
      const reasoning = this.resolveDispatchReasoningProfile(
        this.providerSupportsDeferredToolLoading(resolved.provider, model)
          ? sanitizedRequest
          : stripDeferredToolLoading(sanitizedRequest),
        resolved.provider,
        model,
        attribution,
      );
      const apiStyle = resolveProviderExecutionApiStyle(resolved.provider, model);
      const providerAdapter = this.providerAdapters.get(apiStyle);
      let stream: AsyncGenerator<Record<string, unknown>>;
      if (providerAdapter) {
        stream = providerAdapter.chatCompletionsStream(
          reasoning.request,
          resolved,
          model,
          this.providerAdapterHost,
          reasoning.attribution,
        );
      } else {
        switch (apiStyle) {
          case "openai-codex-responses":
          case "openai-responses":
            stream = this.executeOpenAiResponsesStream(reasoning.request, resolved, model, reasoning.attribution);
            break;
          default:
            stream = this.executeChatCompletionsStream(reasoning.request, resolved, model, reasoning.attribution);
        }
      }
      for await (const chunk of stream) {
        const reasoningByChoice = readChunkReasoningDeltas(chunk);
        const publicChunk = stripPrivateReasoningFromChunk(chunk);
        if (!streamReasoningDeltas && reasoningByChoice.size > 0 && isEmptyStreamFrame(publicChunk)) {
          // The stall watchdog of an open-ended reply must see that a long think is still moving.
          if (isOpenEndedReply(callerRequest)) yield markProgressOnlyFrame(publicChunk);
          continue;
        }
        const projected = streamReasoningDeltas ? attachReasoningDeltas(publicChunk, reasoningByChoice) : publicChunk;
        yield attachReasoningReceiptToChunk(projected, reasoning.receipt);
      }
    } finally {
      await this.releaseLocalServiceLease(lease);
    }
  }

  public resolveExecutionApiStyle(providerId?: string, model?: string): LlmApiStyle {
    const selectedId = normalizeConfiguredProviderId(providerId) ?? this.activeProviderId;
    if (!selectedId) {
      throw new Error("No active LLM provider is configured. Select a provider first.");
    }
    const provider = this.providers.get(selectedId);
    if (!provider) {
      throw new Error(`Unknown LLM provider: ${selectedId}`);
    }
    const resolvedModel = this.resolveRequestModel(provider, model);
    return resolveProviderExecutionApiStyle(provider, resolvedModel);
  }

  /**
   * Whether a Chat turn may send deferred tools (`defer_loading`) and `tool_reference` blocks.
   * Only the native Anthropic Messages API understands them: the built-in API-key provider or a
   * Claude Code OAuth provider, talking to api.anthropic.com. Proxies, Bedrock and the CLI never do.
   */
  public supportsDeferredToolLoading(providerId: string, model?: string): boolean {
    const selectedId = normalizeConfiguredProviderId(providerId);
    const provider = selectedId ? this.providers.get(selectedId) : undefined;
    if (!provider) return false;
    try {
      return this.providerSupportsDeferredToolLoading(provider, this.resolveRequestModel(provider, model));
    } catch {
      return false;
    }
  }

  /** Native Anthropic Messages on api.anthropic.com only; proxies and other styles get a stripped request. */
  private providerSupportsDeferredToolLoading(provider: LlmProviderConfig, model: string): boolean {
    if (!isAnthropicApiKeyProvider(provider) && !isClaudeCodeOAuthProvider(provider)) return false;
    if (!modelSupportsDeferredToolLoading(model)) return false;
    try {
      if (resolveProviderExecutionApiStyle(provider, model) !== "anthropic-messages") return false;
      return new URL(provider.baseUrl).hostname.toLowerCase() === "api.anthropic.com";
    } catch {
      return false;
    }
  }

  private async executeChatCompletions(
    request: ChatCompletionRequest,
    resolved: ResolvedProvider,
    model: string,
    attribution: ModelUsageAttributionContext,
  ): Promise<ChatCompletionResponse> {
    const normalizedMessages = normalizeProviderMessages(
      attribution.callKind === "chat_initial" &&
        resolved.provider.providerId === "llamacpp" &&
        isLocalChatEndpoint(resolved.provider)
        ? orderLocalChatMessages(request.messages, model)
        : request.messages,
      model,
    );

    const payload: Record<string, unknown> = {
      model,
      messages: normalizedMessages,
      stream: request.stream ?? false,
    };
    if (request.temperature !== undefined) payload.temperature = request.temperature;
    if (request.top_p !== undefined) payload.top_p = request.top_p;
    applyMaxTokensPayloadField({
      payload,
      providerId: resolved.provider.providerId,
      model,
      maxTokens: request.max_tokens,
    });
    if (request.tools !== undefined) payload.tools = request.tools;
    if (request.tool_choice !== undefined) payload.tool_choice = request.tool_choice;
    if (request.parallel_tool_calls !== undefined) payload.parallel_tool_calls = request.parallel_tool_calls;
    if (request.stop !== undefined) payload.stop = request.stop;
    if (request.response_format !== undefined) payload.response_format = request.response_format;
    applyProviderSpecificChatOptions({
      payload,
      providerId: resolved.provider.providerId,
      model,
      request,
    });
    if (request.metadata !== undefined) payload.metadata = request.metadata;

    const target = this.buildRequestTarget(resolved, "chat", `${resolved.provider.baseUrl}/chat/completions`);
    const timeoutMs = resolveChatCompletionTimeoutMs(request.timeoutMs, 60000);
    const eventIds: string[] = [];
    let dispatched = await this.postTrackedJsonRequest({
      resolved,
      model,
      requestedProviderId: attribution.requestedProviderId ?? request.providerId,
      requestedModelId: attribution.requestedModelId ?? request.model,
      attribution,
      transportAttemptIndex: 0,
      target,
      payload,
      timeoutMs,
      signal: request.signal,
      outputCapRecovery: {
        requestedOutputTokenCap: request.max_tokens,
        retriesRemaining: 1,
      },
    });
    eventIds.push(...(dispatched.priorModelUsageEventIds ?? []));
    if (dispatched.usage) eventIds.push(dispatched.usage.eventId);
    try {
      if (isRedirect(dispatched.response.status)) {
        throw new Error(`chat completion blocked redirect (${dispatched.response.status})`);
      }

      if (!dispatched.response.ok) {
        const errorText = await readProviderErrorBody("chat completion", dispatched.response);
        if (request.metadata !== undefined && isMetadataStoreCompatibilityError(errorText)) {
          const metadataError = createProviderMetadataCompatibilityError(
            buildHttpErrorFromText(
              "chat completion",
              dispatched.response.status,
              dispatched.response.statusText,
              errorText,
            ),
          );
          await dispatched.usage?.fail(metadataError);
          const retryParentEventId = dispatched.usage?.eventId;
          const fallbackPayload = { ...dispatched.effectivePayload };
          delete fallbackPayload.metadata;
          dispatched = await this.postTrackedJsonRequest({
            resolved,
            model,
            requestedProviderId: attribution.requestedProviderId ?? request.providerId,
            requestedModelId: attribution.requestedModelId ?? request.model,
            attribution,
            transportAttemptIndex: (dispatched.lastTransportAttemptIndex ?? 0) + 1,
            target,
            payload: fallbackPayload,
            timeoutMs,
            signal: request.signal,
            outputCapRecovery: {
              requestedOutputTokenCap: dispatched.logicalRequestedOutputTokenCap,
              retriesRemaining: dispatched.outputCapRetriesRemaining,
            },
            ...(retryParentEventId
              ? {
                  transportRetry: {
                    parentEventId: retryParentEventId,
                    reason: "metadata_compatibility" as const,
                  },
                }
              : {}),
          });
          eventIds.push(...(dispatched.priorModelUsageEventIds ?? []));
          if (dispatched.usage) eventIds.push(dispatched.usage.eventId);
          if (isRedirect(dispatched.response.status)) {
            throw new Error(`chat completion blocked redirect (${dispatched.response.status})`);
          }
          if (!dispatched.response.ok) {
            throw attachRetryAfter(
              new Error(await buildHttpError("chat completion", dispatched.response)),
              dispatched.response,
            );
          }
        } else {
          throw attachRetryAfter(
            new Error(
              buildHttpErrorFromText(
                "chat completion",
                dispatched.response.status,
                dispatched.response.statusText,
                errorText,
              ),
            ),
            dispatched.response,
          );
        }
      }

      const providerCompletion = await parseProviderJsonResponse<ChatCompletionResponse>(
        "chat completion",
        dispatched.response,
      );
      const completion = applyEstimatedCostToChatResponseWithSource(providerCompletion, {
        providerId: resolved.provider.providerId,
        model,
      });
      observeProviderUsageWithTrustedEstimate(dispatched.usage, providerCompletion.usage, completion.usage);
      dispatched.usage?.observeNormalized({ effectiveModelId: completion.model });
      await dispatched.usage?.succeed();
      return eventIds.length > 0 ? { ...completion, modelUsageEventIds: eventIds } : completion;
    } catch (error) {
      if (error instanceof ModelUsageSettlementError) throw error;
      await dispatched.usage?.fail(error);
      throw error;
    }
  }

  private async *executeChatCompletionsStream(
    request: ChatCompletionRequest,
    resolved: ResolvedProvider,
    model: string,
    attribution: ModelUsageAttributionContext,
  ): AsyncGenerator<Record<string, unknown>> {
    const normalizedMessages = normalizeProviderMessages(
      attribution.callKind === "chat_initial" &&
        resolved.provider.providerId === "llamacpp" &&
        isLocalChatEndpoint(resolved.provider)
        ? orderLocalChatMessages(request.messages, model)
        : request.messages,
      model,
    );

    const payload: Record<string, unknown> = {
      model,
      messages: normalizedMessages,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (request.temperature !== undefined) payload.temperature = request.temperature;
    if (request.top_p !== undefined) payload.top_p = request.top_p;
    applyMaxTokensPayloadField({
      payload,
      providerId: resolved.provider.providerId,
      model,
      maxTokens: request.max_tokens,
    });
    if (request.tools !== undefined) payload.tools = request.tools;
    if (request.tool_choice !== undefined) payload.tool_choice = request.tool_choice;
    if (request.parallel_tool_calls !== undefined) payload.parallel_tool_calls = request.parallel_tool_calls;
    if (request.stop !== undefined) payload.stop = request.stop;
    if (request.response_format !== undefined) payload.response_format = request.response_format;
    applyProviderSpecificChatOptions({
      payload,
      providerId: resolved.provider.providerId,
      model,
      request,
    });
    if (request.metadata !== undefined) payload.metadata = request.metadata;

    const target = this.buildRequestTarget(resolved, "chat", `${resolved.provider.baseUrl}/chat/completions`);
    const timeoutMs = resolveChatCompletionTimeoutMs(request.timeoutMs, 120000);
    const eventIds: string[] = [];
    let dispatched = await this.postTrackedJsonRequest({
      resolved,
      model,
      requestedProviderId: attribution.requestedProviderId ?? request.providerId,
      requestedModelId: attribution.requestedModelId ?? request.model,
      attribution,
      transportAttemptIndex: 0,
      target,
      payload,
      timeoutMs,
      signal: request.signal,
      outputCapRecovery: {
        requestedOutputTokenCap: request.max_tokens,
        retriesRemaining: 1,
      },
    });
    attemptLoop: while (true) {
      // eslint-disable-next-line no-useless-assignment -- async-generator cancellation reaches finally between yields.
      let terminal = false;
      let providerTerminal = false;
      let emittedVisibleChunk = false;
      appendUniqueUsageEventIds(eventIds, dispatched);
      try {
        if (isRedirect(dispatched.response.status)) {
          throw new Error(`chat completion blocked redirect (${dispatched.response.status})`);
        }

        if (!dispatched.response.ok) {
          const errorText = await readProviderErrorBody("chat completion", dispatched.response);
          if (request.metadata !== undefined && isMetadataStoreCompatibilityError(errorText)) {
            const metadataError = createProviderMetadataCompatibilityError(
              buildHttpErrorFromText(
                "chat completion",
                dispatched.response.status,
                dispatched.response.statusText,
                errorText,
              ),
            );
            await dispatched.usage?.fail(metadataError);
            const retryParentEventId = dispatched.usage?.eventId;
            const fallbackPayload = { ...dispatched.effectivePayload };
            delete fallbackPayload.metadata;
            dispatched = await this.postTrackedJsonRequest({
              resolved,
              model,
              requestedProviderId: attribution.requestedProviderId ?? request.providerId,
              requestedModelId: attribution.requestedModelId ?? request.model,
              attribution,
              transportAttemptIndex: (dispatched.lastTransportAttemptIndex ?? 0) + 1,
              target,
              payload: fallbackPayload,
              timeoutMs,
              signal: request.signal,
              outputCapRecovery: {
                requestedOutputTokenCap: dispatched.logicalRequestedOutputTokenCap,
                retriesRemaining: dispatched.outputCapRetriesRemaining,
              },
              ...(retryParentEventId
                ? {
                    transportRetry: {
                      parentEventId: retryParentEventId,
                      reason: "metadata_compatibility" as const,
                    },
                  }
                : {}),
            });
            appendUniqueUsageEventIds(eventIds, dispatched);
            if (isRedirect(dispatched.response.status)) {
              throw new Error(`chat completion blocked redirect (${dispatched.response.status})`);
            }
            if (!dispatched.response.ok) {
              throw attachRetryAfter(
                new Error(await buildHttpError("chat completion", dispatched.response)),
                dispatched.response,
              );
            }
          } else {
            throw attachRetryAfter(
              new Error(
                buildHttpErrorFromText(
                  "chat completion",
                  dispatched.response.status,
                  dispatched.response.statusText,
                  errorText,
                ),
              ),
              dispatched.response,
            );
          }
        }

        for await (const event of streamJsonSseResponse(dispatched.response, {
          onDone: () => {
            providerTerminal = true;
          },
        })) {
          await dispatched.usage?.renewLease();
          const providerErrorText = readOpenAiCompatibleStreamErrorText(event);
          if (providerErrorText) {
            const failure = attachProviderUsageEvidence(createProviderStreamError(providerErrorText), event);
            const recovered = !emittedVisibleChunk
              ? await this.retryTrackedOutputCapFailure({
                  resolved,
                  model,
                  requestedProviderId: attribution.requestedProviderId ?? request.providerId,
                  requestedModelId: attribution.requestedModelId ?? request.model,
                  attribution,
                  transportAttemptIndex: dispatched.lastTransportAttemptIndex ?? 0,
                  target,
                  payload: dispatched.effectivePayload,
                  timeoutMs,
                  signal: request.signal,
                  outputCapRecovery: {
                    requestedOutputTokenCap: dispatched.logicalRequestedOutputTokenCap,
                    retriesRemaining: dispatched.outputCapRetriesRemaining,
                  },
                  dispatched,
                  providerErrorText,
                  providerFailureEvidence: failure,
                })
              : undefined;
            if (recovered) {
              terminal = true;
              dispatched = recovered;
              continue attemptLoop;
            }
            throw failure;
          }
          const chunk = applyEstimatedCostToStreamChunkWithSource(event, {
            providerId: resolved.provider.providerId,
            model,
          });
          if (hasChatStreamFinishReason(chunk)) providerTerminal = true;
          observeProviderUsageWithTrustedEstimate(dispatched.usage, event.usage, chunk.usage);
          dispatched.usage?.observeNormalized({ effectiveModelId: firstNonEmptyString(chunk.model) });
          emittedVisibleChunk = true;
          yield attachStreamUsageEvents(chunk, eventIds);
        }
        if (!providerTerminal) throw new Error("Chat completion stream ended before a terminal marker");
        await dispatched.usage?.succeed();
        terminal = true;
        return;
      } catch (error) {
        if (error instanceof ModelUsageSettlementError) {
          terminal = true;
          throw error;
        }
        await dispatched.usage?.fail(error);
        terminal = true;
        throw error;
      } finally {
        if (!terminal) await dispatched.usage?.cancel(new Error("stream consumer cancelled"));
      }
    }
  }

  private async executeOpenAiResponses(
    request: ChatCompletionRequest,
    resolved: ResolvedProvider,
    model: string,
    attribution: ModelUsageAttributionContext,
  ): Promise<ChatCompletionResponse> {
    const payload = buildOpenAiResponsesPayload(request, model, resolved.provider);
    const codexResponsesProvider = isOpenAICodexResponsesProvider(resolved.provider);
    if (codexResponsesProvider) {
      payload.stream = true;
    }
    const target = this.buildRequestTarget(resolved, "responses", `${resolved.provider.baseUrl}/responses`);
    applyOpenAICodexResponsesLiteHeader(target.headers, resolved.provider, model);
    const timeoutMs = resolveChatCompletionTimeoutMs(request.timeoutMs, 60000);
    let dispatched = await this.postTrackedJsonRequest({
      resolved,
      model,
      requestedProviderId: attribution.requestedProviderId ?? request.providerId,
      requestedModelId: attribution.requestedModelId ?? request.model,
      attribution,
      transportAttemptIndex: 0,
      target,
      payload,
      timeoutMs,
      signal: request.signal,
      outputCapRecovery: {
        requestedOutputTokenCap: request.max_tokens,
        retriesRemaining: 1,
      },
    });
    while (true) {
      try {
        if (isRedirect(dispatched.response.status)) {
          throw new Error(`responses request blocked redirect (${dispatched.response.status})`);
        }
        if (!dispatched.response.ok) {
          throw attachRetryAfter(
            new Error(await buildHttpError("responses request", dispatched.response)),
            dispatched.response,
          );
        }

        let rawCompletion: ChatCompletionResponse;
        if (codexResponsesProvider && dispatched.response.body) {
          try {
            rawCompletion = await collectOpenAiResponsesStreamCompletion(
              dispatched.response,
              model,
              MAX_PROVIDER_SSE_EVENTS,
            );
          } catch (error) {
            const providerErrorText = readProviderOwnedOutputCapFailureText(error);
            const recovered = providerErrorText
              ? await this.retryTrackedOutputCapFailure({
                  resolved,
                  model,
                  requestedProviderId: attribution.requestedProviderId ?? request.providerId,
                  requestedModelId: attribution.requestedModelId ?? request.model,
                  attribution,
                  transportAttemptIndex: dispatched.lastTransportAttemptIndex ?? 0,
                  target,
                  payload: dispatched.effectivePayload,
                  timeoutMs,
                  signal: request.signal,
                  outputCapRecovery: {
                    requestedOutputTokenCap: dispatched.logicalRequestedOutputTokenCap,
                    retriesRemaining: dispatched.outputCapRetriesRemaining,
                  },
                  dispatched,
                  providerErrorText,
                  providerFailureEvidence: error,
                })
              : undefined;
            if (recovered) {
              dispatched = recovered;
              continue;
            }
            throw error;
          }
        } else {
          const json = await parseProviderJsonResponse("responses request", dispatched.response);
          if (json.status === "failed") {
            const failure = buildResponsesStreamFailureError({ type: "response.failed", response: json });
            const providerErrorText = readProviderOwnedOutputCapFailureText(failure);
            const recovered = providerErrorText
              ? await this.retryTrackedOutputCapFailure({
                  resolved,
                  model,
                  requestedProviderId: attribution.requestedProviderId ?? request.providerId,
                  requestedModelId: attribution.requestedModelId ?? request.model,
                  attribution,
                  transportAttemptIndex: dispatched.lastTransportAttemptIndex ?? 0,
                  target,
                  payload: dispatched.effectivePayload,
                  timeoutMs,
                  signal: request.signal,
                  outputCapRecovery: {
                    requestedOutputTokenCap: dispatched.logicalRequestedOutputTokenCap,
                    retriesRemaining: dispatched.outputCapRetriesRemaining,
                  },
                  dispatched,
                  providerErrorText,
                  providerFailureEvidence: failure,
                })
              : undefined;
            if (recovered) {
              dispatched = recovered;
              continue;
            }
            throw failure;
          }
          rawCompletion = adaptOpenAiResponsesResponse(json);
        }
        const completion = applyEstimatedCostToChatResponseWithSource(rawCompletion, {
          providerId: resolved.provider.providerId,
          model,
        });
        observeProviderUsageWithTrustedEstimate(dispatched.usage, rawCompletion.usage, completion.usage);
        dispatched.usage?.observeNormalized({ effectiveModelId: completion.model });
        const terminal = await dispatched.usage?.succeed();
        const eventIds = [...(dispatched.priorModelUsageEventIds ?? [])];
        if (terminal) eventIds.push(terminal.eventId);
        return eventIds.length > 0 ? { ...completion, modelUsageEventIds: eventIds } : completion;
      } catch (error) {
        if (error instanceof ModelUsageSettlementError) throw error;
        observeProviderFailureUsage(dispatched.usage, error, {
          providerId: resolved.provider.providerId,
          model,
        });
        await dispatched.usage?.fail(error);
        throw error;
      }
    }
  }

  private async *executeOpenAiResponsesStream(
    request: ChatCompletionRequest,
    resolved: ResolvedProvider,
    model: string,
    attribution: ModelUsageAttributionContext,
  ): AsyncGenerator<Record<string, unknown>> {
    const payload = buildOpenAiResponsesPayload(request, model, resolved.provider);
    payload.stream = true;

    const target = this.buildRequestTarget(resolved, "responses", `${resolved.provider.baseUrl}/responses`);
    applyOpenAICodexResponsesLiteHeader(target.headers, resolved.provider, model);
    const timeoutMs = resolveChatCompletionTimeoutMs(request.timeoutMs, 120000);
    let dispatched = await this.postTrackedJsonRequest({
      resolved,
      model,
      requestedProviderId: attribution.requestedProviderId ?? request.providerId,
      requestedModelId: attribution.requestedModelId ?? request.model,
      attribution,
      transportAttemptIndex: 0,
      target,
      payload,
      timeoutMs,
      signal: request.signal,
      outputCapRecovery: {
        requestedOutputTokenCap: request.max_tokens,
        retriesRemaining: 1,
      },
    });
    attemptLoop: while (true) {
      const accounting = dispatched.usage;
      const eventIds = [...(dispatched.priorModelUsageEventIds ?? []), ...(accounting ? [accounting.eventId] : [])];
      // eslint-disable-next-line no-useless-assignment -- async-generator cancellation reaches finally between yields.
      let terminal = false;
      let providerTerminal = false;
      let emittedVisibleChunk = false;
      try {
        if (isRedirect(dispatched.response.status)) {
          throw new Error(`responses request blocked redirect (${dispatched.response.status})`);
        }
        if (!dispatched.response.ok) {
          throw attachRetryAfter(
            new Error(await buildHttpError("responses request", dispatched.response)),
            dispatched.response,
          );
        }

        const contentType = dispatched.response.headers.get("content-type")?.toLowerCase() ?? "";
        const shouldParseAsSse =
          isOpenAICodexResponsesProvider(resolved.provider) || contentType.includes("text/event-stream");
        if (!shouldParseAsSse || !dispatched.response.body) {
          const json = await parseProviderJsonResponse("responses stream", dispatched.response);
          if (json.status === "failed") {
            const failure = buildResponsesStreamFailureError({ type: "response.failed", response: json });
            const providerErrorText = readProviderOwnedOutputCapFailureText(failure);
            const recovered = providerErrorText
              ? await this.retryTrackedOutputCapFailure({
                  resolved,
                  model,
                  requestedProviderId: attribution.requestedProviderId ?? request.providerId,
                  requestedModelId: attribution.requestedModelId ?? request.model,
                  attribution,
                  transportAttemptIndex: dispatched.lastTransportAttemptIndex ?? 0,
                  target,
                  payload: dispatched.effectivePayload,
                  timeoutMs,
                  signal: request.signal,
                  outputCapRecovery: {
                    requestedOutputTokenCap: dispatched.logicalRequestedOutputTokenCap,
                    retriesRemaining: dispatched.outputCapRetriesRemaining,
                  },
                  dispatched,
                  providerErrorText,
                  providerFailureEvidence: failure,
                })
              : undefined;
            if (recovered) {
              terminal = true;
              dispatched = recovered;
              continue attemptLoop;
            }
            throw failure;
          }
          const providerCompletion = adaptOpenAiResponsesResponse(json);
          const completion = applyEstimatedCostToChatResponseWithSource(providerCompletion, {
            providerId: resolved.provider.providerId,
            model,
          });
          observeProviderUsageWithTrustedEstimate(accounting, providerCompletion.usage, completion.usage);
          accounting?.observeNormalized({ effectiveModelId: completion.model });
          await accounting?.succeed();
          terminal = true;
          yield attachStreamUsageEvents(completion as Record<string, unknown>, eventIds);
          return;
        }

        const streamedFunctionCallIndexes = new Map<string, number>();
        let nextStreamedFunctionCallIndex = 0;
        const resolveStreamedFunctionCallIndex = (
          event: Record<string, unknown>,
          item: Record<string, unknown>,
        ): number => {
          const key =
            firstNonEmptyString(item.call_id, item.id, event.item_id) ?? `anonymous:${nextStreamedFunctionCallIndex}`;
          const existingIndex = streamedFunctionCallIndexes.get(key);
          if (existingIndex !== undefined) {
            return existingIndex;
          }
          const assignedIndex = nextStreamedFunctionCallIndex;
          nextStreamedFunctionCallIndex += 1;
          streamedFunctionCallIndexes.set(key, assignedIndex);
          return assignedIndex;
        };

        for await (const event of streamJsonSseResponse(dispatched.response, {
          forceSse: shouldParseAsSse,
          maxEvents: MAX_PROVIDER_SSE_EVENTS,
        })) {
          await accounting?.renewLease();
          const eventType = typeof event.type === "string" ? event.type : "";
          if (eventType === "response.output_text.delta") {
            emittedVisibleChunk = true;
            yield attachStreamUsageEvents(
              {
                id: String(event.item_id ?? event.response_id ?? event.id ?? "response"),
                choices: [
                  {
                    index: 0,
                    delta: {
                      content: String(event.delta ?? ""),
                    },
                  },
                ],
              },
              eventIds,
            );
            continue;
          }

          if (eventType === "response.output_item.done") {
            const item = isRecord(event.item) ? event.item : undefined;
            if (item?.type === "function_call") {
              const toolCallIndex = resolveStreamedFunctionCallIndex(event, item);
              emittedVisibleChunk = true;
              yield attachStreamUsageEvents(
                {
                  id: String(item.id ?? event.item_id ?? "response"),
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {
                            index: toolCallIndex,
                            id: String(item.call_id ?? item.id ?? "call"),
                            type: "function",
                            function: {
                              name: String(item.name ?? ""),
                              arguments: String(item.arguments ?? "{}"),
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
                eventIds,
              );
            }
            continue;
          }

          if ((eventType === "response.completed" || eventType === "response.incomplete") && isRecord(event.response)) {
            const adapted = adaptOpenAiResponsesResponse(event.response);
            const finalChunk = applyEstimatedCostToStreamChunkWithSource(
              {
                id: adapted.id,
                model: adapted.model,
                choices: [
                  {
                    index: 0,
                    delta: {},
                    finish_reason:
                      streamedFunctionCallIndexes.size > 0
                        ? "tool_calls"
                        : (adapted.choices?.[0]?.finish_reason ?? "stop"),
                  },
                ],
                usage: adapted.usage,
              },
              {
                providerId: resolved.provider.providerId,
                model,
              },
            );
            observeProviderUsageWithTrustedEstimate(accounting, adapted.usage, finalChunk.usage);
            accounting?.observeNormalized({ effectiveModelId: firstNonEmptyString(finalChunk.model) });
            providerTerminal = true;
            emittedVisibleChunk = true;
            yield attachStreamUsageEvents(finalChunk, eventIds);
            continue;
          }

          if (eventType === "response.failed") {
            const failure = buildResponsesStreamFailureError(event);
            const providerErrorText = readProviderOwnedOutputCapFailureText(failure);
            const recovered =
              !emittedVisibleChunk && providerErrorText
                ? await this.retryTrackedOutputCapFailure({
                    resolved,
                    model,
                    requestedProviderId: attribution.requestedProviderId ?? request.providerId,
                    requestedModelId: attribution.requestedModelId ?? request.model,
                    attribution,
                    transportAttemptIndex: dispatched.lastTransportAttemptIndex ?? 0,
                    target,
                    payload: dispatched.effectivePayload,
                    timeoutMs,
                    signal: request.signal,
                    outputCapRecovery: {
                      requestedOutputTokenCap: dispatched.logicalRequestedOutputTokenCap,
                      retriesRemaining: dispatched.outputCapRetriesRemaining,
                    },
                    dispatched,
                    providerErrorText,
                    providerFailureEvidence: failure,
                  })
                : undefined;
            if (recovered) {
              terminal = true;
              dispatched = recovered;
              continue attemptLoop;
            }
            throw failure;
          }
        }
        if (!providerTerminal) throw new Error("Responses stream ended before response.completed");
        await accounting?.succeed();
        terminal = true;
        return;
      } catch (error) {
        if (error instanceof ModelUsageSettlementError) {
          terminal = true;
          throw error;
        }
        observeProviderFailureUsage(accounting, error, {
          providerId: resolved.provider.providerId,
          model,
        });
        await accounting?.fail(error);
        terminal = true;
        throw error;
      } finally {
        if (!terminal) await accounting?.cancel(new Error("stream consumer cancelled"));
      }
    }
  }

  private selectConfiguredProvider(providerId?: string): LlmProviderConfig {
    const selectedId = normalizeConfiguredProviderId(providerId) ?? this.activeProviderId;
    if (!selectedId) {
      throw new Error("No active LLM provider is configured. Select a provider first.");
    }
    const provider = this.providers.get(selectedId);
    if (!provider) {
      throw new Error(`Unknown LLM provider: ${selectedId}`);
    }
    return provider;
  }

  private async resolveProvider(
    providerId?: string,
    options: { requireAuth?: boolean } = {},
  ): Promise<ResolvedProvider> {
    const provider = this.selectConfiguredProvider(providerId);

    const authMode = resolveProviderAuthMode(provider);
    if (authMode === "google-service-account" || authMode === "google-adc") {
      const secretStatus =
        authMode === "google-service-account"
          ? this.getProviderSecretStatus(provider.providerId, { includeKeychain: true, useCache: false })
          : undefined;
      if (secretStatus?.apiKeySource === "inline") {
        throw new Error(
          "Vertex AI service-account credentials must be stored in the Gateway keychain or referenced by apiKeyEnv.",
        );
      }
      const serviceAccountJson = authMode === "google-service-account" ? this.resolveApiKey(provider) : undefined;
      const cloud = await this.googleCloudAuth.resolve({
        providerId: provider.providerId,
        credentialMode: authMode === "google-service-account" ? "service-account" : "adc",
        serviceAccountJson,
        serviceAccountSource:
          secretStatus?.apiKeySource === "env"
            ? "env"
            : secretStatus?.apiKeySource === "keychain"
              ? "keychain"
              : undefined,
        projectId: resolveProviderEnvironmentValue(
          provider.googleCloud?.projectId,
          provider.googleCloud?.projectIdEnv,
          this.env,
        ),
        location: resolveProviderEnvironmentValue(
          provider.googleCloud?.location,
          provider.googleCloud?.locationEnv,
          this.env,
        ),
        endpointId: provider.googleCloud?.endpointId,
      });
      return {
        provider: { ...provider, baseUrl: cloud.baseUrl },
        apiKey: cloud.accessToken,
        credentialType: cloud.credentialType,
        credentialSource: cloud.credentialSource,
      };
    }

    if (authMode === "aws-sigv4") {
      const secretStatus = this.getProviderSecretStatus(provider.providerId, {
        includeKeychain: true,
        useCache: false,
      });
      if (secretStatus.apiKeySource === "inline") {
        throw new Error(
          "AWS SigV4 credentials must be stored in the Gateway keychain or provided through AWS_* environment variables.",
        );
      }
      return { provider, apiKey: this.resolveApiKey(provider) ?? this.resolveAwsEnvCredentials() };
    }

    // Keep the source of the live lookup on this dispatch only. Accounting must
    // describe the credential selected here, even if the key changes mid-request.
    if (options.requireAuth && isLocalChatEndpoint(provider)) {
      const key = this.readKeychainApiKey(provider.providerId);
      return {
        provider,
        apiKey: key || this.resolveConfiguredApiKey(provider),
        localDispatchKeySource: key ? "keychain" : this.buildQuickSecretStatus(provider).apiKeySource,
      };
    }

    const apiKey = isOpenAICodexProvider(provider)
      ? options.requireAuth
        ? await this.openAICodexOAuth.resolveAccessToken()
        : undefined
      : options.requireAuth
        ? this.resolveApiKey(provider)
        : await this.resolveModelCatalogApiKey(provider);
    if (options.requireAuth && provider.providerId.trim().toLowerCase() === "fireworks" && !apiKey) {
      throw new Error("Fireworks requires a configured API key before provider dispatch.");
    }
    return { provider, apiKey };
  }

  private async acquireLocalServiceLease(
    resolved: ResolvedProvider,
    purpose: LlmLocalServiceLeaseRequest["purpose"],
    signal?: AbortSignal,
  ): Promise<LlmLocalServiceLease | undefined> {
    if (resolved.provider.providerId.trim().toLowerCase() !== "llamacpp" || !this.localServiceLeaseAcquirer) {
      return undefined;
    }
    return this.localServiceLeaseAcquirer({
      providerId: resolved.provider.providerId,
      baseUrl: resolved.provider.baseUrl,
      purpose,
      signal,
    });
  }

  private async releaseLocalServiceLease(lease: LlmLocalServiceLease | undefined): Promise<void> {
    if (!lease) {
      return;
    }
    try {
      await lease.release();
    } catch (error) {
      log.warn("Failed to release local provider lease", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private resolveRequestModel(provider: LlmProviderConfig, requestedModel?: string): string {
    const fallbackModel =
      provider.providerId === this.activeProviderId
        ? (normalizeConfiguredActiveModel(this.activeModel) ?? provider.defaultModel)
        : provider.defaultModel;

    const resolvedModel = resolveConfiguredModelForProvider(provider, requestedModel, {
      fallbackModel,
      onMismatch: "throw",
    });
    if (!resolvedModel) {
      throw new Error(`No model is configured for ${provider.label}. Select a model first.`);
    }
    return resolvedModel;
  }

  private resolveApiKey(provider: LlmProviderConfig): string | undefined {
    return this.readKeychainApiKey(provider.providerId) || this.resolveConfiguredApiKey(provider);
  }

  private async resolveModelCatalogApiKey(provider: LlmProviderConfig): Promise<string | undefined> {
    let keychain: { supported: boolean; value?: string };
    try {
      // The catalog keeps its platform read; it runs only when a catalog is requested.
      keychain = await this.readKeychainApiKeyAsync(provider.providerId, { offThreadOnly: false });
    } catch {
      // Fall back to configured credentials when the OS keychain is unavailable.
      keychain = { supported: true };
    }
    if (!keychain.supported) return this.resolveApiKey(provider);
    if (this.providers.get(provider.providerId) !== provider) {
      throw new ConflictError({ message: "Provider configuration changed while loading its model catalog." });
    }
    return keychain.value || this.resolveConfiguredApiKey(provider);
  }

  /**
   * Async keychain read. Unsupported when the store has no async read or, with `offThreadOnly`,
   * when its read would block the event loop (macOS, Linux).
   */
  private async readKeychainApiKeyAsync(
    providerId: string,
    options: { offThreadOnly: boolean },
  ): Promise<{ supported: boolean; value?: string }> {
    const read = this.secretStore.getProviderApiKeyAsync?.(providerId, options);
    if (!read) return { supported: false };
    try {
      return { supported: true, value: await read };
    } catch (error) {
      if (error instanceof SecretStoreReadWouldBlockError) return { supported: false };
      throw error;
    }
  }

  private resolveConfiguredApiKey(provider: LlmProviderConfig): string | undefined {
    if (provider.apiKeyEnv) {
      const envValue = this.env[provider.apiKeyEnv];
      if (envValue && envValue.trim()) {
        return envValue.trim();
      }
    }
    if (provider.apiKey && provider.apiKey.trim()) {
      return provider.apiKey.trim();
    }
    return undefined;
  }

  private resolveAwsEnvCredentials(): string | undefined {
    const accessKeyId = this.env.AWS_ACCESS_KEY_ID?.trim();
    const secretAccessKey = this.env.AWS_SECRET_ACCESS_KEY?.trim();
    if (!accessKeyId || !secretAccessKey) {
      return undefined;
    }
    const sessionToken = this.env.AWS_SESSION_TOKEN?.trim();
    return JSON.stringify({ accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) });
  }

  private readKeychainApiKey(providerId: string, { failOnError = false } = {}): string | undefined {
    try {
      return this.secretStore.getProviderApiKey(providerId);
    } catch (error) {
      if (failOnError) throw error;
      return undefined;
    }
  }

  private assertProviderHostAllowed(baseUrl: string): void {
    if (!this.enforceNetworkAllowlist) {
      return;
    }
    // When an explicit runtime allowlist is configured, enforce it here at the
    // hostname level. When it is empty (the default), this hostname check is a
    // no-op — but the provider request dispatcher still applies a fetch-time,
    // DNS-rebinding-safe resolved-IP guard (see createProviderGuardedLookup),
    // so a host that re-resolves to a private/metadata/loopback address at
    // fetch time is blocked even with an empty allowlist. See Finding 4.
    if (this.networkAllowlist.length === 0) {
      return;
    }
    assertHostAllowed(baseUrl, this.networkAllowlist);
  }

  private buildHeaders(
    resolved: ResolvedProvider,
    purpose: "chat" | "models" | "responses" | "messages" = "chat",
    bodyKind: "json" | "multipart" = "json",
  ): Record<string, string> {
    const headers: Record<string, string> = {
      ...(bodyKind === "json" ? { "Content-Type": "application/json" } : {}),
      ...(resolved.provider.request?.headers ?? {}),
    };
    const explicitAuth = resolved.provider.request?.auth;
    const useAnthropicNativeHeaders =
      isAnthropicApiKeyProvider(resolved.provider) && (purpose === "models" || purpose === "messages");
    const useClaudeCodeOAuthHeaders =
      isClaudeCodeOAuthProvider(resolved.provider) && (purpose === "models" || purpose === "messages");

    const dispatchSecret = this.resolveDispatchSecret(resolved);

    delete headers.Authorization;
    delete headers["x-api-key"];
    applyRequestAuthHeaders(headers, explicitAuth, this.env, dispatchSecret);
    if (useClaudeCodeOAuthHeaders && !explicitAuth && dispatchSecret) {
      headers.Authorization = `Bearer ${dispatchSecret}`;
      headers["anthropic-beta"] = "oauth-2025-04-20";
      delete headers["x-api-key"];
    } else if (useAnthropicNativeHeaders && !explicitAuth && dispatchSecret) {
      headers["x-api-key"] = dispatchSecret;
      delete headers.Authorization;
    } else if (!explicitAuth && dispatchSecret) {
      headers.Authorization = `Bearer ${dispatchSecret}`;
    }
    if (useAnthropicNativeHeaders || useClaudeCodeOAuthHeaders) {
      headers["anthropic-version"] = "2023-06-01";
    }
    return headers;
  }

  private resolveDispatchSecret(resolved: ResolvedProvider): string | undefined {
    return resolveProviderAuthMode(resolved.provider) === "aws-sigv4" ? undefined : resolved.apiKey;
  }

  private buildRequestTarget(
    resolved: ResolvedProvider,
    purpose: "chat" | "models" | "responses" | "messages",
    endpoint: string,
    bodyKind: "json" | "multipart" = "json",
  ): LlmProviderRequestTarget {
    const headers = this.buildHeaders(resolved, purpose, bodyKind);
    const requestConfig = resolved.provider.request;
    const url = new URL(endpoint);
    const proxy = selectActiveProviderProxy(url.hostname, requestConfig?.proxy);
    const freshConnection = !proxy && resolved.provider.providerId === "llamacpp" && isConfiguredLoopbackHost(url.href);
    const dispatcher = this.resolveRequestDispatcher(url, requestConfig?.tls, proxy, freshConnection);
    const target = { url: endpoint, headers, dispatcher, proxyOrigin: readProxyOrigin(proxy) };
    const auth = requestConfig?.auth;
    if (!auth || auth.type !== "query") return target;
    const secret = resolveRequestAuthSecret(auth, this.env, this.resolveDispatchSecret(resolved));
    if (!secret) return target;
    url.searchParams.set(auth.queryParam, `${auth.prefix ?? ""}${secret}`);
    return { ...target, url: url.toString() };
  }

  private resolveRequestDispatcher(
    targetUrl: URL,
    tls: LlmProviderRequestConfig["tls"],
    proxy: LlmProviderRequestConfig["proxy"],
    freshConnection = false,
  ): Dispatcher | undefined {
    // SECURITY (Finding 4): every provider request now runs through a dispatcher
    // carrying a DNS-rebinding-safe guarded lookup — including the common case
    // with no proxy/TLS, which previously fell through to the unguarded global
    // fetch dispatcher. A configured proxy resolves the origin at the proxy, so
    // the local lookup cannot see it there; that path is deliberate operator
    // egress and still passes the hostname allowlist check upstream.
    const guardedLookup = proxy
      ? undefined
      : createProviderGuardedLookup(targetUrl.href, this.dnsLookup, () => this.networkAllowlist);

    const cacheKey = buildRequestDispatcherCacheKey(targetUrl.origin, tls, proxy, freshConnection);
    const cached = this.requestDispatcherCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const dispatcher = createRequestDispatcher(
      targetUrl,
      tls,
      proxy,
      this.env,
      this.tlsPathPolicy,
      guardedLookup,
      freshConnection,
    );
    if (!dispatcher) {
      return undefined;
    }
    this.requestDispatcherCache.set(cacheKey, dispatcher);
    return dispatcher;
  }

  private clearRequestDispatcherCache(): void {
    for (const dispatcher of this.requestDispatcherCache.values()) {
      const close = (dispatcher as { close?: () => Promise<void> }).close;
      if (typeof close === "function") {
        void close.call(dispatcher).catch((error) => {
          log.debug("request dispatcher close failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    }
    this.requestDispatcherCache.clear();
  }

  private buildQuickSecretStatus(provider: LlmProviderConfig): LlmProviderSecretStatus {
    const envSecret = provider.apiKeyEnv ? this.env[provider.apiKeyEnv]?.trim() : undefined;
    const inlineSecret = provider.apiKey?.trim();
    if (envSecret) {
      return {
        providerId: provider.providerId,
        hasApiKey: true,
        apiKeySource: "env",
        hasKeychainSecret: false,
        apiKeyRef: provider.apiKeyEnv,
      };
    }
    if (inlineSecret) {
      return {
        providerId: provider.providerId,
        hasApiKey: true,
        apiKeySource: "inline",
        hasKeychainSecret: false,
      };
    }
    if (
      resolveProviderAuthMode(provider) === "aws-sigv4" &&
      this.env.AWS_ACCESS_KEY_ID?.trim() &&
      this.env.AWS_SECRET_ACCESS_KEY?.trim()
    ) {
      return {
        providerId: provider.providerId,
        hasApiKey: true,
        apiKeySource: "env",
        hasKeychainSecret: false,
        apiKeyRef: "AWS_ACCESS_KEY_ID",
      };
    }
    return {
      providerId: provider.providerId,
      hasApiKey: false,
      apiKeySource: "none",
      hasKeychainSecret: false,
      apiKeyRef: provider.apiKeyEnv,
    };
  }

  /**
   * Starts one background pass of off-thread keychain reads for the API-key providers whose
   * presence is unknown. A projection never waits on it: until it finishes they show what is
   * already known. Later changes arrive through set/delete or a fresh read.
   */
  private warmKeychainPresence(): Promise<void> {
    if (!this.keychainPresenceWarm && Date.now() >= this.keychainPresenceRetryAt) {
      const epoch = this.keychainPresenceEpoch;
      this.keychainPresenceWarm = this.readKeychainPresence(epoch).then((complete) => {
        // An unavailable keychain or a failed read is retried by a later operator read.
        if (complete || epoch !== this.keychainPresenceEpoch) return;
        this.keychainPresenceRetryAt = Date.now() + KEYCHAIN_PRESENCE_RETRY_MS;
        this.keychainPresenceWarm = undefined;
      });
    }
    return this.keychainPresenceWarm ?? Promise.resolve();
  }

  /** Resolves false when the keychain could not be read, so the pass is retried later. */
  private async readKeychainPresence(epoch: number): Promise<boolean> {
    if (!this.isProviderKeychainAvailable()) return false;
    const unknown = [...this.providers.values()].filter((provider) => {
      if (this.keychainPresence.has(provider.providerId)) return false;
      const authMode = resolveProviderAuthMode(provider);
      if (isOpenAICodexProvider(provider) || authMode === "google-adc" || authMode === "claude-code-cli-login")
        return false;
      // A provider already configured by env or inline key needs no keychain read to show as such.
      return !this.buildQuickSecretStatus(provider).hasApiKey;
    });
    const reads = await Promise.all(
      unknown.map(async ({ providerId }) => {
        let read: { supported: boolean; value?: string };
        try {
          read = await this.readKeychainApiKeyAsync(providerId, { offThreadOnly: true });
        } catch {
          return false; // Presence stays unknown and is retried; the provider shows its configured-key status.
        }
        // No off-thread read on this platform: presence stays unknown rather than block the Gateway.
        if (!read.supported) return true;
        // A config replace, save, delete or fresh read since this pass started wins.
        if (epoch === this.keychainPresenceEpoch && !this.keychainPresence.has(providerId))
          this.keychainPresence.set(providerId, Boolean(read.value));
        return true;
      }),
    );
    return reads.every(Boolean);
  }

  private getCachedSecretStatus(providerId: string): LlmProviderSecretStatus | undefined {
    const cached = this.secretStatusCache.get(providerId);
    if (!cached) {
      return undefined;
    }
    if (Date.now() - cached.cachedAt > SECRET_STATUS_CACHE_TTL_MS) {
      this.secretStatusCache.delete(providerId);
      return undefined;
    }
    return cached.status;
  }

  private setCachedSecretStatus(status: LlmProviderSecretStatus): void {
    this.secretStatusCache.set(status.providerId, {
      status,
      cachedAt: Date.now(),
    });
  }

  private getModelDiscoveryAuthCacheToken(apiKey: string): string {
    let token = this.modelDiscoveryAuthTokens.get(apiKey);
    if (token === undefined) {
      token = randomUUID();
      this.modelDiscoveryAuthTokens.set(apiKey, token);
    }
    return token;
  }

  private async fetchModelsForResolvedProvider(resolved: ResolvedProvider): Promise<ModelDiscoveryResult> {
    const keys = this.buildModelDiscoveryCacheKeys(resolved);
    const catalogGeneration = this.modelCatalogGeneration;
    const codexGeneration = this.openAICodexModelCatalogGeneration;
    const now = Date.now();
    const cached = this.modelDiscoveryCache.get(keys.exact) ?? this.modelDiscoveryCache.get(keys.persisted);
    if (cached) {
      const ageMs = now - cached.cachedAt;
      if (cached.origin !== "disk" && ageMs < LlmService.MODEL_DISCOVERY_TTL_MS) {
        log.debug("model catalog cache hit", {
          providerId: resolved.provider.providerId,
          ageMs,
          itemCount: cached.result.items.length,
        });
        return cached.result;
      }

      // Stale-while-revalidate: if younger than 1 hour, return cached immediately
      // and trigger a background refresh. Disk-hydrated bootstrap entries are
      // also returned immediately even when older so Gateway readiness never
      // waits on remote provider catalog hydration.
      if (ageMs < 3600_000 || cached.origin === "disk") {
        log.debug("model catalog cache hit (stale, revalidating in background)", {
          providerId: resolved.provider.providerId,
          ageMs,
          itemCount: cached.result.items.length,
          origin: cached.origin,
        });

        const inFlight = this.modelDiscoveryInFlight.get(keys.exact);
        if (!inFlight) {
          const pending = this.fetchModelsForResolvedProviderUncached(resolved)
            .then((result) => {
              if (
                result.source !== "error_fallback" &&
                catalogGeneration === this.modelCatalogGeneration &&
                (!isOpenAICodexProvider(resolved.provider) ||
                  codexGeneration === this.openAICodexModelCatalogGeneration)
              ) {
                this.setModelDiscoveryCacheEntry(keys, result, Date.now(), resolved, { persist: true });
              }
              return result;
            })
            .catch((error) => {
              log.warn("model catalog background revalidation failed", {
                providerId: resolved.provider.providerId,
                error: error instanceof Error ? error.message : String(error),
              });
              return cached.result;
            })
            .finally(() => {
              if (this.modelDiscoveryInFlight.get(keys.exact) === pending)
                this.modelDiscoveryInFlight.delete(keys.exact);
            });
          this.modelDiscoveryInFlight.set(keys.exact, pending);
        }
        return markStaleModelDiscoveryResult(cached.result, cached.origin);
      }
    }
    // Stampede protection: coalesce concurrent cold-cache callers onto a single fetch.
    const inFlight = this.modelDiscoveryInFlight.get(keys.exact);
    if (inFlight) {
      return inFlight;
    }
    const pending = this.fetchModelsForResolvedProviderUncached(resolved)
      .then((result) => {
        // Cache live + template_fallback (successful fetches with known catalog), but
        // skip error_fallback so transient network errors retry on the next call.
        if (
          result.source !== "error_fallback" &&
          catalogGeneration === this.modelCatalogGeneration &&
          (!isOpenAICodexProvider(resolved.provider) || codexGeneration === this.openAICodexModelCatalogGeneration)
        ) {
          this.setModelDiscoveryCacheEntry(keys, result, Date.now(), resolved, { persist: true });
        }
        return result;
      })
      .finally(() => {
        if (this.modelDiscoveryInFlight.get(keys.exact) === pending) this.modelDiscoveryInFlight.delete(keys.exact);
      });
    this.modelDiscoveryInFlight.set(keys.exact, pending);
    return pending;
  }

  private buildModelDiscoveryCacheKeys(resolved: ResolvedProvider): ModelDiscoveryCacheKeys {
    const persisted = buildPersistedModelDiscoveryCacheKey(resolved.provider.providerId, resolved.provider.baseUrl);
    let exact = `${resolved.provider.providerId}::${resolved.provider.baseUrl}`;
    if (resolved.apiKey) {
      exact += `::auth_${this.getModelDiscoveryAuthCacheToken(resolved.apiKey)}`;
    }
    return { exact, persisted };
  }

  private setModelDiscoveryCacheEntry(
    keys: ModelDiscoveryCacheKeys,
    result: ModelDiscoveryResult,
    cachedAt: number,
    resolved: ResolvedProvider,
    options: { persist: boolean },
  ): void {
    const entry: ModelDiscoveryCacheEntry = {
      cachedAt,
      result,
      origin: "memory",
    };
    this.modelDiscoveryCache.set(keys.exact, entry);
    this.modelDiscoveryCache.set(keys.persisted, entry);
    if (options.persist && result.source !== "error_fallback") {
      this.persistModelDiscoverySnapshot(resolved.provider, result, cachedAt);
    }
  }

  private hydrateModelDiscoveryCacheFromDisk(): void {
    const snapshots = this.readPersistedModelCatalogSnapshots() ?? [];
    if (snapshots.length === 0) {
      return;
    }
    for (const snapshot of snapshots) {
      const provider = this.providers.get(snapshot.providerId);
      if (!provider || provider.baseUrl !== snapshot.baseUrl || isOpenAICodexProvider(provider)) {
        continue;
      }
      const cachedAt = Date.parse(snapshot.cachedAt);
      if (!Number.isFinite(cachedAt) || snapshot.items.length === 0) {
        continue;
      }
      this.modelDiscoveryCache.set(buildPersistedModelDiscoveryCacheKey(snapshot.providerId, snapshot.baseUrl), {
        cachedAt,
        origin: "disk",
        result: {
          items: snapshot.items,
          source: snapshot.source,
          warning: snapshot.warning,
        },
      });
    }
  }

  /** Resolves once every queued model-catalog cache write has settled (used by tests; writes never reject). */
  async flushModelCatalogWrites(): Promise<void> {
    await this.modelCatalogWriteQueue;
  }

  private persistModelDiscoverySnapshot(
    provider: LlmProviderConfig,
    result: ModelDiscoveryResult,
    cachedAt: number,
  ): void {
    const cachePath = this.modelCatalogCachePath;
    if (
      !cachePath ||
      isOpenAICodexProvider(provider) ||
      result.source === "error_fallback" ||
      result.items.length === 0
    ) {
      return;
    }
    // Serialized so two providers refreshing together cannot read-modify-write over each other.
    this.modelCatalogWriteQueue = this.modelCatalogWriteQueue.then(async () => {
      try {
        await writeModelCatalogSnapshotAtomically(cachePath, provider, result, cachedAt);
      } catch (error) {
        log.warn("failed to persist model catalog cache", {
          providerId: provider.providerId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }

  /** Undefined when the file exists but cannot be read or parsed (distinct from an empty/absent cache). */
  private readPersistedModelCatalogSnapshots(): ProviderModelCatalogSnapshot[] | undefined {
    if (!this.modelCatalogCachePath || !existsSync(this.modelCatalogCachePath)) {
      return [];
    }
    try {
      return parsePersistedModelCatalog(readFileSync(this.modelCatalogCachePath, "utf8"), this.modelCatalogCachePath);
    } catch (error) {
      log.warn("failed to read model catalog cache", {
        path: this.modelCatalogCachePath,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  private async fetchModelsForResolvedProviderUncached(
    resolved: ResolvedProvider,
    options: { skipLocalLease?: boolean } = {},
  ): Promise<ModelDiscoveryResult> {
    if (resolved.provider.apiStyle === "claude-code-cli") {
      // The CLI has no model listing; `--model` accepts these ids and the sonnet/opus/haiku/fable aliases.
      return {
        items: buildFallbackModelCatalog(resolved.provider.providerId, resolved.provider.defaultModel),
        source: "template_fallback",
        warning: "The Claude Code CLI does not list models. Showing the configured and template models.",
      };
    }
    if (resolved.provider.apiStyle === "bedrock-messages") {
      // The Bedrock runtime host has no model listing endpoint; the catalog is configuration only.
      return {
        items: buildBedrockModelCatalog(resolved.provider),
        source: "template_fallback",
        warning:
          "Amazon Bedrock does not list models on its runtime endpoint. Showing the configured and template models.",
      };
    }
    const fallback = buildFallbackModelCatalog(resolved.provider.providerId, resolved.provider.defaultModel);
    this.assertProviderHostAllowed(resolved.provider.baseUrl);
    const discoverySignal = AbortSignal.timeout(15_000);
    let lease: LlmLocalServiceLease | undefined;

    try {
      const catalogResolved = isOpenAICodexProvider(resolved.provider)
        ? { ...resolved, apiKey: resolved.apiKey ?? (await this.openAICodexOAuth.resolveAccessToken()) }
        : resolved;
      const catalogUrl = new URL(`${resolved.provider.baseUrl}/models`);
      if (isOpenAICodexProvider(resolved.provider)) {
        catalogUrl.searchParams.set("client_version", OPENAI_CODEX_CATALOG_CLIENT_VERSION);
      }
      const target = this.buildRequestTarget(catalogResolved, "models", catalogUrl.toString());
      // A local-runtime lease failure (runtime disabled in config, missing
      // binary, busy port) is a discovery outcome, not a caller error: it must
      // reach the same error_fallback path as a provider HTTP failure below
      // instead of escaping to the models route as a 400.
      lease = options.skipLocalLease
        ? undefined
        : await this.acquireLocalServiceLease(resolved, "model_discovery", discoverySignal);
      const requestInit: FetchRequestInitWithDispatcher = {
        method: "GET",
        headers: target.headers,
        signal: discoverySignal,
        redirect: "manual",
        dispatcher: target.dispatcher,
      };
      let response: Response;
      try {
        response = await fetchLlmProvider(target.url, requestInit);
      } catch (error) {
        rethrowIfProviderNetworkBlocked(error);
        throw error;
      }

      if (isRedirect(response.status)) {
        throw new Error(`model listing blocked redirect (${response.status})`);
      }

      if (!response.ok) {
        if (fallback.length > 0) {
          return {
            items: fallback,
            source: "error_fallback",
            warning: await buildHttpError("model listing", response),
          };
        }
        throw new Error(await buildHttpError("model listing", response));
      }

      const json = await parseProviderJsonResponse<unknown>("model listing", response);
      const items = isOpenAICodexProvider(resolved.provider)
        ? normalizeCodexModelRecords(json)
        : normalizeModelRecords(json);
      if (items.length > 0) {
        return { items, source: "live" };
      }
      if (resolved.provider.providerId === "llamacpp") {
        return { items: [], source: "live", warning: "The llama.cpp server reported no models." };
      }
      return {
        items: fallback,
        source: "template_fallback",
        warning: "Provider returned no models. Falling back to GoatCitadel's provider template.",
      };
    } catch (error) {
      // An SSRF/rebinding block must never be masked by a template-model
      // fallback — surface it so the caller sees the provider was blocked.
      if (error instanceof ProviderNetworkBlockedError) {
        throw error;
      }
      if (fallback.length > 0) {
        return { items: fallback, source: "error_fallback", warning: (error as Error).message };
      }
      throw error;
    } finally {
      await this.releaseLocalServiceLease(lease);
    }
  }
}

function buildPersistedModelDiscoveryCacheKey(providerId: string, baseUrl: string): string {
  return `${providerId}::${baseUrl}::persisted`;
}

function markStaleModelDiscoveryResult(result: ModelDiscoveryResult, origin: "memory" | "disk"): ModelDiscoveryResult {
  return {
    ...result,
    catalogStatus: "stale",
    warning:
      result.warning ??
      (origin === "disk"
        ? "Loaded from local model catalog cache; remote provider refresh is running in background."
        : "Showing a stale model catalog while remote provider refresh runs in background."),
  };
}

function buildProviderModelCatalogSnapshot(
  provider: LlmProviderConfig,
  result: ModelDiscoveryResult,
  cachedAt: number,
): ProviderModelCatalogSnapshot {
  const items = result.items.map((item) => ({ ...item }));
  return {
    snapshotId: `model-catalog-${provider.providerId}-${createHash("sha256")
      .update(`${provider.providerId}\0${provider.baseUrl}\0${cachedAt}`)
      .digest("hex")
      .slice(0, 16)}`,
    providerId: provider.providerId,
    baseUrl: provider.baseUrl,
    createdAt: new Date().toISOString(),
    cachedAt: new Date(cachedAt).toISOString(),
    source: result.source === "live" ? "live" : "template_fallback",
    status: result.source === "live" ? "fresh" : "fallback",
    items,
    itemCount: items.length,
    catalogHash: buildModelCatalogHash(items),
    warning: result.warning,
  };
}

function buildModelCatalogHash(items: LlmModelRecord[]): string {
  const normalized = [...items].sort((a, b) => a.id.localeCompare(b.id));
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

function isProviderModelCatalogSnapshot(value: unknown): value is ProviderModelCatalogSnapshot {
  const record = value as Partial<ProviderModelCatalogSnapshot> | undefined;
  return Boolean(
    record &&
    typeof record.snapshotId === "string" &&
    typeof record.providerId === "string" &&
    typeof record.baseUrl === "string" &&
    typeof record.cachedAt === "string" &&
    (record.source === "live" || record.source === "template_fallback") &&
    Array.isArray(record.items) &&
    record.items.every(isLlmModelRecord),
  );
}

function isLlmModelRecord(value: unknown): value is LlmModelRecord {
  const record = value as Partial<LlmModelRecord> | undefined;
  return Boolean(record && typeof record.id === "string" && record.id.trim().length > 0);
}

function normalizeProvider(provider: LlmProviderConfig): LlmProviderConfig {
  const cliMismatch = describeClaudeCodeCliApiStyleMismatch(provider.providerId, provider.apiStyle, provider.authMode);
  if (cliMismatch) throw new Error(cliMismatch);
  // The CLI ignores baseUrl and always egresses to Anthropic, so its profile may not
  // point the network allowlist or the ward at any other host.
  const configuredBase = provider.providerId === "claude-code-cli" ? CLAUDE_CODE_CLI_EGRESS_BASE_URL : provider.baseUrl;
  const base = configuredBase.trim().replace(/\/+$/, "");
  validateProviderBaseUrl(base);
  const canonicalBase = canonicalizeProviderUrl(provider.providerId, base);
  const withV1 = shouldAppendV1(provider.providerId, canonicalBase) ? `${canonicalBase}/v1` : canonicalBase;
  return {
    ...provider,
    baseUrl: withV1,
    apiStyle: normalizeProviderApiStyle(provider.providerId, provider.apiStyle),
    authMode:
      provider.providerId === "openai-codex"
        ? "codex-oauth"
        : provider.providerId === "claude-code"
          ? "claude-code-oauth"
          : provider.providerId === "claude-code-cli"
            ? "claude-code-cli-login"
            : (provider.authMode ?? defaultAuthModeForProvider(provider.providerId)),
    googleCloud: normalizeGoogleCloudConfig(provider.googleCloud),
    request: normalizeProviderRequestConfig(provider.request, provider.headers),
    headers: undefined,
  };
}

function normalizeProviderRequestConfig(
  request: LlmProviderRequestConfig | undefined,
  legacyHeaders: Record<string, string> | undefined,
): LlmProviderRequestConfig | undefined {
  const headers = {
    ...(legacyHeaders ?? {}),
    ...(request?.headers ?? {}),
  };
  const normalizedHeaders = Object.fromEntries(
    Object.entries(headers)
      .map(([key, value]) => [key.trim(), value] as const)
      .filter(([key, value]) => key.length > 0 && typeof value === "string"),
  );
  const normalizedRequest: LlmProviderRequestConfig = {
    ...(request ?? {}),
    headers: Object.keys(normalizedHeaders).length > 0 ? normalizedHeaders : undefined,
  };
  if (!normalizedRequest.headers && !normalizedRequest.auth && !normalizedRequest.proxy && !normalizedRequest.tls) {
    return undefined;
  }
  return normalizedRequest;
}

/** Internal write verification. Never returns configured values or a secret-derived fingerprint. */
export function matchesAppliedProviderTransport(
  actual: LlmProviderRequestConfig | undefined,
  requested: LlmProviderRequestConfig,
): boolean {
  return (
    canonicalJsonString(actual ?? null) ===
    canonicalJsonString(
      normalizeProviderRequestConfig(mergeProviderRequestConfig(actual, requested), undefined) ?? null,
    )
  );
}

function normalizeGoogleCloudConfig(config: LlmProviderConfig["googleCloud"]): LlmProviderConfig["googleCloud"] {
  if (!config) return undefined;
  const normalized = Object.fromEntries(
    Object.entries(config)
      .map(([key, value]) => [key, value?.trim()] as const)
      .filter((entry): entry is [string, string] => Boolean(entry[1])),
  ) as LlmProviderConfig["googleCloud"];
  return normalized && Object.keys(normalized).length > 0 ? normalized : undefined;
}

// SECURITY (codex finding #25a, #30): Compare the origin of two provider
// base URLs. Used by `previewModels` to decide whether the caller-supplied
// baseUrl is the same provider origin as the configured one;
// if not, inheriting stored secrets is unsafe.
export function previewHostsMatch(configuredBaseUrl: string | undefined, requestedBaseUrl: string): boolean {
  if (!configuredBaseUrl?.trim()) {
    return true;
  }
  try {
    const configured = new URL(configuredBaseUrl).origin.toLowerCase();
    const requested = new URL(requestedBaseUrl).origin.toLowerCase();
    return configured === requested;
  } catch {
    return false;
  }
}

function previewProxyRoutesMatch(
  existingRequest: LlmProviderRequestConfig | undefined,
  previewRequest: LlmProviderRequestConfig | undefined,
): boolean {
  if (!previewRequest) {
    return true;
  }
  const configuredProxyUrl = existingRequest?.proxy?.url?.trim();
  const requestedProxyUrl = previewRequest.proxy?.url?.trim();
  if (!configuredProxyUrl && !requestedProxyUrl) {
    return true;
  }
  if (!configuredProxyUrl || !requestedProxyUrl) {
    return false;
  }
  return previewHostsMatch(configuredProxyUrl, requestedProxyUrl);
}

function assertPreviewEnvironmentReferencesBound(
  existing: LlmProviderConfig | undefined,
  input: LlmModelPreviewRequest,
): void {
  const apiKeyEnv = input.apiKeyEnv?.trim();
  const requestAuthEnv = readRequestAuthEnvironmentReference(input.request?.auth);
  const proxyAuthEnv = readRequestAuthEnvironmentReference(input.request?.proxy?.auth);
  if (!apiKeyEnv && !requestAuthEnv && !proxyAuthEnv) {
    return;
  }
  if (!existing || !previewHostsMatch(existing.baseUrl, input.baseUrl)) {
    throw new Error("Preview environment credentials require a matching saved provider origin.");
  }
  if (apiKeyEnv && apiKeyEnv !== existing.apiKeyEnv?.trim()) {
    throw new Error("Preview apiKeyEnv must match the saved provider environment reference.");
  }
  if (requestAuthEnv) {
    const existingRequestAuthEnv = readRequestAuthEnvironmentReference(existing.request?.auth);
    if (requestAuthEnv !== existingRequestAuthEnv) {
      throw new Error("Preview request auth environment reference must match the saved provider configuration.");
    }
  }
  if (proxyAuthEnv) {
    const requestedProxyUrl = input.request?.proxy?.url;
    const existingProxyUrl = existing.request?.proxy?.url;
    const existingProxyAuthEnv = readRequestAuthEnvironmentReference(existing.request?.proxy?.auth);
    if (
      !requestedProxyUrl ||
      !existingProxyUrl ||
      !previewHostsMatch(existingProxyUrl, requestedProxyUrl) ||
      proxyAuthEnv !== existingProxyAuthEnv
    ) {
      throw new Error("Preview proxy auth environment reference must match the saved proxy configuration.");
    }
  }
  if ((apiKeyEnv || requestAuthEnv) && input.request?.proxy) {
    const existingProxyUrl = existing.request?.proxy?.url;
    if (!existingProxyUrl || !previewHostsMatch(existingProxyUrl, input.request.proxy.url)) {
      throw new Error("Preview requests using environment credentials require the saved provider proxy.");
    }
  }
}

function readRequestAuthEnvironmentReference(
  auth: LlmProviderRequestAuthConfig | LlmProviderRequestProxyAuthConfig | undefined,
): string | undefined {
  if (!auth) {
    return undefined;
  }
  return (auth.type === "bearer" ? auth.tokenEnv : auth.valueEnv)?.trim() || undefined;
}

// SECURITY (codex finding #15): Strip every secret-bearing field from a
// provider request config before serializing it for the LLM config
// endpoint. The endpoint is reachable to authenticated principals
// including device/companion tokens, and the raw `provider.request` object
// previously contained inline `auth.token`, `auth.value`, `proxy.auth.*`,
// and `headers["Authorization"]` values.
//
// We KEEP the non-secret fields (envVar names, tls.caFingerprint, proxy
// URL) so the UI can show which transport is in use, but never the values
// themselves. Env-var name fields are non-secret on their own — they merely
// tell the operator which env variable holds the real value.
function scrubProviderRequestSecrets(
  request: LlmProviderRequestConfig | undefined,
): LlmProviderRequestConfig | undefined {
  if (!request) {
    return undefined;
  }
  const cleaned: LlmProviderRequestConfig = {};
  if (request.auth) {
    if (request.auth.type === "bearer") {
      const auth: LlmProviderRequestAuthConfig = { type: "bearer" };
      if (request.auth.headerName) {
        auth.headerName = request.auth.headerName;
      }
      if (request.auth.tokenEnv) {
        // env-var NAME is fine to disclose; the value of the env var is not.
        auth.tokenEnv = request.auth.tokenEnv;
      }
      // Drop `auth.token` (inline literal secret).
      cleaned.auth = auth;
    } else if (request.auth.type === "header") {
      const auth: LlmProviderRequestAuthConfig = {
        type: "header",
        headerName: request.auth.headerName,
      };
      if (request.auth.scheme) {
        auth.scheme = request.auth.scheme;
      }
      if (request.auth.valueEnv) {
        auth.valueEnv = request.auth.valueEnv;
      }
      // Drop `auth.value` (inline literal secret).
      cleaned.auth = auth;
    }
  }
  if (request.proxy) {
    const proxyClean: NonNullable<LlmProviderRequestConfig["proxy"]> = { url: request.proxy.url };
    if (request.proxy.bypassHosts && request.proxy.bypassHosts.length > 0) {
      proxyClean.bypassHosts = [...request.proxy.bypassHosts];
    }
    if (request.proxy.auth) {
      if (request.proxy.auth.type === "bearer") {
        const auth: LlmProviderRequestProxyAuthConfig = { type: "bearer" };
        if (request.proxy.auth.headerName) {
          auth.headerName = request.proxy.auth.headerName;
        }
        if (request.proxy.auth.tokenEnv) {
          auth.tokenEnv = request.proxy.auth.tokenEnv;
        }
        proxyClean.auth = auth;
      } else if (request.proxy.auth.type === "header") {
        const auth: LlmProviderRequestProxyAuthConfig = {
          type: "header",
          headerName: request.proxy.auth.headerName,
        };
        if (request.proxy.auth.scheme) {
          auth.scheme = request.proxy.auth.scheme;
        }
        if (request.proxy.auth.valueEnv) {
          auth.valueEnv = request.proxy.auth.valueEnv;
        }
        proxyClean.auth = auth;
      }
    }
    if (request.proxy.tls) {
      proxyClean.tls = scrubTlsConfig(request.proxy.tls);
    }
    cleaned.proxy = proxyClean;
  }
  if (request.tls) {
    cleaned.tls = scrubTlsConfig(request.tls);
  }
  // `request.headers` is intentionally dropped — its keys are arbitrary and
  // every Authorization/Cookie/X-API-Key header value would otherwise leak.
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

function mergeProviderRequestConfig(
  existing: LlmProviderRequestConfig | undefined,
  incoming: LlmProviderRequestConfig | undefined,
): LlmProviderRequestConfig | undefined {
  if (!incoming) {
    return existing ? structuredClone(existing) : undefined;
  }
  const merged: LlmProviderRequestConfig = { ...structuredClone(existing), ...structuredClone(incoming) };
  merged.headers = mergeProviderHeaders(existing?.headers, incoming.headers);
  merged.auth = mergeProviderAuthConfig(existing?.auth, incoming.auth);
  if (incoming.proxy) {
    merged.proxy = {
      ...structuredClone(existing?.proxy),
      ...structuredClone(incoming.proxy),
      url: preserveProjectedProviderString(existing?.proxy?.url, incoming.proxy.url) ?? incoming.proxy.url,
      auth: mergeProviderAuthConfig(existing?.proxy?.auth, incoming.proxy.auth),
      tls: mergeProviderTlsConfig(existing?.proxy?.tls, incoming.proxy.tls),
    };
  } else if (existing?.proxy) {
    merged.proxy = structuredClone(existing.proxy);
  }
  merged.tls = mergeProviderTlsConfig(existing?.tls, incoming.tls);
  return merged;
}

function mergeProviderHeaders(
  existing: Record<string, string> | undefined,
  incoming: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!incoming) {
    return existing ? { ...existing } : undefined;
  }
  return { ...existing, ...incoming };
}

function mergeGoogleCloudConfig(
  existing: LlmProviderConfig["googleCloud"],
  incoming: LlmProviderConfig["googleCloud"],
): LlmProviderConfig["googleCloud"] {
  if (!incoming) return existing ? { ...existing } : undefined;
  return { ...existing, ...incoming };
}

function mergeProviderAuthConfig<T extends LlmProviderRequestAuthConfig | LlmProviderRequestProxyAuthConfig>(
  existing: T | undefined,
  incoming: T | undefined,
): T | undefined {
  if (!incoming) {
    return existing ? structuredClone(existing) : undefined;
  }
  if (!existing || existing.type !== incoming.type) {
    return structuredClone(incoming);
  }
  const raw = existing as unknown as Record<string, unknown>;
  const update = incoming as unknown as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...raw, ...update };
  for (const key of ["token", "value"] as const) {
    if (update[key] === SECRET_REDACTION_MARKER) {
      merged[key] = raw[key];
    }
  }
  return merged as unknown as T;
}

function mergeProviderTlsConfig(
  existing: LlmProviderRequestTlsConfig | undefined,
  incoming: LlmProviderRequestTlsConfig | undefined,
): LlmProviderRequestTlsConfig | undefined {
  if (!incoming) {
    return existing ? structuredClone(existing) : undefined;
  }
  return { ...structuredClone(existing), ...structuredClone(incoming) };
}

function preserveProjectedProviderString(
  existing: string | undefined,
  incoming: string | undefined,
): string | undefined {
  return incoming?.includes(SECRET_REDACTION_MARKER) ? existing : incoming;
}

// Helper: TLS config in this contract has only non-secret fields (paths
// and flags), but file paths can reveal local layout, so we keep only the
// shape that's safe to surface to ordinary authenticated callers.
function scrubTlsConfig(tls: LlmProviderRequestTlsConfig): LlmProviderRequestTlsConfig {
  const cleaned: LlmProviderRequestTlsConfig = {};
  if (typeof tls.insecureSkipVerify === "boolean") {
    cleaned.insecureSkipVerify = tls.insecureSkipVerify;
  }
  if (tls.serverName) {
    cleaned.serverName = tls.serverName;
  }
  // caCertPath / clientCertPath / clientKeyPath omitted — they reveal local
  // filesystem layout and indirectly hint at which secrets are in play.
  return cleaned;
}

function normalizeProviderApiStyle(
  providerId: string,
  apiStyle: LlmApiStyle | undefined,
  authMode?: LlmProviderConfig["authMode"],
): LlmApiStyle {
  if (providerId === "openai-codex") {
    return "openai-codex-responses";
  }
  if (providerId === "claude-code-cli") {
    return "claude-code-cli";
  }
  // The CLI transport and its login mode are tied to their own provider id; refuse instead of
  // silently falling back to HTTP or recording subscription lineage for another provider.
  const cliMismatch = describeClaudeCodeCliApiStyleMismatch(providerId, apiStyle, authMode);
  if (cliMismatch) {
    throw new Error(`Provider "${providerId}": ${cliMismatch}`);
  }
  if (
    apiStyle === "openai-chat-completions" ||
    apiStyle === "openai-responses" ||
    apiStyle === "openai-codex-responses" ||
    apiStyle === "anthropic-messages" ||
    apiStyle === "bedrock-messages"
  ) {
    return apiStyle;
  }
  if (providerId === "openai") {
    return "openai-responses";
  }
  if (providerId === "anthropic" || providerId === "claude-code") {
    return "anthropic-messages";
  }
  return "openai-chat-completions";
}

function resolveProviderExecutionApiStyle(provider: LlmProviderConfig, model: string): LlmApiStyle {
  if (isOpenAICodexProvider(provider)) {
    return "openai-codex-responses";
  }

  if (provider.providerId === "openai") {
    if (provider.apiStyle === "openai-chat-completions") {
      return "openai-chat-completions";
    }
    return isOpenAiResponsesPreferredModel(model) ? "openai-responses" : "openai-chat-completions";
  }

  if (provider.providerId === "anthropic" || provider.providerId === "claude-code") {
    return provider.apiStyle === "openai-chat-completions" ? "openai-chat-completions" : "anthropic-messages";
  }

  return provider.apiStyle === "openai-responses" || provider.apiStyle === "openai-codex-responses"
    ? "openai-chat-completions"
    : provider.apiStyle;
}

function isOpenAiResponsesPreferredModel(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  return /^gpt-(?:5|6)(?:$|[.-])/.test(normalized);
}

function resolveConfiguredModelForProvider(
  provider: LlmProviderConfig,
  model: string | undefined,
  options: {
    fallbackModel?: string;
    onMismatch: "fallback" | "throw";
  },
): string | undefined {
  const normalizedModel = normalizeConfiguredActiveModel(model);
  if (!normalizedModel) {
    return options.fallbackModel ? normalizeRequestedModel(provider.providerId, options.fallbackModel) : undefined;
  }

  const foreignProviderId = inferForeignProviderForModel(provider.providerId, normalizedModel);
  if (foreignProviderId) {
    if (options.onMismatch === "throw") {
      throw new Error(
        `Model ${normalizedModel} belongs to ${foreignProviderId}; switch providers or choose a ${provider.providerId} model.`,
      );
    }
    return options.fallbackModel ? normalizeRequestedModel(provider.providerId, options.fallbackModel) : undefined;
  }

  return normalizeRequestedModel(provider.providerId, normalizedModel);
}

const ANTHROPIC_MODEL_FAMILY_PROVIDER_IDS: ReadonlySet<string> = new Set([
  "anthropic",
  "claude-code",
  "claude-code-cli",
]);

function inferForeignProviderForModel(providerId: string, model: string): string | undefined {
  if (providerAllowsForeignModelIds(providerId)) {
    return undefined;
  }
  if (providerRecognizesModelId(providerId, model)) {
    return undefined;
  }
  const ownerProviderId = inferProviderForModelId(model);
  if (!ownerProviderId || ownerProviderId === providerId) {
    return undefined;
  }
  // Anthropic, the Claude Code token route and the local CLI share one model id space;
  // a template listing an id first must not take it away from the others.
  if (ANTHROPIC_MODEL_FAMILY_PROVIDER_IDS.has(providerId) && ANTHROPIC_MODEL_FAMILY_PROVIDER_IDS.has(ownerProviderId)) {
    return undefined;
  }
  return ownerProviderId;
}

function normalizeRequestedModel(providerId: string, model: string): string {
  const trimmed = model.trim();
  if (providerId === "claude-code") {
    return trimmed.replace(/^claude-code\//i, "");
  }
  if (providerId === "claude-code-cli") {
    return trimmed.replace(/^claude-code-cli\//i, "");
  }
  if (providerId === "openai-codex") {
    return trimmed.replace(/^openai-codex\//i, "");
  }
  if (providerId !== "google") {
    return trimmed;
  }

  if (!trimmed || trimmed.startsWith("models/")) {
    return trimmed;
  }

  if (/^(gemini|gemma)-/i.test(trimmed)) {
    return `models/${trimmed}`;
  }

  return trimmed;
}

/**
 * Data-driven provider URL canonicalization rules.
 * Adding a new provider URL quirk is a config change, not a code change.
 */
const PROVIDER_URL_CANONICALIZATION: Record<string, { match: RegExp; replace: string }[]> = {
  google: [{ match: /\/v1beta\/openai\/v1$/i, replace: "/v1beta/openai" }],
  moonshot: [{ match: /api\.moonshot\.cn/i, replace: "api.moonshot.ai" }],
  minimax: [{ match: /api\.minimax\.chat/i, replace: "api.minimax.io" }],
};

function canonicalizeProviderUrl(providerId: string, baseUrl: string): string {
  if (providerId === "openai-codex") {
    return "https://chatgpt.com/backend-api/codex";
  }
  const rules = PROVIDER_URL_CANONICALIZATION[providerId];
  if (rules) {
    let result = baseUrl;
    for (const rule of rules) {
      if (rule.match.test(result)) {
        result = result.replace(rule.match, rule.replace);
      }
    }
    return result;
  }

  // Perplexity needs pathname-level logic that doesn't fit the simple match/replace model.
  if (providerId === "perplexity") {
    const parsed = new URL(baseUrl);
    const urlPath = parsed.pathname.replace(/\/+$/, "");
    if (urlPath === "/v1" || urlPath === "/api/v1") {
      parsed.pathname = "/";
      return parsed.toString().replace(/\/+$/, "");
    }
  }

  return baseUrl;
}

function buildFallbackModelCatalog(providerId: string, defaultModel: string | undefined): LlmModelRecord[] {
  const template = findProviderTemplate(providerId);
  const ids = new Set<string>();

  const pushId = (value: string | undefined): void => {
    const trimmed = value?.trim();
    if (trimmed) {
      ids.add(trimmed);
    }
  };

  pushId(defaultModel);
  for (const model of template?.knownModels ?? []) {
    pushId(model);
  }

  return Array.from(ids, (id) => ({ id }));
}

function buildBedrockModelCatalog(provider: LlmProviderConfig): LlmModelRecord[] {
  return mergeModelCatalogs(
    buildFallbackModelCatalog(provider.providerId, provider.defaultModel),
    buildFallbackModelCatalog("bedrock", undefined),
  );
}

function defaultModelMetadataPath(configFilePath: string | undefined): string {
  if (!configFilePath) {
    return findNearestModelMetadataPath(process.cwd()) ?? "config/llm-model-metadata.json";
  }
  return path.join(path.dirname(configFilePath), "llm-model-metadata.json");
}

function findNearestModelMetadataPath(startDir: string): string | undefined {
  let current = path.resolve(startDir);
  while (true) {
    const candidate = path.join(current, "config", "llm-model-metadata.json");
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

function normalizeCodexModelRecords(payload: unknown): LlmModelRecord[] {
  if (!isPlainRecord(payload) || !Array.isArray(payload.models)) return [];
  return normalizeModelRecords({
    models: payload.models.filter(
      (value): value is Record<string, unknown> =>
        isPlainRecord(value) && (value.visibility === undefined || value.visibility === "list"),
    ),
  });
}

function normalizeModelRecords(payload: unknown): LlmModelRecord[] {
  const records = extractModelRecordArray(payload);
  const normalized: LlmModelRecord[] = [];
  for (const record of records) {
    const id = extractModelId(record);
    if (!id) {
      continue;
    }
    normalized.push({
      id,
      label: extractModelLabel(record, id),
      ownedBy:
        typeof record.owned_by === "string"
          ? record.owned_by
          : typeof record.ownedBy === "string"
            ? record.ownedBy
            : undefined,
      created:
        typeof record.created === "number"
          ? record.created
          : typeof record.created_at === "number"
            ? record.created_at
            : typeof record.createdAt === "number"
              ? record.createdAt
              : undefined,
      contextWindow: extractPositiveInteger(
        // `context_length` is the OpenRouter/aggregator field name.
        record.context_length ?? record.context_window ?? record.contextWindow ?? record.max_context_length,
      ),
      outputTokenLimit: extractPositiveInteger(
        record.max_output_tokens ??
          record.output_token_limit ??
          record.outputTokenLimit ??
          // OpenRouter nests the completion cap under top_provider.
          (isPlainRecord(record.top_provider) ? record.top_provider.max_completion_tokens : undefined),
      ),
      reasoningEfforts: extractCodexReasoningEfforts(record.supported_reasoning_levels),
      fastModeAvailable: extractCodexFastModeAvailability(record),
    });
  }
  return normalized;
}

const CODEX_WIRE_REASONING_EFFORTS = new Set<ChatCompletionReasoningEffort>([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

function extractCodexReasoningEfforts(value: unknown): ChatCompletionReasoningEffort[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const efforts = new Set<ChatCompletionReasoningEffort>();
  for (const item of value) {
    const effort = isPlainRecord(item) ? item.effort : undefined;
    if (typeof effort === "string" && CODEX_WIRE_REASONING_EFFORTS.has(effort as ChatCompletionReasoningEffort)) {
      efforts.add(effort as ChatCompletionReasoningEffort);
    }
  }
  return efforts.size > 0 ? [...efforts] : undefined;
}

function extractCodexFastModeAvailability(record: Record<string, unknown>): boolean | undefined {
  const serviceTiers = record.service_tiers;
  const legacyTiers = record.additional_speed_tiers;
  if (!Array.isArray(serviceTiers) && !Array.isArray(legacyTiers)) return undefined;
  return (
    (Array.isArray(serviceTiers) &&
      serviceTiers.some((tier) => isPlainRecord(tier) && (tier.id === "priority" || tier.id === "fast"))) ||
    (Array.isArray(legacyTiers) && (legacyTiers.includes("fast") || legacyTiers.includes("priority")))
  );
}

function extractModelLabel(record: Record<string, unknown>, id: string): string | undefined {
  const candidates = [record.label, record.display_name, record.name];
  for (const candidate of candidates) {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (trimmed && trimmed !== id) {
        return trimmed;
      }
    }
  }
  return undefined;
}

function extractPositiveInteger(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  const truncated = Math.trunc(value);
  return truncated > 0 ? truncated : undefined;
}

function mergeModelCatalogs(primary: LlmModelRecord[], fallback: LlmModelRecord[]): LlmModelRecord[] {
  const merged: LlmModelRecord[] = [];
  const seen = new Set<string>();
  for (const record of [...primary, ...fallback]) {
    const id = record.id.trim();
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    merged.push({
      ...record,
      id,
    });
  }
  return merged;
}

function extractModelRecordArray(payload: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(payload)) {
    return payload.filter(isPlainRecord);
  }
  if (!isPlainRecord(payload)) {
    return [];
  }

  const candidates = [payload.data, payload.items, payload.models];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      return candidate.filter(isPlainRecord);
    }
  }

  return [];
}

function extractModelId(record: Record<string, unknown>): string | undefined {
  const candidates = [record.id, record.slug, record.name, record.model];
  for (const candidate of candidates) {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (trimmed) {
        return trimmed;
      }
    }
  }
  return undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function shouldAppendV1(providerId: string, baseUrl: string): boolean {
  if (providerId === "perplexity" || providerId === "openai-codex" || providerId === "vertex") {
    return false;
  }
  const parsed = new URL(baseUrl);
  const path = parsed.pathname.replace(/\/+$/, "");

  // No path segment -> default to OpenAI-style /v1.
  if (!path || path === "/") {
    return true;
  }

  // Already points at v1 explicitly.
  if (/\/v1$/i.test(path)) {
    return false;
  }

  // Keep provider-specific versioned paths (e.g. /api/paas/v4, /v1beta/openai).
  if (/\/v\d+(?:\.\d+)?$/i.test(path) || /\/openai$/i.test(path)) {
    return false;
  }

  return true;
}

function parsePersistedModelCatalog(text: string, cachePath: string): ProviderModelCatalogSnapshot[] | undefined {
  const parsed = JSON.parse(text) as Partial<PersistedModelCatalogFile>;
  if (parsed.version !== 1 || !Array.isArray(parsed.snapshots)) {
    log.warn("model catalog cache has an unexpected shape", { path: cachePath });
    return undefined;
  }
  return parsed.snapshots.filter(isProviderModelCatalogSnapshot);
}

/**
 * Read-modify-write of the shared catalog file. Writes a temp file and renames it into place, and refuses to
 * replace a file it cannot parse (it may still hold other providers' snapshots).
 */
async function writeModelCatalogSnapshotAtomically(
  cachePath: string,
  provider: LlmProviderConfig,
  result: ModelDiscoveryResult,
  cachedAt: number,
): Promise<void> {
  let persisted: ProviderModelCatalogSnapshot[] | undefined = [];
  try {
    persisted = parsePersistedModelCatalog(await readFile(cachePath, "utf8"), cachePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      persisted = undefined;
      log.warn("failed to read model catalog cache", {
        path: cachePath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (persisted === undefined) {
    log.warn("skipping model catalog cache write because the existing file is unreadable", {
      path: cachePath,
      providerId: provider.providerId,
    });
    return;
  }
  const existing = persisted.filter(
    (snapshot) => !(snapshot.providerId === provider.providerId && snapshot.baseUrl === provider.baseUrl),
  );
  const payload: PersistedModelCatalogFile = {
    version: 1,
    snapshots: [...existing, buildProviderModelCatalogSnapshot(provider, result, cachedAt)],
  };
  await mkdir(path.dirname(cachePath), { recursive: true });
  const tempPath = `${cachePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(
      tempPath,
      `${JSON.stringify(payload, null, 2)}
`,
      "utf8",
    );
    await renameWithShortRetry(tempPath, cachePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Windows rejects rename-over with EPERM/EBUSY while a reader briefly holds the target open. */
async function renameWithShortRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 5 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}

async function buildHttpError(action: string, response: Response): Promise<string> {
  const text = await readProviderErrorBody(action, response);
  const snippet = text.slice(0, 400);
  return `${action} failed (${response.status} ${response.statusText}): ${snippet}`;
}

async function readProviderErrorBody(action: string, response: Response): Promise<string> {
  return readBoundedResponseText(response, {
    maxBytes: MAX_PROVIDER_ERROR_BODY_BYTES,
    timeoutMs: PROVIDER_ERROR_BODY_TIMEOUT_MS,
    label: action,
  });
}

function buildHttpErrorFromText(action: string, status: number, statusText: string, text: string): string {
  const snippet = text.slice(0, 400);
  return `${action} failed (${status} ${statusText}): ${snippet}`;
}

// Re-exported for backward compatibility; the implementation now lives in
// ./llm-response-parsing.ts so provider adapters can import it without a cycle.
export { parseProviderJsonResponse };

function resolveRequestAuthSecret(
  auth: LlmProviderRequestAuthConfig,
  env: NodeJS.ProcessEnv,
  fallbackApiKey?: string,
): string | undefined {
  if (auth.type === "bearer") {
    return auth.token?.trim() || (auth.tokenEnv ? env[auth.tokenEnv]?.trim() : undefined) || fallbackApiKey;
  }
  if (auth.type === "header") {
    return auth.value?.trim() || (auth.valueEnv ? env[auth.valueEnv]?.trim() : undefined) || fallbackApiKey;
  }
  return auth.value?.trim() || (auth.valueEnv ? env[auth.valueEnv]?.trim() : undefined) || fallbackApiKey;
}

function applyRequestAuthHeaders(
  headers: Record<string, string>,
  auth: LlmProviderRequestAuthConfig | undefined,
  env: NodeJS.ProcessEnv,
  fallbackApiKey?: string,
): void {
  if (!auth) {
    return;
  }
  const secret = resolveRequestAuthSecret(auth, env, fallbackApiKey);
  if (!secret) {
    return;
  }
  if (auth.type === "query") {
    return;
  }
  if (auth.type === "bearer") {
    headers[auth.headerName?.trim() || "Authorization"] = `Bearer ${secret}`;
    return;
  }
  headers[auth.headerName] = auth.scheme ? `${auth.scheme} ${secret}` : secret;
}

function isMetadataStoreCompatibilityError(text: string): boolean {
  const normalized = text.toLowerCase();
  return (
    normalized.includes("metadata") &&
    normalized.includes("store") &&
    (normalized.includes("only allowed") || normalized.includes("enabled"))
  );
}

function createProviderMetadataCompatibilityError(message: string): Error {
  const error = new Error(message);
  error.name = "ProviderMetadataCompatibilityError";
  return error;
}

function resolveChatCompletionTimeoutMs(value: number | undefined, fallbackMs: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return fallbackMs;
  }
  return Math.max(1, Math.floor(value));
}

function normalizeModelUsageAttribution(
  input: ModelUsageAttributionContext,
  defaultCallKind: NonNullable<ModelUsageAttributionContext["callKind"]>,
): ModelUsageAttributionContext {
  return {
    ...input,
    operationId: input.operationId?.trim() || `llm:${randomUUID()}`,
    dispatchGeneration: input.dispatchGeneration?.trim() || randomUUID(),
    callKind: input.callKind ?? defaultCallKind,
    attemptIndex: input.attemptIndex ?? 0,
    fallbackIndex: input.fallbackIndex ?? 0,
    repairIndex: input.repairIndex ?? 0,
  };
}

function attachStreamUsageEvents<T extends Record<string, unknown>>(value: T, eventIds: string[]): T {
  if (eventIds.length === 0) return value;
  return {
    ...value,
    model_usage_event_id: eventIds[eventIds.length - 1],
    model_usage_event_ids: [...eventIds],
  };
}

function attachReasoningReceipt(
  response: ChatCompletionResponse,
  receipt: ChatCompletionReasoningReceipt | undefined,
): ChatCompletionResponse {
  if (!receipt) return response;
  return {
    ...response,
    routing: {
      ...(response.routing ?? {}),
      reasoning: receipt,
    },
  };
}

function attachReasoningReceiptToChunk(
  chunk: Record<string, unknown>,
  receipt: ChatCompletionReasoningReceipt | undefined,
): Record<string, unknown> {
  if (!receipt) return chunk;
  return {
    ...chunk,
    routing: {
      ...(isRecord(chunk.routing) ? chunk.routing : {}),
      reasoning: receipt,
    },
  };
}

const PRIVATE_REASONING_RESPONSE_FIELDS = new Set([
  "analysis",
  "reasoning",
  "reasoning_content",
  "reasoning_details",
  "thinking",
]);
const MAX_PUBLIC_RESPONSE_SANITIZE_NODES = 50_000;

function stripPrivateReasoningFromCompletion(response: ChatCompletionResponse): ChatCompletionResponse {
  return sanitizeProviderResponseForPublicProjection(response as Record<string, unknown>) as ChatCompletionResponse;
}

function readChunkReasoningDeltas(chunk: Record<string, unknown>): Map<number, string> {
  const result = new Map<number, string>();
  const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
  choices.forEach((choice, position) => {
    if (!isRecord(choice) || !isRecord(choice.delta)) return;
    const text =
      typeof choice.delta.reasoning_content === "string"
        ? choice.delta.reasoning_content
        : typeof choice.delta.reasoning === "string"
          ? choice.delta.reasoning
          : "";
    if (text) result.set(position, text);
  });
  return result;
}

function attachReasoningDeltas(
  chunk: Record<string, unknown>,
  reasoningByChoice: Map<number, string>,
): Record<string, unknown> {
  if (reasoningByChoice.size === 0 || !Array.isArray(chunk.choices)) return chunk;
  return {
    ...chunk,
    choices: chunk.choices.map((choice, position) => {
      const text = reasoningByChoice.get(position);
      if (!text || !isRecord(choice)) return choice;
      return { ...choice, delta: { ...(isRecord(choice.delta) ? choice.delta : {}), reasoning_content: text } };
    }),
  };
}

function isEmptyStreamFrame(chunk: Record<string, unknown>): boolean {
  if (chunk.usage !== undefined) return false;
  const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
  return choices.every(
    (choice) =>
      isRecord(choice) &&
      choice.message === undefined &&
      (choice.finish_reason === undefined || choice.finish_reason === null) &&
      (!isRecord(choice.delta) || Object.keys(choice.delta).length === 0),
  );
}

function stripPrivateReasoningFromChunk(chunk: Record<string, unknown>): Record<string, unknown> {
  return sanitizeProviderResponseForPublicProjection(chunk);
}

export function sanitizeProviderResponseForPublicProjection(chunk: Record<string, unknown>): Record<string, unknown> {
  const sanitized = Object.create(null) as Record<string, unknown>;
  const seen = new WeakSet<object>();
  seen.add(chunk);
  let visitedNodes = 1;
  const pending: Array<{
    source: Record<string, unknown> | unknown[];
    target: Record<string, unknown> | unknown[];
  }> = [{ source: chunk, target: sanitized }];

  const cloneValue = (value: unknown): unknown => {
    visitedNodes += 1;
    if (visitedNodes > MAX_PUBLIC_RESPONSE_SANITIZE_NODES) {
      throw new Error("Provider response exceeded the public sanitization node limit.");
    }
    if (!Array.isArray(value) && !isRecord(value)) return value;
    if (seen.has(value)) {
      throw new Error("Provider response contained a cyclic or aliased object graph.");
    }
    seen.add(value);
    const target: Record<string, unknown> | unknown[] = Array.isArray(value)
      ? []
      : (Object.create(null) as Record<string, unknown>);
    pending.push({ source: value, target });
    return target;
  };

  // Provider JSON can place private reasoning metadata below arbitrary vendor
  // envelopes, content parts, or stream-delta extensions. Walk the complete
  // bounded response graph iteratively so deeply nested payloads cannot escape
  // the filter or exhaust the JavaScript call stack. Tool-call argument strings
  // and every non-private public field remain byte-for-byte unchanged.
  while (pending.length > 0) {
    const next = pending.pop();
    if (!next) break;
    if (Array.isArray(next.source) && Array.isArray(next.target)) {
      for (const value of next.source) next.target.push(cloneValue(value));
      continue;
    }
    if (Array.isArray(next.source) || Array.isArray(next.target)) continue;
    for (const [key, value] of Object.entries(next.source)) {
      if (isPrivateReasoningResponseField(key)) continue;
      Object.defineProperty(next.target, key, {
        value: cloneValue(value),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  return sanitized;
}

function isPrivateReasoningResponseField(key: string): boolean {
  const normalized = key.trim().toLowerCase().replaceAll("-", "_");
  return (
    PRIVATE_REASONING_RESPONSE_FIELDS.has(normalized) ||
    normalized === "reasoningcontent" ||
    normalized === "reasoningdetails" ||
    normalized === "thinkingcontent" ||
    normalized === "internal_reasoning" ||
    normalized === "chain_of_thought"
  );
}

function hasChatStreamFinishReason(chunk: Record<string, unknown>): boolean {
  if (!Array.isArray(chunk.choices)) return false;
  return chunk.choices.some(
    (choice) => isRecord(choice) && choice.finish_reason !== undefined && choice.finish_reason !== null,
  );
}

function isLocalBillingProvider(providerId: string): boolean {
  return new Set(["llamacpp", "lmstudio", "localai", "ollama"]).has(providerId.trim().toLowerCase());
}

function normalizeSecretFreeProviderEndpoint(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "invalid-provider-url";
  }
}

function projectProviderRequestAuthShape(auth: LlmProviderRequestAuthConfig | undefined) {
  if (!auth) {
    return undefined;
  }
  if (auth.type === "bearer") {
    return {
      type: auth.type,
      headerName: auth.headerName?.trim().toLowerCase(),
      tokenEnv: auth.tokenEnv,
    };
  }
  if (auth.type === "header") {
    return {
      type: auth.type,
      headerName: auth.headerName.trim().toLowerCase(),
      valueEnv: auth.valueEnv,
      scheme: auth.scheme,
    };
  }
  return {
    type: auth.type,
    queryParam: auth.queryParam,
    valueEnv: auth.valueEnv,
    prefix: auth.prefix,
  };
}

function projectProviderTlsShape(tls: LlmProviderRequestTlsConfig | undefined) {
  return tls
    ? {
        insecureSkipVerify: Boolean(tls.insecureSkipVerify),
        caCertPath: tls.caCertPath,
        clientCertPath: tls.clientCertPath,
        clientKeyPath: tls.clientKeyPath,
        serverName: tls.serverName?.trim().toLowerCase(),
      }
    : undefined;
}

function fingerprintProviderCredentialConfig(provider: LlmProviderConfig): string {
  const secretFree = {
    providerId: provider.providerId,
    endpoint: normalizeSecretFreeProviderEndpoint(provider.baseUrl),
    apiStyle: provider.apiStyle,
    authMode: resolveProviderAuthMode(provider),
    apiKeyEnv: provider.apiKeyEnv,
    googleCloud: provider.googleCloud,
    requestAuth: projectProviderRequestAuthShape(provider.request?.auth),
    headerNames: Object.keys(provider.request?.headers ?? provider.headers ?? {})
      .map((name) => name.trim().toLowerCase())
      .sort(),
  };
  return createHash("sha256").update(canonicalJsonString(secretFree)).digest("hex");
}

function fingerprintProviderRouteConfig(
  provider: LlmProviderConfig,
  model: string,
  contextWindowTokens: number,
  claudeCodeCli: ClaudeCodeCliRuntime | undefined,
): string {
  const proxy = provider.request?.proxy;
  const secretFree = {
    schemaVersion: "llm.provider-route-config.v1",
    providerId: provider.providerId,
    model,
    contextWindowTokens,
    resolvedApiStyle: resolveProviderExecutionApiStyle(provider, model),
    credentialConfigFingerprint: fingerprintProviderCredentialConfig(provider),
    capabilities: inferProviderCapabilities(provider, claudeCodeCli),
    requestTransport: {
      tls: projectProviderTlsShape(provider.request?.tls),
      proxy: proxy
        ? {
            endpoint: normalizeSecretFreeProviderEndpoint(proxy.url),
            bypassHosts: [...(proxy.bypassHosts ?? [])].map((host) => host.trim().toLowerCase()).sort(),
            auth: projectProviderRequestAuthShape(proxy.auth),
            tls: projectProviderTlsShape(proxy.tls),
          }
        : undefined,
    },
  };
  return createHash("sha256").update(canonicalJsonString(secretFree)).digest("hex");
}

function resolveRequestAuthSource(auth: LlmProviderRequestAuthConfig | undefined): "inline" | "env" | "none" {
  if (!auth) return "none";
  if (auth.type === "bearer") {
    if (auth.token?.trim()) return "inline";
    return auth.tokenEnv?.trim() ? "env" : "none";
  }
  if (auth.value?.trim()) return "inline";
  return auth.valueEnv?.trim() ? "env" : "none";
}

function applyMaxTokensPayloadField(input: {
  payload: Record<string, unknown>;
  providerId: string;
  model: string;
  maxTokens: number | undefined;
}): void {
  if (input.maxTokens === undefined) {
    return;
  }
  if (shouldUseMaxCompletionTokens(input.providerId, input.model)) {
    input.payload.max_completion_tokens = input.maxTokens;
    return;
  }
  input.payload.max_tokens = input.maxTokens;
}

type OutputCapPayloadField =
  | { field: "max_tokens" | "max_completion_tokens" | "max_output_tokens"; value: number; rewritable: true }
  | { field: "inferenceConfig.maxTokens"; value: number; rewritable: false };

/**
 * Reads the single output-cap field of a provider payload. Bedrock's nested
 * `inferenceConfig.maxTokens` is evidence for accounting and dispatch guards
 * only: its body is SigV4-signed, so output-cap recovery must never rewrite it.
 */
export function resolveOutputCapPayloadField(
  payload: Readonly<Record<string, unknown>>,
): OutputCapPayloadField | undefined {
  const isOutputCap = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
  const candidates: OutputCapPayloadField[] = [];
  for (const field of ["max_tokens", "max_completion_tokens", "max_output_tokens"] as const) {
    const value = payload[field];
    if (isOutputCap(value)) candidates.push({ field, value, rewritable: true });
  }
  const inferenceConfig = payload.inferenceConfig;
  if (isRecord(inferenceConfig) && isOutputCap(inferenceConfig.maxTokens)) {
    candidates.push({ field: "inferenceConfig.maxTokens", value: inferenceConfig.maxTokens, rewritable: false });
  }
  return candidates.length === 1 ? candidates[0] : undefined;
}

function isOutputCapRecoveryHttpStatus(status: number): boolean {
  // Known provider output-cap rejections are client/request-shape failures.
  // Never turn auth, rate-limit, redirect, or server failures into redispatch.
  return status === 400 || status === 413 || status === 422;
}

function shouldUseMaxCompletionTokens(providerId: string, model: string): boolean {
  if (providerId !== "openai") {
    return false;
  }
  const normalized = model.trim().toLowerCase();
  return /^gpt-5(?:$|[.-])/.test(normalized);
}

/**
 * Every request carries its own time limit. Undici's default of five minutes, for the header and for any silence after
 * it, would cut a longer one short.
 */
const NO_TRANSPORT_TIMEOUTS = { headersTimeout: 0, bodyTimeout: 0 };

function createRequestDispatcher(
  targetUrl: URL,
  tls: LlmProviderRequestConfig["tls"],
  proxy: LlmProviderRequestConfig["proxy"],
  env: NodeJS.ProcessEnv,
  tlsPathPolicy: LlmServiceOptions["tlsPathPolicy"],
  guardedLookup: ProviderDnsLookupFn | undefined,
  freshConnection: boolean,
): Dispatcher | undefined {
  const tlsOptions = targetUrl.protocol === "https:" ? buildRequestTlsOptions(tls, tlsPathPolicy) : undefined;
  if (proxy) {
    const proxyHeaders = buildProxyRequestHeaders(proxy.auth, env);
    return new ProxyAgent({
      uri: proxy.url,
      headers: proxyHeaders,
      proxyTls: buildRequestTlsOptions(proxy.tls, tlsPathPolicy),
      requestTls: tlsOptions,
      ...NO_TRANSPORT_TIMEOUTS,
    });
  }
  // Non-proxy path: always attach the guarded lookup (merged with any TLS
  // overrides) so the resolved-IP guard runs even when no TLS override exists.
  // Without a guarded lookup and without TLS options there is nothing to
  // configure, so returning undefined (default dispatcher) is acceptable.
  const connect: UndiciConnectOptions | undefined = guardedLookup
    ? { ...(tlsOptions ?? {}), lookup: guardedLookup }
    : tlsOptions;
  if (!connect) {
    return undefined;
  }
  return new Agent({
    connect,
    // llama.cpp can close an idle socket while the event loop is busy. Avoid
    // stale reuse up front: a failed POST may already have reached the model.
    ...(freshConnection ? { pipelining: 0 } : {}),
    ...NO_TRANSPORT_TIMEOUTS,
  });
}

function buildRequestDispatcherCacheKey(
  origin: string,
  tls: LlmProviderRequestConfig["tls"],
  proxy: LlmProviderRequestConfig["proxy"],
  freshConnection: boolean,
): string {
  return JSON.stringify({
    origin,
    freshConnection,
    useProxy: Boolean(proxy),
    proxyUrl: proxy?.url,
    proxyAuth: proxy?.auth ?? undefined,
    proxyTls: proxy?.tls ?? undefined,
    tls: tls ?? undefined,
  });
}

function buildRequestTlsOptions(
  tlsConfig: LlmProviderRequestTlsConfig | undefined,
  tlsPathPolicy: LlmServiceOptions["tlsPathPolicy"],
): UndiciConnectOptions | undefined {
  if (!tlsConfig) {
    return undefined;
  }

  const connectOptions: UndiciConnectOptions = {};
  let hasTlsOverride = false;

  if (tlsConfig.insecureSkipVerify !== undefined) {
    connectOptions.rejectUnauthorized = !tlsConfig.insecureSkipVerify;
    hasTlsOverride = true;
  }
  if (tlsConfig.serverName) {
    connectOptions.servername = tlsConfig.serverName;
    hasTlsOverride = true;
  }
  if (tlsConfig.caCertPath) {
    connectOptions.ca = readTlsFile(tlsConfig.caCertPath, tlsPathPolicy);
    hasTlsOverride = true;
  }
  if (tlsConfig.clientCertPath) {
    connectOptions.cert = readTlsFile(tlsConfig.clientCertPath, tlsPathPolicy);
    hasTlsOverride = true;
  }
  if (tlsConfig.clientKeyPath) {
    connectOptions.key = readTlsFile(tlsConfig.clientKeyPath, tlsPathPolicy);
    hasTlsOverride = true;
  }

  return hasTlsOverride ? connectOptions : undefined;
}

function readTlsFile(filePath: string, tlsPathPolicy: LlmServiceOptions["tlsPathPolicy"]): Buffer {
  if (tlsPathPolicy) {
    assertExistingPathRealpathAllowed(filePath, tlsPathPolicy.writeJailRoots, tlsPathPolicy.readOnlyRoots);
  }
  return readFileSync(filePath);
}

function buildProxyRequestHeaders(
  auth: LlmProviderRequestProxyAuthConfig | undefined,
  env: NodeJS.ProcessEnv,
): Record<string, string> | undefined {
  if (!auth) {
    return undefined;
  }
  const headers: Record<string, string> = {};
  applyRequestAuthHeaders(headers, auth, env);
  return Object.keys(headers).length > 0 ? headers : undefined;
}

function selectActiveProviderProxy(hostname: string, proxy: LlmProviderRequestConfig["proxy"]) {
  return proxy && !shouldBypassProxy(hostname, proxy.bypassHosts) ? proxy : undefined;
}

function readProxyOrigin(proxy: LlmProviderRequestConfig["proxy"]): string | undefined {
  return proxy ? (URL.parse(proxy.url)?.origin ?? "invalid-provider-proxy") : undefined;
}

function shouldBypassProxy(hostname: string, bypassHosts: string[] | undefined): boolean {
  if (!bypassHosts || bypassHosts.length === 0) {
    return false;
  }
  const normalizedHostname = hostname.trim().toLowerCase();
  return bypassHosts.some((entry) => matchesBypassHostEntry(normalizedHostname, entry));
}

function matchesBypassHostEntry(hostname: string, entry: string): boolean {
  const normalizedEntry = entry.trim().toLowerCase();
  if (!normalizedEntry) {
    return false;
  }
  if (normalizedEntry === hostname) {
    return true;
  }
  if (normalizedEntry.startsWith("*.")) {
    const suffix = normalizedEntry.slice(2);
    return hostname === suffix || hostname.endsWith(`.${suffix}`);
  }
  if (normalizedEntry.startsWith(".")) {
    return hostname.endsWith(normalizedEntry);
  }
  return false;
}

function validateProviderBaseUrl(rawUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid provider baseUrl: ${rawUrl}`);
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported provider protocol: ${parsed.protocol}`);
  }

  const host = parsed.hostname.toLowerCase();
  if (!host) {
    throw new Error("Provider baseUrl must include a hostname");
  }

  if (DISALLOWED_BASE_HOSTS.has(host)) {
    throw new Error(`Provider host ${host} is blocked`);
  }

  if (host === "localhost" || host === "::1" || host === "127.0.0.1") {
    return;
  }

  const ipVersion = isIP(host);
  if (ipVersion === 4 && isPrivateOrReservedIpv4(host)) {
    throw new Error(`Provider host ${host} is a private/reserved IPv4 address`);
  }
  if (ipVersion === 6 && isBlockedIpv6(host)) {
    throw new Error(`Provider host ${host} is a private/reserved IPv6 address`);
  }

  if (host.endsWith(".local")) {
    throw new Error(`Provider host ${host} is a local network domain`);
  }
}

function stripIpv6Brackets(address: string): string {
  const trimmed = address.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

// Decode an IPv4-mapped IPv6 literal (`::ffff:a.b.c.d`, its uncompressed
// `0:0:0:0:0:ffff:…` variants, and Node's `::ffff:hhhh:hhhh` normalisation)
// to its dotted-quad IPv4 form so the IPv4 reserved-range check applies. Without
// this, `::ffff:169.254.169.254` (or a resolver returning that mapped form)
// would slip past the IPv4 metadata block.
function extractIpv4MappedAddress(ipv6Lower: string): string | undefined {
  const canonical = ipv6Lower.replace(/^(?:0{1,4}:){2,5}ffff:/, "::ffff:").replace(/^0{1,4}:ffff:/, "::ffff:");
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(canonical);
  if (dotted) {
    return dotted[1];
  }
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (hex) {
    const high = Number.parseInt(hex[1] ?? "", 16);
    const low = Number.parseInt(hex[2] ?? "", 16);
    if (Number.isFinite(high) && Number.isFinite(low)) {
      const octet = (value: number, shift: number) => (value >>> shift) & 0xff;
      return [octet(high, 8), octet(high, 0), octet(low, 8), octet(low, 0)].join(".");
    }
  }
  return undefined;
}

// True when a *resolved* IP address is private/reserved per the exact same
// policy `validateProviderBaseUrl` applies to a literal host string (loopback
// and RFC1918/link-local/metadata ranges), so the fetch-time guard never blocks
// anything the save-time check already permits (notably the tailnet
// 100.64.0.0/10 range, which this policy deliberately does NOT treat as
// private).
function isBlockedResolvedIp(address: string): boolean {
  const normalized = stripIpv6Brackets(address).toLowerCase();
  if (!normalized) {
    return false;
  }
  if (DISALLOWED_BASE_HOSTS.has(normalized)) {
    return true;
  }
  const family = isIP(normalized);
  if (family === 4) {
    return isPrivateOrReservedIpv4(normalized);
  }
  if (family === 6) {
    const mapped = extractIpv4MappedAddress(normalized);
    if (mapped) {
      return isPrivateOrReservedIpv4(mapped);
    }
    return isBlockedIpv6(normalized);
  }
  return false;
}

function isLoopbackResolvedIp(address: string): boolean {
  const normalized = stripIpv6Brackets(address).toLowerCase();
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "::ffff:127.0.0.1";
}

function isLocalChatEndpoint(provider: LlmProviderConfig): boolean {
  return (
    (provider.providerId === "llamacpp" || provider.providerId === "ollama") &&
    (resolveProviderAuthMode(provider) ?? "api-key") === "api-key" &&
    /^https?:\/\//i.test(provider.baseUrl) &&
    isConfiguredLoopbackHost(provider.baseUrl)
  );
}

function isConfiguredLoopbackHost(hostOrUrl: string): boolean {
  let host: string;
  try {
    host = new URL(hostOrUrl).hostname.toLowerCase();
  } catch {
    host = hostOrUrl.trim().toLowerCase();
  }
  host = stripIpv6Brackets(host);
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function isConfiguredDockerHostAliasExplicitlyAllowlisted(
  hostOrUrl: string,
  networkAllowlist: readonly string[],
): boolean {
  let hostname: string;
  let authority: string;
  try {
    const parsed = new URL(hostOrUrl);
    hostname = stripIpv6Brackets(parsed.hostname.toLowerCase());
    authority = parsed.host.toLowerCase();
  } catch {
    hostname = stripIpv6Brackets(hostOrUrl.trim().toLowerCase());
    authority = hostname;
  }
  if (hostname !== "host.docker.internal") {
    return false;
  }
  return networkAllowlist.some((entry) => {
    const normalized = entry.trim().toLowerCase();
    return normalized === hostname || normalized === authority;
  });
}

function isRfc1918Ipv4(address: string): boolean {
  const normalized = stripIpv6Brackets(address).toLowerCase();
  const ipv4 = isIP(normalized) === 6 ? extractIpv4MappedAddress(normalized) : normalized;
  if (!ipv4 || isIP(ipv4) !== 4) {
    return false;
  }
  const parts = ipv4.split(".").map((part) => Number(part));
  const a = parts[0] ?? -1;
  const b = parts[1] ?? -1;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

// Sentinel embedded in the guarded-lookup error. undici surfaces a lookup
// failure as `TypeError: fetch failed` with the real reason on `error.cause`,
// so this marker lets the fetch helpers recognise and re-surface an SSRF block
// (and stop it from being silently masked by a template-model fallback).
const PROVIDER_ADDRESS_BLOCKED_MESSAGE =
  "Provider host resolved to a private, metadata, or reserved address and was blocked";

// Distinct error so the model-discovery fallback path can rethrow an SSRF block
// instead of degrading it to a template-model fallback.
export class ProviderNetworkBlockedError extends Error {
  public constructor(message: string = PROVIDER_ADDRESS_BLOCKED_MESSAGE) {
    super(message);
    this.name = "ProviderNetworkBlockedError";
  }
}

// Walk an error's `cause` chain looking for the guarded-lookup block sentinel.
// Returns a clean `ProviderNetworkBlockedError` when found (so callers see a
// stable, redaction-safe "blocked" message rather than undici's opaque
// "fetch failed"), otherwise `undefined`.
function asProviderNetworkBlock(error: unknown): ProviderNetworkBlockedError | undefined {
  let current: unknown = error;
  for (let depth = 0; current instanceof Error && depth < 6; depth += 1) {
    if (current.message.includes(PROVIDER_ADDRESS_BLOCKED_MESSAGE)) {
      return new ProviderNetworkBlockedError();
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

// Re-throw a clean block error when `error` is (or wraps) a guarded-lookup
// block; otherwise return so the caller can handle the original error.
function rethrowIfProviderNetworkBlocked(error: unknown): void {
  const blocked = asProviderNetworkBlock(error);
  if (blocked) {
    throw blocked;
  }
}

// The DNS-rebinding decision core: given the configured provider URL/host and an
// address it resolved to at fetch time, return the offending address when it
// must be blocked, or `undefined` when the connection may proceed.
//
// Loopback resolved addresses are permitted ONLY when the configured host is a
// loopback literal (localhost/127.0.0.1/::1) — this is how a legitimately-local
// runtime (llama.cpp, Ollama, LM Studio) keeps reaching 127.0.0.1 while a remote
// host that rebinds to loopback is blocked. Docker's exact host alias may resolve
// to an RFC1918 bridge address only while that exact hostname or configured
// authority is explicitly allowlisted, so containerized GoatCitadel can reach an
// operator-configured host runtime without letting wildcard/suffix grants open
// private DNS destinations. The exception deliberately excludes loopback,
// link-local/metadata, multicast, and other reserved addresses.
// Exported for unit coverage.
export function findBlockedResolvedProviderAddress(
  hostOrUrl: string,
  resolvedAddress: string,
  networkAllowlist: readonly string[] = [],
): string | undefined {
  if (isConfiguredDockerHostAliasExplicitlyAllowlisted(hostOrUrl, networkAllowlist) && isRfc1918Ipv4(resolvedAddress)) {
    return undefined;
  }
  if (isLoopbackResolvedIp(resolvedAddress)) {
    return isConfiguredLoopbackHost(hostOrUrl) ? undefined : resolvedAddress;
  }
  return isBlockedResolvedIp(resolvedAddress) ? resolvedAddress : undefined;
}

function findBlockedResolvedProviderAddressList(
  hostOrUrl: string,
  address: string | LookupAddress[],
  networkAllowlist: readonly string[],
): string | undefined {
  const candidates = Array.isArray(address) ? address.map((entry) => entry.address) : [address];
  for (const candidate of candidates) {
    const blocked = findBlockedResolvedProviderAddress(hostOrUrl, candidate, networkAllowlist);
    if (blocked) {
      return blocked;
    }
  }
  return undefined;
}

// Wrap a Node-style DNS lookup so that, after resolution, any private/reserved/
// rebinding address fails the lookup (and therefore the connection) before a
// socket is opened. Mirrors the guarded-lookup pattern used by the policy-engine
// network guard, but applies llm-service's own provider-host policy so the
// fetch-time block stays consistent with validateProviderBaseUrl.
function createProviderGuardedLookup(
  hostOrUrl: string,
  dnsLookup: ProviderDnsLookupFn,
  getNetworkAllowlist: () => readonly string[],
): ProviderDnsLookupFn {
  return (hostname, options, callback) => {
    dnsLookup(hostname, options, (error, address, family) => {
      if (error) {
        callback(error, address, family);
        return;
      }
      const blocked = findBlockedResolvedProviderAddressList(hostOrUrl, address, getNetworkAllowlist());
      if (blocked) {
        callback(new Error(PROVIDER_ADDRESS_BLOCKED_MESSAGE), address, family);
        return;
      }
      callback(null, address, family);
    });
  };
}

function isPrivateOrReservedIpv4(host: string): boolean {
  const parts = host.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => Number.isNaN(part) || part < 0 || part > 255)) {
    return true;
  }

  const a = parts[0] ?? -1;
  const b = parts[1] ?? -1;
  if (a === 10 || a === 127 || a === 0) {
    return true;
  }
  if (a === 169 && b === 254) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a >= 224) {
    return true;
  }
  return false;
}

function isBlockedIpv6(host: string): boolean {
  const lower = host.toLowerCase();
  return (
    lower === "::" ||
    lower === "::1" ||
    lower.startsWith("fc") ||
    lower.startsWith("fd") ||
    lower.startsWith("fe8") ||
    lower.startsWith("fe9") ||
    lower.startsWith("fea") ||
    lower.startsWith("feb")
  );
}

function isRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

async function* streamJsonSseResponse(
  response: Response,
  options?: { forceSse?: boolean; maxEvents?: number; onDone?: () => void },
): AsyncGenerator<Record<string, unknown>> {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!response.body) {
    const json = await parseProviderJsonResponse("provider stream", response);
    yield json;
    return;
  }
  if (!options?.forceSse && !contentType.includes("text/event-stream")) {
    const json = await parseProviderJsonResponse("provider stream", response);
    yield json;
    return;
  }

  yield* streamSsePayloads(response.body, {
    maxBytes: MAX_PROVIDER_SSE_BYTES,
    maxEvents: options?.maxEvents ?? MAX_PROVIDER_SSE_EVENTS,
    label: "provider stream",
    onDone: options?.onDone,
  });
}

/**
 * Returns a request whose messages are pairing-sanitized. The original request
 * is never mutated; when sanitizing changes nothing the same array is reused so
 * callers and tests can rely on referential stability for unchanged history.
 */
function withSanitizedMessages(request: ChatCompletionRequest): ChatCompletionRequest {
  const sanitized = sanitizeMessages(request.messages);
  const tools = stripInternalToolEffectMetadataForProvider(request.tools);
  if (
    sanitized.length === request.messages.length &&
    sanitized.every((m, i) => m === request.messages[i]) &&
    tools === request.tools
  ) {
    return request;
  }
  return { ...request, messages: sanitized, tools };
}

function buildOpenAiResponsesPayload(
  request: ChatCompletionRequest,
  model: string,
  provider: Pick<LlmProviderConfig, "providerId" | "apiStyle">,
): Record<string, unknown> {
  if (provider.providerId.trim().toLowerCase() === "openai") {
    validateOpenAiRequestCompatibility(request, model);
  }
  const { instructions, input: standardInput } = buildOpenAiResponsesInput(request.messages);
  const codexResponsesLite = usesOpenAICodexResponsesLite(provider, model);
  const mappedTools = mapOpenAiResponsesTools(request.tools);
  const codexInput = codexResponsesLite
    ? standardInput.map((item) => (typeof item.type === "string" ? item : { type: "message", ...item }))
    : standardInput;
  const input = codexResponsesLite
    ? [
        {
          type: "additional_tools",
          role: "developer",
          tools: Array.isArray(mappedTools) ? mappedTools : [],
        },
        ...(instructions
          ? [
              {
                type: "message",
                role: "developer",
                content: [{ type: "input_text", text: instructions }],
              },
            ]
          : []),
        ...codexInput,
      ]
    : codexInput;
  const payload: Record<string, unknown> = {
    model,
    input,
  };

  if (instructions && !codexResponsesLite) {
    payload.instructions = instructions;
  }
  if (!isOpenAICodexResponsesProvider(provider)) {
    if (request.temperature !== undefined) payload.temperature = request.temperature;
    if (request.top_p !== undefined) payload.top_p = request.top_p;
  }
  if (request.max_tokens !== undefined && !isOpenAICodexResponsesProvider(provider)) {
    payload.max_output_tokens = request.max_tokens;
  }
  if (request.reasoning?.effort) payload.reasoning = { effort: request.reasoning.effort };
  if (request.verbosity)
    payload.text = { ...(isRecord(payload.text) ? payload.text : {}), verbosity: request.verbosity };
  if (request.response_format !== undefined && !isOpenAICodexResponsesProvider(provider)) {
    payload.text = {
      ...(isRecord(payload.text) ? payload.text : {}),
      format: request.response_format,
    };
    if (isJsonObjectResponseFormat(request.response_format)) {
      payload.input = ensureJsonKeywordInResponsesInput(input);
    }
  }
  if (request.tools !== undefined && !codexResponsesLite) payload.tools = mappedTools;
  if (request.tool_choice !== undefined) payload.tool_choice = mapOpenAiResponsesToolChoice(request.tool_choice);
  if (codexResponsesLite) {
    payload.tool_choice = "auto";
    payload.parallel_tool_calls = false;
    payload.reasoning = {
      ...(isRecord(payload.reasoning) ? payload.reasoning : {}),
      context: "all_turns",
    };
  } else if (request.parallel_tool_calls !== undefined) {
    payload.parallel_tool_calls = request.parallel_tool_calls;
  }
  if (request.metadata !== undefined) payload.metadata = request.metadata;
  if (isOpenAICodexResponsesProvider(provider)) {
    if (request.service_tier === "fast" || request.service_tier === "priority") {
      payload.service_tier = "priority";
    }
  } else if (request.service_tier) {
    payload.service_tier = request.service_tier;
  }
  if (request.prompt_cache_retention) payload.prompt_cache_retention = request.prompt_cache_retention;

  applyOpenAiResponsesProviderDefaults(payload, provider, model);

  return payload;
}

function applyOpenAiResponsesProviderDefaults(
  payload: Record<string, unknown>,
  provider: Pick<LlmProviderConfig, "providerId" | "apiStyle">,
  model: string,
): void {
  if (!isOpenAICodexResponsesProvider(provider)) {
    return;
  }

  payload.store = false;
  if (!isOpenAiRecentGptModel(model)) {
    return;
  }

  if (!hasOwn(payload, "parallel_tool_calls")) {
    payload.parallel_tool_calls = true;
  }

  const text = isRecord(payload.text) ? { ...payload.text } : {};
  if (!hasOwn(text, "verbosity")) {
    text.verbosity = "low";
    payload.text = text;
  }
}

function isOpenAICodexResponsesProvider(provider: Pick<LlmProviderConfig, "providerId" | "apiStyle">): boolean {
  return provider.providerId.trim().toLowerCase() === "openai-codex" || provider.apiStyle === "openai-codex-responses";
}

function usesOpenAICodexResponsesLite(
  provider: Pick<LlmProviderConfig, "providerId" | "apiStyle">,
  model: string,
): boolean {
  return (
    isOpenAICodexResponsesProvider(provider) &&
    /^gpt-(?:5\.6-(?:sol|terra|luna)|6-(?:astra|sol|luna)|6\.1-sol)$/iu.test(model.trim())
  );
}

function applyOpenAICodexResponsesLiteHeader(
  headers: Record<string, string>,
  provider: Pick<LlmProviderConfig, "providerId" | "apiStyle">,
  model: string,
): void {
  if (usesOpenAICodexResponsesLite(provider, model)) {
    headers["x-openai-internal-codex-responses-lite"] = "true";
  }
}

async function collectOpenAiResponsesStreamCompletion(
  response: Response,
  model: string,
  maxEvents: number,
): Promise<ChatCompletionResponse> {
  let outputText = "";
  const streamedOutputItems: Array<Record<string, unknown>> = [];
  for await (const event of streamJsonSseResponse(response, { forceSse: true, maxEvents })) {
    const eventType = typeof event.type === "string" ? event.type : "";
    if (eventType === "response.output_text.delta") {
      outputText += String(event.delta ?? "");
      continue;
    }
    if (eventType === "response.output_item.done" && isRecord(event.item)) {
      streamedOutputItems.push(event.item);
      continue;
    }
    if ((eventType === "response.completed" || eventType === "response.incomplete") && isRecord(event.response)) {
      const providerOutput = Array.isArray(event.response.output) ? event.response.output.filter(isRecord) : [];
      const completion = adaptOpenAiResponsesResponse({
        ...event.response,
        ...(providerOutput.length === 0 && streamedOutputItems.length > 0 ? { output: streamedOutputItems } : {}),
      });
      const message = completion.choices?.[0]?.message as Record<string, unknown> | undefined;
      if (outputText && (typeof message?.content !== "string" || message.content.length === 0)) {
        return {
          ...completion,
          choices: [
            {
              index: 0,
              message: { ...message, role: "assistant", content: outputText },
              finish_reason: completion.choices?.[0]?.finish_reason ?? "stop",
            },
          ],
        };
      }
      return completion;
    }
    if (eventType === "response.failed") {
      throw buildResponsesStreamFailureError(event);
    }
  }

  throw new Error(
    `Responses stream for ${model} ended before response.completed${outputText ? ` after ${outputText.length} text characters` : ""}`,
  );
}

function applyEstimatedCostToChatResponseWithSource(
  response: ChatCompletionResponse,
  input: { providerId?: string; model?: string },
): ChatCompletionResponse {
  const providerReportedCost = hasUsageCost(response.usage);
  return annotateChatResponseUsageCostSource(
    applyEstimatedCostToChatResponse(response, input),
    providerReportedCost ? "provider_reported" : "estimated",
  );
}

function applyEstimatedCostToStreamChunkWithSource(
  chunk: Record<string, unknown>,
  input: { providerId?: string; model?: string },
): Record<string, unknown> {
  const providerReportedCost = hasUsageCost(chunk.usage);
  return annotateStreamChunkUsageCostSource(
    applyEstimatedCostToStreamChunk(chunk, input),
    providerReportedCost ? "provider_reported" : "estimated",
  );
}

function annotateChatResponseUsageCostSource(
  response: ChatCompletionResponse,
  source: "provider_reported" | "estimated",
): ChatCompletionResponse {
  if (!isRecord(response.usage) || !hasUsageCost(response.usage)) {
    return response;
  }
  return {
    ...response,
    usage: {
      ...response.usage,
      cost_source: source,
    },
  };
}

function annotateStreamChunkUsageCostSource(
  chunk: Record<string, unknown>,
  source: "provider_reported" | "estimated",
): Record<string, unknown> {
  if (!isRecord(chunk.usage) || !hasUsageCost(chunk.usage)) {
    return chunk;
  }
  return {
    ...chunk,
    usage: {
      ...chunk.usage,
      cost_source: source,
    },
  };
}

function hasUsageCost(usage: unknown): boolean {
  if (!isRecord(usage)) {
    return false;
  }
  return readFiniteNumber(usage.cost_usd) !== undefined || readFiniteNumber(usage.total_cost_usd) !== undefined;
}

function buildResponsesStreamFailureError(event: Record<string, unknown>): Error {
  const provider = readResponsesProviderFailure(event);
  const details = [provider?.code, provider?.message].filter((value): value is string => Boolean(value));
  const message = details.length > 0 ? `responses stream failed: ${details.join(" - ")}` : "responses stream failed";
  const error = provider ? new Error(message, { cause: provider }) : new Error(message);
  if (provider) {
    (error as Error & { providerFailure?: ChatProviderFailureRecord }).providerFailure = provider;
  }
  const response = isRecord(event.response) ? event.response : undefined;
  if (isRecord(response?.usage)) {
    (error as Error & { providerUsage?: Record<string, unknown> }).providerUsage = response.usage;
  }
  const providerModel = firstNonEmptyString(response?.model);
  if (providerModel) {
    (error as Error & { providerModel?: string }).providerModel = providerModel;
  }
  return error;
}

function readProviderUsageFromError(error: unknown): Record<string, unknown> | undefined {
  return error instanceof Error && isRecord((error as Error & { providerUsage?: unknown }).providerUsage)
    ? (error as Error & { providerUsage: Record<string, unknown> }).providerUsage
    : undefined;
}

function readProviderModelFromError(error: unknown): string | undefined {
  return error instanceof Error
    ? firstNonEmptyString((error as Error & { providerModel?: unknown }).providerModel)
    : undefined;
}

function readProviderOwnedOutputCapFailureText(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const providerFailure = (error as Error & { providerFailure?: unknown }).providerFailure;
  if (!isRecord(providerFailure)) return undefined;
  return extractProviderOwnedOutputCapErrorText(JSON.stringify({ error: providerFailure }));
}

function readOpenAiCompatibleStreamErrorText(event: Record<string, unknown>): string | undefined {
  const eventType = firstNonEmptyString(event.type);
  const rawError = event.error;
  if (rawError === undefined && eventType !== "error") return undefined;
  const providerError =
    typeof rawError === "string"
      ? rawError
      : isRecord(rawError)
        ? rawError
        : {
            ...(firstNonEmptyString(event.code) ? { code: firstNonEmptyString(event.code) } : {}),
            ...(firstNonEmptyString(event.message) ? { message: firstNonEmptyString(event.message) } : {}),
          };
  return extractProviderOwnedOutputCapErrorText(JSON.stringify({ error: providerError }));
}

function createProviderStreamError(message: string): Error {
  const error = new Error(message);
  error.name = "ProviderStreamError";
  return error;
}

function appendUniqueUsageEventIds(target: string[], dispatched: LlmTrackedJsonDispatch): void {
  const seen = new Set(target);
  for (const eventId of [
    ...(dispatched.priorModelUsageEventIds ?? []),
    ...(dispatched.usage ? [dispatched.usage.eventId] : []),
  ]) {
    if (seen.has(eventId)) continue;
    target.push(eventId);
    seen.add(eventId);
  }
}

function observeProviderPayloadUsage(
  observer: ModelUsageAttemptHandle | undefined,
  providerUsage: unknown,
  effectiveModelId: string | undefined,
  input: { providerId?: string; model?: string },
): void {
  const priced = applyEstimatedCostToStreamChunkWithSource(
    {
      ...(providerUsage === undefined ? {} : { usage: providerUsage }),
      ...(effectiveModelId ? { model: effectiveModelId } : {}),
    },
    input,
  );
  observeProviderUsageWithTrustedEstimate(observer, providerUsage, isRecord(priced.usage) ? priced.usage : undefined);
  if (effectiveModelId) observer?.observeNormalized({ effectiveModelId });
}

function observeProviderFailureUsage(
  observer: ModelUsageAttemptHandle | undefined,
  error: unknown,
  input: { providerId?: string; model?: string },
): void {
  observeProviderPayloadUsage(observer, readProviderUsageFromError(error), readProviderModelFromError(error), input);
}

function attachProviderUsageEvidence(error: Error, payload: Record<string, unknown> | undefined): Error {
  if (isRecord(payload?.usage)) {
    (error as Error & { providerUsage?: Record<string, unknown> }).providerUsage = payload.usage;
  }
  const providerModel = firstNonEmptyString(payload?.model);
  if (providerModel) {
    (error as Error & { providerModel?: string }).providerModel = providerModel;
  }
  return error;
}

function readResponsesProviderFailure(event: Record<string, unknown>): ChatProviderFailureRecord | undefined {
  const response = isRecord(event.response) ? event.response : undefined;
  const responseError = isRecord(response?.error) ? response.error : undefined;
  const eventError = isRecord(event.error) ? event.error : undefined;
  const stringError = typeof event.error === "string" ? event.error : undefined;
  const provider: ChatProviderFailureRecord = {
    code: firstNonEmptyString(responseError?.code, eventError?.code, event.code),
    message: firstNonEmptyString(responseError?.message, eventError?.message, event.message, stringError),
    status: firstNonEmptyString(response?.status, event.status),
    responseId: firstNonEmptyString(response?.id, event.response_id, event.id),
    type: firstNonEmptyString(responseError?.type, eventError?.type),
  };
  return Object.values(provider).some(Boolean) ? provider : undefined;
}

function readFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

function isOpenAiRecentGptModel(model: string): boolean {
  return /^gpt-(?:5|6)(?:[.-]|$)/i.test(model.trim());
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isJsonObjectResponseFormat(format: ChatCompletionRequest["response_format"]): boolean {
  return isRecord(format) && format.type === "json_object";
}

function ensureJsonKeywordInResponsesInput(input: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  if (responsesInputContainsJsonKeyword(input)) {
    return input;
  }

  const patched = input.map((item) => ({ ...item }));
  for (const item of patched) {
    if (typeof item.role !== "string" || !Array.isArray(item.content)) {
      continue;
    }
    for (const block of item.content) {
      if (!isRecord(block) || typeof block.text !== "string") {
        continue;
      }
      const normalizedType = typeof block.type === "string" ? block.type : "";
      if (normalizedType !== "input_text" && normalizedType !== "output_text") {
        continue;
      }
      block.text = `Return json.\n\n${block.text}`;
      return patched;
    }
  }

  return [
    {
      role: "user",
      content: [{ type: "input_text", text: "Return json." }],
    },
    ...patched,
  ];
}

function responsesInputContainsJsonKeyword(input: Array<Record<string, unknown>>): boolean {
  for (const item of input) {
    if (!Array.isArray(item.content)) {
      continue;
    }
    for (const block of item.content) {
      if (!isRecord(block) || typeof block.text !== "string") {
        continue;
      }
      if (/\bjson\b/i.test(block.text)) {
        return true;
      }
    }
  }
  return false;
}

function mapOpenAiResponsesTools(tools: ChatCompletionRequest["tools"]): ChatCompletionRequest["tools"] {
  if (!Array.isArray(tools)) {
    return tools;
  }
  return tools.map((tool) => {
    if (!isRecord(tool) || tool.type !== "function") {
      return tool;
    }
    const fn = typeof tool.name === "string" ? tool : isRecord(tool.function) ? tool.function : undefined;
    if (!fn) {
      return tool;
    }
    const mapped: Record<string, unknown> = {
      ...tool,
      ...fn,
    };
    delete mapped.function;
    // Registry/MCP schemas use general JSON Schema, not the strict-mode subset.
    // Keep best-effort generation explicit; Gateway validation still owns execution.
    if (mapped.strict === undefined) mapped.strict = false;
    return mapped;
  });
}

function mapOpenAiResponsesToolChoice(
  toolChoice: ChatCompletionRequest["tool_choice"],
): ChatCompletionRequest["tool_choice"] {
  if (!isRecord(toolChoice) || toolChoice.type !== "function" || typeof toolChoice.name === "string") {
    return toolChoice;
  }
  const fn = isRecord(toolChoice.function) ? toolChoice.function : undefined;
  if (!fn || typeof fn.name !== "string" || !fn.name.trim()) {
    return toolChoice;
  }
  const mapped: Record<string, unknown> = {
    ...toolChoice,
    name: fn.name,
  };
  delete mapped.function;
  return mapped as ChatCompletionRequest["tool_choice"];
}

function buildOpenAiResponsesInput(messages: ChatCompletionRequest["messages"]): {
  instructions?: string;
  input: Array<Record<string, unknown>>;
} {
  const instructionParts: string[] = [];
  const input: Array<Record<string, unknown>> = [];

  for (const message of messages) {
    const record = toPlainRecord(message);
    if (message.role === "system" || message.role === "developer") {
      const text = normalizeStringMessageContent(message.content);
      if (text) {
        instructionParts.push(text);
      }
      continue;
    }

    if (message.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: message.tool_call_id,
        output: normalizeToolOutputContent(message.content),
      });
      continue;
    }

    const role = message.role === "assistant" ? "assistant" : "user";
    const content = mapOpenAiResponsesContent(message.role, message.content);
    if (content.length > 0) {
      input.push({ role, content });
    }

    if (message.role === "assistant" && record && Array.isArray(record.tool_calls)) {
      for (const toolCall of record.tool_calls) {
        if (!isRecord(toolCall) || !isRecord(toolCall.function)) {
          continue;
        }
        input.push({
          type: "function_call",
          call_id: String(toolCall.id ?? randomToolCallId()),
          name: String(toolCall.function.name ?? ""),
          arguments: String(toolCall.function.arguments ?? "{}"),
        });
      }
    }
  }

  return {
    instructions: instructionParts.length > 0 ? instructionParts.join("\n\n") : undefined,
    input,
  };
}

function mapOpenAiResponsesContent(
  role: ChatCompletionRequest["messages"][number]["role"],
  content: ChatCompletionRequest["messages"][number]["content"],
): Array<Record<string, unknown>> {
  const textBlockType = role === "assistant" ? "output_text" : "input_text";
  if (typeof content === "string") {
    return content.trim() ? [{ type: textBlockType, text: content }] : [];
  }
  if (!Array.isArray(content)) {
    return [];
  }
  return content
    .map((block) => {
      if (!isRecord(block)) {
        return undefined;
      }
      if (block.type === "input_text" || block.type === "input_image" || block.type === "input_file") {
        return block;
      }
      if (block.type === "text" || block.type === "output_text") {
        const text = String(block.text ?? "");
        return text.trim() ? { type: textBlockType, text } : undefined;
      }
      return block;
    })
    .filter((block): block is Record<string, unknown> => Boolean(block));
}

function adaptOpenAiResponsesResponse(json: Record<string, unknown>): ChatCompletionResponse {
  const output = Array.isArray(json.output) ? json.output.filter(isRecord) : [];
  const assistantMessages = output.filter((item) => item.type === "message" && item.role === "assistant");
  const assistantMessage = assistantMessages[0];
  const toolCalls = dedupeToolCalls(
    output
      .filter((item) => item.type === "function_call")
      .map((item) => ({
        id: String(item.call_id ?? item.id ?? randomToolCallId()),
        type: "function",
        function: {
          name: String(item.name ?? ""),
          arguments: String(item.arguments ?? "{}"),
        },
      })),
  );
  const content = assistantMessage
    ? extractOpenAiResponsesMessageText(assistantMessage)
    : String(json.output_text ?? "");
  const finishReason = toolCalls.length > 0 ? "tool_calls" : mapOpenAiResponsesFinishReason(json);

  return {
    id: typeof json.id === "string" ? json.id : undefined,
    object: "chat.completion",
    created: typeof json.created_at === "number" ? json.created_at : undefined,
    model: typeof json.model === "string" ? json.model : undefined,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content,
          ...(assistantMessage?.phase ? { phase: assistantMessage.phase } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: finishReason,
      },
    ],
    usage: isRecord(json.usage) ? json.usage : undefined,
  };
}

function extractOpenAiResponsesMessageText(message: Record<string, unknown>): string {
  const content = Array.isArray(message.content) ? message.content.filter(isRecord) : [];
  return content
    .filter((part) => part.type === "output_text" || part.type === "text")
    .map((part) => String(part.text ?? ""))
    .join("");
}

function mapOpenAiResponsesFinishReason(json: Record<string, unknown>): string {
  if (json.status === "incomplete" && isRecord(json.incomplete_details)) {
    if (json.incomplete_details.reason === "max_output_tokens") {
      return "length";
    }
  }
  return "stop";
}

function normalizeToolOutputContent(
  content: ChatCompletionRequest["messages"][number]["content"],
): string | Array<Record<string, unknown>> {
  if (typeof content === "string") {
    return content;
  }
  return mapOpenAiResponsesContent("tool", content);
}

function normalizeStringMessageContent(content: ChatCompletionRequest["messages"][number]["content"]): string {
  if (typeof content === "string") {
    return content.trim();
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .filter(isRecord)
    .map((block) => String(block.text ?? ""))
    .join("\n")
    .trim();
}

function dedupeToolCalls<T extends { id: string }>(toolCalls: T[]): T[] {
  const seen = new Set<string>();
  return toolCalls.filter((toolCall) => {
    if (seen.has(toolCall.id)) {
      return false;
    }
    seen.add(toolCall.id);
    return true;
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value !== "string") {
      continue;
    }
    const trimmed = value.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return undefined;
}

function toPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? { ...value } : undefined;
}

function randomToolCallId(): string {
  return `call_${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeProviderMessages(
  messages: ChatCompletionRequest["messages"],
  model: string,
): ChatCompletionRequest["messages"] {
  if (!modelRequiresReasoningContentForToolCalls(model)) {
    return messages;
  }
  return messages.map((message) => {
    const value = toPlainRecord(message);
    if (message.role !== "assistant" || !value || !Array.isArray(value.tool_calls)) {
      return message;
    }
    const existingReasoning = typeof value.reasoning_content === "string" ? value.reasoning_content.trim() : "";
    if (existingReasoning.length > 0) {
      return message;
    }
    const content = typeof value.content === "string" ? value.content.trim() : "";
    return {
      ...message,
      reasoning_content: content || "Using tools to gather and verify information.",
    } as ChatCompletionRequest["messages"][number];
  });
}

function modelRequiresReasoningContentForToolCalls(model: string): boolean {
  const normalized = model.toLowerCase();
  return normalized.includes("kimi") || normalized.includes("moonshot");
}

// Matches claude-sonnet-4, claude-opus-4-8, claude-sonnet-5-5, claude-fable-5-1 and later families.
function isClaudeFourthGenerationOrLater(model: string): boolean {
  const match = /claude-(?:sonnet|opus|haiku|fable|mythos)-(\d+)/.exec(model);
  return Boolean(match && Number(match[1]) >= 4);
}

/** `claudeCodeCli` owns the tool-bridge flag, which only a `claude-code-cli` provider reads. */
/** The levels known here for a local model, unless its provider is set up with its own: those are never widened. */
function resolveLocalReasoningEfforts(
  providerId: string,
  provider: LlmProviderConfig | undefined,
  model: string,
): ChatCompletionReasoningEffort[] | undefined {
  const known = localModelReasoningEfforts(providerId, model);
  return known && (provider?.capabilities?.reasoningEfforts ?? known);
}

function inferProviderCapabilities(
  provider: LlmProviderConfig,
  claudeCodeCli: ClaudeCodeCliRuntime | undefined,
): LlmProviderCapabilities {
  const model = provider.defaultModel.toLowerCase();
  const base = provider.baseUrl.toLowerCase();
  const hasVision =
    model.includes("vision") ||
    model.includes("gpt-5") ||
    model.includes("gpt-4o") ||
    model.includes("gpt-4.1") ||
    model.includes("gemini") ||
    model.includes("claude-3") ||
    isClaudeFourthGenerationOrLater(model) ||
    model.includes("kimi") ||
    model.includes("glm");
  const hasAudio = model.includes("audio") || model.includes("whisper");
  const hasVideo = model.includes("video");
  const hasToolCalling = true;
  const hasJsonMode =
    model.includes("gpt") || model.includes("glm") || model.includes("gemini") || base.includes("openai");
  const hasWebSearch =
    model.includes("search") ||
    model.includes("sonar") ||
    model.includes("kimi") ||
    model.includes("gpt-4.1") ||
    model.includes("gpt-5");
  const hasReasoning =
    model.includes("gpt-5") ||
    model.includes("reason") ||
    model.includes("thinking") ||
    model.includes("o1") ||
    model.includes("o3") ||
    isClaudeFourthGenerationOrLater(model);
  const capabilities: LlmProviderCapabilities = {
    vision: hasVision,
    audio: hasAudio,
    video: hasVideo,
    toolCalling: hasToolCalling,
    jsonMode: hasJsonMode,
    webSearch: hasWebSearch,
    reasoning: hasReasoning,
    reasoningEfforts: provider.providerId.trim().toLowerCase() === "vertex" ? ["low", "medium", "high"] : undefined,
    imageGenerate: getImageProviderDescriptor(provider.providerId)?.requiresExplicitSelection === false,
    imageEdit: getImageProviderDescriptor(provider.providerId)?.operations.includes("edit") === true,
    ...(provider.capabilities ?? {}),
  };
  if (provider.apiStyle === "claude-code-cli") {
    // The CLI is a text model; only the Gateway tool bridge (behind its feature
    // flag) can give it tool calling. No configured override may advertise tool,
    // media or JSON-mode support beyond that.
    return {
      vision: false,
      audio: false,
      video: false,
      toolCalling: isClaudeCodeCliToolBridgeEnabled(claudeCodeCli),
      jsonMode: false,
      webSearch: false,
      reasoning: false,
      imageGenerate: false,
      imageEdit: false,
    };
  }
  if (!providerOmitsReasoningEffort(provider, provider.defaultModel)) {
    return capabilities;
  }
  // The adapter drops `reasoning`, so no configured override may advertise a
  // selectable effort; legacy compatibility then resolves to "none" only.
  const { reasoningEfforts: _droppedEfforts, ...withoutEfforts } = capabilities;
  return { ...withoutEfforts, reasoning: false };
}

/**
 * True when the execution adapter never sends a reasoning-effort field.
 * Bedrock Converse thinking combined with tools would require replaying
 * reasoning blocks, which the Bedrock adapter does not do.
 */
function providerOmitsReasoningEffort(provider: LlmProviderConfig, model: string): boolean {
  const apiStyle = resolveProviderExecutionApiStyle(provider, model);
  return apiStyle === "bedrock-messages" || apiStyle === "claude-code-cli";
}

function defaultModelForProvider(providerId: string): string {
  return findProviderTemplate(providerId.trim().toLowerCase())?.defaultModel ?? "gpt-5.4-mini";
}

function defaultAuthModeForProvider(providerId: string): LlmProviderConfig["authMode"] {
  const normalized = providerId.trim().toLowerCase();
  if (normalized === "openai-codex") {
    return "codex-oauth";
  }
  if (normalized === "claude-code") {
    return "claude-code-oauth";
  }
  if (normalized === "claude-code-cli") {
    return "claude-code-cli-login";
  }
  if (normalized === "vertex") {
    return "google-adc";
  }
  return undefined;
}

function projectClaudeCodeCliAuthReadiness(result: ClaudeCodeCliReadinessResult | undefined): LlmProviderAuthReadiness {
  return result
    ? { status: result.status, source: "metadata", liveVerified: result.liveVerified, reasonCode: result.reasonCode }
    : { status: "unknown", source: "metadata", liveVerified: false, reasonCode: "claude_cli_not_probed" };
}

function resolveProviderAuthMode(provider: LlmProviderConfig): LlmProviderConfig["authMode"] {
  return provider.authMode ?? defaultAuthModeForProvider(provider.providerId);
}

function isOpenAICodexProvider(provider: Pick<LlmProviderConfig, "providerId">): boolean {
  return provider.providerId.trim().toLowerCase() === "openai-codex";
}

/** Settle with `promise`, or reject with the signal's reason once it aborts. */
function raceAbortSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** ChatGPT reports a stale Codex token as `code: "token_expired"` under `error` or `detail`. */
function isOpenAICodexTokenExpiredError(errorText: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(errorText);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object") {
    return false;
  }
  const body = parsed as { error?: { code?: unknown }; detail?: { code?: unknown } };
  return body.error?.code === "token_expired" || body.detail?.code === "token_expired";
}

function isClaudeCodeOAuthProvider(provider: Pick<LlmProviderConfig, "providerId" | "authMode">): boolean {
  return provider.providerId.trim().toLowerCase() === "claude-code" || provider.authMode === "claude-code-oauth";
}

function isAnthropicApiKeyProvider(provider: Pick<LlmProviderConfig, "providerId" | "authMode">): boolean {
  return provider.providerId.trim().toLowerCase() === "anthropic" && !isClaudeCodeOAuthProvider(provider);
}

function applyProviderSpecificChatOptions(input: {
  payload: Record<string, unknown>;
  providerId: string;
  model: string;
  request: ChatCompletionRequest;
}): void {
  const providerId = input.providerId.trim().toLowerCase();
  if (providerId === "llamacpp") {
    // Let llama-server reuse the longest matching prefix across successive Chat turns.
    input.payload.cache_prompt = true;
    const effort = input.request.reasoning?.effort;
    if (isLocalQwenModel(providerId, input.model)) {
      if (effort === "none") Object.assign(input.payload, QWEN_THINKING_OFF);
      else if (effort) input.payload.chat_template_kwargs = { enable_thinking: true, reasoning_effort: effort };
    } else if (effort === "none") {
      input.payload.reasoning_effort = "none";
    }
    return;
  }
  if (providerId !== "openai" && providerId !== "vertex" && providerId !== "fireworks") {
    return;
  }
  if (providerId === "openai") {
    validateOpenAiRequestCompatibility(input.request, input.model);
  }
  if (input.request.reasoning?.effort && (providerId === "openai" || input.request.reasoning.effort !== "none")) {
    input.payload.reasoning_effort = input.request.reasoning.effort;
  }
  if (providerId === "fireworks") {
    input.payload.context_length_exceeded_behavior = "error";
  }
  if (providerId !== "openai") {
    return;
  }
  if (input.request.verbosity) {
    input.payload.verbosity = input.request.verbosity;
  }
  if (input.request.service_tier) {
    input.payload.service_tier = input.request.service_tier;
  }
  if (input.request.prompt_cache_retention) {
    input.payload.prompt_cache_retention = input.request.prompt_cache_retention;
  }
}

function validateOpenAiRequestCompatibility(request: ChatCompletionRequest, model: string): void {
  const hasSamplingControls = request.temperature !== undefined || request.top_p !== undefined;
  if (!hasSamplingControls) {
    return;
  }
  if (isOpenAiGpt54Or52Model(model)) {
    if (request.reasoning?.effort && request.reasoning.effort !== "none") {
      throw new Error("OpenAI GPT-5.4/GPT-5.2 only support temperature/top_p when reasoning effort is set to none.");
    }
    return;
  }
  if (isOlderOpenAiGpt5Model(model)) {
    throw new Error("Older OpenAI GPT-5 family models do not support temperature/top_p in chat/completions.");
  }
}

function isOpenAiGpt54Or52Model(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  return /^gpt-5\.(?:4|2)(?:$|[.-])/.test(normalized);
}

function isOlderOpenAiGpt5Model(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  return /^gpt-5(?:$|-)/.test(normalized) && !isOpenAiGpt54Or52Model(normalized);
}

function keychainSecretStatus(providerId: string): LlmProviderSecretStatus {
  return {
    providerId,
    hasApiKey: true,
    apiKeySource: "keychain",
    hasKeychainSecret: true,
    apiKeyRef: `keychain:goatcitadel:provider:${providerId}`,
  };
}
