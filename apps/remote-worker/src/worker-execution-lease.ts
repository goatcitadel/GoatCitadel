import { canonicalJsonString } from "@goatcitadel/contracts";
import type { readControl, LeaseBinding, RouteContext } from "./connected-worker-routes.js";
import type { WorkerAssignmentLeaseOwner } from "./worker-assignment-lease-owner.js";
import { renewWorkerLeaseControl } from "./worker-lease-control.js";
import { advancedParentHeartbeat, parentAuthority, singleShotDelayMs } from "./worker-parent-heartbeat.js";

interface ExecutionLeaseOwner {
  renew: WorkerAssignmentLeaseOwner["renew"];
  remainingLeaseMs: WorkerAssignmentLeaseOwner["remainingLeaseMs"];
}

/** Retain one assignment's lease while awaiting Gateway work. A renewal or
 * control failure aborts the owned request and drains the exact pending renewal;
 * it does not mint a replacement assignment or retry an uncertain inference. */
export async function withRenewingWorkerLease<T>(
  input: {
    context: RouteContext;
    owner: ExecutionLeaseOwner;
    lease: LeaseBinding;
    workerSentThrough: number;
    observed: Record<string, unknown>;
    readControl?: typeof readControl;
    singleShot?: "artifact.commit" | "chat.tool";
  },
  execute: (lease: LeaseBinding, signal: AbortSignal, control: Awaited<ReturnType<typeof readControl>>) => Promise<T>,
  shouldParkVerifiedResult?: (value: T) => boolean,
): Promise<{ lease: LeaseBinding; value: T }> {
  const controller = new AbortController();
  let lease = input.lease;
  let renewal: Promise<unknown> | undefined;
  let nextTimer: ReturnType<typeof setTimeout> | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let failure: Error | undefined;
  const fail = (message: string): void => {
    failure ??= new Error(message);
    controller.abort();
  };
  const arm = (): void => {
    clearTimeout(expiryTimer);
    const remaining = input.owner.remainingLeaseMs();
    if (!Number.isFinite(remaining) || remaining < 150 || remaining > 900_000)
      throw new Error("Worker renewal has no sufficient bounded lease window.");
    expiryTimer = setTimeout(() => fail("Worker lease expired while execution was pending."), remaining);
    nextTimer = setTimeout(
      () => {
        renewal = renew().catch(() => fail("Worker lease renewal or control could not be confirmed."));
      },
      Math.min(5_000, Math.max(50, remaining / 3)),
    );
  };
  const renew = async (schedule = true) => {
    const refreshed = await renewWorkerLeaseControl({ ...input, lease });
    lease = refreshed.lease;
    if (refreshed.control.body.disposition !== "active")
      throw new Error("Worker assignment was cancelled or is no longer active.");
    if (schedule && !stopped && !failure) arm();
    return refreshed.control;
  };
  try {
    // Renew and inspect cancellation before spending provider work. This also
    // avoids relying on a stale recovered renewal's timing projection.
    let control = await renew(false);
    const delay = input.singleShot ? singleShotDelayMs(control.body.lease, input.singleShot) : 0;
    if (delay > 0 && input.owner.remainingLeaseMs() > delay + 150) {
      // No request is in flight. Recheck cancellation and renew the lease
      // after the expected tick, before arming timers or sending any bytes.
      const before = lease;
      const previous = parentAuthority(control.body.lease);
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
      control = await renew(false);
      // A delayed heartbeat can leave the same parent current. The second
      // protected control, never the predicted time, determines authority.
      const current = parentAuthority(control.body.lease);
      if (
        !previous ||
        !current ||
        (canonicalJsonString(previous) !== canonicalJsonString(current) &&
          !advancedParentHeartbeat(before, previous, lease, control.body.lease))
      )
        throw new Error("Worker operation lost its parent authority.");
    }
    arm();
    const value = await execute(lease, controller.signal, control);
    stopped = true;
    clearTimeout(nextTimer);
    await renewal;
    if (failure) throw failure;
    // Verified parked work cannot continue or publish; its parent may now be
    // waiting. Prior renewal failures still stop it. Other work must re-enter
    // the exact active renewal fence before any subsequent publication.
    if (!shouldParkVerifiedResult?.(value)) await renew();
    if (input.owner.remainingLeaseMs() <= 0) throw new Error("Worker completion lost its lease window.");
    return { lease, value };
  } finally {
    stopped = true;
    clearTimeout(nextTimer);
    clearTimeout(expiryTimer);
    controller.abort();
    await renewal;
  }
}
