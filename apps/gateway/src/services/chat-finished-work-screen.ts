/** Keeps a finished answer on screen, whoever follows the stream, while it is compared and while the reply goes on. */
import type { ChatFinishedWorkRecord, ChatStreamChunkDraft } from "@goatcitadel/contracts";
import { splitIntoChunks } from "./chat-turn-helpers.js";

/** A longer piece would be held back until the end, because a secret could begin in it. */
const PIECE_CHARS = 120;

export class ShownAnswer {
  /** The answer on screen, or undefined when that shows something else, such as what was said before a tool call. */
  private shown: string | undefined;
  private shownBefore: string | undefined;
  private isNewestShown = false;

  /** After a wait, what streams stays hidden until the shown text starts again. */
  constructor(
    readonly start: Extract<ChatStreamChunkDraft, { type: "message_start" }>,
    private isHidden: boolean,
  ) {
    this.shown = isHidden ? undefined : "";
  }

  endCall(didStream: boolean): void {
    this.shownBefore = this.shown;
    this.isNewestShown = didStream && !this.isHidden;
    if (didStream) this.shown = undefined;
  }

  /** What the last call said is the reply's answer. */
  takeAnswer(answer: string): void {
    if (this.isNewestShown && this.shownBefore !== undefined)
      this.shown = [this.shownBefore, answer].filter(Boolean).join("\n\n");
  }

  *show({ phase, earlier }: ChatFinishedWorkRecord): Generator<ChatStreamChunkDraft> {
    const answer = earlier?.answer ?? "";
    const goesOn = phase === "continuing";
    // Nothing of the answer is missing while it is compared, and nothing else is there when newer text follows it.
    if (goesOn ? this.shown !== answer : !this.isNewestShown) {
      if (this.shown !== "") yield this.start;
      yield* this.write(answer);
      this.shown = answer;
      this.isNewestShown = true;
      this.isHidden = false;
    }
    if (goesOn) yield* this.write("\n\n");
  }

  private write(text: string): ChatStreamChunkDraft[] {
    const { sessionId, turnId, messageId } = this.start;
    return splitIntoChunks(text, PIECE_CHARS).map((delta) => ({ type: "delta", sessionId, turnId, messageId, delta }));
  }
}
