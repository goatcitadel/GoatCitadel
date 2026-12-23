import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeWav } from "./cockpit-chat-voice-talk-audio.mjs";
import { buildMicrophoneClips, decodeWav, encodeWav, resolveWhisper } from "./cockpit-talk-real-speech-audio.mjs";

test("whisper comes from the Gateway's overrides, then an install's manifest, and is asked for when missing", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "talk-real-speech-unit-"));
  try {
    const overrides = { GOATCITADEL_WHISPER_CPP_BIN: "w.exe", GOATCITADEL_WHISPER_CPP_MODEL_PATH: "m.bin" };
    assert.deepEqual(await resolveWhisper(overrides, home), { binary: "w.exe", model: "m.bin" });
    await assert.rejects(resolveWhisper({}, home), /Voice setup/);
    const voiceDir = path.join(home, "GoatCitadel", "tools", "voice");
    await mkdir(voiceDir, { recursive: true });
    const manifest = {
      selectedModelId: "base.en",
      models: [{ modelId: "base.en", filePath: "base.bin" }],
      whisper: { binaryPath: "cli.exe" },
    };
    await writeFile(path.join(voiceDir, "manifest.json"), JSON.stringify(manifest));
    assert.deepEqual(await resolveWhisper({ LOCALAPPDATA: home }, home), { binary: "cli.exe", model: "base.bin" });
    const modelOnly = { LOCALAPPDATA: home, GOATCITADEL_WHISPER_CPP_MODEL_PATH: "m.bin" };
    assert.deepEqual(await resolveWhisper(modelOnly, home), { binary: "cli.exe", model: "m.bin" });
    const binaryOnly = { LOCALAPPDATA: home, GOATCITADEL_WHISPER_CPP_BIN: "w.exe" };
    assert.deepEqual(await resolveWhisper(binaryOnly, home), { binary: "w.exe", model: "base.bin" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("microphone clips are loud enough to start a turn and round-trip through WAV", () => {
  const question = Float32Array.from({ length: 48_000 }, (_, index) => 0.3 * Math.sin(index / 20));
  for (const [name, samples] of Object.entries(buildMicrophoneClips(question))) {
    const wav = encodeWav(samples);
    assert.ok(analyzeWav(wav).loudFrames > 3, `${name} is loud enough`);
    assert.equal(decodeWav(wav).length, samples.length);
  }
});
