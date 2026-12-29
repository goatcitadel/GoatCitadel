import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createServer } from "node:http";
import { once } from "node:events";
import { it, expect, afterEach, vi } from "vitest";
import { prepareQwenFiles, QwenStartupTimings } from "./qwen-bootstrap.js";
import { reserveBackendPort, qwenBridge } from "./qwen-loopback.js";
import { checkQwenMemory, qwenPreloadPlan } from "./qwen-native.js";

it("only retries borderline headroom once and keeps both memory limits", async () => {
  const signal = new AbortController().signal;
  const wait = vi.fn(async () => {});
  const gpu = vi.fn(async () => 6100).mockResolvedValueOnce(6000);
  const ram = vi.fn(() => 22 * 1024).mockReturnValueOnce(22 * 1024 - 1);
  expect(await checkQwenMemory(signal, gpu, ram, wait)).toMatchObject({ retried: true, reason: undefined });
  expect(wait).toHaveBeenCalledTimes(1);
  expect(gpu).toHaveBeenCalledTimes(2);
  expect((await checkQwenMemory(signal, async () => 6099, ram, wait)).reason).toBe("system_memory");
  expect((await checkQwenMemory(signal, gpu, () => 22527, wait)).reason).toBe("system_memory");
  expect((await checkQwenMemory(signal, async () => 2000, ram, wait)).retried).toBe(false);
  expect((await checkQwenMemory(signal, async () => undefined, ram, wait)).reason).toBe("gpu_probe");
  expect(wait).toHaveBeenCalledTimes(3);
  await expect(checkQwenMemory(AbortSignal.abort(), gpu, ram, wait)).rejects.toThrow();
});

it.each([
  [6100, 6100, 22528, "gpu", undefined],
  [5900, 6100, 22528, "gpu", undefined],
  [6100, 6100, 22527, "gpu", "system_memory"],
  [5878, 5900, 32036, "cpu", undefined],
  [5741, 5707, 31674, "cpu", undefined],
  [5700, 5700, 23044, "cpu", undefined],
  [5700, 5700, 23043, "cpu", "system_memory"],
  [5900, 5699, 32000, "cpu", "gpu_memory"],
  [5900, undefined, 32000, "gpu", "gpu_probe"],
] as const)(
  "checks placement on the last sample (%s to %s MiB, %s MiB RAM)",
  async (first, last, ram, device, reason) => {
    const gpu = vi.fn(async () => last as number | undefined).mockResolvedValueOnce(first);
    const actual = await checkQwenMemory(
      new AbortController().signal,
      gpu,
      () => ram,
      async () => {},
    );
    expect(actual).toMatchObject({ outputDevice: device, reason });
  },
);

it("keeps both cache identities separate and leaves standard auto-fit arguments untouched", () => {
  const root = path.join(os.tmpdir(), "qwen-test");
  const original = ["-fit", "on", "-ngl", "auto", "-tb", "16", "-ot", "per_layer_token_embd=CPU"];
  const args = Object.freeze([...original, "-t", "12", "-ub", "1024", "-np", "2", "-c", "65536"]);
  const gpu = qwenPreloadPlan(args, root, "gpu");
  const cpu = qwenPreloadPlan(args, root, "cpu");
  expect(gpu.dir).toBe(root);
  expect(cpu.dir).toBe(path.join(root, "cpu-output"));
  expect(gpu.flags.slice(0, 8)).toEqual(["-fit", "off", "-ngl", "all", "-tb", "8", "-ot", "per_layer_token_embd=CPU"]);
  expect(cpu.flags[7]).toBe("per_layer_token_embd=CPU,^output[.]weight$=CPU");
  const live = qwenPreloadPlan([...args, "--checkpoint-min-step", "2048"], root, "gpu");
  expect(live.flags.at(-1)).toBe("2048");
  expect(live.cacheFlags).toEqual([...gpu.flags, "--checkpoint-min-step", "8192"]);
  for (const plan of [gpu, cpu]) expect(plan.flags.slice(8)).toEqual(args.slice(8));
  expect(args.slice(0, 8)).toEqual(original);
  expect(() => qwenPreloadPlan([...args, "-ot", "other=CPU"], root, "cpu")).toThrow("Unsupported");
  expect(() => qwenPreloadPlan(original.slice(0, 6), root, "cpu")).toThrow("Unsupported");
});

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function seed() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gc-qwen-"));
  dirs.push(dir);
  const signal = new AbortController().signal;
  const post = vi.fn(async (route: string, body: Record<string, unknown>) => {
    if (route.endsWith("=save")) await fs.writeFile(path.join(dir, String(body.filename)), "snapshot");
    return { n_saved: 440, n_restored: 440, tokens_evaluated: 440 };
  });
  const files = await prepareQwenFiles(dir, "model");
  const stage = vi.fn(async (name: string) => {
    if (name === "profiled") await fs.writeFile(files.mapPath, Buffer.alloc(8589989, 1));
  });
  const timings = new QwenStartupTimings();
  expect(await files.run(post, "prefix", "prefix Hi", signal, stage, timings)).toBe("saved");
  expect(Object.keys(timings.ms)).toEqual([
    "initialProfile",
    "prefill",
    "save",
    "greeting",
    "warmProfile",
    "finalRestore",
  ]);
  expect(post.mock.calls.map(([route, body]) => body.prompt ?? route)).toEqual([
    "prefix",
    "/slots/0?action=save",
    "prefix Hi",
    "/slots/0?action=restore",
  ]);
  post.mockClear();
  stage.mockClear();
  return { dir, stage, post, signal };
}

it("awaits preload and restores a verified prefix once without another greeting", async () => {
  const { dir, stage, post, signal } = await seed();
  const files = await prepareQwenFiles(dir, "model");
  const timings = new QwenStartupTimings();
  expect(await files.run(post, "prefix", "prefix Hi", signal, stage, timings)).toBe("restored");
  expect(Object.keys(timings.ms)).toEqual(["preloadWait", "restore"]);
  expect(Object.values(timings.ms).every((ms) => Number.isFinite(ms) && ms >= 0)).toBe(true);
  expect(stage.mock.calls).toEqual([["preloaded"]]);
  expect(post.mock.calls).toEqual([["/slots/0?action=restore", { filename: "prefix.bin" }]]);
});
it.each(["date", "corrupt"])("rebuilds only the snapshot on %s", async (kind) => {
  const { dir, stage, post, signal } = await seed();
  if (kind === "corrupt") await fs.writeFile(path.join(dir, "prefix.bin"), "damage");
  const files = await prepareQwenFiles(dir, "model");
  expect(files.seed).toBe(false);
  expect(await files.run(post, kind === "date" ? "tomorrow" : "prefix", "hi", signal, stage)).toBe("saved");
  expect(post.mock.calls[0]?.[0]).toBe("/completion");
});
it("requires a new page profile if model identity or map changes", async () => {
  const { dir } = await seed();
  expect((await prepareQwenFiles(dir, "new-model")).seed).toBe(true);
  await fs.writeFile(path.join(dir, "weights.map"), "damaged");
  expect((await prepareQwenFiles(dir, "model")).seed).toBe(true);
});
it("rejects a partial restore and rebuilds just the snapshot in the next process", async () => {
  const { dir, stage, post, signal } = await seed();
  post.mockResolvedValueOnce({ n_saved: 0, n_restored: 420, tokens_evaluated: 0 });
  await expect((await prepareQwenFiles(dir, "model")).run(post, "prefix", "hi", signal, stage)).rejects.toThrow(
    "Incomplete",
  );
  expect(post).toHaveBeenCalledTimes(1);
  const next = await prepareQwenFiles(dir, "model");
  expect(next.seed).toBe(false);
  expect(await next.run(post, "prefix", "hi", signal, stage)).toBe("saved");
  expect(post.mock.calls[1]?.[0]).toBe("/completion");
});
it("keeps the verified weight map when the snapshot token count is invalid", async () => {
  const { dir, stage, post, signal } = await seed();
  const metadata = path.join(dir, "cache.json");
  const info = JSON.parse(await fs.readFile(metadata, "utf8"));
  await fs.writeFile(metadata, JSON.stringify({ ...info, tokens: -1 }));
  const next = await prepareQwenFiles(dir, "model");
  expect(next.seed).toBe(false);
  expect(await next.run(post, "prefix", "hi", signal, stage)).toBe("saved");
  expect(post.mock.calls[0]?.[0]).toBe("/completion");
});
it("blocks requests before readiness and never forwards slot control or external origins", async () => {
  const seen: string[] = [];
  const backend = createServer((req, res) => {
    seen.push(req.url ?? "");
    expect(req.headers.authorization).toBe("Bearer ephemeral");
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end("data: done");
  });
  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  const port = await reserveBackendPort(),
    url = "http://127.0.0.1:" + port,
    addr = backend.address();
  if (!addr || typeof addr === "string") throw new Error("backend");
  const bridge = await qwenBridge(port, addr.port, "ephemeral");
  try {
    expect((await fetch(url + "/health")).status).toBe(503);
    bridge.open();
    for (const route of ["/slots/0?action=save", "/slots/0?action=restore", "/slots", "/v1/chat/completions?x=1"]) {
      expect((await fetch(url + route, { method: "POST" })).status).toBe(404);
    }
    expect((await fetch(url + "/v1/models", { headers: { origin: "https://example.com" } })).status).toBe(404);
    const r = await fetch(url + "/v1/chat/completions", {
      method: "POST",
      body: "{}",
      headers: { authorization: "Bearer caller" },
    });
    expect(await r.text()).toBe("data: done");
    expect(seen).toEqual(["/v1/chat/completions"]);
  } finally {
    bridge.close();
    backend.close();
    backend.closeAllConnections();
  }
});
