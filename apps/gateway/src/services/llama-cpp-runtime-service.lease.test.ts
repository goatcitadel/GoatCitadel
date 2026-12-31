import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LlamaCppConfig } from "../config.js";
import { LlamaCppRuntimeService, type LlamaCppRuntimeServiceHooks } from "./llama-cpp-runtime-service.js";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllTimers();
  vi.useRealTimers();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("LlamaCppRuntimeService leases", () => {
  async function createQwenHarness(
    ready = () => true,
    prepareQwenHost?: LlamaCppRuntimeServiceHooks["prepareQwenHost"],
  ) {
    let launched = false;
    const harness = await createHarness({
      prepareQwenHost,
      beforeOwnedStart: async () => {
        launched = true;
      },
      probeHealth: async () => ({ healthy: launched && ready(), activeModelId: "Qwen4-35B-A3B" }),
      terminateOwnedProcess: async () => {
        launched = false;
      },
    });
    const modelPath = path.join(harness.rootDir, "Qwen4-35B-A3B-test.gguf");
    await fs.writeFile(modelPath, "model");
    Object.assign(harness.config.launch, { profile: "qwen4-shared-cache", modelPath, alias: "Qwen4-35B-A3B" });
    return harness;
  }

  it("rejects a reviewed stop after lease turnover or replacement of the owned process", async () => {
    const { service } = await createQwenHarness();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 503 })),
    );
    try {
      const first = (await service.start("api")).stopReviewRevision!;
      const original = await service.acquireLease({ purpose: "chat" });
      expect(service.getStatus().stopReviewRevision).not.toBe(first);
      const reviewed = service.getStatus().stopReviewRevision!;
      const next = await service.acquireLease({ purpose: "chat" });
      await original.release();
      expect(service.getStatus().leaseDiagnostics?.activeLeaseCount).toBe(1);
      await expect(service.stop("api", { expectedStopReviewRevision: reviewed })).rejects.toMatchObject({
        code: "STATE_CONFLICT",
      });
      await expect(service.stop("api")).rejects.toThrow("active lease");
      await next.release();
      const beforeRestart = service.getStatus().stopReviewRevision!;
      await service.stop("api");
      const afterRestart = (await service.start("api")).stopReviewRevision!;
      expect(afterRestart).not.toBe(beforeRestart);
      await expect(service.stop("api", { expectedStopReviewRevision: beforeRestart })).rejects.toMatchObject({
        code: "STATE_CONFLICT",
      });

      const reviewedLease = await service.acquireLease({ purpose: "chat" });
      const current = service.getStatus().stopReviewRevision!;
      await expect(service.stop("api", { expectedStopReviewRevision: current })).resolves.toMatchObject({
        processState: "stopped",
        leaseDiagnostics: { activeLeaseCount: 0 },
      });
      await reviewedLease.release();
      expect(service.getStatus().stopReviewRevision).toBeUndefined();
    } finally {
      await service.close();
    }
  });

  it("accepts chat while a requested Qwen restart is pending, but refuses after Stop", async () => {
    const ready = vi.fn(() => true);
    const { service, config, children, spawnProcess } = await createQwenHarness(ready);
    config.server.restartBudget.backoffMs = 60000;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 503 })),
    );
    await service.start("api");
    children[0]!.emit("exit", 17, null);
    expect(service.getStatus().leaseDiagnostics?.evidence.lastRestart?.outcome).toBe("scheduled");
    ready.mockReturnValueOnce(false);
    const lease = await service.acquireLease({ purpose: "chat" });
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    await lease.release();
    await service.stop("api");
    await expect(service.acquireLease({ purpose: "chat" })).rejects.toThrow("Start Qwen");
    await service.close();
  });

  it.each(["last attempt", "operator key"])("uses the standard launcher directly for %s", async (reason) => {
    const prepare = vi.fn(async () => undefined);
    const { service, config, spawnProcess } = await createQwenHarness(() => true, prepare);
    if (reason === "last attempt") config.server.restartBudget.maxRestarts = 1;
    else vi.stubEnv("LLAMA_API_KEY", "fixture");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 503 })),
    );
    await expect(service.start("api")).resolves.toMatchObject({ healthy: true });
    expect(prepare).not.toHaveBeenCalled();
    expect(spawnProcess).toHaveBeenCalledOnce();
    await service.stop("api");
    if (reason === "last attempt") await expect(service.start("api")).rejects.toThrow("restart budget exhausted");
    await service.close();
  });

  it.each(["--api-key", "--api-key-file=private", "--ssl-key-file", "--ssl-cert-file", "--host"])(
    "refuses to discard %s from a network Qwen launch",
    async (flag) => {
      const { service, config, spawnProcess } = await createQwenHarness();
      config.server.extraArgs = [flag, "private"];
      config.server.baseUrl = "http://0.0.0.0:8080/v1";
      await expect(service.start("api")).rejects.toThrow("cannot apply custom authentication");
      expect(service.getStatus().launchCommandPreview).toBeUndefined();
      expect(spawnProcess).not.toHaveBeenCalled();
      await service.close();
    },
  );

  it("rejects a different Qwen model saved during a reviewed start without registering demand", async () => {
    const { service, config, spawnProcess } = await createQwenHarness();
    const reviewed = service.getStatus().launchFingerprint;
    expect(reviewed).toMatch(/^[a-f0-9]{64}$/);
    const starting = service.start("api", reviewed);
    service.updateConfig({ ...config, launch: { ...config.launch, modelPath: "Qwen4-35B-A3B-other.gguf" } });
    await expect(starting).rejects.toThrow("runtime changed");
    expect(service.getStatus().leaseDiagnostics?.persistentDemand.api).toBe(false);
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it("does not retry a denied native spawn after the runtime configuration changed", async () => {
    const close = vi.fn();
    const { service, config, spawnProcess } = await createQwenHarness(
      () => true,
      async () =>
        ({
          host: "optional-host",
          args: [],
          token: "private-test-key",
          timings: { ms: {} },
          close,
        }) as never,
    );
    spawnProcess.mockImplementationOnce(() => {
      service.updateConfig({ ...config, enabled: false });
      throw new Error("access denied");
    });
    await expect(service.start("api", service.getStatus().launchFingerprint)).rejects.toThrow();
    expect(close).toHaveBeenCalledOnce();
    expect(spawnProcess).toHaveBeenCalledOnce();
  });

  it.each(["throw", "missing pid"])("falls back once after native spawn failure (%s)", async (failure) => {
    const close = vi.fn();
    const prepare = vi.fn(
      async () =>
        ({
          host: "optional-host",
          args: [],
          token: "private-test-key",
          timings: { ms: {} },
          close,
        }) as never,
    );
    const { service, spawnProcess } = await createQwenHarness(() => true, prepare);
    const denied = new FakeNoPidChildProcess();
    spawnProcess.mockImplementationOnce(() => {
      if (failure === "throw") throw new Error("access denied");
      return denied as unknown as ChildProcess;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 503 })),
    );
    const started = await service.start("api", service.getStatus().launchFingerprint);
    expect(started.healthy).toBe(true);
    expect(close).toHaveBeenCalledOnce();
    expect(prepare).toHaveBeenCalledOnce();
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    expect(spawnProcess.mock.calls[0]?.[0]).toBe("optional-host");
    expect(spawnProcess.mock.calls[1]?.[0]).not.toBe("optional-host");
    expect(spawnProcess.mock.calls[1]?.[2]?.env?.LLAMA_API_KEY).not.toBe("private-test-key");
    if (failure === "missing pid") denied.emit("error", new Error("access denied"));
    expect(service.getStatus().healthy).toBe(true);
    await service.stop();
  });

  it.each([
    ["127.0.0.1", 50],
    ["remote.invalid", 500],
  ] as const)("polls Qwen at the expected interval on %s and keeps loading until healthy", async (host, interval) => {
    useLeaseFakeTimers();
    const ready = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const { service, config } = await createQwenHarness(ready);
    config.server.baseUrl = `http://${host}:8080/v1`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 503 })),
    );
    const starting = service.start("api");
    await waitForCondition(() => ready.mock.calls.length === 1 && vi.getTimerCount() > 0);
    expect(service.getStatus()).toMatchObject({ processState: "starting", healthy: false });
    await vi.advanceTimersByTimeAsync(interval - 1);
    expect(ready).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(starting).resolves.toMatchObject({ healthy: true, cacheWarmup: "unavailable" });
    expect(ready).toHaveBeenCalledTimes(2);
    await service.close();
  });

  it("reports fresh persistent demand immediately when Qwen is started again after Stop", async () => {
    const { service } = await createQwenHarness();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 503 })),
    );
    await service.start("api");
    await service.stop("api");
    expect(service.getStatus()).toMatchObject({ desiredState: "stopped", processState: "stopped" });
    await expect(service.start("api")).resolves.toMatchObject({
      desiredState: "running",
      processState: "running",
      healthy: true,
    });
    expect(service.getStatus().leaseDiagnostics).toMatchObject({
      state: "persistent",
      persistentDemand: { api: true },
    });
    await service.close();
  });

  it("warms a fresh Qwen process once and shares startup with incoming Chat", async () => {
    const { service } = await createQwenHarness();
    const warm = deferred<Response>();
    const post = vi.fn((url: URL, init: RequestInit) => {
      if (url.pathname === "/apply-template") {
        const [system, binding] = JSON.parse(String(init.body)).messages;
        const instructions = system.content.map((block: { text: string }) => block.text).join("\n");
        return Promise.resolve(
          Response.json({ prompt: "system " + instructions + "\n" + binding.content + " user Hi" }),
        );
      }
      return warm.promise;
    });
    vi.stubGlobal("fetch", post);
    const first = service.start("api");
    await waitForCondition(() => post.mock.calls.length === 2);
    const lease = service.acquireLease({ purpose: "chat_completion" });
    const [url, init] = post.mock.calls[0]!;
    expect(url.href).toBe("http://127.0.0.1:8080/apply-template");
    expect(init.redirect).toBe("error");
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe("Qwen4-35B-A3B");
    expect(body.reasoning_effort).toBe("none");
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(body.messages).toEqual([
      {
        role: "system",
        content: [
          { type: "text", text: expect.stringContaining("Safety and governance") },
          { type: "text", text: expect.stringContaining("Qwen4-35B-A3B via llamacpp") },
          { type: "text", text: expect.stringContaining("Workspace context: default.") },
        ],
      },
      { role: "system", content: expect.stringContaining("boundary=generic_or_unclear") },
      { role: "user", content: "Hi" },
    ]);
    const instructions = body.messages[0].content.map((block: { text: string }) => block.text).join("\n");
    expect(instructions).not.toContain("## Memory");
    const [endpoint, fill] = post.mock.calls[1]!;
    expect(endpoint.href).toBe("http://127.0.0.1:8080/completion");
    expect(JSON.parse(String(fill.body))).toEqual({
      prompt: "system " + instructions + "\n" + body.messages[1].content,
      cache_prompt: true,
      n_predict: 1,
      stream: false,
    });
    warm.resolve(Response.json({ tokens_evaluated: 238 }));
    expect((await first).cacheWarmup).toBe("completed");
    await (await lease).release();
    await service.start("api");
    expect(post).toHaveBeenCalledTimes(2);
    await service.stop();
    expect(service.getStatus().cacheWarmup).toBeUndefined();
    await service.close();
  });

  it("keeps a healthy model usable if warmup fails", async () => {
    const { service } = await createQwenHarness();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 503 })),
    );
    await expect(service.start("api")).resolves.toMatchObject({ healthy: true, cacheWarmup: "unavailable" });
    await service.close();
  });

  it("cancels a pending warmup on manual stop", async () => {
    const { service } = await createQwenHarness();
    const post = vi.fn(
      (_url: URL, init: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("cancelled")));
        }),
    );
    vi.stubGlobal("fetch", post);
    const first = service.start("api");
    const rejected = expect(first).rejects.toThrow();
    await waitForCondition(() => post.mock.calls.length === 1);
    await service.stop();
    await rejected;
    expect(service.getStatus()).toMatchObject({ processState: "stopped", healthy: false });
    await service.close();
  });

  it("does not warm a non-loopback model endpoint", async () => {
    const { service, config } = await createQwenHarness();
    config.server.baseUrl = "http://remote.invalid/v1";
    const post = vi.fn();
    vi.stubGlobal("fetch", post);
    await expect(service.start("api")).resolves.toMatchObject({ cacheWarmup: "unavailable" });
    expect(post).not.toHaveBeenCalled();
    await service.close();
  });

  it("shares one startup/readiness promise across concurrent acquirers and releases idempotently", async () => {
    const ready = deferred<{ healthy: boolean; activeModelId?: string }>();
    let probeCount = 0;
    const harness = await createHarness({
      probeHealth: vi.fn(async () => {
        probeCount += 1;
        return probeCount === 1 ? { healthy: false } : ready.promise;
      }),
    });

    const firstPromise = harness.service.acquireLease({ purpose: "chat_completion" });
    const secondPromise = harness.service.acquireLease({ purpose: "chat_completion" });
    await waitForCondition(() => harness.spawnProcess.mock.calls.length === 1);
    ready.resolve({ healthy: true, activeModelId: "shared-model" });

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(first.leaseId).not.toBe(second.leaseId);
    expect(harness.spawnProcess).toHaveBeenCalledTimes(1);
    expect(harness.service.getStatus().leaseDiagnostics).toMatchObject({
      state: "active",
      activeLeaseCount: 2,
      ownership: "owned",
      purposes: [{ purpose: "chat_completion", count: 2 }],
    });

    await first.release();
    await first.release();
    expect(harness.service.getStatus().leaseDiagnostics?.activeLeaseCount).toBe(1);
    await second.release();
    await harness.service.close();
  });

  it("loads cached state once when init races the first lease startup", async () => {
    let probeCount = 0;
    const harness = await createHarness({
      probeHealth: vi.fn(async () => {
        probeCount += 1;
        return probeCount > 2 ? { healthy: true, activeModelId: "fresh-model" } : { healthy: false };
      }),
    });
    const statePath = path.join(harness.rootDir, "data", "llamacpp-runtime-state.json");
    await fs.mkdir(path.dirname(statePath), { recursive: true });
    await fs.writeFile(
      statePath,
      JSON.stringify({
        desiredState: "stopped",
        processState: "error",
        healthy: false,
        activeModelId: "stale-cache-model",
        updatedAt: "2026-07-12T00:00:00.000Z",
      }),
      "utf8",
    );

    const leasePromise = harness.service.acquireLease({ purpose: "chat_completion" });
    const initPromise = harness.service.init();
    const [lease] = await Promise.all([leasePromise, initPromise]);

    expect(harness.spawnProcess).toHaveBeenCalledTimes(1);
    expect(harness.service.getStatus()).toMatchObject({
      processState: "running",
      healthy: true,
      activeModelId: "fresh-model",
      leaseDiagnostics: { activeLeaseCount: 1, ownership: "owned" },
    });
    await lease.release();
    await harness.service.close();
  });

  it("lets one waiter abort without cancelling or stranding another shared waiter", async () => {
    const ready = deferred<{ healthy: boolean; activeModelId?: string }>();
    let probeCount = 0;
    const harness = await createHarness({
      probeHealth: vi.fn(async () => {
        probeCount += 1;
        return probeCount === 1 ? { healthy: false } : ready.promise;
      }),
    });
    const controller = new AbortController();

    const abortedWaiter = harness.service.acquireLease({ purpose: "embedding" }, { signal: controller.signal });
    const survivingWaiter = harness.service.acquireLease({ purpose: "chat_completion" });
    await waitForCondition(() => harness.spawnProcess.mock.calls.length === 1);
    controller.abort();
    await expect(abortedWaiter).rejects.toMatchObject({ name: "AbortError" });
    ready.resolve({ healthy: true });

    const survivingLease = await survivingWaiter;
    expect(harness.spawnProcess).toHaveBeenCalledTimes(1);
    expect(harness.service.getStatus().leaseDiagnostics).toMatchObject({
      activeLeaseCount: 1,
      purposes: [{ purpose: "chat_completion", count: 1 }],
    });
    await survivingLease.release();
    await harness.service.close();
  });

  it("cancels shared startup promptly when the last waiting lease aborts", async () => {
    const probe = deferred<{ healthy: boolean }>();
    const probeHealth = vi.fn(() => probe.promise);
    const harness = await createHarness({ probeHealth });
    const controller = new AbortController();

    const acquisition = harness.service.acquireLease({ purpose: "chat_completion" }, { signal: controller.signal });
    await waitForCondition(() => probeHealth.mock.calls.length === 1);
    controller.abort();

    await expect(acquisition).rejects.toMatchObject({ name: "AbortError" });
    expect(harness.spawnProcess).not.toHaveBeenCalled();
    expect(harness.service.getStatus()).toMatchObject({
      desiredState: "stopped",
      processState: "stopped",
      leaseDiagnostics: { activeLeaseCount: 0 },
    });
    probe.resolve({ healthy: false });
    await harness.service.close();
  });

  it("fences a cancelled pre-spawn startup and lets a new acquirer start cleanly", async () => {
    const persistEntered = deferred<void>();
    const releasePersist = deferred<void>();
    let blockedStartingPersist = false;
    let probeCount = 0;
    const harness = await createHarness({
      probeHealth: vi.fn(async () => {
        probeCount += 1;
        return { healthy: probeCount >= 3 };
      }),
      persistState: async (_path, status) => {
        if (!blockedStartingPersist && status.processState === "starting") {
          blockedStartingPersist = true;
          persistEntered.resolve(undefined);
          await releasePersist.promise;
        }
      },
    });
    const controller = new AbortController();
    const cancelled = harness.service.acquireLease({ purpose: "chat_completion" }, { signal: controller.signal });
    await persistEntered.promise;

    controller.abort();
    await waitForCondition(() => harness.service.getStatus().leaseDiagnostics?.activeLeaseCount === 0);
    const replacement = harness.service.acquireLease({ purpose: "embedding_query" });
    releasePersist.resolve(undefined);

    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    const lease = await replacement;
    expect(harness.spawnProcess).toHaveBeenCalledTimes(1);
    expect(harness.service.getStatus()).toMatchObject({
      processState: "running",
      healthy: true,
      leaseDiagnostics: { activeLeaseCount: 1, ownership: "owned" },
    });
    await lease.release();
    await harness.service.close();
  });

  it("does not restart when a replacement waiter also aborts during startup cancellation", async () => {
    const persistEntered = deferred<void>();
    const releasePersist = deferred<void>();
    let blockedStartingPersist = false;
    const harness = await createHarness({
      probeHealth: vi.fn(async () => ({ healthy: false })),
      persistState: async (_path, status) => {
        if (!blockedStartingPersist && status.processState === "starting") {
          blockedStartingPersist = true;
          persistEntered.resolve(undefined);
          await releasePersist.promise;
        }
      },
    });
    const firstController = new AbortController();
    const first = harness.service.acquireLease({ purpose: "chat_completion" }, { signal: firstController.signal });
    await persistEntered.promise;
    firstController.abort();
    await waitForCondition(() => harness.service.getStatus().leaseDiagnostics?.activeLeaseCount === 0);

    const secondController = new AbortController();
    const second = harness.service.acquireLease({ purpose: "embedding_query" }, { signal: secondController.signal });
    await waitForCondition(() => harness.service.getStatus().leaseDiagnostics?.activeLeaseCount === 1);
    secondController.abort();
    releasePersist.resolve(undefined);

    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    await expect(second).rejects.toMatchObject({ name: "AbortError" });
    await waitForCondition(() => harness.service.getStatus().leaseDiagnostics?.activeLeaseCount === 0);
    expect(harness.spawnProcess).not.toHaveBeenCalled();
    expect(harness.service.getStatus()).toMatchObject({
      desiredState: "stopped",
      processState: "stopped",
      leaseDiagnostics: { activeLeaseCount: 0, ownership: "none" },
    });
    await harness.service.close();
  });

  it("does not let a queued manual start resume after stop wins a cancelled startup", async () => {
    const persistEntered = deferred<void>();
    const releasePersist = deferred<void>();
    let blockedStartingPersist = false;
    const harness = await createHarness({
      probeHealth: vi.fn(async () => ({ healthy: false })),
      persistState: async (_path, status) => {
        if (!blockedStartingPersist && status.processState === "starting") {
          blockedStartingPersist = true;
          persistEntered.resolve(undefined);
          await releasePersist.promise;
        }
      },
    });
    const controller = new AbortController();
    const cancelled = harness.service.acquireLease({ purpose: "chat_completion" }, { signal: controller.signal });
    await persistEntered.promise;
    controller.abort();
    await waitForCondition(() => harness.service.getStatus().leaseDiagnostics?.activeLeaseCount === 0);

    const queuedStart = harness.service.start("manual");
    await waitForCondition(() => harness.service.getStatus().leaseDiagnostics?.persistentDemand.manual === true);
    const stopping = harness.service.stop("manual");
    releasePersist.resolve(undefined);

    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    await expect(queuedStart).rejects.toThrow("superseded by a forced transition");
    await stopping;
    expect(harness.spawnProcess).not.toHaveBeenCalled();
    expect(harness.service.getStatus()).toMatchObject({
      desiredState: "stopped",
      processState: "stopped",
      leaseDiagnostics: {
        activeLeaseCount: 0,
        persistentDemand: { manual: false, api: false, autostart: false },
      },
    });
    await harness.service.close();
  });

  it("handles an asynchronous spawn error when the child has no process identifier", async () => {
    const child = new FakeNoPidChildProcess();
    const onEvent = vi.fn();
    const harness = await createHarness({
      onEvent,
      probeHealth: vi.fn(async () => ({ healthy: false })),
      persistState: async () => undefined,
      spawnProcess: () => {
        setImmediate(() => child.emit("error", new Error("simulated spawn ENOENT")));
        return child as unknown as ChildProcess;
      },
    });

    await expect(harness.service.start("manual")).rejects.toThrow("did not return a process identifier");
    await waitForCondition(() =>
      onEvent.mock.calls.some(
        ([eventType, payload]) =>
          eventType === "llamacpp_spawn_error" &&
          (payload as { message?: string }).message === "simulated spawn ENOENT",
      ),
    );
    expect(harness.service.getStatus()).toMatchObject({
      processState: "error",
      healthy: false,
      pid: undefined,
      lastError: "simulated spawn ENOENT",
      leaseDiagnostics: { ownership: "none" },
    });
    await harness.service.close();
  });

  it("cancels last-release idle shutdown on reacquire and stops only after the new deadline", async () => {
    useLeaseFakeTimers();
    const harness = await createHarness({ idleTimeoutMs: 1_000 });
    const first = await harness.service.acquireLease({ purpose: "chat_completion" });

    await first.release();
    expect(harness.service.getStatus().leaseDiagnostics).toMatchObject({
      state: "idle_pending",
      idleDeadline: "2026-07-13T00:00:01.000Z",
    });
    await vi.advanceTimersByTimeAsync(500);

    const second = await harness.service.acquireLease({ purpose: "embedding" });
    expect(harness.service.getStatus().leaseDiagnostics?.idleDeadline).toBeUndefined();
    await second.release();
    await vi.advanceTimersByTimeAsync(999);
    expect(harness.terminateOwnedProcess).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await waitForCondition(() => harness.service.getStatus().desiredState === "stopped");

    expect(harness.terminateOwnedProcess).toHaveBeenCalledTimes(1);
    expect(harness.service.getStatus()).toMatchObject({ desiredState: "stopped", processState: "stopped" });
    await second.release();
  });

  it("waits for an in-progress idle termination before satisfying a new lease", async () => {
    useLeaseFakeTimers();
    const terminationEntered = deferred<void>();
    const allowTermination = deferred<void>();
    let terminationCount = 0;
    let probeCount = 0;
    const harness = await createHarness({
      idleTimeoutMs: 100,
      probeHealth: vi.fn(async () => {
        probeCount += 1;
        return { healthy: probeCount % 2 === 0 };
      }),
      terminateOwnedProcess: async () => {
        terminationCount += 1;
        if (terminationCount === 1) {
          terminationEntered.resolve(undefined);
          await allowTermination.promise;
        }
      },
    });
    const first = await harness.service.acquireLease({ purpose: "chat_completion" });
    await first.release();
    await vi.advanceTimersByTimeAsync(100);
    await terminationEntered.promise;

    let replacementSettled = false;
    const replacementPromise = harness.service.acquireLease({ purpose: "embedding_query" }).then((lease) => {
      replacementSettled = true;
      return lease;
    });
    await flushAsyncWork();
    expect(replacementSettled).toBe(false);
    expect(harness.spawnProcess).toHaveBeenCalledTimes(1);

    allowTermination.resolve(undefined);
    const replacement = await replacementPromise;
    expect(harness.spawnProcess).toHaveBeenCalledTimes(2);
    expect(harness.service.getStatus()).toMatchObject({
      processState: "running",
      healthy: true,
      leaseDiagnostics: { activeLeaseCount: 1, ownership: "owned" },
    });
    await replacement.release();
    await harness.service.close();
  });

  it("waits for an in-progress manual stop before satisfying a new lease", async () => {
    const terminateEntered = deferred<void>();
    const releaseTermination = deferred<void>();
    let probeCount = 0;
    const harness = await createHarness({
      probeHealth: vi.fn(async () => {
        probeCount += 1;
        return { healthy: probeCount % 2 === 0 };
      }),
      terminateOwnedProcess: async () => {
        terminateEntered.resolve(undefined);
        await releaseTermination.promise;
      },
    });
    await harness.service.start("manual");

    const stopping = harness.service.stop("manual");
    await terminateEntered.promise;
    const acquisition = harness.service.acquireLease({ purpose: "embedding_query" });
    let acquisitionSettled = false;
    void acquisition.then(
      () => {
        acquisitionSettled = true;
      },
      () => {
        acquisitionSettled = true;
      },
    );
    await flushAsyncWork();
    expect(acquisitionSettled).toBe(false);

    releaseTermination.resolve(undefined);
    await stopping;
    const lease = await acquisition;
    expect(harness.spawnProcess).toHaveBeenCalledTimes(2);
    expect(harness.service.getStatus()).toMatchObject({
      processState: "running",
      healthy: true,
      leaseDiagnostics: { activeLeaseCount: 1, ownership: "owned" },
    });
    await lease.release();
    await harness.service.close();
  });

  it("retains owned error state when process-tree termination cannot be confirmed", async () => {
    let failTermination = true;
    const harness = await createHarness({
      terminateOwnedProcess: async (process) => {
        if (failTermination) {
          process.emit("exit", null, "SIGTERM");
          throw new Error("process tree still alive");
        }
      },
    });
    await harness.service.start("manual");

    await expect(harness.service.close()).rejects.toThrow("process tree still alive");
    expect(harness.service.getStatus()).toMatchObject({
      processState: "error",
      healthy: false,
      pid: harness.children[0]!.pid,
      lastError: "Failed to terminate owned llama.cpp process tree: process tree still alive",
      leaseDiagnostics: { ownership: "owned" },
    });

    failTermination = false;
    await harness.service.close();
    expect(harness.terminateOwnedProcess).toHaveBeenCalledTimes(2);
  });

  it("never terminates an externally healthy process when lease-only demand ends", async () => {
    useLeaseFakeTimers();
    const harness = await createHarness({
      managementMode: "external",
      idleTimeoutMs: 100,
      probeHealth: vi.fn(async () => ({ healthy: true, activeModelId: "external-model" })),
    });

    const lease = await harness.service.acquireLease({ purpose: "chat_completion" });
    expect(harness.service.getStatus().leaseDiagnostics?.ownership).toBe("external");
    await lease.release();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(harness.spawnProcess).not.toHaveBeenCalled();
    expect(harness.terminateOwnedProcess).not.toHaveBeenCalled();
    expect(harness.service.getStatus()).toMatchObject({
      desiredState: "stopped",
      processState: "running",
      healthy: true,
      leaseDiagnostics: { state: "idle", ownership: "external" },
    });
    await harness.service.close();
  });

  it("uses an externally healthy endpoint without requiring a local model path", async () => {
    const harness = await createHarness({
      managementMode: "external",
      withoutModelPath: true,
      probeHealth: vi.fn(async () => ({ healthy: true, activeModelId: "external-model" })),
    });

    const lease = await harness.service.acquireLease({ purpose: "chat_completion" });

    expect(harness.spawnProcess).not.toHaveBeenCalled();
    expect(harness.service.getStatus().leaseDiagnostics?.ownership).toBe("external");
    await lease.release();
    await harness.service.close();
  });

  it("re-probes a changed endpoint before restoring idle external-owner truth", async () => {
    let probeCount = 0;
    const probeHealth = vi.fn(async () => {
      probeCount += 1;
      return probeCount <= 2 ? { healthy: true, activeModelId: "old-external-model" } : { healthy: false };
    });
    const harness = await createHarness({ managementMode: "external", probeHealth });
    const lease = await harness.service.acquireLease({ purpose: "chat_completion" });
    await lease.release();
    const lifecycle = harness.service.getLifecycleSnapshot();

    await harness.service.stop("settings_update");
    const changedConfig = structuredClone(harness.config);
    changedConfig.server.baseUrl = "http://127.0.0.1:8081/v1";
    harness.service.updateConfig(changedConfig);
    const restored = await harness.service.restoreLifecycleSnapshot(lifecycle);

    expect(probeHealth).toHaveBeenCalledTimes(3);
    expect(restored).toMatchObject({
      baseUrl: "http://127.0.0.1:8081/v1",
      healthy: false,
      activeModelId: undefined,
      processState: "stopped",
      leaseDiagnostics: { ownership: "none", state: "idle" },
    });
    await harness.service.close();
  });

  it("keeps API demand persistent after lease release and distinguishes all persistent sources", async () => {
    useLeaseFakeTimers();
    const owned = await createHarness({ idleTimeoutMs: 100 });
    await owned.service.start("api");
    const lease = await owned.service.acquireLease({ purpose: "chat_completion" });
    await lease.release();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(owned.terminateOwnedProcess).not.toHaveBeenCalled();
    expect(owned.service.getStatus().leaseDiagnostics?.persistentDemand.api).toBe(true);
    await owned.service.stop("api");
    expect(owned.terminateOwnedProcess).toHaveBeenCalledTimes(1);

    const external = await createHarness({
      managementMode: "external",
      probeHealth: vi.fn(async () => ({ healthy: true })),
    });
    await external.service.start("manual");
    await external.service.start("api");
    await external.service.start("config_autostart");
    expect(external.service.getStatus().leaseDiagnostics?.persistentDemand).toEqual({
      manual: true,
      api: true,
      autostart: true,
    });
    await external.service.stop("manual");
  });

  it("does not restore manual or API demand into a disabled runtime", async () => {
    const harness = await createHarness({
      managementMode: "external",
      probeHealth: vi.fn(async () => ({ healthy: true })),
    });
    await harness.service.start("manual");
    await harness.service.start("api");
    const lifecycle = harness.service.getLifecycleSnapshot();
    await harness.service.stop("settings_update");
    harness.service.updateConfig({ ...harness.config, enabled: false });

    const restored = await harness.service.restoreLifecycleSnapshot(lifecycle);

    expect(restored).toMatchObject({
      enabled: false,
      desiredState: "stopped",
      leaseDiagnostics: {
        state: "closed",
        persistentDemand: { manual: false, api: false, autostart: false },
      },
    });
    await harness.service.close();
  });

  it("does not convert a rollback start into persistent demand", async () => {
    useLeaseFakeTimers();
    const harness = await createHarness({ idleTimeoutMs: 100 });

    await harness.service.start("rollback");

    expect(harness.service.getStatus().leaseDiagnostics).toMatchObject({
      state: "idle_pending",
      persistentDemand: { manual: false, api: false, autostart: false },
    });
    await vi.advanceTimersByTimeAsync(100);
    await waitForCondition(() => harness.service.getStatus().desiredState === "stopped");
    expect(harness.terminateOwnedProcess).toHaveBeenCalledTimes(1);
    await harness.service.close();
  });

  it("preserves active leases across an owned-process crash and budgeted restart", async () => {
    useLeaseFakeTimers();
    let probeCount = 0;
    const harness = await createHarness({
      restartBackoffMs: 200,
      probeHealth: vi.fn(async () => {
        probeCount += 1;
        return probeCount === 1 || probeCount === 3 ? { healthy: false } : { healthy: true };
      }),
    });
    const lease = await harness.service.acquireLease({ purpose: "chat_completion" });
    const firstProcess = harness.children[0]!;

    firstProcess.emit("exit", 17, null);
    expect(harness.service.getStatus().leaseDiagnostics).toMatchObject({
      activeLeaseCount: 1,
      ownership: "owned",
      evidence: { lastRestart: { outcome: "scheduled" } },
    });
    await vi.advanceTimersByTimeAsync(200);
    await waitForCondition(() => harness.spawnProcess.mock.calls.length === 2);
    await waitForCondition(
      () => harness.service.getStatus().leaseDiagnostics?.evidence.lastRestart?.outcome === "ready",
    );

    expect(harness.service.getStatus()).toMatchObject({
      processState: "running",
      healthy: true,
      leaseDiagnostics: {
        activeLeaseCount: 1,
        ownership: "owned",
        evidence: { lastRestart: { outcome: "ready" } },
      },
    });
    await lease.release();
    await harness.service.close();
  });

  it("refuses a crash restart when the pre-start check rejects, and reports the failed restart", async () => {
    useLeaseFakeTimers();
    let probeCount = 0;
    const beforeOwnedStart = vi
      .fn<NonNullable<LlamaCppRuntimeServiceHooks["beforeOwnedStart"]>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new Error("The model file does not match its pinned sha256, so it was refused."));
    const onEvent = vi.fn();
    const harness = await createHarness({
      restartBackoffMs: 200,
      beforeOwnedStart,
      onEvent,
      probeHealth: vi.fn(async () => {
        probeCount += 1;
        return probeCount === 1 || probeCount === 3 ? { healthy: false } : { healthy: true };
      }),
    });
    const lease = await harness.service.acquireLease({ purpose: "chat_completion" });
    expect(beforeOwnedStart).toHaveBeenCalledWith("lease");

    harness.children[0]!.emit("exit", 17, null);
    await vi.advanceTimersByTimeAsync(200);
    // A failed restart is rescheduled at once, so wait on the reported event rather than lastRestart.
    await waitForCondition(() => onEvent.mock.calls.some(([eventType]) => eventType === "llamacpp_restart_failed"));

    expect(beforeOwnedStart).toHaveBeenLastCalledWith("restart");
    expect(harness.spawnProcess).toHaveBeenCalledTimes(1);
    expect(harness.service.getStatus()).toMatchObject({ processState: "error", healthy: false });
    expect(onEvent).toHaveBeenCalledWith(
      "llamacpp_restart_failed",
      expect.objectContaining({ exhausted: false, message: expect.stringMatching(/sha256/) }),
    );
    await lease.release();
    await harness.service.close();
  });

  it("controlled-restarts an alive but unhealthy owned process", async () => {
    let probeCount = 0;
    const harness = await createHarness({
      probeHealth: vi.fn(async () => {
        probeCount += 1;
        return probeCount === 2 || probeCount === 5 ? { healthy: true } : { healthy: false };
      }),
    });
    await harness.service.start("api");

    await harness.service.start("api");

    expect(harness.terminateOwnedProcess).toHaveBeenCalledTimes(1);
    expect(harness.spawnProcess).toHaveBeenCalledTimes(2);
    expect(harness.service.getStatus()).toMatchObject({ processState: "running", healthy: true });
    await harness.service.stop("api");
  });

  it("makes restart-budget exhaustion terminal and visible", async () => {
    useLeaseFakeTimers();
    let probeCount = 0;
    let replacementProbeCount = 0;
    let replacementIdentity = false;
    const harness = await createHarness({
      maxRestarts: 1,
      restartBackoffMs: 100,
      probeHealth: vi.fn(async () => {
        if (replacementIdentity) {
          replacementProbeCount += 1;
          return { healthy: replacementProbeCount % 2 === 0 };
        }
        probeCount += 1;
        return { healthy: probeCount % 2 === 0 };
      }),
    });
    const lease = await harness.service.acquireLease({ purpose: "chat_completion" });
    harness.children[0]!.emit("exit", 19, null);

    await vi.advanceTimersByTimeAsync(100);
    await waitForCondition(
      () => harness.service.getStatus().leaseDiagnostics?.evidence.lastRestart?.outcome === "exhausted",
    );
    expect(harness.service.getStatus().leaseDiagnostics?.evidence.lastRestart?.outcome).toBe("exhausted");
    expect(harness.service.getStatus()).toMatchObject({
      processState: "error",
      lastError: "llama.cpp restart budget exhausted",
      leaseDiagnostics: { evidence: { lastRestart: { outcome: "exhausted" } } },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.spawnProcess).toHaveBeenCalledTimes(1);
    expect(harness.terminateOwnedProcess).toHaveBeenCalledTimes(1);
    await lease.release();

    replacementIdentity = true;
    const changedConfig = structuredClone(harness.config);
    changedConfig.server.baseUrl = "http://127.0.0.1:8081/v1";
    changedConfig.launch.alias = "replacement-model";
    harness.service.updateConfig(changedConfig);
    expect(harness.service.getStatus()).toMatchObject({
      processState: "stopped",
      activeModelId: undefined,
      lastError: undefined,
      leaseDiagnostics: { ownership: "none", evidence: {} },
    });

    const replacementLease = await harness.service.acquireLease({ purpose: "chat_completion" });
    expect(harness.spawnProcess).toHaveBeenCalledTimes(2);
    expect(harness.service.getStatus()).toMatchObject({
      processState: "running",
      healthy: true,
      activeModelId: "replacement-model",
      leaseDiagnostics: { ownership: "owned", activeLeaseCount: 1 },
    });
    await replacementLease.release();
    await harness.service.close();
  });

  it("exhausts crash restarts when the configured model disappears before respawn", async () => {
    useLeaseFakeTimers();
    let probeCount = 0;
    const harness = await createHarness({
      maxRestarts: 2,
      restartBackoffMs: 100,
      probeHealth: vi.fn(async () => {
        probeCount += 1;
        return { healthy: probeCount === 2 };
      }),
      persistState: async () => undefined,
    });
    const lease = await harness.service.acquireLease({ purpose: "chat_completion" });
    await fs.rm(harness.config.launch.modelPath!);

    harness.children[0]!.emit("exit", 19, null);
    await vi.advanceTimersByTimeAsync(100);
    await waitForCondition(
      () =>
        harness.terminateOwnedProcess.mock.calls.length === 1 &&
        harness.service.getStatus().leaseDiagnostics?.evidence.lastRestart?.outcome === "scheduled",
    );
    await vi.advanceTimersByTimeAsync(100);
    await waitForCondition(
      () => harness.service.getStatus().leaseDiagnostics?.evidence.lastRestart?.outcome === "exhausted",
    );
    expect(harness.service.getStatus()).toMatchObject({
      processState: "error",
      lastError: "llama.cpp restart budget exhausted",
      leaseDiagnostics: { evidence: { lastRestart: { outcome: "exhausted" } } },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.spawnProcess).toHaveBeenCalledTimes(1);

    await lease.release();
    await harness.service.close();
  });

  it("cancels a queued crash restart when the last lease releases", async () => {
    useLeaseFakeTimers();
    let probeCount = 0;
    const harness = await createHarness({
      idleTimeoutMs: 100,
      restartBackoffMs: 500,
      probeHealth: vi.fn(async () => {
        probeCount += 1;
        return { healthy: probeCount === 2 };
      }),
    });
    const lease = await harness.service.acquireLease({ purpose: "chat_completion" });
    harness.children[0]!.emit("exit", 23, null);
    expect(harness.service.getStatus().leaseDiagnostics?.evidence.lastRestart?.outcome).toBe("scheduled");

    await lease.release();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(harness.spawnProcess).toHaveBeenCalledTimes(1);
    expect(harness.service.getStatus().leaseDiagnostics?.activeLeaseCount).toBe(0);
    await harness.service.close();
  });

  it("discards an old endpoint probe that resolves after an identity change", async () => {
    const oldProbe = deferred<{ healthy: boolean; activeModelId?: string }>();
    let probeCount = 0;
    const harness = await createHarness({
      probeHealth: vi.fn(async () => {
        probeCount += 1;
        return probeCount === 1 ? oldProbe.promise : { healthy: true, activeModelId: "new-model" };
      }),
    });
    const staleRefresh = harness.service.refresh();
    await waitForCondition(() => probeCount === 1);

    const changedConfig = structuredClone(harness.config);
    changedConfig.server.baseUrl = "http://127.0.0.1:9090/v1";
    changedConfig.launch.alias = "new-alias";
    harness.service.updateConfig(changedConfig);
    await expect(harness.service.refresh()).resolves.toMatchObject({
      baseUrl: "http://127.0.0.1:9090/v1",
      healthy: true,
      activeModelId: "new-model",
    });

    oldProbe.resolve({ healthy: true, activeModelId: "old-model" });
    await staleRefresh;
    expect(harness.service.getStatus()).toMatchObject({
      baseUrl: "http://127.0.0.1:9090/v1",
      healthy: true,
      activeModelId: "new-model",
    });
    await harness.service.close();
  });

  it("discards an owned-process probe that resolves after the process exits", async () => {
    useLeaseFakeTimers();
    const delayedProbe = deferred<{ healthy: boolean; activeModelId?: string }>();
    let probeCount = 0;
    const harness = await createHarness({
      probeHealth: vi.fn(async () => {
        probeCount += 1;
        if (probeCount === 1) {
          return { healthy: false };
        }
        if (probeCount === 2) {
          return { healthy: true, activeModelId: "owned-model" };
        }
        return delayedProbe.promise;
      }),
    });
    const lease = await harness.service.acquireLease({ purpose: "chat_completion" });
    const staleRefresh = harness.service.refresh();
    await waitForCondition(() => probeCount === 3);

    harness.children[0]!.emit("exit", 37, null);
    delayedProbe.resolve({ healthy: true, activeModelId: "stale-owned-model" });
    await staleRefresh;

    expect(harness.service.getStatus()).toMatchObject({
      processState: "error",
      healthy: false,
      activeModelId: undefined,
      lastError: "llama.cpp server exited unexpectedly (code=37, signal=null)",
      leaseDiagnostics: { ownership: "owned", evidence: { lastRestart: { outcome: "scheduled" } } },
    });
    await lease.release();
    await harness.service.close();
  });

  it("does not restore identity-scoped evidence from a mismatched cold cache", async () => {
    const harness = await createHarness({
      probeHealth: vi.fn(async () => ({ healthy: true, activeModelId: "current-model" })),
    });
    const statePath = path.join(harness.rootDir, "data", "llamacpp-runtime-state.json");
    await fs.mkdir(path.dirname(statePath), { recursive: true });
    await fs.writeFile(
      statePath,
      JSON.stringify({
        runtimeIdentityFingerprint: "old-runtime-identity",
        desiredState: "running",
        processState: "error",
        healthy: false,
        activeModelId: "old-model",
        command: "old-llama-server",
        commandSource: "explicit",
        lastError: "old identity failure",
        updatedAt: "2026-07-12T00:00:00.000Z",
      }),
      "utf8",
    );

    await harness.service.init();
    expect(harness.service.getStatus()).toMatchObject({
      processState: "running",
      healthy: true,
      activeModelId: "current-model",
      command: undefined,
      commandSource: "missing",
      lastError: undefined,
    });
    await harness.service.close();
  });

  it("joins concurrent close callers and fences a delayed init probe", async () => {
    const initProbe = deferred<{ healthy: boolean; activeModelId?: string }>();
    const probeHealth = vi.fn(() => initProbe.promise);
    const harness = await createHarness({ probeHealth });
    const initialization = harness.service.init();
    await waitForCondition(() => probeHealth.mock.calls.length === 1);

    const firstClose = harness.service.close();
    const secondClose = harness.service.close();
    expect(secondClose).toBe(firstClose);
    let closeSettled = false;
    void secondClose.then(() => {
      closeSettled = true;
    });
    await flushAsyncWork();
    expect(closeSettled).toBe(false);

    initProbe.resolve({ healthy: true, activeModelId: "stale-after-close" });
    await Promise.all([initialization, firstClose, secondClose]);
    expect(harness.service.getStatus()).toMatchObject({
      desiredState: "stopped",
      processState: "stopped",
      healthy: false,
      activeModelId: undefined,
      leaseDiagnostics: { state: "closed", ownership: "none" },
    });
  });

  it("joins concurrent close callers while owned termination is in progress", async () => {
    const terminationEntered = deferred<void>();
    const releaseTermination = deferred<void>();
    const harness = await createHarness({
      terminateOwnedProcess: async () => {
        terminationEntered.resolve(undefined);
        await releaseTermination.promise;
      },
    });
    await harness.service.start("manual");

    const firstClose = harness.service.close();
    await terminationEntered.promise;
    const secondClose = harness.service.close();
    expect(secondClose).toBe(firstClose);
    let secondSettled = false;
    void secondClose.then(() => {
      secondSettled = true;
    });
    await flushAsyncWork();
    expect(secondSettled).toBe(false);

    releaseTermination.resolve(undefined);
    await Promise.all([firstClose, secondClose]);
    expect(harness.terminateOwnedProcess).toHaveBeenCalledTimes(1);
    expect(harness.service.getStatus()).toMatchObject({
      processState: "stopped",
      healthy: false,
      pid: undefined,
      leaseDiagnostics: { state: "closed", ownership: "none" },
    });
  });

  it("catches best-effort persistence failures from process-exit callbacks", async () => {
    let rejectWrites = false;
    const onEvent = vi.fn();
    const harness = await createHarness({
      onEvent,
      persistState: async () => {
        if (rejectWrites) {
          throw new Error("state disk unavailable");
        }
      },
    });
    const lease = await harness.service.acquireLease({ purpose: "chat_completion" });
    rejectWrites = true;
    harness.children[0]!.emit("exit", 31, null);

    await waitForCondition(() =>
      onEvent.mock.calls.some(
        ([eventType, payload]) =>
          eventType === "llamacpp_state_persist_failed" &&
          (payload as { context?: string }).context === "unexpected_exit",
      ),
    );
    await lease.release();
    rejectWrites = false;
    await harness.service.close();
  });

  it("settles leases on close but rejects disabled-config transitions while a lease is active", async () => {
    useLeaseFakeTimers();
    const closing = await createHarness({ idleTimeoutMs: 1_000 });
    const first = await closing.service.acquireLease({ purpose: "chat_completion" });
    await first.release();
    const active = await closing.service.acquireLease({ purpose: "embedding" });
    await closing.service.close();

    expect(closing.service.getStatus().leaseDiagnostics).toMatchObject({
      state: "closed",
      activeLeaseCount: 0,
      idleDeadline: undefined,
      evidence: { lastLease: { action: "settled", purpose: "embedding" } },
    });
    expect(closing.terminateOwnedProcess).toHaveBeenCalledTimes(1);
    await active.release();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(closing.terminateOwnedProcess).toHaveBeenCalledTimes(1);
    await expect(closing.service.acquireLease({ purpose: "chat_completion" })).rejects.toThrow("closed");

    const disabling = await createHarness();
    const disabledLease = await disabling.service.acquireLease({ purpose: "chat_completion" });
    expect(() => disabling.service.updateConfig({ ...disabling.config, enabled: false })).toThrow("active lease");
    expect(disabling.service.getStatus().leaseDiagnostics).toMatchObject({ state: "active", activeLeaseCount: 1 });
    await expect(disabling.service.stop("disabled")).rejects.toThrow("active lease");
    await disabledLease.release();
    disabling.service.updateConfig({ ...disabling.config, enabled: false });
    await disabling.service.stop("disabled");
    expect(disabling.terminateOwnedProcess).toHaveBeenCalledTimes(1);
    await disabledLease.release();
  });

  it("bounds and sanitizes purpose diagnostics without exposing commands", async () => {
    const harness = await createHarness({
      managementMode: "external",
      probeHealth: vi.fn(async () => ({ healthy: true })),
    });
    await expect(harness.service.acquireLease({ purpose: "--api-key super-secret" })).rejects.toThrow(
      "diagnostic label",
    );
    const leases = await Promise.all(
      Array.from({ length: 10 }, (_unused, index) => harness.service.acquireLease({ purpose: `consumer_${index}` })),
    );
    const diagnostics = harness.service.getStatus().leaseDiagnostics!;

    expect(diagnostics.activeLeaseCount).toBe(10);
    expect(diagnostics.purposes).toHaveLength(8);
    expect(JSON.stringify(diagnostics)).not.toContain("super-secret");
    expect(JSON.stringify(diagnostics)).not.toContain(process.execPath);
    await Promise.all(leases.map((lease) => lease.release()));
    await harness.service.close();
  });

  it("snapshots and restores exact persistent demand while preserving leases", async () => {
    const harness = await createHarness({
      managementMode: "external",
      probeHealth: vi.fn(async () => ({ healthy: true })),
    });
    await harness.service.start("manual");
    await harness.service.start("api");
    await harness.service.start("config_autostart");
    const lease = await harness.service.acquireLease({ purpose: "chat_completion" });
    const snapshot = harness.service.getLifecycleSnapshot();
    const changedConfig = {
      ...harness.config,
      server: { ...harness.config.server, baseUrl: "http://127.0.0.1:9090/v1" },
    };

    expect(snapshot.persistentDemand).toEqual({ manual: true, api: true, autostart: true });
    expect(harness.service.assessConfigTransition(changedConfig)).toEqual({
      allowed: false,
      identityChanged: true,
      activeLeaseCount: 1,
      reason: "active_leases",
    });
    expect(() => harness.service.assertCanApplyConfig(changedConfig)).toThrow("active lease");

    await harness.service.restoreLifecycleSnapshot(snapshot);
    expect(harness.service.getStatus().leaseDiagnostics).toMatchObject({
      activeLeaseCount: 1,
      persistentDemand: snapshot.persistentDemand,
    });
    await lease.release();
    await harness.service.stop("manual");
    await harness.service.restoreLifecycleSnapshot(snapshot);
    expect(harness.service.getStatus().leaseDiagnostics?.persistentDemand).toEqual(snapshot.persistentDemand);
    await harness.service.close();
  });
});

interface Harness {
  service: LlamaCppRuntimeService;
  config: LlamaCppConfig;
  rootDir: string;
  spawnProcess: ReturnType<typeof vi.fn<LlamaCppRuntimeServiceHooks["spawnProcess"]>>;
  terminateOwnedProcess: ReturnType<typeof vi.fn<NonNullable<LlamaCppRuntimeServiceHooks["terminateOwnedProcess"]>>>;
  children: FakeChildProcess[];
}

async function createHarness(
  input: {
    idleTimeoutMs?: number;
    restartBackoffMs?: number;
    maxRestarts?: number;
    withoutModelPath?: boolean;
    prepareQwenHost?: LlamaCppRuntimeServiceHooks["prepareQwenHost"];
    managementMode?: "external" | "managed";
    spawnProcess?: NonNullable<LlamaCppRuntimeServiceHooks["spawnProcess"]>;
    probeHealth?: NonNullable<LlamaCppRuntimeServiceHooks["probeHealth"]>;
    terminateOwnedProcess?: NonNullable<LlamaCppRuntimeServiceHooks["terminateOwnedProcess"]>;
    persistState?: NonNullable<LlamaCppRuntimeServiceHooks["persistState"]>;
    beforeOwnedStart?: NonNullable<LlamaCppRuntimeServiceHooks["beforeOwnedStart"]>;
    onEvent?: (eventType: string, payload: Record<string, unknown>) => void;
  } = {},
): Promise<Harness> {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "llamacpp-lease-"));
  tempDirs.push(rootDir);
  const modelPath = path.join(rootDir, "models", "model.gguf");
  await fs.mkdir(path.dirname(modelPath), { recursive: true });
  await fs.writeFile(modelPath, "model", "utf8");
  const config = createConfig(
    input.withoutModelPath ? undefined : modelPath,
    input.restartBackoffMs,
    input.maxRestarts,
    input.managementMode,
  );
  let defaultProbeCount = 0;
  const probeHealth =
    input.probeHealth ??
    vi.fn(async () => {
      defaultProbeCount += 1;
      return { healthy: defaultProbeCount > 1, activeModelId: "owned-model" };
    });
  const children: FakeChildProcess[] = [];
  const spawnProcess = vi.fn<LlamaCppRuntimeServiceHooks["spawnProcess"]>(
    input.spawnProcess ??
      (() => {
        const child = new FakeChildProcess(20_000 + children.length);
        children.push(child);
        return child as unknown as ChildProcess;
      }),
  );
  const terminateOwnedProcess = vi.fn<NonNullable<LlamaCppRuntimeServiceHooks["terminateOwnedProcess"]>>(
    input.terminateOwnedProcess ?? (async () => undefined),
  );
  const service = new LlamaCppRuntimeService({
    rootDir,
    config,
    leaseIdleTimeoutMs: input.idleTimeoutMs,
    onEvent: input.onEvent,
    runtimeHooks: {
      probeHealth,
      prepareQwenHost: input.prepareQwenHost,
      spawnProcess,
      terminateOwnedProcess,
      ...(input.persistState ? { persistState: input.persistState } : {}),
      ...(input.beforeOwnedStart ? { beforeOwnedStart: input.beforeOwnedStart } : {}),
    },
  });
  return { service, config, rootDir, spawnProcess, terminateOwnedProcess, children };
}

function createConfig(
  modelPath: string | undefined,
  restartBackoffMs = 100,
  maxRestarts = 4,
  managementMode: "external" | "managed" = "managed",
): LlamaCppConfig {
  return {
    enabled: true,
    autoStart: false,
    managementMode,
    server: {
      baseUrl: "http://127.0.0.1:8080/v1",
      command: process.execPath,
      extraArgs: [],
      healthPath: "/health",
      modelsPath: "/v1/models",
      startTimeoutMs: 2_000,
      requestTimeoutMs: 1_000,
      restartBudget: {
        windowMs: 60_000,
        maxRestarts,
        backoffMs: restartBackoffMs,
      },
    },
    launch: {
      alias: "lease-model",
      modelPath,
    },
  };
}

class FakeChildProcess extends EventEmitter {
  public readonly stdout = null;
  public readonly stderr = null;

  public constructor(public readonly pid: number) {
    super();
  }
}

class FakeNoPidChildProcess extends EventEmitter {
  public readonly pid = undefined;
  public readonly stdout = null;
  public readonly stderr = null;
  public readonly kill = vi.fn(() => false);
}

function useLeaseFakeTimers(): void {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date("2026-07-13T00:00:00.000Z"));
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

async function waitForCondition(predicate: () => boolean): Promise<void> {
  const deadline = process.hrtime.bigint() + 5_000_000_000n;
  while (process.hrtime.bigint() < deadline) {
    if (predicate()) {
      return;
    }
    await flushAsyncWork();
  }
  throw new Error("Timed out waiting for llama.cpp lease test condition.");
}

async function flushAsyncWork(): Promise<void> {
  await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
}
