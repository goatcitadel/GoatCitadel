import { SECRET_REDACTION_MARKER, type ApprovalRequest } from "@goatcitadel/contracts";

/**
 * Every form a hidden value takes in a public record: the redactor's marker with or without a suffix
 * ("[REDACTED_ENV:NAME]"), the lower-case ones some previews write, either inside an encoded address, and its marker
 * for a circular value.
 */
const MASKED = new RegExp(`(?:\\[|%5B)${SECRET_REDACTION_MARKER.slice(1, -1)}|\\[Circular\\]`, "iu");

/** Why a request with masked text offers only Deny, in the Inbox panel and on Chat's code card. */
export const MASKED_REQUEST_NOTE =
  "Part of this request is hidden because it looks like a secret, so it can't be approved here. You can still deny it.";

/**
 * A mask can stand for more than a secret (the rest of a command line), and the action runs with the original,
 * so a record that has one is not the exact action: a row never decides it, and a code or change request offers no approve.
 */
export function hasMaskedText({ payload, preview, rollbackNote }: ApprovalRequest): boolean {
  return MASKED.test(JSON.stringify([payload, preview, rollbackNote]));
}
