import type {
  AssemblyParticipantModel,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ModelUsageAttributionContext,
  ModelUsageEventRecord,
} from "@goatcitadel/contracts";
import { isAuthoritativeModelUsageAccountingError, logger } from "@goatcitadel/gateway-core";
import { estimateTokensFromText } from "@goatcitadel/memory-core";
import type { AsyncStorage } from "@goatcitadel/storage";
import { wasRejectedBeforeUsage } from "./automatic-background-budget.js";
import { readModelCalls, valueOfModelCall } from "./chat-goal-run-use.js";
import { readCitadelWardDispatchReason } from "./chat-route-local-ward.js";
import { extractCompletionText } from "./chat-turn-planning-helpers.js";
import { readDailySpendingRefusal } from "./daily-spending-limit.js";
import {
  MAX_CHAT_COMPLETION_TIMEOUT_MS,
  classifyProviderFailure,
  type ProviderFailureClass,
} from "./llm-completion-helpers.js";
import { estimateListPriceUsd } from "./llm-pricing.js";
import type { LlmService } from "./llm-service.js";
import { estimateSubscriptionReferenceUsd } from "./subscription-reference-pricing.js";

const log = logger.child("project-code-review");
const UNKNOWN_WINDOW_TOKENS = 128_000;
const UNKNOWN_OUTPUT_TOKENS = 16_000;
/** The token estimate leaves out indentation and line breaks, so a provider counts more than it says. */
const ESTIMATE_SHARE = 0.8;
/** The rest of what a model can take in is for the instructions and the findings it checks. */
const MATERIAL_SHARE = 0.75;
/** With less room than this a model that thinks first is likely to be cut off, and the call would be paid for nothing. */
const SMALLEST_ANSWER_TOKENS = 10_000;

const COST_NOT_RECORDED = "GoatCitadel couldn't record what this model call cost, so it ended the review.";
const LIMIT_REACHED = "The spending limit leaves too little for this model to read the changes and answer.";
const LIMIT_UNCLEAR =
  "An earlier model call ended without saying what it used. Counted at the most it can have cost, it leaves too little of the spending limit for this model.";
const CUT_OFF = "The model stopped before its answer was complete. Try again, or pick another model.";
const UNREADABLE = "GoatCitadel couldn't read the model's answer. Try again, or pick another model.";
const NOT_IN_TIME = "The model didn't answer within 30 minutes. Try again, or pick another model.";
const NO_ANSWER = "The model provider didn't answer. Try again.";
const FAILED = "The call to this model failed. Try again, or pick another model.";
const FAILURES: Partial<Record<ProviderFailureClass, string>> = {
  auth_denial: "The model provider needs you to sign in again. Check it in Settings › Models.",
  business_denial:
    "The model provider turned the request down for account reasons, such as no credit left or a model the plan does not include.",
  context_overflow:
    "The changes are longer than this model can read at once. Pick a model that reads more, or commit part of them first.",
  rate_limited: "The model provider is limiting how often it takes requests. Try again later, or pick another model.",
  transient: NO_ANSWER,
};

export interface ReviewModelHost {
  createChatCompletion(
    request: ChatCompletionRequest,
    attribution: ModelUsageAttributionContext,
  ): Promise<ChatCompletionResponse>;
  llm: Pick<
    LlmService,
    "getModelContextWindow" | "getModelOutputTokenLimit" | "getModelTokenMultiplier" | "getDispatchReasoningEfforts"
  >;
  storage: Pick<AsyncStorage, "modelUsageEvents">;
}

export interface ReviewModelCall {
  participant: AssemblyParticipantModel;
  stage: "S1_submit" | "S2_blind_review";
  messages: ChatCompletionRequest["messages"];
  assemblyRunId: string;
  workspaceId: string;
  costLimitUsd?: number;
  /** The most that one try of each model asked so far can have cost, by participant. */
  mostUsd: Map<string, number>;
  signal: AbortSignal;
}

type ModelRoute = Pick<AssemblyParticipantModel, "providerId" | "model">;

export interface ReviewModelFailure {
  failure: string;
  /** No other model may be asked after this. */
  endsReview?: true;
}

export type ReviewModelReply = (ModelRoute & { text: string; failure?: undefined }) | ReviewModelFailure;

export interface ReviewModelSize {
  outputTokens: number;
  /** How much of the changes it can read, counted the way `ReviewMaterial` counts. */
  materialTokens: number;
  /** What a provider may count for each estimated token. */
  tokensPerEstimate: number;
}

export function sizeReviewModel(llm: ReviewModelHost["llm"], { providerId, model }: ModelRoute): ReviewModelSize {
  const window = llm.getModelContextWindow(providerId, model) ?? UNKNOWN_WINDOW_TOKENS;
  const outputTokens = Math.min(
    llm.getModelOutputTokenLimit(providerId, model) ?? UNKNOWN_OUTPUT_TOKENS,
    Math.floor(window / 4),
  );
  const tokensPerEstimate = llm.getModelTokenMultiplier(providerId, model) / ESTIMATE_SHARE;
  return {
    outputTokens,
    materialTokens: Math.floor(((window - outputTokens) * MATERIAL_SHARE) / tokensPerEstimate),
    tokensPerEstimate,
  };
}

/** Asks one model, without tools. Rejects only when the review is stopped; any other failure comes back in words. */
export async function askReviewModel(host: ReviewModelHost, call: ReviewModelCall): Promise<ReviewModelReply> {
  const { participant, signal } = call;
  const { providerId, model } = participant;
  const size = sizeReviewModel(host.llm, participant);
  const { outputTokens, failure } = await outputWithinLimit(host.storage, call, size);
  if (failure !== undefined) return { failure };
  signal.throwIfAborted();
  const askedAt = performance.now();
  try {
    const canThinkHard =
      outputTokens >= SMALLEST_ANSWER_TOKENS &&
      host.llm.getDispatchReasoningEfforts(providerId, model)?.includes("high") === true;
    const response = await host.createChatCompletion(
      {
        providerId,
        model,
        messages: call.messages,
        stream: false,
        max_tokens: outputTokens,
        ...(canThinkHard ? { reasoning: { effort: "high" } } : {}),
        timeoutMs: MAX_CHAT_COMPLETION_TIMEOUT_MS,
        // Memory stays off. The workspace is named so that its hooks and Wards govern the call.
        memory: { enabled: false, mode: "off", workspace: call.workspaceId },
        signal,
      },
      attributionFor(call),
    );
    signal.throwIfAborted();
    return readReply(response, participant);
  } catch (error) {
    signal.throwIfAborted();
    log.warn("a code review's model call failed", { providerId, model, error });
    return isAuthoritativeModelUsageAccountingError(error)
      ? { failure: COST_NOT_RECORDED, endsReview: true }
      : { failure: describeFailure(error, performance.now() - askedAt) };
  }
}

/** For a reply that holds no answer to the question that was asked. */
export const UNREADABLE_REPLY: ReviewModelFailure = { failure: UNREADABLE };

function readReply(response: ChatCompletionResponse, { providerId, model }: ModelRoute): ReviewModelReply {
  if (response.choices?.[0]?.finish_reason === "length") return { failure: CUT_OFF };
  // A hook may have sent the call to another model.
  const { primaryProviderId = providerId, primaryModel = model } = response.routing ?? {};
  return { text: extractCompletionText(response), providerId: primaryProviderId, model: primaryModel };
}

/** The longest answer that the review's own limit can still pay for, or why it can't pay for a useful one. */
async function outputWithinLimit(
  storage: ReviewModelHost["storage"],
  { participant, messages, assemblyRunId, costLimitUsd, mostUsd }: ReviewModelCall,
  { outputTokens, tokensPerEstimate }: ReviewModelSize,
): Promise<{ outputTokens: number; failure?: undefined } | { outputTokens?: undefined; failure: string }> {
  if (costLimitUsd === undefined) return { outputTokens };
  let usedUsd = 0;
  let unclearUsd = 0;
  for await (const event of readModelCalls(storage, { assemblyRunId })) {
    if (isUseUnknown(event)) unclearUsd += mostUsd.get(event.agentId ?? "") ?? 0;
    else usedUsd += valueOfModelCall(event);
  }
  const leftUsd = costLimitUsd - usedUsd - unclearUsd;
  const refusal = { failure: unclearUsd > 0 ? LIMIT_UNCLEAR : LIMIT_REACHED };
  const inputTokens = Math.ceil(
    estimateTokensFromText(messages.map(({ content }) => String(content)).join("\n")) * tokensPerEstimate,
  );
  const fullUsd = priceOf(participant, inputTokens, outputTokens);
  if (fullUsd === undefined) return leftUsd > 0 ? { outputTokens } : refusal;
  const inputUsd = priceOf(participant, inputTokens, 0) ?? fullUsd;
  const share = fullUsd <= leftUsd ? 1 : (leftUsd - inputUsd) / (fullUsd - inputUsd);
  const affordable = Math.floor(share * outputTokens);
  if (affordable < Math.min(outputTokens, SMALLEST_ANSWER_TOKENS)) return refusal;
  mostUsd.set(participant.participantId, Math.min(fullUsd, leftUsd));
  return { outputTokens: affordable };
}

/** A provider can bill a call that broke off, and one that it answered without a count of tokens. */
function isUseUnknown(event: ModelUsageEventRecord): boolean {
  if (event.costUsd !== undefined || (event.inputTokens !== undefined && event.outputTokens !== undefined))
    return false;
  return event.dispatchReconciliation !== "confirmed_not_dispatched" && !wasRejectedBeforeUsage(event);
}

function priceOf({ providerId, model }: ModelRoute, inputTokens: number, outputTokens: number): number | undefined {
  const call = { providerId, model, inputTokens, outputTokens };
  return estimateSubscriptionReferenceUsd(call) ?? estimateListPriceUsd(call);
}

function attributionFor(call: ReviewModelCall): ModelUsageAttributionContext {
  const { participantId, providerId, model } = call.participant;
  return {
    operationId: ["assembly", call.assemblyRunId, "round-1", call.stage, participantId, "code-review"]
      .map(encodeURIComponent)
      .join(":"),
    parentOperationId: `assembly:${encodeURIComponent(call.assemblyRunId)}`,
    callKind: "assembly_participant",
    requestedProviderId: providerId,
    requestedModelId: model,
    workspaceId: call.workspaceId,
    agentId: participantId,
    workerId: participantId,
    assemblyRunId: call.assemblyRunId,
    assemblyRoundIndex: 1,
    assemblyStage: call.stage,
  };
}

/** Plain words for the person. A provider's own message can hold anything, so it only goes to the log. */
function describeFailure(cause: unknown, waitedMs: number): string {
  const refusal = readDailySpendingRefusal(cause);
  if (refusal) return refusal.message;
  const ward = readCitadelWardDispatchReason(cause);
  if (ward === "citadel_ward_route_local_unavailable") {
    return "A Ward in this Citadel allows only models that run on this computer. Pick a local model.";
  }
  if (ward) return "A Ward in this Citadel blocks this model's provider. Pick another model.";
  const error = cause instanceof Error ? cause : new Error(String(cause));
  // Every timeout arrives here as one of the whole 30 minutes, also a connection's or a provider's own.
  if (/timed out/iu.test(error.message)) {
    return waitedMs < MAX_CHAT_COMPLETION_TIMEOUT_MS - 60_000 ? NO_ANSWER : NOT_IN_TIME;
  }
  return FAILURES[classifyProviderFailure(error)] ?? FAILED;
}
