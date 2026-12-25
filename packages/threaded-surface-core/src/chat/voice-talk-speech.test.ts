import { describe, expect, it, vi } from "vitest";
import {
  createReplySpeaker,
  speakableText,
  speakWithBrowserVoice,
  splitForSpeech,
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

describe("splitForSpeech", () => {
  const sentence = "This sentence is about sixty characters long, give or take a few.";

  it("starts with one short piece, then uses longer ones", () => {
    const pieces = splitForSpeech(Array(12).fill(sentence).join(" "));
    expect(pieces[0]).toBe(sentence);
    expect(pieces[1]).toBe([sentence, sentence, sentence].join(" "));
    expect(pieces.join(" ")).toBe(Array(12).fill(sentence).join(" "));
    expect(Math.max(...pieces.map((piece) => piece.length))).toBeLessThanOrEqual(250);
  });

  it("joins tiny opening sentences, so the next piece has time to be made", () => {
    expect(splitForSpeech(`Done. All good. ${sentence} ${sentence}`)).toEqual([
      `Done. All good. ${sentence}`,
      sentence,
    ]);
  });

  it("keeps a short reply whole", () => {
    expect(splitForSpeech(" Hello there. All done! ")).toEqual(["Hello there. All done!"]);
    expect(splitForSpeech("  ")).toEqual([]);
  });

  it("does not take a title, an abbreviation or an initial for the end of a sentence", () => {
    const start = "The appointment for the whole family is on Thursday with";
    expect(splitForSpeech(`${start} Dr. Nguyen at noon. Bring a card.`)).toEqual([
      `${start} Dr. Nguyen at noon.`,
      "Bring a card.",
    ]);
    expect(splitForSpeech(`${start} J. R. Smith, e.g. at noon. Bye.`)[0]).toBe(`${start} J. R. Smith, e.g. at noon.`);
  });

  it("keeps a closing quote with its sentence", () => {
    const quoted = "The message that arrived last night only said “everything is ready.”";
    expect(splitForSpeech(`${quoted} Then it stopped.`)).toEqual([quoted, "Then it stopped."]);
  });

  it("cuts an overlong sentence at a comma, then between words, and never inside a number", () => {
    const clause = "a fairly long clause with 1,000 things in it";
    const byComma = splitForSpeech(`${Array(9).fill(clause).join(", ")}.`);
    expect(byComma.slice(0, -1).every((piece) => piece.endsWith("in it,"))).toBe(true);
    const words = "word ".repeat(120).trim();
    expect(splitForSpeech(words).join(" ")).toBe(words);
    expect(splitForSpeech("x".repeat(260)).map((piece) => piece.length)).toEqual([250, 10]);
  });

  it.each(["$10 million more.", "100 - 25 more."])("does not cut inside %s", (amount) => {
    const start = `${"word ".repeat(47)}about`;
    expect(splitForSpeech(`${start} ${amount}`)).toEqual([start, amount]);
  });

  it("cuts a long run of numbers between two of them", () => {
    const numbers = "1234 ".repeat(60).trim();
    const pieces = splitForSpeech(numbers);
    expect(pieces.length).toBe(2);
    expect(pieces.join(" ")).toBe(numbers);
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
    expect(synthesize).toHaveBeenCalledWith("Hello there.", expect.any(AbortSignal));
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
  it("stops a piece still being made, without another voice taking over", async () => {
    const stop = new AbortController();
    const synthesize = vi.fn(
      (_text: string, signal: AbortSignal) =>
        new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    );
    const speakWithBrowser = vi.fn(async () => undefined);
    const done = createReplySpeaker({ synthesize, play: vi.fn(), speakWithBrowser }).speak("Hello.", stop.signal);
    stop.abort();
    await done;
    expect(speakWithBrowser).not.toHaveBeenCalled();
  });

  it("reads only the unread rest with the browser's voice", async () => {
    const first = "The first sentence is long enough to be played all on its own.";
    const synthesize = vi
      .fn(async () => ({ bytesBase64: "AA==", mimeType: "audio/wav" }))
      .mockResolvedValueOnce({ bytesBase64: "AA==", mimeType: "audio/wav" })
      .mockRejectedValueOnce(new Error("crashed"));
    const speakWithBrowser = vi.fn(async () => undefined);
    const play = vi.fn(async () => undefined);
    const speaker = createReplySpeaker({ synthesize, play, speakWithBrowser });
    await speaker.speak(`${first} And the rest.`, new AbortController().signal);
    expect(play).toHaveBeenCalledOnce();
    expect(speakWithBrowser).toHaveBeenCalledWith("And the rest.", expect.any(AbortSignal));
  });

  it("falls back to the browser's voice when the computer's audio can't be played", async () => {
    const synthesize = vi.fn(async () => ({ bytesBase64: "AA==", mimeType: "audio/wav" }));
    const play = vi.fn(async () => {
      throw new Error("The reply couldn't be played.");
    });
    const speakWithBrowser = vi.fn(async () => undefined);
    await createReplySpeaker({ synthesize, play, speakWithBrowser }).speak("Hello.", new AbortController().signal);
    expect(speakWithBrowser).toHaveBeenCalledWith("Hello.", expect.any(AbortSignal));
  });

  it("stops making the next piece when the one before it can't be played", async () => {
    const first = "The first sentence is long enough to be played all on its own.";
    const made: AbortSignal[] = [];
    const synthesize = vi.fn((_text: string, signal: AbortSignal) => {
      made.push(signal);
      return made.length === 1
        ? Promise.resolve({ bytesBase64: "AA==", mimeType: "audio/wav" })
        : new Promise<never>(() => undefined);
    });
    const play = vi.fn(async () => Promise.reject(new Error("The reply couldn't be played.")));
    const speakWithBrowser = vi.fn(async (_text: string, _signal: AbortSignal) => undefined);
    const reply = new AbortController().signal;
    await createReplySpeaker({ synthesize, play, speakWithBrowser }).speak(`${first} And the rest.`, reply);
    expect(made[1]!.aborted).toBe(true);
    expect(speakWithBrowser.mock.calls[0]![0]).toBe(`${first} And the rest.`);
    expect(speakWithBrowser.mock.calls[0]![1]).toBe(reply);
    expect(reply.aborted).toBe(false);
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
