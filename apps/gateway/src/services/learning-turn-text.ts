interface LearningTurnText {
  userText: string;
  assistantText: string;
}

/** Stands where the middle of an answer was cut; the review prompts explain it to the model. */
export const LEFT_OUT_MARKER = "[… middle of this message left out …]";
const LEFT_OUT = `\n${LEFT_OUT_MARKER}\n`;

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

/**
 * Phrases that mark a "rule" as environment-dependent, transient, or a negative
 * tool claim. Any extracted fact matching one of these is dropped — capturing it
 * durably would let a one-off failure harden into a refusal next session. This is
 * the spirit of Hermes' anti-self-poisoning blocklist, applied as a hard
 * post-parse filter (the prompt also instructs the model to avoid them).
 */
const SELF_POISONING_PATTERNS: readonly RegExp[] = [
  // Negative tool / capability claims that would harden into refusals.
  /\b(can'?t|cannot|unable to|won'?t be able to|not able to|do not have access|don'?t have access|no access)\b/i,
  /\b(tool|api|endpoint|service|command|mcp|connector)\b[^.]*\b(fail|failed|failing|broke|broken|unavailable|down|error|errored|timed out|timeout|not working|doesn'?t work|didn'?t work)\b/i,
  /\b(always|never)\s+(fails?|works?|errors?|times? out)\b/i,
  // Transient / environment-specific conditions that are not durable truths.
  /\b(rate[- ]?limit|429|503|502|500|network error|connection (refused|reset|timed out)|offline|temporarily)\b/i,
  /\b(this (time|session|turn|run)|right now|at the moment|currently (?:un)?available|for now)\b/i,
  // Self-referential noise about the failure rather than the operator.
  /\b(retry|retried|try again|the previous (attempt|call|run))\b/i,
];

export function isSelfPoisoning(content: string): boolean {
  return SELF_POISONING_PATTERNS.some((pattern) => pattern.test(content));
}
