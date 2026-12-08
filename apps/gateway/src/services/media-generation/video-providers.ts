import type { VideoGenerationProviderId, VideoGenerationRequest } from "@goatcitadel/contracts";
import { isRecord } from "./image-provider-results.js";

const googleBase = "https://generativelanguage.googleapis.com/v1beta";
const falBase = "https://queue.fal.run";
const openRouterBase = "https://openrouter.ai/api/v1/videos";

interface VideoProviderDescriptor {
  id: VideoGenerationProviderId;
  model: string;
  durations: readonly number[];
  apiOrigin: string;
  configuredOrigins: readonly string[];
}

const providers: ReadonlyMap<string, VideoProviderDescriptor> = new Map([
  [
    "google",
    {
      id: "google",
      model: "veo-3.1-fast-generate-preview",
      durations: [4, 6, 8],
      apiOrigin: new URL(googleBase).origin,
      configuredOrigins: [new URL(googleBase).origin],
    },
  ],
  [
    "fal",
    {
      id: "fal",
      model: "wan/v2.6/text-to-video",
      durations: [5, 10, 15],
      apiOrigin: falBase,
      configuredOrigins: ["https://fal.run", falBase],
    },
  ],
  [
    "openrouter",
    {
      id: "openrouter",
      model: "google/veo-3.1",
      durations: [4, 6, 8],
      apiOrigin: new URL(openRouterBase).origin,
      configuredOrigins: [new URL(openRouterBase).origin],
    },
  ],
]);

export function getVideoProviderDescriptor(id: string): VideoProviderDescriptor | undefined {
  return providers.get(id);
}

export interface VideoOperationHandle {
  providerId: VideoGenerationProviderId;
  operationId: string;
}

export type VideoProviderSend = (request: {
  providerId: VideoGenerationProviderId;
  method: "GET" | "POST";
  url: string;
  body?: Record<string, unknown>;
}) => Promise<unknown>;

export type VideoPollResult =
  | { status: "pending" | "failed" }
  | { status: "completed"; result: { url: string; providerAuth: boolean }; reportedCostUsd?: number };

function validateOperationId(provider: VideoProviderDescriptor, value: unknown): string {
  const valid =
    typeof value === "string" &&
    (provider.id === "google"
      ? value.startsWith(`models/${provider.model}/operations/`) &&
        /^[A-Za-z0-9_-]{1,256}$/u.test(value.split("/")[3] ?? "") &&
        value.split("/").length === 4
      : provider.id === "fal"
        ? /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(value)
        : /^[A-Za-z0-9_-]{1,256}$/u.test(value));
  if (!valid || typeof value !== "string") throw new Error("Video provider returned an invalid operation ID.");
  return value;
}

function object(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("Video provider returned an invalid response.");
  return value;
}

const providerAdapters = {
  google: {
    submit: (model: string, request: VideoGenerationRequest) => ({
      url: `${googleBase}/models/${model}:predictLongRunning`,
      body: {
        instances: [{ prompt: request.prompt }],
        parameters: {
          resolution: "720p",
          ...(request.durationSeconds === undefined ? {} : { durationSeconds: request.durationSeconds }),
          ...(request.aspectRatio === undefined ? {} : { aspectRatio: request.aspectRatio }),
        },
      },
    }),
    idField: "name",
  },
  fal: {
    submit: (model: string, request: VideoGenerationRequest) => ({
      url: `${falBase}/${model}`,
      body: {
        prompt: request.prompt,
        resolution: "720p",
        ...(request.durationSeconds === undefined ? {} : { duration: String(request.durationSeconds) }),
        ...(request.aspectRatio === undefined ? {} : { aspect_ratio: request.aspectRatio }),
      },
    }),
    idField: "request_id",
  },
  openrouter: {
    submit: (model: string, request: VideoGenerationRequest) => ({
      url: openRouterBase,
      body: {
        model,
        prompt: request.prompt,
        resolution: "720p",
        generate_audio: true,
        ...(request.durationSeconds === undefined ? {} : { duration: request.durationSeconds }),
        ...(request.aspectRatio === undefined ? {} : { aspect_ratio: request.aspectRatio }),
      },
    }),
    idField: "id",
  },
} as const;

export async function submitRegisteredVideo(
  request: VideoGenerationRequest,
  send: VideoProviderSend,
): Promise<VideoOperationHandle> {
  const provider = getVideoProviderDescriptor(request.providerId);
  if (!provider) throw new Error("Video generation provider is unavailable.");
  if (request.model !== undefined && request.model !== provider.model)
    throw new Error("Video generation model is unavailable.");
  if (request.durationSeconds !== undefined && !provider.durations.includes(request.durationSeconds)) {
    throw new Error("Video duration is unavailable for the selected provider.");
  }
  const prompt = request.prompt.trim();
  if (!prompt || prompt.length > 32000) throw new Error("Video generation requires a bounded prompt.");
  const adapter = providerAdapters[provider.id];
  const result = object(
    await send({
      providerId: provider.id,
      method: "POST",
      ...adapter.submit(provider.model, { ...request, prompt }),
    }),
  );
  return { providerId: provider.id, operationId: validateOperationId(provider, result[adapter.idField]) };
}

function resultUrl(value: unknown, providerAuth: boolean): VideoPollResult {
  const url = typeof value === "string" && value.length <= 8192 ? URL.parse(value) : null;
  if (!url || url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error("Video provider returned an invalid result location.");
  }
  return { status: "completed", result: { url: url.href, providerAuth } };
}

export async function pollRegisteredVideo(
  handle: VideoOperationHandle,
  send: VideoProviderSend,
): Promise<VideoPollResult> {
  const provider = getVideoProviderDescriptor(handle.providerId);
  if (!provider) throw new Error("Video generation provider is unavailable.");
  const operationId = validateOperationId(provider, handle.operationId);
  const get = async (url: string) => object(await send({ providerId: provider.id, method: "GET", url }));

  if (provider.id === "google") {
    const result = await get(`${googleBase}/${operationId}`);
    if (result.error) return { status: "failed" };
    if (result.done !== true) return { status: "pending" };
    const response = object(result.response);
    const samples = object(response.generateVideoResponse).generatedSamples;
    if (!Array.isArray(samples) || samples.length !== 1) throw new Error("Veo did not return one video result.");
    const url = object(object(samples[0]).video).uri;
    // Never mark a provider-supplied cross-origin URL as eligible for credentials.
    if (typeof url !== "string" || URL.parse(url)?.origin !== new URL(googleBase).origin) {
      throw new Error("Veo returned an unsupported video result origin.");
    }
    return resultUrl(url, true);
  }

  if (provider.id === "fal") {
    const endpoint = `${falBase}/wan/v2.6/requests/${operationId}`;
    const queue = await get(`${endpoint}/status`);
    if (queue.error) return { status: "failed" };
    if (queue.status === "IN_QUEUE" || queue.status === "IN_PROGRESS") return { status: "pending" };
    if (queue.status !== "COMPLETED") throw new Error("fal returned an unknown video job status.");
    const result = await get(endpoint);
    return resultUrl(object(result.video).url, false);
  }

  const endpoint = `${openRouterBase}/${operationId}`;
  const result = await get(endpoint);
  if (result.id !== operationId) throw new Error("OpenRouter returned a different video job ID.");
  switch (result.status) {
    case "pending":
    case "processing":
    case "in_progress":
      return { status: "pending" };
    case "failed":
    case "cancelled":
    case "expired":
      return { status: "failed" };
    case "completed": {
      const cost = isRecord(result.usage) ? result.usage.cost : undefined;
      return {
        status: "completed",
        result: { url: `${endpoint}/content`, providerAuth: true },
        ...(typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? { reportedCostUsd: cost } : {}),
      };
    }
    default:
      throw new Error("OpenRouter returned an unknown video job status.");
  }
}
