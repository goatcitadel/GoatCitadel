import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LlamaCppEmbeddingConfig, MemoryEmbeddingsConfig } from "@goatcitadel/contracts";
import { getEmbeddingRuntimeSource, setEmbeddingRuntimeSource } from "@goatcitadel/policy-engine";
import type { LlamaCppConfig } from "../config.js";
import {
  buildLlamaCppLaunchArgs,
  LLAMA_CPP_SHA256_MISMATCH_PREFIX,
  LlamaCppRuntimeService,
  type LlamaCppHuggingFaceDownloadJobStatus,
  type LlamaCppRuntimeServiceOptions,
} from "./llama-cpp-runtime-service.js";
import {
  LlamaCppEmbeddingRuntime,
  buildEmbeddingRuntimeConfig,
  embeddingModelFilePath,
  getManagedEmbeddingsRoutePort,
  installManagedEmbeddingRuntime,
  managedEmbeddingLeaseRuntimes,
  verifyEmbeddingModelFile,
  type LlamaCppEmbeddingRuntimePort,
} from "./llama-cpp-embedding-runtime.js";
import { MEMORY_EMBEDDING_MODEL_CATALOG } from "./memory-embedding-model-catalog.js";
import {
  applyMemoryEmbeddingsRuntime,
  resolveMemoryEmbeddingsRuntime,
  setMemoryEmbeddingsLocalServerSource,
  type MemoryEmbeddingsLocalServer,
} from "./memory-embeddings-runtime.js";

const nomic = MEMORY_EMBEDDING_MODEL_CATALOG.get("nomic-embed-text-v1.5-q8_0")!;
const bge = MEMORY_EMBEDDING_MODEL_CATALOG.get("bge-small-en-v1.5-q8_0")!;

const defaults: LlamaCppEmbeddingConfig = {
  enabled: false,
  port: 18081,
  modelId: nomic.id,
  modelSha256: nomic.sha256,
  contextSize: 2048,
};

const baseLlama: LlamaCppConfig = {
  enabled: true,
  autoStart: true,
  managementMode: "managed",
  server: {
    baseUrl: "http://127.0.0.1:8080/v1",
    command: "llama-server",
    extraArgs: ["--jinja"],
    healthPath: "/health",
    modelsPath: "/v1/models",
    startTimeoutMs: 20_000,
    requestTimeoutMs: 12_000,
    restartBudget: { windowMs: 60_000, maxRestarts: 5, backoffMs: 2_000 },
  },
  launch: {
    alias: "gemma-4-local",
    ctxSize: 40_960,
    parallel: 4,
    batchSize: 1024,
    ubatchSize: 512,
    flashAttention: true,
  },
  embedding: defaults,
};

const tempDirs: string[] = [];

afterEach(async () => {
  setMemoryEmbeddingsLocalServerSource(undefined);
  setEmbeddingRuntimeSource(undefined);
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "llamacpp-embedding-"));
  tempDirs.push(dir);
  return dir;
}

function fakeInnerRuntime(overrides: Partial<LlamaCppEmbeddingRuntimePort> = {}) {
  const release = vi.fn(async () => undefined);
  const port = {
    acquireLease: vi.fn(async (input: { purpose: string }) => ({
      leaseId: "lease-1",
      purpose: input.purpose,
      acquiredAt: "2026-12-04T00:00:00.000Z",
      release,
    })),
    getStatus: vi.fn(() => ({
      enabled: true,
      desiredState: "stopped" as const,
      processState: "stopped" as const,
      baseUrl: "http://127.0.0.1:18081/v1",
      healthy: false,
      updatedAt: "2026-12-04T00:00:00.000Z",
    })),
    updateConfig: vi.fn(),
    assessConfigTransition: vi.fn(() => ({ allowed: true, identityChanged: true, activeLeaseCount: 0 })),
    startHuggingFaceDownload: vi.fn(async (input: { repo: string; filename: string }) => ({
      jobId: "job-1",
      status: "queued" as const,
      stage: "model" as const,
      repo: input.repo,
      alias: "alias",
      filename: input.filename,
      sourceUrl: "https://huggingface.co/x",
      bytesDownloaded: 0,
      startedAt: "2026-12-04T00:00:00.000Z",
      updatedAt: "2026-12-04T00:00:00.000Z",
    })),
    getHuggingFaceDownloadStatus: vi.fn(() => {
      throw new Error("Unknown llama.cpp download job");
    }),
    close: vi.fn(async () => undefined),
    ...overrides,
  };
  return { port: port as unknown as LlamaCppEmbeddingRuntimePort & typeof port, release };
}

function createRuntime(input: {
  rootDir: string;
  memoryEmbeddings?: MemoryEmbeddingsConfig;
  inner: LlamaCppEmbeddingRuntimePort;
  installed?: boolean;
  verifyModelFile?: typeof verifyEmbeddingModelFile;
  onEvent?: LlamaCppRuntimeServiceOptions["onEvent"];
  onServerStateChange?: (server: MemoryEmbeddingsLocalServer) => void;
  capture?: (options: LlamaCppRuntimeServiceOptions) => void;
}) {
  return new LlamaCppEmbeddingRuntime({
    rootDir: input.rootDir,
    readConfig: () => ({
      llamaCpp: { ...baseLlama, launch: { ...baseLlama.launch, modelsRootPath: path.join(input.rootDir, "models") } },
      memoryEmbeddings: input.memoryEmbeddings ?? { provider: "local", model: nomic.id },
    }),
    createRuntime: (options) => {
      input.capture?.(options);
      return input.inner;
    },
    detectInstall: async () => input.installed ?? true,
    ...(input.verifyModelFile ? { verifyModelFile: input.verifyModelFile } : {}),
    ...(input.onEvent ? { onEvent: input.onEvent } : {}),
    ...(input.onServerStateChange ? { onServerStateChange: input.onServerStateChange } : {}),
  });
}

async function writeModel(rootDir: string, bytes: string): Promise<string> {
  const filePath = embeddingModelFilePath(path.join(rootDir, "models", "embeddings"), nomic);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, bytes);
  return filePath;
}

describe("buildEmbeddingRuntimeConfig", () => {
  it("embedding server launches with --embedding", () => {
    const cfg = buildEmbeddingRuntimeConfig(baseLlama, defaults, nomic, "/models/embeddings");
    const args = buildLlamaCppLaunchArgs("/root", cfg);
    expect(args).toEqual(
      expect.arrayContaining([
        "--embedding",
        "--pooling",
        "mean",
        "--port",
        "18081",
        "-c",
        "2048",
        "-ub",
        "2048",
        "-np",
        "1",
      ]),
    );
    expect(args).not.toContain("--reasoning");
    // The chat server's extra args never reach the embedding server.
    expect(args).not.toContain("--jinja");
    expect(args[args.indexOf("--host") + 1]).toBe("127.0.0.1");
  });

  it("binds loopback only, is lease-started and never autostarts", () => {
    const cfg = buildEmbeddingRuntimeConfig(baseLlama, defaults, bge, "/models/embeddings");
    expect(cfg).toMatchObject({
      enabled: true,
      autoStart: false,
      managementMode: "managed",
      server: { baseUrl: "http://127.0.0.1:18081/v1", command: "llama-server", extraArgs: [] },
      launch: {
        alias: bge.id,
        ctxSize: 512,
        batchSize: 512,
        ubatchSize: 512,
        parallel: 1,
        embeddingMode: true,
        pooling: "cls",
        modelsRootPath: "/models/embeddings",
      },
    });
    expect(cfg.launch.modelPath).toBe(embeddingModelFilePath("/models/embeddings", bge));
    expect(cfg.embedding).toBeUndefined();
  });
});

describe("verifyEmbeddingModelFile", () => {
  it("reports a missing file and a sha mismatch", async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, "model.gguf");
    await expect(verifyEmbeddingModelFile(filePath, nomic.sha256)).resolves.toEqual({ ok: false, reason: "missing" });
    await fs.writeFile(filePath, "other bytes");
    await expect(verifyEmbeddingModelFile(filePath, nomic.sha256)).resolves.toEqual({
      ok: false,
      reason: "sha_mismatch",
    });
    const sha = createHash("sha256").update("other bytes").digest("hex");
    await expect(verifyEmbeddingModelFile(filePath, sha.toUpperCase())).resolves.toEqual({ ok: true });
  });

  it("reports a model path it cannot read as unreadable, not missing", async () => {
    const dir = await makeTempDir();
    await expect(verifyEmbeddingModelFile(dir, nomic.sha256)).resolves.toEqual({ ok: false, reason: "unreadable" });
  });
});

describe("LlamaCppEmbeddingRuntime", () => {
  it("sha mismatch refuses the model", async () => {
    const rootDir = await makeTempDir();
    await writeModel(rootDir, "other bytes");
    const { port } = fakeInnerRuntime();
    const runtime = createRuntime({ rootDir, inner: port });

    await expect(runtime.acquireLease({ purpose: "embedding_query" })).rejects.toThrow(/sha256/i);
    expect(port.acquireLease).not.toHaveBeenCalled();

    const localServer = runtime.localServer();
    expect(localServer).toMatchObject({ baseUrl: "http://127.0.0.1:18081", state: { state: "failed" } });
    const { source, status } = resolveMemoryEmbeddingsRuntime({
      config: { assistant: { memory: { embeddings: { provider: "local", model: nomic.id } } } },
      env: {},
      localServer,
    });
    expect(source).toBeUndefined();
    expect(status).toMatchObject({
      matchMode: "word_match_only",
      server: { state: "failed" },
      reason: "model_missing",
    });
  });

  it("verifies the model once per file mtime and size, then holds the lease until release", async () => {
    const rootDir = await makeTempDir();
    await writeModel(rootDir, "pinned bytes");
    const verifyModelFile = vi.fn(async () => ({ ok: true }) as const);
    const { port, release } = fakeInnerRuntime();
    const runtime = createRuntime({ rootDir, inner: port, verifyModelFile });

    const first = await runtime.acquireLease({ purpose: "embedding_query" });
    const second = await runtime.acquireLease({ purpose: "memory_write" });
    expect(verifyModelFile).toHaveBeenCalledTimes(1);
    expect(verifyModelFile).toHaveBeenCalledWith(expect.stringContaining(nomic.file), nomic.sha256);
    expect(port.acquireLease).toHaveBeenCalledTimes(2);
    expect(release).not.toHaveBeenCalled();
    await first.release();
    await second.release();
    expect(release).toHaveBeenCalledTimes(2);
  });

  it("starts nothing and downloads nothing while memory embeddings are not local", async () => {
    const rootDir = await makeTempDir();
    const { port } = fakeInnerRuntime();
    const runtime = createRuntime({ rootDir, inner: port, memoryEmbeddings: { provider: "off" } });

    await expect(runtime.acquireLease({ purpose: "embedding_query" })).rejects.toThrow(/not in use/i);
    await runtime.init();
    expect(port.acquireLease).not.toHaveBeenCalled();
    expect(port.startHuggingFaceDownload).not.toHaveBeenCalled();
  });

  it("reports not_installed when llama-server is missing", async () => {
    const rootDir = await makeTempDir();
    await writeModel(rootDir, "pinned bytes");
    const { port } = fakeInnerRuntime();
    const runtime = createRuntime({ rootDir, inner: port, installed: false });

    expect((await runtime.refresh()).state).toBe("not_installed");
    await expect(runtime.acquireLease({ purpose: "embedding_query" })).rejects.toThrow(/llama-server/);
    expect(port.acquireLease).not.toHaveBeenCalled();
  });

  it("a missing llama-server noticed while embeddings are off does not block it once installed and chosen", async () => {
    const rootDir = await makeTempDir();
    await writeModel(rootDir, "pinned bytes");
    const { port } = fakeInnerRuntime();
    let installed = false;
    let memoryEmbeddings: MemoryEmbeddingsConfig = { provider: "off" };
    const runtime = new LlamaCppEmbeddingRuntime({
      rootDir,
      readConfig: () => ({
        llamaCpp: { ...baseLlama, launch: { ...baseLlama.launch, modelsRootPath: path.join(rootDir, "models") } },
        memoryEmbeddings,
      }),
      createRuntime: () => port,
      detectInstall: async () => installed,
      verifyModelFile: async () => ({ ok: true }),
    });
    expect(await runtime.refreshInstalled()).toBe(false);
    installed = true;
    memoryEmbeddings = { provider: "local", model: nomic.id };
    await runtime.acquireLease({ purpose: "embedding_query" });
    expect(port.acquireLease).toHaveBeenCalledTimes(1);
  });

  it("reports model_missing until the model file exists", async () => {
    const rootDir = await makeTempDir();
    const { port } = fakeInnerRuntime();
    const runtime = createRuntime({ rootDir, inner: port });
    expect((await runtime.refresh()).state).toBe("model_missing");
    await writeModel(rootDir, "pinned bytes");
    expect((await runtime.refresh()).state).toBe("stopped");
  });

  it("download pins the catalog revision and sha256", async () => {
    const rootDir = await makeTempDir();
    const { port } = fakeInnerRuntime();
    const runtime = createRuntime({ rootDir, inner: port, memoryEmbeddings: { provider: "off" } });

    const status = await runtime.startModelDownload(nomic.id);
    expect(port.startHuggingFaceDownload).toHaveBeenCalledWith({
      repo: nomic.repo,
      filename: nomic.file,
      revision: nomic.revision,
      sha256: nomic.sha256,
      alias: nomic.id,
    });
    expect(status).toMatchObject({ state: "model_missing", download: { jobId: "job-1", status: "queued" } });
    await runtime.close();
  });

  it("downloading another model keeps the configured model usable", async () => {
    const rootDir = await makeTempDir();
    await writeModel(rootDir, "pinned bytes");
    const bge = MEMORY_EMBEDDING_MODEL_CATALOG.get("bge-small-en-v1.5-q8_0")!;
    const runningBge = vi.fn(() => ({
      jobId: "job-1",
      status: "running" as const,
      stage: "model" as const,
      repo: bge.repo,
      alias: bge.id,
      filename: bge.file,
      sourceUrl: "https://huggingface.co/x",
      bytesDownloaded: 1_000,
      totalBytes: bge.sizeBytes,
      startedAt: "2026-12-04T00:00:00.000Z",
      updatedAt: "2026-12-04T00:00:01.000Z",
    }));
    const { port } = fakeInnerRuntime({ getHuggingFaceDownloadStatus: runningBge });
    const runtime = createRuntime({ rootDir, inner: port });

    await runtime.startModelDownload(bge.id);
    expect(runtime.localServer().state).toMatchObject({ state: "stopped", download: { status: "running" } });
    await runtime.close();
  });

  it("refuses a download for a model outside the catalog", async () => {
    const rootDir = await makeTempDir();
    const { port } = fakeInnerRuntime();
    const runtime = createRuntime({ rootDir, inner: port });
    await expect(runtime.startModelDownload("some/other-model")).rejects.toThrow(/catalog/i);
    expect(port.startHuggingFaceDownload).not.toHaveBeenCalled();
  });

  it("installs the managed source once the model is present", async () => {
    const rootDir = await makeTempDir();
    await writeModel(rootDir, "pinned bytes");
    const { port } = fakeInnerRuntime();
    const runtime = createRuntime({ rootDir, inner: port });
    await runtime.refresh();
    setMemoryEmbeddingsLocalServerSource(() => runtime.localServer());

    applyMemoryEmbeddingsRuntime({
      config: { assistant: { memory: { embeddings: { provider: "local", model: nomic.id } } } },
      env: {},
    });
    expect(getEmbeddingRuntimeSource()).toMatchObject({
      provider: "llamacpp",
      url: "http://127.0.0.1:18081/embedding",
      modelId: nomic.id,
      dimensions: 768,
      queryPrefix: "search_query: ",
    });
  });

  it("switching the local embedding model restarts the owned server", async () => {
    const rootDir = await makeTempDir();
    const modelsRoot = path.join(rootDir, "models", "embeddings");
    for (const entry of [nomic, bge]) {
      const filePath = embeddingModelFilePath(modelsRoot, entry);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, entry.id);
    }
    let view = {
      llamaCpp: { ...baseLlama, launch: { ...baseLlama.launch, modelsRootPath: path.join(rootDir, "models") } },
      memoryEmbeddings: { provider: "local", model: nomic.id } as MemoryEmbeddingsConfig,
    };
    // Identity mirrors the real runtime: the launch and server origin, never timeouts.
    let applied: LlamaCppConfig | undefined;
    const identity = (config: LlamaCppConfig) => JSON.stringify([config.server.baseUrl, config.launch]);
    const { port } = fakeInnerRuntime({
      assessConfigTransition: vi.fn((next: LlamaCppConfig) => ({
        allowed: true,
        identityChanged: identity(next) !== identity(applied!),
        activeLeaseCount: 0,
      })),
      updateConfig: vi.fn((next: LlamaCppConfig) => {
        applied = next;
      }),
    });
    const stop = vi.fn(async () => port.getStatus());
    Object.assign(port, { stop });
    const runtime = new LlamaCppEmbeddingRuntime({
      rootDir,
      readConfig: () => view,
      createRuntime: (options) => {
        applied = options.config;
        return port;
      },
      detectInstall: async () => true,
      verifyModelFile: async () => ({ ok: true }),
    });

    await (await runtime.acquireLease({ purpose: "embedding_query" })).release();
    expect(applied?.launch.alias).toBe(nomic.id);
    expect(stop).not.toHaveBeenCalled();

    // The operator switches nomic -> bge while the owned server is running.
    view = { ...view, memoryEmbeddings: { provider: "local", model: bge.id } };
    await (await runtime.acquireLease({ purpose: "embedding_query" })).release();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(port.updateConfig).toHaveBeenCalledTimes(1);
    expect(stop.mock.invocationCallOrder[0]).toBeLessThan(port.updateConfig.mock.invocationCallOrder[0]!);
    expect(port.updateConfig.mock.invocationCallOrder[0]).toBeLessThan(port.acquireLease.mock.invocationCallOrder[1]!);
    expect(applied?.launch).toMatchObject({ alias: bge.id, pooling: "cls" });
    expect(runtime.localServer().baseUrl).toBe("http://127.0.0.1:18081");

    // The same switch through assistant.llamaCpp.embedding.modelId also restarts it.
    view = {
      llamaCpp: { ...view.llamaCpp, embedding: { ...defaults, modelId: nomic.id } },
      memoryEmbeddings: { provider: "local" },
    };
    await runtime.refresh();
    expect(stop).toHaveBeenCalledTimes(2);
    expect(applied?.launch.alias).toBe(nomic.id);

    // A change outside the launched identity applies without a restart.
    view = { ...view, llamaCpp: { ...view.llamaCpp, server: { ...view.llamaCpp.server, requestTimeoutMs: 30_000 } } };
    await (await runtime.acquireLease({ purpose: "embedding_query" })).release();
    expect(stop).toHaveBeenCalledTimes(2);
    expect(port.updateConfig).toHaveBeenCalledTimes(3);
    expect(applied?.server.requestTimeoutMs).toBe(30_000);
    // localServer() is synchronous and never applies an identity change it cannot stop for.
    view = { ...view, memoryEmbeddings: { provider: "local", model: bge.id } };
    runtime.localServer();
    expect(stop).toHaveBeenCalledTimes(2);
    expect(applied?.launch.alias).toBe(nomic.id);
  });
});

describe("LlamaCppEmbeddingRuntime failures", () => {
  type ProcessState = "stopped" | "starting" | "running" | "error";

  function statefulInner() {
    let processState: ProcessState = "stopped";
    const { port } = fakeInnerRuntime({
      getStatus: vi.fn(() => ({
        enabled: true,
        desiredState: "stopped" as const,
        processState,
        baseUrl: "http://127.0.0.1:18081/v1",
        healthy: processState === "running",
        updatedAt: "2026-12-04T00:00:00.000Z",
      })) as unknown as LlamaCppEmbeddingRuntimePort["getStatus"],
    });
    return {
      port,
      setProcessState: (next: ProcessState) => {
        processState = next;
      },
    };
  }

  const acceptPinnedBytes = async (filePath: string) =>
    (await fs.readFile(filePath, "utf8")) === "pinned bytes"
      ? ({ ok: true } as const)
      : ({ ok: false, reason: "sha_mismatch" } as const);

  function resolvedSource(localServer: MemoryEmbeddingsLocalServer) {
    return resolveMemoryEmbeddingsRuntime({
      config: { assistant: { memory: { embeddings: { provider: "local", model: nomic.id } } } },
      env: {},
      localServer,
    });
  }

  it("a transient start failure is retried on the next embed", async () => {
    const rootDir = await makeTempDir();
    await writeModel(rootDir, "pinned bytes");
    const inner = statefulInner();
    const firstLease = inner.port.acquireLease.getMockImplementation()!;
    inner.port.acquireLease.mockImplementationOnce(async () => {
      inner.setProcessState("error");
      throw new Error("llama.cpp server did not become healthy within 20000ms");
    });
    const runtime = createRuntime({ rootDir, inner: inner.port, verifyModelFile: acceptPinnedBytes });

    await expect(runtime.acquireLease({ purpose: "embedding_query" })).rejects.toThrow(/healthy/);
    const afterFailure = runtime.localServer();
    expect(afterFailure.state.state).toBe("stopped");
    expect(resolvedSource(afterFailure).source).toMatchObject({ provider: "llamacpp" });

    inner.port.acquireLease.mockImplementationOnce(async (input) => {
      inner.setProcessState("running");
      return firstLease(input);
    });
    const lease = await runtime.acquireLease({ purpose: "embedding_query" });
    expect(inner.port.acquireLease).toHaveBeenCalledTimes(2);
    expect(runtime.localServer().state.state).toBe("running");
    await lease.release();
  });

  it("sha refusal stays failed", async () => {
    const rootDir = await makeTempDir();
    await writeModel(rootDir, "other bytes");
    const inner = statefulInner();
    const runtime = createRuntime({ rootDir, inner: inner.port });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(runtime.acquireLease({ purpose: "embedding_query" })).rejects.toThrow(/sha256/i);
      expect(runtime.localServer()).toMatchObject({ state: { state: "failed" }, failure: "model_missing" });
    }
    expect(await runtime.refresh()).toMatchObject({ state: "failed" });
    expect(inner.port.acquireLease).not.toHaveBeenCalled();
    expect(resolvedSource(runtime.localServer()).source).toBeUndefined();
  });

  it("unexpected exit updates status", async () => {
    const rootDir = await makeTempDir();
    await writeModel(rootDir, "pinned bytes");
    const inner = statefulInner();
    const forwarded = vi.fn();
    const onServerStateChange = vi.fn<(server: MemoryEmbeddingsLocalServer) => void>();
    let innerOptions: LlamaCppRuntimeServiceOptions | undefined;
    const runtime = createRuntime({
      rootDir,
      inner: inner.port,
      verifyModelFile: acceptPinnedBytes,
      onEvent: forwarded,
      onServerStateChange,
      capture: (options) => {
        innerOptions = options;
      },
    });
    await runtime.refresh();
    expect(onServerStateChange).toHaveBeenLastCalledWith(expect.objectContaining({ state: { state: "stopped" } }));
    const emit = innerOptions!.onEvent!;

    inner.setProcessState("running");
    await emit("llamacpp_started", {});
    expect(onServerStateChange).toHaveBeenLastCalledWith(expect.objectContaining({ state: { state: "running" } }));

    inner.setProcessState("error");
    await emit("llamacpp_exited", { unexpected: true, code: 17 });
    expect(forwarded).toHaveBeenCalledWith("llamacpp_exited", { unexpected: true, code: 17 });
    expect(onServerStateChange).toHaveBeenLastCalledWith(expect.objectContaining({ state: { state: "stopped" } }));

    await emit("llamacpp_restart_failed", { exhausted: true, message: "llama.cpp restart budget exhausted" });
    expect(onServerStateChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: { state: "failed", failure: "restart_exhausted" },
        failure: "server_unavailable",
      }),
    );
    expect(resolvedSource(runtime.localServer()).source).toBeUndefined();
  });

  it("restart refuses a swapped model file", async () => {
    const rootDir = await makeTempDir();
    const modelPath = await writeModel(rootDir, "pinned bytes");
    const inner = statefulInner();
    let innerOptions: LlamaCppRuntimeServiceOptions | undefined;
    const runtime = createRuntime({
      rootDir,
      inner: inner.port,
      verifyModelFile: acceptPinnedBytes,
      capture: (options) => {
        innerOptions = options;
      },
    });
    const beforeOwnedStart = innerOptions!.runtimeHooks!.beforeOwnedStart!;
    const lease = await runtime.acquireLease({ purpose: "embedding_query" });
    await expect(beforeOwnedStart("lease")).resolves.toBeUndefined();

    await fs.writeFile(modelPath, "swapped model bytes");
    await expect(beforeOwnedStart("restart")).rejects.toThrow(/sha256/i);
    expect(runtime.localServer()).toMatchObject({ state: { state: "failed" }, failure: "model_missing" });
    await lease.release();
  });
});

describe("LlamaCppEmbeddingRuntime failure causes", () => {
  function failedJob(error: string): LlamaCppHuggingFaceDownloadJobStatus {
    return {
      jobId: "job-1",
      status: "failed",
      stage: "model",
      repo: nomic.repo,
      alias: nomic.id,
      filename: nomic.file,
      sourceUrl: "https://huggingface.co/x",
      bytesDownloaded: 1024,
      totalBytes: nomic.sizeBytes,
      error,
      startedAt: "2026-12-04T00:00:00.000Z",
      updatedAt: "2026-12-04T00:00:00.000Z",
    };
  }

  it("names a model file that fails its pinned sha256 as sha_mismatch", async () => {
    const rootDir = await makeTempDir();
    await writeModel(rootDir, "other bytes");
    const { port } = fakeInnerRuntime();
    const runtime = createRuntime({ rootDir, inner: port });

    await expect(runtime.acquireLease({ purpose: "embedding_query" })).rejects.toThrow(/sha256/i);
    expect(runtime.localServer().state).toEqual({ state: "failed", failure: "sha_mismatch" });
  });

  it("names an unreadable model file as model_unreadable, never as a checksum problem", async () => {
    const rootDir = await makeTempDir();
    await writeModel(rootDir, "pinned bytes");
    const { port } = fakeInnerRuntime();
    const runtime = createRuntime({
      rootDir,
      inner: port,
      verifyModelFile: async () => ({ ok: false, reason: "unreadable" }),
    });

    await expect(runtime.acquireLease({ purpose: "embedding_query" })).rejects.toThrow(/could not be read/i);
    expect(runtime.localServer().state).toEqual({ state: "failed", failure: "model_unreadable" });
  });

  it("checks an unreadable model again on retry, so fixed permissions take effect", async () => {
    const rootDir = await makeTempDir();
    await writeModel(rootDir, "pinned bytes");
    const { port } = fakeInnerRuntime();
    const verifyModelFile = vi
      .fn<typeof verifyEmbeddingModelFile>()
      .mockResolvedValueOnce({ ok: false, reason: "unreadable" })
      .mockResolvedValue({ ok: true });
    const runtime = createRuntime({ rootDir, inner: port, verifyModelFile });

    await expect(runtime.acquireLease({ purpose: "embedding_query" })).rejects.toThrow(/could not be read/i);
    // Same path, mtime and size: only the permissions changed.
    await expect(runtime.acquireLease({ purpose: "embedding_query" })).resolves.toBeDefined();
    expect(verifyModelFile).toHaveBeenCalledTimes(2);
  });

  it("a download retry clears a cached unreadable result once the file passes", async () => {
    const rootDir = await makeTempDir();
    await writeModel(rootDir, "pinned bytes");
    const { port } = fakeInnerRuntime();
    const verifyModelFile = vi
      .fn<typeof verifyEmbeddingModelFile>()
      .mockResolvedValueOnce({ ok: false, reason: "unreadable" })
      .mockResolvedValue({ ok: true });
    const runtime = createRuntime({ rootDir, inner: port, verifyModelFile });

    await expect(runtime.acquireLease({ purpose: "embedding_query" })).rejects.toThrow(/could not be read/i);
    expect(runtime.localServer().state).toEqual({ state: "failed", failure: "model_unreadable" });
    const state = await runtime.startModelDownload(nomic.id);
    expect(state).not.toMatchObject({ state: "failed" });
    expect(runtime.localServer().state).not.toMatchObject({ state: "failed" });
    expect(port.startHuggingFaceDownload).not.toHaveBeenCalled();
  });

  it("names a configured model outside the pinned catalog as model_refused", async () => {
    const rootDir = await makeTempDir();
    const { port } = fakeInnerRuntime();
    const runtime = createRuntime({
      rootDir,
      inner: port,
      memoryEmbeddings: { provider: "local", model: "some/other" },
    });

    expect(runtime.localServer().state).toEqual({ state: "failed", failure: "model_refused" });
  });

  it("names a failed download as download_failed, and a download that failed its sha256 as sha_mismatch", async () => {
    for (const [error, failure] of [
      ["socket hang up", "download_failed"],
      [`${LLAMA_CPP_SHA256_MISMATCH_PREFIX}${nomic.file}.`, "sha_mismatch"],
    ] as const) {
      const rootDir = await makeTempDir();
      const { port } = fakeInnerRuntime({ getHuggingFaceDownloadStatus: vi.fn(() => failedJob(error)) });
      const runtime = createRuntime({ rootDir, inner: port });

      await runtime.startModelDownload(nomic.id);
      expect(runtime.localServer().state).toMatchObject({
        state: "model_missing",
        failure,
        download: { status: "failed" },
      });
      await runtime.close();
    }
  });

  it("reports no failure cause while the server is usable", async () => {
    const rootDir = await makeTempDir();
    const { port } = fakeInnerRuntime();
    const runtime = createRuntime({ rootDir, inner: port });
    expect(runtime.localServer().state).toEqual({ state: "model_missing" });
    await writeModel(rootDir, "pinned bytes");
    expect(await runtime.refresh()).toEqual({ state: "stopped" });
  });
});

describe("installManagedEmbeddingRuntime", () => {
  it.each([true, false])(
    "says whether llama.cpp is on this computer (%s) while memory embeddings are off",
    async (found) => {
      const rootDir = await makeTempDir();
      const detectLocalInstall = vi.spyOn(LlamaCppRuntimeService.prototype, "detectLocalInstall");
      detectLocalInstall.mockResolvedValue({ found } as never);
      const runtime = installManagedEmbeddingRuntime({
        config: {
          rootDir,
          assistant: { llamaCpp: baseLlama, memory: { embeddings: { provider: "off" as const } } },
        },
        llamaCppRuntime: { acquireLease: vi.fn() } as never,
        publishRealtime: vi.fn(async () => undefined),
      });
      try {
        const status = await getManagedEmbeddingsRoutePort()!.getEmbeddingsStatus();
        expect(status).toMatchObject({ configuredProvider: "off", localServerInstalled: found });
        expect(status.server).toBeUndefined();
        await getManagedEmbeddingsRoutePort()!.getEmbeddingsStatus();
        // A found llama.cpp stays found; a missing one is looked for again, so installing it is picked up.
        expect(detectLocalInstall).toHaveBeenCalledTimes(found ? 1 : 2);
      } finally {
        detectLocalInstall.mockRestore();
        await runtime.close();
      }
    },
  );

  it("registers one process-wide runtime, binds leases by exact origin, and unregisters on close", async () => {
    const rootDir = await makeTempDir();
    const chatAcquire = vi.fn(async () => ({ release: vi.fn(async () => undefined) }));
    const host = {
      config: {
        rootDir,
        assistant: { llamaCpp: baseLlama, memory: { embeddings: { provider: "off" as const } } },
      },
      llamaCppRuntime: { acquireLease: chatAcquire } as never,
      publishRealtime: vi.fn(async () => undefined),
    };
    const runtime = installManagedEmbeddingRuntime(host);
    expect(runtime.baseUrl).toBe("http://127.0.0.1:18081");
    expect(getManagedEmbeddingsRoutePort()).toBeDefined();
    expect(managedEmbeddingLeaseRuntimes({ baseUrl: "http://127.0.0.1:8080/v1", runtime: {} as never })).toHaveLength(
      2,
    );

    await runtime.acquireBoundLease({
      providerId: "llamacpp",
      url: "http://127.0.0.1:8080/embedding",
      purpose: "memory_write",
    });
    expect(chatAcquire).toHaveBeenCalledTimes(1);
    // Memory embeddings are off, so the managed server refuses to start.
    await expect(
      runtime.acquireBoundLease({
        providerId: "llamacpp",
        url: "http://127.0.0.1:18081/embedding",
        purpose: "memory_write",
      }),
    ).rejects.toThrow(/not in use/i);
    expect(chatAcquire).toHaveBeenCalledTimes(1);

    await runtime.close();
    expect(getManagedEmbeddingsRoutePort()).toBeUndefined();
    expect(managedEmbeddingLeaseRuntimes({ baseUrl: "http://127.0.0.1:8080/v1", runtime: {} as never })).toHaveLength(
      1,
    );
  });
});
