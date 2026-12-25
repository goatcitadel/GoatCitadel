import { createHash } from "node:crypto";
import type { ChatCompletionResponse } from "@goatcitadel/contracts";
import { logger } from "@goatcitadel/gateway-core";

const log = logger.child("llm-pricing");

/** A single provider-reported call cost above this is treated as bogus rather than recorded. */
export const MAX_PROVIDER_REPORTED_COST_USD = 10_000;

interface TokenRates {
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  cachedInputUsdPerMillion?: number;
  /** Price of prompt tokens written to a cache. Omitted when they cost the ordinary input price or aren't reported. */
  cacheWriteUsdPerMillion?: number;
}

interface TextModelPricing extends TokenRates {
  modelId: string;
  aliases?: string[];
  /** Rates for a whole request whose prompt is longer than this, cached tokens included. */
  longPrompt?: TokenRates & { aboveInputTokens: number };
}

interface EstimateUsageCostInput {
  providerId?: string;
  model?: string;
  usage?: Record<string, unknown>;
}

interface CanonicalUsageObserver {
  observe(usage: unknown): void;
  observeNormalized(usage: {
    costUsd?: number;
    costSource?: "gateway_estimate";
    pricingSource?: "gateway_estimate";
  }): void;
}

const ZERO_COST_PROVIDER_IDS = new Set(["llamacpp", "lmstudio", "localai", "ollama"]);
export const MODEL_PRICING_CATALOG_VERSION = "2026-12-22";
const OPENAI_LONG_PROMPT_TOKENS = 272_000;

// Anthropic and OpenAI prices as of 2026-12-22; the other providers as of 2026-07-13.
// Sources:
// - Anthropic pricing page (platform.claude.com/docs/en/about-claude/pricing), first-party API. Cache writes use the
//   five-minute price because that is the only cache lifetime GoatCitadel asks for.
// - OpenAI pricing page (developers.openai.com/api/docs/pricing), Standard tier. Its cache-write charge is not included:
//   the usage GoatCitadel reads does not say how many tokens were written.
// - Z.AI pricing page for GLM-5.
// - OpenRouter model pages for routed OpenRouter model ids.
// - Moonshot native Kimi K2.6 is inferred from OpenRouter's no-markup policy plus
//   the OpenRouter Kimi K2.6 model page because Moonshot's public docs did not expose
//   a machine-readable pricing table for that model.
// - Google Vertex AI pricing for Gemini 2.5 Flash. Cached input deliberately uses
//   the regular input rate here because this catalog has no verified cache-rate row.
// - Fireworks model documentation for Kimi K2.6 (kimi-k2p6).
const PRICING_BY_PROVIDER: Record<string, TextModelPricing[]> = {
  anthropic: [
    {
      modelId: "claude-fable-5-2",
      inputUsdPerMillion: 8,
      cachedInputUsdPerMillion: 0.2,
      cacheWriteUsdPerMillion: 10,
      outputUsdPerMillion: 40,
    },
    {
      modelId: "claude-fable-5-1",
      inputUsdPerMillion: 10,
      cachedInputUsdPerMillion: 0.25,
      cacheWriteUsdPerMillion: 12.5,
      outputUsdPerMillion: 50,
    },
    {
      modelId: "claude-fable-5",
      inputUsdPerMillion: 10,
      cachedInputUsdPerMillion: 1,
      cacheWriteUsdPerMillion: 12.5,
      outputUsdPerMillion: 50,
    },
    {
      modelId: "claude-opus-5-6",
      inputUsdPerMillion: 4,
      cachedInputUsdPerMillion: 0.2,
      cacheWriteUsdPerMillion: 5,
      outputUsdPerMillion: 20,
    },
    {
      modelId: "claude-opus-5-5",
      inputUsdPerMillion: 4,
      cachedInputUsdPerMillion: 0.2,
      cacheWriteUsdPerMillion: 5,
      outputUsdPerMillion: 20,
    },
    {
      modelId: "claude-opus-5",
      inputUsdPerMillion: 5,
      cachedInputUsdPerMillion: 0.5,
      cacheWriteUsdPerMillion: 6.25,
      outputUsdPerMillion: 25,
    },
    {
      modelId: "claude-opus-4-8",
      inputUsdPerMillion: 5,
      cachedInputUsdPerMillion: 0.5,
      cacheWriteUsdPerMillion: 6.25,
      outputUsdPerMillion: 25,
    },
    {
      modelId: "claude-opus-4-7",
      inputUsdPerMillion: 5,
      cachedInputUsdPerMillion: 0.5,
      cacheWriteUsdPerMillion: 6.25,
      outputUsdPerMillion: 25,
    },
    {
      modelId: "claude-opus-4-6",
      inputUsdPerMillion: 5,
      cachedInputUsdPerMillion: 0.5,
      cacheWriteUsdPerMillion: 6.25,
      outputUsdPerMillion: 25,
    },
    {
      modelId: "claude-sonnet-5-6",
      inputUsdPerMillion: 2,
      cachedInputUsdPerMillion: 0.1,
      cacheWriteUsdPerMillion: 2.5,
      outputUsdPerMillion: 10,
    },
    {
      modelId: "claude-sonnet-5-5",
      inputUsdPerMillion: 2,
      cachedInputUsdPerMillion: 0.1,
      cacheWriteUsdPerMillion: 2.5,
      outputUsdPerMillion: 10,
    },
    {
      modelId: "claude-sonnet-5",
      inputUsdPerMillion: 2,
      cachedInputUsdPerMillion: 0.2,
      cacheWriteUsdPerMillion: 2.5,
      outputUsdPerMillion: 10,
    },
    {
      modelId: "claude-sonnet-4-6",
      inputUsdPerMillion: 3,
      cachedInputUsdPerMillion: 0.3,
      cacheWriteUsdPerMillion: 3.75,
      outputUsdPerMillion: 15,
    },
    {
      modelId: "claude-haiku-5-5",
      inputUsdPerMillion: 0.1,
      cachedInputUsdPerMillion: 0.01,
      cacheWriteUsdPerMillion: 0.125,
      longPrompt: {
        aboveInputTokens: 100_000,
        inputUsdPerMillion: 0.5,
        cachedInputUsdPerMillion: 0.05,
        cacheWriteUsdPerMillion: 0.625,
        outputUsdPerMillion: 2.5,
      },
      outputUsdPerMillion: 0.5,
    },
    {
      modelId: "claude-haiku-4-5",
      aliases: ["claude-haiku-4-5-20251001"],
      inputUsdPerMillion: 1,
      cachedInputUsdPerMillion: 0.1,
      cacheWriteUsdPerMillion: 1.25,
      outputUsdPerMillion: 5,
    },
  ],
  fireworks: [
    {
      modelId: "accounts/fireworks/models/kimi-k2p6",
      inputUsdPerMillion: 0.95,
      cachedInputUsdPerMillion: 0.16,
      outputUsdPerMillion: 4,
    },
  ],
  glm: [
    {
      modelId: "glm-5",
      inputUsdPerMillion: 1,
      cachedInputUsdPerMillion: 0.2,
      outputUsdPerMillion: 3.2,
    },
  ],
  moonshot: [
    {
      modelId: "kimi-k2.6",
      aliases: ["kimi-k2.5"],
      inputUsdPerMillion: 0.42,
      outputUsdPerMillion: 2.2,
    },
  ],
  openai: [
    {
      modelId: "gpt-6.3-astra",
      inputUsdPerMillion: 8,
      cachedInputUsdPerMillion: 0.4,
      longPrompt: {
        aboveInputTokens: OPENAI_LONG_PROMPT_TOKENS,
        inputUsdPerMillion: 16,
        cachedInputUsdPerMillion: 0.8,
        outputUsdPerMillion: 60,
      },
      outputUsdPerMillion: 40,
    },
    {
      modelId: "gpt-6.2-astra",
      inputUsdPerMillion: 8,
      cachedInputUsdPerMillion: 0.4,
      longPrompt: {
        aboveInputTokens: OPENAI_LONG_PROMPT_TOKENS,
        inputUsdPerMillion: 16,
        cachedInputUsdPerMillion: 0.8,
        outputUsdPerMillion: 60,
      },
      outputUsdPerMillion: 40,
    },
    {
      modelId: "gpt-6-astra",
      inputUsdPerMillion: 10,
      cachedInputUsdPerMillion: 1,
      longPrompt: {
        aboveInputTokens: OPENAI_LONG_PROMPT_TOKENS,
        inputUsdPerMillion: 20,
        cachedInputUsdPerMillion: 2,
        outputUsdPerMillion: 75,
      },
      outputUsdPerMillion: 50,
    },
    {
      modelId: "gpt-6.2-sol",
      inputUsdPerMillion: 2,
      cachedInputUsdPerMillion: 0.1,
      longPrompt: {
        aboveInputTokens: OPENAI_LONG_PROMPT_TOKENS,
        inputUsdPerMillion: 4,
        cachedInputUsdPerMillion: 0.2,
        outputUsdPerMillion: 15,
      },
      outputUsdPerMillion: 10,
    },
    {
      modelId: "gpt-6.1-sol",
      inputUsdPerMillion: 2,
      cachedInputUsdPerMillion: 0.1,
      longPrompt: {
        aboveInputTokens: OPENAI_LONG_PROMPT_TOKENS,
        inputUsdPerMillion: 4,
        cachedInputUsdPerMillion: 0.2,
        outputUsdPerMillion: 15,
      },
      outputUsdPerMillion: 10,
    },
    {
      modelId: "gpt-6-sol",
      inputUsdPerMillion: 2,
      cachedInputUsdPerMillion: 0.2,
      longPrompt: {
        aboveInputTokens: OPENAI_LONG_PROMPT_TOKENS,
        inputUsdPerMillion: 4,
        cachedInputUsdPerMillion: 0.4,
        outputUsdPerMillion: 15,
      },
      outputUsdPerMillion: 10,
    },
    {
      modelId: "gpt-6.1-terra",
      inputUsdPerMillion: 1,
      cachedInputUsdPerMillion: 0.05,
      longPrompt: {
        aboveInputTokens: OPENAI_LONG_PROMPT_TOKENS,
        inputUsdPerMillion: 2,
        cachedInputUsdPerMillion: 0.1,
        outputUsdPerMillion: 7.5,
      },
      outputUsdPerMillion: 5,
    },
    {
      modelId: "gpt-6-luna",
      inputUsdPerMillion: 0.1,
      cachedInputUsdPerMillion: 0.01,
      longPrompt: {
        aboveInputTokens: OPENAI_LONG_PROMPT_TOKENS,
        inputUsdPerMillion: 0.2,
        cachedInputUsdPerMillion: 0.02,
        outputUsdPerMillion: 0.75,
      },
      outputUsdPerMillion: 0.5,
    },
    {
      modelId: "gpt-5.6-sol",
      inputUsdPerMillion: 5,
      cachedInputUsdPerMillion: 0.5,
      longPrompt: {
        aboveInputTokens: OPENAI_LONG_PROMPT_TOKENS,
        inputUsdPerMillion: 10,
        cachedInputUsdPerMillion: 1,
        outputUsdPerMillion: 45,
      },
      outputUsdPerMillion: 30,
    },
    {
      modelId: "gpt-5.6-terra",
      inputUsdPerMillion: 2,
      cachedInputUsdPerMillion: 0.2,
      longPrompt: {
        aboveInputTokens: OPENAI_LONG_PROMPT_TOKENS,
        inputUsdPerMillion: 4,
        cachedInputUsdPerMillion: 0.4,
        outputUsdPerMillion: 18,
      },
      outputUsdPerMillion: 12,
    },
    {
      modelId: "gpt-5.6-luna",
      inputUsdPerMillion: 0.2,
      cachedInputUsdPerMillion: 0.02,
      longPrompt: {
        aboveInputTokens: OPENAI_LONG_PROMPT_TOKENS,
        inputUsdPerMillion: 0.4,
        cachedInputUsdPerMillion: 0.04,
        outputUsdPerMillion: 1.8,
      },
      outputUsdPerMillion: 1.2,
    },
    {
      modelId: "gpt-5.5",
      inputUsdPerMillion: 5,
      cachedInputUsdPerMillion: 0.5,
      longPrompt: {
        aboveInputTokens: OPENAI_LONG_PROMPT_TOKENS,
        inputUsdPerMillion: 10,
        cachedInputUsdPerMillion: 1,
        outputUsdPerMillion: 45,
      },
      outputUsdPerMillion: 30,
    },
    {
      modelId: "gpt-5.4",
      aliases: ["gpt-5.4-2026-03-05"],
      inputUsdPerMillion: 2.5,
      cachedInputUsdPerMillion: 0.25,
      longPrompt: {
        aboveInputTokens: OPENAI_LONG_PROMPT_TOKENS,
        inputUsdPerMillion: 5,
        cachedInputUsdPerMillion: 0.5,
        outputUsdPerMillion: 22.5,
      },
      outputUsdPerMillion: 15,
    },
    {
      modelId: "gpt-5.4-mini",
      inputUsdPerMillion: 0.75,
      cachedInputUsdPerMillion: 0.075,
      outputUsdPerMillion: 4.5,
    },
    {
      modelId: "gpt-4.1-mini",
      aliases: ["gpt-4.1-mini-2025-04-14"],
      inputUsdPerMillion: 0.4,
      cachedInputUsdPerMillion: 0.1,
      outputUsdPerMillion: 1.6,
    },
  ],
  openrouter: [
    {
      modelId: "openai/gpt-4.1-mini",
      aliases: ["openai/gpt-4.1-mini-2025-04-14"],
      inputUsdPerMillion: 0.4,
      outputUsdPerMillion: 1.6,
    },
    {
      modelId: "openai/gpt-5.4-mini",
      inputUsdPerMillion: 0.75,
      outputUsdPerMillion: 4.5,
    },
    {
      modelId: "moonshotai/kimi-k2.6",
      aliases: ["moonshotai/kimi-k2.5"],
      inputUsdPerMillion: 0.42,
      outputUsdPerMillion: 2.2,
    },
    {
      modelId: "z-ai/glm-5",
      aliases: ["google/glm-5"],
      inputUsdPerMillion: 0.72,
      outputUsdPerMillion: 2.3,
    },
  ],
  vercel: [
    {
      modelId: "openai/gpt-4.1-mini",
      aliases: ["openai/gpt-4.1-mini-2025-04-14"],
      inputUsdPerMillion: 0.4,
      outputUsdPerMillion: 1.6,
    },
    {
      modelId: "openai/gpt-5.4-mini",
      inputUsdPerMillion: 0.75,
      outputUsdPerMillion: 4.5,
    },
  ],
  vertex: [
    {
      modelId: "google/gemini-2.5-flash",
      aliases: ["gemini-2.5-flash"],
      inputUsdPerMillion: 0.3,
      outputUsdPerMillion: 2.5,
    },
  ],
};

const MODEL_PRICING_CATALOG_HASH = createHash("sha256")
  .update(
    JSON.stringify({
      version: MODEL_PRICING_CATALOG_VERSION,
      zeroCostProviderIds: [...ZERO_COST_PROVIDER_IDS].sort(),
      pricingByProvider: PRICING_BY_PROVIDER,
    }),
  )
  .digest("hex");

export interface ModelPricingLineage {
  catalogVersion: string;
  catalogHash: string;
  inputRateUsdPerMillion: number;
  outputRateUsdPerMillion: number;
  cachedInputRateUsdPerMillion: number;
}

/**
 * Input and output rates that cover a request with up to this many prompt tokens. A budget reserving money before a call
 * uses this, so a model that charges more for long prompts is never reserved at its short-prompt price.
 */
export function resolveLongPromptRates(
  providerId: string | undefined,
  model: string | undefined,
  maxInputTokens: number,
): { inputUsdPerMillion: number; outputUsdPerMillion: number } | undefined {
  const normalizedProviderId = normalizeId(providerId);
  const longPrompt = normalizedProviderId ? findPricing(normalizedProviderId, model)?.longPrompt : undefined;
  return longPrompt && maxInputTokens > longPrompt.aboveInputTokens ? longPrompt : undefined;
}

/** The most one prompt token of this request can cost, counting the premium for writing it to a cache. */
export function resolveHighestInputRate(
  providerId: string | undefined,
  model: string | undefined,
  maxInputTokens: number,
): number | undefined {
  const normalizedProviderId = normalizeId(providerId);
  const pricing = normalizedProviderId ? findPricing(normalizedProviderId, model) : undefined;
  if (!pricing) return undefined;
  const { longPrompt } = pricing;
  const applicable: TokenRates[] =
    longPrompt && maxInputTokens > longPrompt.aboveInputTokens ? [pricing, longPrompt] : [pricing];
  return Math.max(...applicable.flatMap((rates) => [rates.inputUsdPerMillion, rates.cacheWriteUsdPerMillion ?? 0]));
}

/** Frozen, secret-free pricing evidence captured before provider dispatch. */
export function resolveModelPricingLineage(
  providerId: string | undefined,
  model: string | undefined,
): ModelPricingLineage | undefined {
  const normalizedProviderId = normalizeId(providerId);
  if (!normalizedProviderId) return undefined;
  if (ZERO_COST_PROVIDER_IDS.has(normalizedProviderId)) {
    return {
      catalogVersion: MODEL_PRICING_CATALOG_VERSION,
      catalogHash: MODEL_PRICING_CATALOG_HASH,
      inputRateUsdPerMillion: 0,
      outputRateUsdPerMillion: 0,
      cachedInputRateUsdPerMillion: 0,
    };
  }
  const pricing = findPricing(normalizedProviderId, model);
  if (!pricing) return undefined;
  return {
    catalogVersion: MODEL_PRICING_CATALOG_VERSION,
    catalogHash: MODEL_PRICING_CATALOG_HASH,
    inputRateUsdPerMillion: pricing.inputUsdPerMillion,
    outputRateUsdPerMillion: pricing.outputUsdPerMillion,
    cachedInputRateUsdPerMillion: pricing.cachedInputUsdPerMillion ?? pricing.inputUsdPerMillion,
  };
}

/**
 * What a finished call costs at the provider's list price, for a call with no recorded cost. Without a known cached
 * share the whole prompt counts at the full input price, so this can be more than the real bill. Tokens written to a cache count at the input
 * price, because a saved call does not say how many there were; where writing costs more, this can be a little less.
 */
export function estimateListPriceUsd(input: {
  providerId: string | undefined;
  model: string | undefined;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
}): number | undefined {
  const { inputTokens, outputTokens, cachedInputTokens = 0 } = input;
  const counts = [inputTokens, outputTokens, cachedInputTokens];
  if (!counts.every((count) => Number.isSafeInteger(count) && count >= 0)) return undefined;
  if (cachedInputTokens > inputTokens) return undefined;
  const providerId = normalizeId(input.providerId);
  if (!providerId) return undefined;
  if (ZERO_COST_PROVIDER_IDS.has(providerId)) return 0;
  const pricing = findPricing(providerId, input.model);
  if (!pricing) return undefined;
  const { longPrompt } = pricing;
  const rates: TokenRates = longPrompt && inputTokens > longPrompt.aboveInputTokens ? longPrompt : pricing;
  return (
    ((inputTokens - cachedInputTokens) * rates.inputUsdPerMillion +
      cachedInputTokens * (rates.cachedInputUsdPerMillion ?? rates.inputUsdPerMillion) +
      outputTokens * rates.outputUsdPerMillion) /
    1_000_000
  );
}

export function estimateUsageCostUsd(input: EstimateUsageCostInput): number | undefined {
  const usage = input.usage;
  if (!usage) {
    return undefined;
  }

  const existingCostUsd = readProviderReportedCostUsd(usage);
  if (existingCostUsd !== undefined) {
    return existingCostUsd;
  }

  const providerId = normalizeId(input.providerId);
  if (!providerId) {
    return undefined;
  }

  if (ZERO_COST_PROVIDER_IDS.has(providerId)) {
    return 0;
  }

  const pricing = findPricing(providerId, input.model);
  if (!pricing) {
    return undefined;
  }

  const totalInputTokens = readUsageNumber(usage.prompt_tokens) ?? readUsageNumber(usage.input_tokens);
  const totalOutputTokens = readUsageNumber(usage.completion_tokens) ?? readUsageNumber(usage.output_tokens);
  if (totalInputTokens === undefined || totalOutputTokens === undefined) {
    return undefined;
  }
  const promptDetails = isRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : undefined;
  const inputDetails = isRecord(usage.input_tokens_details) ? usage.input_tokens_details : undefined;
  const observedCachedInputTokens =
    readUsageNumber(usage.cached_prompt_tokens) ??
    readUsageNumber(usage.cached_input_tokens) ??
    (promptDetails ? readUsageNumber(promptDetails.cached_tokens) : undefined) ??
    (inputDetails ? readUsageNumber(inputDetails.cached_tokens) : undefined) ??
    readUsageNumber(usage.cache_read_input_tokens);
  const rates: TokenRates =
    pricing.longPrompt && totalInputTokens > pricing.longPrompt.aboveInputTokens ? pricing.longPrompt : pricing;
  const cachedRate = rates.cachedInputUsdPerMillion ?? rates.inputUsdPerMillion;
  if (observedCachedInputTokens === undefined && totalInputTokens > 0 && cachedRate !== rates.inputUsdPerMillion) {
    return undefined;
  }
  const cachedInputTokens = observedCachedInputTokens ?? 0;
  const cacheWriteTokens =
    rates.cacheWriteUsdPerMillion === undefined ? 0 : (readUsageNumber(usage.cache_creation_input_tokens) ?? 0);
  if (cachedInputTokens + cacheWriteTokens > totalInputTokens) {
    return undefined;
  }
  const billableInputTokens = totalInputTokens - cachedInputTokens - cacheWriteTokens;
  const totalCostUsd =
    (billableInputTokens * rates.inputUsdPerMillion +
      cachedInputTokens * cachedRate +
      cacheWriteTokens * (rates.cacheWriteUsdPerMillion ?? rates.inputUsdPerMillion) +
      totalOutputTokens * rates.outputUsdPerMillion) /
    1_000_000;

  return Number(totalCostUsd.toFixed(8));
}

export function applyEstimatedCostToChatResponse(
  response: ChatCompletionResponse,
  input: Omit<EstimateUsageCostInput, "usage">,
): ChatCompletionResponse {
  if (!response.usage || typeof response.usage !== "object") {
    return response;
  }
  if (!canUseDispatchedModelPricing(input.providerId, input.model, response.model)) {
    return response;
  }
  const costUsd = estimateUsageCostUsd({
    ...input,
    usage: response.usage,
  });
  if (costUsd === undefined) {
    return response;
  }
  return {
    ...response,
    usage: {
      ...response.usage,
      cost_usd: costUsd,
    },
  };
}

export function applyEstimatedCostToStreamChunk(
  chunk: Record<string, unknown>,
  input: Omit<EstimateUsageCostInput, "usage">,
): Record<string, unknown> {
  if (!isRecord(chunk.usage)) {
    return chunk;
  }
  if (
    !canUseDispatchedModelPricing(
      input.providerId,
      input.model,
      typeof chunk.model === "string" ? chunk.model : undefined,
    )
  ) {
    return chunk;
  }
  const costUsd = estimateUsageCostUsd({
    ...input,
    usage: chunk.usage,
  });
  if (costUsd === undefined) {
    return chunk;
  }
  return {
    ...chunk,
    usage: {
      ...chunk.usage,
      cost_usd: costUsd,
    },
  };
}

export function applyEstimatedCostToChatResponseWithSource(
  response: ChatCompletionResponse,
  input: { providerId?: string; model?: string },
): ChatCompletionResponse {
  const providerReportedCost = hasUsageCost(response.usage);
  return annotateChatResponseUsageCostSource(
    applyEstimatedCostToChatResponse(response, input),
    providerReportedCost ? "provider_reported" : "estimated",
  );
}

/** Tags a provider response or stream chunk with its model-usage event ids. */
export function withUsageEvent<T extends object>(
  value: T,
  accounting: { readonly eventId: string } | undefined,
  priorModelUsageEventIds: readonly string[] = [],
): T & { model_usage_event_id?: string; model_usage_event_ids?: string[] } {
  const eventIds = [...new Set([...priorModelUsageEventIds, ...(accounting ? [accounting.eventId] : [])])];
  return eventIds.length > 0
    ? {
        ...value,
        model_usage_event_id: eventIds.at(-1),
        model_usage_event_ids: eventIds,
      }
    : value;
}

export function applyEstimatedCostToStreamChunkWithSource(
  chunk: Record<string, unknown>,
  input: { providerId?: string; model?: string },
): Record<string, unknown> {
  const providerReportedCost = hasUsageCost(chunk.usage);
  return annotateStreamChunkUsageCostSource(
    applyEstimatedCostToStreamChunk(chunk, input),
    providerReportedCost ? "provider_reported" : "estimated",
  );
}

/**
 * Preserve the provider payload as untrusted/raw usage, then attach only the
 * estimate that GoatCitadel itself computed as trusted gateway provenance.
 * Provider-supplied `cost_source` is never authoritative.
 */
export function observeProviderUsageWithTrustedEstimate(
  observer: CanonicalUsageObserver | undefined,
  providerUsage: unknown,
  pricedUsage: unknown,
): void {
  if (!observer) return;
  observer.observe(providerUsage);
  if (!isRecord(pricedUsage) || pricedUsage.cost_source !== "estimated") return;
  const costUsd = readUsageNumber(pricedUsage.cost_usd) ?? readUsageNumber(pricedUsage.total_cost_usd);
  if (costUsd === undefined || costUsd < 0) return;
  observer.observeNormalized({
    costUsd,
    costSource: "gateway_estimate",
    pricingSource: "gateway_estimate",
  });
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
  return readProviderReportedCostUsd(usage) !== undefined;
}

function findPricing(providerId: string, model: string | undefined): TextModelPricing | undefined {
  const normalizedModel = normalizeModelId(model);
  if (!normalizedModel) {
    return undefined;
  }

  const entries = PRICING_BY_PROVIDER[providerId] ?? [];
  return entries.find((entry) => {
    if (entry.modelId === normalizedModel) {
      return true;
    }
    return (entry.aliases ?? []).some((alias) => normalizeModelId(alias) === normalizedModel);
  });
}

function canUseDispatchedModelPricing(
  providerId: string | undefined,
  dispatchedModel: string | undefined,
  reportedModel: string | undefined,
): boolean {
  const dispatched = normalizeModelId(dispatchedModel);
  const reported = normalizeModelId(reportedModel);
  if (!reported || !dispatched || reported === dispatched) return true;
  const provider = normalizeId(providerId);
  if (!provider) return false;
  const dispatchedPricing = findPricing(provider, dispatched);
  const reportedPricing = findPricing(provider, reported);
  return Boolean(
    dispatchedPricing &&
    reportedPricing &&
    dispatchedPricing.inputUsdPerMillion === reportedPricing.inputUsdPerMillion &&
    dispatchedPricing.outputUsdPerMillion === reportedPricing.outputUsdPerMillion &&
    (dispatchedPricing.cachedInputUsdPerMillion ?? dispatchedPricing.inputUsdPerMillion) ===
      (reportedPricing.cachedInputUsdPerMillion ?? reportedPricing.inputUsdPerMillion),
  );
}

function normalizeId(value: string | undefined): string | undefined {
  const trimmed = value?.trim().toLowerCase();
  return trimmed ? trimmed : undefined;
}

function normalizeModelId(value: string | undefined): string | undefined {
  const trimmed = value?.trim().toLowerCase();
  return trimmed ? trimmed : undefined;
}

/**
 * A provider-supplied cost is only trusted when it is a finite, non-negative number within a sanity cap.
 * Anything else is ignored so the gateway falls back to its own estimate (or records the cost as unknown).
 */
function readProviderReportedCostUsd(usage: Record<string, unknown>): number | undefined {
  for (const candidate of [usage.cost_usd, usage.total_cost_usd]) {
    const value = readUsageNumber(candidate);
    if (value === undefined || value < 0) {
      continue;
    }
    if (value > MAX_PROVIDER_REPORTED_COST_USD) {
      log.warn("ignoring implausible provider-reported cost", { costUsd: value });
      continue;
    }
    return value;
  }
  return undefined;
}

function readUsageNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
