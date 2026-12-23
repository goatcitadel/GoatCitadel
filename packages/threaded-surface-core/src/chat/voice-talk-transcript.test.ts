import { describe, expect, it } from "vitest";
import { spokenWords } from "./voice-talk-transcript";

describe("spokenWords", () => {
  it.each([
    "",
    "  ",
    "(beep)",
    "(beep) (beep)",
    "(upbeat music)",
    "[BLANK_AUDIO]",
    "[MUSIC PLAYING]\n[BLANK_AUDIO]",
    "*coughs*",
    "♪ ♪",
    "♪ upbeat music ♪",
    "[BLANK_AUDIO] you",
    "(beep) Thanks for watching!",
    "you\nyou",
    "(sighs).",
    "Thanks for watching!",
    "you",
  ])("finds nothing said in %j", (text) => {
    expect(spokenWords(text)).toBe("");
  });

  it.each([
    "What is on today?",
    "Thank you.",
    "Okay",
    "Yes.",
    "Bye.",
    "42",
    "明日の予定は?",
    "Call the function (the second one)",
    "you decide",
  ])("keeps %j as it was said", (text) => {
    expect(spokenWords(` ${text}\n`)).toBe(text);
  });
});
