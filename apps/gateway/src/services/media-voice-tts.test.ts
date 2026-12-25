import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { TtsRuntimeStatus } from "../voice-runtime/tts-status.js";
import {
  MAX_TTS_OUTPUT_BYTES,
  MAX_TTS_TEXT_CHARS,
  PIPER_CHANNEL_SYNTHESIZE_TIMEOUT_MS,
  PIPER_SYNTHESIZE_TIMEOUT_MS,
  runTtsProcess,
  synthesizeSpeech,
  truncateTtsText,
  TTS_TRUNCATION_MARKER,
  type TtsProcessRunner,
  VoiceTtsNotReadyError,
} from "./media-voice-tts.js";

function readyStatus(overrides: Partial<TtsRuntimeStatus> = {}): TtsRuntimeStatus {
  return {
    provider: "piper",
    source: "managed",
    readiness: "ready",
    binaryReady: true,
    binaryPath: "/fake/piper",
    selectedVoiceId: "en_US-lessac-medium",
    selectedVoiceModelPath: "/fake/en_US-lessac-medium.onnx",
    selectedVoiceConfigPath: "/fake/en_US-lessac-medium.onnx.json",
    manifestPath: "/fake/tts-manifest.json",
    ...overrides,
  };
}

function createFakeRunner(options: {
  oggBytes?: Buffer;
  onPiper?: (args: string[], stdinText?: string) => void | Promise<void>;
  piperError?: unknown;
  ffmpegError?: unknown;
}): {
  runner: TtsProcessRunner;
  calls: Array<{ file: string; args: string[]; stdinText?: string; timeoutMs: number }>;
} {
  const calls: Array<{ file: string; args: string[]; stdinText?: string; timeoutMs: number }> = [];
  const runner: TtsProcessRunner = async (file, args, runOptions) => {
    calls.push({ file, args, stdinText: runOptions.stdinText, timeoutMs: runOptions.timeoutMs });
    if (file === "/fake/piper") {
      if (options.piperError) {
        throw options.piperError;
      }
      await options.onPiper?.(args, runOptions.stdinText);
      const wavPath = args[args.indexOf("--output_file") + 1];
      await fs.writeFile(wavPath as string, Buffer.from("RIFFfakewav"));
      return;
    }
    if (options.ffmpegError) {
      throw options.ffmpegError;
    }
    const oggPath = args[args.length - 1];
    await fs.writeFile(oggPath as string, options.oggBytes ?? Buffer.from("OggSfakeopus"));
  };
  return { runner, calls };
}

describe("synthesizeSpeech", () => {
  it("caps input text at the TTS character limit with an ellipsis marker", async () => {
    const { runner, calls } = createFakeRunner({});
    const longText = "a".repeat(MAX_TTS_TEXT_CHARS * 2);

    const result = await synthesizeSpeech(
      { text: longText },
      { getTtsStatus: async () => readyStatus(), getFfmpegPath: async () => "/fake/ffmpeg", runProcess: runner },
    );

    expect(result.mimeType).toBe("audio/ogg");
    const piperCall = calls.find((call) => call.file === "/fake/piper");
    expect(piperCall?.stdinText?.length).toBe(MAX_TTS_TEXT_CHARS);
    expect(piperCall?.stdinText?.endsWith(TTS_TRUNCATION_MARKER)).toBe(true);
  });

  it("passes short text through unchanged and pins the piper timeout", async () => {
    const { runner, calls } = createFakeRunner({});
    await synthesizeSpeech(
      { text: "  hello there  " },
      { getTtsStatus: async () => readyStatus(), getFfmpegPath: async () => "/fake/ffmpeg", runProcess: runner },
    );
    const piperCall = calls.find((call) => call.file === "/fake/piper");
    expect(piperCall?.stdinText).toBe("hello there");
    expect(piperCall?.args).toEqual([
      "--model",
      "/fake/en_US-lessac-medium.onnx",
      "--config",
      "/fake/en_US-lessac-medium.onnx.json",
      "--output_file",
      expect.stringContaining("goatcitadel-tts-"),
    ]);
  });

  it("rejects empty text", async () => {
    const { runner } = createFakeRunner({});
    await expect(
      synthesizeSpeech(
        { text: "   " },
        { getTtsStatus: async () => readyStatus(), getFfmpegPath: async () => "/fake/ffmpeg", runProcess: runner },
      ),
    ).rejects.toThrow("TTS synthesis requires non-empty text.");
  });

  it("throws a configuration error when the TTS runtime is not ready", async () => {
    const { runner, calls } = createFakeRunner({});
    await expect(
      synthesizeSpeech(
        { text: "hello" },
        {
          getTtsStatus: async () => readyStatus({ readiness: "missing", binaryPath: undefined }),
          getFfmpegPath: async () => "/fake/ffmpeg",
          runProcess: runner,
        },
      ),
    ).rejects.toThrow("Local TTS is not configured.");
    expect(calls).toEqual([]);
  });

  it("rejects a requested voice that does not match the installed voice", async () => {
    const { runner } = createFakeRunner({});
    await expect(
      synthesizeSpeech(
        { text: "hello", voice: "de_DE-thorsten-high" },
        { getTtsStatus: async () => readyStatus(), getFfmpegPath: async () => "/fake/ffmpeg", runProcess: runner },
      ),
    ).rejects.toThrow("is not the installed voice");
  });

  it("throws when ffmpeg is unavailable", async () => {
    const { runner, calls } = createFakeRunner({});
    await expect(
      synthesizeSpeech(
        { text: "hello" },
        { getTtsStatus: async () => readyStatus(), getFfmpegPath: async () => undefined, runProcess: runner },
      ),
    ).rejects.toThrow("TTS conversion requires ffmpeg.");
    expect(calls).toEqual([]);
  });

  it("leaves time to speak the longest reply on a slower computer", () => {
    // 2,000 characters took the real Piper 22 seconds on a desktop PC.
    expect(PIPER_SYNTHESIZE_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000);
  });

  it("surfaces a clean timeout error when the piper subprocess is killed on timeout", async () => {
    const timeoutError = Object.assign(new Error("Command failed"), { killed: true, signal: "SIGTERM" });
    const { runner } = createFakeRunner({ piperError: timeoutError });
    await expect(
      synthesizeSpeech(
        { text: "hello" },
        { getTtsStatus: async () => readyStatus(), getFfmpegPath: async () => "/fake/ffmpeg", runProcess: runner },
      ),
    ).rejects.toThrow(`TTS synthesis timed out after ${PIPER_CHANNEL_SYNTHESIZE_TIMEOUT_MS}ms`);
  });

  it("surfaces a clean timeout error when the ffmpeg conversion is killed on timeout", async () => {
    const timeoutError = Object.assign(new Error("Command failed"), { killed: true, signal: "SIGTERM" });
    const { runner } = createFakeRunner({ ffmpegError: timeoutError });
    await expect(
      synthesizeSpeech(
        { text: "hello" },
        { getTtsStatus: async () => readyStatus(), getFfmpegPath: async () => "/fake/ffmpeg", runProcess: runner },
      ),
    ).rejects.toThrow("TTS audio conversion timed out");
  });

  it("rejects synthesized output larger than the inline attachment cap", async () => {
    const { runner } = createFakeRunner({ oggBytes: Buffer.alloc(MAX_TTS_OUTPUT_BYTES + 1) });
    await expect(
      synthesizeSpeech(
        { text: "hello" },
        { getTtsStatus: async () => readyStatus(), getFfmpegPath: async () => "/fake/ffmpeg", runProcess: runner },
      ),
    ).rejects.toThrow("exceeds the");
  });

  it("returns base64 ogg bytes and cleans up temp files on success", async () => {
    const oggBytes = Buffer.from("OggSopus-voice-note");
    const { runner, calls } = createFakeRunner({ oggBytes });

    const result = await synthesizeSpeech(
      { text: "hello" },
      { getTtsStatus: async () => readyStatus(), getFfmpegPath: async () => "/fake/ffmpeg", runProcess: runner },
    );

    expect(Buffer.from(result.bytesBase64, "base64")).toEqual(oggBytes);
    expect(result.mimeType).toBe("audio/ogg");
    const piperCall = calls.find((call) => call.file === "/fake/piper");
    const wavPath = piperCall?.args[piperCall.args.indexOf("--output_file") + 1];
    const ffmpegCall = calls.find((call) => call.file === "/fake/ffmpeg");
    const oggPath = ffmpegCall?.args[ffmpegCall.args.length - 1];
    await expect(fs.access(wavPath as string)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(oggPath as string)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("returns Piper's WAV without ffmpeg when asked for WAV", async () => {
    const { runner, calls } = createFakeRunner({});
    const result = await synthesizeSpeech(
      { text: "hello", format: "wav" },
      { getTtsStatus: async () => readyStatus(), getFfmpegPath: async () => undefined, runProcess: runner },
    );
    expect(result.mimeType).toBe("audio/wav");
    expect(Buffer.from(result.bytesBase64, "base64").toString()).toBe("RIFFfakewav");
    expect(calls.map((call) => call.file)).toEqual(["/fake/piper"]);
    const wavPath = calls[0]?.args.at(-1);
    await expect(fs.access(wavPath as string)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("gives browser speech a longer Piper budget than channel voice notes", async () => {
    const wav = createFakeRunner({});
    await synthesizeSpeech(
      { text: "hello", format: "wav" },
      { getTtsStatus: async () => readyStatus(), getFfmpegPath: async () => undefined, runProcess: wav.runner },
    );
    const ogg = createFakeRunner({});
    await synthesizeSpeech(
      { text: "hello" },
      { getTtsStatus: async () => readyStatus(), getFfmpegPath: async () => "/fake/ffmpeg", runProcess: ogg.runner },
    );
    expect(wav.calls.find((call) => call.file === "/fake/piper")?.timeoutMs).toBe(60_000);
    expect(ogg.calls.find((call) => call.file === "/fake/piper")?.timeoutMs).toBe(15_000);
  });

  describe("with Kokoro", () => {
    const piperReady = { getTtsStatus: async () => readyStatus(), getFfmpegPath: async () => "/fake/ffmpeg" };
    const audio = (result: { bytesBase64: string }) => Buffer.from(result.bytesBase64, "base64").toString();
    const missing = async () => readyStatus({ readiness: "missing" });

    it("uses it when it is the chosen voice, without needing Piper", async () => {
      const { runner, calls } = createFakeRunner({});
      const speak = vi.fn(async () => Buffer.from("RIFFkokoro"));
      const deps = { ...piperReady, getTtsStatus: missing, runProcess: runner };
      const { signal } = new AbortController();
      const wav = await synthesizeSpeech({ text: " hello ", format: "wav", signal }, deps, speak);
      expect(wav.mimeType).toBe("audio/wav");
      expect(audio(wav)).toBe("RIFFkokoro");
      expect(speak).toHaveBeenCalledWith("hello", signal);
      expect(calls).toEqual([]);
    });

    it("converts it for a channel voice note", async () => {
      let converted = "";
      const speak = vi.fn(async () => Buffer.from("RIFFkokoro"));
      const runProcess: TtsProcessRunner = async (_file, args) => {
        converted = await fs.readFile(args[args.indexOf("-i") + 1] as string, "utf8");
        await fs.writeFile(args.at(-1) as string, "OggSkokoro");
      };
      const ogg = await synthesizeSpeech({ text: "hello" }, { ...piperReady, runProcess }, speak);
      expect(ogg.mimeType).toBe("audio/ogg");
      expect(audio(ogg)).toBe("OggSkokoro");
      expect(converted).toBe("RIFFkokoro");
    });

    it.each([
      ["isn't the chosen voice", async () => undefined],
      ["couldn't speak", async () => Promise.reject(new Error("crashed"))],
    ])("lets Piper speak when it %s", async (_reason, speak) => {
      const { runner } = createFakeRunner({});
      const deps = { ...piperReady, runProcess: runner };
      expect(audio(await synthesizeSpeech({ text: "hello", format: "wav" }, deps, speak))).toBe("RIFFfakewav");
    });

    it("reports its own failure when Piper isn't installed either", async () => {
      const speak = async () => Promise.reject(new Error("crashed"));
      const deps = { ...piperReady, getTtsStatus: missing };
      await expect(synthesizeSpeech({ text: "hello", format: "wav" }, deps, speak)).rejects.toThrow("crashed");
      const unused = async () => undefined;
      await expect(synthesizeSpeech({ text: "hello", format: "wav" }, deps, unused)).rejects.toBeInstanceOf(
        VoiceTtsNotReadyError,
      );
    });

    it("never starts Piper for a reply nobody wants any more", async () => {
      const { runner, calls } = createFakeRunner({});
      const stop = new AbortController();
      const speak = async () => {
        stop.abort();
        return Promise.reject(stop.signal.reason);
      };
      const deps = { ...piperReady, runProcess: runner };
      await expect(synthesizeSpeech({ text: "hello", signal: stop.signal }, deps, speak)).rejects.toThrow("aborted");
      expect(calls).toEqual([]);
    });

    it("does not speak when the audio couldn't be converted anyway", async () => {
      const speak = vi.fn(async () => Buffer.from("RIFF"));
      const deps = { ...piperReady, getFfmpegPath: async () => undefined };
      await expect(synthesizeSpeech({ text: "hello" }, deps, speak)).rejects.toThrow("requires ffmpeg");
      expect(speak).not.toHaveBeenCalled();
    });

    it("can stop Piper and ffmpeg too", async () => {
      const signals: Array<AbortSignal | undefined> = [];
      const { runner } = createFakeRunner({});
      const runProcess: TtsProcessRunner = async (file, args, options) => {
        signals.push(options.signal);
        await runner(file, args, options);
      };
      const { signal } = new AbortController();
      await synthesizeSpeech({ text: "hello", signal }, { ...piperReady, runProcess });
      expect(signals).toEqual([signal, signal]);
    });
  });

  it("reports a stopped process only once it has ended, so its files can be removed", async () => {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), "goatcitadel-tts-stop-"));
    try {
      const file = path.join(folder, "pid");
      const script = `require("fs").writeFileSync(${JSON.stringify(file)}, String(process.pid)); setInterval(() => {}, 1000)`;
      const stop = new AbortController();
      const run = runTtsProcess(process.execPath, ["-e", script], { timeoutMs: 30_000, signal: stop.signal });
      const failed = expect(run).rejects.toThrow("aborted");
      const pid = await vi.waitFor(
        async () => Number(await fs.readFile(file, "utf8")) || Promise.reject(new Error()),
        10_000,
      );
      stop.abort();
      await failed;
      expect(() => process.kill(pid, 0)).toThrow("ESRCH");
    } finally {
      await fs.rm(folder, { recursive: true, force: true });
    }
    await expect(runTtsProcess(path.join(folder, "gone"), [], { timeoutMs: 1_000 })).rejects.toThrow("ENOENT");
  });

  it("truncateTtsText leaves short text intact", () => {
    expect(truncateTtsText(" ok ")).toBe("ok");
  });
});
