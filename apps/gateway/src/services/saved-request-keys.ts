import type { AsyncStorage } from "@goatcitadel/storage";
import {
  CITADEL_WARD_A2A_OUTBOUND_APPROVAL_KIND,
  CITADEL_WARD_INTEGRATION_ACTION_APPROVAL_KIND,
} from "./citadel-ward-approval.js";
import {
  CITADEL_WARD_A2A_OUTBOUND_EFFECT_KIND,
  CITADEL_WARD_INTEGRATION_ACTION_EFFECT_KIND,
} from "./citadel-ward-approval-effect-service.js";
import { SAVED_REQUEST_KEY_ACCOUNT } from "./external-side-effect-replay-record.js";
import {
  createProtectedKeyCustodian,
  type ProtectedKeyCustodian,
  type ProtectedKeyStore,
} from "./protected-key-custody.js";
import { generateSealingKey, parseSealingKey, type SealingKey } from "./sealing-key.js";

const SEALED_APPROVALS = [
  { kind: CITADEL_WARD_INTEGRATION_ACTION_APPROVAL_KIND, effectKind: CITADEL_WARD_INTEGRATION_ACTION_EFFECT_KIND },
  { kind: CITADEL_WARD_A2A_OUTBOUND_APPROVAL_KIND, effectKind: CITADEL_WARD_A2A_OUTBOUND_EFFECT_KIND },
] as const;

export type SavedRequestKeyStorage = {
  externalSideEffectRuns: Pick<AsyncStorage["externalSideEffectRuns"], "hasReplayRecords">;
  approvals: Pick<AsyncStorage["approvals"], "hasUnsettledSealedRequest">;
};

/** Whether a Ward approval that may still run was sealed under a key other than `keyId`. */
export async function hasUnsettledWardRequest(
  approvals: SavedRequestKeyStorage["approvals"],
  keyId: string | undefined,
): Promise<boolean> {
  for (const { kind, effectKind } of SEALED_APPROVALS) {
    if (await approvals.hasUnsettledSealedRequest(kind, effectKind, keyId)) return true;
  }
  return false;
}

/** The key replay records and Ward approval requests share, so both kinds of saved data guard it. */
export function createSavedRequestKeys(
  store: ProtectedKeyStore | undefined,
  storage: SavedRequestKeyStorage,
): ProtectedKeyCustodian<SealingKey> {
  return createProtectedKeyCustodian(store, {
    name: "saved_requests",
    account: SAVED_REQUEST_KEY_ACCOUNT,
    generate: generateSealingKey,
    parse: parseSealingKey,
    hasDataUnderAnotherKey: async (key) =>
      (await storage.externalSideEffectRuns.hasReplayRecords(key?.keyId)) ||
      (await hasUnsettledWardRequest(storage.approvals, key?.keyId)),
  });
}
