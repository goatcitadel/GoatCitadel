interface LearningTurnText {
  userText: string;
  assistantText: string;
}

const LEFT_OUT = "\n[… middle of this message left out …]\n";
/** Room kept for the answer when both sides are long. What the user said matters more, so it gets the rest. */
const ANSWER_SHARE = 0.25;

/**
 * Shortens one turn to a review's size limit, so a long answer or a pasted text does not keep the turn from being
 * learned from. A shortened message keeps its start and end.
 */
export function fitLearningTurn({ userText, assistantText }: LearningTurnText, maxChars: number): LearningTurnText {
  if (userText.length + assistantText.length <= maxChars) return { userText, assistantText };
  const answerRoom = Math.min(assistantText.length, Math.floor(maxChars * ANSWER_SHARE));
  const user = shorten(userText, maxChars - answerRoom);
  return { userText: user, assistantText: shorten(assistantText, maxChars - user.length) };
}

function shorten(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const room = Math.max(0, maxChars - LEFT_OUT.length);
  const end = Math.floor(room / 2);
  return `${text.slice(0, room - end)}${LEFT_OUT}${text.slice(text.length - end)}`;
}
