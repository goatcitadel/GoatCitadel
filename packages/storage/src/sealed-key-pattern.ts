import { ValidationError } from "@goatcitadel/contracts";

/** LIKE pattern for a serialized envelope sealed under `keyId`. Without a key id it matches no stored JSON. */
export function sealedUnderKeyPattern(keyId?: string): string {
  if (keyId === undefined) return "";
  if (!/^[a-f0-9]{32}$/u.test(keyId)) throw new ValidationError({ message: "A sealing key id must be 32 hex digits." });
  return `%"keyId":"${keyId}"%`;
}
