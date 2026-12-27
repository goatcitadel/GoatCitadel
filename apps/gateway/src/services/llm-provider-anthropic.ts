/* eslint-disable max-lines -- Anthropic request, stream, and usage normalization remain one provider-boundary owner. */
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ModelUsageAttributionContext,
} from "@goatcitadel/contracts";
import { keepFollowUpInstructionsInPlace, withoutThinking } from "./llm-follow-up-instructions.js";
import type { LlmProviderAdapter, LlmProviderAdapterHost, LlmProviderResolution } from "./llm-provider-adapter.js";
import {
  applyEstimatedCostToChatResponseWithSource,
  applyEstimatedCostToStreamChunkWithSource,
  observeProviderUsageWithTrustedEstimate,
  withUsageEvent,
} from "./llm-pricing.js";
import { readBoundedResponseText } from "./bounded-response-reader.js";
import { parseProviderJsonResponse } from "./llm-response-parsing.js";
import { attachRetryAfter } from "./provider-retry-after.js";
import { streamSsePayloads } from "./provider-sse-frames.js";
import { extractProviderOwnedOutputCapErrorText, parseProviderOutputCapEvidence } from "./llm-output-cap-recovery.js";
import {
  anthropicModelRejectsSamplingControls,
  assertAnthropicThinkingFitsMaxTokens,
  resolveAnthropicEffort,
  resolveAnthropicMaxTokensForVisibleOutput,
  resolveAnthropicOutputTokenCap,
  resolveAnthropicRequestEffort,
  resolveAnthropicThinkingMode,
  resolveAnthropicThinkingBudgetTokens,
} from "./anthropic-reasoning-budget.js";
import { readPreferredEffort } from "./llm-preferred-effort.js";
import { withoutPreferredTemperature } from "./llm-preferred-temperature.js";

const MAX_ANTHROPIC_ERROR_BODY_BYTES = 64 * 1024;
const ANTHROPIC_ERROR_BODY_TIMEOUT_MS = 5000;
const MAX_ANTHROPIC_SSE_BYTES = 16 * 1024 * 1024;
const MAX_ANTHROPIC_SSE_EVENTS = 64 * 1024;
const JSON_OBJECT_INSTRUCTION =
  "Your answer must be exactly one JSON object, with nothing before or after it and no code fence.";

export const anthropicProviderAdapter: LlmProviderAdapter = {
  apiStyle: "anthropic-messages",

  async chatCompletions(
    request: ChatCompletionRequest,
    resolved: LlmProviderResolution,
    model: string,
    adapterHost: LlmProviderAdapterHost,
    attribution: ModelUsageAttributionContext = {},
  ): Promise<ChatCompletionResponse> {
    const requestedOutputTokenCap = resolveAnthropicOutputTokenCap(request, model);
    const payload = buildAnthropicMessagesPayload({ ...request, max_tokens: requestedOutputTokenCap }, model);
    const minimumEffectiveOutputTokenCap = resolveAnthropicMinimumEffectiveOutputTokenCap(payload);
    const target = adapterHost.buildRequestTarget(resolved, "messages", `${resolved.provider.baseUrl}/messages`);
    const timeoutMs = resolveChatCompletionTimeoutMs(request.timeoutMs, 60000);
    let dispatched = await adapterHost.postJsonRequest({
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
        requestedOutputTokenCap,
        minimumEffectiveOutputTokenCap,
        retriesRemaining: 1,
      },
    });
    while (true) {
      try {
        if (isRedirect(dispatched.response.status)) {
          throw new Error(`messages request blocked redirect (${dispatched.response.status})`);
        }
        if (!dispatched.response.ok) {
          throw attachRetryAfter(
            new Error(await buildHttpError("messages request", dispatched.response)),
            dispatched.response,
          );
        }

        const json = await parseProviderJsonResponse<Record<string, unknown>>("messages request", dispatched.response);
        const providerErrorText = readAnthropicProviderErrorText(json);
        if (providerErrorText) {
          const recovered = isRecognizedOutputCapFailure(providerErrorText)
            ? await adapterHost.retryOutputCapFailure({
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
                  minimumEffectiveOutputTokenCap: dispatched.minimumEffectiveOutputTokenCap,
                  retriesRemaining: dispatched.outputCapRetriesRemaining,
                },
                dispatched,
                providerErrorText,
              })
            : undefined;
          if (recovered) {
            dispatched = recovered;
            continue;
          }
          throw createAnthropicProviderStreamError(providerErrorText);
        }
        const providerCompletion = adaptAnthropicMessageResponse(json);
        const completion = applyEstimatedCostToChatResponseWithSource(providerCompletion, {
          providerId: resolved.provider.providerId,
          model,
        });
        observeProviderUsageWithTrustedEstimate(dispatched.usage, providerCompletion.usage, completion.usage);
        dispatched.usage?.observeNormalized({ effectiveModelId: completion.model });
        const terminal = await dispatched.usage?.succeed();
        const eventIds = [...(dispatched.priorModelUsageEventIds ?? [])];
        if (terminal) eventIds.push(terminal.eventId);
        return eventIds.length > 0 ? { ...completion, modelUsageEventIds: eventIds } : completion;
      } catch (error) {
        await dispatched.usage?.fail(error);
        throw error;
      }
    }
  },

  async *chatCompletionsStream(
    request: ChatCompletionRequest,
    resolved: LlmProviderResolution,
    model: string,
    adapterHost: LlmProviderAdapterHost,
    attribution: ModelUsageAttributionContext = {},
  ): AsyncGenerator<Record<string, unknown>> {
    const requestedOutputTokenCap = resolveAnthropicOutputTokenCap(request, model);
    const payload = buildAnthropicMessagesPayload({ ...request, max_tokens: requestedOutputTokenCap }, model);
    const minimumEffectiveOutputTokenCap = resolveAnthropicMinimumEffectiveOutputTokenCap(payload);
    payload.stream = true;

    const target = adapterHost.buildRequestTarget(resolved, "messages", `${resolved.provider.baseUrl}/messages`);
    const timeoutMs = resolveChatCompletionTimeoutMs(request.timeoutMs, 120000);
    let dispatched = await adapterHost.postJsonRequest({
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
        requestedOutputTokenCap,
        minimumEffectiveOutputTokenCap,
        retriesRemaining: 1,
      },
    });
    attemptLoop: while (true) {
      const accounting = dispatched.usage;
      const priorModelUsageEventIds = dispatched.priorModelUsageEventIds ?? [];
      // A consumer can return while the generator is paused at any yield.
      const attempt = { settled: false };
      let emittedVisibleChunk = false;

      try {
        if (isRedirect(dispatched.response.status)) {
          throw new Error(`messages request blocked redirect (${dispatched.response.status})`);
        }
        if (!dispatched.response.ok) {
          throw attachRetryAfter(
            new Error(await buildHttpError("messages request", dispatched.response)),
            dispatched.response,
          );
        }

        const contentType = dispatched.response.headers.get("content-type")?.toLowerCase() ?? "";
        if (!contentType.includes("text/event-stream") || !dispatched.response.body) {
          const json = await parseProviderJsonResponse<Record<string, unknown>>(
            "messages request",
            dispatched.response,
          );
          const providerErrorText = readAnthropicProviderErrorText(json);
          if (providerErrorText) {
            const recovered = isRecognizedOutputCapFailure(providerErrorText)
              ? await adapterHost.retryOutputCapFailure({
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
                    minimumEffectiveOutputTokenCap: dispatched.minimumEffectiveOutputTokenCap,
                    retriesRemaining: dispatched.outputCapRetriesRemaining,
                  },
                  dispatched,
                  providerErrorText,
                })
              : undefined;
            if (recovered) {
              attempt.settled = true;
              dispatched = recovered;
              continue attemptLoop;
            }
            throw createAnthropicProviderStreamError(providerErrorText);
          }
          const providerCompletion = adaptAnthropicMessageResponse(json);
          const completion = applyEstimatedCostToChatResponseWithSource(providerCompletion, {
            providerId: resolved.provider.providerId,
            model,
          });
          observeProviderUsageWithTrustedEstimate(accounting, providerCompletion.usage, completion.usage);
          accounting?.observeNormalized({ effectiveModelId: completion.model });
          await accounting?.succeed();
          attempt.settled = true;
          yield withUsageEvent(completion, accounting, priorModelUsageEventIds);
          return;
        }

        const toolUseBuffers = new Map<
          number,
          {
            id: string;
            name: string;
            partialJson: string;
            toolCallIndex: number;
          }
        >();
        const nativeContentBuffers = new Map<number, Record<string, unknown>>();
        // Anthropic content-block indices include text blocks and may be sparse;
        // downstream aggregation keys tool calls by a contiguous tool-call index, so
        // assign each tool_use block its own stable ordinal as it starts.
        let nextToolCallIndex = 0;
        let messageId: string | undefined;
        let messageModel: string | undefined;
        let finishReason: string | undefined;
        let usage: Record<string, unknown> | undefined;
        let receivedMessageStart = false;

        for await (const event of streamJsonSseResponse(dispatched.response)) {
          await accounting?.renewLease();
          const eventType = typeof event.type === "string" ? event.type : "";
          if (eventType === "message_start" && isRecord(event.message)) {
            receivedMessageStart = true;
            messageId = typeof event.message.id === "string" ? event.message.id : messageId;
            messageModel = typeof event.message.model === "string" ? event.message.model : messageModel;
            accounting?.observeNormalized({ effectiveModelId: messageModel });
            usage = mergeAnthropicUsage(usage, isRecord(event.message.usage) ? event.message.usage : undefined);
            accounting?.observe(normalizeAnthropicUsage(usage));
            continue;
          }
          if (eventType === "error") {
            const providerErrorText = readAnthropicProviderErrorText(event);
            const recovered =
              !emittedVisibleChunk && providerErrorText && isRecognizedOutputCapFailure(providerErrorText)
                ? await adapterHost.retryOutputCapFailure({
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
                      minimumEffectiveOutputTokenCap: dispatched.minimumEffectiveOutputTokenCap,
                      retriesRemaining: dispatched.outputCapRetriesRemaining,
                    },
                    dispatched,
                    providerErrorText,
                  })
                : undefined;
            if (recovered) {
              attempt.settled = true;
              dispatched = recovered;
              continue attemptLoop;
            }
            throw new Error(buildAnthropicStreamError(event, receivedMessageStart));
          }

          if (eventType === "content_block_start" && typeof event.index === "number" && isRecord(event.content_block)) {
            const block = event.content_block;
            if (block.type === "tool_use") {
              toolUseBuffers.set(event.index, {
                id: String(block.id ?? `tool_${event.index}`),
                name: String(block.name ?? ""),
                partialJson:
                  typeof block.input === "string"
                    ? block.input
                    : isRecord(block.input) && Object.keys(block.input).length > 0
                      ? JSON.stringify(block.input)
                      : "",
                toolCallIndex: nextToolCallIndex,
              });
              nextToolCallIndex += 1;
            }
            if (isAnthropicReplayContentBlock(block)) {
              nativeContentBuffers.set(event.index, withAnthropicThinkingText(block));
            }
            continue;
          }

          if (eventType === "content_block_delta" && isRecord(event.delta)) {
            if (event.delta.type === "text_delta") {
              emittedVisibleChunk = true;
              yield withUsageEvent(
                {
                  id: messageId ?? "message",
                  model: messageModel,
                  choices: [
                    {
                      index: 0,
                      delta: {
                        content: String(event.delta.text ?? ""),
                      },
                    },
                  ],
                },
                accounting,
                priorModelUsageEventIds,
              );
              continue;
            }

            if (event.delta.type === "thinking_delta") {
              const thinkingText = String(event.delta.thinking ?? "");
              if (thinkingText) {
                emittedVisibleChunk = true;
                yield withUsageEvent(
                  {
                    id: messageId ?? "message",
                    model: messageModel,
                    choices: [{ index: 0, delta: { reasoning_content: thinkingText } }],
                  },
                  accounting,
                  priorModelUsageEventIds,
                );
              }
            }

            if (event.delta.type === "input_json_delta" && typeof event.index === "number") {
              const existing = toolUseBuffers.get(event.index);
              if (existing) {
                existing.partialJson += String(event.delta.partial_json ?? "");
              }
            }
            if (typeof event.index === "number") {
              const existing = nativeContentBuffers.get(event.index);
              if (existing && event.delta.type === "thinking_delta") {
                existing.thinking = `${String(existing.thinking ?? "")}${String(event.delta.thinking ?? "")}`;
              }
              if (existing && event.delta.type === "signature_delta") {
                existing.signature = String(event.delta.signature ?? existing.signature ?? "");
              }
            }
            continue;
          }

          if (eventType === "content_block_stop" && typeof event.index === "number") {
            const nativeContent = nativeContentBuffers.get(event.index);
            if (nativeContent) {
              nativeContentBuffers.delete(event.index);
              emittedVisibleChunk = true;
              yield withUsageEvent(
                {
                  id: messageId,
                  model: messageModel,
                  choices: [
                    {
                      index: 0,
                      delta: {
                        provider_native_content: [nativeContent],
                      },
                    },
                  ],
                },
                accounting,
                priorModelUsageEventIds,
              );
            }
            const toolUse = toolUseBuffers.get(event.index);
            if (toolUse) {
              toolUseBuffers.delete(event.index);
              emittedVisibleChunk = true;
              yield withUsageEvent(
                {
                  id: messageId ?? toolUse.id,
                  model: messageModel,
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {
                            index: toolUse.toolCallIndex,
                            id: toolUse.id,
                            type: "function",
                            function: {
                              name: toolUse.name,
                              arguments: normalizeJsonString(toolUse.partialJson),
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
                accounting,
                priorModelUsageEventIds,
              );
            }
            continue;
          }

          if (eventType === "message_delta") {
            const delta = isRecord(event.delta) ? event.delta : undefined;
            finishReason =
              typeof delta?.stop_reason === "string"
                ? delta.stop_reason
                : typeof event.stop_reason === "string"
                  ? event.stop_reason
                  : finishReason;
            usage = mergeAnthropicUsage(usage, isRecord(event.usage) ? event.usage : undefined);
            accounting?.observe(normalizeAnthropicUsage(usage));
            continue;
          }

          if (eventType === "message_stop") {
            const finalChunk = applyEstimatedCostToStreamChunkWithSource(
              {
                id: messageId,
                model: messageModel,
                choices: [
                  {
                    index: 0,
                    delta: {},
                    finish_reason: mapAnthropicStopReason(finishReason),
                  },
                ],
                usage: normalizeAnthropicUsage(usage),
              },
              {
                providerId: resolved.provider.providerId,
                model,
              },
            );
            observeProviderUsageWithTrustedEstimate(accounting, normalizeAnthropicUsage(usage), finalChunk.usage);
            await accounting?.succeed();
            attempt.settled = true;
            yield withUsageEvent(finalChunk, accounting, priorModelUsageEventIds);
            return;
          }
        }
        throw new Error("Anthropic stream ended before message_stop");
      } catch (error) {
        await accounting?.fail(error);
        attempt.settled = true;
        throw error;
      } finally {
        if (!attempt.settled) await accounting?.cancel(new Error("stream consumer cancelled"));
      }
    }
  },
};

function readAnthropicProviderErrorText(event: Record<string, unknown>): string | undefined {
  const eventType = typeof event.type === "string" ? event.type : undefined;
  if (event.error === undefined && eventType !== "error") return undefined;
  const providerError =
    typeof event.error === "string"
      ? event.error
      : isRecord(event.error)
        ? event.error
        : {
            ...(typeof event.message === "string" ? { message: event.message } : {}),
            ...(typeof event.code === "string" ? { code: event.code } : {}),
          };
  return extractProviderOwnedOutputCapErrorText(JSON.stringify({ error: providerError }));
}

function createAnthropicProviderStreamError(message: string): Error {
  const error = new Error(message);
  error.name = "AnthropicProviderStreamError";
  return error;
}

function isRecognizedOutputCapFailure(providerErrorText: string): boolean {
  return parseProviderOutputCapEvidence(providerErrorText).status !== "not_recognized";
}

async function buildHttpError(action: string, response: Response): Promise<string> {
  const text = await readBoundedResponseText(response, {
    maxBytes: MAX_ANTHROPIC_ERROR_BODY_BYTES,
    timeoutMs: ANTHROPIC_ERROR_BODY_TIMEOUT_MS,
    label: action,
  });
  const snippet = text.slice(0, 400);
  return `${action} failed (${response.status} ${response.statusText}): ${snippet}`;
}

function isRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

function resolveChatCompletionTimeoutMs(value: number | undefined, fallbackMs: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return fallbackMs;
  }
  return Math.max(1, Math.floor(value));
}

export function buildAnthropicMessagesPayload(request: ChatCompletionRequest, model: string): Record<string, unknown> {
  const anthropicTools = mapAnthropicTools(request.tools);
  // Thinking is bound to the tool list it was written under. A closing pass that sends no tools must leave it out.
  const built = buildAnthropicMessagesInput(
    anthropicTools === undefined ? withoutThinking(request.messages) : request.messages,
  );
  // Prompt caching is always on for Anthropic. Cache writes cost more than
  // uncached input, while later cache reads cost less. The provider-call
  // adapter has no feature-flag access without widening LlmProviderAdapterHost
  // across every provider. The umbrella kill switch (coworkRuntimeQualityV1Disabled)
  // is enforced upstream where the base prompt is assembled, not here.
  const { system, messages } = applyAnthropicCacheBreakpoints(built.system, built.messages, anthropicTools ?? []);
  const thinkingMode = resolveAnthropicThinkingMode(model);
  const reasoningEffort = resolveAnthropicRequestEffort(request.reasoning?.effort, model, readPreferredEffort(request));
  const thinkingEnabled = Boolean(reasoningEffort && reasoningEffort !== "none");
  const anthropicEffort = reasoningEffort ? resolveAnthropicEffort({ effort: reasoningEffort, model }) : undefined;
  const refusesTemperature = thinkingEnabled || anthropicModelRejectsSamplingControls(model);
  const sampling = refusesTemperature ? withoutPreferredTemperature(request) : request;
  assertAnthropicSamplingCompatibility({ request: sampling, model, thinkingEnabled });
  // Adaptive Messages requests omit budget_tokens on the wire, but Anthropic's
  // max_tokens remains a shared cap for hidden thinking and visible output.
  // Keep the same governed local allowance for every enabled mode so direct
  // callers and output-cap recovery cannot silently erase the visible answer.
  const thinkingBudgetTokens =
    thinkingEnabled && reasoningEffort ? resolveAnthropicThinkingBudgetTokens(reasoningEffort) : undefined;
  const maxTokens =
    request.max_tokens ??
    (thinkingBudgetTokens === undefined
      ? 1_024
      : resolveAnthropicMaxTokensForVisibleOutput({
          effort: reasoningEffort ?? "low",
          visibleOutputTokenBudget: 1_024,
        }));
  if (reasoningEffort && thinkingEnabled) {
    assertAnthropicThinkingFitsMaxTokens({ effort: reasoningEffort, maxTokens });
  }
  const payload: Record<string, unknown> = {
    model,
    messages,
  };
  if (request.response_format?.type === "json_object") {
    // Without a schema the Messages API has no JSON format. Last and unmarked, so the cached prefix stays as it is.
    payload.system = [...toSystemBlocks(system ?? ""), { type: "text", text: JSON_OBJECT_INSTRUCTION }];
  } else if (system !== undefined) {
    payload.system = system;
  }
  if (!anthropicModelRejectsSamplingControls(model)) {
    if (sampling.temperature !== undefined) payload.temperature = sampling.temperature;
    if (request.top_p !== undefined) payload.top_p = request.top_p;
  }
  payload.max_tokens = maxTokens;
  if (request.stop !== undefined) payload.stop_sequences = Array.isArray(request.stop) ? request.stop : [request.stop];
  if (anthropicTools !== undefined) payload.tools = anthropicTools;
  const anthropicToolChoice = mapAnthropicToolChoice(request.tool_choice);
  if (anthropicToolChoice !== undefined) {
    // Claude Sonnet 5.5 refuses a forced tool even with its thinking off.
    const refusesForcedTool = thinkingEnabled || thinkingMode === "adaptive_default_between_tools";
    payload.tool_choice =
      refusesForcedTool && isAnthropicForcedToolChoice(anthropicToolChoice) ? { type: "auto" } : anthropicToolChoice;
  }
  if (request.parallel_tool_calls === false && anthropicToolChoice?.type !== "none") {
    const currentToolChoice = payload.tool_choice as Record<string, unknown> | undefined;
    if (currentToolChoice) {
      payload.tool_choice = {
        ...currentToolChoice,
        disable_parallel_tool_use: true,
      };
    } else if (payload.tools !== undefined) {
      payload.tool_choice = {
        type: "auto",
        disable_parallel_tool_use: true,
      };
    }
  }
  const format = mapAnthropicResponseFormat(request.response_format);
  if (format) payload.output_config = { format };
  // The only metadata the Messages API takes; GoatCitadel's own labels would be refused as unknown fields.
  if (typeof request.metadata?.user_id === "string") payload.metadata = { user_id: request.metadata.user_id };
  if (anthropicEffort) {
    if (thinkingMode !== "manual") {
      payload.output_config = {
        ...(isRecord(payload.output_config) ? payload.output_config : {}),
        effort: anthropicEffort,
      };
    }
    if (thinkingMode === "manual") {
      payload.thinking = {
        type: "enabled",
        budget_tokens: thinkingBudgetTokens,
      };
    } else if (thinkingMode === "adaptive_opt_in") {
      payload.thinking = { type: "adaptive" };
    }
  } else if (reasoningEffort === "none" && thinkingMode === "adaptive_default_disable_supported") {
    payload.thinking = { type: "disabled" };
  } else if (reasoningEffort === "none" && thinkingMode === "adaptive_default_between_tools") {
    payload.thinking = { type: "between_tools" };
  }
  return payload;
}

export function resolveAnthropicMinimumEffectiveOutputTokenCap(payload: Record<string, unknown>): number | undefined {
  const thinking = isRecord(payload.thinking) ? payload.thinking : undefined;
  if (thinking?.type === "enabled") {
    const budgetTokens = thinking.budget_tokens;
    return typeof budgetTokens === "number" && Number.isSafeInteger(budgetTokens) && budgetTokens > 0
      ? budgetTokens + 1
      : undefined;
  }
  const outputConfig = isRecord(payload.output_config) ? payload.output_config : undefined;
  const effort = outputConfig?.effort;
  if (effort !== "low" && effort !== "medium" && effort !== "high" && effort !== "xhigh" && effort !== "max") {
    return undefined;
  }
  const budgetTokens = resolveAnthropicThinkingBudgetTokens(effort);
  return budgetTokens === undefined ? undefined : budgetTokens + 1;
}

function assertAnthropicSamplingCompatibility(input: {
  request: ChatCompletionRequest;
  model: string;
  thinkingEnabled: boolean;
}): void {
  if (anthropicModelRejectsSamplingControls(input.model)) {
    if (input.request.temperature !== undefined || input.request.top_p !== undefined) {
      throw new Error(`Anthropic model ${input.model} does not support explicit temperature or top_p controls.`);
    }
    return;
  }
  if (!input.thinkingEnabled) {
    return;
  }
  if (input.request.temperature !== undefined) {
    throw new Error("Anthropic thinking requests do not support explicit temperature.");
  }
  if (input.request.top_p !== undefined && (input.request.top_p < 0.95 || input.request.top_p > 1)) {
    throw new Error("Anthropic thinking requests require top_p between 0.95 and 1.");
  }
}

function mapAnthropicTools(tools: ChatCompletionRequest["tools"]): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(tools)) {
    return undefined;
  }
  return tools
    .map((tool) => {
      if (!isRecord(tool)) {
        return undefined;
      }
      if (typeof tool.name === "string" && isRecord(tool.input_schema)) {
        return tool;
      }
      if (tool.type !== "function" || !isRecord(tool.function)) {
        return tool;
      }
      const fn = tool.function;
      const name = typeof fn.name === "string" ? fn.name : "";
      if (!name) {
        return undefined;
      }
      return {
        name,
        description: typeof fn.description === "string" ? fn.description : undefined,
        input_schema: isRecord(fn.parameters) ? fn.parameters : { type: "object", properties: {} },
        ...(tool.defer_loading === true ? { defer_loading: true } : {}),
      };
    })
    .filter((tool): tool is Record<string, unknown> => Boolean(tool));
}

function mapAnthropicToolChoice(toolChoice: ChatCompletionRequest["tool_choice"]): Record<string, unknown> | undefined {
  if (toolChoice === undefined) {
    return undefined;
  }
  if (typeof toolChoice === "string") {
    if (toolChoice === "none") {
      return { type: "none" };
    }
    if (toolChoice === "required") {
      return { type: "any" };
    }
    if (toolChoice === "auto" || toolChoice === "any") {
      return { type: toolChoice };
    }
    return { type: "auto" };
  }
  if (isRecord(toolChoice) && toolChoice.type === "function") {
    const fn = isRecord(toolChoice.function) ? toolChoice.function : undefined;
    const name = typeof fn?.name === "string" ? fn.name : typeof toolChoice.name === "string" ? toolChoice.name : "";
    return name ? { type: "tool", name } : { type: "auto" };
  }
  return toolChoice;
}

function mapAnthropicResponseFormat(
  format: ChatCompletionRequest["response_format"],
): Record<string, unknown> | undefined {
  if (format === undefined || format.type === "text" || format.type === "json_object") return undefined;
  if (format.type === "json_schema") {
    const schema = isRecord(format.json_schema) ? format.json_schema.schema : format.schema;
    if (isRecord(schema)) return { type: "json_schema", schema };
  }
  throw new Error("Anthropic structured output requires a valid json_schema response format.");
}

function buildAnthropicMessagesInput(messages: ChatCompletionRequest["messages"]): {
  system?: string | Array<Record<string, unknown>>;
  messages: Array<Record<string, unknown>>;
} {
  const systemBlocks: Array<Record<string, unknown>> = [];
  let hasStructuredSystem = false;
  const normalizedMessages: Array<Record<string, unknown>> = [];
  // Text split off tool_results that carry tool_reference blocks, held until the run of tool results ends.
  let deferredToolText: Array<Record<string, unknown>> = [];
  const flushDeferredToolText = () => {
    if (deferredToolText.length === 0) return;
    const last = normalizedMessages[normalizedMessages.length - 1]!;
    normalizedMessages[normalizedMessages.length - 1] = {
      ...last,
      content: [...(last.content as Array<Record<string, unknown>>), ...deferredToolText],
    };
    deferredToolText = [];
  };

  for (const message of keepFollowUpInstructionsInPlace(messages)) {
    if (message.role !== "tool") flushDeferredToolText();
    if (message.role === "system" || message.role === "developer") {
      const blocks = mapAnthropicMessageContent(message.content);
      if (Array.isArray(message.content) && blocks.length > 0) hasStructuredSystem = true;
      systemBlocks.push(...blocks);
      continue;
    }

    if (message.role === "tool") {
      const split = splitToolReferences(message.content);
      if (split) {
        // A tool_result that loads deferred tools may hold only tool_reference blocks; its text goes after every
        // tool result in the turn, labelled with the call it belongs to.
        normalizedMessages.push({
          role: "user",
          content: [{ type: "tool_result", tool_use_id: message.tool_call_id, content: split.references }],
        });
        if (split.text) {
          deferredToolText.push({ type: "text", text: `Result of tool call ${message.tool_call_id}:\n${split.text}` });
        }
        continue;
      }
      normalizedMessages.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: message.tool_call_id,
            content: normalizeAnthropicToolResultContent(message.content),
          },
        ],
      });
      continue;
    }

    if (message.role === "assistant") {
      const assistantRecord = toPlainRecord(message);
      const providerNativeContent = Array.isArray(assistantRecord?.provider_native_content)
        ? assistantRecord.provider_native_content.map((block) => mapAnthropicContentBlock(block)).filter(isRecord)
        : [];
      const assistantContent = [...providerNativeContent, ...mapAnthropicMessageContent(message.content)];
      if (assistantRecord && Array.isArray(assistantRecord.tool_calls)) {
        for (const toolCall of assistantRecord.tool_calls) {
          if (!isRecord(toolCall) || !isRecord(toolCall.function)) {
            continue;
          }
          assistantContent.push({
            type: "tool_use",
            id: String(toolCall.id ?? randomToolCallId()),
            name: String(toolCall.function.name ?? ""),
            input: parseJsonObject(toolCall.function.arguments),
          });
        }
      }
      // Anthropic accepts an empty assistant message only at the very end, where newer models refuse any.
      if (assistantContent.length === 0) continue;
      normalizedMessages.push({
        role: "assistant",
        content: anthropicContentValue(assistantContent),
      });
      continue;
    }

    normalizedMessages.push({
      role: "user",
      content: anthropicContentValue(mapAnthropicMessageContent(message.content)),
    });
  }
  flushDeferredToolText();

  const system =
    systemBlocks.length === 0
      ? undefined
      : hasStructuredSystem
        ? systemBlocks
        : systemBlocks.map((block) => String(block.text)).join("\n\n");

  return { system, messages: normalizedMessages };
}

const ANTHROPIC_MAX_CACHE_BREAKPOINTS = 4;
const ANTHROPIC_EPHEMERAL_CACHE_CONTROL = { type: "ephemeral" } as const;

/**
 * Places Anthropic `cache_control: { type: "ephemeral" }` breakpoints so the
 * large, mostly-stable prefix is a cache READ across the multi-loop tool calls
 * within a turn:
 *
 *   - one breakpoint on the first system block (the P0-A base prompt now leads the
 *     system instruction, making it the stable, cacheable prefix), and
 *   - one each on the last and second-to-last non-system messages, so a cache
 *     write at the tail of one loop becomes a read on the next.
 *
 * Anthropic caps a request at 4 breakpoints; this never emits more. The input is
 * deep-copied before any `cache_control` is attached — caller-owned system/
 * message arrays are never mutated. A string `system` is converted to block form
 * so the breakpoint can attach.
 */
function applyAnthropicCacheBreakpoints(
  system: string | Array<Record<string, unknown>> | undefined,
  messages: Array<Record<string, unknown>>,
  tools: Array<Record<string, unknown>>,
): {
  system?: string | Array<Record<string, unknown>>;
  messages: Array<Record<string, unknown>>;
} {
  const existingBreakpoints = countCacheControls(system) + countCacheControls(messages) + countCacheControls(tools);
  let remainingBreakpoints = ANTHROPIC_MAX_CACHE_BREAKPOINTS - existingBreakpoints;
  if (remainingBreakpoints < 0) {
    throw new Error("Anthropic requests support at most four prompt cache breakpoints.");
  }
  // Anthropic requires one-hour controls to precede five-minute controls in
  // prompt order. Automatic five-minute controls can follow the last caller
  // one-hour control, including one inside the same message.
  let lastLongCacheMessage = messages.length - 1;
  while (lastLongCacheMessage >= 0 && !countCacheControls(messages[lastLongCacheMessage], "1h")) {
    lastLongCacheMessage -= 1;
  }

  // System block first: it is the longest stable prefix, so it earns a
  // breakpoint ahead of the recent messages.
  let cachedSystem = system;
  if (
    system !== undefined &&
    remainingBreakpoints > 0 &&
    lastLongCacheMessage < 0 &&
    !countCacheControls(system, "1h")
  ) {
    const systemBlocks = toSystemBlocks(system);
    if (systemBlocks.length > 0 && systemBlocks[0]?.cache_control == null) {
      cachedSystem = attachCacheControlToFirstBlock(systemBlocks);
      remainingBreakpoints -= 1;
    }
  }

  // Reserve one breakpoint for the very last non-system message and, when budget
  // allows, the one before it. Walk from the tail so the freshest turns get the
  // breakpoints (older prefix stays a cache read).
  const cachedMessages = messages.map((message) => ({ ...message }));
  const targetIndices: number[] = [];
  for (let index = cachedMessages.length - 1; index >= 0 && targetIndices.length < 2; index -= 1) {
    targetIndices.push(index);
  }
  for (const index of targetIndices) {
    if (remainingBreakpoints <= 0 || index < lastLongCacheMessage) {
      break;
    }
    const target = cachedMessages[index];
    if (!target) {
      continue;
    }
    const updated = attachCacheControlToMessage(target);
    if (updated) {
      cachedMessages[index] = updated;
      remainingBreakpoints -= 1;
    }
  }

  return { system: cachedSystem, messages: cachedMessages };
}

function countCacheControls(value: unknown, ttl?: "1h"): number {
  if (Array.isArray(value)) return value.reduce<number>((count, block) => count + countCacheControls(block, ttl), 0);
  if (!isRecord(value)) return 0;
  const control = value.cache_control;
  const matches = ttl === undefined ? control != null : isRecord(control) && control.ttl === ttl;
  return (matches ? 1 : 0) + countCacheControls(value.content, ttl);
}

function toSystemBlocks(system: string | Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  if (typeof system === "string") {
    return system.trim() ? [{ type: "text", text: system }] : [];
  }
  return system.map((block) => ({ ...block }));
}

function attachCacheControlToFirstBlock(blocks: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  if (blocks.length === 0) {
    return blocks;
  }
  const next = blocks.slice();
  next[0] = { ...next[0], cache_control: { ...ANTHROPIC_EPHEMERAL_CACHE_CONTROL } };
  return next;
}

function attachCacheControlToLastBlock(blocks: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const lastIndex = blocks.length - 1;
  if (lastIndex < 0) {
    return blocks;
  }
  const next = blocks.slice();
  next[lastIndex] = { ...next[lastIndex], cache_control: { ...ANTHROPIC_EPHEMERAL_CACHE_CONTROL } };
  return next;
}

/**
 * Attaches a breakpoint to the last content block of a message, converting a
 * string `content` to block form when needed. Returns `undefined` when the
 * message has no cacheable content (so the caller does not spend a breakpoint).
 */
function attachCacheControlToMessage(message: Record<string, unknown>): Record<string, unknown> | undefined {
  const content = message.content;
  if (typeof content === "string") {
    if (!content.trim()) {
      return undefined;
    }
    return {
      ...message,
      content: [{ type: "text", text: content, cache_control: { ...ANTHROPIC_EPHEMERAL_CACHE_CONTROL } }],
    };
  }
  if (Array.isArray(content) && content.length > 0) {
    const last: unknown = content.at(-1);
    if (
      !isRecord(last) ||
      last.cache_control != null ||
      last.type === "thinking" ||
      last.type === "redacted_thinking"
    ) {
      return undefined;
    }
    const blocks = content.map((block) => (isRecord(block) ? { ...block } : block)) as Array<Record<string, unknown>>;
    return { ...message, content: attachCacheControlToLastBlock(blocks) };
  }
  return undefined;
}

function mapAnthropicMessageContent(
  content: ChatCompletionRequest["messages"][number]["content"],
): Array<Record<string, unknown>> {
  if (typeof content === "string") {
    return content.trim() ? [{ type: "text", text: content }] : [];
  }
  if (!Array.isArray(content)) {
    return [];
  }
  return content.map((block) => mapAnthropicContentBlock(block)).filter(isRecord);
}

function mapAnthropicContentBlock(block: unknown): Record<string, unknown> | undefined {
  if (!isRecord(block)) {
    return undefined;
  }
  if (block.type === "input_text" || block.type === "output_text") {
    const text = String(block.text ?? "");
    return text.trim() ? { type: "text", text } : undefined;
  }
  if (block.type === "text" && typeof block.text === "string" && !block.text.trim()) {
    return undefined;
  }
  if (block.type === "image_url") {
    return mapAnthropicImageBlock(block) ?? undefined;
  }
  // Repairs blocks saved before replies were normalized.
  return block.type === "thinking" ? withAnthropicThinkingText(block) : block;
}

function mapAnthropicImageBlock(block: Record<string, unknown>): Record<string, unknown> | undefined {
  const imageUrl = isRecord(block.image_url) ? block.image_url : undefined;
  const url =
    typeof imageUrl?.url === "string" ? imageUrl.url : typeof block.image_url === "string" ? block.image_url : "";
  if (!url) {
    return undefined;
  }
  const dataUrl = parseImageDataUrl(url);
  if (dataUrl) {
    return {
      type: "image",
      source: { type: "base64", media_type: dataUrl.mediaType, data: dataUrl.data },
    };
  }
  if (/^https?:\/\//i.test(url)) {
    return { type: "image", source: { type: "url", url } };
  }
  return undefined;
}

function parseImageDataUrl(url: string): { mediaType: string; data: string } | undefined {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  if (!match) {
    return undefined;
  }
  const mediaType = match[1]?.trim();
  const data = match[2] ?? "";
  if (!mediaType || !data) {
    return undefined;
  }
  return { mediaType, data };
}

function anthropicContentValue(content: Array<Record<string, unknown>>): string | Array<Record<string, unknown>> {
  if (
    content.length === 1 &&
    content[0]?.type === "text" &&
    typeof content[0].text === "string" &&
    content[0].cache_control == null
  ) {
    return String(content[0].text);
  }
  return content;
}

/** Separate a tool message's tool_reference blocks from its text; undefined when it carries none. */
function splitToolReferences(
  content: ChatCompletionRequest["messages"][number]["content"],
): { references: Array<Record<string, unknown>>; text: string } | undefined {
  if (!Array.isArray(content)) return undefined;
  const references: Array<Record<string, unknown>> = [];
  const text: string[] = [];
  for (const block of content as unknown[]) {
    if (!isRecord(block)) continue;
    if (block.type === "tool_reference" && typeof block.tool_name === "string") {
      references.push({ type: "tool_reference", tool_name: block.tool_name });
    } else if (block.type === "text" && typeof block.text === "string") {
      text.push(block.text);
    }
  }
  return references.length > 0 ? { references, text: text.join("\n") } : undefined;
}

function normalizeAnthropicToolResultContent(
  content: ChatCompletionRequest["messages"][number]["content"],
): string | Array<Record<string, unknown>> {
  if (typeof content === "string") {
    return content;
  }
  const mapped = mapAnthropicMessageContent(content);
  return anthropicContentValue(mapped);
}

function adaptAnthropicMessageResponse(json: Record<string, unknown>): ChatCompletionResponse {
  const content = Array.isArray(json.content) ? json.content.filter(isRecord) : [];
  const text = content
    .filter((block) => block.type === "text")
    .map((block) => String(block.text ?? ""))
    .join("");
  const toolCalls = dedupeToolCalls(
    content
      .filter((block) => block.type === "tool_use")
      .map((block) => ({
        id: String(block.id ?? randomToolCallId()),
        type: "function",
        function: {
          name: String(block.name ?? ""),
          arguments: JSON.stringify(block.input ?? {}),
        },
      })),
  );
  const providerNativeContent = content.filter(isAnthropicReplayContentBlock).map(withAnthropicThinkingText);

  return {
    id: typeof json.id === "string" ? json.id : undefined,
    object: "chat.completion",
    model: typeof json.model === "string" ? json.model : undefined,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: text,
          ...(providerNativeContent.length > 0 ? { provider_native_content: providerNativeContent } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: mapAnthropicStopReason(typeof json.stop_reason === "string" ? json.stop_reason : undefined),
      },
    ],
    usage: normalizeAnthropicUsage(isRecord(json.usage) ? json.usage : undefined),
  };
}

/**
 * A model that hides its thinking (display "omitted", the Claude 5 default) can send a thinking block with no
 * `thinking` field, yet the API requires the field when the block is replayed. The signature carries the content;
 * the text is empty either way. Returns a copy.
 */
function withAnthropicThinkingText(block: Record<string, unknown>): Record<string, unknown> {
  return block.type === "thinking" && typeof block.thinking !== "string" ? { ...block, thinking: "" } : { ...block };
}

function isAnthropicReplayContentBlock(block: Record<string, unknown>): boolean {
  return block.type === "thinking" || block.type === "redacted_thinking";
}

function isAnthropicForcedToolChoice(toolChoice: Record<string, unknown>): boolean {
  return toolChoice.type === "any" || toolChoice.type === "tool";
}

export function normalizeAnthropicUsage(
  usage: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!usage) {
    return undefined;
  }
  const inputTokens = typeof usage.input_tokens === "number" ? usage.input_tokens : undefined;
  const outputTokens = typeof usage.output_tokens === "number" ? usage.output_tokens : undefined;
  const cacheRead = typeof usage.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : undefined;
  const cacheCreation =
    typeof usage.cache_creation_input_tokens === "number" ? usage.cache_creation_input_tokens : undefined;
  // OpenAI semantics: prompt_tokens is the TOTAL input, so Anthropic's separate cache read/write counts are
  // folded in. The cache fields stay exposed because the pricing code reads cache_read_input_tokens as the
  // cached subset of prompt_tokens.
  const promptTokens = inputTokens !== undefined ? inputTokens + (cacheRead ?? 0) + (cacheCreation ?? 0) : undefined;
  return {
    ...(promptTokens !== undefined ? { prompt_tokens: promptTokens } : {}),
    ...(outputTokens !== undefined ? { completion_tokens: outputTokens } : {}),
    ...(promptTokens !== undefined && outputTokens !== undefined ? { total_tokens: promptTokens + outputTokens } : {}),
    ...(cacheRead !== undefined ? { cache_read_input_tokens: cacheRead } : {}),
    ...(cacheCreation !== undefined ? { cache_creation_input_tokens: cacheCreation } : {}),
  };
}

function mergeAnthropicUsage(
  current: Record<string, unknown> | undefined,
  next: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!next) return current;
  return { ...(current ?? {}), ...next };
}

function mapAnthropicStopReason(stopReason: string | undefined): string {
  switch (stopReason) {
    case "tool_use":
      return "tool_calls";
    case "max_tokens":
      return "length";
    default:
      return "stop";
  }
}

function buildAnthropicStreamError(event: Record<string, unknown>, receivedMessageStart: boolean): string {
  const error = isRecord(event.error) ? event.error : event;
  const message =
    typeof error.message === "string" && error.message.trim()
      ? error.message.trim()
      : typeof event.message === "string" && event.message.trim()
        ? event.message.trim()
        : "Anthropic stream returned an error event.";
  const type =
    typeof error.type === "string" && error.type.trim()
      ? error.type.trim()
      : typeof event.error_type === "string" && event.error_type.trim()
        ? event.error_type.trim()
        : undefined;
  const phase = receivedMessageStart ? "after message_start" : "before message_start";
  return `Anthropic stream error ${phase}: ${type ? `${type}: ` : ""}${message}`;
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

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (isRecord(value)) {
    return value;
  }
  if (typeof value !== "string") {
    return {};
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeJsonString(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value));
  } catch {
    return value || "{}";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function toPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? { ...value } : undefined;
}

function randomToolCallId(): string {
  return `call_${Math.random().toString(36).slice(2, 10)}`;
}

async function* streamJsonSseResponse(response: Response): AsyncGenerator<Record<string, unknown>> {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!response.body) {
    const json = await parseProviderJsonResponse<Record<string, unknown>>("messages stream", response);
    yield json;
    return;
  }
  if (!contentType.includes("text/event-stream")) {
    const json = await parseProviderJsonResponse<Record<string, unknown>>("messages stream", response);
    yield json;
    return;
  }

  yield* streamSsePayloads(response.body, {
    maxBytes: MAX_ANTHROPIC_SSE_BYTES,
    maxEvents: MAX_ANTHROPIC_SSE_EVENTS,
    label: "messages stream",
  });
}
