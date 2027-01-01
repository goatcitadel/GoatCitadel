import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { warmQwenCache } from "./qwen-cache-warmup.js";
import { fileDigest, fingerprint, prepareQwenFiles } from "./qwen-bootstrap.js";
import { QwenPreflight } from "./qwen-preflight.js";
import { qwenBridge, reserveBackendPort } from "./qwen-loopback.js";

// This is an optional accelerator for the tested Windows Vulkan build only.
// New server ABIs, other models, and machines lacking headroom keep auto fit.
const supported = new Map([
  ["llama-server.exe", "92ad4c777e41ce943418e77f83fe670223659e4648e24ef5ad6b67e209fa88e2"],
  ["llama-server-impl.dll", "fd9dc82cc5bae02dd756398a2f3d8420f1cddab8cdc81bf81aba3f664e5c9484"],
  ["llama.dll", "49acfc7d7429a4b9d2327abe7fe88efb517a643c854e83f99f67d0fb0c35ff95"],
  ["llama-common.dll", "5a2934f8255b879443e3971c5b4c16625c15a58b4b979d04442efe8390038201"],
]);
async function freeGpuMiB(signal: AbortSignal) {
  const { stdout } = await promisify(execFile)(
    path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "nvidia-smi.exe"),
    ["--query-gpu=memory.free", "--format=csv,noheader,nounits"],
    { windowsHide: true, timeout: 1500, maxBuffer: 1024, signal },
  );
  return /^\d+$/.test(stdout.trim()) ? Number(stdout) : undefined;
}

// On the pinned two-shard build the Q8 output matrix occupies 515.31 MiB.
// Credit only 400 MiB back to the GPU budget and reserve its full size in RAM.
const gpuOutputMinMiB = 6100;
const cpuOutputMinMiB = gpuOutputMinMiB - 400;
const baseRamMiB = 22 * 1024;

export async function checkQwenMemory(
  signal: AbortSignal,
  gpu = freeGpuMiB,
  ram = () => Math.floor(os.freemem() / 1024 ** 2),
  pause = () => sleep(120, undefined, { signal }),
) {
  const sample = async () => {
    signal.throwIfAborted();
    const gpuMiB = await gpu(signal);
    return { ramMiB: ram(), gpuMiB };
  };
  const first = await sample();
  const borderline =
    first.gpuMiB !== undefined &&
    first.gpuMiB >= cpuOutputMinMiB &&
    first.ramMiB >= 21 * 1024 &&
    (first.gpuMiB < gpuOutputMinMiB || first.ramMiB < baseRamMiB);
  if (borderline) await pause();
  const last = borderline ? await sample() : first;
  const outputDevice = last.gpuMiB !== undefined && last.gpuMiB < gpuOutputMinMiB ? "cpu" : "gpu";
  const requiredRamMiB = baseRamMiB + (outputDevice === "cpu" ? 516 : 0);
  let reason: string | undefined;
  if (last.gpuMiB === undefined || !Number.isSafeInteger(last.gpuMiB)) reason = "gpu_probe";
  else if (last.gpuMiB < cpuOutputMinMiB) reason = "gpu_memory";
  else if (last.ramMiB < requiredRamMiB) reason = "system_memory";
  return { reason, first, last, retried: borderline, outputDevice, requiredRamMiB } as const;
}

export function qwenPreloadPlan(args: readonly string[], root: string, outputDevice: "gpu" | "cpu") {
  const flags = args.slice();
  const set = (name: string, expected: string, value: string) => {
    const index = flags.indexOf(name);
    if (index < 0 || index !== flags.lastIndexOf(name) || flags[index + 1] !== expected) {
      throw new Error("Unsupported Qwen preload flags");
    }
    flags[index + 1] = value;
  };
  set("-fit", "on", "off");
  set("-ngl", "auto", "all");
  // Reduce batch contention without changing the decode pool, context or microbatch.
  set("-tb", "16", "8");
  if (outputDevice === "cpu") {
    set("-ot", "per_layer_token_embd=CPU", "per_layer_token_embd=CPU,^output[.]weight$=CPU");
  }
  // Each placement has its own page profile and slot. Switching back must
  // neither invalidate the GPU cache nor reuse state from another placement.
  // Checkpoint spacing affects live history, not weight layout or the short
  // startup prefix. Preserve the previous v3 identity across this one change.
  const cacheFlags = flags.slice();
  const spacing = flags.indexOf("--checkpoint-min-step");
  if (spacing >= 0 && flags[spacing + 1] === "2048") cacheFlags[spacing + 1] = "8192";
  return { flags, cacheFlags, dir: outputDevice === "cpu" ? path.join(root, "cpu-output") : root };
}

async function identity(file: string, bytes?: number) {
  const stat = await fs.lstat(file, { bigint: true });
  if (!stat.isFile() || (bytes && stat.size !== BigInt(bytes))) throw new Error("Unsupported Qwen file");
  return [file, stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].map(String);
}

export async function prepareQwenHost(
  command: string,
  args: string[],
  signal: AbortSignal,
  skipped: (detail: Record<string, unknown>) => void = () => {},
) {
  const skip = (reason: string, detail?: Record<string, unknown>) => {
    skipped({ ...detail, reason });
    return undefined;
  };
  if (process.platform !== "win32" || process.arch !== "x64" || !process.env.LOCALAPPDATA) return skip("platform");
  const ramMiB = Math.floor(os.freemem() / 1024 ** 2);
  if (ramMiB < 21 * 1024) return skip("system_memory", { ramMiB });
  const host = fileURLToPath(new URL("../../native/goat-qwen-host.exe", import.meta.url));
  const model = args[1];
  const portIndex = args.indexOf("--port") + 1;
  if (
    !model ||
    !path.isAbsolute(model) ||
    args[3] !== "127.0.0.1" ||
    !portIndex ||
    path.basename(model) !== "Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf" ||
    !path.isAbsolute(command) ||
    path.basename(command).toLowerCase() !== "llama-server.exe"
  )
    return skip("launch_config");
  const root = path.join(process.env.LOCALAPPDATA, "GoatCitadel-Qwen");
  if ([model, command, root].some((file) => !/^[a-z]:[\\/][ -~]+$/i.test(file))) return skip("path");
  const bin = path.dirname(command);
  const checks = new QwenPreflight(signal);
  const { timings } = checks;
  const [shards, verified, memory] = await checks.parallel([
    checks.check("identity", (attempt) =>
      Promise.all([
        identity(model, 23664328800),
        identity(model.replace(/00001-of-00002\.gguf$/, "00002-of-00002.gguf"), 11520258240),
        fileDigest(host, 1024 * 1024, attempt),
        identity(path.join(bin, "ggml-vulkan.dll")),
        identity(path.join(bin, "ggml-base.dll")),
      ]),
    ),
    checks.check("binaries", (attempt) =>
      Promise.all(
        [...supported].map(
          async ([file, digest]) => (await fileDigest(path.join(bin, file), 64 * 1024 * 1024, attempt)) === digest,
        ),
      ),
    ),
    checks.check("memoryProbe", checkQwenMemory),
  ]);
  signal.throwIfAborted();
  if (!verified.every(Boolean)) return skip("binary_mismatch");
  if (memory.reason) return skip(memory.reason, memory);
  const { flags, cacheFlags, dir } = qwenPreloadPlan(args, root, memory.outputDevice);
  const safeDirectory = await checks.check("cacheDirectory", async (attempt) => {
    for (const folder of new Set([root, dir])) {
      attempt.throwIfAborted();
      await fs.mkdir(folder, { recursive: true, mode: 0o700 });
      attempt.throwIfAborted();
      if (!(await fs.lstat(folder)).isDirectory()) return false;
    }
    return true;
  });
  if (!safeDirectory) return skip("cache_directory");
  // v3 includes initialization pages alongside warm-up pages.
  const files = await checks.check("cacheIndex", (attempt) =>
    prepareQwenFiles(dir, fingerprint([3, shards, cacheFlags, [...supported]]), attempt),
  );
  const backend = await checks.check("backendPort", reserveBackendPort);
  const token = randomUUID();
  const base = "http://127.0.0.1:" + backend;
  const bridge = await checks.check(
    "bridge",
    (attempt) => qwenBridge(Number(args[portIndex]), backend, token, attempt),
    (lateBridge) => lateBridge.close(),
  );
  flags[portIndex] = String(backend);
  let closed = false;
  function close() {
    if (!closed) {
      closed = true;
      bridge.close();
    }
  }
  signal.addEventListener("abort", close, { once: true });
  if (signal.aborted) {
    close();
    signal.throwIfAborted();
  }
  return {
    timings,
    memory,
    host,
    token,
    close,
    args: [
      command,
      files.mapPath,
      files.seed ? "profile" : "preload",
      ...flags,
      "--no-webui",
      "--slot-save-path",
      dir + path.sep,
    ],
    async initialize(child: ChildProcess, timeout: number, alias: string, spawnAt: number) {
      const elapsed = () => Math.round(performance.now() - spawnAt);
      // Milestones are relative to spawn. Model loading and page reads overlap.
      const ms = timings.ms;
      let tail = "";
      function observeLoad(chunk: Buffer) {
        tail = tail + chunk.toString();
        if (tail.includes("server_run_i: model loaded")) {
          ms.modelLoadedAt = elapsed();
          child.stderr?.off("data", observeLoad);
        }
        tail = tail.slice(-64);
      }
      child.stderr?.on("data", observeLoad);
      child.once("error", close);
      child.once("exit", close);
      let marks = "";
      function observeStages(chunk: Buffer) {
        marks = (marks + chunk.toString()).slice(-4096);
        if (marks.includes("GCQWEN dll_ready")) ms.dllReadyAt ??= elapsed();
        if (marks.includes("GCQWEN backends_ready")) ms.backendsReadyAt ??= elapsed();
        if (marks.includes("GCQWEN offsets_ready")) ms.offsetsReadyAt ??= elapsed();
        if (marks.includes("GCQWEN preloading")) ms.preloadStartAt ??= elapsed();
        if (marks.includes("GCQWEN preloaded")) {
          ms.preloadEndAt ??= elapsed();
          if (ms.preloadStartAt !== undefined) ms.preload = ms.preloadEndAt - ms.preloadStartAt;
        }
      }
      child.stdout?.on("data", observeStages);
      child.stdin?.on("error", close);
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout + 60_000)]);
      const alive = () => {
        deadline.throwIfAborted();
        if (closed || child.exitCode !== null || child.signalCode !== null) throw new Error("Qwen host exited");
      };
      async function stage(name: string, write?: string) {
        alive();
        if (write) child.stdin?.write(write);
        while (!marks.includes("GCQWEN " + name)) {
          alive();
          if (marks.includes("GCQWEN unavailable")) throw new Error("Qwen profile unavailable");
          await sleep(8, undefined, { signal: deadline });
        }
      }
      const health = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
      for (;;) {
        alive();
        health.throwIfAborted();
        const resp = await fetch(base + "/health", { redirect: "error", signal: health }).catch(() => undefined);
        await resp?.body?.cancel();
        if (resp?.ok) break;
        await sleep(50, undefined, { signal: health });
      }
      ms.backendReadyAt = elapsed();
      child.stderr?.off("data", observeLoad);
      // Require authentication on the private server before enabling snapshots.
      const probe = await fetch(base + "/v1/models", { redirect: "error", signal: deadline });
      await probe.body?.cancel();
      if (probe.status !== 401) throw new Error("Qwen bootstrap is not isolated");
      let action: string | undefined;
      const result = await warmQwenCache(base + "/v1", alias, deadline, {
        key: token,
        async run(post, prefix, rendered) {
          action = await files.run(post, prefix, rendered, deadline, stage, timings);
        },
      });
      alive();
      if (result !== "completed" || !action) throw new Error("Qwen bootstrap failed");
      child.stdout?.off("data", observeStages);
      ms.bootstrapReadyAt = elapsed();
      bridge.open();
      return action;
    },
  };
}
