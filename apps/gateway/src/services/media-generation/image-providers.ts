import type {
  ImageGenerationRequest,
  ImageGenerationResponse,
  LlmProviderConfig,
  ModelUsageAttributionContext,
} from "@goatcitadel/contracts";
import type { ModelUsageAttemptHandle } from "@goatcitadel/gateway-core";
import type {
  LlmProviderJsonRequestInput,
  LlmProviderRequestTarget,
  LlmProviderResolution,
  LlmTrackedJsonDispatch,
} from "../llm-provider-adapter.js";
import { generateFalImage } from "./image-provider-fal.js";
import { generateLegacyImage } from "./image-provider-legacy.js";
import { generateOpenRouterImage } from "./image-provider-openrouter.js";

export type PaidImageProviderId = "fal" | "openrouter";
type ImageOperation = ImageGenerationResponse["operation"];
type ImageProviderId = "openai" | "openai-codex" | "google" | PaidImageProviderId;

export interface ImageProviderDescriptor {
  id: ImageProviderId;
  defaultModel: string;
  operations: readonly ImageOperation[];
  requiresExplicitSelection: boolean;
}

interface ImageUsageContext {
  providerId?: string;
  model?: string;
}

export interface ImageGenerationHost {
  selectLegacyProvider(providerId?: string): LlmProviderConfig;
  resolveLegacyProvider(providerId: string): Promise<LlmProviderResolution>;
  resolvePaidProvider(providerId: PaidImageProviderId): Promise<LlmProviderResolution>;
  buildRequestTarget(
    resolved: LlmProviderResolution,
    purpose: "chat" | "responses",
    endpoint: string,
    bodyKind?: "json" | "multipart",
  ): LlmProviderRequestTarget;
  postJson(input: LlmProviderJsonRequestInput): Promise<LlmTrackedJsonDispatch>;
  postMultipart(input: Omit<LlmProviderJsonRequestInput, "payload"> & { formData: FormData }): Promise<{
    response: Response;
    usage?: ModelUsageAttemptHandle;
  }>;
  selectCodexCoordinator(provider: LlmProviderConfig): string;
  codexEventLimit(provider: LlmProviderConfig, model: string): number;
  resolveTimeout(value: number | undefined, fallbackMs: number): number;
  buildHttpError(action: string, response: Response): Promise<string>;
  observeUsage(
    observer: ModelUsageAttemptHandle | undefined,
    usage: unknown,
    model: string | undefined,
    input: ImageUsageContext,
  ): void;
  observeFailureUsage(observer: ModelUsageAttemptHandle | undefined, error: unknown, input: ImageUsageContext): void;
  attachUsageEvidence(error: Error, payload: Record<string, unknown>): Error;
}

export interface ImageProviderContext {
  request: ImageGenerationRequest;
  prompt: string;
  model: string;
  operation: ImageOperation;
  attribution: ModelUsageAttributionContext;
  host: ImageGenerationHost;
}

const descriptors: ReadonlyMap<string, ImageProviderDescriptor> = new Map(
  (
    [
      { id: "openai", defaultModel: "gpt-image-2", operations: ["generate", "edit"], requiresExplicitSelection: false },
      {
        id: "openai-codex",
        defaultModel: "gpt-image-2",
        operations: ["generate", "edit"],
        requiresExplicitSelection: false,
      },
      {
        id: "google",
        defaultModel: "gemini-3.1-flash-image-preview",
        operations: ["generate", "edit"],
        requiresExplicitSelection: false,
      },
      { id: "fal", defaultModel: "fal-ai/flux/dev", operations: ["generate"], requiresExplicitSelection: true },
      {
        id: "openrouter",
        defaultModel: "google/gemini-3.1-flash-image-preview",
        operations: ["generate"],
        requiresExplicitSelection: true,
      },
    ] satisfies ImageProviderDescriptor[]
  ).map((descriptor) => [descriptor.id, descriptor]),
);

export function getImageProviderDescriptor(providerId: string): ImageProviderDescriptor | undefined {
  return descriptors.get(providerId.trim().toLowerCase());
}

const EXCLUDED_IMAGE_ID = /(?:^|[^a-z0-9])(?:x[-_.]?ai|grok|vydra[-_.]?grok)(?:$|[^a-z0-9])/iu;

function assertImageIdAllowed(id?: string): void {
  if (id && EXCLUDED_IMAGE_ID.test(id)) throw new Error("This provider or model is excluded from image generation.");
}

export function isImageProviderOriginAllowed(baseUrl: string): boolean {
  const host = URL.parse(baseUrl)?.hostname.toLowerCase().replace(/\.$/u, "");
  return Boolean(
    host &&
    host !== "x.ai" &&
    !host.endsWith(".x.ai") &&
    host !== "grok.com" &&
    !host.endsWith(".grok.com") &&
    !EXCLUDED_IMAGE_ID.test(host),
  );
}

function assertImageOriginAllowed(baseUrl: string): void {
  if (!isImageProviderOriginAllowed(baseUrl)) {
    throw new Error("This provider origin is excluded from image generation.");
  }
}

const paidAdapters = { fal: generateFalImage, openrouter: generateOpenRouterImage } as const;

export async function generateRegisteredImage(
  request: ImageGenerationRequest,
  attribution: ModelUsageAttributionContext,
  host: ImageGenerationHost,
): Promise<ImageGenerationResponse> {
  const prompt = request.prompt.trim();
  if (!prompt) throw new Error("images requires a non-empty prompt");
  assertImageIdAllowed(request.providerId);
  const requestedModel = request.model?.trim();
  assertImageIdAllowed(requestedModel);
  const operation = Array.isArray(request.referenceImages) && request.referenceImages.length > 0 ? "edit" : "generate";
  const paid = request.paidImageProvider;
  if (paid !== undefined) {
    if (
      !Object.hasOwn(paidAdapters, paid) ||
      (request.providerId !== undefined && request.providerId.trim() !== paid)
    ) {
      throw new Error("The explicit paid image provider must match the requested provider.");
    }
    const descriptor = descriptors.get(paid)!;
    if (requestedModel && requestedModel !== descriptor.defaultModel) {
      throw new Error("This model is not available for the selected paid image provider.");
    }
    if (!descriptor.operations.includes(operation)) {
      throw new Error("This paid image provider supports text-to-image generation only.");
    }
    return await paidAdapters[paid]({ request, attribution, host, model: descriptor.defaultModel, operation, prompt });
  }

  if (request.providerId && getImageProviderDescriptor(request.providerId)?.requiresExplicitSelection) {
    throw new Error("This image provider requires explicit paid image selection.");
  }
  const provider = host.selectLegacyProvider(request.providerId);
  assertImageIdAllowed(provider.providerId);
  assertImageOriginAllowed(provider.baseUrl);
  const descriptor = getImageProviderDescriptor(provider.providerId);
  if (descriptor?.requiresExplicitSelection) {
    throw new Error("This image provider requires explicit paid image selection.");
  }
  if (!descriptor) {
    throw new Error("Image generation currently requires an OpenAI, OpenAI Codex, or Google-compatible provider.");
  }
  const resolved = await host.resolveLegacyProvider(provider.providerId);
  assertImageOriginAllowed(resolved.provider.baseUrl);
  return await generateLegacyImage(
    {
      request,
      prompt,
      model: requestedModel || descriptor.defaultModel,
      operation,
      attribution,
      host,
    },
    resolved,
  );
}
