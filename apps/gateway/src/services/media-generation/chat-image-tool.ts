import {
  BudgetExceededError,
  type ImageAssetInput,
  type ImageGenerationPersistedArtifact,
  type ImageGenerationRequest,
  type ImageGenerationResponse,
  type LlmProviderSummary,
  type ModelUsageAttributionContext,
  type ToolInvokeRequest,
} from "@goatcitadel/contracts";
import { z } from "zod";
import { LlmDispatchGuardRejectedError } from "../llm-dispatch-guard.js";
import { MAX_CHAT_ATTACHMENT_BYTES, type ChatAttachmentUploadInput } from "../chat-attachment-service.js";
import { decodeStrictBase64, parseImageDataUrl, sniffRasterImageMime } from "./image-provider-results.js";
import { getImageProviderDescriptor, isImageProviderOriginAllowed } from "./image-providers.js";

const ASPECT_SIZES = {
  "1:1": "1024x1024",
  "3:2": "1536x1024",
  "2:3": "1024x1536",
} as const;

const imageArgs = z
  .strictObject({
    prompt: z.string().trim().min(1).max(32000),
    referenceAttachmentIds: z.array(z.uuid()).max(4).optional(),
    size: z
      .string()
      .regex(/^(auto|[1-9]\d{1,3}x[1-9]\d{1,3})$/u)
      .optional(),
    aspectRatio: z.enum(["1:1", "3:2", "2:3"]).optional(),
    quality: z.enum(["auto", "low", "medium", "high"]).optional(),
    outputFormat: z.enum(["png", "jpeg", "webp"]).optional(),
    background: z.enum(["auto", "opaque", "transparent"]).optional(),
    count: z.number().int().min(1).max(4).default(1),
  })
  .refine((input) => !input.size || !input.aspectRatio);

type ImageProviderSummary = Pick<LlmProviderSummary, "providerId" | "baseUrl" | "hasApiKey">;
type Scope = { sessionId: string; workspaceId: string };
type ImageToolDependencies = {
  enabled(): boolean | Promise<boolean>;
  selectProvider(): string | undefined;
  getTurnScope(turnId: string): Promise<Scope>;
  readAttachment(
    attachmentId: string,
    options: { sessionId: string; workspaceId: string; maxBytes: number },
  ): Promise<{ record: { workspaceId?: string; mimeType: string; fileName: string }; bytes: Buffer }>;
  uploadAttachment(input: ChatAttachmentUploadInput): Promise<{ attachmentId: string; sha256: string }>;
  generate(input: ImageGenerationRequest, attribution: ModelUsageAttributionContext): Promise<ImageGenerationResponse>;
};

export function selectChatImageProvider(
  enabled: boolean,
  providers: readonly ImageProviderSummary[],
  activeProviderId?: string,
): string | undefined {
  if (!enabled) return undefined;
  const available = providers.filter((provider) => {
    const descriptor = getImageProviderDescriptor(provider.providerId);
    return (
      provider.hasApiKey &&
      descriptor &&
      !descriptor.requiresExplicitSelection &&
      isImageProviderOriginAllowed(provider.baseUrl)
    );
  });
  return (available.find((provider) => provider.providerId === activeProviderId) ?? available[0])?.providerId;
}

export async function assertChatImageBudget(
  costLedger: { summary(scope: "day", fromIso: string, toIso: string): Promise<{ costUsd: number }[]> },
  dailyUsdHardCap: number,
  now = new Date(),
): Promise<void> {
  const to = now.toISOString();
  const rows = await costLedger.summary("day", `${to.slice(0, 10)}T00:00:00.000Z`, to);
  const spent = rows.reduce((sum, row) => sum + row.costUsd, 0);
  if (!Number.isFinite(dailyUsdHardCap) || !Number.isFinite(spent) || spent >= dailyUsdHardCap) {
    throw new BudgetExceededError("The daily installation model budget does not allow image generation.");
  }
}

const pendingImageGenerations = new WeakMap<Parameters<typeof assertChatImageBudget>[0], Promise<void>>();

/** Serialize image dispatch through provider accounting for this Gateway ledger. */
async function withChatImageBudgetSlot<T>(
  costLedger: Parameters<typeof assertChatImageBudget>[0],
  generate: () => Promise<T>,
): Promise<T> {
  const pending = pendingImageGenerations.get(costLedger) ?? Promise.resolve();
  const result = pending.then(generate);
  // Keep the queue moving after failed generation while returning the original error to its caller.
  const completion = result.then(
    () => undefined,
    () => undefined,
  );
  pendingImageGenerations.set(costLedger, completion);
  try {
    return await result;
  } finally {
    if (pendingImageGenerations.get(costLedger) === completion) pendingImageGenerations.delete(costLedger);
  }
}

type GenerateImage = (
  input: ImageGenerationRequest,
  attribution?: ModelUsageAttributionContext,
) => Promise<ImageGenerationResponse>;

/** Holds image generation that no Chat tool call governs (the composer's direct
 * route) to the same daily installation budget as the `image.generate` tool. */
export function createBudgetedImageGenerator(deps: {
  costLedger: Parameters<typeof assertChatImageBudget>[0];
  readDailyUsdHardCap(): number;
  runWithDispatchGuard<T>(guard: () => Promise<void>, operation: () => Promise<T>): Promise<T>;
  generate: GenerateImage;
}): GenerateImage {
  const { costLedger } = deps;
  const checkBudget = () => assertChatImageBudget(costLedger, deps.readDailyUsdHardCap());
  return (input, attribution) =>
    withChatImageBudgetSlot(costLedger, async () => {
      // Refuse a spent day before any usage intent exists, so a retry with the same
      // Idempotency-Key is not held by an earlier refusal; the guard re-checks at dispatch.
      await checkBudget();
      return await deps
        .runWithDispatchGuard(checkBudget, () => deps.generate(input, attribution))
        .catch((error: unknown) => {
          // The dispatch guard wraps refusals; surface only the budget refusal as its typed 429.
          if (error instanceof LlmDispatchGuardRejectedError && error.cause instanceof BudgetExceededError) {
            throw error.cause;
          }
          throw error;
        });
    });
}

export async function runBudgetedChatToolImage<T>(
  costLedger: Parameters<typeof assertChatImageBudget>[0],
  {
    readDailyUsdHardCap,
    signal,
    beforeExternalSideEffect,
    generate,
  }: {
    readDailyUsdHardCap(): number;
    signal?: AbortSignal;
    beforeExternalSideEffect?: () => void | Promise<void>;
    generate(guard: () => Promise<void>): Promise<T>;
  },
): Promise<T> {
  return await withChatImageBudgetSlot(costLedger, async () => {
    signal?.throwIfAborted();
    return await generate(async () => {
      signal?.throwIfAborted();
      await assertChatImageBudget(costLedger, readDailyUsdHardCap());
      signal?.throwIfAborted();
      await beforeExternalSideEffect?.();
    });
  });
}

export async function runChatImageTool(request: ToolInvokeRequest, deps: ImageToolDependencies) {
  if (!(await deps.enabled())) throw new Error("Image generation is turned off.");
  if (!request.turnId || !request.toolRunId || !request.workspaceId) {
    throw new Error("Image generation requires an active Chat turn.");
  }
  const parsed = imageArgs.safeParse(request.args);
  if (!parsed.success) throw new Error("Invalid image options or reference attachment IDs.");
  const scope = await deps.getTurnScope(request.turnId);
  if (scope.sessionId !== request.sessionId || scope.workspaceId !== request.workspaceId) {
    throw new Error("Image generation requires the current Chat session.");
  }

  const providerId = deps.selectProvider();
  if (!providerId) throw new Error("No image generation provider is configured.");

  const { prompt, referenceAttachmentIds, size, aspectRatio, quality, outputFormat, background, count } = parsed.data;
  const referenceImages: ImageAssetInput[] = [];
  let referenceBytesRemaining = MAX_CHAT_ATTACHMENT_BYTES;
  for (const id of referenceAttachmentIds ?? []) {
    const { record, bytes } = await deps.readAttachment(id, {
      sessionId: scope.sessionId,
      workspaceId: scope.workspaceId,
      maxBytes: referenceBytesRemaining,
    });
    const mimeType = sniffRasterImageMime(bytes);
    if ((record.workspaceId ?? "default") !== scope.workspaceId || !mimeType || mimeType !== record.mimeType) {
      throw new Error("Reference attachment is unavailable or is not a supported image.");
    }
    referenceBytesRemaining -= bytes.length;
    referenceImages.push({ bytesBase64: bytes.toString("base64"), mimeType, fileName: record.fileName });
  }

  request.signal?.throwIfAborted();
  const response = await deps
    .generate(
      {
        providerId,
        prompt,
        referenceImages,
        size: size ?? (aspectRatio ? ASPECT_SIZES[aspectRatio] : undefined),
        quality,
        outputFormat,
        background,
        responseFormat: "b64_json",
        n: count,
      },
      {
        operationId: request.toolRunId,
        callKind: "image_generation",
        workspaceId: scope.workspaceId,
        sessionId: scope.sessionId,
        turnId: request.turnId,
        durableRunId: request.runId,
        taskId: request.taskId,
        agentId: request.agentId,
      },
    )
    .catch((error: unknown) => {
      request.signal?.throwIfAborted();
      if (error instanceof LlmDispatchGuardRejectedError) throw error;
      throw new Error("The configured provider could not generate the requested images.");
    });

  if (!response.data.length || response.data.length > count) {
    throw new Error("Image provider returned an unexpected number of results.");
  }
  const prepared = response.data.map((result) => {
    const data = result.b64Json
      ? { bytes: decodeStrictBase64(result.b64Json, "Generated image") }
      : result.url?.toLowerCase().startsWith("data:")
        ? parseImageDataUrl(result.url)
        : undefined;
    if (!data || data.bytes.length > MAX_CHAT_ATTACHMENT_BYTES) {
      throw new Error("Image provider did not return bounded inline image bytes.");
    }
    const mimeType = sniffRasterImageMime(data.bytes);
    if (!mimeType || ("mimeType" in data && data.mimeType !== mimeType)) {
      throw new Error("Image provider returned an unsupported image format.");
    }
    return { bytes: data.bytes, mimeType };
  });

  request.signal?.throwIfAborted();
  const images: Array<
    ImageGenerationPersistedArtifact & {
      fileName: string;
      mimeType: NonNullable<ReturnType<typeof sniffRasterImageMime>>;
    }
  > = [];
  for (const [index, { bytes, mimeType }] of prepared.entries()) {
    request.signal?.throwIfAborted();
    const fileName = `generated-image-${index + 1}.${mimeType.slice("image/".length)}`;
    const { attachmentId, sha256 } = await deps.uploadAttachment({
      bytes,
      fileName,
      mimeType,
      sessionId: scope.sessionId,
      analysis: "skip",
    });
    request.signal?.throwIfAborted();
    images.push({ attachmentId, sha256, fileName, mimeType });
  }
  const persistedArtifact = { attachmentId: images[0]!.attachmentId, sha256: images[0]!.sha256 };
  const { actionNeeded: _actionNeeded, results, ...providerEvidence } = response.evidence ?? {};
  return {
    providerId: response.providerId ?? providerId,
    model: response.model,
    operation: response.operation,
    images,
    modelUsageEventIds: response.modelUsageEventIds,
    evidence: {
      ...providerEvidence,
      persistedArtifact,
      results: results?.map((result) => {
        const image = images[result.index];
        if (!image) return result;
        const { attachmentId, sha256 } = image;
        return { ...result, persistedArtifact: { status: "persisted" as const, attachmentId, sha256 } };
      }),
    },
  };
}
