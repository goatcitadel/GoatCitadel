import {
  DEFAULT_MEMORY_EMBEDDING_MODEL_ID,
  IDLE_MEMORY_EMBEDDINGS_REINDEX,
  type MemoryEmbeddingsConfig,
  type MemoryEmbeddingsFallbackReason,
  type MemoryEmbeddingsServerStatus,
  type MemoryEmbeddingsStatus,
} from "@goatcitadel/contracts";
import {
  normalizeEmbeddingProviderId,
  setEmbeddingRuntimeSource,
  type EmbeddingRuntimeSource,
} from "@goatcitadel/policy-engine";

/**
 * Turns the operator's `assistant.memory.embeddings` setting into the single
 * embedding source `@goatcitadel/policy-engine` reads, plus an honest status.
 * `GOATCITADEL_EMBEDDINGS_*` environment variables still win; env-var remote
 * embeddings stay exempt from the remote opt-in (owner decision D-3).
 */

export interface MemoryEmbeddingsRuntimeConfig {
  assistant: { memory: { embeddings?: MemoryEmbeddingsConfig } };
}

export interface MemoryEmbeddingsLocalServer {
  baseUrl: string;
  state: MemoryEmbeddingsServerStatus;
}

export interface MemoryEmbeddingsRuntimeInput {
  config: MemoryEmbeddingsRuntimeConfig;
  env: NodeJS.ProcessEnv;
  /** The managed embedding server (Task 4). Absent until it exists. */
  localServer?: MemoryEmbeddingsLocalServer;
}

export type MemoryEmbeddingsRuntimeStatus = Omit<MemoryEmbeddingsStatus, "reindex">;

export interface MemoryEmbeddingsRuntimeResolution {
  source?: EmbeddingRuntimeSource;
  status: MemoryEmbeddingsRuntimeStatus;
}

const EMBEDDING_ENV_KEYS = [
  "GOATCITADEL_EMBEDDINGS_PROVIDER",
  "GOATCITADEL_EMBEDDINGS_URL",
  "GOATCITADEL_EMBEDDINGS_MODEL",
  "GOATCITADEL_EMBEDDINGS_DIMENSIONS",
] as const;

const REMOTE_DEFAULT_MODEL_ID = "text-embedding-3-small";
const LLAMACPP_DEFAULT_MODEL_ID = "llamacpp-embedding";

/** Known local models; Task 4's pinned catalog replaces this. */
const KNOWN_LOCAL_MODELS: ReadonlyMap<string, { dimensions: number; queryPrefix?: string; documentPrefix?: string }> =
  new Map([
    [
      DEFAULT_MEMORY_EMBEDDING_MODEL_ID,
      { dimensions: 768, queryPrefix: "search_query: ", documentPrefix: "search_document: " },
    ],
  ]);

const USABLE_SERVER_STATES = new Set<MemoryEmbeddingsServerStatus["state"]>(["running", "stopped", "starting"]);

export function resolveMemoryEmbeddingsRuntime(input: MemoryEmbeddingsRuntimeInput): MemoryEmbeddingsRuntimeResolution {
  const config = input.config.assistant.memory.embeddings ?? { provider: "off" };
  if (hasEmbeddingEnvironment(input.env)) {
    return { status: resolveEnvironmentStatus(config, input.env) };
  }
  switch (config.provider) {
    case "local":
      return resolveLocal(config, input.localServer);
    case "remote":
      return resolveRemote(config, input.env);
    case "off":
      return { status: wordMatchOnly(config, "default", "off") };
    default:
      return { status: wordMatchOnly(config, "settings", "unsupported_provider") };
  }
}

/** Resolves the setting and installs it as the process-wide embedding source. */
export function applyMemoryEmbeddingsRuntime(input: MemoryEmbeddingsRuntimeInput): MemoryEmbeddingsRuntimeStatus {
  const { source, status } = resolveMemoryEmbeddingsRuntime(input);
  setEmbeddingRuntimeSource(source);
  return status;
}

/** Status for `retrievalStatus` until the re-index job (Task 5) reports progress. */
export function readMemoryEmbeddingsStatus(input: MemoryEmbeddingsRuntimeInput): MemoryEmbeddingsStatus {
  return { ...resolveMemoryEmbeddingsRuntime(input).status, reindex: { ...IDLE_MEMORY_EMBEDDINGS_REINDEX } };
}

function resolveLocal(
  config: MemoryEmbeddingsConfig,
  localServer: MemoryEmbeddingsLocalServer | undefined,
): MemoryEmbeddingsRuntimeResolution {
  const server = localServer ? { server: { ...localServer.state } } : {};
  const url = config.url ?? managedServerUrl(localServer);
  if (!url) {
    const reason: MemoryEmbeddingsFallbackReason =
      localServer?.state.state === "failed" ? "server_unavailable" : "model_missing";
    return { status: { ...wordMatchOnly(config, "settings", reason), ...server } };
  }
  const modelId = config.model ?? (config.url ? LLAMACPP_DEFAULT_MODEL_ID : DEFAULT_MEMORY_EMBEDDING_MODEL_ID);
  const known = KNOWN_LOCAL_MODELS.get(modelId);
  const dimensions = config.dimensions ?? known?.dimensions;
  if (!isPositiveInteger(dimensions)) {
    return { status: { ...wordMatchOnly(config, "settings", "provider_error"), ...server } };
  }
  const source: EmbeddingRuntimeSource = {
    provider: "llamacpp",
    url,
    modelId,
    dimensions,
    ...(known?.queryPrefix ? { queryPrefix: known.queryPrefix } : {}),
    ...(known?.documentPrefix ? { documentPrefix: known.documentPrefix } : {}),
  };
  return {
    source,
    status: {
      configuredProvider: "local",
      effectiveProvider: "llamacpp",
      matchMode: "meaning",
      source: "settings",
      modelId,
      dimensions,
      ...server,
    },
  };
}

function resolveRemote(config: MemoryEmbeddingsConfig, env: NodeJS.ProcessEnv): MemoryEmbeddingsRuntimeResolution {
  if (config.remoteOptIn !== true) {
    return { status: wordMatchOnly(config, "settings", "remote_not_opted_in") };
  }
  if (!config.url || !isPositiveInteger(config.dimensions)) {
    return { status: wordMatchOnly(config, "settings", "provider_error") };
  }
  const modelId = config.model ?? REMOTE_DEFAULT_MODEL_ID;
  const apiKey = config.apiKeyEnv ? nonEmpty(env[config.apiKeyEnv]) : undefined;
  return {
    source: {
      provider: "remote",
      url: config.url,
      modelId,
      dimensions: config.dimensions,
      ...(apiKey ? { apiKey } : {}),
    },
    status: {
      configuredProvider: "remote",
      effectiveProvider: "remote",
      matchMode: "meaning",
      source: "settings",
      modelId,
      dimensions: config.dimensions,
    },
  };
}

function resolveEnvironmentStatus(
  config: MemoryEmbeddingsConfig,
  env: NodeJS.ProcessEnv,
): MemoryEmbeddingsRuntimeStatus {
  const provider = normalizeEmbeddingProviderId(nonEmpty(env.GOATCITADEL_EMBEDDINGS_PROVIDER) ?? "pseudo");
  if (provider === "pseudo") {
    return wordMatchOnly(config, "environment");
  }
  if (provider === "unsupported") {
    return wordMatchOnly(config, "environment", "unsupported_provider");
  }
  const url = nonEmpty(env.GOATCITADEL_EMBEDDINGS_URL);
  const dimensions = Number(nonEmpty(env.GOATCITADEL_EMBEDDINGS_DIMENSIONS));
  if (!url || !Number.isFinite(dimensions) || dimensions <= 0) {
    return wordMatchOnly(config, "environment", "provider_error");
  }
  return {
    configuredProvider: config.provider,
    effectiveProvider: provider,
    matchMode: "meaning",
    source: "environment",
    modelId:
      nonEmpty(env.GOATCITADEL_EMBEDDINGS_MODEL) ??
      (provider === "llamacpp" ? LLAMACPP_DEFAULT_MODEL_ID : REMOTE_DEFAULT_MODEL_ID),
    dimensions: Math.floor(dimensions),
  };
}

function wordMatchOnly(
  config: MemoryEmbeddingsConfig,
  source: MemoryEmbeddingsRuntimeStatus["source"],
  reason?: MemoryEmbeddingsFallbackReason,
): MemoryEmbeddingsRuntimeStatus {
  return {
    configuredProvider: config.provider,
    effectiveProvider: "pseudo",
    matchMode: "word_match_only",
    source,
    ...(reason ? { reason } : {}),
  };
}

function managedServerUrl(localServer: MemoryEmbeddingsLocalServer | undefined): string | undefined {
  if (!localServer || !USABLE_SERVER_STATES.has(localServer.state.state)) {
    return undefined;
  }
  return `${localServer.baseUrl.replace(/\/+$/u, "")}/embedding`;
}

function hasEmbeddingEnvironment(env: NodeJS.ProcessEnv): boolean {
  return EMBEDDING_ENV_KEYS.some((key) => nonEmpty(env[key]) !== undefined);
}

function isPositiveInteger(value: number | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
