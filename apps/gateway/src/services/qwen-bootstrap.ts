import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

export type QwenPost = (path: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>;
export interface QwenBootstrap {
  key: string;
  run(post: QwenPost, prefix: string, rendered: string): Promise<void>;
}

export function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function fileDigest(file: string, max: number, signal?: AbortSignal) {
  const info = await fs.lstat(file);
  if (!info.isFile() || info.nlink !== 1 || info.size <= 0 || info.size > max)
    throw new Error("Invalid Qwen cache file");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file, { highWaterMark: 1024 * 1024, end: info.size - 1, signal }))
    hash.update(chunk);
  return hash.digest("hex");
}

interface Metadata {
  model: string;
  map: string;
  prompt: string;
  slot: string;
  tokens: number;
}
const maxSnapshot = 256 * 1024 * 1024;
const mapLength = 8589989;

// Only numeric phase measurements leave the bootstrap. Never record request bodies.
export class QwenStartupTimings {
  readonly ms: Record<string, number> = {};
  async measure<T>(phase: string, task: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      return await task();
    } finally {
      this.ms[phase] = Math.round(performance.now() - start);
    }
  }
}

export async function prepareQwenFiles(dir: string, model: string, signal?: AbortSignal) {
  const metadata = path.join(dir, "cache.json");
  const slot = path.join(dir, "prefix.bin");
  const map = path.join(dir, "weights.map");
  const temp = randomUUID();
  const prior = await (async (): Promise<Metadata | undefined> => {
    const stat = await fs.lstat(metadata);
    if (!stat.isFile() || stat.size > 2048) return;
    const info: Metadata = JSON.parse(await fs.readFile(metadata, { encoding: "utf8", signal }));
    if (
      info?.model !== model ||
      (await fs.lstat(map)).size !== mapLength ||
      (await fileDigest(map, mapLength, signal)) !== info.map
    )
      return;
    return info;
  })().catch((error: NodeJS.ErrnoException) => {
    signal?.throwIfAborted();
    // A missing or invalid cache is a cold start. A busy file should get
    // preflight recovery rather than discarding a potentially valid profile.
    if (error.code && error.code !== "ENOENT") throw error;
    return undefined;
  });
  const mapPath = prior ? map : path.join(dir, temp + ".map");
  // Stream the snapshot integrity check while the native server loads.
  const valid =
    prior && Number.isSafeInteger(prior.tokens) && prior.tokens >= 1 && prior.tokens <= 8192
      ? fileDigest(slot, maxSnapshot).then(
          (hash) => hash === prior.slot,
          () => false,
        )
      : Promise.resolve(false);
  return {
    mapPath,
    seed: !prior,
    async run(
      post: QwenPost,
      prefix: string,
      rendered: string,
      signal: AbortSignal,
      stage: (name: string, write?: string) => Promise<void>,
      timings = new QwenStartupTimings(),
    ) {
      const prompt = fingerprint([model, prefix]);
      const restore = async (filename: string, tokens: number) => {
        const result = await post("/slots/0?action=restore", { filename });
        if (result.n_restored !== tokens) throw new Error("Incomplete Qwen restore");
      };
      const greet = async () => {
        const prime = await post("/completion", {
          prompt: rendered,
          n_predict: 1,
          temperature: 0,
          cache_prompt: true,
          stream: false,
          id_slot: 0,
          ignore_eos: true,
        });
        if (typeof prime.tokens_evaluated !== "number" || prime.tokens_evaluated <= 0)
          throw new Error("Qwen prime failed");
      };
      if (prior) await timings.measure("preloadWait", () => stage("preloaded"));
      if (prior && prior.prompt === prompt && (await valid)) {
        try {
          // Preloading already covers the greeting's pages. Restore the clean prefix once.
          await timings.measure("restore", () => restore("prefix.bin", prior.tokens));
          return "restored";
        } catch (error) {
          // Never admit a partially restored state. Drop just the snapshot so
          // the next process can still preload the verified weight map.
          if (!signal.aborted) await fs.unlink(slot).catch(() => fs.unlink(metadata).catch(() => undefined));
          throw error;
        }
      }
      const filename = temp + ".bin";
      const tmpMeta = path.join(dir, temp + ".json");
      try {
        if (!prior) await timings.measure("initialProfile", () => stage("initial", "a"));
        const warm = await timings.measure("prefill", () =>
          post("/completion", {
            prompt: prefix,
            n_predict: 1,
            cache_prompt: true,
            stream: false,
            id_slot: 0,
          }),
        );
        const saved = await timings.measure("save", () => post("/slots/0?action=save", { filename }));
        if (
          !Number.isSafeInteger(saved.n_saved) ||
          saved.n_saved !== warm.tokens_evaluated ||
          Number(saved.n_saved) <= 0
        )
          throw new Error("Invalid Qwen snapshot");
        // Include the greeting's pages in the profile, but never in the snapshot.
        await timings.measure("greeting", greet);
        if (!prior) await timings.measure("warmProfile", () => stage("profiled", "b"));
        await timings.measure("finalRestore", () => restore(filename, Number(saved.n_saved)));
        const snapshot = path.join(dir, filename);
        const info: Metadata = {
          model,
          prompt,
          tokens: Number(saved.n_saved),
          map: prior?.map ?? (await fileDigest(mapPath, mapLength)),
          slot: await fileDigest(snapshot, maxSnapshot),
        };
        await fs.writeFile(tmpMeta, JSON.stringify(info), { flag: "wx", mode: 0o600 });
        signal.throwIfAborted();
        if (!prior) await fs.rename(mapPath, map);
        await fs.rename(snapshot, slot);
        await fs.rename(tmpMeta, metadata);
        return "saved";
      } finally {
        for (const file of [tmpMeta, path.join(dir, filename), ...(!prior ? [mapPath] : [])])
          await fs.unlink(file).catch(() => undefined);
      }
    },
  };
}
