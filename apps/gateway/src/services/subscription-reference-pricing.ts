import { resolveLongPromptRates, resolveModelPricingLineage, type ModelPricingLineage } from "./llm-pricing.js";

/** Subscription sign-ins, and the provider whose public API sells the same models. */
const API_PROVIDER_BY_SUBSCRIPTION: Readonly<Record<string, string>> = {
  "openai-codex": "openai",
  "claude-code": "anthropic",
  "claude-code-cli": "anthropic",
};

/**
 * Output tokens set aside for a subscription call that sends no output limit: ChatGPT sign-in rejects one and the
 * Claude Code CLI has none. It is an allowance, not a cap. The call then counts at the tokens it really used.
 */
export const SUBSCRIPTION_OUTPUT_TOKEN_ALLOWANCE = 3_000;

/**
 * What a subscription's model costs on the matching public API. A subscription sends no bill per call, so this never
 * becomes a recorded cost; it only gives automatic learning a size to hold against its daily allowance.
 */
export function resolveSubscriptionReferencePricing(
  providerId: string | undefined,
  model: string | undefined,
): ModelPricingLineage | undefined {
  return resolveModelPricingLineage(apiProviderFor(providerId), model);
}

export function estimateSubscriptionReferenceUsd(input: {
  providerId: string | undefined;
  model: string | undefined;
  inputTokens: number;
  outputTokens: number;
}): number | undefined {
  const { inputTokens, outputTokens } = input;
  const pricing = resolveSubscriptionReferencePricing(input.providerId, input.model);
  if (!pricing || !isTokenCount(inputTokens) || !isTokenCount(outputTokens)) return undefined;
  const longPrompt = resolveLongPromptRates(apiProviderFor(input.providerId), input.model, inputTokens);
  return (
    (inputTokens * (longPrompt?.inputUsdPerMillion ?? pricing.inputRateUsdPerMillion) +
      outputTokens * (longPrompt?.outputUsdPerMillion ?? pricing.outputRateUsdPerMillion)) /
    1_000_000
  );
}

function apiProviderFor(providerId: string | undefined): string | undefined {
  const id = providerId?.trim().toLowerCase() ?? "";
  return Object.hasOwn(API_PROVIDER_BY_SUBSCRIPTION, id) ? API_PROVIDER_BY_SUBSCRIPTION[id] : undefined;
}

function isTokenCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}
