import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

interface Processor {
  port: { postMessage: (data: Float32Array) => void };
  process: (inputs: Float32Array[][]) => boolean;
}

/** Runs the worklet script with the globals an AudioWorkletGlobalScope provides. */
function loadProcessor(sampleRate: number) {
  const source = readFileSync(fileURLToPath(new URL("../public/voice-capture-worklet.js", import.meta.url)), "utf8");
  const registered = new Map<string, new (options: unknown) => Processor>();
  class AudioWorkletProcessor {
    port = { postMessage: (_data: Float32Array) => undefined };
  }
  new Function("AudioWorkletProcessor", "registerProcessor", "sampleRate", source)(
    AudioWorkletProcessor,
    (name: string, ctor: new (options: unknown) => Processor) => registered.set(name, ctor),
    sampleRate,
  );
  const Ctor = registered.get("goatcitadel-voice-capture");
  if (!Ctor) throw new Error("processor not registered");
  const processor = new Ctor({});
  const frames: Float32Array[] = [];
  processor.port.postMessage = (frame) => frames.push(frame);
  return { processor, frames };
}

function feed(processor: Processor, samples: number, value: (index: number) => number) {
  for (let start = 0; start < samples; start += 128) {
    const block = Float32Array.from({ length: Math.min(128, samples - start) }, (_, i) => value(start + i));
    expect(processor.process([[block]])).toBe(true);
  }
}

describe("voice capture worklet", () => {
  it("posts 16 kHz frames of 1,280 samples from 48 kHz audio", () => {
    const { processor, frames } = loadProcessor(48_000);
    feed(processor, 48_000, () => 0.5);
    expect(frames).toHaveLength(12);
    expect(frames.every((frame) => frame.length === 1_280)).toBe(true);
    expect(frames[0]?.[0]).toBeCloseTo(0.5);
  });

  it("passes 16 kHz audio through unchanged", () => {
    const { processor, frames } = loadProcessor(16_000);
    feed(processor, 2_560, (index) => (index % 2 === 0 ? 0.25 : -0.25));
    expect(frames).toHaveLength(2);
    expect(Array.from(frames[0]?.slice(0, 4) ?? [])).toEqual([0.25, -0.25, 0.25, -0.25]);
  });

  it("handles a rate that is not a whole multiple of 16 kHz", () => {
    const { processor, frames } = loadProcessor(44_100);
    feed(processor, 44_100, () => -0.5);
    expect(frames.length).toBe(12);
    expect(frames[3]?.[100]).toBeCloseTo(-0.5);
  });

  it("keeps running when the microphone sends no channel", () => {
    const { processor, frames } = loadProcessor(48_000);
    expect(processor.process([[]])).toBe(true);
    expect(processor.process([])).toBe(true);
    expect(frames).toHaveLength(0);
  });
});
