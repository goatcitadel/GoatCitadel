import { readWorkload, type LeaseBinding, type RouteContext } from "./connected-worker-routes.js";
import type { WorkerAssignmentLeaseOwner } from "./worker-assignment-lease-owner.js";
import { renewWorkerLeaseControl } from "./worker-lease-control.js";
import { advancedParentHeartbeat } from "./worker-parent-heartbeat.js";
import { WorkerProtectedRouteError } from "./worker-protected-route-client.js";

/** Only route 10 is repeated. A renewed read has its own lease-bound request
 * identity and never re-enters the native continuation, provider or uploads. */
export async function readLeasedWorkerWorkload(input: {
  context: RouteContext;
  owner: WorkerAssignmentLeaseOwner;
  lease: LeaseBinding;
  observed: Record<string, unknown>;
  key: (lease: LeaseBinding) => string;
  signal?: AbortSignal;
}) {
  const { context, owner, lease, observed, key, signal } = input;
  const read = (binding: LeaseBinding) => readWorkload(context, binding, key(binding), signal);
  signal?.throwIfAborted();
  try {
    return { lease, workload: await read(lease) };
  } catch (error) {
    if (
      signal?.aborted ||
      !(error instanceof WorkerProtectedRouteError) ||
      error.status !== 403 ||
      Object.keys(error.responseBody).length !== 1 ||
      error.responseBody.error !== "REMOTE_WORKER_ASSIGNMENT_DISPATCH_REJECTED"
    )
      throw error;
    const previous = owner.parentFor(lease);
    if (!previous) throw error;
    const fresh = await renewWorkerLeaseControl({
      context,
      owner,
      lease,
      observed,
      workerSentThrough: owner.workerSentThrough(),
    });
    signal?.throwIfAborted();
    if (
      fresh.control.body.disposition !== "active" ||
      owner.remainingLeaseMs() <= 0 ||
      !advancedParentHeartbeat(lease, previous, fresh.lease, fresh.control.body.lease)
    )
      throw error;
    return { lease: fresh.lease, workload: await read(fresh.lease) };
  }
}
