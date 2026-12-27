import { redactSecretText } from "@goatcitadel/contracts";

/** The shared rule takes any word after "bearer" for a key, and "bearer token" is also what the thing is called. */
const BEARER_BY_NAME = /\bbearer(?=\s+(?:tokens?|auth\w*|schemes?|headers?|credentials?)\b)/giu;

/** Whether a test's text seems to hold a key or password, or holds one that GoatCitadel uses. Naming one is fine. */
export function holdsSecret(text: string): boolean {
  return redactSecretText(text.replace(BEARER_BY_NAME, ""), { env: process.env }).redactionCount > 0;
}
