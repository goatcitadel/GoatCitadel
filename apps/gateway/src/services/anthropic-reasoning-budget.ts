import type { ChatCompletionReasoningEffort, ChatCompletionRequest } from "@goatcitadel/contracts";
import { isOpenEndedReply } from "./chat-open-ended-reply.js";
import { readPreferredEffort } from "./llm-preferred-effort.js";
import type { LlmReasoningProfileResolution } from "./llm-reasoning-profile.js";

export type AnthropicThinkingMode =
  | "manual"
  | "adaptive_opt_in"
  | "adaptive_default_disable_supported"
  | "adaptive_default_between_tools"
  | "adaptive_always_on";

export type AnthropicEffort = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * The version as one number, 506 for `claude-opus-5-6`, `anthropic/claude-opus-5.6` or
 * `us.anthropic.claude-opus-5-6`. The date in an id such as `claude-opus-4-20250514` is not a version.
 */
function readClaudeVersion(model: string): { family: string; version: number } | undefined {
  const match = /claude-(opus|sonnet|haiku)-(\d{1,2})(?:[.-](\d{1,2}))?(?!\d)/u.exec(model.toLowerCase());
  return match ? { family: match[1]!, version: Number(match[2]) * 100 + Number(match[3] ?? 0) } : undefined;
}

function isFableOrMythos(model: string): boolean {
  return /fable|mythos/iu.test(model);
}

/** Anthropic's "Thinking types by model": a thinking type that a model does not take is a 400. */
export function resolveAnthropicThinkingMode(model: string): AnthropicThinkingMode {
  if (isFableOrMythos(model)) return "adaptive_always_on";
  const claude = readClaudeVersion(model);
  if (!claude || claude.version < 406) return "manual";
  if (claude.version < 500) return "adaptive_opt_in";
  switch (`${claude.family} ${claude.version}`) {
    case "opus 500":
    case "sonnet 500":
    case "haiku 505":
      return "adaptive_default_disable_supported";
    case "sonnet 505":
      return "adaptive_default_between_tools";
    default:
      // This mode sends no thinking type at all, so it is also the safe one for a model newer than this list.
      return "adaptive_always_on";
  }
}

/**
 * The effort a request runs at: the one it names or, on a model that thinks without being asked, the one GoatCitadel
 * prefers for its own call, else Anthropic's default. Opus 5.5, Opus 5.6 and Sonnet 5.6 can't stop thinking, so they
 * run at their default when it is off. Refusing Off there would end the chats and scheduled work that use it; only
 * Fable and Mythos refuse it, in resolveAnthropicEffort.
 */
export function resolveAnthropicRequestEffort(
  effort: ChatCompletionReasoningEffort | undefined,
  model: string,
  preferredEffort?: ChatCompletionReasoningEffort,
): ChatCompletionReasoningEffort | undefined {
  const thinkingMode = resolveAnthropicThinkingMode(model);
  const thinksWhenOff = thinkingMode === "adaptive_always_on" && !isFableOrMythos(model);
  if (effort && (effort !== "none" || !thinksWhenOff)) return effort;
  if (thinkingMode === "manual" || thinkingMode === "adaptive_opt_in") return undefined;
  if (preferredEffort) return preferredEffort;
  const claude = readClaudeVersion(model);
  if (!claude) return "high";
  return claude.family === "haiku" || claude.version >= (claude.family === "opus" ? 505 : 506) ? "medium" : "high";
}

/**
 * The adapter sends a model that thinks without being asked, or in spite of Off, the effort it runs at. The receipt,
 * the usage record and the guard before each dispatch have to name that one, not what the request said.
 */
export function withSentAnthropicEffort(
  profile: LlmReasoningProfileResolution,
  model: string,
): LlmReasoningProfileResolution {
  const { request, receipt, attribution } = profile;
  const named = request.reasoning?.effort;
  const sent = resolveAnthropicRequestEffort(named, model, readPreferredEffort(request));
  if (!sent || sent === named) return profile;
  const recorded = { ...attribution, dispatchedReasoningEffort: sent };
  if (!receipt) return { ...profile, attribution: recorded };
  // There is a receipt only when an effort was named, and Off is the only one that gets replaced.
  const disposition = "provider_default";
  const reasonCode = "model_cannot_turn_reasoning_off";
  return {
    ...profile,
    receipt: { ...receipt, actual: sent, providerEffort: sent, disposition, reasonCode },
    attribution: { ...recorded, reasoningDisposition: disposition, reasoningReasonCode: reasonCode },
  };
}

/**
 * Claude 4.7 and later, Fable and Mythos answer 400 to a chosen temperature, top_p or top_k.
 * Earlier models take them while they are not thinking.
 */
export function anthropicModelRejectsSamplingControls(model: string): boolean {
  return isFableOrMythos(model) || (readClaudeVersion(model)?.version ?? 0) >= 407;
}

export function resolveAnthropicEffort(input: {
  effort: ChatCompletionReasoningEffort;
  model: string;
}): AnthropicEffort | undefined {
  if (input.effort === "none") {
    if (isFableOrMythos(input.model)) {
      throw new Error(`Anthropic model ${input.model} cannot honor an explicit reasoning-off request.`);
    }
    return undefined;
  }
  if (input.effort === "ultra") {
    throw new Error("Anthropic Messages does not support the ultra reasoning effort.");
  }
  // Opus 4.6, Sonnet 4.6 and Mythos Preview take max but not xhigh.
  if (
    input.effort === "xhigh" &&
    (readClaudeVersion(input.model)?.version === 406 || input.model.toLowerCase().includes("mythos-preview"))
  ) {
    throw new Error(`Anthropic model ${input.model} does not support xhigh reasoning effort.`);
  }
  return input.effort;
}

export function resolveAnthropicThinkingBudgetTokens(effort: ChatCompletionReasoningEffort): number | undefined {
  switch (effort) {
    case "none":
      return undefined;
    case "low":
      return 1_024;
    case "medium":
      return 4_096;
    case "high":
      return 8_192;
    case "xhigh":
      return 16_384;
    case "max":
      return 32_768;
    case "ultra":
      return 65_536;
  }
}

export function resolveAnthropicMaxTokensForVisibleOutput(input: {
  effort: ChatCompletionReasoningEffort;
  visibleOutputTokenBudget: number;
}): number {
  if (!Number.isSafeInteger(input.visibleOutputTokenBudget) || input.visibleOutputTokenBudget <= 0) {
    throw new TypeError("Anthropic visible output token budget must be a positive safe integer.");
  }
  return (resolveAnthropicThinkingBudgetTokens(input.effort) ?? 0) + input.visibleOutputTokenBudget;
}

const VISIBLE_ANSWER_CAP = Symbol("goatcitadel.chatVisibleAnswerCap");
const LOCAL_TOTAL_CAP = Symbol("goatcitadel.localAnthropicTotalCap");

type VisibleAnswerCapMarked = { [VISIBLE_ANSWER_CAP]?: true };
type LocalTotalCapMarked = { [LOCAL_TOTAL_CAP]?: true };

/**
 * Marks a request whose `max_tokens` is a visible-answer allowance (Chat's execution
 * budget), not a total that already holds thinking. Enumerable symbols survive internal
 * request spreads but never JSON/wire output.
 */
export function markChatVisibleAnswerCap<T extends ChatCompletionRequest>(request: T): T {
  return { ...request, [VISIBLE_ANSWER_CAP]: true };
}

export function isChatVisibleAnswerCap(request: Partial<ChatCompletionRequest>): boolean {
  return (request as VisibleAnswerCapMarked)[VISIBLE_ANSWER_CAP] === true;
}

/**
 * Chat sizes `max_tokens` for the visible answer, but Anthropic's `max_tokens` also has
 * to hold hidden thinking, and the Messages adapter fails closed when it cannot. A cap
 * marked as a visible-answer allowance always gets the effort's thinking budget added,
 * using the same default effort the adapter applies when Chat sent none. An unmarked
 * cap is a caller-sized total (for example model-council synthesis) and is kept, unless
 * it cannot hold the thinking budget at all, in which case the budget is added so the
 * request does not fail closed. Clamped to the model's output limit when one is known.
 */
export function sizeChatOutputCapForAnthropicThinking(input: {
  maxTokens?: number;
  effort?: ChatCompletionReasoningEffort;
  model: string;
  outputTokenLimit?: number;
  visibleAnswerCap?: boolean;
}): number | undefined {
  if (input.maxTokens === undefined) return undefined;
  const effort = resolveAnthropicRequestEffort(input.effort, input.model);
  const thinkingBudgetTokens = effort ? resolveAnthropicThinkingBudgetTokens(effort) : undefined;
  if (thinkingBudgetTokens === undefined) return input.maxTokens;
  if (!input.visibleAnswerCap && input.maxTokens > thinkingBudgetTokens) return input.maxTokens;
  const sized = thinkingBudgetTokens + input.maxTokens;
  return input.outputTokenLimit !== undefined && input.outputTokenLimit > 0
    ? Math.min(sized, Math.floor(input.outputTokenLimit))
    : sized;
}

/**
 * The cap that is sent. A caller that named no effort, or turned thinking off, sized its cap for the answer alone. On
 * a model that thinks anyway, a cap too small to hold that thinking gets room for it on top, and the cap of a call
 * with a preferred effort always does.
 */
export function resolveAnthropicOutputTokenCap(
  request: Pick<ChatCompletionRequest, "max_tokens" | "reasoning">,
  model: string,
): number | undefined {
  const named = request.reasoning?.effort;
  if (named && named !== "none") return request.max_tokens;
  // Already sized for this model's thinking and fitted to the context window. More would no longer fit.
  if (isOpenEndedReply(request) || (request as LocalTotalCapMarked)[LOCAL_TOTAL_CAP]) return request.max_tokens;
  const preferredEffort = readPreferredEffort(request);
  return sizeChatOutputCapForAnthropicThinking({
    maxTokens: request.max_tokens,
    effort: resolveAnthropicRequestEffort(named, model, preferredEffort),
    model,
    visibleAnswerCap: preferredEffort !== undefined,
  });
}

/** Fit the adapter's total, including implicit thinking. Never reduce the effort to make an answer fit. */
export function fitLocalAnthropicReply<T extends ChatCompletionRequest>(
  request: T,
  model: string,
  ceiling: number,
): T | undefined {
  const effort = resolveAnthropicRequestEffort(request.reasoning?.effort, model, readPreferredEffort(request));
  const thinking = effort ? resolveAnthropicThinkingBudgetTokens(effort) : undefined;
  const maxTokens = Math.min(resolveAnthropicOutputTokenCap(request, model) ?? ceiling, ceiling);
  if (maxTokens <= (thinking ?? 0)) return undefined;
  // Request spreads preserve this mark through admission. The adapter must not add preferred thinking twice.
  return { ...request, max_tokens: maxTokens, [LOCAL_TOTAL_CAP]: true };
}

export function assertAnthropicThinkingFitsMaxTokens(input: {
  effort: ChatCompletionReasoningEffort;
  maxTokens: number;
}): void {
  const thinkingBudgetTokens = resolveAnthropicThinkingBudgetTokens(input.effort);
  if (thinkingBudgetTokens === undefined) {
    return;
  }
  if (!Number.isSafeInteger(input.maxTokens) || input.maxTokens <= thinkingBudgetTokens) {
    throw new Error(
      `Anthropic max_tokens must be greater than the ${thinkingBudgetTokens}-token thinking budget for ${input.effort} reasoning.`,
    );
  }
}
