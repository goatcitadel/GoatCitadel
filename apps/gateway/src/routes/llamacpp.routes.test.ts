import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { llamaCppRoutes } from "./llamacpp.js";

describe("llama.cpp runtime routes", () => {
  let app: FastifyInstance | null = null;

  it("forwards the reviewed launch fingerprint and rejects malformed expectations", async () => {
    const startLlamaCppRuntime = vi.fn(async (launchFingerprint: string) => ({ healthy: true, launchFingerprint }));
    app = Fastify();
    app.decorate("services", { llamaCpp: { startLlamaCppRuntime } } as never);
    await app.register(llamaCppRoutes);
    const url = "/api/v1/llamacpp/start";
    const expectedLaunchFingerprint = "a".repeat(64);
    const started = await app.inject({ method: "POST", url, payload: { expectedLaunchFingerprint } });
    expect(started.statusCode).toBe(200);
    expect(started.json().launchFingerprint).toBe(expectedLaunchFingerprint);
    expect((await app.inject({ method: "POST", url, payload: { expectedLaunchFingerprint: "" } })).statusCode).toBe(
      400,
    );
    expect(startLlamaCppRuntime).toHaveBeenCalledExactlyOnceWith(expectedLaunchFingerprint);
  });

  afterEach(async () => {
    if (!app) {
      return;
    }
    await app.close();
    app = null;
  });

  it("returns runtime status and forwards advisor requests", async () => {
    const refreshLlamaCppRuntime = vi.fn(async () => ({
      enabled: true,
      desiredState: "running",
      processState: "running",
      baseUrl: "http://127.0.0.1:8080/v1",
      healthy: true,
      activeModelId: "gemma-4-local",
      commandSource: "path",
      updatedAt: "2026-04-09T00:00:00.000Z",
    }));
    const adviseLlamaCppRuntime = vi.fn(async () => ({
      profile: {
        platform: "win32",
        arch: "x64",
        cpuCoresLogical: 16,
        systemRamBytes: 64 * 1024 ** 3,
        systemRamFreeBytes: 32 * 1024 ** 3,
        gpus: [],
        notes: [],
      },
      recommended: {
        ctxSize: 8192,
        threads: 8,
        gpuLayers: 0,
        parallel: 1,
        batchSize: 512,
        ubatchSize: 256,
      },
      warnings: [],
    }));
    const detectLlamaCppInstall = vi.fn(async () => ({
      found: true,
      command: "C:\\llama\\llama-server.exe",
      source: "standard-windows",
      version: "version: 8683 (d0a6dfeb2)",
      recommendedBaseUrl: "http://127.0.0.1:8080/v1",
    }));
    const startLlamaCppHuggingFaceDownload = vi.fn(async () => ({
      jobId: "job-123",
      status: "queued",
      stage: "model",
      repo: "foo/bar",
      alias: "gemma-4-local",
      filename: "model.gguf",
      sourceUrl: "https://huggingface.co/foo/bar/resolve/main/model.gguf",
      bytesDownloaded: 0,
      startedAt: "2026-04-12T00:00:00.000Z",
      updatedAt: "2026-04-12T00:00:00.000Z",
    }));
    const getLlamaCppHuggingFaceDownload = vi.fn(() => ({
      jobId: "job-123",
      status: "completed",
      stage: "done",
      repo: "foo/bar",
      alias: "gemma-4-local",
      filename: "model.gguf",
      sourceUrl: "https://huggingface.co/foo/bar/resolve/main/model.gguf",
      bytesDownloaded: 1234,
      modelBytes: 1234,
      modelPath: "F:\\code\\personal-ai\\models\\llamacpp\\foo_bar\\model.gguf",
      startedAt: "2026-04-12T00:00:00.000Z",
      updatedAt: "2026-04-12T00:02:00.000Z",
      completedAt: "2026-04-12T00:02:00.000Z",
    }));
    const cancelLlamaCppHuggingFaceDownload = vi.fn(() => ({
      jobId: "job-123",
      status: "cancelled",
      stage: "done",
      repo: "foo/bar",
      alias: "gemma-4-local",
      filename: "model.gguf",
      sourceUrl: "https://huggingface.co/foo/bar/resolve/main/model.gguf",
      bytesDownloaded: 256,
      startedAt: "2026-04-12T00:00:00.000Z",
      updatedAt: "2026-04-12T00:01:00.000Z",
      completedAt: "2026-04-12T00:01:00.000Z",
      error: "Cancelled by user.",
    }));

    app = Fastify();
    app.decorate("services", {
      llamaCpp: {
        refreshLlamaCppRuntime,
        adviseLlamaCppRuntime,
        detectLlamaCppInstall,
        startLlamaCppHuggingFaceDownload,
        getLlamaCppHuggingFaceDownload,
        cancelLlamaCppHuggingFaceDownload,
      },
    } as never);
    await app.register(llamaCppRoutes);

    const statusResponse = await app.inject({
      method: "GET",
      url: "/api/v1/llamacpp/status",
    });
    expect(statusResponse.statusCode).toBe(200);
    expect(statusResponse.json()).toMatchObject({
      healthy: true,
      activeModelId: "gemma-4-local",
    });
    expect(refreshLlamaCppRuntime).toHaveBeenCalledTimes(1);

    const advisorResponse = await app.inject({
      method: "POST",
      url: "/api/v1/llamacpp/advisor",
      payload: {
        modelPath: "models/gemma-4-q4.gguf",
        modelId: "gemma-4-local",
      },
    });
    expect(advisorResponse.statusCode).toBe(200);
    expect(adviseLlamaCppRuntime).toHaveBeenCalledWith({
      modelPath: "models/gemma-4-q4.gguf",
      modelId: "gemma-4-local",
    });

    const installResponse = await app.inject({
      method: "GET",
      url: "/api/v1/llamacpp/install",
    });
    expect(installResponse.statusCode).toBe(200);
    expect(installResponse.json()).toMatchObject({
      found: true,
      source: "standard-windows",
    });

    const downloadResponse = await app.inject({
      method: "POST",
      url: "/api/v1/llamacpp/huggingface/download",
      payload: {
        repo: "foo/bar",
        filename: "model.gguf",
        alias: "gemma-4-local",
      },
    });
    expect(downloadResponse.statusCode).toBe(202);
    expect(startLlamaCppHuggingFaceDownload).toHaveBeenCalledWith({
      repo: "foo/bar",
      filename: "model.gguf",
      alias: "gemma-4-local",
    });

    const downloadStatusResponse = await app.inject({
      method: "GET",
      url: "/api/v1/llamacpp/huggingface/downloads/job-123",
    });
    expect(downloadStatusResponse.statusCode).toBe(200);
    expect(downloadStatusResponse.json()).toMatchObject({
      jobId: "job-123",
      status: "completed",
    });

    const cancelResponse = await app.inject({
      method: "POST",
      url: "/api/v1/llamacpp/huggingface/downloads/job-123/cancel",
    });
    expect(cancelResponse.statusCode).toBe(200);
    expect(cancelResponse.json()).toMatchObject({
      jobId: "job-123",
      status: "cancelled",
    });
  });

  it("returns a degraded empty model list when discovery fails and rejects invalid advisor payloads", async () => {
    const listLlamaCppModels = vi.fn(async () => {
      throw new Error("llama.cpp offline");
    });

    app = Fastify();
    app.decorate("services", {
      llamaCpp: {
        listLlamaCppModels,
        adviseLlamaCppRuntime: vi.fn(),
      },
    } as never);
    await app.register(llamaCppRoutes);

    const modelsResponse = await app.inject({
      method: "GET",
      url: "/api/v1/llamacpp/models",
    });
    expect(modelsResponse.statusCode).toBe(200);
    expect(modelsResponse.json()).toMatchObject({
      degraded: true,
      items: [],
      warning: "llama.cpp offline",
    });

    const invalidAdvisorResponse = await app.inject({
      method: "POST",
      url: "/api/v1/llamacpp/advisor",
      payload: {
        modelPath: 42,
      },
    });
    expect(invalidAdvisorResponse.statusCode).toBe(400);
  });

  it("projects runtime status command previews and degraded discovery warnings", async () => {
    const rawStatus = {
      enabled: true,
      desiredState: "running",
      processState: "error",
      baseUrl: "https://llama.example.test/api-key/status-path?token=status-query",
      healthy: false,
      lastError: "Authorization: Bearer llama-runtime-short",
      updatedAt: "2026-07-09T00:00:00.000Z",
      launchCommandPreview: "llama-server --api-key llama-preview-short --threads 8",
    };
    const rawWarning =
      "Discovery https://llama.example.test/client-secret/discovery-path?token=discovery-query failed with Bearer discovery-short";
    app = Fastify();
    app.decorate("services", {
      llamaCpp: {
        refreshLlamaCppRuntime: vi.fn(async () => rawStatus),
        listLlamaCppModels: vi.fn(async () => {
          throw new Error(rawWarning);
        }),
      },
    } as never);
    await app.register(llamaCppRoutes);

    const status = await app.inject({ method: "GET", url: "/api/v1/llamacpp/status" });
    const models = await app.inject({ method: "GET", url: "/api/v1/llamacpp/models" });

    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({
      baseUrl: "https://llama.example.test/api-key/[REDACTED]?token=[REDACTED]",
      lastError: "Authorization: [REDACTED]",
      launchCommandPreview: "llama-server --api-key [REDACTED] --threads 8",
      healthy: false,
    });
    expect(models.statusCode).toBe(200);
    expect(models.json()).toEqual({
      items: [],
      degraded: true,
      warning:
        "Discovery https://llama.example.test/client-secret/[REDACTED]?token=[REDACTED] failed with Bearer [REDACTED]",
    });
    expect(rawStatus.launchCommandPreview).toContain("llama-preview-short");
    expect(rawWarning).toContain("discovery-path");
  });

  it("forwards a pinned 40-hex revision and refuses any other revision", async () => {
    const startLlamaCppHuggingFaceDownload = vi.fn(async () => ({ jobId: "job-1", status: "queued" }));
    app = Fastify();
    app.decorate("services", { llamaCpp: { startLlamaCppHuggingFaceDownload } } as never);
    await app.register(llamaCppRoutes);

    const revision = "0188c9bf409793f810680a5a431e7b899c46104c";
    const pinned = await app.inject({
      method: "POST",
      url: "/api/v1/llamacpp/huggingface/download",
      payload: { repo: "foo/bar", filename: "model.gguf", revision },
    });
    expect(pinned.statusCode).toBe(202);
    expect(startLlamaCppHuggingFaceDownload).toHaveBeenCalledWith({
      repo: "foo/bar",
      filename: "model.gguf",
      revision,
    });

    for (const bad of ["main", "0188C9BF409793F810680A5A431E7B899C46104C", "0188c9bf", "../../etc"]) {
      const refused = await app.inject({
        method: "POST",
        url: "/api/v1/llamacpp/huggingface/download",
        payload: { repo: "foo/bar", filename: "model.gguf", revision: bad },
      });
      expect(refused.statusCode).toBe(400);
    }
    expect(startLlamaCppHuggingFaceDownload).toHaveBeenCalledTimes(1);
  });
});
