import { createHash } from "node:crypto";
import type {
  ImageAssetInput,
  ImageGenerationRequest,
  ImageGenerationResponse,
  ImageGenerationResultItem,
} from "@goatcitadel/contracts";

const MAX_IMAGE_DATA_URL_BASE64_CHARS = 64 * 1024 * 1024;
const IMAGE_DATA_URL_PATTERN = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i;

export function normalizeInlineProviderImage(value: unknown, allowWebp: boolean): ImageGenerationResultItem {
  const label = "Image provider result";
  if (typeof value !== "string") throw new Error(label + " is missing inline image bytes.");
  if (value.length > MAX_IMAGE_DATA_URL_BASE64_CHARS + 64) throw new Error(label + " exceeded size limit.");
  const { mimeType, bytes } = parseImageDataUrl(value);
  if (sniffRasterImageMime(bytes) !== mimeType || (!allowWebp && mimeType === "image/webp")) {
    throw new Error(label + " bytes do not match a supported image type.");
  }
  return { b64Json: bytes.toString("base64") };
}
export function sniffRasterImageMime(bytes: Buffer): "image/png" | "image/jpeg" | "image/webp" | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return "image/jpeg";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return undefined;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value !== "string") {
      continue;
    }
    const trimmed = value.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return undefined;
}

export function adaptImageGenerationResponse(
  payload: Record<string, unknown>,
  context: {
    providerId: string;
    model: string;
    operation: "generate" | "edit";
  },
): ImageGenerationResponse {
  const items = Array.isArray(payload.data)
    ? payload.data.filter(isRecord).map((item) => ({
        b64Json: normalizeProviderImageBase64(item.b64_json, "image generation result"),
        url: normalizeProviderImageUrl(item.url),
        revisedPrompt: typeof item.revised_prompt === "string" ? item.revised_prompt : undefined,
      }))
    : [];
  return {
    providerId: context.providerId,
    model: typeof payload.model === "string" ? payload.model : context.model,
    created: typeof payload.created === "number" ? payload.created : undefined,
    operation: context.operation,
    data: items,
  };
}

export function attachImageGenerationEvidence(
  response: ImageGenerationResponse,
  request: ImageGenerationRequest,
  context: {
    providerId: string;
    model: string;
    operation: "generate" | "edit";
    prompt: string;
  },
): ImageGenerationResponse {
  const referenceImageHashes = (request.referenceImages ?? []).map(hashImageAssetInput);
  const maskImageHash = request.maskImage ? hashImageAssetInput(request.maskImage) : undefined;
  const promptHash = hashUtf8(context.prompt);
  const requestHash = hashStableJson({
    providerId: context.providerId,
    model: context.model,
    operation: context.operation,
    promptHash,
    referenceImageHashes,
    maskImageHash,
    n: request.n,
    size: request.size,
    quality: request.quality,
    background: request.background,
    outputFormat: request.outputFormat,
    responseFormat: request.responseFormat,
    moderation: request.moderation,
  });
  const evidenceId = `image-proof:${requestHash.slice(0, 24)}`;
  const results = response.data.map((item, index) => buildImageResultEvidence(evidenceId, item, index));
  const providerBacked = results.some((item) => item.status === "provider_backed" || item.status === "provider_url");

  return {
    ...response,
    evidence: {
      evidenceId,
      owner: "gateway",
      source: "provider_response",
      timestamp: new Date().toISOString(),
      providerId: response.providerId ?? context.providerId,
      model: response.model ?? context.model,
      operation: response.operation,
      requestHash,
      promptHash,
      referenceImageHashes: referenceImageHashes.length > 0 ? referenceImageHashes : undefined,
      maskImageHash,
      resultCount: response.data.length,
      status: providerBacked ? "provider_backed" : "no_results",
      actionNeeded: providerBacked
        ? "Persist the selected image artifact before claiming local artifact durability."
        : "Provider returned no usable image result; retry or choose another provider.",
      results,
    },
  };
}

function buildImageResultEvidence(
  evidenceId: string,
  item: ImageGenerationResponse["data"][number],
  index: number,
): NonNullable<ImageGenerationResponse["evidence"]>["results"][number] {
  const revisedPromptHash = item.revisedPrompt ? hashUtf8(item.revisedPrompt) : undefined;
  if (item.b64Json) {
    const bytes = decodeStrictBase64(item.b64Json, "image generation result");
    return {
      evidenceId: `${evidenceId}:result:${index}`,
      index,
      source: "b64_json",
      status: "provider_backed",
      sha256: hashBuffer(bytes),
      sizeBytes: bytes.length,
      revisedPromptHash,
      persistedArtifact: {
        status: "inline_result",
        actionNeeded: "Persist this inline image response as an artifact before durable local claims.",
      },
    };
  }
  if (item.url?.toLowerCase().startsWith("data:")) {
    const parsed = parseImageDataUrl(item.url);
    return {
      evidenceId: `${evidenceId}:result:${index}`,
      index,
      source: "data_url",
      status: "provider_backed",
      sha256: hashBuffer(parsed.bytes),
      sizeBytes: parsed.bytes.length,
      mimeType: parsed.mimeType,
      revisedPromptHash,
      persistedArtifact: {
        status: "inline_result",
        actionNeeded: "Persist this inline image response as an artifact before durable local claims.",
      },
    };
  }
  if (item.url) {
    const parsed = new URL(item.url);
    return {
      evidenceId: `${evidenceId}:result:${index}`,
      index,
      source: "url",
      status: "provider_url",
      urlHost: parsed.host,
      urlHash: hashUtf8(item.url),
      revisedPromptHash,
      persistedArtifact: {
        status: "external_url",
        actionNeeded: "Download and hash through the artifact pipeline before durable local claims.",
      },
    };
  }
  return {
    evidenceId: `${evidenceId}:result:${index}`,
    index,
    source: "b64_json",
    status: "empty_result",
    revisedPromptHash,
    persistedArtifact: {
      status: "not_persisted",
      actionNeeded: "Provider result did not include image bytes or an image URL.",
    },
  };
}

function hashImageAssetInput(input: ImageAssetInput): string {
  return hashBuffer(decodeStrictBase64(input.bytesBase64, "image asset"));
}

export function parseImageDataUrl(dataUrl: string): { mimeType: string; bytes: Buffer } {
  const match = IMAGE_DATA_URL_PATTERN.exec(dataUrl);
  if (!match) {
    throw new Error("image generation data URL must be a valid base64 data URL.");
  }
  return {
    mimeType: match[1] ?? "application/octet-stream",
    bytes: decodeStrictBase64(match[2] ?? "", "image generation data URL"),
  };
}

function hashBuffer(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function hashUtf8(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hashStableJson(value: unknown): string {
  return hashUtf8(JSON.stringify(sortStableJson(value)));
}

function sortStableJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortStableJson);
  }
  if (!isRecord(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, sortStableJson(item)]),
  );
}

function normalizeProviderImageBase64(value: unknown, label: string): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim();
  if (!normalized) {
    return undefined;
  }
  if (normalized.length > MAX_IMAGE_DATA_URL_BASE64_CHARS) {
    throw new Error(`${label} exceeded size limit.`);
  }
  assertStrictBase64(normalized, label);
  return normalized;
}

function normalizeProviderImageUrl(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim();
  if (!normalized) {
    return undefined;
  }
  if (normalized.toLowerCase().startsWith("data:")) {
    assertValidImageDataUrl(normalized, "image generation data URL");
    return normalized;
  }
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return normalized;
    }
  } catch {
    // Intentionally fall through to report a stable validation error below.
  }
  throw new Error("Image generation result URL must be http(s) or a valid base64 data URL.");
}

function assertValidImageDataUrl(dataUrl: string, label: string): void {
  if (dataUrl.length > MAX_IMAGE_DATA_URL_BASE64_CHARS + 64) {
    throw new Error(`${label} exceeded size limit.`);
  }
  const match = IMAGE_DATA_URL_PATTERN.exec(dataUrl);
  if (!match) {
    throw new Error(`${label} must be a valid base64 data URL.`);
  }
  assertStrictBase64(match[2] ?? "", label);
}

export function assertStrictBase64(value: string, label: string): void {
  void decodeStrictBase64(value, label);
}

export function decodeStrictBase64(value: string, label: string): Buffer {
  const normalized = value.trim();
  if (!normalized) {
    throw new Error(`${label} base64 payload is empty.`);
  }
  const unpadded = normalized.replace(/=+$/, "");
  const firstPaddingIndex = normalized.indexOf("=");
  const paddingLength = normalized.match(/=+$/)?.[0].length ?? 0;
  if (
    normalized.length % 4 === 1 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(normalized) ||
    (firstPaddingIndex !== -1 && firstPaddingIndex < normalized.length - paddingLength)
  ) {
    throw new Error(`${label} must be valid base64.`);
  }
  const padded = `${unpadded}${"=".repeat((4 - (unpadded.length % 4)) % 4)}`;
  const decoded = Buffer.from(padded, "base64");
  if (decoded.length === 0 || decoded.toString("base64").replace(/=+$/, "") !== unpadded) {
    throw new Error(`${label} must be valid base64.`);
  }
  return decoded;
}
