import { GoatError, type ProtectedKeyName, type ProtectedKeyProblem } from "@goatcitadel/contracts";

const VAULT_LOCKED = "this Citadel's saved secrets can't be opened and no new ones can be stored";
const EVIDENCE_LOCKED = "new signed run receipts can't be made. Receipts you already have can still be verified";
const REQUESTS_LOCKED =
  "requests saved with it can't be opened, and actions a Citadel Ward sends for approval stay blocked";
const START_OVER = "start over with a new key in Settings › Citadel › Vault";

const MESSAGES: Record<ProtectedKeyName, Record<ProtectedKeyProblem, string>> = {
  citadel_vault: {
    missing: `The key for this Citadel's Vault is missing from this computer's key store, so ${VAULT_LOCKED}. Restore the key from a backup of the key store. If you can't, delete the saved secrets, and the next one you store gets a new key.`,
    changed: `Some of this Citadel's saved secrets were sealed with a different key from the one now in this computer's key store, so they can't be opened and no new ones can be stored. Put the original key back, or delete the secrets that can't be opened.`,
    damaged: `The key for this Citadel's Vault is in this computer's key store but is damaged, so ${VAULT_LOCKED}. Restore the key from a backup of the key store. If you can't, delete the saved secrets, then remove the damaged key store entry.`,
    unreadable: `This computer's key store couldn't be read, so ${VAULT_LOCKED} right now. Nothing was changed. Unlock the key store, then try again.`,
    not_saved: `A new key for this Citadel's Vault couldn't be confirmed in this computer's key store, so the secret was not stored. Try again.`,
  },
  evidence_signing: {
    missing: `The key that signs run receipts is missing from this computer's key store, so ${EVIDENCE_LOCKED}. Restore the key from a backup of the key store, or ${START_OVER}.`,
    changed: `The key that signs run receipts is not the one this installation used before, so ${EVIDENCE_LOCKED}. Put the original key back, or ${START_OVER}.`,
    damaged: `The key that signs run receipts is in this computer's key store but is damaged, so ${EVIDENCE_LOCKED}. Restore the key from a backup of the key store, or remove the damaged entry and then ${START_OVER}.`,
    unreadable: `This computer's key store couldn't be read, so ${EVIDENCE_LOCKED}. Nothing was changed. Unlock the key store, then try again.`,
    not_saved: `A new key for signing run receipts couldn't be confirmed in this computer's key store, so no receipt was made. Try again.`,
  },
  saved_requests: {
    missing: `The key for saved action requests is missing from this computer's key store, so ${REQUESTS_LOCKED}. Restore the key from a backup of the key store, or ${START_OVER}.`,
    changed: `Some saved action requests were sealed with a different key from the one now in this computer's key store, so they can't be opened, and actions a Citadel Ward sends for approval stay blocked. Put the original key back, or ${START_OVER}.`,
    damaged: `The key for saved action requests is in this computer's key store but is damaged, so ${REQUESTS_LOCKED}. Restore the key from a backup of the key store, or remove the damaged entry and then ${START_OVER}.`,
    unreadable: `This computer's key store couldn't be read, so ${REQUESTS_LOCKED} right now. Nothing was changed. Unlock the key store, then try again.`,
    not_saved: `A new key for saved action requests couldn't be confirmed in this computer's key store, so the request was not saved. Try again.`,
  },
};

/** Fixed operator copy only: no caught error text, because a key store helper can echo what it was given. */
export class ProtectedKeyError extends GoatError {
  readonly code = "PROTECTED_KEY_UNUSABLE" as const;
  readonly httpStatus = 503;

  public constructor(
    public readonly protectedKey: ProtectedKeyName,
    public readonly problem: ProtectedKeyProblem,
    /** The entry's account name in the key store, never its value. */
    entry: string,
  ) {
    super(MESSAGES[protectedKey][problem], { protectedKey, problem, keyStoreEntry: entry });
  }

  /** A failed read or write may work next time; the other problems need the operator. */
  public get retryable(): boolean {
    return this.problem === "unreadable" || this.problem === "not_saved";
  }
}
