// "draft ... email" within one sentence, or "Gmail draft" / "email drafts".
const DRAFT_THEN_EMAIL_REGEX = /\b(?:draft|compose)\b[^.?!\n]{0,40}?\b(?:e-?mails?|gmail)\b/iu;
const EMAIL_DRAFT_NOUN_REGEX = /\b(?:e-?mail|gmail)\s+drafts?\b/iu;
// "write / prepare / put together (me) an email to|for …", with at most two words before "email".
const WRITE_EMAIL_TO_REGEX =
  /\b(?:write|prepare|put\s+together)\s+(?:me\s+)?an?\s+(?:\w+\s+){0,2}?e-?mail\s+(?:to|for)\b/iu;

/** Recognize a request to draft an email, so Chat can offer the save-draft tool up front. */
export function hasEmailDraftIntent(content: string): boolean {
  return (
    DRAFT_THEN_EMAIL_REGEX.test(content) || EMAIL_DRAFT_NOUN_REGEX.test(content) || WRITE_EMAIL_TO_REGEX.test(content)
  );
}
