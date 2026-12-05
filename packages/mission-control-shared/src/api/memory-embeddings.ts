import type { MemoryEmbeddingsStatus } from "@goatcitadel/contracts";
import { request } from "./client-core.js";

// Kept apart from api/memory so the Memory search panel's calls load with that lazy panel, not at startup.

/** Memory search: the configured and effective embeddings provider, the managed server and re-index progress. */
export async function fetchMemoryEmbeddingsStatus(): Promise<MemoryEmbeddingsStatus> {
  return request<MemoryEmbeddingsStatus>("/api/v1/memory/embeddings/status");
}

/**
 * Starts downloading a pinned catalog embedding model. The Gateway runs one download at a time; asking again for the
 * model already downloading returns its progress.
 */
export async function startMemoryEmbeddingModelDownload(modelId: string): Promise<MemoryEmbeddingsStatus> {
  return request<MemoryEmbeddingsStatus>("/api/v1/memory/embeddings/model/download", {
    method: "POST",
    body: JSON.stringify({ modelId }),
  });
}
