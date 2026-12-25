import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { KOKORO_HELPER_FLAG, type KokoroHelperReply, type KokoroHelperRequest } from "./kokoro-helper-messages.js";
import { encodeWav } from "./wav.js";

/**
 * The speech helper: a process of its own that loads the Kokoro model and speaks one request at a time. The Gateway
 * starts it with the installed folder as its last argument. It ends when its connection to the Gateway closes.
 */

interface Audio {
  samples: Float32Array;
  sampleRate: number;
}

/** The part of sherpa-onnx-node 1.13.8 used here. */
interface SpeechEngine {
  generateAsync(request: {
    text: string;
    enableExternalBuffer: boolean;
    generationConfig: { sid: number; speed: number; silenceScale: number; extra: { lang: string } };
    /** Called after each sentence. Returning false stops after the next one, which the engine has begun by then. */
    onProgress: () => boolean;
  }): Promise<Audio>;
}

interface SpeechLibrary {
  OfflineTts: { createAsync(config: unknown): Promise<SpeechEngine> };
}

const MAX_THREADS = 4;
/** Enough to say what went wrong. A library's own message can be very long. */
const MAX_PROBLEM_CHARS = 500;

async function loadEngine(installDir: string): Promise<SpeechEngine> {
  const requireInstalled = createRequire(path.join(installDir, "node_modules", "index.js"));
  const { OfflineTts } = requireInstalled("sherpa-onnx-node") as SpeechLibrary;
  const model = path.join(installDir, "model");
  return await OfflineTts.createAsync({
    model: {
      kokoro: {
        model: path.join(model, "model.onnx"),
        voices: path.join(model, "voices.bin"),
        tokens: path.join(model, "tokens.txt"),
        dataDir: path.join(model, "espeak-ng-data"),
        // Needed at start because no dictionary is given. Each request then names its own accent.
        lang: "en-us",
      },
      numThreads: Math.max(1, Math.min(MAX_THREADS, Math.floor(os.availableParallelism() / 2))),
      provider: "cpu",
    },
    // One sentence at a time, so an unwanted reply can stop between sentences.
    maxNumSentences: 1,
  });
}

function describe(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, MAX_PROBLEM_CHARS);
}

function start(installDir: string): void {
  const reply = (message: KokoroHelperReply) => process.send?.(message);
  try {
    // Windows otherwise runs this hidden process on the slow cores of some processors, at about half the speed.
    os.setPriority(os.constants.priority.PRIORITY_ABOVE_NORMAL);
  } catch {
    // Optional: where this is not allowed, speech still works, only slower.
  }
  process.once("disconnect", () => process.exit(0));

  const engine = loadEngine(installDir);
  engine.then(
    () => reply({ type: "ready" }),
    (error: unknown) => {
      const reason: KokoroHelperReply = { type: "unusable", message: describe(error) };
      process.send?.(reason, () => process.exit(1));
    },
  );
  /** The last request the Gateway gave up on. One is enough: the next comes only after this one is answered. */
  let unwanted: number | undefined;

  async function speak(request: Extract<KokoroHelperRequest, { type: "speak" }>): Promise<void> {
    const { id, text, speakerId, lang } = request;
    try {
      const loaded = await engine;
      const audio =
        unwanted === id
          ? undefined
          : await loaded.generateAsync({
              text,
              enableExternalBuffer: false,
              // The engine's own default shortens the pauses between sentences to a fifth.
              generationConfig: { sid: speakerId, speed: 1, silenceScale: 1, extra: { lang } },
              onProgress: () => {
                reply({ type: "progress", id });
                return unwanted !== id;
              },
            });
      if (!audio || unwanted === id) reply({ type: "cancelled", id });
      else if (audio.samples.length === 0) reply({ type: "failed", id, message: "Kokoro made no sound." });
      else reply({ type: "audio", id, wav: encodeWav(audio.samples, audio.sampleRate) });
    } catch (error) {
      reply({ type: "failed", id, message: describe(error) });
    }
  }

  process.on("message", (message: KokoroHelperRequest) => {
    if (message.type === "cancel") unwanted = message.id;
    else speak(message).catch(() => process.exit(1));
  });
}

const flag = process.argv.indexOf(KOKORO_HELPER_FLAG);
const installDir = process.argv[flag + 1];
if (flag > 0 && installDir) start(installDir);
