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
  /** remote: OpenAI-compatible /v1/embeddings; local: a llama-server /embedding on this computer (loopback only; managed when absent). */
  url?: string;
  /** local: catalog id; remote: provider model name. */
  model?: string;
  dimensions?: number;
  /** Must be true for provider "remote". */
  remoteOptIn?: boolean;
  /** remote: the NAME of the environment variable that holds the key; never the key itself. */
  apiKeyEnv?: string;
}

/** The smaller catalog model (O2), for computers with less memory. */
export const SMALLER_MEMORY_EMBEDDING_MODEL_ID = "bge-small-en-v1.5-q8_0";

/**
 * What Settings shows about each pinned local model before it is downloaded. The Gateway's catalog
 * (`memory-embedding-model-catalog.ts`) is the authority; its test keeps these values equal to it.
 */
export interface MemoryEmbeddingModelDownloadSummary {
  readonly id: string;
  readonly file: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly dimensions: number;
}

export const MEMORY_EMBEDDING_MODEL_DOWNLOADS: readonly MemoryEmbeddingModelDownloadSummary[] = Object.freeze([
  Object.freeze({
    id: DEFAULT_MEMORY_EMBEDDING_MODEL_ID,
    file: "nomic-embed-text-v1.5.Q8_0.gguf",
    sizeBytes: 146_146_432,
    sha256: "3e24342164b3d94991ba9692fdc0dd08e3fd7362e0aacc396a9a5c54a544c3b7",
    dimensions: 768,
  }),
  Object.freeze({
    id: SMALLER_MEMORY_EMBEDDING_MODEL_ID,
    file: "bge-small-en-v1.5-q8_0.gguf",
    sizeBytes: 36_685_152,
    sha256: "f046db1dc724cf4f6f0a0c5917e922823b73eb1d27b8f9a9c2797f7866974804",
    dimensions: 384,
  }),
]);

/** The embedding profile version every stored vector carries (`<provider>:<model>:<dimensions>:<version>`). */
export const MEMORY_EMBEDDING_PROFILE_VERSION = "goatcitadel-embedding-v1";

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

/**
 * First run's memory search choice, the only one a `feature_flags` plan can carry: the default model on this computer,
 * or word match. A service, address, key or other model needs its own plan from Settings › Memory.
 */
export const FIRST_RUN_MEMORY_SEARCH_CHOICES = ["local", "off"] as const;
export type FirstRunMemorySearchChoice = (typeof FIRST_RUN_MEMORY_SEARCH_CHOICES)[number];

export function isFirstRunMemorySearchChoice(value: unknown): value is FirstRunMemorySearchChoice {
  return (FIRST_RUN_MEMORY_SEARCH_CHOICES as readonly unknown[]).includes(value);
}

export function firstRunMemorySearchConfig(choice: FirstRunMemorySearchChoice): MemoryEmbeddingsConfig {
  return memoryEmbeddingsConfigForSetupChoice(choice === "local" ? "local_now" : "off");
}

/** The choice this exact configuration came from, or nothing when it says more than first run can. */
export function firstRunMemorySearchChoice(config: MemoryEmbeddingsConfig): FirstRunMemorySearchChoice | undefined {
  return FIRST_RUN_MEMORY_SEARCH_CHOICES.find((choice) => {
    const expected = firstRunMemorySearchConfig(choice);
    const keys = new Set([...Object.keys(config), ...Object.keys(expected)]) as Set<keyof MemoryEmbeddingsConfig>;
    return [...keys].every((key) => config[key] === expected[key]);
  });
}

export type MemoryMatchMode = "meaning" | "word_match_only";

export type MemoryEmbeddingsFallbackReason =
  | "off"
  | "remote_not_opted_in"
  | "remote_not_allowlisted"
  | "local_url_not_loopback"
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

/**
 * Why the managed embedding server cannot use its model, when the Gateway knows.
 * `sha_mismatch`: the model file, or a finished download, failed its pinned sha256.
 * `model_unreadable`: the model file exists but could not be read to check it.
 * `model_refused`: the configured model is outside the pinned catalog, or its configured sha256 differs from the pin.
 * `download_failed`: the model download stopped for another reason.
 * `restart_exhausted`: the server kept exiting and its restart budget is spent.
 */
export type MemoryEmbeddingsServerFailure =
  | "sha_mismatch"
  | "model_unreadable"
  | "model_refused"
  | "download_failed"
  | "restart_exhausted";

export interface MemoryEmbeddingsServerStatus {
  state: MemoryEmbeddingsServerState;
  failure?: MemoryEmbeddingsServerFailure;
  /** The catalog model the managed server runs (memory's model, else `assistant.llamaCpp.embedding.modelId`). */
  modelId?: string;
  /** That model's catalog dimensions. */
  dimensions?: number;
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
  /** Whether llama.cpp is on this computer, so the local model could run. Reported whatever the provider is. */
  localServerInstalled?: boolean;
  reindex: MemoryEmbeddingsReindexProgress;
}

export const IDLE_MEMORY_EMBEDDINGS_REINDEX: Readonly<MemoryEmbeddingsReindexProgress> = Object.freeze({
  state: "idle",
  current: 0,
  stale: 0,
  total: 0,
});

/** Refusal sentence when a remote embeddings setting lacks the operator's opt-in. */
export const MEMORY_EMBEDDINGS_REMOTE_OPT_IN_REQUIRED = "Remote memory embeddings need the remote opt-in.";

/** Refusal sentence when the remote embeddings host is not in the outbound allowlist. */
export function memoryEmbeddingsAllowlistRequired(host: string): string {
  return `Add ${host} to the outbound allowlist before using remote memory embeddings.`;
}

/** Refusal sentence when a local embeddings URL names another machine. */
export const MEMORY_EMBEDDINGS_LOCAL_URL_LOOPBACK_ONLY =
  "A local embeddings server must run on this computer. Use a remote embeddings service for another machine.";

/**
 * Whether an embeddings URL names this computer: `localhost`, 127.0.0.0/8 or
 * `::1`. The hostname is compared as written (after URL normalization); no DNS
 * lookup happens. Another machine goes through `remote`, which needs the
 * opt-in, an allowlist entry and the ward check.
 */
export function isLoopbackEmbeddingsUrl(value: string): boolean {
  let hostname: string;
  try {
    hostname = new URL(value).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (hostname === "localhost" || hostname === "[::1]") return true;
  const octets = hostname.split(".");
  return (
    octets.length === 4 &&
    octets[0] === "127" &&
    octets.every((octet) => /^\d{1,3}$/u.test(octet) && Number(octet) <= 255)
  );
}

/**
 * Operator-only Settings Change Plan operation for memory search embeddings.
 * The `change.request` model tool and Chat readiness never carry it.
 */
export interface MemoryEmbeddingsRuntimeOperation {
  readonly operation: "memory_embeddings_configuration";
  readonly config: MemoryEmbeddingsConfig;
}

const MEMORY_EMBEDDINGS_CONFIG_KEYS = ["provider", "url", "model", "dimensions", "remoteOptIn", "apiKeyEnv"] as const;
const MEMORY_EMBEDDINGS_API_KEY_ENV = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
export const MAX_MEMORY_EMBEDDINGS_DIMENSIONS = 16_384;

/** Bounded shape check; an inline key, an unknown field or remote without the opt-in all fail. */
export function isMemoryEmbeddingsConfig(value: unknown): value is MemoryEmbeddingsConfig {
  if (!isPlainRecord(value) || !hasOnlyKnownKeys(value, MEMORY_EMBEDDINGS_CONFIG_KEYS)) return false;
  if (!(MEMORY_EMBEDDINGS_PROVIDERS as readonly unknown[]).includes(value.provider)) return false;
  if (value.url !== undefined && !isEmbeddingsUrl(value.url)) return false;
  if (value.model !== undefined && !isBoundedPrintable(value.model, 256)) return false;
  if (
    value.dimensions !== undefined &&
    !(
      typeof value.dimensions === "number" &&
      Number.isSafeInteger(value.dimensions) &&
      value.dimensions > 0 &&
      value.dimensions <= MAX_MEMORY_EMBEDDINGS_DIMENSIONS
    )
  )
    return false;
  if (value.remoteOptIn !== undefined && typeof value.remoteOptIn !== "boolean") return false;
  if (
    value.apiKeyEnv !== undefined &&
    !(typeof value.apiKeyEnv === "string" && MEMORY_EMBEDDINGS_API_KEY_ENV.test(value.apiKeyEnv))
  )
    return false;
  if (value.provider === "local" && value.url !== undefined && !isLoopbackEmbeddingsUrl(value.url)) return false;
  if (value.provider === "remote") {
    return value.remoteOptIn === true && value.url !== undefined && value.dimensions !== undefined;
  }
  // The opt-in and the key name belong to remote embeddings only.
  return value.remoteOptIn !== true && value.apiKeyEnv === undefined;
}

export function isMemoryEmbeddingsRuntimeOperation(value: unknown): value is MemoryEmbeddingsRuntimeOperation {
  return (
    isPlainRecord(value) &&
    value.operation === "memory_embeddings_configuration" &&
    hasOnlyKnownKeys(value, ["operation", "config"]) &&
    isMemoryEmbeddingsConfig(value.config)
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKnownKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function isBoundedPrintable(value: unknown, maxLength: number): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maxLength &&
    [...value].every((character) => character.charCodeAt(0) >= 32)
  );
}

function isEmbeddingsUrl(value: unknown): value is string {
  // A query or fragment could carry a credential; keys travel only by environment variable name.
  if (!isBoundedPrintable(value, 2_048) || /[?#]/u.test(value)) return false;
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}
