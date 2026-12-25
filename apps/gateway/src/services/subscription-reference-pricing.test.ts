import { describe, expect, it } from "vitest";
import { estimateListPriceUsd } from "./llm-pricing.js";
import {
  estimateSubscriptionReferenceUsd,
  resolveSubscriptionReferencePricing,
} from "./subscription-reference-pricing.js";

const sonnet = "claude-sonnet-5-6";

describe("subscription reference pricing", () => {
  it("prices the cached share at the cached rate, and an unknown share at the full rate", () => {
    const rates = resolveSubscriptionReferencePricing("claude-code", sonnet)!;
    const call = { providerId: "claude-code", model: sonnet, inputTokens: 100_000, outputTokens: 0 };
    expect(estimateSubscriptionReferenceUsd({ ...call, cachedInputTokens: 90_000 })).toBeCloseTo(
      (10_000 * rates.inputRateUsdPerMillion + 90_000 * rates.cachedInputRateUsdPerMillion) / 1_000_000,
    );
    expect(estimateSubscriptionReferenceUsd(call)).toBeCloseTo((100_000 * rates.inputRateUsdPerMillion) / 1_000_000);
  });

  it("prices nothing for a provider that is not a subscription", () => {
    expect(
      estimateSubscriptionReferenceUsd({ providerId: "anthropic", model: sonnet, inputTokens: 1, outputTokens: 1 }),
    ).toBeUndefined();
  });
});

describe("list prices", () => {
  const call = { providerId: "anthropic", model: sonnet, inputTokens: 1_000, outputTokens: 1_000 };

  it("is zero for a local model and unknown for a model without a price or with impossible counts", () => {
    expect(estimateListPriceUsd({ ...call, providerId: "ollama", model: "anything" })).toBe(0);
    expect(estimateListPriceUsd({ ...call, model: "no-such-model" })).toBeUndefined();
    expect(estimateListPriceUsd({ ...call, providerId: undefined })).toBeUndefined();
    expect(estimateListPriceUsd({ ...call, outputTokens: -1 })).toBeUndefined();
    expect(estimateListPriceUsd({ ...call, inputTokens: 1.5 })).toBeUndefined();
    expect(estimateListPriceUsd({ ...call, cachedInputTokens: 1_001 })).toBeUndefined();
  });

  it("uses the long-prompt rates, cached share included, once the prompt is long enough", () => {
    const long = { providerId: "openai", model: "gpt-5.5", inputTokens: 300_000, outputTokens: 0 };
    const atShortRate = estimateListPriceUsd({ ...long, inputTokens: 1_000 })! * 300;
    expect(estimateListPriceUsd(long)).toBeGreaterThan(atShortRate);
    expect(estimateListPriceUsd({ ...long, cachedInputTokens: 300_000 })).toBeLessThan(estimateListPriceUsd(long)!);
  });
});
