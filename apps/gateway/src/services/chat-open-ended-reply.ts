import { canonicalJsonString, type ChatCompletionRequest } from "@goatcitadel/contracts";
import { estimateTokensFromText } from "@goatcitadel/memory-core";
import { stripDeferredToolLoading } from "./llm-deferred-tool-loading.js";

/**
 * A Chat reply without a size or time limit of its own: the model ends it. Its time limit covers only the wait for the
 * first output. After that the stall watchdog ends a reply that stops moving, and the person can stop it at any time.
 */
const OPEN_ENDED_REPLY = Symbol("goatcitadel.chatOpenEndedReply");

type OpenEndedMarked = { [OPEN_ENDED_REPLY]?: true };

/** The transport needs some number. A reply that is still moving never gets near this one. */
export const OPEN_ENDED_TRANSPORT_TIMEOUT_MS = 24 * 60 * 60_000;

/** The room a request must leave in the model's context window for an answer nobody sized. */
export const OPEN_ENDED_ANSWER_ROOM_TOKENS = 4_096;

/** For a model whose own limit is not known. A provider that allows less says so, and the request is sent again. */
const UNKNOWN_MODEL_OUTPUT_TOKENS = 32_000;

/** Prompt estimates run low on dense text. */
const PROMPT_ESTIMATE_MARGIN = 1.1;
const CHAT_TEMPLATE_TOKENS = 512;

/** Enumerable symbols survive internal request spreads but never reach JSON. */
export function markOpenEndedReply<T extends ChatCompletionRequest>(request: T): T {
  return { ...request, [OPEN_ENDED_REPLY]: true };
}

export function isOpenEndedReply(request: Partial<ChatCompletionRequest>): boolean {
  return (request as OpenEndedMarked)[OPEN_ENDED_REPLY] === true;
}

const PROGRESS_ONLY_FRAME = Symbol("goatcitadel.chatProgressOnlyFrame");

/** A stream frame that says the model is still thinking, and holds nothing it wrote. */
export function markProgressOnlyFrame(frame: Record<string, unknown>): Record<string, unknown> {
  return { ...frame, [PROGRESS_ONLY_FRAME]: true };
}

export function isProgressOnlyFrame(frame: Record<string, unknown>): boolean {
  return (frame as { [PROGRESS_ONLY_FRAME]?: true })[PROGRESS_ONLY_FRAME] === true;
}

/**
 * The most the model can write after this prompt, for a provider that insists on a number. A prompt that leaves no room
 * still gets a valid number, so the provider refuses it in its own words and a backup model can take over.
 */
export function resolveFullOutputTokenCap(input: {
  readonly outputTokenLimit?: number;
  readonly contextWindowTokens?: number;
  readonly promptTokens: number;
}): number {
  const limit = Math.floor(input.outputTokenLimit || UNKNOWN_MODEL_OUTPUT_TOKENS);
  if (!input.contextWindowTokens) return limit;
  const room = estimateReplyRoom(input.contextWindowTokens, input.promptTokens);
  return Math.max(1, Math.min(limit, room));
}

/** Includes a margin for tokenizer differences and room for the provider's chat template. */
export function estimateReplyRoom(contextWindowTokens: number, promptTokens: number): number {
  return Math.floor(contextWindowTokens - promptTokens * PROMPT_ESTIMATE_MARGIN - CHAT_TEMPLATE_TOKENS);
}

/** Even a very small local window needs enough room for its template and an answer. */
export function lastUsablePromptSize(contextWindowTokens: number): number {
  return Math.max(1, Math.floor((contextWindowTokens - CHAT_TEMPLATE_TOKENS - 1) / PROMPT_ESTIMATE_MARGIN));
}

interface ReplyModelLimits {
  getModelContextWindow(providerId: string, model: string): number | undefined;
  getModelOutputTokenLimit?(providerId: string, model: string): number | undefined;
}

interface ReplyTarget {
  readonly providerId?: string;
  readonly model?: string;
}

/**
 * Attached context is admitted against a number, so an open-ended reply gets half of what the prompt leaves in the
 * smallest window it may be answered from. The other half is for what preparation still adds and for hidden thinking.
 * It is never more than any of those models can write.
 */
export function sizeAdmittedReply(
  models: ReplyModelLimits,
  route: { readonly fallback?: ReplyTarget; readonly fallbacks?: readonly ReplyTarget[] } | undefined,
  request: ChatCompletionRequest,
  reservedTokens: number,
): number {
  if (!isOpenEndedReply(request)) return reservedTokens;
  const targets: ReplyTarget[] = [request, ...(route?.fallbacks ?? (route?.fallback ? [route.fallback] : []))];
  const { messages, tools } = stripDeferredToolLoading(request);
  const promptTokens = estimateTokensFromText(canonicalJsonString({ messages, tools: tools ?? [] }));
  const known = targets.flatMap(({ providerId, model }) => (providerId && model ? [{ providerId, model }] : []));
  const rooms = known.flatMap(({ providerId, model }) => {
    const window = models.getModelContextWindow(providerId, model);
    return window ? [Math.floor((window - promptTokens) / 2)] : [];
  });
  const limits = known.flatMap(({ providerId, model }) => models.getModelOutputTokenLimit?.(providerId, model) || []);
  const room = rooms.length ? Math.max(reservedTokens, Math.min(...rooms)) : reservedTokens;
  return Math.min(room, ...limits);
}
