// Adapted from Hermes Agent agent/memory_provider.py at 11e2cf1c76 (MIT, Copyright (c) 2025 Nous Research). See THIRD_PARTY_NOTICES.md.

// Prompts with no semantic signal. Anchored and followed only by whitespace or
// punctuation, so "k8s", "yolo" and "note" do not match while "hi!",
// "thanks :)" and "done???" do.
const TRIVIAL_PROMPT_RE =
  /^(yes|no|ok|okay|sure|thanks|thank you|y|n|yep|nope|yeah|nah|hi|hey|hello|yo|sup|continue|go ahead|do it|proceed|got it|cool|nice|great|done|next|lgtm|k)[\s!?.:;,"'~\u2018\u2019\u201c\u201d\u2014\u2013\u2026()[\]{}<>*&^%$#@+=`\u00a0]*$/iu;

/**
 * True for empty input, slash commands and bare greetings or acknowledgements.
 * Skipping recall for them saves a round-trip and keeps stale context from
 * derailing one-word replies.
 */
export function isTrivialRecallPrompt(text: string | undefined): boolean {
  const stripped = (text ?? "").trim();
  if (!stripped || stripped.startsWith("/")) {
    return true;
  }
  return TRIVIAL_PROMPT_RE.test(stripped);
}
