import { VOICE_SYNTHESIZE_MAX_CHARS } from "@goatcitadel/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  createReplySpeaker,
  speakableText,
  speakWithBrowserVoice,
  splitForSynthesis,
  VOICE_TALK_MAX_SPOKEN_CHARS,
} from "./voice-talk-speech";

describe("speakableText", () => {
  it("reads markdown as plain sentences", () => {
    expect(
      speakableText(
        "## Plan\n\n- **First**, open [the docs](https://example.com).\n- Run `pnpm test`.\n\n> Note: _done_.",
      ),
    ).toBe("Plan. First, open the docs. Run pnpm test. Note: done.");
  });

  it("does not read code blocks or bare links aloud", () => {
    expect(speakableText("Try this:\n```ts\nconst a = 1;\n```\nSee https://example.com/x for more.")).toBe(
      "Try this: The code is shown in Chat. See the link in Chat for more.",
    );
  });

  it("stops a very long reply and points to Chat", () => {
    const spoken = speakableText("word ".repeat(4_000));
    expect(spoken.length).toBeLessThanOrEqual(VOICE_TALK_MAX_SPOKEN_CHARS + 40);
    expect(spoken.endsWith("The rest is in Chat.")).toBe(true);
  });
});

describe("splitForSynthesis", () => {
  it("keeps every piece within the synthesis limit and splits between sentences", () => {
    const sentence = "This sentence is about sixty characters long, give or take. ";
    const pieces = splitForSynthesis(sentence.repeat(80).trim());
    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) {
      expect(piece.length).toBeLessThanOrEqual(VOICE_SYNTHESIZE_MAX_CHARS);
      expect(piece.endsWith(".")).toBe(true);
    }
  });

  it("splits a sentence with no breaks at the limit", () => {
    const pieces = splitForSynthesis("x".repeat(VOICE_SYNTHESIZE_MAX_CHARS + 10));
    expect(pieces.map((piece) => piece.length)).toEqual([VOICE_SYNTHESIZE_MAX_CHARS, 10]);
  });
});

describe("createReplySpeaker", () => {
  it("plays the reply through the computer's voice", async () => {
    const synthesize = vi.fn(async (text: string) => ({ bytesBase64: btoa(text), mimeType: "audio/wav" }));
    const play = vi.fn(async () => undefined);
    const speakWithBrowser = vi.fn(async () => undefined);
    await createReplySpeaker({ synthesize, play, speakWithBrowser }).speak(
      "Hello there.",
      new AbortController().signal,
    );
    expect(synthesize).toHaveBeenCalledWith("Hello there.");
    expect(play).toHaveBeenCalledOnce();
    expect(speakWithBrowser).not.toHaveBeenCalled();
  });

  it("falls back to the browser's voice when the computer can't speak", async () => {
    const synthesize = vi.fn(async () => {
      throw new Error("not installed");
    });
    const play = vi.fn(async () => undefined);
    const speakWithBrowser = vi.fn(async () => undefined);
    await createReplySpeaker({ synthesize, play, speakWithBrowser }).speak("Hello.", new AbortController().signal);
    expect(speakWithBrowser).toHaveBeenCalledWith("Hello.", expect.any(AbortSignal));
    expect(play).not.toHaveBeenCalled();
  });

  it("stops between pieces once interrupted", async () => {
    const stop = new AbortController();
    const synthesize = vi.fn(async (text: string) => ({ bytesBase64: btoa(text.slice(0, 4)), mimeType: "audio/wav" }));
    const play = vi.fn(async () => stop.abort());
    const long = "This sentence is about sixty characters long, give or take. ".repeat(80);
    await createReplySpeaker({ synthesize, play, speakWithBrowser: vi.fn() }).speak(long, stop.signal);
    expect(play).toHaveBeenCalledOnce();
  });
});

describe("reply speech failures", () => {
  it("falls back to the browser's voice when the computer's audio can't be played", async () => {
    const synthesize = vi.fn(async () => ({ bytesBase64: "AA==", mimeType: "audio/wav" }));
    const play = vi.fn(async () => {
      throw new Error("The reply couldn't be played.");
    });
    const speakWithBrowser = vi.fn(async () => undefined);
    await createReplySpeaker({ synthesize, play, speakWithBrowser }).speak("Hello.", new AbortController().signal);
    expect(speakWithBrowser).toHaveBeenCalledWith("Hello.", expect.any(AbortSignal));
  });

  it("does not fall back once interrupted", async () => {
    const stop = new AbortController();
    const synthesize = vi.fn(async () => ({ bytesBase64: "AA==", mimeType: "audio/wav" }));
    const play = vi.fn(async () => {
      stop.abort();
      throw new Error("aborted");
    });
    const speakWithBrowser = vi.fn(async () => undefined);
    await createReplySpeaker({ synthesize, play, speakWithBrowser }).speak("Hello.", stop.signal);
    expect(speakWithBrowser).not.toHaveBeenCalled();
  });

  function installSpeech() {
    const spoken: Array<{ onend: (() => void) | null; onerror: ((event: { error: string }) => void) | null }> = [];
    const synthesis = { cancel: vi.fn(), speak: vi.fn((utterance) => spoken.push(utterance)) };
    class Utterance {
      onend: (() => void) | null = null;
      onerror: ((event: { error: string }) => void) | null = null;
      constructor(readonly text: string) {}
    }
    vi.stubGlobal("window", { speechSynthesis: synthesis, SpeechSynthesisUtterance: Utterance });
    return { spoken, synthesis };
  }

  it("reports a browser voice that fails instead of claiming it read the reply", async () => {
    const { spoken } = installSpeech();
    const done = speakWithBrowserVoice("Hello.", new AbortController().signal);
    spoken[0]?.onerror?.({ error: "synthesis-failed" });
    await expect(done).rejects.toThrow("The reply couldn't be read aloud.");
    vi.unstubAllGlobals();
  });

  it("stays quiet when the browser voice is interrupted", async () => {
    const { spoken } = installSpeech();
    const stop = new AbortController();
    const done = speakWithBrowserVoice("Hello.", stop.signal);
    stop.abort();
    spoken[0]?.onerror?.({ error: "interrupted" });
    await expect(done).resolves.toBeUndefined();
    vi.unstubAllGlobals();
  });
});
