import { useEffectEvent, useLayoutEffect } from "react";
import type { ChatToolRepeatGrantScope } from "@goatcitadel/contracts";

/** A decision clicked before the decision code loaded. `claim` allows it once, for that same record. */
export type DeferredApprovalDecision = {
  action: "approve" | "deny";
  /** With "approve": also remember the action, here or in the whole workspace. */
  remember?: ChatToolRepeatGrantScope;
  claim: () => boolean;
};

/** Sends that decision once. An approval waits for its preview, which deciding requires; a denial never does. */
export function useDeferredApprovalDecision(
  deferred: DeferredApprovalDecision | undefined,
  previewReady: boolean,
  decide: (decision: "approve" | "reject", remember?: ChatToolRepeatGrantScope) => void,
) {
  const deliver = useEffectEvent(() => {
    if (!deferred || (deferred.action === "approve" && !previewReady) || !deferred.claim()) return;
    if (deferred.action === "deny") decide("reject");
    else decide("approve", deferred.remember);
  });
  useLayoutEffect(() => deliver(), [deferred, previewReady]);
}
