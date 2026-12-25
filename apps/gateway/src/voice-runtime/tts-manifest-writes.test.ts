import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const gate = vi.hoisted(() => ({ download: undefined as undefined | (() => Promise<void>) }));
vi.mock("./download.js", async () => {
  const files = await import("node:fs/promises");
  const paths = await import("node:path");
  const put = async (target: string) => {
    await files.mkdir(paths.dirname(target), { recursive: true });
    await files.writeFile(target, "x");
  };
  const unpack = async (_archive: string, destination: string) => {
    await put(paths.join(destination, "piper", process.platform === "win32" ? "piper.exe" : "piper"));
  };
  return {
    createTempDir: (prefix: string) => files.mkdtemp(paths.join(process.env.GOATCITADEL_HOME ?? "", prefix)),
    downloadFile: async (_url: string, target: string) => {
      await gate.download?.();
      await put(target);
    },
    extractZip: unpack,
    extractTarGz: unpack,
  };
});

import { installManagedTtsRuntime } from "./tts-installer.js";
import { readManagedTtsManifest, updateManagedTtsManifest } from "./tts-status.js";

const kokoro = { bundle: "b", installedAt: "2026-12-25T00:00:00.000Z", voiceId: "af_heart", inUse: true };
let home: string;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "goatcitadel-tts-writes-"));
  vi.stubEnv("GOATCITADEL_HOME", home);
  gate.download = undefined;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});

it("keeps both of two changes made at once, and leaves no temporary file", async () => {
  await Promise.all([
    updateManagedTtsManifest((current) => ({ ...current, kokoro })),
    updateManagedTtsManifest((current) => ({ ...current, selectedVoiceId: "lj" })),
  ]);
  expect(await readManagedTtsManifest()).toEqual({ schemaVersion: 1, voices: [], kokoro, selectedVoiceId: "lj" });
  expect(await fs.readdir(path.join(home, "tools", "voice"))).toEqual(["tts-manifest.json"]);
});

it("changes nothing when the saved voices can't be read", async () => {
  await updateManagedTtsManifest((current) => ({ ...current, selectedVoiceId: "lj" }));
  const locked = Object.assign(new Error("locked"), { code: "EBUSY" });
  vi.spyOn(fs, "readFile").mockRejectedValueOnce(locked);
  await expect(updateManagedTtsManifest((current) => ({ ...current, kokoro }))).rejects.toThrow("can't be read");
  expect((await readManagedTtsManifest())?.selectedVoiceId).toBe("lj");
});

it("carries on after a change that failed", async () => {
  await expect(
    updateManagedTtsManifest(() => {
      throw new Error("no");
    }),
  ).rejects.toThrow("no");
  await updateManagedTtsManifest((current) => ({ ...current, kokoro }));
  expect((await readManagedTtsManifest())?.kokoro).toEqual(kokoro);
});

it.each([
  ["finishes", undefined],
  ["fails", "offline"],
])("keeps a Kokoro choice made while the basic voice's install ran, when it %s", async (_outcome, problem) => {
  let downloading!: () => void;
  const started = new Promise<void>((resolve) => (downloading = resolve));
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  gate.download = async () => {
    downloading();
    await held;
    if (problem) throw new Error(problem);
  };
  const install = installManagedTtsRuntime();
  await started;
  await updateManagedTtsManifest((current) => ({ ...current, kokoro }));
  release();
  if (problem) await expect(install).rejects.toThrow(problem);
  else await expect(install).resolves.toMatchObject({ readiness: "ready" });
  expect((await readManagedTtsManifest())?.kokoro).toEqual(kokoro);
});
