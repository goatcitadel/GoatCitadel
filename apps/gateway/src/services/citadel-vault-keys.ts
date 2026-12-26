import type { CitadelVaultCryptoAvailability, CitadelVaultSecretRecord, SealedValue } from "@goatcitadel/contracts";
import { openValue, sealValue } from "@goatcitadel/contracts/citadel-vault-node";
import type { AsyncStorage } from "@goatcitadel/storage";
import {
  createProtectedKeyCustodian,
  type ProtectedKeyCustodian,
  type ProtectedKeyStore,
} from "./protected-key-custody.js";
import { ProtectedKeyError } from "./protected-key-error.js";
import { generateSealingKey, parseSealingKey, type SealingKey } from "./sealing-key.js";

/** The Vault key of one Citadel. */
export type VaultKeyProvider = (citadelId: string) => ProtectedKeyCustodian<SealingKey>;

export interface CitadelVaultCrypto {
  keys: VaultKeyProvider;
  /** Every reveal is recorded here, without its value. */
  audit: Pick<AsyncStorage["audit"], "append">;
  /** Reported with Vault metadata when set. */
  availability?: CitadelVaultCryptoAvailability;
}

const vaultKeyAccount = (citadelId: string) => `citadel:${citadelId}:vault_master_key`;

type VaultPlace = Pick<CitadelVaultSecretRecord, "citadelId" | "secretName">;

/** Ties a sealed value to its place, so one copied onto another secret or Citadel does not open there. */
function placeBinding({ citadelId, secretName }: VaultPlace): Buffer {
  return Buffer.from(JSON.stringify({ purpose: "goatcitadel.vault.value", citadelId, secretName }), "utf8");
}

export function sealVaultValue(place: VaultPlace, plaintext: string, key: SealingKey): SealedValue {
  return { ...sealValue(plaintext, key.key, placeBinding(place)), masterKeyId: key.keyId };
}

/** Throws unless the value was sealed for this secret under this key. One saved before keys were named has no binding. */
export function openVaultValue(record: CitadelVaultSecretRecord, key: SealingKey): string {
  const { sealedValue } = record;
  return openValue(sealedValue, key.key, sealedValue.masterKeyId === undefined ? undefined : placeBinding(record));
}

/** False when the envelope names another key or, for one that names none, does not open under this key. */
export function isSealedUnderVaultKey(record: Pick<CitadelVaultSecretRecord, "sealedValue">, key: SealingKey): boolean {
  if (record.sealedValue.masterKeyId !== undefined) return record.sealedValue.masterKeyId === key.keyId;
  try {
    openValue(record.sealedValue, key.key);
    return true;
  } catch {
    return false;
  }
}

export function vaultKeyChangedError(citadelId: string): ProtectedKeyError {
  return new ProtectedKeyError("citadel_vault", "changed", vaultKeyAccount(citadelId));
}

export function createCitadelVaultKeys(
  store: ProtectedKeyStore | undefined,
  vault: { listVaultSecrets(citadelId: string): Promise<CitadelVaultSecretRecord[]> },
): VaultKeyProvider {
  return (citadelId) =>
    createProtectedKeyCustodian(store, {
      name: "citadel_vault",
      account: vaultKeyAccount(citadelId),
      generate: generateSealingKey,
      parse: parseSealingKey,
      hasDataUnderAnotherKey: async (key) =>
        (await vault.listVaultSecrets(citadelId)).some((record) => !key || !isSealedUnderVaultKey(record, key)),
    });
}
