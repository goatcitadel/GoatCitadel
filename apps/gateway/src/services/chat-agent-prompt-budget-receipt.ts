import type {
  ChatCompletionRequest,
  ChatNormalizationProfile,
  ChatPromptContextBudgetReceipt,
  ChatToolRunRecord,
  ChatTurnExecutionProfile,
} from "@goatcitadel/contracts";
import { canonicalJsonString } from "@goatcitadel/contracts";
import { estimateTokensFromText } from "@goatcitadel/memory-core";
import { z } from "zod";
import { isOpenEndedReply, OPEN_ENDED_ANSWER_ROOM_TOKENS } from "./chat-open-ended-reply.js";
import { stripDeferredToolLoading } from "./llm-deferred-tool-loading.js";

const modelVisibleContextBudgetCaveat =
  "Estimate only. Provider-added context and tokenizer differences are not measured; this is not reported usage or execution authority.";

const pendingContextBudgetSchema = z.object({
  basis: z.literal("next_provider_request_estimate"),
  providerId: z.string().nullable(),
  model: z.string().nullable(),
  contextWindowTokens: z.number().int().positive().nullable(),
  estimatedInputTokens: z.number().int().positive(),
  outputReservedTokens: z.number().int().positive().nullable(),
  remainingInputTokens: z.number().int().nonnegative().nullable(),
});

export function readPendingContextBudget(
  value: unknown,
): ReturnType<typeof buildModelVisibleContextBudget> | undefined {
  const parsed = pendingContextBudgetSchema.safeParse(value);
  return parsed.success ? { ...parsed.data, caveat: modelVisibleContextBudgetCaveat } : undefined;
}

/** Shared estimator for missing provider usage and on-demand context visibility. */
export function estimateFirstProviderRequestInputTokens(request: ChatCompletionRequest): number {
  const serialized = canonicalJsonString({
    messages: request.messages,
    tools: request.tools ?? [],
    toolChoice: request.tool_choice ?? null,
    memory: request.memory ?? null,
    reasoning: request.reasoning ?? null,
    verbosity: request.verbosity ?? null,
  });
  const structuralOverhead = request.messages.length * 4 + (request.tools?.length ?? 0) * 8 + 3;
  return Math.max(1, estimateTokensFromText(serialized) + structuralOverhead);
}

// The server encodes images separately. Their base64 transport size is unrelated to vision tokens.
const ESTIMATED_TOKENS_PER_IMAGE = 1_024;

export function estimateLocalChatInput(request: ChatCompletionRequest): number {
  const prepared = stripDeferredToolLoading(request);
  let imageTokens = 0;
  const messages = prepared.messages.map((message) => {
    if (!Array.isArray(message.content)) return message;
    const content = message.content.filter((part) => part.type !== "image_url");
    imageTokens += (message.content.length - content.length) * ESTIMATED_TOKENS_PER_IMAGE;
    return { ...message, content };
  });
  const schemaTokens = request.response_format
    ? estimateTokensFromText(canonicalJsonString(request.response_format))
    : 0;
  return estimateFirstProviderRequestInputTokens({ ...prepared, messages }) + imageTokens + schemaTokens;
}

export function buildModelVisibleContextBudget(request: ChatCompletionRequest, contextWindow?: number) {
  const contextWindowTokens = positiveIntegerOrNull(contextWindow);
  // A reply without a size limit still needs the room a request must leave for it.
  const outputReservedTokens = positiveIntegerOrNull(
    request.max_tokens ?? (isOpenEndedReply(request) ? OPEN_ENDED_ANSWER_ROOM_TOKENS : undefined),
  );
  const estimatedInputTokens = estimateFirstProviderRequestInputTokens(request);
  return {
    basis: "next_provider_request_estimate" as const,
    providerId: request.providerId ?? null,
    model: request.model ?? null,
    contextWindowTokens,
    estimatedInputTokens,
    outputReservedTokens,
    remainingInputTokens:
      contextWindowTokens === null || outputReservedTokens === null
        ? null
        : Math.max(0, contextWindowTokens - estimatedInputTokens - outputReservedTokens),
    caveat: modelVisibleContextBudgetCaveat,
  };
}

function positiveIntegerOrNull(value: number | undefined): number | null {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export interface BuildPromptContextBudgetReceiptInput {
  readonly executionProfile: ChatTurnExecutionProfile;
  readonly messages: ChatCompletionRequest["messages"];
  readonly tools?: readonly Record<string, unknown>[];
  readonly toolRuns?: readonly ChatToolRunRecord[];
}

export function shouldCapturePromptContextBudgetReceipt(input: {
  readonly debugEnabled: boolean;
  readonly executionProfile: ChatTurnExecutionProfile;
  readonly normalizationProfile: ChatNormalizationProfile;
}): boolean {
  return (
    input.debugEnabled || input.executionProfile === "quick_web" || input.normalizationProfile === "prompt_pack_harness"
  );
}

export function buildPromptContextBudgetReceipt(
  input: BuildPromptContextBudgetReceiptInput,
): ChatPromptContextBudgetReceipt {
  const systemText = stringifyMessages(input.messages.filter((message) => message.role === "system"));
  const historyText = stringifyMessages(
    input.messages.filter((message) => message.role !== "system" && message.role !== "tool"),
  );
  const toolMessages = input.messages.filter((message) => message.role === "tool");
  const toolSchemaText = stringifyUnknown(input.tools ?? []);
  const toolResultText =
    toolMessages.length > 0
      ? stringifyMessages(toolMessages)
      : stringifyUnknown((input.toolRuns ?? []).map((run) => run.result ?? run.error ?? ""));
  const charCounts = {
    system: systemText.length,
    history: historyText.length,
    toolSchemas: toolSchemaText.length,
    toolResults: toolResultText.length,
    total: systemText.length + historyText.length + toolSchemaText.length + toolResultText.length,
  };
  const tokenEstimates = {
    system: estimateTokensFromText(systemText),
    history: estimateTokensFromText(historyText),
    toolSchemas: estimateTokensFromText(toolSchemaText),
    toolResults: estimateTokensFromText(toolResultText),
    total: 0,
  };
  tokenEstimates.total =
    tokenEstimates.system + tokenEstimates.history + tokenEstimates.toolSchemas + tokenEstimates.toolResults;
  return {
    executionProfile: input.executionProfile,
    messageCount: input.messages.length,
    toolSchemaCount: input.tools?.length ?? 0,
    toolResultCount: input.toolRuns?.filter((run) => run.result || run.error).length ?? 0,
    charCounts,
    tokenEstimates,
  };
}

function stringifyMessages(messages: ChatCompletionRequest["messages"]): string {
  return messages.map((message) => `${message.role.toUpperCase()}: ${stringifyUnknown(message.content)}`).join("\n\n");
}

function stringifyUnknown(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}
