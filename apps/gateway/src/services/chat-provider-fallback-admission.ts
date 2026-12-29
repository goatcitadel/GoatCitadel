import { createHash } from "node:crypto";
import {
  canonicalJsonString,
  readChatTurnFeatureReferences,
  readDurableChatTurnExecutionPayloadAuthority,
  type ChatCompletionRequest,
  type ChatProviderFallbackPreference,
  type ChatTurnFeatureReferences,
} from "@goatcitadel/contracts";
import { estimateTokensFromText } from "@goatcitadel/memory-core";
import type { AsyncStorage } from "@goatcitadel/storage";
import type { LlmService } from "./llm-service.js";
import type { ChatTurnAgentRunnerInput } from "./chat-turn-agent-runner.js";
import { LlmDispatchGuardRejectedError } from "./llm-dispatch-guard.js";
import { stripDeferredToolLoading } from "./llm-deferred-tool-loading.js";
import { isChatVisibleAnswerCap, sizeChatOutputCapForAnthropicThinking } from "./anthropic-reasoning-budget.js";
import { OPEN_ENDED_ANSWER_ROOM_TOKENS } from "./chat-open-ended-reply.js";
import {
  ChatProviderFallbackTargetSkip,
  isLocalChatProviderUrl,
  issueChatProviderFallbackAuthorization,
  type ChatProviderFallbackAuthorization,
} from "./chat-provider-fallback-authority.js";

type Route = { providerId: string; model: string };
type RouteLlm = Pick<LlmService, "getProviderRouteConfigFingerprint">;
type AdmittedRoute = NonNullable<ChatTurnFeatureReferences["providerRoute"]>;
export interface ChatProviderFallbackAdmissionHost {
  storage: Pick<AsyncStorage, "durableRuns" | "sessionMutationAdmissions" | "chatSessionPrefs" | "chatToolRuns">;
  llmService: RouteLlm &
    Pick<
      LlmService,
      "getRuntimeConfig" | "getModelContextWindow" | "getCachedModelAvailability" | "resolveExecutionApiStyle"
    > &
    Partial<Pick<LlmService, "getModelOutputTokenLimit">>;
  isFeatureEnabled(feature: "chatProviderFallbackV1Enabled"): boolean | Promise<boolean>;
}

/** Exact route configuration, context capacity and operator boundary consent. */
export function fingerprintChatProviderFallbackRoute(
  llm: RouteLlm,
  primary: Route,
  fallback?: ChatProviderFallbackPreference | readonly ChatProviderFallbackPreference[],
  fallbackPreferenceSha256?: string,
): string | undefined {
  const primaryConfig = llm.getProviderRouteConfigFingerprint(primary.providerId, primary.model);
  if (!primaryConfig) return undefined;
  if (fallbackPreferenceSha256 !== undefined) {
    if (!Array.isArray(fallback) || !fallback.length) return undefined;
    const configs = fallback.map(({ providerId, model }) => llm.getProviderRouteConfigFingerprint(providerId, model));
    if (configs.some((config) => !config)) return undefined;
    return createHash("sha256")
      .update(
        canonicalJsonString({
          version: "chat.provider-route.v2",
          primary,
          primaryConfig,
          fallbacks: fallback,
          configs,
          fallbackPreferenceSha256,
        }),
      )
      .digest("hex");
  }
  if (fallback && !("providerId" in fallback)) return undefined;
  const fallbackConfig = fallback && llm.getProviderRouteConfigFingerprint(fallback.providerId, fallback.model);
  if (fallback && !fallbackConfig) return undefined;
  return createHash("sha256")
    .update(
      canonicalJsonString({
        version: "chat.provider-route.v1",
        primary,
        primaryConfig,
        fallback: fallback ?? null,
        fallbackConfig: fallbackConfig ?? null,
      }),
    )
    .digest("hex");
}

export function fingerprintAdmittedChatProviderRoute(llm: RouteLlm, route: AdmittedRoute): string | undefined {
  return fingerprintChatProviderFallbackRoute(
    llm,
    route.primary,
    route.fallbacks ?? route.fallback,
    route.fallbackPreferenceSha256,
  );
}

/** Reissues an opaque handle only from the persisted admission, never caller
 * feature fields alone. Every read is fenced by the current durable claim. */
export async function authorizeAdmittedChatProviderFallback(
  host: ChatProviderFallbackAdmissionHost,
  input: ChatTurnAgentRunnerInput,
  request: ChatCompletionRequest,
): Promise<ChatProviderFallbackAuthorization | undefined> {
  const expectedRoute = input.featureAdmission?.references.providerRoute;
  const targets = expectedRoute?.fallbacks ?? (expectedRoute?.fallback ? [expectedRoute.fallback] : undefined);
  if (
    !expectedRoute ||
    !targets?.length ||
    !(input.canonicalDurableRunId ?? input.policyRunId) ||
    !input.canonicalWriteFence ||
    input.capabilityProfile ||
    input.parentDelegationStepId ||
    request.requiredRuntimeTarget ||
    !(await host.isFeatureEnabled("chatProviderFallbackV1Enabled"))
  )
    return undefined;
  const runId = (input.canonicalDurableRunId ?? input.policyRunId)!;
  const fence = input.canonicalWriteFence;
  const expected = input.featureAdmission!;
  if (typeof request.timeoutMs !== "number" || !Number.isFinite(request.timeoutMs) || request.timeoutMs <= 0) {
    reject("Chat fallback requires the original bounded completion deadline.");
  }
  const deadlineAt = Date.now() + request.timeoutMs;
  const requestedOutputCap = request.max_tokens;
  // Without one the model ends its own reply, on the backup as on the primary.
  if (requestedOutputCap !== undefined && (!Number.isSafeInteger(requestedOutputCap) || requestedOutputCap < 1)) {
    reject("Chat fallback requires the original bounded output budget.");
  }
  const llmService = host.llmService;
  const outputCapFor = (target: Route): number | undefined => {
    if (requestedOutputCap === undefined) return undefined;
    if (llmService.resolveExecutionApiStyle(target.providerId, target.model) !== "anthropic-messages")
      return requestedOutputCap;
    return (
      sizeChatOutputCapForAnthropicThinking({
        maxTokens: requestedOutputCap,
        effort: request.reasoning?.effort,
        model: target.model,
        outputTokenLimit: llmService.getModelOutputTokenLimit?.(target.providerId, target.model),
        visibleAnswerCap: isChatVisibleAnswerCap(request),
      }) ?? requestedOutputCap
    );
  };
  const assertCurrent = async (
    effective: ChatCompletionRequest,
    target?: ChatProviderFallbackPreference,
    checkFallbackCapacity = true,
  ): Promise<void> => {
    await fence(async () => {
      if (input.signal?.aborted || effective.signal?.aborted) reject("Chat fallback was cancelled.");
      if (Date.now() >= deadlineAt) reject("Chat fallback exhausted the original completion deadline.");
      if (!(await host.isFeatureEnabled("chatProviderFallbackV1Enabled"))) reject("Chat fallback was disabled.");
      const run = await host.storage.durableRuns.getRun(runId);
      const authority = readDurableChatTurnExecutionPayloadAuthority({
        workflowKey: run.workflowKey,
        durableRunId: runId,
        payload: run.payload,
      });
      if (
        !authority ||
        run.status !== "running" ||
        authority.capabilityProfileId ||
        authority.sessionId !== input.sessionId ||
        authority.turnId !== input.turnId ||
        authority.workspaceId !== input.workspaceId ||
        authority.requestActor.actorKind !== "operator" ||
        authority.requestActor.operatorId !== input.operatorId ||
        authority.requestActor.authActorId !== input.authActorId ||
        authority.requestActor.authActorSource !== input.authActorSource ||
        authority.request.parentDelegationStepId ||
        authority.featureReferenceSha256 !== expected.referenceSha256
      )
        reject("Chat fallback has no matching durable admission.");
      const identity = {
        admissionId: authority.admissionId,
        sessionIncarnationId: authority.sessionIncarnationId,
        workspaceId: authority.workspaceId,
        sessionId: authority.sessionId,
        turnId: authority.turnId,
        aggregateRevision: authority.admissionAggregateRevision,
        controllerGeneration: authority.admissionControllerGeneration,
        materialSha256: authority.admissionMaterialSha256,
      };
      const binding = await host.storage.sessionMutationAdmissions.findDurableRunBinding(identity);
      const admission = await host.storage.sessionMutationAdmissions.get(identity.admissionId);
      const features = await host.storage.sessionMutationAdmissions.findFeatureReferences(identity);
      if (
        binding?.durableRunId !== runId ||
        !admission ||
        admission.status === "cancelled" ||
        admission.operation !== "chat_turn" ||
        admission.actorKind !== authority.requestActor.actorKind ||
        admission.actorId !== authority.requestActor.actorId ||
        !features ||
        features.referenceSha256 !== expected.referenceSha256
      ) {
        reject("Chat fallback admission binding is stale.");
      }
      const references = readChatTurnFeatureReferences(features.references);
      if (
        canonicalJsonString(references) !== canonicalJsonString(expected.references) ||
        createHash("sha256").update(canonicalJsonString(references)).digest("hex") !== expected.referenceSha256
      ) {
        reject("Chat fallback feature evidence changed.");
      }
      const prefs = await host.storage.chatSessionPrefs.get(input.sessionId);
      const currentPreferenceMatches = expectedRoute.fallbacks
        ? Boolean(
            prefs?.providerFallbacks &&
            createHash("sha256").update(canonicalJsonString(prefs.providerFallbacks)).digest("hex") ===
              expectedRoute.fallbackPreferenceSha256,
          )
        : Boolean(
            prefs?.providerFallback &&
            canonicalJsonString(prefs.providerFallback) === canonicalJsonString(expectedRoute.fallback),
          );
      if (!currentPreferenceMatches) {
        reject("Chat fallback preference changed after admission.");
      }
      if (await host.storage.chatToolRuns.hasByTurn(input.turnId)) {
        reject("Initial Chat fallback cannot run after tool execution.");
      }
      if (
        expectedRoute.primary.providerId !== input.providerId ||
        expectedRoute.primary.model !== input.model ||
        fingerprintAdmittedChatProviderRoute(llmService, expectedRoute) !== expectedRoute.fingerprint
      ) {
        reject("Chat fallback provider configuration changed.");
      }
      if (!target) return;
      const runtime = llmService.getRuntimeConfig({ useCache: false });
      const primary = runtime.providers.find((p) => p.providerId === expectedRoute.primary.providerId);
      const fallback = runtime.providers.find((p) => p.providerId === target.providerId);
      if (
        !primary ||
        !fallback ||
        (!fallback.hasApiKey && !isLocalChatProviderUrl(fallback.baseUrl)) ||
        (isLocalChatProviderUrl(primary.baseUrl) &&
          !isLocalChatProviderUrl(fallback.baseUrl) &&
          !target.allowLocalToCloud)
      ) {
        reject("Chat fallback provider or data-boundary consent is unavailable.");
      }
      // Backup capacity must not prevent a healthy primary from answering. It
      // becomes mandatory immediately before the backup's first dispatch.
      if (!checkFallbackCapacity) return;
      const admittedOutputCap = outputCapFor(target);
      const outputTokens =
        admittedOutputCap === undefined ? OPEN_ENDED_ANSWER_ROOM_TOKENS : (effective.max_tokens ?? admittedOutputCap);
      if (
        typeof outputTokens !== "number" ||
        !Number.isSafeInteger(outputTokens) ||
        outputTokens < 1 ||
        outputTokens > (admittedOutputCap ?? Number.POSITIVE_INFINITY)
      ) {
        reject("Chat fallback exceeds its admitted output budget.");
      }
      const availability = llmService.getCachedModelAvailability(target.providerId, target.model);
      if (availability === "unavailable" || availability === "stale_unavailable")
        throw new ChatProviderFallbackTargetSkip("The selected fallback model is unavailable.");
      const window = llmService.getModelContextWindow(target.providerId, target.model);
      // Deferred definitions never enter the backup model's context: the backup gets the stripped request.
      const sized = stripDeferredToolLoading(effective);
      const promptTokens = estimateTokensFromText(
        canonicalJsonString({ messages: sized.messages, tools: sized.tools ?? [] }),
      );
      if (!window || promptTokens + outputTokens + 512 > window) {
        throw new ChatProviderFallbackTargetSkip(
          "The admitted request does not fit the fallback model context budget.",
        );
      }
    });
  };
  await assertCurrent(request, expectedRoute.fallback, false);
  return issueChatProviderFallbackAuthorization({
    sessionId: input.sessionId,
    turnId: input.turnId,
    runId,
    primary: expectedRoute.primary,
    fallbacks: targets,
    revalidateBeforeFallback: (effective, target) => assertCurrent(effective, target),
    dispatchGuard: async (dispatch, effective, target) => {
      if (
        dispatch.attribution.sessionId !== input.sessionId ||
        dispatch.attribution.turnId !== input.turnId ||
        dispatch.attribution.durableRunId !== runId ||
        dispatch.route.apiStyle !== llmService.resolveExecutionApiStyle(target.providerId, target.model)
      ) {
        reject("Chat fallback network dispatch does not match its admission.");
      }
      const admittedOutputCap = outputCapFor(target);
      if (
        admittedOutputCap !== undefined &&
        (typeof dispatch.effectiveOutputTokenCap !== "number" ||
          !Number.isSafeInteger(dispatch.effectiveOutputTokenCap) ||
          dispatch.effectiveOutputTokenCap < 1 ||
          dispatch.effectiveOutputTokenCap > admittedOutputCap)
      ) {
        reject("Chat fallback network dispatch exceeds its admitted output budget.");
      }
      await assertCurrent(effective, target);
    },
  });
}

function reject(message: string): never {
  throw new LlmDispatchGuardRejectedError(new Error(message));
}
