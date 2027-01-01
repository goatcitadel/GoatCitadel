import { canonicalJsonString } from "@goatcitadel/contracts";
import { callWorkerArtifact, type WorkerArtifactCall } from "./worker-artifact-publication.js";
import { withRenewingWorkerLease } from "./worker-execution-lease.js";
import { advancedParentHeartbeat, parentAuthority } from "./worker-parent-heartbeat.js";
import { WorkerProtectedRouteError } from "./worker-protected-route-client.js";

type ArtifactLeaseInput = Parameters<typeof withRenewingWorkerLease>[0] & {
  phase: Parameters<WorkerArtifactCall>[0];
  submission: Parameters<WorkerArtifactCall>[1];
  call?: typeof callWorkerArtifact;
  replayBudget: { used: boolean };
};

/** Only open and part have an exact, replayable upload intent. The shared 403
 * body alone cannot distinguish a parent heartbeat from another denial. */
export async function callLeasedWorkerArtifact(input: ArtifactLeaseInput) {
  const { phase, submission, replayBudget, call = callWorkerArtifact, ...binding } = input;
  const replayable =
    !replayBudget.used && (phase === "open" || phase === "part") && submission.kind === `artifact.${phase}`;
  const intent = replayable ? canonicalJsonString(submission) : undefined;
  const initial = { ...binding, singleShot: phase === "commit" ? ("artifact.commit" as const) : undefined };
  const first = await withRenewingWorkerLease(initial, async (lease, signal, control) => {
    const parent = parentAuthority(control.body.lease);
    try {
      return { ok: true as const, upload: await call(binding.context, lease, phase, submission, signal) };
    } catch (error) {
      if (
        !parent ||
        !replayable ||
        signal.aborted ||
        !(error instanceof WorkerProtectedRouteError) ||
        error.status !== 403 ||
        Object.keys(error.responseBody).length !== 1 ||
        error.responseBody.error !== "REMOTE_WORKER_ASSIGNMENT_EXECUTION_REJECTED"
      )
        throw error;
      // Let the lease owner drain any in-flight renewal and recheck active control.
      return { ok: false as const, error, parent, lease };
    }
  });
  const refusal = first.value;
  if (refusal.ok) return { lease: first.lease, value: refusal.upload };

  // Re-enter the ordinary authorization path once. Never reuse the refused
  // proof or the old lease, and never catch a second rejection.
  return withRenewingWorkerLease({ ...binding, lease: first.lease }, async (lease, signal, control) => {
    if (
      replayBudget.used ||
      !advancedParentHeartbeat(refusal.lease, refusal.parent, lease, control.body.lease) ||
      canonicalJsonString(submission) !== intent
    )
      throw refusal.error;
    replayBudget.used = true;
    return call(binding.context, lease, phase, submission, signal);
  });
}
