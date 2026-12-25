import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { VOICE_SYNTHESIZE_MAX_CHARS } from "@goatcitadel/contracts";
import { getManagedVoiceRuntimeStatus } from "../voice-runtime/status.js";
import type { KokoroRuntime } from "../voice-runtime/kokoro-runtime.js";
import { getManagedTtsRuntimeStatus, type TtsRuntimeStatus } from "../voice-runtime/tts-status.js";

/**
 * Local speech for replies (Competitive-gap program phase B2b). Kokoro speaks when the operator chose it; Piper, the
 * basic voice, speaks otherwise and whenever Kokoro can't.
 *
 * Subprocess discipline mirrors the whisper/ffmpeg path in
 * `media-voice-service.ts`: bounded timeouts, no shell interpolation
 * (execFile with an args array), stdin for the text payload, and temp files
 * cleaned up in a finally block. Piper writes a WAV, which browsers play as it is;
 * for channels, ffmpeg converts it to ogg/opus, the container Telegram treats as
 * a native voice note.
 *
 * Governance posture: TTS renders only the already-policy-gated assistant
 * reply text. It introduces no new input surface — the text has already
 * passed the outbound channel sanitizer and policy gates before it reaches
 * synthesis, so no additional content scanning happens here by design.
 */

export const MAX_TTS_TEXT_CHARS = VOICE_SYNTHESIZE_MAX_CHARS;
export const TTS_TRUNCATION_MARKER = "…";
export const MAX_TTS_OUTPUT_BYTES = 8 * 1024 * 1024;
/**
 * Browser speech (WAV): the longest allowed text is about two minutes of speech, which takes Piper over 20 seconds
 * on a desktop PC. Channel voice notes (ogg) keep the shorter budget their reply path waits for.
 */
export const PIPER_SYNTHESIZE_TIMEOUT_MS = 60_000;
export const PIPER_CHANNEL_SYNTHESIZE_TIMEOUT_MS = 15_000;
export const TTS_FFMPEG_CONVERT_TIMEOUT_MS = 30_000;
const TTS_PROCESS_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

const execFileAsync = promisify(execFile);

export interface SynthesizeSpeechInput {
  text: string;
  voice?: string;
  /** Defaults to "ogg". "wav" needs no ffmpeg. */
  format?: "ogg" | "wav";
  /** Aborts when nobody is waiting for the audio any more. */
  signal?: AbortSignal;
}

export class VoiceTtsNotReadyError extends Error {
  public constructor() {
    super("Local TTS is not configured. Install the voice for spoken replies in Settings › Advanced.");
    this.name = "VoiceTtsNotReadyError";
  }
}

export interface SynthesizeSpeechResult {
  bytesBase64: string;
  mimeType: string;
}

export type TtsProcessRunner = (
  file: string,
  args: string[],
  options: { timeoutMs: number; stdinText?: string; signal?: AbortSignal },
) => Promise<void>;

export interface SynthesizeSpeechDeps {
  getTtsStatus?: () => Promise<TtsRuntimeStatus>;
  getFfmpegPath?: () => Promise<string | undefined>;
  runProcess?: TtsProcessRunner;
}

/** Speaks with Kokoro, or answers undefined when it isn't the chosen voice. */
export type SpeakWithKokoro = KokoroRuntime["speak"];

export async function runTtsProcess(
  file: string,
  args: string[],
  options: { timeoutMs: number; stdinText?: string; signal?: AbortSignal },
): Promise<void> {
  const pending = execFileAsync(file, args, {
    timeout: options.timeoutMs,
    signal: options.signal,
    windowsHide: true,
    maxBuffer: TTS_PROCESS_MAX_BUFFER_BYTES,
  });
  if (options.stdinText !== undefined) {
    pending.child.stdin?.write(options.stdinText);
    pending.child.stdin?.end();
  }
  const { child } = pending;
  const closed = new Promise((resolve) => child.once("close", resolve));
  try {
    await pending;
  } catch (error) {
    // An abort is reported before the process has ended, while it still holds the audio file that is about to be removed.
    if (child.pid !== undefined) await closed;
    throw error;
  }
}

async function defaultGetFfmpegPath(): Promise<string | undefined> {
  const envFfmpeg = process.env.GOATCITADEL_FFMPEG_BIN?.trim();
  if (envFfmpeg) {
    return envFfmpeg;
  }
  const runtime = await getManagedVoiceRuntimeStatus();
  return runtime.ffmpegPath;
}

function isProcessTimeoutError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { killed?: unknown }).killed === true &&
    typeof (error as { signal?: unknown }).signal === "string"
  );
}

export function truncateTtsText(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_TTS_TEXT_CHARS) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_TTS_TEXT_CHARS - TTS_TRUNCATION_MARKER.length)}${TTS_TRUNCATION_MARKER}`;
}

async function convertToOgg(
  runProcess: TtsProcessRunner,
  ffmpegPath: string,
  wavPath: string,
  oggPath: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  try {
    await runProcess(
      ffmpegPath,
      ["-y", "-i", wavPath, "-c:a", "libopus", "-b:a", "32k", "-application", "voip", oggPath],
      { timeoutMs: TTS_FFMPEG_CONVERT_TIMEOUT_MS, signal },
    );
  } catch (error) {
    if (isProcessTimeoutError(error)) {
      throw new Error(`TTS audio conversion timed out after ${TTS_FFMPEG_CONVERT_TIMEOUT_MS}ms and was terminated.`, {
        cause: error,
      });
    }
    throw error;
  }
}

interface KokoroAttempt {
  wav?: Buffer;
  failure?: unknown;
}

const NOT_KOKORO: KokoroAttempt = {};

/** Kokoro's audio, or why it couldn't speak. Neither, when it isn't the chosen voice. */
async function tryKokoro(
  text: string,
  signal: AbortSignal | undefined,
  speak: SpeakWithKokoro | undefined,
): Promise<KokoroAttempt> {
  try {
    const wav = await speak?.(text, signal);
    return wav ? { wav } : NOT_KOKORO;
  } catch (failure) {
    // Nobody is waiting for it any more, so the basic voice must not start either.
    if (signal?.aborted) throw failure;
    return { failure };
  }
}

interface ReadyPiper {
  binaryPath: string;
  modelPath: string;
  configPath?: string;
}

async function requirePiper(
  input: SynthesizeSpeechInput,
  getTtsStatus: () => Promise<TtsRuntimeStatus>,
  kokoroFailure: unknown,
): Promise<ReadyPiper> {
  const status = await getTtsStatus();
  if (status.readiness !== "ready" || !status.binaryPath || !status.selectedVoiceModelPath) {
    throw kokoroFailure ?? new VoiceTtsNotReadyError();
  }
  const requested = input.voice?.trim();
  if (requested && status.selectedVoiceId && requested !== status.selectedVoiceId) {
    throw new Error(`Requested TTS voice ${requested} is not the installed voice (${status.selectedVoiceId}).`);
  }
  return {
    binaryPath: status.binaryPath,
    modelPath: status.selectedVoiceModelPath,
    configPath: status.selectedVoiceConfigPath,
  };
}

async function speakWithPiper(
  runProcess: TtsProcessRunner,
  piper: ReadyPiper,
  request: { text: string; wavPath: string; timeoutMs: number; signal?: AbortSignal },
): Promise<void> {
  const { text, wavPath, timeoutMs, signal } = request;
  const config = piper.configPath ? ["--config", piper.configPath] : [];
  try {
    await runProcess(piper.binaryPath, ["--model", piper.modelPath, ...config, "--output_file", wavPath], {
      timeoutMs,
      stdinText: text,
      signal,
    });
  } catch (error) {
    if (isProcessTimeoutError(error)) {
      throw new Error(`TTS synthesis timed out after ${timeoutMs}ms and was terminated.`, { cause: error });
    }
    throw error;
  }
}

/**
 * Speaks the given text with Kokoro or Piper and converts it to ogg/opus unless WAV is asked for. Throws when neither
 * voice is ready, a subprocess fails or times out, the audio is no longer wanted, or it exceeds the inline size cap.
 */
export async function synthesizeSpeech(
  input: SynthesizeSpeechInput,
  deps: SynthesizeSpeechDeps = {},
  speak?: SpeakWithKokoro,
): Promise<SynthesizeSpeechResult> {
  if (typeof input.text !== "string") {
    throw new Error("TTS synthesis requires text to be provided as a string.");
  }
  const text = truncateTtsText(input.text);
  if (!text) {
    throw new Error("TTS synthesis requires non-empty text.");
  }

  const getTtsStatus = deps.getTtsStatus ?? getManagedTtsRuntimeStatus;
  const runProcess = deps.runProcess ?? runTtsProcess;
  const getFfmpegPath = deps.getFfmpegPath ?? defaultGetFfmpegPath;

  const { signal } = input;
  const wantsWav = input.format === "wav";
  // Checked first, so no voice speaks a whole reply that then can't be converted.
  const ffmpegPath = wantsWav ? undefined : await getFfmpegPath();
  if (!wantsWav && !ffmpegPath) {
    throw new Error("TTS conversion requires ffmpeg. Install the managed voice runtime or set GOATCITADEL_FFMPEG_BIN.");
  }
  // Asking for a Piper voice by name rules Kokoro out.
  const kokoro = input.voice?.trim() ? NOT_KOKORO : await tryKokoro(text, signal, speak);
  const piper = kokoro.wav ? undefined : await requirePiper(input, getTtsStatus, kokoro.failure);

  const tempBase = path.join(os.tmpdir(), `goatcitadel-tts-${randomUUID()}`);
  const wavPath = `${tempBase}.wav`;
  const oggPath = `${tempBase}.ogg`;

  try {
    if (piper) {
      const timeoutMs = wantsWav ? PIPER_SYNTHESIZE_TIMEOUT_MS : PIPER_CHANNEL_SYNTHESIZE_TIMEOUT_MS;
      await speakWithPiper(runProcess, piper, { text, wavPath, timeoutMs, signal });
    } else if (ffmpegPath && kokoro.wav) {
      await fs.writeFile(wavPath, kokoro.wav);
    }
    if (ffmpegPath) await convertToOgg(runProcess, ffmpegPath, wavPath, oggPath, signal);

    const bytes = !ffmpegPath && kokoro.wav ? kokoro.wav : await fs.readFile(ffmpegPath ? oggPath : wavPath);
    if (bytes.length === 0) {
      throw new Error("TTS synthesis produced no audio output.");
    }
    if (bytes.length > MAX_TTS_OUTPUT_BYTES) {
      throw new Error(`TTS output exceeds the ${MAX_TTS_OUTPUT_BYTES} byte inline attachment limit.`);
    }
    return {
      bytesBase64: bytes.toString("base64"),
      mimeType: ffmpegPath ? "audio/ogg" : "audio/wav",
    };
  } finally {
    await Promise.allSettled([fs.rm(wavPath, { force: true }), fs.rm(oggPath, { force: true })]);
  }
}
