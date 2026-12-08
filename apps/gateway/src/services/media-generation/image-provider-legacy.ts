import type { ImageGenerationResponse } from "@goatcitadel/contracts";
import { ModelUsageSettlementError } from "@goatcitadel/gateway-core";
import type { LlmProviderResolution } from "../llm-provider-adapter.js";
import { parseProviderJsonResponse } from "../llm-response-parsing.js";
import { generateOpenAICodexImage } from "./image-provider-codex.js";
import {
  adaptImageGenerationResponse,
  attachImageGenerationEvidence,
  decodeStrictBase64,
  firstNonEmptyString,
  isRecord,
} from "./image-provider-results.js";
import type { ImageProviderContext } from "./image-providers.js";
function isRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

export async function generateLegacyImage(
  context: ImageProviderContext,
  resolved: LlmProviderResolution,
): Promise<ImageGenerationResponse> {
  const { request, prompt, model, operation, attribution, host } = context;
  if (resolved.provider.providerId.trim().toLowerCase() === "openai-codex") {
    const response = await generateOpenAICodexImage(context, resolved);
    return attachImageGenerationEvidence(response, request, {
      providerId: resolved.provider.providerId,
      model,
      operation,
      prompt,
    });
  }

  if (operation === "edit") {
    const target = host.buildRequestTarget(resolved, "chat", `${resolved.provider.baseUrl}/images/edits`, "multipart");
    const formData = new FormData();
    formData.set("model", model);
    formData.set("prompt", prompt);
    if (request.n !== undefined) formData.set("n", String(request.n));
    if (request.responseFormat && supportsImageResponseFormat(model)) {
      formData.set("response_format", request.responseFormat);
    }
    if (request.quality) formData.set("quality", request.quality);
    if (request.background) formData.set("background", request.background);
    if (request.outputFormat) formData.set("output_format", request.outputFormat);
    if (request.moderation) formData.set("moderation", request.moderation);
    if (request.size) formData.set("size", request.size);

    const imageField = (request.referenceImages?.length ?? 0) > 1 ? "image[]" : "image";
    for (const image of request.referenceImages ?? []) {
      formData.append(imageField, decodeImageAssetToBlob(image), image.fileName ?? "reference.png");
    }
    if (request.maskImage) {
      formData.set("mask", decodeImageAssetToBlob(request.maskImage), request.maskImage.fileName ?? "mask.png");
    }

    const timeoutMs = host.resolveTimeout(request.timeoutMs, 120000);
    const dispatched = await host.postMultipart({
      resolved,
      model,
      requestedProviderId: attribution.requestedProviderId ?? request.providerId,
      requestedModelId: attribution.requestedModelId ?? request.model,
      attribution,
      transportAttemptIndex: 0,
      target,
      formData,
      timeoutMs,
    });
    try {
      if (isRedirect(dispatched.response.status)) {
        throw new Error(`image edit blocked redirect (${dispatched.response.status})`);
      }
      if (!dispatched.response.ok) {
        throw new Error(await host.buildHttpError("image edit", dispatched.response));
      }
      const json = await parseProviderJsonResponse("image edit", dispatched.response);
      host.observeUsage(
        dispatched.usage,
        isRecord(json.usage) ? json.usage : undefined,
        firstNonEmptyString(json.model),
        { providerId: resolved.provider.providerId, model },
      );
      const imageResponse = adaptImageGenerationResponse(json, {
        providerId: resolved.provider.providerId,
        model,
        operation,
      });
      const terminal = await dispatched.usage?.succeed();
      const withUsage = terminal ? { ...imageResponse, modelUsageEventIds: [terminal.eventId] } : imageResponse;
      return attachImageGenerationEvidence(withUsage, request, {
        providerId: resolved.provider.providerId,
        model,
        operation,
        prompt,
      });
    } catch (error) {
      if (error instanceof ModelUsageSettlementError) throw error;
      await dispatched.usage?.fail(error);
      throw error;
    }
  }

  const target = host.buildRequestTarget(resolved, "chat", `${resolved.provider.baseUrl}/images/generations`);
  const payload: Record<string, unknown> = {
    model,
    prompt,
  };
  if (request.n !== undefined) payload.n = request.n;
  if (request.size) payload.size = request.size;
  if (request.quality) payload.quality = request.quality;
  if (request.background) payload.background = request.background;
  if (request.outputFormat) payload.output_format = request.outputFormat;
  if (request.responseFormat && supportsImageResponseFormat(model)) {
    payload.response_format = request.responseFormat;
  }
  if (request.moderation) payload.moderation = request.moderation;

  const timeoutMs = host.resolveTimeout(request.timeoutMs, 120000);
  const dispatched = await host.postJson({
    resolved,
    model,
    requestedProviderId: attribution.requestedProviderId ?? request.providerId,
    requestedModelId: attribution.requestedModelId ?? request.model,
    attribution,
    transportAttemptIndex: 0,
    target,
    payload,
    timeoutMs,
  });
  try {
    if (isRedirect(dispatched.response.status)) {
      throw new Error(`image generation blocked redirect (${dispatched.response.status})`);
    }
    if (!dispatched.response.ok) {
      throw new Error(await host.buildHttpError("image generation", dispatched.response));
    }
    const json = await parseProviderJsonResponse("image generation", dispatched.response);
    host.observeUsage(
      dispatched.usage,
      isRecord(json.usage) ? json.usage : undefined,
      firstNonEmptyString(json.model),
      { providerId: resolved.provider.providerId, model },
    );
    const imageResponse = adaptImageGenerationResponse(json, {
      providerId: resolved.provider.providerId,
      model,
      operation,
    });
    const terminal = await dispatched.usage?.succeed();
    const withUsage = terminal ? { ...imageResponse, modelUsageEventIds: [terminal.eventId] } : imageResponse;
    return attachImageGenerationEvidence(withUsage, request, {
      providerId: resolved.provider.providerId,
      model,
      operation,
      prompt,
    });
  } catch (error) {
    if (error instanceof ModelUsageSettlementError) throw error;
    await dispatched.usage?.fail(error);
    throw error;
  }
}

function decodeImageAssetToBlob(input: { bytesBase64: string; mimeType?: string }): Blob {
  const bytes = decodeStrictBase64(input.bytesBase64, "image asset");
  const payload = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return new Blob([payload], {
    type: input.mimeType?.trim() || "image/png",
  });
}

function supportsImageResponseFormat(model: string): boolean {
  return !model.toLowerCase().startsWith("gpt-image-2");
}
