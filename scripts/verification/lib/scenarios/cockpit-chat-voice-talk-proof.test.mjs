import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  MIN_TRANSCRIBE_BASE64_CHARS,
  analyzeWav,
  buildFakeSpeechWav,
  inspectTranscribeBody,
  summarizeChatStreamEvents,
} from "./cockpit-chat-voice-talk-audio.mjs";
import { runCockpitChatVoiceTalkProof } from "./cockpit-chat-voice-talk-proof.mjs";

test("the fake microphone file is 16-bit mono PCM: quiet, speech-loud, then longer quiet than Talk's 3 s turn end", () => {
  const wav = buildFakeSpeechWav({ sampleRate: 16_000 });
  const info = analyzeWav(wav);
  assert.equal(info.sampleRate, 16_000);
  assert.equal(info.channels, 1);
  assert.equal(info.bitsPerSample, 16);
  assert.equal(info.durationSeconds, 11.5);
  assert.ok(info.peakFrameRms > 0.1, `tone is loud: ${info.peakFrameRms}`);
  // 1.5 s of tone in 80 ms frames, give or take the frames the fade edges and boundaries straddle.
  assert.ok(info.loudFrames >= 17 && info.loudFrames <= 21, `loud frames: ${info.loudFrames}`);
  const quietLead = analyzeWav(buildFakeSpeechWav({ sampleRate: 16_000, toneSeconds: 0 }));
  assert.equal(quietLead.loudFrames, 0);
  assert.equal(quietLead.peakFrameRms, 0);
});

test("the default fake microphone file is 48 kHz", () => {
  assert.equal(analyzeWav(buildFakeSpeechWav()).sampleRate, 48_000);
});

const body = (wav, extra = {}) =>
  JSON.stringify({ bytesBase64: Buffer.from(wav).toString("base64"), mimeType: "audio/wav", ...extra });

test("the transcribe check accepts a captured clip with speech in it", () => {
  const wav = buildFakeSpeechWav({ sampleRate: 16_000, leadSilenceSeconds: 0.4, tailSilenceSeconds: 3 });
  const evidence = inspectTranscribeBody(body(wav));
  assert.ok(evidence.base64Chars >= MIN_TRANSCRIBE_BASE64_CHARS);
  assert.ok(evidence.loudFrames > 0);
  assert.equal(evidence.sampleRate, 16_000);
});

test("the transcribe check refuses bodies that do not prove capture", () => {
  assert.throws(() => inspectTranscribeBody("not json"), /not JSON/);
  assert.throws(() => inspectTranscribeBody(JSON.stringify({ mimeType: "audio/wav" })), /bytesBase64/);
  const speech = buildFakeSpeechWav({ sampleRate: 16_000, leadSilenceSeconds: 0.4, tailSilenceSeconds: 3 });
  assert.throws(() => inspectTranscribeBody(body(speech, { mimeType: "audio/webm" })), /WAV/);
  const short = buildFakeSpeechWav({ sampleRate: 16_000, leadSilenceSeconds: 0, tailSilenceSeconds: 0.2 });
  assert.throws(() => inspectTranscribeBody(body(short)), /too short/);
  const silent = buildFakeSpeechWav({ sampleRate: 16_000, toneSeconds: 0, tailSilenceSeconds: 4 });
  assert.throws(() => inspectTranscribeBody(body(silent)), /no frame above speech level/);
  const notWav = Buffer.alloc(200_000, 7);
  assert.throws(() => inspectTranscribeBody(body(notWav)), /RIFF/);
});

test("the proof always tears down what it started when setup fails", async () => {
  const closed = [];
  const deps = {
    startDeterministicLlmStub: async () => {
      throw new Error("stub refused");
    },
    stopVerificationStack: async () => closed.push("stack"),
  };
  const artifactRoot = await mkdtemp(path.join(tmpdir(), "voice-talk-proof-unit-"));
  try {
    await assert.rejects(runCockpitChatVoiceTalkProof({ runId: "unit", artifactRoot }, deps), /stub refused/);
    assert.deepEqual(closed, [], "nothing was started, so nothing is stopped");
  } finally {
    await rm(artifactRoot, { recursive: true, force: true });
  }
});

test("stream summaries keep each event's order, status and text length", () => {
  const stream = [
    'data: {"type":"message_start"}',
    "",
    'data: {"type":"delta","delta":"The proof"}',
    'data: {"type":"trace_update","trace":{"status":"completed"}}',
    'data: {"type":"message_done","content":"The proof word is lobster."}',
    "data: not json",
    "id: 1",
    'data: {"type":"done"}',
  ].join("\n");
  assert.equal(
    summarizeChatStreamEvents(stream),
    "message_start delta:9 trace_update:completed message_done:26 unparsed done",
  );
  assert.equal(summarizeChatStreamEvents(undefined), "");
});
