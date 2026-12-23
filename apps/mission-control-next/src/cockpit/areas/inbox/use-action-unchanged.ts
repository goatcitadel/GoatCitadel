import { useState } from "react";
import { canonicalJsonString, type ApprovalRequest } from "@goatcitadel/contracts";

/**
 * Whether the action is still the one shown first: a request that changes under the pointer must not be approved by a
 * click aimed at the earlier one. Its model-written explanation arrives later and changes nothing about the action.
 */
export function useActionUnchanged(approval: ApprovalRequest): boolean {
  const { explanation: _explanation, explanationStatus: _status, explanationError: _error, ...action } = approval;
  const key = canonicalJsonString(action);
  const [firstKey] = useState(key);
  return key === firstKey;
}
