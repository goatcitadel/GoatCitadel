// Adapted from OpenClaw extensions/llama-cpp/src/llama-server-preset.ts at 0b53e1442b4 (MIT, Copyright (c) 2026 OpenClaw Foundation). See THIRD_PARTY_NOTICES.md.
import fsSync from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type {
  LlamaCppEmbeddingConfig,
  LlamaCppRuntimeLeaseRequest,
  MemoryEmbeddingsConfig,
  MemoryEmbeddingsFallbackReason,
  MemoryEmbeddingsServerFailure,
  MemoryEmbeddingsServerStatus,
  MemoryEmbeddingsStatus,
} from "@goatcitadel/contracts";
import type { LlamaCppConfig } from "../config.js";
import {
  LLAMA_CPP_SHA256_MISMATCH_PREFIX,
  LlamaCppRuntimeService,
  huggingFaceDownloadPath,
  resolveLlamaCppModelsRoot,
  type LlamaCppHuggingFaceDownloadJobStatus,
  type LlamaCppRuntimeLeaseHandle,
  type LlamaCppRuntimeServiceOptions,
} from "./llama-cpp-runtime-service.js";
import {
  DEFAULT_MEMORY_EMBEDDING_MODEL_ID,
  findMemoryEmbeddingModel,
  normalizeLlamaCppEmbeddingConfig,
  resolveManagedEmbeddingModelId,
  type MemoryEmbeddingModelCatalogEntry,
} from "./memory-embedding-model-catalog.js";
import type { AcquireLocalEmbeddingLease, LocalEmbeddingLeaseRequest } from "@goatcitadel/policy-engine";
import {
  acquireBoundLlamaCppEmbeddingLease,
  type BoundLlamaCppEmbeddingLeaseRuntime,
} from "./llama-cpp-provider-lease.js";
import {
  readMemoryEmbeddingsStatus,
  reapplyMemoryEmbeddingsRuntime,
  setMemoryEmbeddingsLocalServerSource,
  type MemoryEmbeddingsLocalServer,
  type MemoryEmbeddingsRuntimeConfig,
} from "./memory-embeddings-runtime.js";

/**
 * The managed memory-search embedding server: a second llama-server, bound to
 * 127.0.0.1, that loads one pinned catalog model. It is lease-started (never
 * autostarted), so it runs only while embeddings are written, re-indexed or
 * queried, and stops after the runtime's lease idle timeout. Nothing starts
 * unless the memory embeddings setting is `local` without a URL (or
 * `assistant.llamaCpp.embedding.enabled` is true), and the model file must
 * match its pinned sha256 before every start.
 */

export const EMBEDDING_RUNTIME_STATE_FILE = "llamacpp-embedding-runtime-state.json";
const EMBEDDING_HOST = "127.0.0.1";
const DOWNLOAD_POLL_MS = 1_000;

export type EmbeddingModelVerification =
  | { ok: true }
  | { ok: false; reason: "missing" | "unreadable" | "sha_mismatch" };

/** File errors that mean the model is there but cannot be read (permissions, a folder, a lock). */
const UNREADABLE_MODEL_CODES = new Set(["EACCES", "EPERM", "EISDIR", "EBUSY"]);

export type LlamaCppEmbeddingRuntimePort = Pick<
  LlamaCppRuntimeService,
  | "acquireLease"
  | "assessConfigTransition"
  | "close"
  | "detectLocalInstall"
  | "getHuggingFaceDownloadStatus"
  | "getStatus"
  | "startHuggingFaceDownload"
  | "stop"
  | "updateConfig"
>;

export interface LlamaCppEmbeddingRuntimeConfigView {
  llamaCpp: LlamaCppConfig;
  memoryEmbeddings?: MemoryEmbeddingsConfig;
}

export interface LlamaCppEmbeddingRuntimeOptions {
  rootDir: string;
  /** Live config; read on every lease, refresh and download so Settings changes apply. */
  readConfig: () => LlamaCppEmbeddingRuntimeConfigView;
  onEvent?: LlamaCppRuntimeServiceOptions["onEvent"];
  /** Called when the reported server state changes, so the embedding source can be re-installed. */
  onServerStateChange?: (server: MemoryEmbeddingsLocalServer) => void;
  onClose?: () => void;
  createRuntime?: (options: LlamaCppRuntimeServiceOptions) => LlamaCppEmbeddingRuntimePort;
  detectInstall?: () => Promise<boolean>;
  verifyModelFile?: (filePath: string, expectedSha256: string) => Promise<EmbeddingModelVerification>;
}

interface ResolvedEmbeddingRuntime {
  active: boolean;
  entry?: MemoryEmbeddingModelCatalogEntry;
  config?: LlamaCppConfig;
  refusal?: string;
}

interface ServerSnapshot {
  state: MemoryEmbeddingsServerStatus;
  failure?: MemoryEmbeddingsFallbackReason;
}

export function embeddingModelFilePath(modelsRoot: string, entry: MemoryEmbeddingModelCatalogEntry): string {
  return huggingFaceDownloadPath(modelsRoot, entry.repo, entry.file);
}

/** The embedding server's own runtime config. It never inherits the chat server's extra args or model. */
export function buildEmbeddingRuntimeConfig(
  base: LlamaCppConfig,
  embedding: LlamaCppEmbeddingConfig,
  entry: MemoryEmbeddingModelCatalogEntry,
  modelsRoot: string,
): LlamaCppConfig {
  const contextSize = Math.min(embedding.contextSize, entry.contextSize);
  return {
    enabled: true,
    autoStart: false,
    managementMode: "managed",
    server: {
      baseUrl: `http://${EMBEDDING_HOST}:${embedding.port}/v1`,
      command: base.server.command,
      extraArgs: [],
      healthPath: "/health",
      modelsPath: "/v1/models",
      startTimeoutMs: base.server.startTimeoutMs,
      requestTimeoutMs: base.server.requestTimeoutMs,
      restartBudget: { ...base.server.restartBudget },
    },
    launch: {
      modelsRootPath: modelsRoot,
      modelPath: embeddingModelFilePath(modelsRoot, entry),
      alias: entry.id,
      ctxSize: contextSize,
      batchSize: contextSize,
      ubatchSize: contextSize,
      parallel: 1,
      embeddingMode: true,
      pooling: entry.pooling,
    },
  };
}

/** Streams the file through sha256; a missing file, an unreadable file and a different hash are all refusals. */
export async function verifyEmbeddingModelFile(
  filePath: string,
  expectedSha256: string,
): Promise<EmbeddingModelVerification> {
  const hash = createHash("sha256");
  try {
    for await (const chunk of fsSync.createReadStream(filePath)) {
      hash.update(chunk as Buffer);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { ok: false, reason: "missing" };
    }
    if (code && UNREADABLE_MODEL_CODES.has(code)) {
      return { ok: false, reason: "unreadable" };
    }
    throw error;
  }
  return hash.digest("hex") === expectedSha256.trim().toLowerCase()
    ? { ok: true }
    : { ok: false, reason: "sha_mismatch" };
}

export class LlamaCppEmbeddingRuntime {
  private readonly runtime: LlamaCppEmbeddingRuntimePort;
  private appliedConfig: LlamaCppConfig;
  private appliedFingerprint: string;
  private installed: boolean | undefined;
  private verification: { key: string; result: EmbeddingModelVerification } | undefined;
  private download: { jobId: string; modelId: string; last: LlamaCppHuggingFaceDownloadJobStatus } | undefined;
  private downloadTimer: NodeJS.Timeout | undefined;
  private lastReported: string | undefined;
  /** Set once the restart budget is spent; the only process failure reported as `failed`. */
  private restartExhausted = false;
  private closed = false;

  public constructor(private readonly options: LlamaCppEmbeddingRuntimeOptions) {
    const resolved = this.resolve();
    this.appliedConfig = resolved.config ?? this.fallbackConfig();
    this.appliedFingerprint = JSON.stringify(this.appliedConfig);
    const createRuntime = options.createRuntime ?? ((runtimeOptions) => new LlamaCppRuntimeService(runtimeOptions));
    this.runtime = createRuntime({
      rootDir: options.rootDir,
      config: this.appliedConfig,
      stateFileName: EMBEDDING_RUNTIME_STATE_FILE,
      onEvent: (eventType, payload) => this.handleRuntimeEvent(eventType, payload),
      // Crash restarts bypass acquireLease, so the pinned sha256 is re-checked before every spawn.
      runtimeHooks: { beforeOwnedStart: () => this.assertStartable(this.resolve()) },
    });
  }

  /** The server root (`http://127.0.0.1:<port>`); its `/embedding` path is what the source calls. */
  public get baseUrl(): string {
    return this.appliedConfig.server.baseUrl.replace(/\/v1\/?$/u, "");
  }

  /** Checks the install only when the managed server is in use; boot never starts it. */
  public async init(): Promise<void> {
    if (this.resolve().active) {
      await this.refresh();
    }
  }

  public async refresh(): Promise<MemoryEmbeddingsServerStatus> {
    await this.syncConfig();
    // Once llama-server is found it stays found; a missing one is re-checked so an install is picked up.
    if (this.resolve().active && this.installed !== true) {
      this.installed = await this.detectInstall();
    }
    this.notify();
    return this.snapshot().state;
  }

  /**
   * Refreshes, then says whether llama-server is on this computer whatever the provider is. "Missing" is remembered
   * only while the server is in use, so it never holds back a later switch to the local model.
   */
  public async refreshInstalled(): Promise<boolean> {
    await this.refresh();
    if (!this.resolve().active && this.installed !== true && (await this.detectInstall())) this.installed = true;
    return this.installed === true;
  }

  /** The live state for `resolveMemoryEmbeddingsRuntime`. Synchronous; never notifies. */
  public localServer(): MemoryEmbeddingsLocalServer {
    this.syncConfigWithoutRestart();
    const snapshot = this.snapshot();
    return { baseUrl: this.baseUrl, state: snapshot.state, ...(snapshot.failure ? { failure: snapshot.failure } : {}) };
  }

  public async acquireLease(
    input: LlamaCppRuntimeLeaseRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<LlamaCppRuntimeLeaseHandle> {
    if (this.closed) {
      throw new Error("The managed embedding server is closed.");
    }
    await this.syncConfig();
    const resolved = this.resolve();
    if (!resolved.active) {
      throw new Error("The managed embedding server is not in use: memory embeddings are not set to local.");
    }
    try {
      await this.assertStartable(resolved);
      return await this.runtime.acquireLease(input, options);
    } catch (error) {
      if (error instanceof Error && error.name === "LlamaCppRestartBudgetExhaustedError") {
        this.restartExhausted = true;
      }
      throw error;
    } finally {
      this.notify();
    }
  }

  /**
   * Downloads a catalog model at its pinned revision, verified by sha256. One
   * download runs at a time; asking again for the model already downloading
   * returns its progress instead of starting another.
   */
  public async startModelDownload(modelId: string): Promise<MemoryEmbeddingsServerStatus> {
    const entry = findMemoryEmbeddingModel(modelId);
    if (!entry) {
      throw new Error(`"${modelId}" is not in the pinned embedding model catalog.`);
    }
    if (this.closed) {
      throw new Error("The managed embedding server is closed.");
    }
    await this.syncConfig();
    const current = this.downloadProgress();
    if (current && (current.status === "queued" || current.status === "running")) {
      if (this.download?.modelId === entry.id) return this.snapshot().state;
      throw new Error("Another embedding model download is in progress.");
    }
    const modelsRoot = this.embeddingModelsRoot();
    const filePath = embeddingModelFilePath(modelsRoot, entry);
    if ((await this.verifyModelFile(filePath, entry.sha256)).ok) {
      // The file now passes: replace a cached failure for this same file (e.g. permissions fixed) and re-report.
      const key = verificationKey(filePath, entry.sha256);
      if (key && this.verification?.key === key && !this.verification.result.ok) {
        this.verification = { key, result: { ok: true } };
        this.notify();
      }
      return this.snapshot().state;
    }
    const job = await this.runtime.startHuggingFaceDownload({
      repo: entry.repo,
      filename: entry.file,
      revision: entry.revision,
      sha256: entry.sha256,
      alias: entry.id,
    });
    this.download = { jobId: job.jobId, modelId: entry.id, last: job };
    this.watchDownload();
    this.notify();
    return this.snapshot().state;
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopWatchingDownload();
    this.options.onClose?.();
    await this.runtime.close();
  }

  /** Forwards lifecycle events, then re-reports state so an exit or restart reaches the installed source. */
  private handleRuntimeEvent(eventType: string, payload: Record<string, unknown>): void | Promise<unknown> {
    if (eventType === "llamacpp_started") {
      this.restartExhausted = false;
    } else if (eventType === "llamacpp_restart_failed" && payload.exhausted === true) {
      this.restartExhausted = true;
    }
    const forwarded = this.options.onEvent?.(eventType, payload);
    this.notify();
    return forwarded;
  }

  private resolve(): ResolvedEmbeddingRuntime {
    const view = this.options.readConfig();
    const embedding = view.llamaCpp.embedding ?? normalizeLlamaCppEmbeddingConfig(undefined);
    const memory = view.memoryEmbeddings;
    const active = (memory?.provider === "local" && !memory.url) || embedding.enabled;
    // The memory source resolves its profile from the same answer (resolveEffectiveLocalEmbeddingProfile).
    const modelId = resolveManagedEmbeddingModelId(memory, embedding);
    const entry = findMemoryEmbeddingModel(modelId);
    if (!entry) {
      return { active, refusal: `"${modelId}" is not in the pinned embedding model catalog.` };
    }
    const config = buildEmbeddingRuntimeConfig(view.llamaCpp, embedding, entry, this.embeddingModelsRoot(view));
    if (embedding.modelId === entry.id && embedding.modelSha256 !== entry.sha256) {
      return {
        active,
        entry,
        config,
        refusal: "assistant.llamaCpp.embedding.modelSha256 does not match the pinned catalog sha256.",
      };
    }
    return { active, entry, config };
  }

  private fallbackConfig(): LlamaCppConfig {
    const view = this.options.readConfig();
    const embedding = view.llamaCpp.embedding ?? normalizeLlamaCppEmbeddingConfig(undefined);
    const entry = findMemoryEmbeddingModel(DEFAULT_MEMORY_EMBEDDING_MODEL_ID)!;
    return buildEmbeddingRuntimeConfig(view.llamaCpp, embedding, entry, this.embeddingModelsRoot(view));
  }

  private embeddingModelsRoot(view = this.options.readConfig()): string {
    return path.join(resolveLlamaCppModelsRoot(this.options.rootDir, view.llamaCpp), "embeddings");
  }

  /**
   * Applies a changed derived config while no lease holds the server. A change
   * to the launched identity (model file, alias, port, pooling) first stops the
   * owned process, as `transitionLlamaCppRuntimeConfig` does for the chat
   * runtime, so the next lease launches the new model instead of reusing a
   * healthy server that still serves the old one.
   */
  private async syncConfig(): Promise<void> {
    const pending = this.pendingConfig();
    if (!pending) return;
    if (pending.identityChanged) {
      await this.runtime.stop("embedding_model_changed");
    }
    // Re-read: Settings may have changed again while the old process stopped.
    const latest = this.pendingConfig();
    if (latest) this.applyConfig(latest);
  }

  /** `localServer()` is synchronous, so it applies only a change that needs no restart. */
  private syncConfigWithoutRestart(): void {
    const pending = this.pendingConfig();
    if (pending && !pending.identityChanged) this.applyConfig(pending);
  }

  private pendingConfig(): { config: LlamaCppConfig; fingerprint: string; identityChanged: boolean } | undefined {
    const config = this.resolve().config;
    if (!config) return undefined;
    const fingerprint = JSON.stringify(config);
    if (fingerprint === this.appliedFingerprint) return undefined;
    const assessment = this.runtime.assessConfigTransition(config);
    return assessment.allowed ? { config, fingerprint, identityChanged: assessment.identityChanged } : undefined;
  }

  private applyConfig(pending: { config: LlamaCppConfig; fingerprint: string }): void {
    this.runtime.updateConfig(pending.config);
    this.appliedConfig = pending.config;
    this.appliedFingerprint = pending.fingerprint;
  }

  private async assertStartable(resolved: ResolvedEmbeddingRuntime): Promise<void> {
    if (resolved.refusal || !resolved.entry || !resolved.config) {
      throw new Error(resolved.refusal ?? "The embedding model is not in the pinned catalog.");
    }
    this.installed ??= await this.detectInstall();
    if (!this.installed) {
      throw new Error("llama-server is not installed. Install llama.cpp to search memory by meaning locally.");
    }
    const verification = await this.verifyCurrentModel(resolved.config.launch.modelPath!, resolved.entry.sha256);
    if (!verification.ok) {
      throw new Error(
        verification.reason === "missing"
          ? "The local embedding model is not downloaded yet."
          : verification.reason === "unreadable"
            ? "The local embedding model file could not be read; check its permissions."
            : "The local embedding model file does not match its pinned sha256, so it was refused.",
      );
    }
  }

  /**
   * Verifies once per file path, mtime, size and expected sha256. An unreadable result is checked again on every
   * attempt: fixing a file's permissions changes neither its mtime nor its size.
   */
  private async verifyCurrentModel(filePath: string, sha256: string): Promise<EmbeddingModelVerification> {
    const key = verificationKey(filePath, sha256);
    if (!key) {
      return { ok: false, reason: "missing" };
    }
    const cached = this.verification?.key === key ? this.verification.result : undefined;
    if (cached && (cached.ok || cached.reason !== "unreadable")) {
      return cached;
    }
    const result = await this.verifyModelFile(filePath, sha256);
    this.verification = { key, result };
    return result;
  }

  private verifyModelFile(filePath: string, sha256: string): Promise<EmbeddingModelVerification> {
    return (this.options.verifyModelFile ?? verifyEmbeddingModelFile)(filePath, sha256);
  }

  private async detectInstall(): Promise<boolean> {
    if (this.options.detectInstall) return this.options.detectInstall();
    return (await this.runtime.detectLocalInstall()).found;
  }

  private snapshot(): ServerSnapshot {
    const resolved = this.resolve();
    const progress = this.downloadProgress();
    const withDownload = (
      state: MemoryEmbeddingsServerStatus["state"],
      failure?: MemoryEmbeddingsServerFailure,
    ): MemoryEmbeddingsServerStatus => ({
      state,
      ...(failure ? { failure } : {}),
      ...(progress ? { download: progress } : {}),
    });
    if (this.installed === false) {
      return { state: withDownload("not_installed") };
    }
    // Only a download of the configured model makes it missing; fetching another model leaves this one usable.
    if (
      progress &&
      (progress.status === "queued" || progress.status === "running") &&
      this.download?.modelId === resolved.entry?.id
    ) {
      return { state: withDownload("model_missing") };
    }
    if (resolved.refusal || !resolved.config || !resolved.entry) {
      return { state: withDownload("failed", "model_refused"), failure: "model_missing" };
    }
    const key = verificationKey(resolved.config.launch.modelPath!, resolved.entry.sha256);
    if (!key) {
      return { state: withDownload("model_missing", this.downloadFailure(resolved.entry.id)) };
    }
    if (this.verification?.key === key && !this.verification.result.ok) {
      const failure = this.verification.result.reason === "sha_mismatch" ? "sha_mismatch" : "model_unreadable";
      return { state: withDownload("failed", failure), failure: "model_missing" };
    }
    switch (this.runtime.getStatus().processState) {
      case "running":
        return { state: withDownload("running") };
      case "starting":
        return { state: withDownload("starting") };
      case "error":
        // A failed start or crash is transient: report stopped so the next embed retries the lease.
        return this.restartExhausted
          ? { state: withDownload("failed", "restart_exhausted"), failure: "server_unavailable" }
          : { state: withDownload("stopped") };
      default:
        return { state: withDownload("stopped") };
    }
  }

  /** Why the last download stopped, when it failed: its file failed the pinned sha256, or something else. */
  private downloadFailure(modelId: string): MemoryEmbeddingsServerFailure | undefined {
    if (this.download?.modelId !== modelId) return undefined;
    const job = this.download.last;
    if (job?.status !== "failed") return undefined;
    return job.error?.startsWith(LLAMA_CPP_SHA256_MISMATCH_PREFIX) ? "sha_mismatch" : "download_failed";
  }

  private downloadProgress(): MemoryEmbeddingsServerStatus["download"] | undefined {
    if (!this.download) return undefined;
    try {
      this.download = { ...this.download, last: this.runtime.getHuggingFaceDownloadStatus(this.download.jobId) };
    } catch {
      // The job record is gone; keep the last one seen.
    }
    const job = this.download.last;
    return {
      jobId: job.jobId,
      bytesDownloaded: job.bytesDownloaded,
      ...(typeof job.totalBytes === "number" ? { totalBytes: job.totalBytes } : {}),
      status: job.status,
    };
  }

  private watchDownload(): void {
    this.stopWatchingDownload();
    const timer = setInterval(() => {
      const progress = this.downloadProgress();
      if (!progress || (progress.status !== "queued" && progress.status !== "running")) {
        this.stopWatchingDownload();
        this.notify();
      }
    }, DOWNLOAD_POLL_MS);
    timer.unref?.();
    this.downloadTimer = timer;
  }

  private stopWatchingDownload(): void {
    if (this.downloadTimer) {
      clearInterval(this.downloadTimer);
      this.downloadTimer = undefined;
    }
  }

  private notify(): void {
    if (!this.options.onServerStateChange || this.closed) return;
    const server = this.localServer();
    const fingerprint = `${server.state.state}:${server.state.failure ?? ""}:${server.failure ?? ""}`;
    if (fingerprint === this.lastReported) return;
    this.lastReported = fingerprint;
    this.options.onServerStateChange(server);
  }
}

function verificationKey(filePath: string, sha256: string): string | undefined {
  try {
    const stat = fsSync.statSync(filePath);
    return stat.isFile() ? `${filePath}\u0000${stat.mtimeMs}\u0000${stat.size}\u0000${sha256}` : undefined;
  } catch {
    return undefined;
  }
}

export interface ManagedEmbeddingRuntimeGatewayConfig extends MemoryEmbeddingsRuntimeConfig {
  rootDir: string;
  assistant: MemoryEmbeddingsRuntimeConfig["assistant"] & { llamaCpp: LlamaCppConfig };
}

/** The Gateway parts the managed runtime reads: live config, the chat runtime for lease binding, and realtime. */
export interface ManagedEmbeddingRuntimeHost {
  readonly config: ManagedEmbeddingRuntimeGatewayConfig;
  readonly llamaCppRuntime: Pick<LlamaCppRuntimeService, "acquireLease">;
  publishRealtime(eventType: string, source: string, payload: Record<string, unknown>): Promise<unknown>;
}

/** Memory search embeddings for the operator-only routes: status and the pinned model download. */
export interface MemoryEmbeddingsRoutePort {
  getEmbeddingsStatus(): Promise<MemoryEmbeddingsStatus>;
  downloadEmbeddingModel(modelId: string): Promise<MemoryEmbeddingsStatus>;
}

/**
 * The installed managed embedding runtime. Process-wide, like the embedding
 * source it feeds (`setEmbeddingRuntimeSource`): the Gateway installs one at
 * construction and removes it on close.
 */
let installed: { runtime: ManagedEmbeddingRuntime; routePort: MemoryEmbeddingsRoutePort } | undefined;

export class ManagedEmbeddingRuntime extends LlamaCppEmbeddingRuntime {
  public constructor(
    options: LlamaCppEmbeddingRuntimeOptions,
    private readonly host: ManagedEmbeddingRuntimeHost,
  ) {
    super(options);
  }

  /** Binds an embedding lease to the chat runtime or this one, whichever origin the request names exactly. */
  public acquireBoundLease(request: LocalEmbeddingLeaseRequest): ReturnType<AcquireLocalEmbeddingLease> {
    return acquireBoundLlamaCppEmbeddingLease({
      request,
      runtimes: [
        { baseUrl: this.host.config.assistant.llamaCpp.server.baseUrl, runtime: this.host.llamaCppRuntime },
        { baseUrl: this.baseUrl, runtime: this },
      ],
    });
  }
}

/**
 * Constructs the managed embedding runtime and registers it as the live
 * local-server source, so memory search switches to meaning once the model
 * is present and back to word match when the server cannot run.
 */
export function installManagedEmbeddingRuntime(host: ManagedEmbeddingRuntimeHost): ManagedEmbeddingRuntime {
  const runtime: ManagedEmbeddingRuntime = new ManagedEmbeddingRuntime(
    {
      rootDir: host.config.rootDir,
      readConfig: () => ({
        llamaCpp: host.config.assistant.llamaCpp,
        memoryEmbeddings: host.config.assistant.memory.embeddings,
      }),
      onEvent: async (eventType, payload) => {
        await host.publishRealtime(eventType, "llamacpp", { ...payload, runtime: "memory_embeddings" });
      },
      onServerStateChange: () => {
        reapplyMemoryEmbeddingsRuntime(host.config);
      },
      onClose: () => {
        if (installed?.runtime !== runtime) return;
        installed = undefined;
        setMemoryEmbeddingsLocalServerSource(undefined);
      },
    },
    host,
  );
  const status = () => readMemoryEmbeddingsStatus({ config: host.config, env: process.env });
  installed = {
    runtime,
    routePort: {
      getEmbeddingsStatus: async () => {
        const localServerInstalled = await runtime.refreshInstalled();
        return { ...status(), localServerInstalled };
      },
      downloadEmbeddingModel: async (modelId) => {
        await runtime.startModelDownload(modelId);
        return status();
      },
    },
  };
  setMemoryEmbeddingsLocalServerSource(() => runtime.localServer());
  reapplyMemoryEmbeddingsRuntime(host.config);
  return runtime;
}

/** The operator routes' port, once a Gateway has installed the managed runtime. */
export function getManagedEmbeddingsRoutePort(): MemoryEmbeddingsRoutePort | undefined {
  return installed?.routePort;
}

/** The chat runtime plus the installed managed embedding runtime, for embedding lease binding. */
export function managedEmbeddingLeaseRuntimes(
  chat: BoundLlamaCppEmbeddingLeaseRuntime,
): BoundLlamaCppEmbeddingLeaseRuntime[] {
  const managed = installed?.runtime;
  return managed ? [chat, { baseUrl: managed.baseUrl, runtime: managed }] : [chat];
}
