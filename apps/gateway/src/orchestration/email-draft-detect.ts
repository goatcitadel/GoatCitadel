// "draft ... email" within one sentence, or "Gmail draft" / "email drafts".
const DRAFT_THEN_EMAIL_REGEX = /\b(?:draft|compose)\b[^.?!\n]{0,40}?\b(?:e-?mails?|gmail)\b/iu;
const EMAIL_DRAFT_NOUN_REGEX = /\b(?:e-?mail|gmail)\s+drafts?\b/iu;

/** Recognize a request to draft an email, so Chat can offer the save-draft tool up front. */
export function hasEmailDraftIntent(content: string): boolean {
  return DRAFT_THEN_EMAIL_REGEX.test(content) || EMAIL_DRAFT_NOUN_REGEX.test(content);
}
