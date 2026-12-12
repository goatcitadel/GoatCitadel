import type { BrowserErrandScope } from "@goatcitadel/policy-engine";

export type { BrowserErrandScope };

/** Added to a read-only errand's first message, so the model plans around what it may not do. */
export const ERRAND_READ_ONLY_NOTE =
  "This errand is read-only. Look things up and read pages only. Don't sign in, submit forms, send, post, buy, delete or change settings: GoatCitadel skips any step that would, without asking the user.";

const READ_ONLY_CARRY_ON =
  "GoatCitadel skipped it without asking the user. Find the information another way, or finish with what you have.";

/** The model's result for a step a read-only errand skipped; `what` names it ("Click \"Buy now\"", "Signing in"). */
export function readOnlyRefusal(what: string): string {
  return `${what} is outside this read-only errand. ${READ_ONLY_CARRY_ON}`;
}

export const ERRAND_READ_ONLY_SIGN_IN_REFUSAL = readOnlyRefusal("Signing in");

export function isReadOnly(scope: BrowserErrandScope | undefined): boolean {
  return scope === "read_only";
}
