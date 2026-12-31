import { resolveOptedInFallback } from "./chat-provider-fallback-preview.js";
import {
  applyChatModePresetToPatch,
  canonicalJsonString,
  describeClaudeCodeCliLoginGuidance,
  inferProviderForModelId,
  providerAllowsForeignModelIds,
  providerRecognizesModelId,
  type ChatSendMessageRequest,
  type RoutingDecisionSnapshot,
  type RoutingPreflightRequest,
  type RoutingPreflightResult,
  type RoutingPreflightFileOutputNotice,
  type ChatSessionPrefsRecord,
  type ChatProviderFallbackPreference,
  type RoutingWardReasonCode,
} from "@goatcitadel/contracts";
import { createHash } from "node:crypto";
import type { AsyncStorage as Storage } from "@goatcitadel/storage";
import type { LlmService } from "./llm-service.js";
import { isLocalChatProviderUrl } from "./chat-provider-fallback-authority.js";
import { splitChatPrefsPatch } from "./chat-session-utils.js";
import { enforceRouteLocalWard, type RouteLocalWardDependencies } from "./chat-route-local-ward.js";
import { detectDocumentArtifactIntent, detectPresentationArtifactIntent } from "./chat-artifact-intent.js";

type LlmRuntimeConfig = ReturnType<LlmService["getRuntimeConfig"]>;
type RuntimeProvider = LlmRuntimeConfig["providers"][number];
const ROUTING_DECISION_TTL_MS = 30_000;

export interface ChatRouteResolutionDependencies {
  /** Ward storage is optional: without `citadels` no Citadel Ward applies to routing. */
  readonly storage: {
    readonly chatSessionPrefs: Pick<Storage["chatSessionPrefs"], "ensure">;
  } & RouteLocalWardDependencies["storage"];
  resolveSessionWorkspaceId?: RouteLocalWardDependencies["resolveSessionWorkspaceId"];
  readonly llmService: Pick<LlmService, "getRuntimeConfig" | "withPublicCodexStatusSnapshot"> &
    Partial<
      Pick<
        LlmService,
        | "getLocalChatRuntime"
        | "hasReadyManagedChatModel"
        | "getCachedModelAvailability"
        | "refreshModelCatalogInBackground"
        | "ensureProviderReadiness"
        | "ensureKnownKeychainPresence"
      >
    >;
  resolveFallbackTargets(
    runtime: LlmRuntimeConfig,
    primaryProviderId: string,
    primaryModel: string,
  ): Array<{ providerId: string; model: string }>;
  isFeatureEnabled?(feature: "chatProviderFallbackV1Enabled"): boolean | Promise<boolean>;
  listLlmModels?(providerId: string): Promise<Array<{ id: string }>>;
  requireChatTurnContext?(
    sessionId: string,
    turnId: string,
  ): Promise<{
    trace: {
      sessionId: string;
    };
  }>;
  resolveCapabilityPreflight?(
    sessionId: string,
    input: RoutingPreflightRequest,
    route: ResolvedChatRouteDescriptor,
  ): Promise<NonNullable<RoutingPreflightResult["capabilityProfile"]>>;
}

export interface ResolvedChatRouteDescriptor {
  requestedProviderId?: string;
  requestedModel?: string;
  effectiveProviderId?: string;
  effectiveModel?: string;
  selectionSource: RoutingPreflightResult["selectionSource"];
  normalizationReason?: string;
  fallbackPolicy: RoutingPreflightResult["fallbackPolicy"];
  fallbackResult: RoutingPreflightResult["fallbackResult"];
  runtimeClass: RoutingPreflightResult["runtimeClass"];
  blockedReason?: string;
  degradedReason?: string;
  runtimeProvider?: RuntimeProvider;
  fallbackTarget?: { providerId: string; model: string };
  providerFallback?: ChatProviderFallbackPreference;
  providerFallbacks?: ChatProviderFallbackPreference[];
  fallbackPreferenceSha256?: string;
  wardReasonCode?: RoutingWardReasonCode;
  wardCitadelId?: string;
  /** Set only when the route's provider cannot call tools: configured, credentialed providers that can. */
  toolCapableProviders?: Array<{ providerId: string; label: string }>;
}

function normalizeRequestedModel(providerId: string, model: string): string {
  const trimmed = model.trim();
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

export function buildPreviewPrefs(
  sessionPrefs: ChatSessionPrefsRecord,
  input: RoutingPreflightRequest,
): ChatSessionPrefsRecord {
  const prefsOverride = applyChatModePresetToPatch({
    ...(input.prefsOverride ?? {}),
    mode: input.mode ?? input.prefsOverride?.mode,
    providerId: input.providerId ?? input.prefsOverride?.providerId,
    providerFallback:
      input.providerFallback !== undefined ? input.providerFallback : input.prefsOverride?.providerFallback,
    model: input.model ?? input.prefsOverride?.model,
    webMode: input.webMode ?? input.prefsOverride?.webMode,
    thinkingLevel: input.thinkingLevel ?? input.prefsOverride?.thinkingLevel,
    speedMode: input.speedMode ?? input.prefsOverride?.speedMode,
    subagentPolicy: input.subagentPolicy ?? input.prefsOverride?.subagentPolicy,
  });
  // What the request leaves out stays as saved, except the model of a provider it replaces.
  const { basePatch } = splitChatPrefsPatch(prefsOverride);
  const named = Object.fromEntries(Object.entries(basePatch).filter(([, value]) => value !== undefined));
  const changesProvider = Boolean(basePatch.providerId) && basePatch.providerId !== sessionPrefs.providerId;
  return {
    ...sessionPrefs,
    ...(changesProvider ? { model: undefined } : {}),
    ...named,
    // Only the preferences request sets the agent, so a preview keeps the saved one.
    agentId: sessionPrefs.agentId,
    providerFallback:
      prefsOverride.providerFallback === null
        ? undefined
        : (prefsOverride.providerFallback ?? sessionPrefs.providerFallback),
    providerFallbacks: prefsOverride.providerFallback === undefined ? sessionPrefs.providerFallbacks : undefined,
  };
}

function describeSelectionSource(
  sessionPrefs: ChatSessionPrefsRecord,
  input: RoutingPreflightRequest,
): RoutingPreflightResult["selectionSource"] {
  if (input.providerId || input.model) {
    return "manual";
  }
  if (input.prefsOverride?.providerId || input.prefsOverride?.model || sessionPrefs.providerId || sessionPrefs.model) {
    return "session";
  }
  return "global";
}

function resolveRequestedProvider(
  runtime: LlmRuntimeConfig,
  prefs: ChatSessionPrefsRecord,
  input: RoutingPreflightRequest,
): RuntimeProvider | undefined {
  const providerId = input.providerId ?? prefs.providerId ?? runtime.activeProviderId;
  if (!providerId) {
    return undefined;
  }
  return runtime.providers.find((provider) => provider.providerId === providerId);
}

function resolveEffectiveModel(input: {
  runtime: LlmRuntimeConfig;
  provider: RuntimeProvider;
  requestedModel?: string;
  getModelAvailability?(providerId: string, model: string): ReturnType<LlmService["getCachedModelAvailability"]>;
}): {
  model?: string;
  normalizationReason?: string;
  blockedReason?: string;
} {
  const { provider } = input;
  const fallbackModel =
    provider.providerId === input.runtime.activeProviderId
      ? input.runtime.activeModel || provider.defaultModel
      : provider.defaultModel;
  const normalizedRequested = input.requestedModel?.trim();
  if (!normalizedRequested) {
    const model = fallbackModel ? normalizeRequestedModel(provider.providerId, fallbackModel) : undefined;
    if (!model) {
      return {
        blockedReason: `No model is configured for ${provider.label}. Select a model first.`,
      };
    }
    const availability = input.getModelAvailability?.(provider.providerId, model);
    if (availability === "unavailable" || availability === "stale_unavailable") {
      return { blockedReason: describeUnavailableModel(model, provider.label, availability) };
    }
    return { model };
  }

  const availability = input.getModelAvailability?.(provider.providerId, normalizedRequested);
  if (availability === "unavailable" || availability === "stale_unavailable") {
    return { blockedReason: describeUnavailableModel(normalizedRequested, provider.label, availability) };
  }

  if (
    availability !== "available" &&
    availability !== "stale_available" &&
    !providerAllowsForeignModelIds(provider.providerId) &&
    !providerRecognizesModelId(provider.providerId, normalizedRequested)
  ) {
    const ownerProviderId = inferProviderForModelId(normalizedRequested);
    if (ownerProviderId && ownerProviderId !== provider.providerId) {
      const normalizedFallback = fallbackModel
        ? normalizeRequestedModel(provider.providerId, fallbackModel)
        : undefined;
      if (!normalizedFallback) {
        return {
          blockedReason: `Model ${normalizedRequested} belongs to ${ownerProviderId}; choose a ${provider.providerId} model first.`,
        };
      }
      return {
        model: normalizedFallback,
        normalizationReason: `Model changed from ${normalizedRequested} to ${normalizedFallback} because provider ${provider.label} cannot run ${normalizedRequested}.`,
      };
    }
  }

  return {
    model: normalizeRequestedModel(provider.providerId, normalizedRequested),
  };
}

function describeUnavailableModel(
  model: string,
  providerLabel: string,
  availability: "unavailable" | "stale_unavailable",
): string {
  return availability === "unavailable"
    ? `${model} is no longer listed for ${providerLabel}. Choose an available model in Settings → Providers & models.`
    : `${model} was not in the last known model list for ${providerLabel}. Refresh the catalog in Settings → Providers & models before using it.`;
}

export function describeMissingProviderAuth(provider: RuntimeProvider): string {
  if (provider.oauthStatus?.problem) return provider.oauthStatus.problem.message;
  if (provider.authMode === "codex-oauth") {
    return `${provider.label} is not connected yet. Connect ChatGPT in Settings > Models before using it.`;
  }
  return provider.authMode === "claude-code-cli-login"
    ? describeClaudeCodeCliLoginGuidance(provider.authReadiness?.reasonCode)
    : `${provider.label} is not configured yet. Add an API key before using it.`;
}

/** The local Claude Code CLI login is known only from a cached `claude auth status` probe, which
 * is empty after a Gateway restart; run (or reuse) that probe before judging the route on it. */
async function readRouteRuntimeConfig(
  llmService: ChatRouteResolutionDependencies["llmService"],
  prefs: ChatSessionPrefsRecord,
  input: RoutingPreflightRequest,
): Promise<LlmRuntimeConfig> {
  const selected = input.providerId ?? prefs.providerId;
  if (selected && !prefs.providerFallback && !prefs.providerFallbacks?.length) {
    const local = llmService.getLocalChatRuntime?.(selected);
    // Only file requests on a tool-free provider need the other providers' readiness.
    const provider = local?.providers.find((candidate) => candidate.providerId === selected);
    if (local && !describeFileOutputNotice(provider, undefined, input.content)) return local;
  }
  return llmService.withPublicCodexStatusSnapshot(async () => {
    // Operator-triggered (send/route check, never boot): a chat may pick any connected
    // provider, so a keychain key on a non-active provider must count as configured.
    const readRuntime = () =>
      llmService.getRuntimeConfig({
        includeKeychainForActiveProvider: true,
        useCache: true,
        includeKnownKeychainPresence: true,
      });
    await llmService.ensureKnownKeychainPresence?.();
    const runtime = readRuntime();
    const provider = resolveRequestedProvider(runtime, prefs, input);
    if (provider?.authMode !== "claude-code-cli-login") {
      return runtime;
    }
    await llmService.ensureProviderReadiness?.(provider.providerId);
    return readRuntime();
  });
}

function classifyRuntime(provider: RuntimeProvider | undefined): RoutingPreflightResult["runtimeClass"] {
  if (!provider) {
    return "unknown";
  }
  return isLocalChatProviderUrl(provider.baseUrl) ? "local" : "cloud";
}

export function projectChatSendRoutingInput(request: ChatSendMessageRequest): RoutingPreflightRequest {
  const routeDecision = request.routeDecision;
  const replayManualSelection = routeDecision?.selectionSource === "manual";
  const replaySessionSelection = routeDecision?.selectionSource === "session";
  const routePrefsOverride = replaySessionSelection
    ? {
        ...(request.prefsOverride ?? {}),
        providerId: routeDecision?.requestedProviderId,
        model: routeDecision?.requestedModel,
      }
    : request.prefsOverride;
  return {
    action: "send",
    content: request.content,
    providerId: routeDecision
      ? replayManualSelection
        ? routeDecision.requestedProviderId
        : undefined
      : request.providerId,
    model: routeDecision ? (replayManualSelection ? routeDecision.requestedModel : undefined) : request.model,
    mode: request.mode,
    webMode: request.webMode,
    memoryMode: request.memoryMode,
    thinkingLevel: request.thinkingLevel,
    speedMode: request.speedMode,
    subagentPolicy: request.subagentPolicy,
    prefsOverride: routePrefsOverride,
    permissionProfileId: request.permissionProfileId,
    localOperatorOverrideId: request.localOperatorOverrideId,
    policyRunId: request.policyRunId,
    policyTaskId: request.policyTaskId,
    fullWebAccess: request.fullWebAccess,
    operatorId: request.operatorId,
    authActorId: request.authActorId,
    authActorSource: request.authActorSource,
  };
}

export async function resolveChatRouteDescriptor(
  deps: ChatRouteResolutionDependencies,
  sessionId: string,
  input: RoutingPreflightRequest,
  savedLocalPrefs?: ChatSessionPrefsRecord,
): Promise<ResolvedChatRouteDescriptor> {
  const { runtime, descriptor, getModelAvailability } = await resolveUnwardedChatRouteDescriptor(
    deps,
    sessionId,
    input,
    savedLocalPrefs,
  );
  return await enforceRouteLocalWard({ deps, sessionId, runtime, descriptor, getModelAvailability });
}

async function resolveUnwardedChatRouteDescriptor(
  deps: ChatRouteResolutionDependencies,
  sessionId: string,
  input: RoutingPreflightRequest,
  savedLocalPrefs?: ChatSessionPrefsRecord,
): Promise<{
  runtime: LlmRuntimeConfig;
  descriptor: ResolvedChatRouteDescriptor;
  getModelAvailability?(providerId: string, model: string): ReturnType<LlmService["getCachedModelAvailability"]>;
}> {
  const sessionPrefs =
    savedLocalPrefs?.sessionId === sessionId &&
    savedLocalPrefs.providerId === "llamacpp" &&
    (!input.providerId || input.providerId === "llamacpp")
      ? savedLocalPrefs
      : await deps.storage.chatSessionPrefs.ensure(sessionId);
  const previewPrefs = buildPreviewPrefs(sessionPrefs, input);
  const llmService = deps.llmService;
  const runtime = await readRouteRuntimeConfig(llmService, previewPrefs, input);
  const selectionSource = describeSelectionSource(sessionPrefs, input);
  const requestedProvider = resolveRequestedProvider(runtime, previewPrefs, input);
  const requestedProviderId =
    requestedProvider?.providerId ?? input.providerId ?? previewPrefs.providerId ?? runtime.activeProviderId;
  const requestedModel = input.model ?? previewPrefs.model ?? (requestedProvider ? undefined : runtime.activeModel);
  const getModelAvailability = llmService.getCachedModelAvailability?.bind(llmService);
  const resolved = (descriptor: ResolvedChatRouteDescriptor) => ({ runtime, descriptor, getModelAvailability });

  if (!requestedProviderId) {
    return resolved({
      requestedProviderId: undefined,
      requestedModel,
      effectiveProviderId: undefined,
      effectiveModel: undefined,
      selectionSource,
      fallbackPolicy: "off",
      fallbackResult: "not_applicable",
      runtimeClass: "unknown",
      blockedReason: "No model provider is configured yet. Connect one in Settings → Providers & models first.",
    });
  }

  if (!requestedProvider) {
    return resolved({
      requestedProviderId,
      requestedModel,
      effectiveProviderId: requestedProviderId,
      effectiveModel: undefined,
      selectionSource,
      fallbackPolicy: "off",
      fallbackResult: "not_applicable",
      runtimeClass: "unknown",
      blockedReason: `Unknown model provider: ${requestedProviderId}.`,
    });
  }

  const runtimeClass = classifyRuntime(requestedProvider);
  if (!requestedProvider.hasApiKey && runtimeClass !== "local") {
    return resolved({
      requestedProviderId,
      requestedModel,
      effectiveProviderId: requestedProvider.providerId,
      effectiveModel: undefined,
      selectionSource,
      fallbackPolicy: "off",
      fallbackResult: "not_applicable",
      runtimeClass,
      runtimeProvider: requestedProvider,
      blockedReason: describeMissingProviderAuth(requestedProvider),
    });
  }

  const effectiveModelResolution = resolveEffectiveModel({
    runtime,
    provider: requestedProvider,
    requestedModel,
    getModelAvailability,
  });
  if (runtimeClass === "cloud") {
    llmService.refreshModelCatalogInBackground?.(requestedProvider.providerId);
  }
  const effectiveProviderId = requestedProvider.providerId;
  const effectiveModel = effectiveModelResolution.model;
  const preferences =
    previewPrefs.providerFallbacks ?? (previewPrefs.providerFallback ? [previewPrefs.providerFallback] : []);
  const fallbacks: ChatProviderFallbackPreference[] = [];
  if (
    !effectiveModelResolution.blockedReason &&
    effectiveModel &&
    preferences.length &&
    (await deps.isFeatureEnabled?.("chatProviderFallbackV1Enabled")) === true
  ) {
    for (const preference of preferences) {
      const target = resolveOptedInFallback(
        runtime,
        requestedProvider,
        effectiveModel,
        preference,
        getModelAvailability,
        resolveEffectiveModel,
      );
      if (
        target &&
        !fallbacks.some(({ providerId, model }) => providerId === target.providerId && model === target.model)
      ) {
        fallbacks.push(target);
      }
    }
  }
  const providerFallback = fallbacks[0];
  const fallbackRuntimeClass = providerFallback
    ? classifyRuntime(runtime.providers.find((provider) => provider.providerId === providerFallback.providerId))
    : undefined;
  return resolved({
    requestedProviderId,
    requestedModel,
    effectiveProviderId,
    effectiveModel,
    selectionSource,
    normalizationReason: effectiveModelResolution.normalizationReason,
    fallbackPolicy: providerFallback ? "armed" : "off",
    fallbackResult: !providerFallback
      ? "not_applicable"
      : fallbackRuntimeClass === runtimeClass
        ? "same_boundary"
        : runtimeClass === "local"
          ? "local_to_cloud"
          : "cloud_to_local",
    runtimeClass,
    blockedReason: effectiveModelResolution.blockedReason,
    degradedReason: undefined,
    runtimeProvider: requestedProvider,
    ...(requestedProvider.capabilities?.toolCalling === false
      ? {
          toolCapableProviders: runtime.providers
            .filter((candidate) => candidate.capabilities?.toolCalling !== false && candidate.hasApiKey)
            .slice(0, 3)
            .map((candidate) => ({ providerId: candidate.providerId, label: candidate.label })),
        }
      : {}),
    fallbackTarget: providerFallback
      ? { providerId: providerFallback.providerId, model: providerFallback.model }
      : undefined,
    providerFallback,
    ...(previewPrefs.providerFallbacks && fallbacks.length
      ? {
          providerFallbacks: fallbacks,
          fallbackPreferenceSha256: createHash("sha256").update(canonicalJsonString(preferences)).digest("hex"),
        }
      : {}),
  });
}

export async function preflightChatRoute(
  deps: ChatRouteResolutionDependencies,
  sessionId: string,
  input: RoutingPreflightRequest,
): Promise<RoutingPreflightResult> {
  if ((input.action === "retry" || input.action === "edit") && input.turnId) {
    await deps.requireChatTurnContext?.(sessionId, input.turnId);
  }

  const descriptor = await resolveChatRouteDescriptor(deps, sessionId, input);
  let runtimeReachability: RoutingPreflightResult["runtimeReachability"] = "not_checked";
  let blockedReason = descriptor.blockedReason;
  const runtimeProvider = descriptor.runtimeProvider;

  if (!blockedReason && descriptor.runtimeClass === "local" && runtimeProvider?.providerId) {
    try {
      if (
        descriptor.fallbackPolicy === "off" &&
        descriptor.effectiveModel &&
        deps.llmService.hasReadyManagedChatModel?.(
          runtimeProvider.providerId,
          runtimeProvider.baseUrl,
          descriptor.effectiveModel,
        )
      ) {
        runtimeReachability = "reachable";
      } else {
        const models = await deps.listLlmModels?.(runtimeProvider.providerId);
        if (models) {
          runtimeReachability = models.length > 0 ? "reachable" : "models_unavailable";
          if (models.length === 0) {
            blockedReason = `No models are currently available for ${runtimeProvider.label}.`;
          }
        }
      }
    } catch {
      runtimeReachability = "unreachable";
      blockedReason = `The ${runtimeProvider.label} runtime could not be reached.`;
    }
  } else if (!blockedReason && descriptor.runtimeClass === "cloud" && runtimeProvider?.hasApiKey) {
    runtimeReachability = "not_checked";
  }

  const resultWithoutDecision = {
    requestedProviderId: descriptor.requestedProviderId,
    requestedModel: descriptor.requestedModel,
    effectiveProviderId: descriptor.effectiveProviderId,
    effectiveModel: descriptor.effectiveModel,
    selectionSource: descriptor.selectionSource,
    normalizationReason: descriptor.normalizationReason,
    fallbackPolicy: descriptor.fallbackPolicy,
    fallbackResult: descriptor.fallbackResult,
    providerFallback: descriptor.providerFallback,
    fallbackTargets: (
      descriptor.providerFallbacks ?? (descriptor.providerFallback ? [descriptor.providerFallback] : undefined)
    )?.map(({ providerId, model }) => ({ providerId, model })),
    fallbackPreferenceSha256: descriptor.fallbackPreferenceSha256,
    runtimeReachability,
    runtimeClass: descriptor.runtimeClass,
    blockedReason,
    degradedReason: undefined,
    wardReasonCode: descriptor.wardReasonCode,
    wardCitadelId: descriptor.wardCitadelId,
  } satisfies Omit<RoutingPreflightResult, "decision">;
  const fileOutputNotice = blockedReason
    ? undefined
    : describeFileOutputNotice(runtimeProvider, descriptor.toolCapableProviders, input.content);

  return {
    ...resultWithoutDecision,
    // Display-only, so it stays out of the decision snapshot and its fingerprint.
    ...(fileOutputNotice ? { fileOutputNotice } : {}),
    decision: createRoutingDecisionSnapshot(input, resultWithoutDecision),
  };
}

/** A draft that asks for a file, routed to a provider that cannot call tools (the local Claude Code CLI). */
function describeFileOutputNotice(
  provider: RuntimeProvider | undefined,
  toolCapableProviders: ResolvedChatRouteDescriptor["toolCapableProviders"],
  content: string | undefined,
): RoutingPreflightFileOutputNotice | undefined {
  if (!provider || provider.capabilities?.toolCalling !== false || !content) return undefined;
  if (!detectDocumentArtifactIntent(content) && !detectPresentationArtifactIntent(content)) return undefined;
  return {
    providerLabel: provider.label,
    message: `${provider.label} cannot use GoatCitadel tools, so it cannot create a PDF, document, or deck. It will answer in chat instead. Choose a model from a provider that supports tools to get a file.`,
    alternatives: toolCapableProviders ?? [],
  };
}

export function createRoutingDecisionSnapshot(
  input: RoutingPreflightRequest,
  result: Omit<RoutingPreflightResult, "decision">,
  now = new Date(),
): RoutingDecisionSnapshot {
  const issuedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + ROUTING_DECISION_TTL_MS).toISOString();
  const snapshotWithoutFingerprint = {
    action: input.action,
    turnId: input.turnId,
    issuedAt,
    expiresAt,
    requestedProviderId: result.requestedProviderId,
    requestedModel: result.requestedModel,
    effectiveProviderId: result.effectiveProviderId,
    effectiveModel: result.effectiveModel,
    selectionSource: result.selectionSource,
    normalizationReason: result.normalizationReason,
    providerFallback: result.providerFallback,
    fallbackTargets: result.fallbackTargets,
    fallbackPreferenceSha256: result.fallbackPreferenceSha256,
    fallbackPolicy: result.fallbackPolicy,
    fallbackResult: result.fallbackResult,
    runtimeReachability: result.runtimeReachability,
    runtimeClass: result.runtimeClass,
    blockedReason: result.blockedReason,
    degradedReason: result.degradedReason,
    wardReasonCode: result.wardReasonCode,
    wardCitadelId: result.wardCitadelId,
    capabilityFingerprint: result.capabilityProfile?.fingerprint,
    capabilityContentHash: result.capabilityProfile?.contentHash,
    capabilityProfileSchemaVersion: result.capabilityProfile?.schemaVersion,
    capabilityCompactionDimensionHash: result.capabilityProfile?.compactionDimensionHash,
  };
  return {
    ...snapshotWithoutFingerprint,
    fingerprint: createRoutingDecisionFingerprint(snapshotWithoutFingerprint),
  };
}

export function createRoutingDecisionFingerprint(
  input: Omit<RoutingDecisionSnapshot, "fingerprint" | "issuedAt" | "expiresAt" | "selectionSource"> & {
    selectionSource?: RoutingDecisionSnapshot["selectionSource"];
    issuedAt?: string;
    expiresAt?: string;
  },
): string {
  const payload = {
    action: input.action,
    turnId: input.turnId,
    requestedProviderId: input.requestedProviderId,
    requestedModel: input.requestedModel,
    effectiveProviderId: input.effectiveProviderId,
    effectiveModel: input.effectiveModel,
    selectionSource: input.selectionSource,
    normalizationReason: input.normalizationReason,
    providerFallback: input.providerFallback,
    fallbackTargets: input.fallbackTargets,
    fallbackPreferenceSha256: input.fallbackPreferenceSha256,
    fallbackPolicy: input.fallbackPolicy,
    fallbackResult: input.fallbackResult,
    runtimeReachability: input.runtimeReachability,
    runtimeClass: input.runtimeClass,
    blockedReason: input.blockedReason,
    degradedReason: input.degradedReason,
    wardReasonCode: input.wardReasonCode,
    wardCitadelId: input.wardCitadelId,
    capabilityFingerprint: input.capabilityFingerprint,
    capabilityContentHash: input.capabilityContentHash,
    capabilityProfileSchemaVersion: input.capabilityProfileSchemaVersion,
    capabilityCompactionDimensionHash: input.capabilityCompactionDimensionHash,
  };
  return createHash("sha256").update(stableJson(payload)).digest("hex");
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${stableJson(entryValue)}`).join(",")}}`;
}

/**
 * Trace-routing fragment recording which setting chose the model. Empty when no route decision is in scope
 * (system, autonomous, or older turns), so the trace never claims a source it did not receive.
 */
export function traceSelectionSource(
  decision: { selectionSource?: RoutingPreflightResult["selectionSource"] } | undefined,
): {
  selectionSource?: RoutingPreflightResult["selectionSource"];
} {
  return decision?.selectionSource ? { selectionSource: decision.selectionSource } : {};
}
