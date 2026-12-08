import type { ImageGenerationResponse } from "@goatcitadel/contracts";
import { ModelUsageSettlementError } from "@goatcitadel/gateway-core";
import { readBoundedResponseJson } from "../bounded-response-reader.js";
import { attachImageGenerationEvidence, isRecord, normalizeInlineProviderImage } from "./image-provider-results.js";
import type { ImageProviderContext, PaidImageProviderId } from "./image-providers.js";

export const PAID_IMAGE_ENDPOINTS = {
  fal: "https://fal.run/fal-ai/flux/dev",
  openrouter: "https://openrouter.ai/api/v1/chat/completions",
} as const;
const PAID_IMAGE_RESPONSE_MAX_BYTES = 64 * 1024 * 1024;

export function validatePaidImageRequest({ request }: ImageProviderContext, maximumCount: number): number {
  if (
    request.maskImage ||
    request.background ||
    request.quality ||
    request.moderation ||
    request.responseFormat === "url"
  ) {
    throw new Error("The selected paid image provider does not support these image options.");
  }
  const count = request.n ?? 1;
  if (!Number.isInteger(count) || count < 1 || count > maximumCount) {
    throw new Error(`The selected paid image provider supports 1 to ${maximumCount} image results.`);
  }
  return count;
}

export async function dispatchPaidImage(
  context: ImageProviderContext,
  providerId: PaidImageProviderId,
  payload: Record<string, unknown>,
  count: number,
  readImages: (result: Record<string, unknown>) => unknown[],
): Promise<ImageGenerationResponse> {
  const { request, prompt, model, operation, attribution, host } = context;
  const resolved = await host.resolvePaidProvider(providerId);
  const target = host.buildRequestTarget(resolved, "chat", PAID_IMAGE_ENDPOINTS[providerId]);
  target.headers = {
    "Content-Type": "application/json",
    Authorization: `${providerId === "fal" ? "Key" : "Bearer"} ${resolved.apiKey}`,
  };
  const timeoutMs = host.resolveTimeout(request.timeoutMs, 120_000);
  const dispatched = await host.postJson({
    resolved,
    model,
    requestedProviderId: attribution.requestedProviderId ?? providerId,
    requestedModelId: attribution.requestedModelId ?? request.model,
    attribution,
    transportAttemptIndex: 0,
    target,
    payload,
    timeoutMs,
  });
  const { response, usage } = dispatched;
  try {
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Image provider request failed (${response.status}).`);
    }
    let result: unknown;
    try {
      result = await readBoundedResponseJson(response, {
        label: "Image provider response",
        maxBytes: PAID_IMAGE_RESPONSE_MAX_BYTES,
        timeoutMs,
      });
    } catch {
      throw new Error("Image provider returned an unreadable response.");
    }
    if (!isRecord(result)) throw new Error("Image provider returned an invalid response.");
    const reportedUsage = isRecord(result.usage) ? result.usage : undefined;
    const openRouterCost = providerId === "openrouter" ? reportedUsage?.cost : undefined;
    const normalizedUsage =
      typeof openRouterCost === "number" && Number.isFinite(openRouterCost) && openRouterCost >= 0
        ? { ...reportedUsage, cost_usd: openRouterCost }
        : reportedUsage;
    host.observeUsage(usage, normalizedUsage, model, { providerId, model });
    if (result.model !== undefined && result.model !== model) {
      throw new Error("Image provider returned a different model than requested.");
    }
    const images = readImages(result);
    if (!images.length || images.length > count) throw new Error("Image provider returned an unexpected image count.");
    const data = images.map((image) => normalizeInlineProviderImage(image, providerId === "openrouter"));
    const generated = attachImageGenerationEvidence({ providerId, model, operation, data }, request, {
      providerId,
      model,
      operation,
      prompt,
    });
    const terminal = await usage?.succeed();
    return terminal ? { ...generated, modelUsageEventIds: [terminal.eventId] } : generated;
  } catch (error) {
    if (error instanceof ModelUsageSettlementError) throw error;
    await usage?.fail(error);
    throw error;
  }
}
