import {
  DEFAULT_MEMORY_EMBEDDING_MODEL_ID,
  IDLE_MEMORY_EMBEDDINGS_REINDEX,
  MEMORY_EMBEDDINGS_LOCAL_URL_LOOPBACK_ONLY,
  MEMORY_EMBEDDINGS_REMOTE_OPT_IN_REQUIRED,
  MEMORY_EMBEDDING_MODEL_DOWNLOADS,
  SemanticValidationError,
  ValidationError,
  isLoopbackEmbeddingsUrl,
  firstRunMemorySearchChoice,
  isMemoryEmbeddingsConfig,
  memoryEmbeddingsAllowlistRequired,
  type FirstRunMemorySearchChoice,
  type LlamaCppEmbeddingConfig,
  type MemoryEmbeddingsConfig,
  type MemoryEmbeddingsFallbackReason,
  type MemoryEmbeddingsReindexProgress,
  type MemoryEmbeddingsServerStatus,
  type MemoryEmbeddingsStatus,
  type MemoryMatchMode,
} from "@goatcitadel/contracts";
import {
  assertNotPrivateOrReservedHost,
  currentEmbeddingProfile,
  isHostAllowed,
  normalizeEmbeddingProviderId,
  parseEmbeddingDimensionsEnv,
  setEmbeddingRemoteWorkspaceGuard,
  setEmbeddingRuntimeSource,
  type EmbeddingRuntimeSource,
} from "@goatcitadel/policy-engine";
import { resolveWardEffectForExternalAction, type CitadelWardGateStorage } from "./citadel-ward-gate.js";
import {
  EXTERNAL_LOCAL_EMBEDDING_MODEL_ID,
  resolveEffectiveLocalEmbeddingProfile,
} from "./memory-embedding-model-catalog.js";

/**
 * Turns the operator's `assistant.memory.embeddings` setting into the single
 * embedding source `@goatcitadel/policy-engine` reads, plus an honest status.
 * `GOATCITADEL_EMBEDDINGS_*` environment variables still win; env-var remote
 * embeddings stay exempt from the remote opt-in (owner decision D-3).
 */

export interface MemoryEmbeddingsRuntimeConfig {
  assistant: {
    memory: { embeddings?: MemoryEmbeddingsConfig };
    /** The managed embedding server's settings; its model decides the local profile when memory names none. */
    llamaCpp?: { embedding?: Partial<LlamaCppEmbeddingConfig> };
  };
  /** Settings-sourced remote embeddings need their host here. Absent means an empty allowlist. */
  toolPolicy?: { sandbox: { networkAllowlist: readonly string[] } };
}

export interface MemoryEmbeddingsLocalServer {
  baseUrl: string;
  state: MemoryEmbeddingsServerStatus;
  /** Why a `failed` server cannot embed, when the cause is known (a refused model is `model_missing`). */
  failure?: MemoryEmbeddingsFallbackReason;
}

export interface MemoryEmbeddingsRuntimeInput {
  config: MemoryEmbeddingsRuntimeConfig;
  env: NodeJS.ProcessEnv;
  /** The managed embedding server. Absent: the registered source (see `setMemoryEmbeddingsLocalServerSource`) is read. */
  localServer?: MemoryEmbeddingsLocalServer;
}

/** Reads the managed embedding server's live state; the Gateway registers its embedding runtime here. */
export type MemoryEmbeddingsLocalServerSource = () => MemoryEmbeddingsLocalServer | undefined;

let localServerSource: MemoryEmbeddingsLocalServerSource | undefined;

export function setMemoryEmbeddingsLocalServerSource(source: MemoryEmbeddingsLocalServerSource | undefined): void {
  localServerSource = source;
}

function withLocalServer<T extends Omit<MemoryEmbeddingsRuntimeInput, "config">>(input: T): T {
  if (input.localServer || !localServerSource) return input;
  const localServer = localServerSource();
  return localServer ? { ...input, localServer } : input;
}

/** Reads the re-index job's live progress; the Gateway registers its re-index service here. */
export type MemoryEmbeddingsReindexSource = () => MemoryEmbeddingsReindexProgress;

let reindexSource: MemoryEmbeddingsReindexSource | undefined;

export function setMemoryEmbeddingsReindexSource(source: MemoryEmbeddingsReindexSource | undefined): void {
  reindexSource = source;
}

/** Whether stored vectors are being re-embedded for this profile; semantic search reports `building` meanwhile. */
export function isMemoryEmbeddingsReindexing(profileId: string): boolean {
  const progress = reindexSource?.();
  return progress?.state === "running" && progress.targetProfileId === profileId;
}

/** Called after an apply whose effective embedding profile changed (a provider or model switch, a server that stopped or came back). */
export type MemoryEmbeddingsProfileChangeListener = (profileId: string) => void;

let profileChangeListener: MemoryEmbeddingsProfileChangeListener | undefined;
let lastAppliedProfileId: string | undefined;

export function setMemoryEmbeddingsProfileChangeListener(
  listener: MemoryEmbeddingsProfileChangeListener | undefined,
): void {
  profileChangeListener = listener;
  lastAppliedProfileId = listener ? currentEmbeddingProfile().profileId : undefined;
}

/**
 * Workspace → Citadel → Ward lookup for the `route_local` privacy guard. A
 * getter lets boot install the source before storage exists.
 */
export type MemoryEmbeddingsWardStorage = () => CitadelWardGateStorage | undefined;

export interface WorkspaceEmbeddingMode {
  matchMode: MemoryMatchMode;
  reason?: MemoryEmbeddingsFallbackReason;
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
const LLAMACPP_DEFAULT_MODEL_ID = EXTERNAL_LOCAL_EMBEDDING_MODEL_ID;

const USABLE_SERVER_STATES = new Set<MemoryEmbeddingsServerStatus["state"]>(["running", "stopped", "starting"]);

export function resolveMemoryEmbeddingsRuntime(input: MemoryEmbeddingsRuntimeInput): MemoryEmbeddingsRuntimeResolution {
  const config = input.config.assistant.memory.embeddings ?? { provider: "off" };
  if (hasEmbeddingEnvironment(input.env)) {
    return { status: resolveEnvironmentStatus(config, input.env) };
  }
  switch (config.provider) {
    case "local":
      return resolveLocal(config, input.localServer, input.config.assistant.llamaCpp?.embedding);
    case "remote":
      return resolveRemote(config, input.env, input.config.toolPolicy?.sandbox.networkAllowlist ?? []);
    case "off":
      return { status: wordMatchOnly(config, "default", "off") };
    default:
      return { status: wordMatchOnly(config, "settings", "unsupported_provider") };
  }
}

/** The boot environment and ward storage, reused when an approved settings change re-installs the source. */
let appliedContext:
  | { readonly input: Omit<MemoryEmbeddingsRuntimeInput, "config">; readonly wardStorage?: MemoryEmbeddingsWardStorage }
  | undefined;

/** Resolves the setting and installs it as the process-wide embedding source. */
export function applyMemoryEmbeddingsRuntime(
  input: MemoryEmbeddingsRuntimeInput,
  wardStorage?: MemoryEmbeddingsWardStorage,
): MemoryEmbeddingsRuntimeStatus {
  const { config: _config, ...context } = input;
  appliedContext = { input: context, ...(wardStorage ? { wardStorage } : {}) };
  const { source, status } = resolveMemoryEmbeddingsRuntime(withLocalServer(input));
  setEmbeddingRuntimeSource(source);
  // Every remote embedding, settings or environment, consults the ward guard.
  setEmbeddingRemoteWorkspaceGuard(
    wardStorage ? (workspaceId) => workspaceAllowsRemoteEmbeddings(workspaceId, wardStorage) : undefined,
  );
  notifyProfileChange();
  return status;
}

function notifyProfileChange(): void {
  if (!profileChangeListener) return;
  const profileId = currentEmbeddingProfile().profileId;
  if (profileId === lastAppliedProfileId) return;
  lastAppliedProfileId = profileId;
  profileChangeListener(profileId);
}

/** Re-installs the source for a new config (an approved Settings change), keeping the boot environment and wards. */
export function reapplyMemoryEmbeddingsRuntime(config: MemoryEmbeddingsRuntimeConfig): MemoryEmbeddingsRuntimeStatus {
  const context = appliedContext ?? { input: { env: process.env } };
  return applyMemoryEmbeddingsRuntime({ ...context.input, config }, context.wardStorage);
}

/**
 * Throws the operator-facing refusal for a local setting that names another
 * machine, or a remote setting that lacks the opt-in or an outbound allowlist
 * entry. Env-var remote never reaches this (D-3).
 */
export function assertMemoryEmbeddingsSettingAllowed(
  config: Pick<MemoryEmbeddingsConfig, "provider" | "url" | "remoteOptIn">,
  networkAllowlist: readonly string[],
): void {
  if (config.provider === "local") {
    if (typeof config.url === "string" && !isLoopbackEmbeddingsUrl(config.url)) {
      throw new SemanticValidationError(MEMORY_EMBEDDINGS_LOCAL_URL_LOOPBACK_ONLY);
    }
    return;
  }
  if (config.provider !== "remote") return;
  if (config.remoteOptIn !== true) throw new SemanticValidationError(MEMORY_EMBEDDINGS_REMOTE_OPT_IN_REQUIRED);
  if (!config.url || !isRemoteEmbeddingsUrlAllowlisted(config.url, networkAllowlist)) {
    throw new SemanticValidationError(memoryEmbeddingsAllowlistRequired(remoteHostLabel(config.url)));
  }
}

/** Mirrors the policy engine: the host must be allowlisted and public, or an exact allowlisted LAN host. */
export function isRemoteEmbeddingsUrlAllowlisted(url: string, networkAllowlist: readonly string[]): boolean {
  if (!isHostAllowed(url, [...networkAllowlist])) return false;
  try {
    assertNotPrivateOrReservedHost(url, networkAllowlist);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether a workspace's memory search uses meaning or word match. A workspace
 * whose Citadel has a `route_local` (or `deny`) ward on model actions never
 * sends memory text to a remote embeddings provider: its queries and writes
 * use word match, and the reason is `route_local_ward`.
 */
export async function resolveWorkspaceEmbeddingMode(
  workspaceId: string | undefined,
  input: MemoryEmbeddingsRuntimeInput,
  wardStorage?: MemoryEmbeddingsWardStorage,
): Promise<WorkspaceEmbeddingMode> {
  const { status } = resolveMemoryEmbeddingsRuntime(withLocalServer(input));
  if (status.matchMode === "word_match_only") {
    return { matchMode: "word_match_only", ...(status.reason ? { reason: status.reason } : {}) };
  }
  // Settings or environment: the ward applies to every remote provider.
  if (status.effectiveProvider !== "remote") return { matchMode: "meaning" };
  return (await workspaceAllowsRemoteEmbeddings(workspaceId, wardStorage))
    ? { matchMode: "meaning" }
    : { matchMode: "word_match_only", reason: "route_local_ward" };
}

/** Status for `retrievalStatus` and the embeddings route, with the re-index job's live progress. */
export function readMemoryEmbeddingsStatus(input: MemoryEmbeddingsRuntimeInput): MemoryEmbeddingsStatus {
  return {
    ...resolveMemoryEmbeddingsRuntime(withLocalServer(input)).status,
    reindex: { ...(reindexSource?.() ?? IDLE_MEMORY_EMBEDDINGS_REINDEX) },
  };
}

function resolveLocal(
  config: MemoryEmbeddingsConfig,
  localServer: MemoryEmbeddingsLocalServer | undefined,
  llamaCppEmbedding: Partial<LlamaCppEmbeddingConfig> | undefined,
): MemoryEmbeddingsRuntimeResolution {
  const server = localServer ? { server: managedServerStatus(config, localServer, llamaCppEmbedding) } : {};
  const url = config.url ?? managedServerUrl(localServer);
  // A hand-edited config can name any host; local embeddings stay on this computer.
  if (url && !isLoopbackEmbeddingsUrl(url)) {
    return { status: { ...wordMatchOnly(config, "settings", "local_url_not_loopback"), ...server } };
  }
  if (!url) {
    return { status: { ...wordMatchOnly(config, "settings", managedServerFallbackReason(localServer)), ...server } };
  }
  // The same resolver the managed server launches from, so the profile matches the model it serves.
  const { modelId, dimensions, queryPrefix, documentPrefix } = resolveEffectiveLocalEmbeddingProfile(
    config,
    llamaCppEmbedding,
  );
  if (!isPositiveInteger(dimensions)) {
    return { status: { ...wordMatchOnly(config, "settings", "provider_error"), ...server } };
  }
  const source: EmbeddingRuntimeSource = {
    provider: "llamacpp",
    url,
    modelId,
    dimensions,
    ...(queryPrefix ? { queryPrefix } : {}),
    ...(documentPrefix ? { documentPrefix } : {}),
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

/**
 * The managed server's state, with the catalog model it runs. That model comes
 * from the same resolver the server launches from, so it can be
 * `assistant.llamaCpp.embedding.modelId` rather than the saved memory model.
 * An operator-run server (a URL) is not the managed one, so it names no model.
 */
function managedServerStatus(
  config: MemoryEmbeddingsConfig,
  localServer: MemoryEmbeddingsLocalServer,
  llamaCppEmbedding: Partial<LlamaCppEmbeddingConfig> | undefined,
): MemoryEmbeddingsServerStatus {
  if (config.url) return { ...localServer.state };
  const { modelId, dimensions } = resolveEffectiveLocalEmbeddingProfile(config, llamaCppEmbedding);
  return {
    ...localServer.state,
    modelId,
    ...(isPositiveInteger(dimensions) ? { dimensions } : {}),
  };
}

function resolveRemote(
  config: MemoryEmbeddingsConfig,
  env: NodeJS.ProcessEnv,
  networkAllowlist: readonly string[],
): MemoryEmbeddingsRuntimeResolution {
  if (config.remoteOptIn !== true) {
    return { status: wordMatchOnly(config, "settings", "remote_not_opted_in") };
  }
  if (!config.url || !isPositiveInteger(config.dimensions)) {
    return { status: wordMatchOnly(config, "settings", "provider_error") };
  }
  // A hand-edited config can name any host; only an allowlisted one may receive memory text.
  if (!isRemoteEmbeddingsUrlAllowlisted(config.url, networkAllowlist)) {
    return { status: wordMatchOnly(config, "settings", "remote_not_allowlisted") };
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
      egressAllowlist: [...networkAllowlist],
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
  // Parsed exactly as dispatch parses it, so status cannot claim meaning search that dispatch refuses.
  const dimensions = parseEmbeddingDimensionsEnv(env.GOATCITADEL_EMBEDDINGS_DIMENSIONS);
  if (!url || dimensions === undefined || dimensions <= 0) {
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

/** Why the managed server cannot embed: no model yet, a refused model, or a server that cannot run. */
function managedServerFallbackReason(
  localServer: MemoryEmbeddingsLocalServer | undefined,
): MemoryEmbeddingsFallbackReason {
  switch (localServer?.state.state) {
    case "failed":
      return localServer.failure ?? "server_unavailable";
    case "not_installed":
      return "server_unavailable";
    default:
      return "model_missing";
  }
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

/**
 * Ward actions a remote embedding call is evaluated as. A `model.chat.*`,
 * `model.*` or `*` ward covers it, as does one written for embeddings.
 */
const REMOTE_EMBEDDING_WARD_ACTIONS = ["model.embedding.remote", "model.chat.memory-embeddings"] as const;

/**
 * Same ward semantics and workspace → Citadel chain as every other ward
 * boundary. Any effect but allow (`route_local`, `deny`, an approval it
 * cannot ask for) keeps memory text on this computer.
 */
async function workspaceAllowsRemoteEmbeddings(
  workspaceId: string | undefined,
  wardStorage: MemoryEmbeddingsWardStorage | undefined,
): Promise<boolean> {
  const storage = wardStorage?.();
  if (!storage) return true;
  try {
    const results = await Promise.all(
      REMOTE_EMBEDDING_WARD_ACTIONS.map((action) =>
        resolveWardEffectForExternalAction({ storage, workspaceId, action }),
      ),
    );
    return results.every((result) => result.effect === undefined);
  } catch {
    // A ward that cannot be read fails closed: the text stays on this computer.
    return false;
  }
}

function remoteHostLabel(url: string | undefined): string {
  try {
    return url ? new URL(url).host : "the embeddings host";
  } catch {
    return "the embeddings host";
  }
}

/**
 * The settings owner's half of `assistant.memory.embeddings`: the checked
 * copy it stores and the projection Settings reads. Only the NAME of the
 * remote key's environment variable is ever stored or shown.
 */
export function applyMemoryEmbeddingsSetting(
  value: unknown,
  networkAllowlist: readonly string[],
): MemoryEmbeddingsConfig {
  if (isLocalEmbeddingsSettingOffMachine(value)) {
    throw new SemanticValidationError(MEMORY_EMBEDDINGS_LOCAL_URL_LOOPBACK_ONLY);
  }
  if (!isMemoryEmbeddingsConfig(value)) {
    throw new ValidationError({
      message:
        "memory.embeddings must name a provider (local, remote or off); remote needs a url, dimensions and the remote opt-in, and a key only by its environment variable name.",
    });
  }
  // Remote needs the opt-in and an allowlisted host, here at apply as well as at prepare.
  assertMemoryEmbeddingsSettingAllowed(value, networkAllowlist);
  return projectMemoryEmbeddingsSetting(value);
}

/** Names the specific refusal before the shape check would give a generic one. */
function isLocalEmbeddingsSettingOffMachine(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const { provider, url } = value as { provider?: unknown; url?: unknown };
  return provider === "local" && typeof url === "string" && !isLoopbackEmbeddingsUrl(url);
}

/** Copies only the known fields; absent means "off" (word match only). */
export function projectMemoryEmbeddingsSetting(value: MemoryEmbeddingsConfig | undefined): MemoryEmbeddingsConfig {
  if (!value) return { provider: "off" };
  return {
    provider: value.provider,
    ...(value.url ? { url: value.url } : {}),
    ...(value.model ? { model: value.model } : {}),
    ...(typeof value.dimensions === "number" ? { dimensions: value.dimensions } : {}),
    ...(typeof value.remoteOptIn === "boolean" ? { remoteOptIn: value.remoteOptIn } : {}),
    ...(value.apiKeyEnv ? { apiKeyEnv: value.apiKeyEnv } : {}),
  };
}

/**
 * Prepare-time gate for the `memory_embeddings_configuration` Change Plan:
 * only the operator's Settings surface may change it, and remote needs the
 * opt-in and an allowlisted host.
 */
export function assertMemoryEmbeddingsPlanOrigin(
  context: { readonly origin: { readonly surface: string } },
  config: MemoryEmbeddingsConfig,
  networkAllowlist: readonly string[],
): void {
  if (context.origin.surface !== "settings") {
    throw new SemanticValidationError("Memory search embeddings change only from Settings.");
  }
  assertMemoryEmbeddingsSettingAllowed(config, networkAllowlist);
}

export function matchesMemoryEmbeddingsChange(
  observed: MemoryEmbeddingsConfig | undefined,
  expected: MemoryEmbeddingsConfig,
): boolean {
  const left = projectMemoryEmbeddingsSetting(observed);
  const right = projectMemoryEmbeddingsSetting(expected);
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]) as Set<keyof MemoryEmbeddingsConfig>;
  return [...keys].every((key) => left[key] === right[key]);
}

/** What first run's memory search choice adds to its features plan; nothing when the plan has no such choice. */
export function describeFirstRunMemorySearch(
  choice: FirstRunMemorySearchChoice | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { readonly names: readonly string[]; readonly impact: string } {
  if (!choice) return { names: [], impact: "" };
  const overridden = hasEmbeddingEnvironment(env) ? ENVIRONMENT_OVERRIDE_NOTE : "";
  const impact =
    choice === "local"
      ? ` Finding memories by meaning downloads a ${FIRST_RUN_MODEL_MEGABYTES} MB model that runs here; memory text stays on this computer.`
      : " Memory search matches words.";
  return { names: [`Find memories by meaning: ${choice === "local" ? "on" : "off"}`], impact: impact + overridden };
}

const FIRST_RUN_MODEL_MEGABYTES = Math.round(
  (MEMORY_EMBEDDING_MODEL_DOWNLOADS.find((model) => model.id === DEFAULT_MEMORY_EMBEDDING_MODEL_ID)?.sizeBytes ?? 0) /
    1_000_000,
);

const ENVIRONMENT_OVERRIDE_NOTE =
  " GOATCITADEL_EMBEDDINGS_* environment variables override this setting while they are set.";

/**
 * Plan copy. Remote is danger: memory text leaves this computer. The key is named, never shown.
 * The completed summary names the saved setting; the effective mode and any environment override follow separately.
 */
export function describeMemoryEmbeddingsChange(config: MemoryEmbeddingsConfig, env: NodeJS.ProcessEnv = process.env) {
  const overridden = hasEmbeddingEnvironment(env);
  const effective = (sentence: string) => (overridden ? ENVIRONMENT_OVERRIDE_NOTE : ` ${sentence}`);
  switch (config.provider) {
    case "remote": {
      const host = remoteHostLabel(config.url);
      return {
        title: "Use remote memory embeddings",
        summary: `Send memory text to ${host} to search memory by meaning.`,
        completedSummary: `Saved remote memory embeddings with ${host}.${overridden ? ENVIRONMENT_OVERRIDE_NOTE : ""}`,
        impact: `Memory and query text leave this computer for ${host}${config.apiKeyEnv ? `, using the key in ${config.apiKeyEnv}` : ""}. Workspaces with a route_local ward keep word match only.`,
        risk: "danger" as const,
      };
    }
    case "local":
      return {
        title: "Use local memory embeddings",
        summary: `Search memory by meaning with ${config.model ?? "a local embedding model"} on this computer.`,
        completedSummary: `Saved local memory embeddings.${effective("Memory search uses word match until the local model runs, then meaning.")}`,
        impact: `Memory text stays on this computer.${firstRunMemorySearchChoice(config) === "local" ? ` The model is a ${FIRST_RUN_MODEL_MEGABYTES} MB download if it isn't here yet.` : ""} Until the local model runs, memory search uses word match only.`,
        risk: "caution" as const,
      };
    case "off":
      return {
        title: "Turn off memory embeddings",
        summary: "Search memory by word match only.",
        completedSummary: `Saved memory embeddings off.${effective("Memory search uses word match.")}`,
        impact: "No memory text is embedded; memory search matches words.",
        risk: "caution" as const,
      };
  }
}
