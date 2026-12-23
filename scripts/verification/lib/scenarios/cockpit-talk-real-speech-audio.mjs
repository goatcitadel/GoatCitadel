import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const SAMPLE_RATE = 48_000;

/** Finds an installed whisper.cpp and model: each from the Gateway's own override, or else an install's manifest. */
export async function resolveWhisper(env = process.env, home = os.homedir()) {
  const override = {
    binary: env.GOATCITADEL_WHISPER_CPP_BIN?.trim(),
    model: env.GOATCITADEL_WHISPER_CPP_MODEL_PATH?.trim(),
  };
  if (override.binary && override.model) return override;
  const homes = [
    env.GOATCITADEL_HOME?.trim(),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "GoatCitadel"),
    path.join(home, ".GoatCitadel"),
  ].filter(Boolean);
  for (const candidate of homes) {
    const manifest = await fs
      .readFile(path.join(candidate, "tools", "voice", "manifest.json"), "utf8")
      .then(JSON.parse)
      .catch(() => undefined);
    const selected = manifest?.models?.find((item) => item.modelId === manifest.selectedModelId)?.filePath;
    const binary = override.binary || manifest?.whisper?.binaryPath;
    const model = override.model || selected;
    if (binary && model) return { binary, model };
  }
  throw new Error(
    "This check needs the real speech-to-text runtime. Install it from Settings › Advanced › Voice setup, or set GOATCITADEL_WHISPER_CPP_BIN and GOATCITADEL_WHISPER_CPP_MODEL_PATH.",
  );
}

/** Speaks `text` with Windows' built-in voice into a 48 kHz mono WAV and returns its samples. */
export async function synthesizeQuestion(text, wavPath) {
  if (process.platform !== "win32") throw new Error("This check makes its speech with Windows' built-in voice.");
  const script = [
    "Add-Type -AssemblyName System.Speech",
    "$voice = New-Object System.Speech.Synthesis.SpeechSynthesizer",
    "$format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(48000, 'Sixteen', 'Mono')",
    "$voice.SetOutputToWaveFile($env:TALK_WAV_PATH, $format)",
    "$voice.Speak($env:TALK_WAV_TEXT)",
    "$voice.Dispose()",
  ].join("; ");
  await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true,
    env: { ...process.env, TALK_WAV_PATH: wavPath, TALK_WAV_TEXT: text },
  });
  return decodeWav(await fs.readFile(wavPath));
}

export function decodeWav(wav) {
  const data = wav.indexOf("data", 12, "ascii");
  if (data < 0) throw new Error("WAV has no data chunk");
  const samples = Math.floor(Math.min(wav.readUInt32LE(data + 4), wav.length - data - 8) / 2);
  return Float32Array.from({ length: samples }, (_, index) => wav.readInt16LE(data + 8 + index * 2) / 32_768);
}

export function encodeWav(samples) {
  const wav = Buffer.alloc(44 + samples.length * 2);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + samples.length * 2, 4);
  wav.write("WAVEfmt ", 8, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(SAMPLE_RATE, 24);
  wav.writeUInt32LE(SAMPLE_RATE * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((sample, index) =>
    wav.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample)) * 32_767), 44 + index * 2),
  );
  return wav;
}

const clip = (seconds, sampleAt = () => 0) =>
  Float32Array.from({ length: Math.round(seconds * SAMPLE_RATE) }, (_, index) => sampleAt(index / SAMPLE_RATE));

function join(...clips) {
  const joined = new Float32Array(clips.reduce((total, item) => total + item.length, 0));
  let offset = 0;
  for (const item of clips) {
    joined.set(item, offset);
    offset += item.length;
  }
  return joined;
}

/** The same noise on every run, so a result can be repeated. */
function seededNoise(seed = 7) {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) & 0x7fffffff;
    return state / 0x3fffffff - 1;
  };
}

/** Fake microphone files. Chromium loops each one, so each ends in more quiet than Talk's 3 s turn end. */
export function buildMicrophoneClips(question) {
  const noise = seededNoise();
  const lead = clip(3);
  const tail = clip(9);
  const keystroke = () =>
    join(
      clip(0.17, (time) => noise() * 0.35 * Math.exp(-time * 8)),
      clip(0.12),
    );
  return {
    speech: join(lead, question, tail),
    // Talk hears the fan alone for longer than a turn end before anyone speaks. The fan is loud enough that what the
    // browser's own noise suppression leaves of it is still above Talk's quiet-room level.
    fan: join(clip(7), question, tail).map((sample) => sample + noise() * 0.2),
    typing: join(lead, ...Array.from({ length: 14 }, keystroke), tail),
    beep: join(
      lead,
      clip(0.5, (time) => 0.25 * Math.sin(2 * Math.PI * 880 * time)),
      tail,
    ),
  };
}
