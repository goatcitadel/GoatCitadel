/**
 * Memory search embeddings, as the operator chooses them in Settings
 * (`assistant.memory.embeddings`). `GOATCITADEL_EMBEDDINGS_*` environment
 * variables still win over this setting.
 *
 * Whenever no real embedding provider is active, memory search falls back to
 * word match and the status says "Word match only".
 */
export const MEMORY_EMBEDDINGS_PROVIDERS = ["local", "remote", "off"] as const;
export type MemoryEmbeddingsProvider = (typeof MEMORY_EMBEDDINGS_PROVIDERS)[number];

/** Default local catalog model (O2). The managed-server catalog reuses this id. */
export const DEFAULT_MEMORY_EMBEDDING_MODEL_ID = "nomic-embed-text-v1.5-q8_0";

export interface MemoryEmbeddingsConfig {
  provider: MemoryEmbeddingsProvider;
  /** remote: OpenAI-compatible /v1/embeddings; local: an external llama-server /embedding (managed when absent). */
  url?: string;
  /** local: catalog id; remote: provider model name. */
  model?: string;
  dimensions?: number;
  /** Must be true for provider "remote". */
  remoteOptIn?: boolean;
  /** remote: the NAME of the environment variable that holds the key; never the key itself. */
  apiKeyEnv?: string;
}

export type MemoryEmbeddingsSetupChoice = "local_now" | "local_later" | "remote" | "off";

export function memoryEmbeddingsConfigForSetupChoice(choice: MemoryEmbeddingsSetupChoice): MemoryEmbeddingsConfig {
  switch (choice) {
    case "local_now":
      return { provider: "local", model: DEFAULT_MEMORY_EMBEDDING_MODEL_ID };
    case "remote":
      // The remote opt-in is still required before any text leaves the machine.
      return { provider: "remote" };
    case "local_later":
    case "off":
      return { provider: "off" };
  }
}

export type MemoryMatchMode = "meaning" | "word_match_only";

export type MemoryEmbeddingsFallbackReason =
  | "off"
  | "remote_not_opted_in"
  | "remote_not_allowlisted"
  | "route_local_ward"
  | "model_missing"
  | "server_unavailable"
  | "provider_error"
  | "unsupported_provider";

export type MemoryEmbeddingsServerState =
  | "not_installed"
  | "model_missing"
  | "stopped"
  | "starting"
  | "running"
  | "failed";

export interface MemoryEmbeddingsServerStatus {
  state: MemoryEmbeddingsServerState;
  download?: { jobId: string; bytesDownloaded: number; totalBytes?: number; status: string };
}

export interface MemoryEmbeddingsReindexProgress {
  state: "idle" | "running" | "failed";
  targetProfileId?: string;
  current: number;
  stale: number;
  total: number;
  lastError?: string;
}

export interface MemoryEmbeddingsStatus {
  configuredProvider: MemoryEmbeddingsProvider;
  effectiveProvider: "llamacpp" | "remote" | "pseudo";
  matchMode: MemoryMatchMode;
  source: "settings" | "environment" | "default";
  modelId?: string;
  dimensions?: number;
  reason?: MemoryEmbeddingsFallbackReason;
  server?: MemoryEmbeddingsServerStatus;
  reindex: MemoryEmbeddingsReindexProgress;
}

export const IDLE_MEMORY_EMBEDDINGS_REINDEX: Readonly<MemoryEmbeddingsReindexProgress> = Object.freeze({
  state: "idle",
  current: 0,
  stale: 0,
  total: 0,
});
