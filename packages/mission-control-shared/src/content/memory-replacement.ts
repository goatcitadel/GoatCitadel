import type { TraceMemoryCandidatePromoteInput, TraceMemoryCandidateRecord } from "@goatcitadel/contracts";

/**
 * The part of a save that names the lesson being replaced. Send the lesson the operator was shown: the Gateway refuses
 * the save if that lesson has changed since.
 */
export function reviewedReplacement(
  candidate: Pick<TraceMemoryCandidateRecord, "promotionEligibility">,
): Pick<TraceMemoryCandidatePromoteInput, "resolution"> {
  const replaces = candidate.promotionEligibility?.replaces;
  return replaces
    ? { resolution: { kind: "replace", learningId: replaces.learningId, expectedSourceHash: replaces.sourceHash } }
    : {};
}
