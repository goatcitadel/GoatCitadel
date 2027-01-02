import { createLlmStreamAttemptObserver } from "./llm-stream-attempt-observer.js";
import { recordPreparedPromptDiagnostics } from "./llm-prompt-diagnostics.js";
/**
 * LLM completion service.
 *
 * Owns completion shaping, fallback, hook coordination, and memory-aware
 * request assembly behind an explicit runtime host.
 */

import { randomUUID } from "node:crypto";
import { bindCanonicalStreamRouting } from "./llm-stream-routing.js";
import {
  canonicalJsonString,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type ChatTurnTraceRecord,
  type ModelUsageAttributionContext,
} from "@goatcitadel/contracts";
import { estimateTokensFromText } from "@goatcitadel/memory-core";
import { stripDeferredToolLoading } from "./llm-deferred-tool-loading.js";
import { estimateLocalChatInput } from "./chat-agent-prompt-budget-receipt.js";
import { dispatchAdmittedChatCompletion, streamAdmittedChatCompletion } from "./chat-feature-dispatch-authority.js";
import {
  assertChatProviderFallbackPrimaryRoute,
  ChatProviderFallbackTargetSkip,
  prepareCurrentChatProviderFallbackDispatch,
  readAuthorizedChatProviderFallbacks,
} from "./chat-provider-fallback-authority.js";
import {
  ChatProviderFallbackCooldownSkip,
  reserveChatProviderFallbackAttempt,
} from "./chat-provider-fallback-cooldown.js";
import { shouldAllowCrossProviderFallback } from "./chat-session-utils.js";
import {
  filterWardAdmittedFallbackTargets,
  isLoopbackUrl,
  readCitadelWardDispatchReason,
} from "./chat-route-local-ward.js";
import {
  estimateReplyRoom,
  isOpenEndedReply,
  OPEN_ENDED_TRANSPORT_TIMEOUT_MS,
  isProgressOnlyFrame,
  resolveFullOutputTokenCap,
} from "./chat-open-ended-reply.js";
import { ChatTurnCancelledError, isChatTurnCancelledError } from "./chat-turn-helpers.js";
import {
  CHAT_COMPLETION_TRANSIENT_RETRY_LIMIT,
  applyNonStreamingTransformLlmOutput,
  applyStreamingTransformLlmOutput,
  attachChatCompletionFailureContext,
  buildProviderRetryCooldownExhaustedError,
  calculateSavings,
  classifyProviderFailure,
  createChatCompletionDeadline,
  delayChatCompletionRetry,
  getRemainingChatCompletionBudgetMs,
  getRemainingChatCompletionTimeoutMs,
  normalizeChatCompletionAttemptError,
  normalizeToolProtocolRetryRequest,
  insertMemoryContextMessage,
  isAuthoritativeChatDispatchError,
  parseParenthesizedHttpStatus,
  shouldAttemptCrossProviderFallback,
  shouldReportProviderRetryCooldownExhausted,
  shouldRetryToolProtocolError,
  shouldRetryTransientProviderError,
} from "./llm-completion-helpers.js";
import {
  applyLlmRequestHookPatch,
  mergeLlmRequestHookPatch,
  parseLlmModelSelectHookPatch,
  parseLlmRequestHookPatch,
} from "./hook-patch-helpers.js";
import type { LlmCompletionHost } from "./llm-completion-host.js";
import {
  composeChatCompletionMemoryContext,
  shouldUseChatCompletionMemoryContext,
} from "./llm-completion-memory-context.js";
import {
  recordCompletedChatRuntime,
  recordFailedChatRuntime,
  recordStreamRuntime,
} from "./llm-completion-runtime-measurements.js";
import { runtimeLifecycleHookDispatcher } from "./runtime-lifecycle-hook-dispatcher.js";
import { StreamIdleTimeoutError, resolveStreamIdleTimeoutMs, withStreamIdleWatchdog } from "./stream-idle-watchdog.js";
import { readRetryAfterMs } from "./provider-retry-after.js";
import {
  fitLocalAnthropicReply,
  isChatVisibleAnswerCap,
  sizeChatOutputCapForAnthropicThinking,
} from "./anthropic-reasoning-budget.js";
import { readPreferredEffort } from "./llm-preferred-effort.js";

/**
 * Check the prepared attempt after hooks, memory and any tool results. History compaction runs between turns,
 * so a single large message or tool result can still fill a local window. Only the reply cap may shrink here.
 */
function sizeLocalChatAttempt<T extends ChatCompletionRequest>(
  llm: LlmCompletionHost["llmService"],
  request: T,
  target: { providerId: string; model: string },
  callKind: ModelUsageAttributionContext["callKind"],
  attempt: "primary" | "fallback" = "primary",
): T {
  if (callKind && !callKind.startsWith("chat_")) return request;
  const { providerId, model } = target;
  const local = llm.getLocalChatCompaction?.(providerId, model);
  if (!local) return request;
  const multiplier = Math.max(1, llm.getModelTokenMultiplier?.(providerId, model) ?? 1);
  const inputTokens = estimateLocalChatInput(request);
  const room = estimateReplyRoom(local.contextWindow, inputTokens * multiplier);
  const noRoom = (): never => {
    const message = "The prepared prompt leaves no room for a reply in the local model's context window.";
    // Only an already-authorized fallback chain can continue past an undersized target.
    if (attempt === "fallback") throw new ChatProviderFallbackTargetSkip(message);
    throw new Error(message);
  };
  const ceiling = Math.min(local.outputTokenLimit, room);
  if (ceiling < 1) return noRoom();
  if (llm.resolveExecutionApiStyle(providerId, model) === "anthropic-messages") {
    // Open-ended Messages replies already fit the window and reserve the required thinking budget.
    // Applying the generic safety margin again can invalidate that reservation.
    if (isOpenEndedReply(request)) return request;
    return fitLocalAnthropicReply(request, model, ceiling) ?? noRoom();
  }
  const maxTokens = Math.min(request.max_tokens ?? ceiling, ceiling);
  return maxTokens === request.max_tokens ? request : { ...request, max_tokens: maxTokens };
}

/**
 * Chat's max_tokens is a visible-answer budget; an Anthropic Messages request's also holds
 * thinking. Sized on the admitted attempt itself, so the explicit-context check validates the
 * combined reservation and the dispatched cap never exceeds its authority request. Cross-provider
 * fallback admission sizes its admitted cap the same way for the fallback target.
 */
function sizeChatAttemptForAnthropicThinking<T extends ChatCompletionRequest>(
  host: LlmCompletionHost,
  request: T,
  defaultTarget: { providerId: string; model: string },
): T {
  // A call with a preferred effort gets its room in the adapter, which callers can also reach without this service.
  const openEnded = request.max_tokens === undefined && isOpenEndedReply(request);
  if ((request.max_tokens === undefined && !openEnded) || readPreferredEffort(request)) return request;
  const llmService = host.llmService;
  const providerId = request.providerId ?? defaultTarget.providerId;
  const model = request.model ?? defaultTarget.model;
  if (llmService.resolveExecutionApiStyle(providerId, model) !== "anthropic-messages") return request;
  if (openEnded) {
    // The Messages API insists on a number, and the adapter's own default is a short answer.
    const { messages, tools } = stripDeferredToolLoading(request);
    const outputTokenLimit = llmService.getModelOutputTokenLimit?.(providerId, model);
    const contextWindowTokens = llmService.getModelContextWindow?.(providerId, model);
    const promptTokens = estimateTokensFromText(canonicalJsonString({ messages, tools: tools ?? [] }));
    const maxTokens = resolveFullOutputTokenCap({ outputTokenLimit, contextWindowTokens, promptTokens });
    const room = contextWindowTokens ? Math.max(1, contextWindowTokens - promptTokens - 512) : Number.POSITIVE_INFINITY;
    // The thinking the person asked for has to fit too, in the same room. When it can't, the adapter refuses the
    // request before it is sent, and a backup model can take over.
    return {
      ...request,
      max_tokens: sizeChatOutputCapForAnthropicThinking({
        maxTokens,
        effort: request.reasoning?.effort,
        model,
        outputTokenLimit: Math.min(outputTokenLimit || Number.POSITIVE_INFINITY, room),
      }),
    };
  }
  const maxTokens = sizeChatOutputCapForAnthropicThinking({
    maxTokens: request.max_tokens,
    effort: request.reasoning?.effort,
    model,
    outputTokenLimit: llmService.getModelOutputTokenLimit?.(providerId, model),
    visibleAnswerCap: isChatVisibleAnswerCap(request),
  });
  return maxTokens === request.max_tokens ? request : { ...request, max_tokens: maxTokens };
}

/** Same rule dispatch applies (LlmService.resolveRequestModel): an explicit model wins, the
 * active provider falls back to the configured active model, any other provider to its default. */
function resolvePrimaryCompletionModel(
  requestedModel: string | undefined,
  providerId: string,
  runtime: {
    activeProviderId: string;
    activeModel: string;
    providers: Array<{ providerId: string; defaultModel: string }>;
  },
): string {
  if (requestedModel) return requestedModel;
  const provider = runtime.providers.find((item) => item.providerId === providerId);
  const activeModel = providerId === runtime.activeProviderId ? runtime.activeModel?.trim() : undefined;
  return activeModel || provider?.defaultModel || runtime.activeModel;
}

export type { LlmCompletionHost } from "./llm-completion-host.js";

async function completionRuntime(llm: LlmCompletionHost["llmService"], request: ChatCompletionRequest) {
  if (
    request.providerId &&
    !shouldAllowCrossProviderFallback(request) &&
    !readAuthorizedChatProviderFallbacks(request)?.length
  ) {
    const local = llm.getLocalChatRuntime?.(request.providerId);
    if (local) return local;
  }
  const read = () => llm.getRuntimeConfig({ includeKeychainForActiveProvider: true, useCache: true });
  return llm.withPublicCodexStatusSnapshot ? llm.withPublicCodexStatusSnapshot(read) : read();
}

// A regional restriction, policy refusal or unknown 403 must not be routed around.
function backupAccountFailure(error: Error): string | undefined {
  const failure = classifyProviderFailure(error);
  const status = parseParenthesizedHttpStatus(error.message);
  if (/\b(region|restricted|unsupported|policy|not available)\b/i.test(error.message.replace(/[_-]/g, " "))) return;
  if (
    failure === "auth_denial" &&
    (status === 401 || /credential|api[ _-]?key|token expired|authentication/i.test(error.message))
  ) {
    return "A configured backup could not sign in. Trying the next authorized model.";
  }
  if (
    failure === "business_denial" &&
    (status === 402 || /billing|payment|credits?|subscription/i.test(error.message))
  ) {
    return "A configured backup reported a billing problem. Trying the next authorized model.";
  }
}

// Retry after normalizing provider tool-call output into GoatCitadel's expected protocol shape.
const TOOL_PROTOCOL_RETRY_NORMALIZED = 1;
// Retry with minimal provider reasoning metadata to reduce tool-call compatibility friction.
const TOOL_PROTOCOL_RETRY_MINIMAL_THINKING = 2;
const OLLAMA_LOOPBACK_FIRST_CHUNK_TIMEOUT_MS = 270_000;

/** What diagnostics keep of a failure. A provider can quote the private description that an agent is drafted from. */
function describeDiagnosticFailure(error: Error | undefined, { utilityKind }: ModelUsageAttributionContext) {
  return error && utilityKind === "agent_draft"
    ? "The model's own message is left out, because it can quote private text."
    : error?.message;
}

export async function createChatCompletion(
  host: LlmCompletionHost,
  request: ChatCompletionRequest,
  attributionInput: ModelUsageAttributionContext = {},
): Promise<ChatCompletionResponse> {
  const completionStartedAt = Date.now();
  const contextUsageBinding = {
    operationId: attributionInput.operationId?.trim() || `completion:${randomUUID()}`,
    dispatchGeneration: attributionInput.dispatchGeneration?.trim() || randomUUID(),
  };
  const describeFailure = (error: Error | undefined) => describeDiagnosticFailure(error, attributionInput);
  const completionDeadline = createChatCompletionDeadline(request.timeoutMs);
  host.recordDevDiagnostic({
    level: "debug",
    category: "chat",
    event: "chat.completion.start",
    message: "Starting chat completion",
    sessionId: request.memory?.sessionId,
    taskId: request.memory?.taskId,
    providerId: request.providerId,
    modelId: request.model,
    runtimeKind: "model.call",
    runtimeStatus: "started",
    context: {
      messageCount: request.messages.length,
      stream: request.stream ?? false,
    },
  });
  const memoryInput = request.memory;
  const useMemoryContext = shouldUseChatCompletionMemoryContext(host, memoryInput);
  let response: ChatCompletionResponse | undefined;
  const memoryContext = await composeChatCompletionMemoryContext(host, request, memoryInput, attributionInput);
  const memoryContextInsertion = memoryContext?.contextText.trim()
    ? insertMemoryContextMessage(request, memoryContext)
    : undefined;
  const withContext = memoryContextInsertion?.request ?? request;
  const memoryContextPlacement = memoryContextInsertion?.placement;

  const chatHookWorkspaceId = await host.resolveChatCompletionHookWorkspaceId(request);
  const chatHookEntityId = request.memory?.sessionId?.trim() || randomUUID();
  let hookableRequest = withContext;

  await runtimeLifecycleHookDispatcher.runObserveHook(host.hooksService, {
    workspaceId: chatHookWorkspaceId,
    trigger: "before_prompt_build",
    entityType: "chat_completion",
    entityId: chatHookEntityId,
    payload: {
      workspaceId: chatHookWorkspaceId,
      sessionId: memoryInput?.sessionId,
      taskId: memoryInput?.taskId,
      providerId: request.providerId,
      model: request.model,
      messageCount: request.messages.length,
      memoryEnabled: useMemoryContext,
      hasMemoryContext: Boolean(memoryContext),
    },
  });

  const modelSelectHook = await host.hooksService.runInlineHooks<{
    providerId?: string;
    model?: string;
  }>({
    workspaceId: chatHookWorkspaceId,
    trigger: "llm.model.select.before",
    entityType: "chat_completion",
    entityId: chatHookEntityId,
    payload: {
      providerId: hookableRequest.providerId,
      model: hookableRequest.model,
      messageCount: hookableRequest.messages.length,
    },
    parsePatch: (value) => parseLlmModelSelectHookPatch(value as Record<string, unknown>),
    mergePatch: (current, next) => ({
      ...(current ?? {}),
      ...next,
    }),
  });
  if (modelSelectHook.blockedBy) {
    throw new Error(modelSelectHook.blockedBy.reason);
  }
  if (modelSelectHook.patch) {
    hookableRequest = {
      ...hookableRequest,
      ...modelSelectHook.patch,
    };
  }

  const dispatchHook = await host.hooksService.runInlineHooks({
    workspaceId: chatHookWorkspaceId,
    trigger: "gateway.dispatch.before",
    entityType: "chat_completion",
    entityId: chatHookEntityId,
    payload: {
      providerId: hookableRequest.providerId,
      model: hookableRequest.model,
      messageCount: hookableRequest.messages.length,
      metadata: hookableRequest.metadata ?? {},
    },
    parsePatch: () => undefined,
  });
  if (dispatchHook.blockedBy) {
    throw new Error(dispatchHook.blockedBy.reason);
  }

  const llmRequestHook = await host.hooksService.runInlineHooks<{
    providerId?: string;
    model?: string;
    prependMessages?: typeof hookableRequest.messages;
    appendMessages?: typeof hookableRequest.messages;
    tools?: Array<Record<string, unknown>>;
    toolChoice?: string | Record<string, unknown>;
    metadata?: Record<string, unknown>;
  }>({
    workspaceId: chatHookWorkspaceId,
    trigger: "llm.request.before",
    entityType: "chat_completion",
    entityId: chatHookEntityId,
    payload: {
      providerId: hookableRequest.providerId,
      model: hookableRequest.model,
      messages: hookableRequest.messages,
      tools: hookableRequest.tools ?? [],
      toolChoice: hookableRequest.tool_choice,
      metadata: hookableRequest.metadata ?? {},
    },
    parsePatch: (value) => parseLlmRequestHookPatch(value as Record<string, unknown>),
    mergePatch: (current, next) => mergeLlmRequestHookPatch(current, next),
  });
  if (llmRequestHook.blockedBy) {
    throw new Error(llmRequestHook.blockedBy.reason);
  }
  if (llmRequestHook.patch) {
    hookableRequest = applyLlmRequestHookPatch(hookableRequest, llmRequestHook.patch);
  }
  assertRequiredRuntimeTarget(request, hookableRequest);
  await host.persistContextManifestForCompletionRequest({
    request: hookableRequest,
    usageBinding: contextUsageBinding,
    memoryContext,
    memoryContextPlacement,
  });
  recordPreparedPromptDiagnostics(host, hookableRequest, completionStartedAt);
  await runtimeLifecycleHookDispatcher.runObserveHook(host.hooksService, {
    workspaceId: chatHookWorkspaceId,
    trigger: "llm_input",
    entityType: "chat_completion",
    entityId: chatHookEntityId,
    payload: {
      workspaceId: chatHookWorkspaceId,
      sessionId: memoryInput?.sessionId,
      taskId: memoryInput?.taskId,
      providerId: hookableRequest.providerId,
      model: hookableRequest.model,
      messageCount: hookableRequest.messages.length,
      toolCount: hookableRequest.tools?.length ?? 0,
      metadataKeys: Object.keys(hookableRequest.metadata ?? {}),
      stream: false,
    },
  });

  const llmService = host.llmService;
  const runtime = await completionRuntime(llmService, hookableRequest);
  const primaryProviderId = hookableRequest.providerId ?? runtime.activeProviderId;
  const primaryModel = resolvePrimaryCompletionModel(hookableRequest.model, primaryProviderId, runtime);
  const primaryApiStyle = llmService.resolveExecutionApiStyle(primaryProviderId, primaryModel);
  const usageAttribution = createCompletionUsageAttribution({
    input: { ...attributionInput, ...contextUsageBinding },
    defaultCallKind: "chat_initial",
    workspaceId: chatHookWorkspaceId,
    sessionId: memoryInput?.sessionId,
    turnId: memoryInput?.turnId,
    durableRunId: memoryInput?.runId,
    taskId: memoryInput?.taskId,
    requestedProviderId: primaryProviderId,
    requestedModelId: primaryModel,
    requestedReasoningLevel: hookableRequest.reasoning?.effort,
  });
  assertChatProviderFallbackPrimaryRoute(hookableRequest, { providerId: primaryProviderId, model: primaryModel });
  const authorizedFallbacks = readAuthorizedChatProviderFallbacks(hookableRequest);
  const fallbackAttemptLimit = authorizedFallbacks ? 1 : CHAT_COMPLETION_TRANSIENT_RETRY_LIMIT;
  const allowCrossProviderFallback = shouldAllowCrossProviderFallback(hookableRequest);
  const routing: ChatTurnTraceRecord["routing"] = {
    primaryProviderId,
    primaryModel,
    primaryApiStyle,
    effectiveProviderId: primaryProviderId,
    effectiveModel: primaryModel,
    effectiveApiStyle: primaryApiStyle,
    fallbackUsed: false,
  };
  const effectiveRuntimeTarget = () => ({
    providerId: routing.effectiveProviderId ?? primaryProviderId,
    model: routing.effectiveModel ?? primaryModel,
    providers: runtime.providers,
  });
  let lastAttemptTarget = { providerId: primaryProviderId, model: primaryModel };
  const lastAttemptRuntimeTarget = () => ({
    providerId: lastAttemptTarget.providerId,
    model: lastAttemptTarget.model,
    providers: runtime.providers,
  });

  const primaryTarget = { providerId: primaryProviderId, model: primaryModel };
  const retryAttempts = [
    hookableRequest,
    normalizeToolProtocolRetryRequest(hookableRequest, TOOL_PROTOCOL_RETRY_NORMALIZED),
    normalizeToolProtocolRetryRequest(hookableRequest, TOOL_PROTOCOL_RETRY_MINIMAL_THINKING),
  ].map((attempt) => sizeChatAttemptForAnthropicThinking(host, attempt, primaryTarget));
  let lastError: Error | undefined;

  attemptLoop: for (let index = 0; index < retryAttempts.length; index += 1) {
    const attemptRequest = retryAttempts[index]!;
    for (
      let transientRetryIndex = 0;
      transientRetryIndex < CHAT_COMPLETION_TRANSIENT_RETRY_LIMIT;
      transientRetryIndex += 1
    ) {
      lastAttemptTarget = {
        providerId: attemptRequest.providerId ?? primaryProviderId,
        model: attemptRequest.model ?? primaryModel,
      };
      try {
        throwIfChatCompletionRequestAborted(attemptRequest.signal, memoryInput?.turnId);
        const sized = sizeLocalChatAttempt(llmService, attemptRequest, lastAttemptTarget, attributionInput.callKind);
        const attemptTimeoutMs = getRemainingChatCompletionTimeoutMs(completionDeadline, hookableRequest.timeoutMs);
        response = await dispatchAdmittedChatCompletion(
          llmService,
          sized,
          {
            ...sized,
            timeoutMs: attemptTimeoutMs ?? attemptRequest.timeoutMs,
          },
          usageAttribution.next({
            callKind: index === 0 ? undefined : "chat_repair",
            repairIndex: index,
            dispatchedReasoningEffort: attemptRequest.reasoning?.effort,
          }),
        );
        throwIfChatCompletionRequestAborted(attemptRequest.signal, memoryInput?.turnId);
        routing.effectiveProviderId = attemptRequest.providerId ?? primaryProviderId;
        routing.effectiveModel = response.model ?? attemptRequest.model ?? primaryModel;
        routing.effectiveApiStyle = llmService.resolveExecutionApiStyle(
          routing.effectiveProviderId,
          attemptRequest.model ?? primaryModel,
        );
        if (index > 0) {
          routing.fallbackUsed = true;
          routing.fallbackProviderId = routing.effectiveProviderId;
          routing.fallbackModel = routing.effectiveModel;
          routing.fallbackApiStyle = routing.effectiveApiStyle;
          // Level 1 normalizes tool protocol details; level 2 also strips thinking metadata for stricter parsers.
          routing.fallbackReason =
            index === TOOL_PROTOCOL_RETRY_NORMALIZED
              ? "provider compatibility retry (normalized tool protocol)"
              : "provider compatibility retry (minimal thinking metadata)";
        }
        break attemptLoop;
      } catch (error) {
        lastError =
          resolveChatCompletionRequestAbortError(attemptRequest.signal, memoryInput?.turnId) ??
          normalizeChatCompletionAttemptError(error, hookableRequest.timeoutMs);
        host.recordDevDiagnostic({
          level: "warn",
          category: "chat",
          event: "chat.completion.attempt_failed",
          message: "Chat completion attempt failed",
          sessionId: request.memory?.sessionId,
          taskId: request.memory?.taskId,
          providerId: attemptRequest.providerId ?? primaryProviderId,
          modelId: attemptRequest.model ?? primaryModel,
          durationMs: Date.now() - completionStartedAt,
          runtimeKind: "model.call",
          runtimeStatus: "degraded",
          runtimeError: {
            name: lastError.name,
            message: describeFailure(lastError) ?? "",
            retryable: shouldRetryTransientProviderError(lastError) || shouldRetryToolProtocolError(lastError),
          },
          context: {
            error: describeFailure(lastError),
            retryIndex: index,
            transientRetryIndex,
            remainingBudgetMs: getRemainingChatCompletionBudgetMs(completionDeadline),
            emittedOutput: false,
            failureClass: classifyProviderFailure(lastError),
            wardReasonCode: readCitadelWardDispatchReason(lastError),
            sessionId: memoryInput?.sessionId,
            turnId: memoryInput?.turnId,
            durableRunId: memoryInput?.runId,
          },
        });

        if (isAuthoritativeChatDispatchError(lastError)) {
          break attemptLoop;
        }

        if (
          transientRetryIndex < CHAT_COMPLETION_TRANSIENT_RETRY_LIMIT - 1 &&
          shouldRetryTransientProviderError(lastError)
        ) {
          if (
            await delayChatCompletionRetry(
              completionDeadline,
              hookableRequest.timeoutMs,
              transientRetryIndex,
              attemptRequest.signal,
              { retryAfterMs: readRetryAfterMs(lastError) },
            )
          ) {
            continue;
          }
          lastError = resolveChatCompletionRequestAbortError(attemptRequest.signal, memoryInput?.turnId) ?? lastError;
          break attemptLoop;
        }
        if (index < retryAttempts.length - 1 && shouldRetryToolProtocolError(lastError)) {
          if (
            await delayChatCompletionRetry(completionDeadline, hookableRequest.timeoutMs, index, attemptRequest.signal)
          ) {
            continue attemptLoop;
          }
          lastError = resolveChatCompletionRequestAbortError(attemptRequest.signal, memoryInput?.turnId) ?? lastError;
        }
        break attemptLoop;
      }
    }
  }

  lastError = resolveChatCompletionRequestAbortError(hookableRequest.signal, memoryInput?.turnId) ?? lastError;
  if (!response && allowCrossProviderFallback && (!lastError || shouldAttemptCrossProviderFallback(lastError))) {
    const fallbackRequiresToolProtocolNormalization = Boolean(lastError && shouldRetryToolProtocolError(lastError));
    const fallbacks = await filterWardAdmittedFallbackTargets(
      host,
      {
        workspaceId: chatHookWorkspaceId,
        sessionId: memoryInput?.sessionId,
        callKind: "chat_fallback",
        wardActions: attributionInput.wardActions,
      },
      filterCrossProviderFallbackTargets(
        authorizedFallbacks ?? host.resolveFallbackTargets(runtime, primaryProviderId, primaryModel),
        primaryProviderId,
        authorizedFallbacks ? primaryModel : undefined,
      ),
    );
    fallbackLoop: for (const [fallbackOrdinal, fallback] of fallbacks.entries()) {
      const fallbackIndex = (authorizedFallbacks?.indexOf(fallback) ?? fallbackOrdinal) + 1;
      if (
        !(await delayChatCompletionRetry(
          completionDeadline,
          hookableRequest.timeoutMs,
          fallbackOrdinal,
          hookableRequest.signal,
        ))
      ) {
        lastError = resolveChatCompletionRequestAbortError(hookableRequest.signal, memoryInput?.turnId) ?? lastError;
        break;
      }
      for (let transientRetryIndex = 0; transientRetryIndex < fallbackAttemptLimit; transientRetryIndex += 1) {
        const cooldown =
          authorizedFallbacks && memoryInput?.sessionId
            ? reserveChatProviderFallbackAttempt(host.llmService, memoryInput.sessionId, fallback)
            : null;
        if (cooldown === undefined) continue fallbackLoop;
        const previousAttemptTarget = lastAttemptTarget;
        try {
          throwIfChatCompletionRequestAborted(hookableRequest.signal, memoryInput?.turnId);
          const fallbackRequest = fallbackRequiresToolProtocolNormalization
            ? normalizeToolProtocolRetryRequest(hookableRequest, TOOL_PROTOCOL_RETRY_MINIMAL_THINKING)
            : hookableRequest;
          // Sized the same way fallback admission sized its admitted cap for this target.
          const sized = sizeChatAttemptForAnthropicThinking(
            host,
            { ...fallbackRequest, providerId: fallback.providerId, model: fallback.model },
            fallback,
          );
          const dispatchRequest = sizeLocalChatAttempt(
            llmService,
            sized,
            fallback,
            attributionInput.callKind,
            "fallback",
          );
          const guard = await prepareCurrentChatProviderFallbackDispatch(host, hookableRequest, dispatchRequest);
          throwIfChatCompletionRequestAborted(hookableRequest.signal, memoryInput?.turnId);
          dispatchRequest.timeoutMs = getRemainingChatCompletionTimeoutMs(
            completionDeadline,
            hookableRequest.timeoutMs,
          );
          lastAttemptTarget = { providerId: fallback.providerId, model: fallback.model };
          response = await dispatchAdmittedChatCompletion(
            llmService,
            dispatchRequest,
            dispatchRequest,
            usageAttribution.next({
              callKind: "chat_fallback",
              fallbackIndex,
              repairIndex: fallbackRequiresToolProtocolNormalization ? TOOL_PROTOCOL_RETRY_MINIMAL_THINKING : 0,
              dispatchedReasoningEffort: fallbackRequest.reasoning?.effort,
            }),
            guard && cooldown ? cooldown.trackDispatch(guard) : guard,
          );
          throwIfChatCompletionRequestAborted(hookableRequest.signal, memoryInput?.turnId);
          cooldown?.settle("success");
          host.recordDevDiagnostic({
            level: "info",
            category: "chat",
            event: "chat.completion.fallback_applied",
            message: "Applied backup model fallback",
            sessionId: request.memory?.sessionId,
            taskId: request.memory?.taskId,
            providerId: fallback.providerId,
            modelId: fallback.model,
            durationMs: Date.now() - completionStartedAt,
            runtimeKind: "model.call",
            runtimeStatus: "degraded",
            context: {
              reason: describeFailure(lastError),
            },
          });
          routing.fallbackUsed = true;
          routing.fallbackProviderId = fallback.providerId;
          routing.fallbackModel = response.model ?? fallback.model;
          routing.fallbackApiStyle = llmService.resolveExecutionApiStyle(fallback.providerId, fallback.model);
          routing.fallbackReason ??= `primary failed (${lastError?.message ?? "unknown error"})`;
          routing.effectiveProviderId = fallback.providerId;
          routing.effectiveModel = routing.fallbackModel;
          routing.effectiveApiStyle = routing.fallbackApiStyle;
          break;
        } catch (error) {
          if (
            !hookableRequest.signal?.aborted &&
            (error instanceof ChatProviderFallbackCooldownSkip || error instanceof ChatProviderFallbackTargetSkip)
          ) {
            lastAttemptTarget = previousAttemptTarget;
            continue fallbackLoop;
          }
          lastError =
            resolveChatCompletionRequestAbortError(hookableRequest.signal, memoryInput?.turnId) ??
            normalizeChatCompletionAttemptError(error, hookableRequest.timeoutMs);
          if (cooldown && classifyProviderFailure(lastError) === "rate_limited") cooldown.settle("rate_limited");
          if (isAuthoritativeChatDispatchError(lastError)) {
            break fallbackLoop;
          }
          // Only the admitted, pre-output backup chain can advance on account failures.
          if (!shouldAttemptCrossProviderFallback(lastError)) {
            const reason = authorizedFallbacks ? backupAccountFailure(lastError) : undefined;
            if (reason && fallbackOrdinal + 1 < fallbacks.length) {
              routing.fallbackReason = reason;
              continue fallbackLoop;
            }
            break fallbackLoop;
          }
          if (transientRetryIndex < fallbackAttemptLimit - 1 && shouldRetryTransientProviderError(lastError)) {
            if (
              await delayChatCompletionRetry(
                completionDeadline,
                hookableRequest.timeoutMs,
                transientRetryIndex,
                hookableRequest.signal,
                { retryAfterMs: readRetryAfterMs(lastError) },
              )
            ) {
              continue;
            }
            lastError =
              resolveChatCompletionRequestAbortError(hookableRequest.signal, memoryInput?.turnId) ?? lastError;
            break fallbackLoop;
          }
          break;
        } finally {
          cooldown?.settle("other");
        }
      }
      if (response) {
        break;
      }
    }
  }

  if (!response) {
    const completedAt = Date.now();
    const finalError =
      lastError && shouldReportProviderRetryCooldownExhausted(lastError)
        ? buildProviderRetryCooldownExhaustedError(lastError, lastAttemptTarget)
        : lastError;
    host.recordDevDiagnostic({
      level: "error",
      category: "chat",
      event: "chat.completion.failed",
      message: "Chat completion failed",
      sessionId: request.memory?.sessionId,
      taskId: request.memory?.taskId,
      providerId: lastAttemptTarget.providerId,
      modelId: lastAttemptTarget.model,
      durationMs: Date.now() - completionStartedAt,
      runtimeKind: "model.call",
      runtimeStatus: "failed",
      runtimeError: finalError
        ? {
            name: finalError.name,
            message: describeFailure(finalError) ?? "",
            retryable: false,
          }
        : undefined,
      context: {
        error: describeFailure(finalError),
        retryCooldownExhausted: Boolean(lastError && finalError !== lastError),
        remainingBudgetMs: getRemainingChatCompletionBudgetMs(completionDeadline),
        emittedOutput: false,
        failureClass: finalError ? classifyProviderFailure(finalError) : "unknown",
        wardReasonCode: readCitadelWardDispatchReason(finalError),
        sessionId: memoryInput?.sessionId,
        turnId: memoryInput?.turnId,
        durableRunId: memoryInput?.runId,
      },
    });
    recordFailedChatRuntime(
      host,
      request,
      lastAttemptRuntimeTarget(),
      completionStartedAt,
      completedAt,
      describeFailure(finalError),
    );
    throw attachChatCompletionFailureContext(finalError ?? new Error("chat completion failed"), {
      deadlineAtMs: completionDeadline,
      emittedOutput: false,
    });
  }
  const completionCompletedAt = Date.now();
  host.recordDevDiagnostic({
    level: "info",
    category: "chat",
    event: "chat.completion.complete",
    message: "Chat completion completed",
    sessionId: request.memory?.sessionId,
    taskId: request.memory?.taskId,
    providerId: routing.effectiveProviderId ?? primaryProviderId,
    modelId: routing.effectiveModel ?? primaryModel,
    durationMs: Date.now() - completionStartedAt,
    runtimeKind: "model.call",
    runtimeStatus: "completed",
    context: {
      fallbackUsed: routing.fallbackUsed,
    },
  });
  recordCompletedChatRuntime(
    host,
    request,
    effectiveRuntimeTarget(),
    response,
    completionStartedAt,
    completionCompletedAt,
  );

  // transform_llm_output runs before publishRealtime/after-hooks so downstream observers see
  // the post-transform content. Hook llm_output (observe-only) for the raw provider response.
  await applyNonStreamingTransformLlmOutput({
    hooksService: host.hooksService,
    workspaceId: chatHookWorkspaceId,
    entityId: chatHookEntityId,
    providerId: routing.effectiveProviderId ?? primaryProviderId,
    model: routing.effectiveModel ?? primaryModel,
    response,
  });

  await host.publishRealtime("system", "llm", {
    type: "chat_completion",
    providerId: routing.effectiveProviderId ?? primaryProviderId,
    model: routing.effectiveModel ?? primaryModel,
    messageCount: request.messages.length,
    stream: request.stream ?? false,
    memoryContextId: memoryContext?.contextId,
    memoryQmdStatus: memoryContext?.quality.status,
    fallbackUsed: routing.fallbackUsed,
    fallbackProviderId: routing.fallbackProviderId,
    fallbackModel: routing.fallbackModel,
    fallbackReason: routing.fallbackReason,
  });

  if (memoryContext) {
    response.memoryContext = {
      contextId: memoryContext.contextId,
      cacheHit: memoryContext.quality.status === "cache_hit",
      originalTokenEstimate: memoryContext.originalTokenEstimate,
      distilledTokenEstimate: memoryContext.distilledTokenEstimate,
      savingsPercent: calculateSavings(memoryContext.originalTokenEstimate, memoryContext.distilledTokenEstimate),
      citationsCount: memoryContext.citations.length,
    };
  }
  response.routing = routing;
  await runtimeLifecycleHookDispatcher.enqueueObserveHook(host.hooksService, {
    workspaceId: chatHookWorkspaceId,
    trigger: "llm_output",
    entityType: "chat_completion",
    entityId: chatHookEntityId,
    payload: {
      workspaceId: chatHookWorkspaceId,
      sessionId: memoryInput?.sessionId,
      taskId: memoryInput?.taskId,
      providerId: hookableRequest.providerId,
      model: hookableRequest.model,
      effectiveProviderId: routing.effectiveProviderId ?? primaryProviderId,
      effectiveModel: routing.effectiveModel ?? primaryModel,
      fallbackUsed: routing.fallbackUsed ?? false,
      stream: false,
      messageCount: hookableRequest.messages.length,
    },
  });
  await host.hooksService.enqueueAfterHooks({
    workspaceId: chatHookWorkspaceId,
    trigger: "llm.response.after",
    entityType: "chat_completion",
    entityId: chatHookEntityId,
    payload: {
      providerId: routing.effectiveProviderId ?? primaryProviderId,
      model: routing.effectiveModel ?? primaryModel,
      request: {
        providerId: hookableRequest.providerId,
        model: hookableRequest.model,
        metadata: hookableRequest.metadata ?? {},
        messageCount: hookableRequest.messages.length,
      },
      response,
    },
  });
  return response;
}

export async function* createChatCompletionStream(
  host: LlmCompletionHost,
  request: ChatCompletionRequest,
  attributionInput: ModelUsageAttributionContext = {},
): AsyncGenerator<Record<string, unknown>> {
  const completionStartedAt = Date.now();
  const contextUsageBinding = {
    operationId: attributionInput.operationId?.trim() || `completion:${randomUUID()}`,
    dispatchGeneration: attributionInput.dispatchGeneration?.trim() || randomUUID(),
  };
  const completionDeadline = createChatCompletionDeadline(request.timeoutMs);
  const idleWatchdogDisabled = host.config.assistant.features?.streamIdleWatchdogV1Disabled === true;
  const configuredIdleTimeoutMs = host.config.assistant.streamIdleTimeoutMs;
  const idleTimeoutMs = resolveStreamIdleTimeoutMs(configuredIdleTimeoutMs);
  const chatHookWorkspaceId = await host.resolveChatCompletionHookWorkspaceId(request);
  const chatHookEntityId = request.memory?.sessionId?.trim() || randomUUID();
  const memoryInput = request.memory;
  const useMemoryContext = shouldUseChatCompletionMemoryContext(host, memoryInput);
  // The time limit of an open-ended reply ends with its first output. The watchdog, which has to be on, holds both.
  const openEnded = !idleWatchdogDisabled && isOpenEndedReply(request);
  host.recordDevDiagnostic({
    level: "debug",
    category: "chat",
    event: "chat.completion_stream.start",
    message: "Preparing chat completion stream context and hooks",
    sessionId: memoryInput?.sessionId,
    taskId: memoryInput?.taskId,
    providerId: request.providerId,
    modelId: request.model,
    runtimeKind: "model.call",
    runtimeStatus: "started",
    context: {
      timingBoundary: "preparation_start",
      messageCount: request.messages.length,
      stream: true,
      idleWatchdogDisabled,
      idleTimeoutMs,
    },
  });
  const startProviderAttempt = createLlmStreamAttemptObserver(host, {
    completionStartedAt,
    sessionId: memoryInput?.sessionId,
    taskId: memoryInput?.taskId,
  });
  const memoryContext = await composeChatCompletionMemoryContext(host, request, memoryInput, attributionInput);
  const memoryContextInsertion = memoryContext?.contextText.trim()
    ? insertMemoryContextMessage(request, memoryContext)
    : undefined;
  const withContext = memoryContextInsertion?.request ?? request;
  const memoryContextPlacement = memoryContextInsertion?.placement;
  await runtimeLifecycleHookDispatcher.runObserveHook(host.hooksService, {
    workspaceId: chatHookWorkspaceId,
    trigger: "before_prompt_build",
    entityType: "chat_completion",
    entityId: chatHookEntityId,
    payload: {
      workspaceId: chatHookWorkspaceId,
      sessionId: memoryInput?.sessionId,
      taskId: memoryInput?.taskId,
      providerId: request.providerId,
      model: request.model,
      messageCount: request.messages.length,
      memoryEnabled: useMemoryContext,
      hasMemoryContext: Boolean(memoryContext),
    },
  });
  const dispatchHook = await host.hooksService.runInlineHooks({
    workspaceId: chatHookWorkspaceId,
    trigger: "gateway.dispatch.before",
    entityType: "chat_completion",
    entityId: chatHookEntityId,
    payload: {
      providerId: withContext.providerId,
      model: withContext.model,
      messageCount: withContext.messages.length,
      metadata: withContext.metadata ?? {},
    },
    parsePatch: () => undefined,
  });
  if (dispatchHook.blockedBy) {
    throw new Error(dispatchHook.blockedBy.reason);
  }
  await host.persistContextManifestForCompletionRequest({
    request: withContext,
    usageBinding: contextUsageBinding,
    memoryContext,
    memoryContextPlacement,
  });
  recordPreparedPromptDiagnostics(host, withContext, completionStartedAt);
  await runtimeLifecycleHookDispatcher.runObserveHook(host.hooksService, {
    workspaceId: chatHookWorkspaceId,
    trigger: "llm_input",
    entityType: "chat_completion",
    entityId: chatHookEntityId,
    payload: {
      workspaceId: chatHookWorkspaceId,
      sessionId: memoryInput?.sessionId,
      taskId: memoryInput?.taskId,
      providerId: withContext.providerId,
      model: withContext.model,
      messageCount: withContext.messages.length,
      toolCount: withContext.tools?.length ?? 0,
      metadataKeys: Object.keys(withContext.metadata ?? {}),
      stream: true,
    },
  });

  const llmService = host.llmService;
  const runtime = await completionRuntime(llmService, withContext);
  assertRequiredRuntimeTarget(request, withContext);
  const primaryProviderId = withContext.providerId ?? runtime.activeProviderId;
  const primaryProvider = runtime.providers.find((item) => item.providerId === primaryProviderId);
  const primaryModel = resolvePrimaryCompletionModel(withContext.model, primaryProviderId, runtime);
  const allowLocalPrefill =
    openEnded &&
    configuredIdleTimeoutMs === undefined &&
    primaryProviderId === "llamacpp" &&
    isLoopbackUrl(primaryProvider?.baseUrl);
  const allowLoopbackOllamaStartup =
    configuredIdleTimeoutMs === undefined && primaryProviderId === "ollama" && isLoopbackUrl(primaryProvider?.baseUrl);
  const primaryApiStyle = llmService.resolveExecutionApiStyle(primaryProviderId, primaryModel);
  const usageAttribution = createCompletionUsageAttribution({
    input: { ...attributionInput, ...contextUsageBinding },
    defaultCallKind: "chat_initial",
    workspaceId: chatHookWorkspaceId,
    sessionId: memoryInput?.sessionId,
    turnId: memoryInput?.turnId,
    durableRunId: memoryInput?.runId,
    taskId: memoryInput?.taskId,
    requestedProviderId: primaryProviderId,
    requestedModelId: primaryModel,
    requestedReasoningLevel: withContext.reasoning?.effort,
  });
  assertChatProviderFallbackPrimaryRoute(withContext, { providerId: primaryProviderId, model: primaryModel });
  const authorizedFallbacks = readAuthorizedChatProviderFallbacks(withContext);
  const fallbackAttemptLimit = authorizedFallbacks ? 1 : CHAT_COMPLETION_TRANSIENT_RETRY_LIMIT;
  const allowCrossProviderFallback = shouldAllowCrossProviderFallback(withContext);
  const routing: ChatTurnTraceRecord["routing"] = {
    primaryProviderId,
    primaryModel,
    primaryApiStyle,
    effectiveProviderId: primaryProviderId,
    effectiveModel: primaryModel,
    effectiveApiStyle: primaryApiStyle,
    fallbackUsed: false,
  };
  const effectiveRuntimeTarget = () => ({
    providerId: routing.effectiveProviderId ?? primaryProviderId,
    model: routing.effectiveModel ?? primaryModel,
    providers: runtime.providers,
  });
  let lastAttemptTarget = { providerId: primaryProviderId, model: primaryModel };
  const lastAttemptRuntimeTarget = () => ({
    providerId: lastAttemptTarget.providerId,
    model: lastAttemptTarget.model,
    providers: runtime.providers,
  });

  const shouldBufferForTransform = await host.hooksService.hasMutateHook(chatHookWorkspaceId, "transform_llm_output");
  const bufferedChunks: Array<Record<string, unknown>> = [];
  const telemetryChunks: Array<Record<string, unknown>> = [];
  const canonicalUsageEventIds = new Set<string>();
  const primaryTarget = { providerId: primaryProviderId, model: primaryModel };
  const retryAttempts = [
    withContext,
    normalizeToolProtocolRetryRequest(withContext, TOOL_PROTOCOL_RETRY_NORMALIZED),
    normalizeToolProtocolRetryRequest(withContext, TOOL_PROTOCOL_RETRY_MINIMAL_THINKING),
  ].map((attempt) => sizeChatAttemptForAnthropicThinking(host, attempt, primaryTarget));
  let streamed = false;
  let streamFailedAfterEmit = false;
  let lastError: Error | undefined;

  attemptLoop: for (let index = 0; index < retryAttempts.length; index += 1) {
    const attemptRequest = retryAttempts[index]!;
    for (
      let transientRetryIndex = 0;
      transientRetryIndex < CHAT_COMPLETION_TRANSIENT_RETRY_LIMIT;
      transientRetryIndex += 1
    ) {
      let attemptStreamed = false;
      lastAttemptTarget = {
        providerId: attemptRequest.providerId ?? primaryProviderId,
        model: attemptRequest.model ?? primaryModel,
      };
      try {
        throwIfChatCompletionRequestAborted(attemptRequest.signal, memoryInput?.turnId);
        const sized = sizeLocalChatAttempt(llmService, attemptRequest, lastAttemptTarget, attributionInput.callKind);
        const attemptTimeoutMs = getRemainingChatCompletionTimeoutMs(completionDeadline, withContext.timeoutMs);
        // Round-3 idle watchdog: a hung provider read becomes an in-band
        // stream failure (abort + throw) instead of an indefinite spinner —
        // the existing attempt/salvage handling below does the rest.
        const idleAbort = new AbortController();
        const attemptSignal = idleWatchdogDisabled
          ? attemptRequest.signal
          : attemptRequest.signal
            ? AbortSignal.any([attemptRequest.signal, idleAbort.signal])
            : idleAbort.signal;
        const recordFirstChunk = startProviderAttempt(lastAttemptTarget.providerId, lastAttemptTarget.model, false);
        const providerStream = streamAdmittedChatCompletion(
          llmService,
          sized,
          {
            ...sized,
            stream: true,
            timeoutMs: openEnded ? OPEN_ENDED_TRANSPORT_TIMEOUT_MS : (attemptTimeoutMs ?? attemptRequest.timeoutMs),
            signal: attemptSignal,
          },
          usageAttribution.next({
            callKind: index === 0 ? undefined : "chat_repair",
            repairIndex: index,
            dispatchedReasoningEffort: attemptRequest.reasoning?.effort,
          }),
        );
        const attemptStream = idleWatchdogDisabled
          ? providerStream
          : withStreamIdleWatchdog(providerStream, {
              idleTimeoutMs,
              // The first request can spend minutes loading a local model before it emits anything.
              // Keep the absolute request deadline and the normal idle bound after the first chunk.
              ...(allowLocalPrefill && index === 0 && transientRetryIndex === 0 && attemptTimeoutMs !== undefined
                ? { firstChunkTimeoutMs: Math.min(attemptTimeoutMs, 480_000) }
                : allowLoopbackOllamaStartup && index === 0 && transientRetryIndex === 0
                  ? {
                      firstChunkTimeoutMs: Math.min(
                        attemptTimeoutMs ?? Infinity,
                        OLLAMA_LOOPBACK_FIRST_CHUNK_TIMEOUT_MS,
                      ),
                    }
                  : openEnded
                    ? { firstChunkTimeoutMs: Math.min(attemptTimeoutMs ?? Infinity, idleTimeoutMs) }
                    : {}),
              abort: (timeoutMs) => idleAbort.abort(new StreamIdleTimeoutError(timeoutMs)),
              onTrip: (elapsedMs) => {
                host.recordDevDiagnostic({
                  level: "warn",
                  category: "chat",
                  event: "chat.completion_stream.idle_watchdog_tripped",
                  message: "Provider stream idle watchdog tripped; aborting the attempt",
                  sessionId: memoryInput?.sessionId,
                  taskId: memoryInput?.taskId,
                  providerId: attemptRequest.providerId ?? primaryProviderId,
                  modelId: attemptRequest.model ?? primaryModel,
                  runtimeKind: "model.call",
                  runtimeStatus: "degraded",
                  context: { idleTimeoutMs: elapsedMs, emittedOutput: attemptStreamed },
                });
              },
            });
        let returnedModel: string | undefined;
        for await (const chunk of attemptStream) {
          throwIfChatCompletionRequestAborted(attemptRequest.signal, memoryInput?.turnId);
          // The stall watchdog has seen it. It is no output, so a retry or a backup model is still possible.
          if (isProgressOnlyFrame(chunk)) continue;
          recordFirstChunk(chunk);
          attemptStreamed = true;
          streamed = true;
          returnedModel = readReturnedStreamModel(chunk) ?? returnedModel;
          appendTelemetryChunk(telemetryChunks, chunk);
          collectCanonicalUsageEventIds(canonicalUsageEventIds, chunk);
          if (shouldBufferForTransform) {
            bufferedChunks.push(chunk);
          } else {
            yield chunk;
          }
        }
        throwIfChatCompletionRequestAborted(attemptRequest.signal, memoryInput?.turnId);
        routing.effectiveProviderId = attemptRequest.providerId ?? primaryProviderId;
        routing.effectiveModel = returnedModel ?? attemptRequest.model ?? primaryModel;
        routing.effectiveApiStyle = llmService.resolveExecutionApiStyle(
          routing.effectiveProviderId,
          attemptRequest.model ?? primaryModel,
        );
        if (index > 0) {
          routing.fallbackUsed = true;
          routing.fallbackProviderId = routing.effectiveProviderId;
          routing.fallbackModel = routing.effectiveModel;
          routing.fallbackApiStyle = routing.effectiveApiStyle;
          // Level 1 normalizes tool protocol details; level 2 also strips thinking metadata for stricter parsers.
          routing.fallbackReason =
            index === TOOL_PROTOCOL_RETRY_NORMALIZED
              ? "provider compatibility retry (normalized tool protocol)"
              : "provider compatibility retry (minimal thinking metadata)";
        }
        break attemptLoop;
      } catch (error) {
        lastError =
          resolveChatCompletionRequestAbortError(attemptRequest.signal, memoryInput?.turnId) ??
          normalizeChatCompletionAttemptError(error, withContext.timeoutMs);
        host.recordDevDiagnostic({
          level: "warn",
          category: "chat",
          event: "chat.completion_stream.attempt_failed",
          message: "Chat completion stream attempt failed",
          sessionId: memoryInput?.sessionId,
          taskId: memoryInput?.taskId,
          providerId: attemptRequest.providerId ?? primaryProviderId,
          modelId: attemptRequest.model ?? primaryModel,
          durationMs: Date.now() - completionStartedAt,
          runtimeKind: "model.call",
          runtimeStatus: "degraded",
          runtimeError: {
            name: lastError.name,
            message: lastError.message,
            retryable: shouldRetryTransientProviderError(lastError) || shouldRetryToolProtocolError(lastError),
          },
          context: {
            error: lastError.message,
            retryIndex: index,
            transientRetryIndex,
            emittedOutput: attemptStreamed,
            remainingBudgetMs: getRemainingChatCompletionBudgetMs(completionDeadline),
            failureClass: classifyProviderFailure(lastError),
            wardReasonCode: readCitadelWardDispatchReason(lastError),
            sessionId: memoryInput?.sessionId,
            turnId: memoryInput?.turnId,
            durableRunId: memoryInput?.runId,
          },
        });
        if (isAuthoritativeChatDispatchError(lastError)) {
          if (attemptStreamed) streamFailedAfterEmit = true;
          break attemptLoop;
        }
        if (attemptStreamed) {
          streamFailedAfterEmit = true;
          break attemptLoop;
        }
        if (
          transientRetryIndex < CHAT_COMPLETION_TRANSIENT_RETRY_LIMIT - 1 &&
          shouldRetryTransientProviderError(lastError)
        ) {
          if (
            await delayChatCompletionRetry(
              completionDeadline,
              withContext.timeoutMs,
              transientRetryIndex,
              attemptRequest.signal,
              { retryAfterMs: readRetryAfterMs(lastError) },
            )
          ) {
            continue;
          }
          lastError = resolveChatCompletionRequestAbortError(attemptRequest.signal, memoryInput?.turnId) ?? lastError;
          break attemptLoop;
        }
        if (index < retryAttempts.length - 1 && shouldRetryToolProtocolError(lastError)) {
          if (await delayChatCompletionRetry(completionDeadline, withContext.timeoutMs, index, attemptRequest.signal)) {
            continue attemptLoop;
          }
          lastError = resolveChatCompletionRequestAbortError(attemptRequest.signal, memoryInput?.turnId) ?? lastError;
        }
        break attemptLoop;
      }
    }
  }

  lastError = resolveChatCompletionRequestAbortError(withContext.signal, memoryInput?.turnId) ?? lastError;

  if (streamFailedAfterEmit) {
    const completedAt = Date.now();
    host.recordDevDiagnostic({
      level: "error",
      category: "chat",
      event: "chat.completion_stream.failed_after_emit",
      message: "Chat completion stream failed after emitting output",
      sessionId: memoryInput?.sessionId,
      taskId: memoryInput?.taskId,
      providerId: lastAttemptTarget.providerId,
      modelId: lastAttemptTarget.model,
      durationMs: Date.now() - completionStartedAt,
      runtimeKind: "model.call",
      runtimeStatus: "failed",
      runtimeError: lastError
        ? {
            name: lastError.name,
            message: lastError.message,
            retryable: false,
          }
        : undefined,
      context: {
        remainingBudgetMs: getRemainingChatCompletionBudgetMs(completionDeadline),
        emittedOutput: true,
        failureClass: lastError ? classifyProviderFailure(lastError) : "unknown",
        wardReasonCode: readCitadelWardDispatchReason(lastError),
        sessionId: memoryInput?.sessionId,
        turnId: memoryInput?.turnId,
        durableRunId: memoryInput?.runId,
      },
    });
    recordStreamRuntime(
      host,
      memoryInput,
      lastAttemptRuntimeTarget(),
      telemetryChunks,
      completionStartedAt,
      completedAt,
      "partial",
      lastError?.message,
    );
    throw attachChatCompletionFailureContext(
      lastError ?? new Error("chat completion stream failed after emitting output"),
      {
        deadlineAtMs: completionDeadline,
        emittedOutput: true,
      },
    );
  }

  if (!streamed && allowCrossProviderFallback && (!lastError || shouldAttemptCrossProviderFallback(lastError))) {
    const fallbackRequiresToolProtocolNormalization = Boolean(lastError && shouldRetryToolProtocolError(lastError));
    const fallbacks = await filterWardAdmittedFallbackTargets(
      host,
      {
        workspaceId: chatHookWorkspaceId,
        sessionId: memoryInput?.sessionId,
        callKind: "chat_fallback",
        wardActions: attributionInput.wardActions,
      },
      filterCrossProviderFallbackTargets(
        authorizedFallbacks ?? host.resolveFallbackTargets(runtime, primaryProviderId, primaryModel),
        primaryProviderId,
        authorizedFallbacks ? primaryModel : undefined,
      ),
    );
    fallbackLoop: for (const [fallbackOrdinal, fallback] of fallbacks.entries()) {
      const fallbackIndex = (authorizedFallbacks?.indexOf(fallback) ?? fallbackOrdinal) + 1;
      if (
        !(await delayChatCompletionRetry(
          completionDeadline,
          withContext.timeoutMs,
          fallbackOrdinal,
          withContext.signal,
        ))
      ) {
        lastError = resolveChatCompletionRequestAbortError(withContext.signal, memoryInput?.turnId) ?? lastError;
        break;
      }
      for (let transientRetryIndex = 0; transientRetryIndex < fallbackAttemptLimit; transientRetryIndex += 1) {
        const cooldown =
          authorizedFallbacks && memoryInput?.sessionId
            ? reserveChatProviderFallbackAttempt(llmService, memoryInput.sessionId, fallback)
            : null;
        if (cooldown === undefined) continue fallbackLoop;
        const previousAttemptTarget = lastAttemptTarget;
        let attemptStreamed = false;
        try {
          throwIfChatCompletionRequestAborted(withContext.signal, memoryInput?.turnId);
          const fallbackRetryRequest = fallbackRequiresToolProtocolNormalization
            ? normalizeToolProtocolRetryRequest(withContext, TOOL_PROTOCOL_RETRY_MINIMAL_THINKING)
            : withContext;
          // Sized the same way fallback admission sized its admitted cap for this target.
          const sized = sizeChatAttemptForAnthropicThinking(
            host,
            { ...fallbackRetryRequest, providerId: fallback.providerId, model: fallback.model },
            fallback,
          );
          const dispatchRequest = sizeLocalChatAttempt(
            llmService,
            sized,
            fallback,
            attributionInput.callKind,
            "fallback",
          );
          const guard = await prepareCurrentChatProviderFallbackDispatch(host, withContext, dispatchRequest);
          throwIfChatCompletionRequestAborted(withContext.signal, memoryInput?.turnId);
          const attemptTimeoutMs = getRemainingChatCompletionTimeoutMs(completionDeadline, withContext.timeoutMs);
          lastAttemptTarget = { providerId: fallback.providerId, model: fallback.model };
          const idleAbort = new AbortController();
          const fallbackSignal = idleWatchdogDisabled
            ? fallbackRetryRequest.signal
            : fallbackRetryRequest.signal
              ? AbortSignal.any([fallbackRetryRequest.signal, idleAbort.signal])
              : idleAbort.signal;
          const recordFirstChunk = startProviderAttempt(fallback.providerId, fallback.model, true);
          const fallbackProviderStream = streamAdmittedChatCompletion(
            llmService,
            dispatchRequest,
            {
              ...dispatchRequest,
              stream: true,
              timeoutMs: openEnded ? OPEN_ENDED_TRANSPORT_TIMEOUT_MS : (attemptTimeoutMs ?? withContext.timeoutMs),
              signal: fallbackSignal,
            },
            usageAttribution.next({
              callKind: "chat_fallback",
              fallbackIndex,
              repairIndex: fallbackRequiresToolProtocolNormalization ? TOOL_PROTOCOL_RETRY_MINIMAL_THINKING : 0,
              dispatchedReasoningEffort: fallbackRetryRequest.reasoning?.effort,
            }),
            guard && cooldown ? cooldown.trackDispatch(guard) : guard,
          );
          const fallbackStream = idleWatchdogDisabled
            ? fallbackProviderStream
            : withStreamIdleWatchdog(fallbackProviderStream, {
                idleTimeoutMs,
                ...(openEnded ? { firstChunkTimeoutMs: Math.min(attemptTimeoutMs ?? Infinity, idleTimeoutMs) } : {}),
                abort: (timeoutMs) => idleAbort.abort(new StreamIdleTimeoutError(timeoutMs)),
                onTrip: (elapsedMs) => {
                  host.recordDevDiagnostic({
                    level: "warn",
                    category: "chat",
                    event: "chat.completion_stream.idle_watchdog_tripped",
                    message: "Fallback provider stream idle watchdog tripped; aborting the attempt",
                    sessionId: memoryInput?.sessionId,
                    taskId: memoryInput?.taskId,
                    providerId: fallback.providerId,
                    modelId: fallback.model,
                    runtimeKind: "model.call",
                    runtimeStatus: "degraded",
                    context: { idleTimeoutMs: elapsedMs, emittedOutput: attemptStreamed, fallback: true },
                  });
                },
              });
          let returnedModel: string | undefined;
          for await (const chunk of fallbackStream) {
            throwIfChatCompletionRequestAborted(withContext.signal, memoryInput?.turnId);
            if (isProgressOnlyFrame(chunk)) continue;
            recordFirstChunk(chunk);
            attemptStreamed = true;
            streamed = true;
            returnedModel = readReturnedStreamModel(chunk) ?? returnedModel;
            appendTelemetryChunk(telemetryChunks, chunk);
            collectCanonicalUsageEventIds(canonicalUsageEventIds, chunk);
            if (shouldBufferForTransform) {
              bufferedChunks.push(chunk);
            } else {
              yield chunk;
            }
          }
          throwIfChatCompletionRequestAborted(withContext.signal, memoryInput?.turnId);
          if (attemptStreamed) cooldown?.settle("success");
          routing.fallbackUsed = true;
          routing.fallbackProviderId = fallback.providerId;
          routing.fallbackModel = returnedModel ?? fallback.model;
          routing.fallbackApiStyle = llmService.resolveExecutionApiStyle(fallback.providerId, fallback.model);
          routing.fallbackReason ??= `primary failed (${lastError?.message ?? "unknown error"})`;
          routing.effectiveProviderId = fallback.providerId;
          routing.effectiveModel = routing.fallbackModel;
          routing.effectiveApiStyle = routing.fallbackApiStyle;
          break;
        } catch (error) {
          if (
            !attemptStreamed &&
            !withContext.signal?.aborted &&
            (error instanceof ChatProviderFallbackCooldownSkip || error instanceof ChatProviderFallbackTargetSkip)
          ) {
            lastAttemptTarget = previousAttemptTarget;
            continue fallbackLoop;
          }
          lastError =
            resolveChatCompletionRequestAbortError(withContext.signal, memoryInput?.turnId) ??
            normalizeChatCompletionAttemptError(error, withContext.timeoutMs);
          if (cooldown && classifyProviderFailure(lastError) === "rate_limited") cooldown.settle("rate_limited");
          host.recordDevDiagnostic({
            level: "warn",
            category: "chat",
            event: "chat.completion_stream.fallback_failed",
            message: "Chat completion stream fallback failed",
            sessionId: memoryInput?.sessionId,
            taskId: memoryInput?.taskId,
            providerId: fallback.providerId,
            modelId: fallback.model,
            durationMs: Date.now() - completionStartedAt,
            runtimeKind: "model.call",
            runtimeStatus: "degraded",
            runtimeError: {
              name: lastError.name,
              message: lastError.message,
              retryable: shouldRetryTransientProviderError(lastError),
            },
            context: {
              error: lastError.message,
              emittedOutput: attemptStreamed,
              remainingBudgetMs: getRemainingChatCompletionBudgetMs(completionDeadline),
              failureClass: classifyProviderFailure(lastError),
              wardReasonCode: readCitadelWardDispatchReason(lastError),
              sessionId: memoryInput?.sessionId,
              turnId: memoryInput?.turnId,
              durableRunId: memoryInput?.runId,
            },
          });
          if (isAuthoritativeChatDispatchError(lastError)) {
            if (attemptStreamed) streamFailedAfterEmit = true;
            break fallbackLoop;
          }
          if (attemptStreamed) {
            streamFailedAfterEmit = true;
            break;
          }
          // Only the admitted, pre-output backup chain can advance on account failures.
          if (!shouldAttemptCrossProviderFallback(lastError)) {
            const reason = authorizedFallbacks ? backupAccountFailure(lastError) : undefined;
            if (reason && fallbackOrdinal + 1 < fallbacks.length) {
              routing.fallbackReason = reason;
              continue fallbackLoop;
            }
            break fallbackLoop;
          }
          if (transientRetryIndex < fallbackAttemptLimit - 1 && shouldRetryTransientProviderError(lastError)) {
            if (
              await delayChatCompletionRetry(
                completionDeadline,
                withContext.timeoutMs,
                transientRetryIndex,
                withContext.signal,
                { retryAfterMs: readRetryAfterMs(lastError) },
              )
            ) {
              continue;
            }
            lastError = resolveChatCompletionRequestAbortError(withContext.signal, memoryInput?.turnId) ?? lastError;
            break fallbackLoop;
          }
          break;
        } finally {
          cooldown?.settle("other");
        }
      }
      if (streamed) {
        break;
      }
    }
  }

  if (streamFailedAfterEmit) {
    const completedAt = Date.now();
    host.recordDevDiagnostic({
      level: "error",
      category: "chat",
      event: "chat.completion_stream.failed_after_emit",
      message: "Chat completion stream failed after emitting output",
      sessionId: memoryInput?.sessionId,
      taskId: memoryInput?.taskId,
      providerId: lastAttemptTarget.providerId,
      modelId: lastAttemptTarget.model,
      durationMs: Date.now() - completionStartedAt,
      runtimeKind: "model.call",
      runtimeStatus: "failed",
      runtimeError: lastError
        ? {
            name: lastError.name,
            message: lastError.message,
            retryable: false,
          }
        : undefined,
      context: {
        remainingBudgetMs: getRemainingChatCompletionBudgetMs(completionDeadline),
        emittedOutput: true,
        failureClass: lastError ? classifyProviderFailure(lastError) : "unknown",
        wardReasonCode: readCitadelWardDispatchReason(lastError),
        sessionId: memoryInput?.sessionId,
        turnId: memoryInput?.turnId,
        durableRunId: memoryInput?.runId,
      },
    });
    recordStreamRuntime(
      host,
      memoryInput,
      lastAttemptRuntimeTarget(),
      telemetryChunks,
      completionStartedAt,
      completedAt,
      "partial",
      lastError?.message,
    );
    throw attachChatCompletionFailureContext(
      lastError ?? new Error("chat completion stream failed after emitting output"),
      {
        deadlineAtMs: completionDeadline,
        emittedOutput: true,
      },
    );
  }

  if (!streamed) {
    const completedAt = Date.now();
    const finalError =
      lastError && shouldReportProviderRetryCooldownExhausted(lastError)
        ? buildProviderRetryCooldownExhaustedError(lastError, lastAttemptTarget)
        : lastError;
    host.recordDevDiagnostic({
      level: "error",
      category: "chat",
      event: "chat.completion_stream.failed",
      message: "Chat completion stream failed",
      sessionId: memoryInput?.sessionId,
      taskId: memoryInput?.taskId,
      providerId: lastAttemptTarget.providerId,
      modelId: lastAttemptTarget.model,
      durationMs: Date.now() - completionStartedAt,
      runtimeKind: "model.call",
      runtimeStatus: "failed",
      runtimeError: finalError
        ? {
            name: finalError.name,
            message: finalError.message,
            retryable: false,
          }
        : undefined,
      context: {
        retryCooldownExhausted: Boolean(lastError && finalError !== lastError),
        remainingBudgetMs: getRemainingChatCompletionBudgetMs(completionDeadline),
        emittedOutput: false,
        failureClass: finalError ? classifyProviderFailure(finalError) : "unknown",
        wardReasonCode: readCitadelWardDispatchReason(finalError),
        sessionId: memoryInput?.sessionId,
        turnId: memoryInput?.turnId,
        durableRunId: memoryInput?.runId,
      },
    });
    recordStreamRuntime(
      host,
      memoryInput,
      lastAttemptRuntimeTarget(),
      telemetryChunks,
      completionStartedAt,
      completedAt,
      "failed",
      finalError?.message,
    );
    throw attachChatCompletionFailureContext(finalError ?? new Error("chat completion stream failed"), {
      deadlineAtMs: completionDeadline,
      emittedOutput: false,
    });
  }

  // Buffered: assembled content exposed to mutate hooks (synthetic chunks returned). Passthrough: veto-only.
  let transformedChunks: Array<Record<string, unknown>>;
  try {
    transformedChunks = await applyStreamingTransformLlmOutput({
      hooksService: host.hooksService,
      workspaceId: chatHookWorkspaceId,
      entityId: chatHookEntityId,
      providerId: routing.effectiveProviderId ?? primaryProviderId,
      model: routing.effectiveModel ?? primaryModel,
      bufferedChunks,
      shouldBufferForTransform,
    });
  } catch (error) {
    const transformError = error instanceof Error ? error : new Error(String(error));
    host.recordDevDiagnostic({
      level: "error",
      category: "chat",
      event: shouldBufferForTransform ? "chat.completion_stream.failed" : "chat.completion_stream.failed_after_emit",
      message: shouldBufferForTransform
        ? "Chat completion stream transform failed before emitting output"
        : "Chat completion stream transform failed after emitting output",
      sessionId: memoryInput?.sessionId,
      taskId: memoryInput?.taskId,
      providerId: routing.effectiveProviderId ?? primaryProviderId,
      modelId: routing.effectiveModel ?? primaryModel,
      durationMs: Date.now() - completionStartedAt,
      runtimeKind: "model.call",
      runtimeStatus: "failed",
      runtimeError: {
        name: transformError.name,
        message: transformError.message,
        retryable: false,
      },
      context: {
        fallbackUsed: routing.fallbackUsed,
        emittedOutput: !shouldBufferForTransform,
        trigger: "transform_llm_output",
      },
    });
    throw transformError;
  }

  for (const chunk of transformedChunks) {
    yield chunk;
  }

  const streamCompletedAt = Date.now();
  host.recordDevDiagnostic({
    level: "info",
    category: "chat",
    event: "chat.completion_stream.complete",
    message: "Chat completion stream completed",
    sessionId: memoryInput?.sessionId,
    taskId: memoryInput?.taskId,
    providerId: routing.effectiveProviderId ?? primaryProviderId,
    modelId: routing.effectiveModel ?? primaryModel,
    durationMs: Date.now() - completionStartedAt,
    runtimeKind: "model.call",
    runtimeStatus: "completed",
    context: {
      fallbackUsed: routing.fallbackUsed,
    },
  });
  recordStreamRuntime(
    host,
    memoryInput,
    effectiveRuntimeTarget(),
    telemetryChunks,
    completionStartedAt,
    streamCompletedAt,
    "completed",
  );

  await host.publishRealtime("system", "llm", {
    type: "chat_completion_stream",
    providerId: routing.effectiveProviderId ?? primaryProviderId,
    model: routing.effectiveModel ?? primaryModel,
    messageCount: request.messages.length,
    stream: true,
    memoryContextId: memoryContext?.contextId,
    memoryQmdStatus: memoryContext?.quality.status,
    fallbackUsed: routing.fallbackUsed,
    fallbackProviderId: routing.fallbackProviderId,
    fallbackModel: routing.fallbackModel,
    fallbackReason: routing.fallbackReason,
  });
  await runtimeLifecycleHookDispatcher.enqueueObserveHook(host.hooksService, {
    workspaceId: chatHookWorkspaceId,
    trigger: "llm_output",
    entityType: "chat_completion",
    entityId: chatHookEntityId,
    payload: {
      workspaceId: chatHookWorkspaceId,
      sessionId: memoryInput?.sessionId,
      taskId: memoryInput?.taskId,
      providerId: withContext.providerId,
      model: withContext.model,
      effectiveProviderId: routing.effectiveProviderId ?? primaryProviderId,
      effectiveModel: routing.effectiveModel ?? primaryModel,
      fallbackUsed: routing.fallbackUsed ?? false,
      stream: true,
      messageCount: withContext.messages.length,
    },
  });

  const finalChunk: Record<string, unknown> = {
    routing,
    ...(canonicalUsageEventIds.size > 0 ? { model_usage_event_ids: [...canonicalUsageEventIds] } : {}),
  };
  if (memoryContext) {
    finalChunk.memoryContext = {
      contextId: memoryContext.contextId,
      cacheHit: memoryContext.quality.status === "cache_hit",
      originalTokenEstimate: memoryContext.originalTokenEstimate,
      distilledTokenEstimate: memoryContext.distilledTokenEstimate,
      savingsPercent: calculateSavings(memoryContext.originalTokenEstimate, memoryContext.distilledTokenEstimate),
      citationsCount: memoryContext.citations.length,
    };
  }
  yield bindCanonicalStreamRouting(finalChunk, routing);
}

function appendTelemetryChunk(target: Array<Record<string, unknown>>, chunk: Record<string, unknown>): void {
  target.push(chunk);
  if (target.length > 20) {
    target.shift();
  }
}

function createCompletionUsageAttribution(input: {
  input: ModelUsageAttributionContext;
  defaultCallKind: NonNullable<ModelUsageAttributionContext["callKind"]>;
  workspaceId?: string;
  sessionId?: string;
  turnId?: string;
  durableRunId?: string;
  taskId?: string;
  requestedProviderId: string;
  requestedModelId: string;
  requestedReasoningLevel?: string;
}): {
  next: (
    overrides?: Pick<
      ModelUsageAttributionContext,
      "callKind" | "fallbackIndex" | "repairIndex" | "dispatchedReasoningEffort"
    >,
  ) => ModelUsageAttributionContext;
} {
  const base: ModelUsageAttributionContext = {
    ...input.input,
    operationId: input.input.operationId?.trim() || `completion:${randomUUID()}`,
    dispatchGeneration: input.input.dispatchGeneration?.trim() || randomUUID(),
    callKind: input.input.callKind ?? input.defaultCallKind,
    requestedProviderId: input.input.requestedProviderId?.trim() || input.requestedProviderId,
    requestedModelId: input.input.requestedModelId?.trim() || input.requestedModelId,
    requestedReasoningLevel:
      input.input.requestedReasoningLevel?.trim() || input.requestedReasoningLevel?.trim() || undefined,
    workspaceId: input.input.workspaceId?.trim() || input.workspaceId?.trim() || undefined,
    sessionId: input.input.sessionId?.trim() || input.sessionId?.trim() || undefined,
    turnId: input.input.turnId?.trim() || input.turnId?.trim() || undefined,
    durableRunId: input.input.durableRunId?.trim() || input.durableRunId?.trim() || undefined,
    taskId: input.input.taskId?.trim() || input.taskId?.trim() || undefined,
    fallbackIndex: input.input.fallbackIndex ?? 0,
    repairIndex: input.input.repairIndex ?? 0,
  };
  let nextAttemptIndex = input.input.attemptIndex ?? 0;
  return {
    next: (overrides = {}) => {
      const requestedReasoningLevel = base.requestedReasoningLevel?.trim() || undefined;
      const dispatchedReasoningEffort =
        overrides.dispatchedReasoningEffort?.trim() || base.dispatchedReasoningEffort?.trim() || undefined;
      const derivedReasoning = deriveReasoningDisposition(requestedReasoningLevel, dispatchedReasoningEffort);
      return {
        ...base,
        ...overrides,
        callKind: overrides.callKind ?? base.callKind,
        attemptIndex: nextAttemptIndex++,
        fallbackIndex: overrides.fallbackIndex ?? base.fallbackIndex,
        repairIndex: overrides.repairIndex ?? base.repairIndex,
        requestedReasoningLevel,
        dispatchedReasoningEffort,
        reasoningDisposition: base.reasoningDisposition ?? derivedReasoning.disposition,
        reasoningReasonCode: base.reasoningReasonCode?.trim() || derivedReasoning.reasonCode,
      };
    },
  };
}

function deriveReasoningDisposition(
  requestedReasoningLevel: string | undefined,
  dispatchedReasoningEffort: string | undefined,
): {
  disposition: NonNullable<ModelUsageAttributionContext["reasoningDisposition"]>;
  reasonCode: string;
} {
  if (!requestedReasoningLevel) {
    return { disposition: "provider_default", reasonCode: "no_explicit_reasoning_request" };
  }
  if (requestedReasoningLevel === dispatchedReasoningEffort) {
    return { disposition: "honored", reasonCode: "requested_reasoning_preserved" };
  }
  return {
    disposition: "downgraded",
    reasonCode: dispatchedReasoningEffort
      ? "reasoning_effort_changed_before_dispatch"
      : "reasoning_effort_removed_before_dispatch",
  };
}

function collectCanonicalUsageEventIds(target: Set<string>, chunk: Record<string, unknown>): void {
  const candidates = [
    ...(Array.isArray(chunk.model_usage_event_ids) ? chunk.model_usage_event_ids : []),
    chunk.model_usage_event_id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const normalized = candidate.trim();
    if (normalized && normalized.length <= 256 && target.size < 256) target.add(normalized);
  }
}

function readReturnedStreamModel(chunk: Record<string, unknown>): string | undefined {
  if (typeof chunk.model !== "string") return undefined;
  const normalized = chunk.model.trim();
  return normalized && normalized.length <= 512 ? normalized : undefined;
}

function resolveChatCompletionRequestAbortError(
  signal: AbortSignal | undefined,
  turnId: string | undefined,
): Error | undefined {
  if (!signal?.aborted) return undefined;
  const reason = signal.reason;
  if (reason instanceof Error && isChatTurnCancelledError(reason)) {
    return reason;
  }
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string" && reason.trim()
        ? reason.trim()
        : "Chat turn cancelled.";
  return new ChatTurnCancelledError(turnId?.trim() || "unknown", message);
}

function throwIfChatCompletionRequestAborted(signal: AbortSignal | undefined, turnId: string | undefined): void {
  const error = resolveChatCompletionRequestAbortError(signal, turnId);
  if (error) throw error;
}

function assertRequiredRuntimeTarget(original: ChatCompletionRequest, dispatched: ChatCompletionRequest): void {
  const required = original.requiredRuntimeTarget;
  if (!required) return;
  if (dispatched.providerId !== required.providerId || (required.model && dispatched.model !== required.model)) {
    throw new Error(
      `The selected local model route changed before dispatch; coding run requires ${required.providerId}/${required.model ?? "selected model"}.`,
    );
  }
}

function filterCrossProviderFallbackTargets(
  fallbacks: readonly { providerId: string; model: string }[],
  primaryProviderId: string,
  primaryModel?: string,
): Array<{ providerId: string; model: string }> {
  return fallbacks.filter(
    (fallback) =>
      fallback.providerId !== primaryProviderId || (primaryModel !== undefined && fallback.model !== primaryModel),
  );
}
