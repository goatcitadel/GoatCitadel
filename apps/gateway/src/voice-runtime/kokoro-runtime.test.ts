import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KokoroRuntime, KokoroVoiceError } from "./kokoro-runtime.js";
import { readManagedTtsManifest } from "./tts-status.js";

const WAV = Buffer.from("RIFFkokoro");
let home: string;
let ready: boolean;
let release: (() => void) | undefined;
const helper = { speak: vi.fn(async () => WAV), warm: vi.fn(), stop: vi.fn(async () => undefined) };
const installFiles = vi.fn();
const filesReady = vi.fn();
const report = vi.fn();
let clock: number;
let runtime: KokoroRuntime;

/** An install that waits for `release()`, or for Cancel. */
function heldInstall({ signal, onProgress }: { signal?: AbortSignal; onProgress?: (bytes: number) => void }) {
  onProgress?.(1_000);
  return new Promise<void>((resolve, reject) => {
    release = () => {
      ready = true;
      resolve();
    };
    signal?.addEventListener("abort", () => reject(signal.reason));
  });
}
const finished = () => vi.waitFor(async () => expect((await runtime.status()).state).not.toBe("downloading"));
async function installed(voiceId = "af_heart") {
  await runtime.install(voiceId);
  release?.();
  await finished();
}

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "goatcitadel-kokoro-runtime-"));
  vi.stubEnv("GOATCITADEL_HOME", home);
  vi.stubEnv("GOATCITADEL_PIPER_BIN", "");
  vi.stubEnv("GOATCITADEL_PIPER_VOICE_PATH", "");
  vi.clearAllMocks();
  helper.speak.mockImplementation(async () => WAV);
  installFiles.mockImplementation(heldInstall);
  filesReady.mockImplementation(async () => ready);
  ready = false;
  release = undefined;
  clock = 0;
  runtime = new KokoroRuntime({
    report,
    helper,
    installFiles,
    filesReady,
    supported: () => true,
    now: () => clock,
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});

describe("installing and choosing", () => {
  it("offers 28 voices before anything is downloaded", async () => {
    const status = await runtime.status();
    expect(status).toMatchObject({ supported: true, state: "not_installed", inUse: false });
    expect(status.voices).toHaveLength(28);
    expect(status.voiceId).toBeUndefined();
  });

  it("downloads in the background, then uses the voice and gets it ready", async () => {
    await runtime.install("bf_emma");
    expect(await runtime.status()).toMatchObject({
      state: "downloading",
      inUse: false,
      voiceId: "bf_emma",
      progress: { doneBytes: 1_000 },
    });
    release?.();
    await finished();
    expect(await runtime.status()).toMatchObject({ state: "installed", inUse: true, voiceId: "bf_emma" });
    expect((await readManagedTtsManifest())?.voices).toEqual([]);
    expect(helper.warm).toHaveBeenCalled();
  });

  it("uses the last voice picked while downloading, with one download", async () => {
    await runtime.install("af_heart");
    await runtime.install("am_michael");
    await runtime.chooseVoice("bm_george");
    release?.();
    await finished();
    expect((await runtime.status()).voiceId).toBe("bm_george");
    expect(installFiles).toHaveBeenCalledOnce();
  });

  it("leaves the basic voice in use when it was chosen during the download, unless Kokoro is chosen after it", async () => {
    await runtime.install("af_heart");
    await runtime.chooseVoice(null);
    const waiting = await runtime.status();
    expect(waiting.state).toBe("downloading");
    expect(waiting.voiceId).toBeUndefined();
    release?.();
    await finished();
    expect(await runtime.status()).toMatchObject({ state: "installed", inUse: false });
    expect(helper.warm).not.toHaveBeenCalled();

    ready = false;
    await runtime.install("af_heart");
    await runtime.chooseVoice(null);
    await runtime.chooseVoice("bm_george");
    release?.();
    await finished();
    expect(await runtime.status()).toMatchObject({ state: "installed", inUse: true, voiceId: "bm_george" });
  });

  it.each([
    ["Cancel, which doesn't switch it on", () => runtime.cancelInstall(), false],
    ["the Gateway closing, which doesn't change the choice", () => runtime.close(), true],
  ])("keeps files that were already whole at %s", async (_reason, stop, inUse) => {
    installFiles.mockImplementationOnce(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => {
            ready = true;
            resolve();
          }),
        ),
    );
    await runtime.install("bf_emma");
    await stop();
    expect(await runtime.status()).toMatchObject({ state: "installed", inUse, voiceId: "bf_emma" });
    expect(report).not.toHaveBeenCalled();
  });

  it("doesn't take an unreadable settings file for a missing one", async () => {
    await installed();
    const locked = () =>
      vi.spyOn(fs, "readFile").mockRejectedValueOnce(Object.assign(new Error("locked"), { code: "EBUSY" }));
    locked();
    // The reason is for the log: a file's own error names its folder.
    await expect(runtime.status()).rejects.toMatchObject({
      message: "The voice settings can't be read right now. Try again.",
      cause: { code: "EBUSY" },
    });
    locked();
    await expect(runtime.install("bf_emma")).rejects.toThrow("can't be read");
    expect(installFiles).toHaveBeenCalledOnce();
    expect(await runtime.status()).toMatchObject({ state: "installed", inUse: true, voiceId: "af_heart" });
    await runtime.chooseVoice("bf_emma");
    expect((await runtime.status()).voiceId).toBe("bf_emma");
  });

  it("goes by the last choice when two come at once", async () => {
    await installed();
    await Promise.all([runtime.chooseVoice("bf_emma"), runtime.chooseVoice(null)]);
    expect((await runtime.status()).inUse).toBe(false);
    await Promise.all([runtime.chooseVoice(null), runtime.chooseVoice("bf_emma")]);
    expect(await runtime.status()).toMatchObject({ inUse: true, voiceId: "bf_emma" });
  });

  it("downloads after all when asked to while Cancel is clearing up", async () => {
    await runtime.install("af_heart");
    const cancelled = runtime.cancelInstall();
    await runtime.install("bf_emma");
    await cancelled;
    expect(installFiles).toHaveBeenCalledTimes(2);
    release?.();
    await finished();
    expect(await runtime.status()).toMatchObject({ state: "installed", inUse: true, voiceId: "bf_emma" });
  });

  it("doesn't call files damaged when their download ends while they are looked at", async () => {
    await installed("bf_emma");
    ready = false;
    await runtime.install("bf_emma");
    let answer!: (whole: boolean) => void;
    filesReady.mockClear();
    filesReady.mockReturnValueOnce(new Promise<boolean>((resolve) => (answer = resolve)));
    const looking = runtime.status();
    await vi.waitFor(() => expect(filesReady).toHaveBeenCalled());
    release?.();
    await finished();
    answer(false);
    expect((await looking).state).toBe("downloading");
    expect((await runtime.status()).state).toBe("installed");
  });

  it("stops the download on Cancel without calling it a failure", async () => {
    await runtime.install("af_heart");
    await runtime.cancelInstall();
    const status = await runtime.status();
    expect(status).toMatchObject({ state: "not_installed", inUse: false });
    expect(status.installFailed).toBeUndefined();
    expect(report).not.toHaveBeenCalled();
    await runtime.cancelInstall();
  });

  it("says that a download failed until the next try", async () => {
    installFiles.mockRejectedValueOnce(new Error("offline at C:/private"));
    await runtime.install("bf_emma");
    await finished();
    expect(await runtime.status()).toMatchObject({ state: "not_installed", installFailed: true, voiceId: "bf_emma" });
    expect(JSON.stringify(await runtime.status())).not.toContain("private");
    expect(report).toHaveBeenCalledWith("voice.kokoro.install_failed", expect.any(String), expect.any(Error));
    await installed();
    expect((await runtime.status()).installFailed).toBeUndefined();
  });

  it("lets a new choice replace the voice of a failed download", async () => {
    await installed();
    ready = false;
    installFiles.mockRejectedValueOnce(new Error("offline"));
    await runtime.install("bf_emma");
    await finished();
    ready = true;
    await runtime.chooseVoice("am_puck");
    expect(await runtime.status()).toMatchObject({ state: "installed", inUse: true, voiceId: "am_puck" });
    expect(await runtime.status()).not.toHaveProperty("installFailed");
  });

  it("changes voice at once, and goes back to the basic one", async () => {
    await installed();
    await runtime.chooseVoice("bf_lily");
    expect(await runtime.status()).toMatchObject({ inUse: true, voiceId: "bf_lily" });
    await runtime.chooseVoice(null);
    expect(await runtime.status()).toMatchObject({ state: "installed", inUse: false, voiceId: "bf_lily" });
    await runtime.install("af_bella");
    expect(await runtime.status()).toMatchObject({ inUse: true, voiceId: "af_bella" });
    expect(installFiles).toHaveBeenCalledOnce();
  });

  it("refuses a voice it doesn't know or hasn't got", async () => {
    await expect(runtime.install("af_nobody")).rejects.toMatchObject({ statusCode: 400 });
    await expect(runtime.chooseVoice("af_nobody")).rejects.toBeInstanceOf(KokoroVoiceError);
    await expect(runtime.chooseVoice("af_heart")).rejects.toMatchObject({ statusCode: 409 });
  });

  it("notices damaged files, and downloads them again", async () => {
    await installed("bf_emma");
    ready = false;
    expect(await runtime.status()).toMatchObject({ state: "broken", inUse: false, voiceId: "bf_emma" });
    await installed("bf_emma");
    expect((await runtime.status()).state).toBe("installed");
    expect(installFiles).toHaveBeenCalledTimes(2);
  });

  it("is not offered where it isn't supported", async () => {
    runtime = new KokoroRuntime({ report, helper, supported: () => false });
    expect(await runtime.status()).toMatchObject({ supported: false, inUse: false });
    await expect(runtime.install("af_heart")).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe("speaking", () => {
  it("leaves the reply to the basic voice unless Kokoro is in use", async () => {
    expect(await runtime.speak("Hello.")).toBeUndefined();
    await installed();
    await runtime.chooseVoice(null);
    expect(await runtime.speak("Hello.")).toBeUndefined();
    expect(helper.speak).not.toHaveBeenCalled();
  });

  it.each(["GOATCITADEL_PIPER_BIN", "GOATCITADEL_PIPER_VOICE_PATH"])("gives way to %s", async (name) => {
    await installed();
    vi.stubEnv(name, "C:/wrong/path");
    expect(await runtime.speak("Hello.")).toBeUndefined();
    expect((await runtime.status()).inUse).toBe(false);
    helper.warm.mockClear();
    await runtime.warm();
    expect(helper.warm).not.toHaveBeenCalled();
  });

  it("speaks cleaned-up text with the chosen voice", async () => {
    await installed("bf_emma");
    expect(await runtime.speak("It costs $5 🎉")).toBe(WAV);
    expect(helper.speak).toHaveBeenCalledWith({ text: "It costs 5 dollars", voiceId: "bf_emma", signal: undefined });
  });

  it("stays silent for a reply with nothing to say", async () => {
    await installed();
    const wav = await runtime.speak("🎉");
    expect(wav?.subarray(0, 4).toString()).toBe("RIFF");
    expect(helper.speak).not.toHaveBeenCalled();
  });

  it("tries a failed piece once more", async () => {
    await installed();
    helper.speak.mockRejectedValueOnce(new Error("crashed"));
    expect(await runtime.speak("Hello.")).toBe(WAV);
    expect((await runtime.status()).couldNotSpeak).toBeUndefined();
  });

  it("does not start the helper again while its files are being replaced", async () => {
    await installed();
    helper.speak.mockImplementationOnce(async () => {
      ready = false;
      await runtime.install("af_heart");
      throw new Error("The speech helper was stopped.");
    });
    await expect(runtime.speak("Hello.")).rejects.toThrow("stopped");
    expect(helper.speak).toHaveBeenCalledOnce();
    await runtime.cancelInstall();
  });

  it("after two failures lets another voice take over for a minute, and says so", async () => {
    await installed();
    helper.speak.mockRejectedValue(new Error("crashed"));
    await expect(runtime.speak("Hello.")).rejects.toThrow("crashed");
    expect(helper.speak).toHaveBeenCalledTimes(2);
    expect((await runtime.status()).couldNotSpeak).toBe(true);
    expect(report).toHaveBeenCalledWith("voice.kokoro.speak_failed", expect.any(String), expect.any(Error));

    await expect(runtime.speak("Next.")).rejects.toThrow();
    expect(helper.speak).toHaveBeenCalledTimes(2);

    clock = 60_001;
    helper.speak.mockResolvedValue(WAV);
    expect(await runtime.speak("Later.")).toBe(WAV);
    expect((await runtime.status()).couldNotSpeak).toBeUndefined();
  });

  it("tries at once after the operator chooses a voice again", async () => {
    await installed();
    helper.speak.mockRejectedValue(new Error("crashed"));
    await expect(runtime.speak("Hello.")).rejects.toThrow();
    helper.speak.mockResolvedValue(WAV);
    await runtime.chooseVoice("af_bella");
    expect(await runtime.speak("Hello.")).toBe(WAV);
  });

  it("does not count an unwanted reply as a failure", async () => {
    await installed();
    const stop = new AbortController();
    helper.speak.mockImplementationOnce(async () => {
      stop.abort();
      throw stop.signal.reason;
    });
    await expect(runtime.speak("Hello.", stop.signal)).rejects.toThrow("aborted");
    expect(helper.speak).toHaveBeenCalledOnce();
    expect((await runtime.status()).couldNotSpeak).toBeUndefined();
  });

  it("does not start speaking again while the Gateway closes", async () => {
    await installed();
    helper.speak.mockImplementationOnce(async () => {
      await runtime.close();
      throw new Error("The speech helper was stopped.");
    });
    await expect(runtime.speak("Hello")).rejects.toThrow("stopped");
    expect(await runtime.speak("Hello")).toBeUndefined();
    expect(helper.speak).toHaveBeenCalledOnce();
  });

  it("ends the download and the helper when the Gateway closes", async () => {
    await runtime.install("af_heart");
    await runtime.close();
    expect(helper.stop).toHaveBeenCalled();
    expect((await runtime.status()).state).toBe("not_installed");
  });
});
