import { describe, expect, it } from "vitest";
import type { ChatStreamChunkDraft } from "@goatcitadel/contracts";
import { ShownAnswer } from "./chat-finished-work-screen.js";

const start = {
  type: "message_start",
  sessionId: "session-1",
  turnId: "turn-1",
  messageId: "message-1",
  branchKind: "append",
} as const;
const FIRST = "I fixed the rounding.";
const SECOND = "All 12 tests pass.";

/** A client that shows what the stream brings, after a wait only once the shown text starts again. */
function screen({ afterWait = false } = {}) {
  const shownAnswer = new ShownAnswer(start, afterWait);
  const texts = [""];
  let isHidden = afterWait;
  const read = (chunks: Iterable<ChatStreamChunkDraft>) => {
    for (const chunk of chunks) {
      if (chunk.type === "message_start") {
        texts.push("");
        isHidden = false;
      }
      if (chunk.type === "delta" && !isHidden) texts.push(`${texts.pop()}${chunk.delta}`);
    }
    return texts;
  };
  return {
    says(text: string, streams = true) {
      if (streams) read([{ ...start, type: "delta", delta: text }]);
      shownAnswer.endCall(streams);
    },
    answers(text: string, streams = true) {
      this.says(text, streams);
      shownAnswer.takeAnswer(text);
    },
    show: (phase: "checking" | "continuing", answer: string) =>
      read(shownAnswer.show({ phase, things: [], earlier: { answer, comparedResults: 1 } })),
  };
}

describe("the answer on screen", () => {
  it("stays as it streamed, with newer text below it", () => {
    const page = screen();
    page.answers(FIRST);
    expect(page.show("checking", FIRST)).toEqual([FIRST]);
    expect(page.show("continuing", FIRST)).toEqual([`${FIRST}\n\n`]);
    page.answers(SECOND);
    const both = `${FIRST}\n\n${SECOND}`;
    expect(page.show("checking", both)).toEqual([both]);
    expect(page.show("continuing", both)).toEqual([`${both}\n\n`]);
  });

  it("is shown in small pieces when it did not stream", () => {
    const page = screen();
    page.answers(FIRST, false);
    expect(page.show("checking", FIRST)).toEqual([FIRST]);
    const long = new ShownAnswer(start, false);
    long.endCall(false);
    const pieces = [
      ...long.show({ phase: "checking", things: [], earlier: { answer: "word ".repeat(100), comparedResults: 1 } }),
    ];
    expect(pieces.length).toBeGreaterThan(3);
    expect(pieces.every((piece) => piece.type === "delta" && piece.delta.length <= 120)).toBe(true);
  });

  it("starts again after a wait, because nothing that streams is shown until then", () => {
    const page = screen({ afterWait: true });
    page.answers(SECOND);
    const both = `${FIRST}\n\n${SECOND}`;
    expect(page.show("checking", both)).toEqual(["", both]);
    expect(page.show("continuing", both)).toEqual(["", `${both}\n\n`]);
    page.answers("The linter is fine too.");
    const all = `${both}\n\nThe linter is fine too.`;
    expect(page.show("checking", all)).toEqual(["", all]);
  });

  it.each([true, false])(
    "loses what was said before a tool call only when newer text follows (it streams: %s)",
    (streams) => {
      const page = screen();
      page.says("I'll read the file first.");
      page.answers(FIRST, streams);
      const said = "I'll read the file first.";
      expect(page.show("checking", FIRST)).toEqual(streams ? [`${said}${FIRST}`] : [said, FIRST]);
      expect(page.show("continuing", FIRST)).toEqual([streams ? `${said}${FIRST}` : said, `${FIRST}\n\n`]);
      page.says("Now the tests.");
      page.answers(SECOND);
      const both = `${FIRST}\n\n${SECOND}`;
      expect(page.show("checking", both)).toHaveLength(2);
      expect(page.show("continuing", both).at(-1)).toBe(`${both}\n\n`);
    },
  );

  it("is only the newer one when that takes its place and the reply goes on once more", () => {
    const page = screen();
    page.answers(FIRST);
    page.show("continuing", FIRST);
    const whole = `${FIRST} ${SECOND}`;
    page.answers(whole);
    expect(page.show("checking", whole)).toEqual([`${FIRST}\n\n${whole}`]);
    expect(page.show("continuing", whole)).toEqual([`${FIRST}\n\n${whole}`, `${whole}\n\n`]);
  });
});
