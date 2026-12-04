import { isLoopbackEmbeddingsUrl, MEMORY_EMBEDDINGS_LOCAL_URL_LOOPBACK_ONLY } from "@goatcitadel/contracts";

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
  /** llamacpp: loopback only (this computer). remote: must pass `egressAllowlist`. */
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
  /**
   * Outbound allowlist a settings-sourced remote URL must pass before any text
   * is sent. Absent for local sources. Env-var remote never reads it (D-3).
   */
  egressAllowlist?: readonly string[];
}

/**
 * Whether a workspace's text may reach a remote embeddings provider. A
 * `route_local` Citadel Ward answers false. A rejection or throw keeps the
 * text local. It applies to EVERY remote embedding, settings or environment.
 */
export type EmbeddingRemoteWorkspaceGuard = (workspaceId: string | undefined) => boolean | Promise<boolean>;

let installedSource: Readonly<EmbeddingRuntimeSource> | undefined;
let installedRemoteGuard: EmbeddingRemoteWorkspaceGuard | undefined;

/**
 * Installs (or clears) the settings source. A llamacpp source must name this
 * computer; anything else throws and leaves no source installed.
 */
export function setEmbeddingRuntimeSource(source: EmbeddingRuntimeSource | undefined): void {
  if (source?.provider === "llamacpp" && !isLoopbackEmbeddingsUrl(source.url)) {
    installedSource = undefined;
    throw new TypeError(MEMORY_EMBEDDINGS_LOCAL_URL_LOOPBACK_ONLY);
  }
  installedSource = source
    ? Object.freeze({
        ...source,
        ...(source.egressAllowlist ? { egressAllowlist: Object.freeze([...source.egressAllowlist]) } : {}),
      })
    : undefined;
}

export function getEmbeddingRuntimeSource(): Readonly<EmbeddingRuntimeSource> | undefined {
  return installedSource;
}

/** Installs (or clears) the workspace privacy guard every remote embedding consults. */
export function setEmbeddingRemoteWorkspaceGuard(guard: EmbeddingRemoteWorkspaceGuard | undefined): void {
  installedRemoteGuard = guard;
}

export function getEmbeddingRemoteWorkspaceGuard(): EmbeddingRemoteWorkspaceGuard | undefined {
  return installedRemoteGuard;
}
