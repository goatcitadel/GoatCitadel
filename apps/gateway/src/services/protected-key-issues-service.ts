import { ConflictError, type ProtectedKeyIssue, type ProtectedKeyIssuesView } from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import {
  createEvidenceSigningKeys,
  forgetEvidenceSigningIdentity,
  type SigningIdentitySettings,
} from "./evidence-receipt-signing-key.js";
import type { ProtectedKeyCustodian, ProtectedKeyStore } from "./protected-key-custody.js";
import { ProtectedKeyError } from "./protected-key-error.js";
import { createSavedRequestKeys, hasUnsettledWardRequest, type SavedRequestKeyStorage } from "./saved-request-keys.js";

type IssueKey = ProtectedKeyIssue["key"];

export interface ProtectedKeyIssuesDeps {
  store: ProtectedKeyStore | undefined;
  storage: {
    audit: Pick<AsyncStorage["audit"], "append">;
    systemSettings: SigningIdentitySettings;
    approvals: SavedRequestKeyStorage["approvals"];
    externalSideEffectRuns: Pick<AsyncStorage["externalSideEffectRuns"], "hasReplayRecords" | "discardReplayRecords">;
  };
}

export interface ProtectedKeyIssuesRouteService {
  list(): Promise<ProtectedKeyIssuesView>;
  startOver(key: IssueKey): Promise<ProtectedKeyIssuesView>;
}

/**
 * Reports installation-wide keys that saved data needs and cannot use, and lets an operator give that data
 * up. Starting over never touches the key store: it only drops what no present key can open, so an entry
 * that turns up later is still there.
 */
export function createProtectedKeyIssuesService(deps: ProtectedKeyIssuesDeps): ProtectedKeyIssuesRouteService {
  const { store, storage } = deps;
  const keys: Record<IssueKey, Pick<ProtectedKeyCustodian<{ keyId: string }>, "inspect">> = {
    evidence_signing: createEvidenceSigningKeys(store, storage.systemSettings),
    saved_requests: createSavedRequestKeys(store, storage),
  };

  const list = async (): Promise<ProtectedKeyIssuesView> => {
    const items: ProtectedKeyIssue[] = [];
    for (const key of Object.keys(keys) as IssueKey[]) {
      const { error } = await keys[key].inspect();
      if (error) items.push(toIssue(key, error));
    }
    return { items };
  };

  return {
    list,
    startOver: async (key) => {
      const { error, keyId } = await keys[key].inspect();
      if (!error) throw new ConflictError({ message: "This key works, so there is nothing to start over." });
      if (!canStartOver(error)) throw error;
      if (key === "saved_requests" && (await hasUnsettledWardRequest(storage.approvals, keyId))) {
        throw new ConflictError({
          message:
            "An approval in Inbox still holds a request saved with the old key. Reject it there, then start over.",
        });
      }
      await storage.audit.append("approvals", { event: "protected_key.start_over", key, problem: error.problem });
      if (key === "evidence_signing") await forgetEvidenceSigningIdentity(storage.systemSettings);
      else await storage.externalSideEffectRuns.discardReplayRecords(keyId);
      return await list();
    },
  };
}

function canStartOver(error: ProtectedKeyError): boolean {
  return error.problem === "missing" || error.problem === "changed";
}

function toIssue(key: IssueKey, error: ProtectedKeyError): ProtectedKeyIssue {
  return { key, problem: error.problem, message: error.message, canStartOver: canStartOver(error) };
}
