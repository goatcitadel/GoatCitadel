interface LearningTurnText {
  userText: string;
  assistantText: string;
}

const LEFT_OUT = "\n[… middle of this message left out …]\n";

/**
 * Fits one turn to a review's size limit by shortening the answer to its start and end, so a long answer does not keep
 * the turn from being learned from. What the user said is never cut, because a correction could be in the part left
 * out; undefined means it does not fit whole.
 */
export function fitLearningTurn(
  { userText, assistantText }: LearningTurnText,
  maxChars: number,
): LearningTurnText | undefined {
  const room = maxChars - userText.length;
  if (assistantText.length <= room) return { userText, assistantText };
  const kept = room - LEFT_OUT.length;
  if (kept < 0) return undefined;
  const end = Math.floor(kept / 2);
  const answer = `${assistantText.slice(0, kept - end)}${LEFT_OUT}${assistantText.slice(assistantText.length - end)}`;
  return { userText, assistantText: answer };
}
