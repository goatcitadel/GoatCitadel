import { withFreshReads } from "@goatcitadel/mission-control-shared/api/fresh-reads";
import {
  classifyMutationAttempt,
  fetchMutationAttempt,
} from "@goatcitadel/mission-control-shared/api/mutation-attempts";
import {
  sentToConnectedGateway,
  type TrackedAttempt,
} from "../../../features/native-routes/settings/mutation-attempt-tracking";

/**
 * Whether the Gateway's record of a lost save has ended without an outcome (its claim expired, or it was settled as
 * unknown), so asking again can't settle it. False while the request may still be running or the record can't be read.
 */
export async function attemptNeverSettles(attempt: TrackedAttempt): Promise<boolean> {
  if (!sentToConnectedGateway(attempt)) return false;
  try {
    const record = await withFreshReads(() =>
      fetchMutationAttempt(attempt.attemptKey, attempt.method, attempt.routePattern),
    );
    return sentToConnectedGateway(attempt) && classifyMutationAttempt(record) === "unknown";
  } catch {
    return false;
  }
}
