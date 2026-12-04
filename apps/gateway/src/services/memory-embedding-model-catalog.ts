// Adapted from OpenClaw extensions/llama-cpp/src/defaults.ts at 0b53e1442b4 (MIT, Copyright (c) 2026 OpenClaw Foundation). See THIRD_PARTY_NOTICES.md.
import { DEFAULT_MEMORY_EMBEDDING_MODEL_ID, type LlamaCppEmbeddingConfig } from "@goatcitadel/contracts";

export { DEFAULT_MEMORY_EMBEDDING_MODEL_ID };

/**
 * One local embedding model the managed llama.cpp embedding server may load.
 * Every download is pinned to `revision` (never `main`) and the file must match
 * `sha256` before the server starts.
 */
export interface MemoryEmbeddingModelCatalogEntry {
  id: string;
  label: string;
  license: "Apache-2.0" | "MIT";
  repo: string;
  revision: string;
  file: string;
  sizeBytes: number;
  sha256: string;
  dimensions: number;
  pooling: "mean" | "cls";
  contextSize: number;
  queryPrefix?: string;
  documentPrefix?: string;
}

const NOMIC_EMBED_TEXT_V1_5_Q8_0: MemoryEmbeddingModelCatalogEntry = Object.freeze({
  id: DEFAULT_MEMORY_EMBEDDING_MODEL_ID,
  label: "nomic-embed-text v1.5",
  license: "Apache-2.0",
  repo: "nomic-ai/nomic-embed-text-v1.5-GGUF",
  revision: "0188c9bf409793f810680a5a431e7b899c46104c",
  file: "nomic-embed-text-v1.5.Q8_0.gguf",
  sizeBytes: 146_146_432,
  sha256: "3e24342164b3d94991ba9692fdc0dd08e3fd7362e0aacc396a9a5c54a544c3b7",
  dimensions: 768,
  pooling: "mean",
  contextSize: 2048,
  queryPrefix: "search_query: ",
  documentPrefix: "search_document: ",
});

const BGE_SMALL_EN_V1_5_Q8_0: MemoryEmbeddingModelCatalogEntry = Object.freeze({
  id: "bge-small-en-v1.5-q8_0",
  label: "Smaller download",
  license: "MIT",
  repo: "ggml-org/bge-small-en-v1.5-Q8_0-GGUF",
  revision: "f2068edd9b54f2a369549ccc71f70ed273a2a801",
  file: "bge-small-en-v1.5-q8_0.gguf",
  sizeBytes: 36_685_152,
  sha256: "f046db1dc724cf4f6f0a0c5917e922823b73eb1d27b8f9a9c2797f7866974804",
  dimensions: 384,
  pooling: "cls",
  contextSize: 512,
});

/** The pinned local embedding models (O2). nomic is the default; bge-small is the smaller download. */
export const MEMORY_EMBEDDING_MODEL_CATALOG: ReadonlyMap<string, MemoryEmbeddingModelCatalogEntry> = new Map(
  [NOMIC_EMBED_TEXT_V1_5_Q8_0, BGE_SMALL_EN_V1_5_Q8_0].map((entry) => [entry.id, entry] as const),
);

export function findMemoryEmbeddingModel(modelId: string | undefined): MemoryEmbeddingModelCatalogEntry | undefined {
  return modelId ? MEMORY_EMBEDDING_MODEL_CATALOG.get(modelId) : undefined;
}

/** Owner decision D-5: the managed embedding server listens on 127.0.0.1:18081. */
export const DEFAULT_LLAMACPP_EMBEDDING_PORT = 18_081;
/** OpenClaw `DEFAULT_LLAMA_CPP_EMBEDDING_CONTEXT_SIZE`. */
export const DEFAULT_LLAMACPP_EMBEDDING_CONTEXT_SIZE = 2_048;

/** Fills `assistant.llamaCpp.embedding` defaults; the sha defaults to the catalog pin for the model. */
export function normalizeLlamaCppEmbeddingConfig(
  input: Partial<LlamaCppEmbeddingConfig> | undefined,
): LlamaCppEmbeddingConfig {
  const modelId =
    typeof input?.modelId === "string" && input.modelId.trim()
      ? input.modelId.trim()
      : DEFAULT_MEMORY_EMBEDDING_MODEL_ID;
  const modelSha256 =
    typeof input?.modelSha256 === "string" && input.modelSha256.trim()
      ? input.modelSha256.trim().toLowerCase()
      : (findMemoryEmbeddingModel(modelId)?.sha256 ?? "");
  return {
    enabled: input?.enabled === true,
    port: boundedInteger(input?.port, DEFAULT_LLAMACPP_EMBEDDING_PORT, 1_024, 65_535),
    modelId,
    modelSha256,
    contextSize: boundedInteger(input?.contextSize, DEFAULT_LLAMACPP_EMBEDDING_CONTEXT_SIZE, 256, 8_192),
  };
}

function boundedInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}
