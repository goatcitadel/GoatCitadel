import {
  DEFAULT_MEMORY_EMBEDDING_MODEL_ID,
  MEMORY_EMBEDDING_MODEL_DOWNLOADS,
  MEMORY_EMBEDDING_PROFILE_VERSION,
  SMALLER_MEMORY_EMBEDDING_MODEL_ID,
  isMemoryEmbeddingsConfig,
  memoryEmbeddingsConfigForSetupChoice,
  type ChangePlanRecord,
  type MemoryEmbeddingModelDownloadSummary,
  type MemoryEmbeddingsConfig,
  type MemoryEmbeddingsProvider,
  type MemoryEmbeddingsServerFailure,
  type MemoryEmbeddingsStatus,
} from "@goatcitadel/contracts";
import type { RuntimeSettingsResponse } from "@goatcitadel/mission-control-shared/api/types";
import { blockedServiceAddress } from "./web-search-state";

export const MEMORY_SEARCH_ANCHOR = "memory";
export const MEMORY_EMBEDDINGS_OPERATION = "memory_embeddings_configuration";
/** The embeddings status read: the managed model, its download and re-index progress. Kept with the lazy panel. */
export const MEMORY_EMBEDDINGS_STATUS_KEY = ["memory", "embeddings-status"] as const;
export const REMOTE_OPT_IN_LABEL = "Send memory text to this service to search it by meaning";

export const MEMORY_SEARCH_CHOICES: readonly { provider: MemoryEmbeddingsProvider; label: string; hint: string }[] = [
  {
    provider: "local",
    label: "On this computer (recommended)",
    hint: "A small model on this computer compares meaning. Memory text stays here.",
  },
  {
    provider: "remote",
    label: "A remote embeddings service",
    hint: "Memory text is sent to a service you choose, which compares meaning.",
  },
  { provider: "off", label: "Off (word match only)", hint: "Finds memories that share words with your message." },
];

/**
 * The draft a Settings visit edits. Remote fields stay text while they are typed, so an unfinished address or
 * dimension is kept rather than dropped; `memorySearchConfig` turns a complete draft into the saved shape.
 */
export interface MemorySearchDraft {
  provider: MemoryEmbeddingsProvider;
  url?: string;
  model?: string;
  dimensions?: string;
  apiKeyEnv?: string;
  remoteOptIn?: boolean;
}

const DRAFT_KEYS = ["provider", "url", "model", "dimensions", "apiKeyEnv", "remoteOptIn"] as const;

/** A stable string for the governed draft: fixed key order, empty fields left out. */
export function encodeMemorySearchDraft(draft: MemorySearchDraft): string {
  const entries = DRAFT_KEYS.flatMap((key) => {
    const value = draft[key];
    if (value === undefined || value === "" || (key === "remoteOptIn" && value !== true)) return [];
    return [[key, value] as const];
  });
  return JSON.stringify(Object.fromEntries(entries));
}

export function decodeMemorySearchDraft(value: string): MemorySearchDraft {
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    const provider = ["local", "remote", "off"].includes(parsed.provider as string)
      ? (parsed.provider as MemoryEmbeddingsProvider)
      : "off";
    const text = (key: string) => (typeof parsed[key] === "string" ? (parsed[key] as string) : undefined);
    return {
      provider,
      ...(text("url") !== undefined ? { url: text("url") } : {}),
      ...(text("model") !== undefined ? { model: text("model") } : {}),
      ...(text("dimensions") !== undefined ? { dimensions: text("dimensions") } : {}),
      ...(text("apiKeyEnv") !== undefined ? { apiKeyEnv: text("apiKeyEnv") } : {}),
      ...(parsed.remoteOptIn === true ? { remoteOptIn: true } : {}),
    };
  } catch {
    return { provider: "off" };
  }
}

function draftFromConfig(config: MemoryEmbeddingsConfig): MemorySearchDraft {
  return {
    provider: config.provider,
    ...(config.url ? { url: config.url } : {}),
    ...(config.model ? { model: config.model } : {}),
    ...(config.dimensions !== undefined ? { dimensions: String(config.dimensions) } : {}),
    ...(config.apiKeyEnv ? { apiKeyEnv: config.apiKeyEnv } : {}),
    ...(config.remoteOptIn === true ? { remoteOptIn: true } : {}),
  };
}

/** The saved setting as a draft; `undefined` when the Gateway did not report it (an older Gateway). */
export function readMemorySearchDraft(settings: RuntimeSettingsResponse): string | undefined {
  const config = settings.memory?.embeddings;
  if (!config || !["local", "remote", "off"].includes(config.provider)) return undefined;
  return encodeMemorySearchDraft(draftFromConfig(config));
}

/** The draft a choice starts from. Choosing remote restores what was typed before, if anything. */
export function draftForChoice(provider: MemoryEmbeddingsProvider, remembered?: MemorySearchDraft): MemorySearchDraft {
  if (provider === "remote") return remembered?.provider === "remote" ? remembered : { provider: "remote" };
  return draftFromConfig(memoryEmbeddingsConfigForSetupChoice(provider === "local" ? "local_now" : "off"));
}

/** A complete draft as the saved shape; `undefined` while a remote draft is unfinished or not opted in. */
export function memorySearchConfig(draft: MemorySearchDraft): MemoryEmbeddingsConfig | undefined {
  const dimensions = draft.dimensions?.trim() ? Number(draft.dimensions.trim()) : undefined;
  const config: MemoryEmbeddingsConfig = {
    provider: draft.provider,
    ...(draft.url?.trim() ? { url: draft.url.trim() } : {}),
    ...(draft.model?.trim() ? { model: draft.model.trim() } : {}),
    ...(dimensions !== undefined ? { dimensions } : {}),
    ...(draft.provider === "remote" && draft.apiKeyEnv?.trim() ? { apiKeyEnv: draft.apiKeyEnv.trim() } : {}),
    ...(draft.provider === "remote" && draft.remoteOptIn ? { remoteOptIn: true } : {}),
  };
  return isMemoryEmbeddingsConfig(config) ? config : undefined;
}

/** A complete draft in the form the Gateway saves it (trimmed text, a numeric dimension); others unchanged. */
export function normalizeMemorySearchDraft(value: string): string {
  const config = memorySearchConfig(decodeMemorySearchDraft(value));
  return config ? encodeMemorySearchDraft(draftFromConfig(config)) : value;
}

/** What still keeps a remote draft from review, in the order the form shows its fields. */
export function remoteDraftProblem(draft: MemorySearchDraft): {
  url?: string;
  dimensions?: string;
  apiKeyEnv?: string;
} {
  const problems: { url?: string; dimensions?: string; apiKeyEnv?: string } = {};
  const url = draft.url?.trim();
  if (url) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(url);
    } catch {
      parsed = undefined;
    }
    if (!parsed || !["http:", "https:"].includes(parsed.protocol)) {
      problems.url = "Enter a full address that starts with https:// or http://.";
    } else if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      problems.url = "Leave out sign-in details, ? and #. Name the key's environment variable below instead.";
    } else {
      // The Gateway blocks these for a remote service even when the allowlist names them.
      const blocked = blockedServiceAddress(url);
      if (blocked === "this-computer") {
        problems.url = "A remote service cannot run on this computer. Choose On this computer instead.";
      } else if (blocked === "reserved") {
        problems.url =
          "This address is private or reserved, so a remote service cannot use it. Enter a public address.";
      }
    }
  }
  const dimensions = draft.dimensions?.trim();
  if (dimensions && !(/^\d{1,5}$/u.test(dimensions) && Number(dimensions) > 0 && Number(dimensions) <= 16_384)) {
    problems.dimensions = "Enter a whole number from 1 to 16384.";
  }
  const key = draft.apiKeyEnv?.trim();
  if (key && !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(key)) {
    problems.apiKeyEnv = "Use letters, digits and underscores, starting with a letter or underscore.";
  }
  return problems;
}

export function hostOfAddress(value: string | undefined): string | undefined {
  if (!value?.trim()) return undefined;
  try {
    return new URL(value.trim()).host.toLowerCase();
  } catch {
    return undefined;
  }
}

export function describeMemorySearchDraft(draft: MemorySearchDraft): string {
  const choice = MEMORY_SEARCH_CHOICES.find((item) => item.provider === draft.provider)!.label;
  if (draft.provider === "remote") {
    const host = hostOfAddress(draft.url);
    return host ? `${choice} (${host})` : choice;
  }
  if (draft.provider === "local" && draft.model === SMALLER_MEMORY_EMBEDDING_MODEL_ID)
    return `${choice}, smaller model`;
  return choice;
}

export const matchesMemorySearchPlan = (plan: ChangePlanRecord, submitted: string) => {
  if (plan.request.kind !== "runtime_configuration") return false;
  const change = plan.request.change;
  return (
    change.operation === MEMORY_EMBEDDINGS_OPERATION &&
    plan.target.ownerId === "runtime_settings" &&
    encodeMemorySearchDraft(draftFromConfig(change.config)) === submitted
  );
};

export function findDownload(modelId: string | undefined): MemoryEmbeddingModelDownloadSummary | undefined {
  return MEMORY_EMBEDDING_MODEL_DOWNLOADS.find((entry) => entry.id === modelId);
}

/** The catalog model a managed local setting loads: the one it names, else the default. */
export function savedLocalModel(draft: MemorySearchDraft): MemoryEmbeddingModelDownloadSummary | undefined {
  if (draft.provider !== "local" || draft.url) return undefined;
  return findDownload(draft.model ?? DEFAULT_MEMORY_EMBEDDING_MODEL_ID);
}

export const SMALLER_DOWNLOAD = findDownload(SMALLER_MEMORY_EMBEDDING_MODEL_ID)!;
export const DEFAULT_DOWNLOAD = findDownload(DEFAULT_MEMORY_EMBEDDING_MODEL_ID)!;

/** Decimal megabytes, as the download size is quoted (146,146,432 bytes is "146 MB"). */
export function formatMegabytes(bytes: number): string {
  return `${Math.round(bytes / 1_000_000)} MB`;
}

/** How often an open page reads the status again while a download, start or re-index is under way. */
export const MEMORY_SEARCH_ACTIVE_POLL_MS = 2_000;

export function memorySearchIsMoving(status: MemoryEmbeddingsStatus | undefined): boolean {
  const download = status?.server?.download?.status;
  return (
    download === "queued" ||
    download === "running" ||
    status?.server?.state === "starting" ||
    status?.reindex.state === "running"
  );
}

export type MemorySearchPhase =
  | { kind: "downloading"; bytes: number; total: number; percent: number; jobId: string }
  | { kind: "checksum_failed" }
  | { kind: "failed"; cause?: MemoryEmbeddingsServerFailure }
  | { kind: "model_missing" }
  | { kind: "ready" };

/** Where the managed local model stands, from the Gateway's status. */
export function memorySearchPhase(
  status: MemoryEmbeddingsStatus | undefined,
  model: MemoryEmbeddingModelDownloadSummary | undefined,
): MemorySearchPhase {
  const server = status?.server;
  const download = server?.download;
  if (download && (download.status === "queued" || download.status === "running")) {
    const total = download.totalBytes && download.totalBytes > 0 ? download.totalBytes : (model?.sizeBytes ?? 0);
    const bytes = Math.max(0, Math.min(download.bytesDownloaded, total || download.bytesDownloaded));
    return {
      kind: "downloading",
      bytes,
      total,
      percent: total > 0 ? Math.round((bytes / total) * 100) : 0,
      jobId: download.jobId,
    };
  }
  if (status?.configuredProvider !== "local") return { kind: "ready" };
  // Only the Gateway's own cause names a checksum problem; any other failure stays generic.
  if (server?.failure === "sha_mismatch") return { kind: "checksum_failed" };
  if (server?.failure || server?.state === "failed") {
    return server.failure ? { kind: "failed", cause: server.failure } : { kind: "failed" };
  }
  // A Gateway that predates failure causes reports a failed download only on the job.
  if (download?.status === "failed") return { kind: "failed", cause: "download_failed" };
  if (server?.state === "model_missing" || status.reason === "model_missing") return { kind: "model_missing" };
  return { kind: "ready" };
}

/** The first sentence of the error callout for a failure that is not a checksum mismatch. */
export function serverFailureSentence(cause: MemoryEmbeddingsServerFailure | undefined): string {
  switch (cause) {
    case "download_failed":
      return "The model download did not finish.";
    case "model_unreadable":
      return "GoatCitadel could not read the downloaded model file to check it.";
    case "model_refused":
      return "The configured model is not one GoatCitadel can check, so it was not used.";
    case "restart_exhausted":
      return "The local model server kept stopping, so GoatCitadel stopped restarting it.";
    default:
      return "GoatCitadel could not use the local model.";
  }
}

/** Whether downloading the model again is the retry for this failure; otherwise the retry reads the status again. */
export function failureRetriesDownload(cause: MemoryEmbeddingsServerFailure | undefined): boolean {
  return cause === "download_failed" || cause === "model_unreadable";
}

/** The sentence after "Word match only": why search by meaning is not in use. */
export function wordMatchReason(status: MemoryEmbeddingsStatus): string | undefined {
  if (status.matchMode !== "word_match_only") return undefined;
  switch (status.reason) {
    case "off":
      return "Search by meaning is turned off.";
    case "model_missing":
      return "The local model is not downloaded yet.";
    case "server_unavailable":
      return status.server?.state === "not_installed"
        ? "llama.cpp is not installed on this computer, so the local model can't run."
        : "The local model could not start. GoatCitadel tries again the next time it searches memory.";
    case "remote_not_opted_in":
      return "The remote service is not used until you opt in to sending it memory text.";
    case "remote_not_allowlisted":
      return "The remote service's host is not in the outbound allowlist.";
    case "local_url_not_loopback":
      return "The saved local address names another computer. A local model must run on this one.";
    case "route_local_ward":
      return "A ward keeps this workspace's memory on this computer, so the remote service is not used.";
    case "provider_error":
      return "The embeddings setting is incomplete, or the service returned an error.";
    case "unsupported_provider":
      return "The embeddings provider set in GoatCitadel's environment is not supported.";
    default:
      return status.source === "environment"
        ? "GoatCitadel's environment variables set memory search to word match."
        : "Search by meaning is turned off.";
  }
}

/** The vector profile id a provider, model and dimension produce, as stored with every vector. */
export function memoryEmbeddingProfileId(provider: string, modelId: string, dimensions: number): string {
  return `${provider}:${modelId}:${dimensions}:${MEMORY_EMBEDDING_PROFILE_VERSION}`;
}
