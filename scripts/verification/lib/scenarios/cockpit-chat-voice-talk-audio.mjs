import assert from "node:assert/strict";

export const VOICE_PROOF_TRANSCRIPT = "what is the proof word";
export const VOICE_PROOF_REPLY = "The proof word is lobster.";
/** Talk's capture runs at 16 kHz mono 16-bit, so one second of audio is 32,000 bytes (about 42,700 base64 chars). */
export const MIN_TRANSCRIBE_BASE64_CHARS = 100_000;
/** voice-talk-loop.ts counts a frame as speech at an RMS of 0.01 or more. */
const SPEECH_RMS = 0.01;
const CAPTURE_FRAME_SAMPLES = 1_280;
export const BLOCKED_DETAIL = "Allow it for this site in your browser, then try again.";
export const LISTENING_DETAIL = "Microphone on. Sends after 3 seconds of quiet.";

/**
 * A fake microphone file for Chromium (which loops it): quiet lead-in so the Listening strip can be captured, a loud
 * amplitude-modulated tone the loop reads as speech (it needs 0.15 s above RMS 0.01), then more quiet than the loop's
 * 3 s end-of-turn silence.
 */
export function buildFakeSpeechWav({
  sampleRate = 48_000,
  leadSilenceSeconds = 3,
  toneSeconds = 1.5,
  tailSilenceSeconds = 7,
  amplitude = 0.4,
  frequency = 220,
} = {}) {
  const lead = Math.round(leadSilenceSeconds * sampleRate);
  const tone = Math.round(toneSeconds * sampleRate);
  const total = lead + tone + Math.round(tailSilenceSeconds * sampleRate);
  const dataBytes = total * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write("WAVEfmt ", 8, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(dataBytes, 40);
  for (let index = 0; index < tone; index += 1) {
    const t = index / sampleRate;
    // A syllable-rate envelope and two partials keep noise suppression from treating it as a steady hum.
    const envelope = 0.65 + 0.35 * Math.sin(2 * Math.PI * 4 * t);
    const edge = Math.min(1, index / (0.02 * sampleRate), (tone - index) / (0.02 * sampleRate));
    const sample =
      amplitude *
      envelope *
      edge *
      (0.7 * Math.sin(2 * Math.PI * frequency * t) + 0.3 * Math.sin(2 * Math.PI * frequency * 2.5 * t));
    wav.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample)) * 32_767), 44 + (lead + index) * 2);
  }
  return wav;
}

/** Reads a 16-bit PCM mono WAV and reports its length and the loudest capture-sized frame. */
export function analyzeWav(bytes) {
  const wav = Buffer.from(bytes);
  assert.ok(wav.length >= 44, "WAV is shorter than its header");
  assert.equal(wav.toString("ascii", 0, 4), "RIFF", "WAV must start with RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE", "WAV must be a WAVE file");
  const channels = wav.readUInt16LE(22);
  const sampleRate = wav.readUInt32LE(24);
  const bitsPerSample = wav.readUInt16LE(34);
  assert.equal(wav.readUInt16LE(20), 1, "WAV must be PCM");
  assert.equal(bitsPerSample, 16, "WAV must be 16-bit");
  assert.equal(channels, 1, "WAV must be mono");
  assert.equal(wav.toString("ascii", 36, 40), "data", "WAV data chunk must follow the format chunk");
  const samples = Math.floor(Math.min(wav.readUInt32LE(40), wav.length - 44) / 2);
  let peakFrameRms = 0;
  let loudFrames = 0;
  for (let start = 0; start < samples; start += CAPTURE_FRAME_SAMPLES) {
    const end = Math.min(samples, start + CAPTURE_FRAME_SAMPLES);
    let sum = 0;
    for (let index = start; index < end; index += 1) sum += (wav.readInt16LE(44 + index * 2) / 32_768) ** 2;
    const rms = Math.sqrt(sum / (end - start));
    peakFrameRms = Math.max(peakFrameRms, rms);
    if (rms >= SPEECH_RMS) loudFrames += 1;
  }
  return {
    sampleRate,
    channels,
    bitsPerSample,
    samples,
    durationSeconds: samples / sampleRate,
    peakFrameRms,
    loudFrames,
  };
}

/** Checks that a transcribe request body carries real captured speech, not an empty or silent clip. */
export function inspectTranscribeBody(rawBody, { minBase64Chars = MIN_TRANSCRIBE_BASE64_CHARS } = {}) {
  let body;
  try {
    body = JSON.parse(rawBody ?? "");
  } catch {
    throw new Error("Transcribe request body is not JSON");
  }
  assert.equal(typeof body?.bytesBase64, "string", "Transcribe request must carry bytesBase64");
  assert.equal(body.mimeType, "audio/wav", "Talk sends WAV audio");
  assert.ok(
    body.bytesBase64.length >= minBase64Chars,
    `Transcribe audio is too short: ${body.bytesBase64.length} base64 chars, expected at least ${minBase64Chars}`,
  );
  const wav = analyzeWav(Buffer.from(body.bytesBase64, "base64"));
  assert.ok(wav.loudFrames > 0, `Transcribe audio has no frame above speech level (peak RMS ${wav.peakFrameRms})`);
  return { base64Chars: body.bytesBase64.length, ...wav };
}

/** Records what Talk hands to the browser voice, and ends each utterance at once (headless has no audio out). */
export function installSpeechRecorder() {
  const record = { spoken: [], nativeSpeechSynthesis: typeof window.speechSynthesis !== "undefined" };
  window.__voiceTalkProof = record;
  if (typeof window.SpeechSynthesisUtterance === "undefined") {
    window.SpeechSynthesisUtterance = class extends window.EventTarget {
      constructor(text) {
        super();
        this.text = text;
        this.onend = null;
        this.onerror = null;
        this.addEventListener("end", (event) => this.onend?.(event));
      }
    };
  }
  const speak = (utterance) => {
    record.spoken.push(utterance.text);
    setTimeout(() => utterance.dispatchEvent(new window.Event("end")), 50);
  };
  if (record.nativeSpeechSynthesis) window.speechSynthesis.speak = speak;
  else window.speechSynthesis = { speak, cancel() {}, pause() {}, resume() {}, getVoices: () => [] };
}

export function rejectMicrophone() {
  const reject = () => Promise.reject(new window.DOMException("Permission denied", "NotAllowedError"));
  if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = reject;
}

/**
 * One line per Chat send stream: each event's type with the status, content length or delta length it carries, e.g.
 * `message_start trace_update:running delta:10 trace_update:completed message_done:26 done`.
 */
export function summarizeChatStreamEvents(text) {
  return String(text ?? "")
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => {
      let event;
      try {
        event = JSON.parse(line.slice(6));
      } catch {
        return "unparsed";
      }
      const status = event.status ?? event.trace?.status;
      const length = typeof event.content === "string" ? event.content.length : event.delta?.length;
      return [event.type, status, length].filter((part) => part !== undefined).join(":");
    })
    .join(" ");
}
