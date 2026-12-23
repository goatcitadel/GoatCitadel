// Adapted from OpenClaw extensions/active-memory/escalation.ts at 7559fb21a57 (MIT, Copyright (c) 2026 OpenClaw Foundation). See THIRD_PARTY_NOTICES.md.

// Each run of spaces is matched by one quantifier only. Two in a row make a long run of spaces take minutes to reject.
const PAST_CONVERSATION_CUES = [
  /\b(?:previously|earlier|last time|the other day)\b/iu,
  /\b(?:do|can|could|would)\s+you\s+(?:remember|recall)\b/iu,
  /\b(?:remember|recall)\s+(?:when|what|which|who|where|why|how)\b/iu,
  /\bremind\s+(?:me|us)\s+(?:what|which|who|where|why|how)\b/iu,
  /\b(?:we|you|i)\s+(?:discussed|decided|agreed|said|mentioned|talked about|chose)\b/iu,
  /\b(?:did|have|had)\s+(?:we|you|i)\s+(?:decide|choose|discuss|agree|say|mention|talk)\b/iu,
  /\b(?:previous|past)\s+(?:decision|conversation|chat|discussion)s?\b/iu,
  /\b(?:summarize|review|find|search)\s+(?:(?:my|our|the)\s+)?(?:(?:past|previous)\s+)?(?:conversation|chat|discussion)s?\b/iu,
];

/**
 * Whether a message may lean on an earlier chat. A match only offers past-chat search to the model: unlike an explicit
 * recall question, it changes neither web search nor how the turn ends, so a loose match costs one tool schema.
 */
export function mayReferToPastConversation(message: string): boolean {
  return PAST_CONVERSATION_CUES.some((cue) => cue.test(message));
}
