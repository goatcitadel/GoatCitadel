import {
  assertRemoteWorkerAssignmentDispatchAuthority,
  DURABLE_LEASE_HEARTBEAT_MS,
  DURABLE_LEASE_TTL_MS,
} from "@goatcitadel/contracts";
import type { LeaseBinding } from "./connected-worker-routes.js";

export function parentAuthority(held: unknown) {
  const parent = (held as { parentDispatchAuthority?: unknown } | undefined)?.parentDispatchAuthority;
  try {
    assertRemoteWorkerAssignmentDispatchAuthority(parent);
    return { ...parent };
  } catch {
    return undefined;
  }
}

/** Both timestamps come from the Gateway. A native tool must also revalidate
 * its catalog before dispatch, so allow an extra second for that path. This
 * only schedules a new control check. It cannot authorize a request. */
export function singleShotDelayMs(held: unknown, operation: "artifact.commit" | "chat.tool"): number {
  const parent = parentAuthority(held);
  const heartbeatAt = (held as { heartbeatAt?: unknown } | undefined)?.heartbeatAt;
  if (!parent || typeof heartbeatAt !== "string") return 0;
  const due = Date.parse(parent.durableRunLeaseExpiresAt) - DURABLE_LEASE_TTL_MS + DURABLE_LEASE_HEARTBEAT_MS;
  const remaining = due - Date.parse(heartbeatAt);
  const windowMs = operation === "chat.tool" ? 2_000 : 1_000;
  return remaining >= 0 && remaining <= windowMs ? remaining + 100 : 0;
}

/** A redacted refusal is not evidence of a heartbeat. Compare the two
 * authenticated snapshots and require new authority for the same assignment. */
export function advancedParentHeartbeat(
  before: LeaseBinding,
  previous: NonNullable<ReturnType<typeof parentAuthority>>,
  after: LeaseBinding,
  held: unknown,
): boolean {
  const current = parentAuthority(held);
  return (
    current !== undefined &&
    after.registryWorkspaceId === before.registryWorkspaceId &&
    after.assignmentId === before.assignmentId &&
    after.assignmentGeneration === before.assignmentGeneration &&
    after.leaseRevision > before.leaseRevision &&
    after.leaseToken !== before.leaseToken &&
    current.durableRunId === previous.durableRunId &&
    current.durableRunAttempt === previous.durableRunAttempt &&
    current.dispatchOwnerId === previous.dispatchOwnerId &&
    current.durableRunVersion > previous.durableRunVersion &&
    Date.parse(current.durableRunLeaseExpiresAt) > Date.parse(previous.durableRunLeaseExpiresAt)
  );
}
