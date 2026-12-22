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
    expect(fitted?.userText).toBe(long.userText);
    expect(fitted?.assistantText).toMatch(/^ANSWER_START .*left out.* ANSWER_END$/su);
    expect(size(fitted!)).toBeLessThanOrEqual(3000);
  });

  it("never cuts what the user said, since a correction could be in the part left out", () => {
    const long = turn(2900, 20_000);
    const fitted = fitLearningTurn(long, 3000);
    expect(fitted?.userText).toBe(long.userText);
    expect(size(fitted!)).toBeLessThanOrEqual(3000);
    expect(fitLearningTurn(turn(20_000, 100), 3000)).toBeUndefined();
    expect(fitLearningTurn(turn(2970, 20_000), 3000)).toBeUndefined();
  });
});
