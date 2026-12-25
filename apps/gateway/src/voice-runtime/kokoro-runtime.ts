import type { VoiceKokoroStatus } from "@goatcitadel/contracts";
import {
  getKokoroVoice,
  isKokoroSupported,
  KOKORO_BUNDLE_ID,
  KOKORO_DOWNLOAD_BYTES,
  KOKORO_VOICES,
} from "./kokoro-catalog.js";
import { KokoroHelper } from "./kokoro-helper.js";
import { installKokoroFiles, kokoroFilesReady } from "./kokoro-installer.js";
import { kokoroSpeechText } from "./kokoro-speech-text.js";
import { isPiperSetByEnvironment, readManagedTtsManifest, updateManagedTtsManifest } from "./tts-status.js";
import { encodeWav } from "./wav.js";

/** After a piece fails twice, the rest of the reply goes straight to the next voice instead of waiting again. */
const REST_AFTER_FAILURE_MS = 60_000;
const SAMPLE_RATE = 24_000;
const SILENCE_SECONDS = 0.1;

/** A choice the operator can't make right now. The message is safe to show. */
export class KokoroVoiceError extends Error {
  public constructor(
    message: string,
    public readonly statusCode: 400 | 409,
  ) {
    super(message);
    this.name = "KokoroVoiceError";
  }
}

interface RunningInstall {
  readonly cancel: AbortController;
  /** The voice to use when it finishes. The operator can change it meanwhile. */
  voiceId: string;
  doneBytes: number;
  finished: Promise<void>;
}

export interface KokoroRuntimeDeps {
  /** Records a problem for the operator's diagnostics. The error may name files, so it never goes to the browser. */
  report: (event: string, message: string, error: unknown) => void;
  helper?: Pick<KokoroHelper, "speak" | "warm" | "stop">;
  installFiles?: typeof installKokoroFiles;
  filesReady?: () => Promise<boolean>;
  supported?: () => boolean;
  now?: () => number;
}

/** Owns Kokoro on this Gateway: its download, the chosen voice, and speaking with it. */
export class KokoroRuntime {
  private readonly report: KokoroRuntimeDeps["report"];
  private readonly helper: Pick<KokoroHelper, "speak" | "warm" | "stop">;
  private readonly installFiles: typeof installKokoroFiles;
  private readonly filesReady: () => Promise<boolean>;
  private readonly supported: () => boolean;
  private readonly now: () => number;
  private running: RunningInstall | undefined;
  /** The voice whose download failed, until the next try. */
  private failedVoiceId: string | undefined;
  private couldNotSpeak = false;
  private restingUntil = 0;
  private closed = false;

  public constructor(deps: KokoroRuntimeDeps) {
    this.report = deps.report;
    this.helper = deps.helper ?? new KokoroHelper();
    this.installFiles = deps.installFiles ?? installKokoroFiles;
    this.filesReady = deps.filesReady ?? kokoroFilesReady;
    this.supported = deps.supported ?? isKokoroSupported;
    this.now = deps.now ?? Date.now;
  }

  public async status(): Promise<VoiceKokoroStatus> {
    const supported = this.supported();
    const saved = await this.readSaved();
    const ready = saved !== undefined && (await this.filesReady());
    const running = this.running;
    const voiceId = running?.voiceId ?? this.failedVoiceId ?? saved?.voiceId;
    return {
      supported,
      state: running ? "downloading" : ready ? "installed" : saved ? "broken" : "not_installed",
      inUse: supported && ready && !running && saved.inUse && !isPiperSetByEnvironment(),
      ...(voiceId ? { voiceId } : {}),
      downloadBytes: KOKORO_DOWNLOAD_BYTES,
      ...(running ? { progress: { doneBytes: running.doneBytes, totalBytes: KOKORO_DOWNLOAD_BYTES } } : {}),
      ...(this.failedVoiceId ? { installFailed: true as const } : {}),
      ...(this.couldNotSpeak ? { couldNotSpeak: true as const } : {}),
      voices: [...KOKORO_VOICES],
    };
  }

  /** Starts the download and returns; it carries on by itself. If Kokoro is already here, only the voice changes. */
  public async install(voiceId: string): Promise<void> {
    this.requireKnownVoice(voiceId);
    if (!this.supported()) throw new KokoroVoiceError("Kokoro isn't available on this computer.", 409);
    if (!this.running && (await this.status()).state === "installed") return await this.saveVoice(voiceId);
    if (this.running) {
      this.running.voiceId = voiceId;
      return;
    }
    const running: RunningInstall = {
      cancel: new AbortController(),
      voiceId,
      doneBytes: 0,
      finished: Promise.resolve(),
    };
    this.running = running;
    this.failedVoiceId = undefined;
    running.finished = this.runInstall(running);
  }

  /** Stops the download, if there is one, and clears what it had written. */
  public async cancelInstall(): Promise<void> {
    const running = this.running;
    running?.cancel.abort();
    await running?.finished;
  }

  /** Uses a Kokoro voice from the next reply on, or the basic voice when given null. */
  public async chooseVoice(voiceId: string | null): Promise<void> {
    if (voiceId === null) {
      await updateManagedTtsManifest((current) =>
        current.kokoro ? { ...current, kokoro: { ...current.kokoro, inUse: false } } : current,
      );
      this.couldNotSpeak = false;
      return;
    }
    this.requireKnownVoice(voiceId);
    if (this.running) {
      this.running.voiceId = voiceId;
      return;
    }
    if ((await this.status()).state !== "installed") {
      throw new KokoroVoiceError("Download Kokoro before choosing one of its voices.", 409);
    }
    await this.saveVoice(voiceId);
  }

  /** WAV, or undefined when Kokoro isn't the chosen voice. Rejects when it is, but couldn't speak. */
  public async speak(text: string, signal?: AbortSignal): Promise<Buffer | undefined> {
    const { inUse, voiceId } = await this.status();
    if (!inUse || !voiceId || this.closed) return undefined;
    const spoken = kokoroSpeechText(text);
    if (!spoken) return encodeWav(new Float32Array(SAMPLE_RATE * SILENCE_SECONDS), SAMPLE_RATE);
    if (this.now() < this.restingUntil) throw new Error("Kokoro failed a moment ago, so another voice is used.");
    try {
      const wav = await this.speakTwice({ text: spoken, voiceId, signal });
      this.couldNotSpeak = false;
      return wav;
    } catch (error) {
      if (signal?.aborted) throw error;
      this.couldNotSpeak = true;
      this.restingUntil = this.now() + REST_AFTER_FAILURE_MS;
      this.report("voice.kokoro.speak_failed", "Kokoro could not speak; the next available voice is used.", error);
      throw error;
    }
  }

  /** Loads Kokoro ahead of the first reply, when it is the chosen voice. */
  public async warm(): Promise<void> {
    if ((await this.status()).inUse && !this.closed) this.helper.warm();
  }

  public async close(): Promise<void> {
    this.closed = true;
    await this.cancelInstall();
    await this.helper.stop();
  }

  private async speakTwice(request: { text: string; voiceId: string; signal?: AbortSignal }): Promise<Buffer> {
    try {
      return await this.helper.speak(request);
    } catch (error) {
      if (request.signal?.aborted || this.closed) throw error;
      return await this.helper.speak(request);
    }
  }

  private async runInstall(running: RunningInstall): Promise<void> {
    const { signal } = running.cancel;
    try {
      await this.installFiles({
        signal,
        onProgress: (doneBytes) => (running.doneBytes = doneBytes),
        beforeSwap: () => this.helper.stop(),
      });
      let saved: string;
      do {
        saved = running.voiceId;
        await this.saveVoice(saved);
      } while (running.voiceId !== saved);
    } catch (error) {
      if (!signal.aborted) {
        this.failedVoiceId = running.voiceId;
        this.report("voice.kokoro.install_failed", "Kokoro could not be downloaded.", error);
      }
    } finally {
      this.running = undefined;
    }
  }

  private async saveVoice(voiceId: string): Promise<void> {
    await updateManagedTtsManifest((current) => ({
      ...current,
      kokoro: {
        bundle: KOKORO_BUNDLE_ID,
        installedAt:
          current.kokoro?.bundle === KOKORO_BUNDLE_ID ? current.kokoro.installedAt : new Date().toISOString(),
        voiceId,
        inUse: true,
      },
    }));
    this.failedVoiceId = undefined;
    this.couldNotSpeak = false;
    this.restingUntil = 0;
    if (!isPiperSetByEnvironment()) this.helper.warm();
  }

  /** What the operator saved, if it is for this version and names a voice we know. */
  private async readSaved() {
    const kokoro = (await readManagedTtsManifest())?.kokoro;
    return kokoro?.bundle === KOKORO_BUNDLE_ID && getKokoroVoice(kokoro.voiceId) ? kokoro : undefined;
  }

  private requireKnownVoice(voiceId: string): void {
    if (!getKokoroVoice(voiceId)) throw new KokoroVoiceError("That voice isn't one of Kokoro's voices.", 400);
  }
}
