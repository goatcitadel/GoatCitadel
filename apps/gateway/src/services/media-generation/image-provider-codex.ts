import {
  ExternalServiceError,
  type ImageAssetInput,
  type ImageGenerationRequest,
  type ImageGenerationResponse,
} from "@goatcitadel/contracts";
import { ModelUsageSettlementError } from "@goatcitadel/gateway-core";
import {
  BoundedResponseReadError,
  type BoundedResponseReadErrorCode,
  readBoundedResponseText,
} from "../bounded-response-reader.js";
import type { LlmProviderResolution, LlmTrackedJsonDispatch } from "../llm-provider-adapter.js";
import { assertStrictBase64, firstNonEmptyString, isRecord } from "./image-provider-results.js";
import type { ImageGenerationHost, ImageProviderContext } from "./image-providers.js";
export async function generateOpenAICodexImage(
  context: ImageProviderContext,
  resolved: LlmProviderResolution,
): Promise<ImageGenerationResponse> {
  const { request, model, operation, attribution, host } = context;
  const referenceImages = request.referenceImages ?? [];
  if (referenceImages.length > 5) {
    throw new Error("OpenAI Codex image generation supports at most 5 reference images.");
  }
  if (request.maskImage) {
    throw new Error("OpenAI Codex image generation does not support mask images in v1.");
  }
  const count = request.n ?? 1;
  if (!Number.isInteger(count) || count < 1 || count > 4) {
    throw new Error("OpenAI Codex image generation supports 1 to 4 results.");
  }

  const target = host.buildRequestTarget(resolved, "responses", `${resolved.provider.baseUrl}/responses`);
  target.headers.Accept = "text/event-stream";
  const coordinatorModel = host.selectCodexCoordinator(resolved.provider);
  const timeoutMs = host.resolveTimeout(request.timeoutMs, 180000);
  const data: ImageGenerationResponse["data"] = [];
  const eventIds: string[] = [];
  const content: Array<Record<string, unknown>> = [
    { type: "input_text", text: request.prompt.trim() },
    ...referenceImages.map((image) => ({
      type: "input_image",
      image_url: toImageDataUrl(image),
      detail: "auto",
    })),
  ];

  // A recovered dispatch (e.g. a token refresh retry) consumes extra transport
  // indexes, so each image starts after the last index the previous one used.
  let transportAttemptIndex = 0;
  for (let index = 0; index < count; index += 1) {
    let dispatched: LlmTrackedJsonDispatch;
    try {
      dispatched = await host.postJson({
        resolved,
        model,
        requestedProviderId: attribution.requestedProviderId ?? request.providerId,
        requestedModelId: attribution.requestedModelId ?? request.model,
        attribution,
        transportAttemptIndex,
        target,
        payload: buildOpenAICodexImagePayload(request, model, content, coordinatorModel),
        timeoutMs,
      });
    } catch (error) {
      if (error instanceof ModelUsageSettlementError) throw error;
      throw normalizeOpenAICodexImageResponseError(error);
    }
    transportAttemptIndex = (dispatched.lastTransportAttemptIndex ?? transportAttemptIndex) + 1;
    eventIds.push(...(dispatched.priorModelUsageEventIds ?? []));
    if (dispatched.usage) eventIds.push(dispatched.usage.eventId);
    try {
      if (dispatched.response.status >= 300 && dispatched.response.status < 400) {
        throw new Error(`OpenAI Codex image generation blocked redirect (${dispatched.response.status})`);
      }
      if (!dispatched.response.ok) {
        throw new Error(await host.buildHttpError("OpenAI Codex image generation", dispatched.response));
      }
      const adapted = await adaptOpenAICodexImageResponse(
        dispatched.response,
        model,
        timeoutMs,
        host.codexEventLimit(resolved.provider, coordinatorModel),
        host.attachUsageEvidence,
      );
      data.push(...adapted.data);
      host.observeUsage(dispatched.usage, adapted.usage, adapted.model, {
        providerId: resolved.provider.providerId,
        model,
      });
      await dispatched.usage?.succeed();
    } catch (error) {
      if (error instanceof ModelUsageSettlementError) throw error;
      const surfacedError = normalizeOpenAICodexImageResponseError(error);
      host.observeFailureUsage(dispatched.usage, surfacedError, {
        providerId: resolved.provider.providerId,
        model,
      });
      await dispatched.usage?.fail(surfacedError);
      throw surfacedError;
    }
  }

  return {
    providerId: resolved.provider.providerId,
    model,
    operation,
    data: data.slice(0, 4),
    ...(eventIds.length > 0 ? { modelUsageEventIds: eventIds } : {}),
  };
}

const OPENAI_CODEX_IMAGE_INSTRUCTIONS = "You are an image generation assistant.";
const OPENAI_CODEX_IMAGE_RESPONSE_LABEL = "OpenAI Codex image generation";
const MAX_CODEX_IMAGE_SSE_BYTES = 64 * 1024 * 1024;
const MAX_CODEX_IMAGE_BASE64_CHARS = 64 * 1024 * 1024;

function buildOpenAICodexImagePayload(
  request: ImageGenerationRequest,
  model: string,
  content: Array<Record<string, unknown>>,
  coordinatorModel: string,
): Record<string, unknown> {
  const imageTool: Record<string, unknown> = {
    type: "image_generation",
    model,
    size: request.size ?? "1024x1024",
  };
  if (request.quality) imageTool.quality = request.quality;
  if (request.outputFormat) imageTool.output_format = request.outputFormat;
  if (request.background) imageTool.background = request.background;

  return {
    model: coordinatorModel,
    input: [
      {
        role: "user",
        content,
      },
    ],
    instructions: OPENAI_CODEX_IMAGE_INSTRUCTIONS,
    tools: [imageTool],
    tool_choice: { type: "image_generation" },
    stream: true,
    store: false,
  };
}

function toImageDataUrl(image: ImageAssetInput): string {
  const mimeType = image.mimeType?.trim() || "image/png";
  assertStrictBase64(image.bytesBase64, "image asset");
  return `data:${mimeType};base64,${image.bytesBase64}`;
}

async function adaptOpenAICodexImageResponse(
  response: Response,
  model: string,
  timeoutMs: number,
  maxEvents: number,
  attachUsageEvidence: ImageGenerationHost["attachUsageEvidence"],
): Promise<{ data: ImageGenerationResponse["data"]; usage?: Record<string, unknown>; model?: string }> {
  const body = await readBoundedResponseText(response, {
    maxBytes: MAX_CODEX_IMAGE_SSE_BYTES,
    timeoutMs,
    label: OPENAI_CODEX_IMAGE_RESPONSE_LABEL,
  });
  if (!body.trim()) {
    throw new BoundedResponseReadError(
      "body_missing",
      `${OPENAI_CODEX_IMAGE_RESPONSE_LABEL} response body was empty.`,
      OPENAI_CODEX_IMAGE_RESPONSE_LABEL,
    );
  }
  const events = parseOpenAICodexImageEvents(body, maxEvents);
  const failure = events.find((event) => event.type === "response.failed" || event.type === "error");
  if (failure) {
    const failureResponse = isRecord(failure.response) ? failure.response : failure;
    const error = isRecord(failure.error)
      ? failure.error
      : isRecord(failureResponse.error)
        ? failureResponse.error
        : undefined;
    const message =
      (typeof error?.message === "string" ? error.message : undefined) ??
      (typeof failure.message === "string" ? failure.message : undefined) ??
      "OpenAI Codex image generation failed";
    throw attachUsageEvidence(new Error(message), failureResponse);
  }
  const completedEvent = events.find((event) => event.type === "response.completed" && isRecord(event.response));
  if (!completedEvent || !isRecord(completedEvent.response)) {
    throw new BoundedResponseReadError(
      "body_incomplete",
      `OpenAI Codex image generation for ${model} ended before response.completed.`,
      OPENAI_CODEX_IMAGE_RESPONSE_LABEL,
    );
  }

  try {
    const outputItemImages = events
      .filter((event) => {
        const item = isRecord(event.item) ? event.item : undefined;
        return event.type === "response.output_item.done" && item?.type === "image_generation_call";
      })
      .map((event) => (isRecord(event.item) ? toOpenAICodexImageResult(event.item) : undefined))
      .filter((item): item is ImageGenerationResponse["data"][number] => Boolean(item));

    const completedImages = events
      .filter((event) => event.type === "response.completed" && isRecord(event.response))
      .flatMap((event) => {
        const responsePayload = event.response as Record<string, unknown>;
        const output = Array.isArray(responsePayload.output) ? responsePayload.output : [];
        return output
          .filter((item): item is Record<string, unknown> => isRecord(item) && item.type === "image_generation_call")
          .map(toOpenAICodexImageResult)
          .filter((item): item is ImageGenerationResponse["data"][number] => Boolean(item));
      });

    const results = outputItemImages.length > 0 ? outputItemImages : completedImages;
    if (results.length === 0) {
      throw new BoundedResponseReadError(
        "body_no_payload",
        `OpenAI Codex image generation returned no images for ${model}.`,
        OPENAI_CODEX_IMAGE_RESPONSE_LABEL,
      );
    }
    return {
      data: results.slice(0, 4),
      ...(isRecord(completedEvent.response.usage) ? { usage: completedEvent.response.usage } : {}),
      ...(firstNonEmptyString(completedEvent.response.model)
        ? { model: firstNonEmptyString(completedEvent.response.model) }
        : {}),
    };
  } catch (error) {
    throw attachUsageEvidence(error instanceof Error ? error : new Error(String(error)), completedEvent.response);
  }
}

function parseOpenAICodexImageEvents(body: string, maxEvents: number): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith("data: ")) {
      continue;
    }
    const data = line.slice(6).trim();
    if (!data || data === "[DONE]") {
      continue;
    }
    try {
      const parsed = JSON.parse(data);
      if (isRecord(parsed)) {
        events.push(parsed);
      }
    } catch {
      throw new BoundedResponseReadError(
        "body_parse",
        `${OPENAI_CODEX_IMAGE_RESPONSE_LABEL} response body contained malformed SSE JSON.`,
        OPENAI_CODEX_IMAGE_RESPONSE_LABEL,
      );
    }
    if (events.length > maxEvents) {
      throw new BoundedResponseReadError(
        "body_event_limit",
        "OpenAI Codex image generation response exceeded event limit.",
        OPENAI_CODEX_IMAGE_RESPONSE_LABEL,
      );
    }
  }
  return events;
}

function normalizeOpenAICodexImageResponseError(error: unknown): unknown {
  if (error instanceof BoundedResponseReadError) {
    return toOpenAICodexImageExternalServiceError(error.code);
  }
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    // OpenAI Codex image dispatch does not accept a caller cancellation signal;
    // an abort while reading this response is therefore the governed request deadline.
    return toOpenAICodexImageExternalServiceError("body_timeout");
  }
  return error;
}

function toOpenAICodexImageExternalServiceError(code: BoundedResponseReadErrorCode): ExternalServiceError {
  const failureByCode: Record<BoundedResponseReadErrorCode, { message: string; reason: string; retryable: boolean }> = {
    body_timeout: {
      message: "OpenAI Codex image generation timed out before the provider finished sending the response.",
      reason: "response_body_timeout",
      retryable: true,
    },
    body_limit: {
      message: "OpenAI Codex image generation returned a response larger than the supported limit.",
      reason: "response_body_limit",
      retryable: false,
    },
    body_parse: {
      message: "OpenAI Codex image generation returned a malformed response.",
      reason: "response_body_malformed",
      retryable: true,
    },
    body_missing: {
      message: "OpenAI Codex image generation returned an empty response.",
      reason: "response_body_missing",
      retryable: true,
    },
    body_incomplete: {
      message: "OpenAI Codex image generation returned an incomplete response.",
      reason: "response_body_incomplete",
      retryable: true,
    },
    body_no_payload: {
      message: "OpenAI Codex image generation returned no image payload.",
      reason: "response_body_no_payload",
      retryable: true,
    },
    body_event_limit: {
      message: "OpenAI Codex image generation returned too many response events.",
      reason: "response_body_event_limit",
      retryable: false,
    },
  };
  const failure = failureByCode[code];
  return new ExternalServiceError(failure.message, {
    service: "openai-codex",
    operation: "image_generation",
    reason: failure.reason,
    retryable: failure.retryable,
  });
}

function toOpenAICodexImageResult(item: Record<string, unknown>): ImageGenerationResponse["data"][number] | undefined {
  const result = typeof item.result === "string" ? item.result : undefined;
  if (!result) {
    return undefined;
  }
  if (result.length > MAX_CODEX_IMAGE_BASE64_CHARS) {
    throw new Error("OpenAI Codex image generation result exceeded size limit.");
  }
  assertStrictBase64(result, "OpenAI Codex image generation result");
  return {
    b64Json: result,
    revisedPrompt: typeof item.revised_prompt === "string" ? item.revised_prompt : undefined,
  };
}
