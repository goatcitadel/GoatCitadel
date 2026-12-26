import { createHash } from "node:crypto";
import { GoatError } from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import {
  generateEvidenceReceiptKeyPair,
  keyPairFromPrivatePkcs8Pem,
  type EvidenceReceiptKeyPair,
  type EvidenceReceiptSigningKeyProvider,
} from "./evidence-receipt-service.js";
import {
  createProtectedKeyCustodian,
  type ProtectedKeyCustodian,
  type ProtectedKeyStore,
} from "./protected-key-custody.js";
import { ProtectedKeyError } from "./protected-key-error.js";

/**
 * Evidence Receipts are signed with one Ed25519 key per installation. The private key lives in the OS key
 * store under `evidence-receipt:signing-key:v1`; the public key travels inside every receipt, so verifying
 * one never needs this module. The Gateway does not keep the receipts it signs, so it records the
 * fingerprint of the key it signs with instead: that record is what stops a missing or swapped key from
 * silently becoming a new signing identity.
 */
const SIGNING_KEY_ACCOUNT = "evidence-receipt:signing-key:v1";
export const EVIDENCE_SIGNING_IDENTITY_SETTING = "evidence_receipt_signing_identity_v1";

/** `keyId` is null after an operator starts over: the next receipt records whichever key it is signed with. */
interface SigningIdentity {
  keyId: string | null;
}

export type SigningIdentitySettings = Pick<AsyncStorage["systemSettings"], "get" | "compareAndSet">;

export class EvidenceReceiptSigningKeyUnavailableError extends GoatError {
  readonly code = "SECRET_STORE_UNAVAILABLE" as const;
  readonly httpStatus = 503;
}

type SigningKey = EvidenceReceiptKeyPair & { keyId: string };

function parseSigningKey(stored: string): SigningKey {
  const pair = keyPairFromPrivatePkcs8Pem(stored);
  if (pair.privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error("The stored signing key is not an Ed25519 key.");
  }
  const keyId = createHash("sha256").update(pair.publicKeySpkiBase64).digest("hex").slice(0, 32);
  return { ...pair, keyId };
}

/** The custodian behind the signer, shared with the start-over service. */
export function createEvidenceSigningKeys(
  store: ProtectedKeyStore | undefined,
  settings: SigningIdentitySettings,
): ProtectedKeyCustodian<SigningKey> {
  return createProtectedKeyCustodian(store, {
    name: "evidence_signing",
    account: SIGNING_KEY_ACCOUNT,
    generate: () => generateEvidenceReceiptKeyPair().privateKeyPkcs8Pem,
    parse: parseSigningKey,
    hasDataUnderAnotherKey: async (key) => {
      const recorded = (await settings.get<SigningIdentity>(EVIDENCE_SIGNING_IDENTITY_SETTING))?.value.keyId;
      return Boolean(recorded) && recorded !== key?.keyId;
    },
  });
}

/** Lets the next receipt record a new signing identity. Receipts already made keep verifying. */
export async function forgetEvidenceSigningIdentity(settings: SigningIdentitySettings): Promise<void> {
  const current = await settings.get<SigningIdentity>(EVIDENCE_SIGNING_IDENTITY_SETTING);
  if (current) {
    await settings.compareAndSet<SigningIdentity>(EVIDENCE_SIGNING_IDENTITY_SETTING, current, { keyId: null });
  }
}

export class KeychainEvidenceReceiptSigningKeyProvider implements EvidenceReceiptSigningKeyProvider {
  private readonly keys: ProtectedKeyCustodian<SigningKey>;

  public constructor(
    store: ProtectedKeyStore | undefined,
    private readonly settings: SigningIdentitySettings,
  ) {
    this.keys = createEvidenceSigningKeys(store, settings);
  }

  public async getSigningKeyPair(): Promise<EvidenceReceiptKeyPair> {
    const key = await this.keys.forProtecting();
    if (!key) {
      throw new EvidenceReceiptSigningKeyUnavailableError(
        "OS keychain is unavailable, so the Evidence Receipt signing key cannot be loaded or created on this host. " +
          "Receipt verification still works offline; only building new receipts requires the keychain.",
      );
    }
    await this.recordIdentity(key.keyId);
    return { privateKey: key.privateKey, publicKeySpkiBase64: key.publicKeySpkiBase64 };
  }

  /** Recorded before anything is signed, so no receipt can exist under an unrecorded key. */
  private async recordIdentity(keyId: string): Promise<void> {
    const current = await this.settings.get<SigningIdentity>(EVIDENCE_SIGNING_IDENTITY_SETTING);
    if (current?.value.keyId === keyId) return;
    if (!current?.value.keyId) {
      const next: SigningIdentity = { keyId };
      if (await this.settings.compareAndSet(EVIDENCE_SIGNING_IDENTITY_SETTING, current, next)) return;
      const winner = await this.settings.get<SigningIdentity>(EVIDENCE_SIGNING_IDENTITY_SETTING);
      if (winner?.value.keyId === keyId) return;
    }
    throw new ProtectedKeyError("evidence_signing", "changed", SIGNING_KEY_ACCOUNT);
  }
}

/**
 * In-memory signing-key provider for tests. Not for production receipts: the key is lost on restart, although
 * each receipt stays verifiable through its embedded public key.
 */
export class InMemoryEvidenceReceiptSigningKeyProvider implements EvidenceReceiptSigningKeyProvider {
  private cached?: EvidenceReceiptKeyPair;

  public getSigningKeyPair(): EvidenceReceiptKeyPair {
    this.cached ??= generateEvidenceReceiptKeyPair().keyPair;
    return this.cached;
  }
}
