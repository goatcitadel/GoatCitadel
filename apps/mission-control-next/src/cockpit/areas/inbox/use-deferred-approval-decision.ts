import { useEffectEvent, useLayoutEffect } from "react";

/** A decision clicked before the decision code loaded. `claim` allows it once, for that same record. */
export type DeferredApprovalDecision = { action: "approve" | "deny"; claim: () => boolean };

/** Sends that decision once. An approval waits for its preview, which deciding requires; a denial never does. */
export function useDeferredApprovalDecision(
  deferred: DeferredApprovalDecision | undefined,
  previewReady: boolean,
  decide: (decision: "approve" | "reject") => void,
) {
  const deliver = useEffectEvent(() => {
    if (!deferred || (deferred.action === "approve" && !previewReady) || !deferred.claim()) return;
    decide(deferred.action === "approve" ? "approve" : "reject");
  });
  useLayoutEffect(() => deliver(), [deferred, previewReady]);
}
