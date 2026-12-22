import { describe, expect, it } from "vitest";
import { fitLearningTurn } from "./learning-turn-text.js";

const turn = (userLength: number, assistantLength: number) => ({
  userText: `USER_START ${"u".repeat(userLength)} USER_END`,
  assistantText: `ANSWER_START ${"a".repeat(assistantLength)} ANSWER_END`,
});
const size = (text: { userText: string; assistantText: string }) => text.userText.length + text.assistantText.length;

describe("fitLearningTurn", () => {
  it("leaves a turn that fits alone", () => {
    const short = turn(100, 100);
    expect(fitLearningTurn(short, 1000)).toEqual(short);
  });

  it("shortens a long answer and keeps everything the user said", () => {
    const long = turn(500, 20_000);
    const fitted = fitLearningTurn(long, 3000);
    expect(fitted.userText).toBe(long.userText);
    expect(fitted.assistantText).toMatch(/^ANSWER_START .*left out.* ANSWER_END$/su);
    expect(size(fitted)).toBeLessThanOrEqual(3000);
  });

  it("keeps the start and end of a message that is too long by itself, and some of the answer", () => {
    const fitted = fitLearningTurn(turn(20_000, 20_000), 3000);
    expect(fitted.userText).toMatch(/^USER_START .*left out.* USER_END$/su);
    expect(fitted.assistantText).toMatch(/^ANSWER_START .*left out.* ANSWER_END$/su);
    expect(fitted.userText.length).toBeGreaterThan(fitted.assistantText.length);
    expect(size(fitted)).toBeLessThanOrEqual(3000);
  });

  it("does not take room from a long message for an answer that is short", () => {
    const fitted = fitLearningTurn({ ...turn(20_000, 0), assistantText: "Done." }, 3000);
    expect(fitted.assistantText).toBe("Done.");
    expect(fitted.userText.length).toBeGreaterThan(2900);
  });
});
