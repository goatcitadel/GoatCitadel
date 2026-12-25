import { afterEach, describe, expect, it, vi } from "vitest";
import { KOKORO_FILES, KOKORO_VOICES, getKokoroVoice, isKokoroSupported, kokoroSpeaker } from "./kokoro-catalog.js";

afterEach(() => vi.unstubAllGlobals());

describe("Kokoro catalog", () => {
  it("offers 28 voices whose speaker numbers follow the model's own order", () => {
    expect(KOKORO_VOICES).toHaveLength(28);
    const inModelOrder = KOKORO_VOICES.map((voice) => voice.id).sort();
    expect(inModelOrder.map((id) => kokoroSpeaker(id).speakerId)).toEqual(inModelOrder.map((_id, index) => index));
    expect(KOKORO_VOICES[0]).toMatchObject({ id: "af_heart", name: "Heart", accent: "American", group: "women" });
  });

  it("speaks British voices with a British accent", () => {
    expect(kokoroSpeaker("bf_emma")).toEqual({ speakerId: 21, lang: "en-gb-x-rp" });
    expect(kokoroSpeaker("am_michael").lang).toBe("en-us");
    expect(getKokoroVoice("af_nobody")).toBeUndefined();
    expect(() => kokoroSpeaker("af_nobody")).toThrow("Unknown Kokoro voice");
  });

  it("pins every file to one version and checksum", () => {
    for (const file of KOKORO_FILES) {
      expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(file.url).toMatch(/-1\.13\.8\.tgz$|\/resolve\/f7b96bb6bef5c5da4d3aa4f4e0498fbbf62dc78b\//);
      expect(file.path).not.toMatch(/\.\.|^\/|lexicon/);
    }
    expect(new Set(KOKORO_FILES.map((file) => file.path)).size).toBe(KOKORO_FILES.length);
  });

  it("is offered only where someone has heard it work", () => {
    expect(isKokoroSupported("win32", "x64")).toBe(true);
    expect(isKokoroSupported("win32", "arm64")).toBe(false);
    expect(isKokoroSupported("darwin", "arm64")).toBe(false);
    expect(isKokoroSupported("linux", "x64")).toBe(false);
  });
});
