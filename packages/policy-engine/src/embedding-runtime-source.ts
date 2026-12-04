/**
 * The single embedding source the Gateway installs from the operator's
 * `assistant.memory.embeddings` setting. `local-embeddings.ts` reads it only
 * when no `GOATCITADEL_EMBEDDINGS_*` environment variable is set, so env setups
 * keep resolving exactly as before.
 *
 * The source is process-wide on purpose: it replaces direct `process.env`
 * reads at the resolution seam without threading config through every
 * `generateEmbedding` call site.
 */
export interface EmbeddingRuntimeSource {
  provider: "llamacpp" | "remote";
  url: string;
  modelId: string;
  dimensions: number;
  /** Read from the environment variable the setting names; never persisted. */
  apiKey?: string;
  timeoutMs?: number;
  /** Prepended to text embedded for a query (purpose `embedding_query`). */
  queryPrefix?: string;
  /** Prepended to text embedded for storage (every other purpose). */
  documentPrefix?: string;
}

let installedSource: Readonly<EmbeddingRuntimeSource> | undefined;

export function setEmbeddingRuntimeSource(source: EmbeddingRuntimeSource | undefined): void {
  installedSource = source ? Object.freeze({ ...source }) : undefined;
}

export function getEmbeddingRuntimeSource(): Readonly<EmbeddingRuntimeSource> | undefined {
  return installedSource;
}
