import { REMOTE_WORKER_ASSIGNMENT_DISPATCH_AUTHORITY_SCHEMA_VERSION } from "@goatcitadel/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  readControl,
  readWorkload,
  type LeaseBinding,
  type RouteContext,
  type renewLease,
} from "./connected-worker-routes.js";
import { WorkerAssignmentLeaseOwner } from "./worker-assignment-lease-owner.js";
import { WorkerCredentialVault } from "./worker-credential-vault.js";
import { createInMemoryWorkerDurableState } from "./worker-durable-state.js";
import { WorkerProtectedRouteError } from "./worker-protected-route-client.js";
import { readLeasedWorkerWorkload } from "./worker-workload-lease.js";

vi.mock("./connected-worker-routes.js", async (original) => ({
  ...(await original<typeof import("./connected-worker-routes.js")>()),
  readControl: vi.fn(),
  readWorkload: vi.fn(),
}));
beforeEach(() => vi.resetAllMocks());

const parent = {
  schemaVersion: REMOTE_WORKER_ASSIGNMENT_DISPATCH_AUTHORITY_SCHEMA_VERSION,
  durableRunId: "run",
  durableRunAttempt: 2,
  dispatchOwnerId: "dispatch",
  durableRunVersion: 20,
  durableRunLeaseExpiresAt: "2099-01-01T00:02:00.000Z",
};
const heartbeat = { ...parent, durableRunVersion: 21, durableRunLeaseExpiresAt: "2099-01-01T00:02:05.000Z" };
const rejected = { error: "REMOTE_WORKER_ASSIGNMENT_DISPATCH_REJECTED" };
const denied = new WorkerProtectedRouteError("workload read refused", 403, rejected);
const workload = { status: 200, body: { workload: { workloadSha256: "a".repeat(64) } } };

async function fixture() {
  const state = createInMemoryWorkerDurableState();
  const vault = await WorkerCredentialVault.open(state);
  const context = {} as RouteContext;
  const observed = {};
  const base = { assignmentId: "assignment", assignmentGeneration: 3, leaseRevision: 7 };
  await vault.retainLease({ ...base, rawLeaseToken: "b".repeat(43) });
  await state.write("connected-run", JSON.stringify({ assignmentId: base.assignmentId }));
  const receipt = (leaseRevision: number, parentDispatchAuthority: unknown) => ({
    ...base,
    registryWorkspaceId: "registry",
    leaseRevision,
    workerSentThrough: 6,
    parentDispatchAuthority,
    heartbeatAt: "2099-01-01T00:00:00.000Z",
    expiresAt: "2099-01-01T00:01:00.000Z",
  });
  const renew = vi.fn<typeof renewLease>(async (_ctx, held) => ({
    status: 200,
    body: { disposition: "renewed", lease: receipt(held.leaseRevision + 1, heartbeat) },
  }));
  const owner = new WorkerAssignmentLeaseOwner(context, state, vault, "registry", {
    sync: async () => ({ status: 200, body: { disposition: "synchronized", lease: receipt(7, parent) } }),
    renew,
  });
  const lease = (await owner.resumeOrClaim(observed))!;
  const control = {
    ...base,
    disposition: "active",
    lease: receipt(8, heartbeat),
  };
  vi.mocked(readControl).mockResolvedValue({ status: 200, body: control });
  vi.mocked(readWorkload).mockResolvedValue(workload);
  const controller = new AbortController();
  const key = (held: LeaseBinding) => `workload:${held.assignmentId}:${held.leaseRevision}`;
  return { input: { lease, owner, context, observed, key, signal: controller.signal }, control, renew, controller };
}

describe("worker workload reads across parent heartbeats", () => {
  it("keeps the ordinary read on its original lease", async () => {
    const { input, renew } = await fixture();
    expect(await readLeasedWorkerWorkload(input)).toEqual({ lease: input.lease, workload });
    expect(readWorkload).toHaveBeenCalledOnce();
    expect(renew).not.toHaveBeenCalled();
  });

  it("rotates the retained lease, checks active control and rereads once with the current watermark", async () => {
    const { input, renew } = await fixture();
    vi.mocked(readWorkload).mockRejectedValueOnce(denied);
    const result = await readLeasedWorkerWorkload(input);
    expect(result.workload).toEqual(workload);
    expect(result.lease.leaseRevision).toBe(8);
    expect(result.lease.leaseToken).not.toBe(input.lease.leaseToken);
    expect(renew).toHaveBeenCalledExactlyOnceWith(
      input.context,
      input.lease,
      expect.objectContaining({ workerSentThrough: 6 }),
    );
    expect(readControl).toHaveBeenCalledExactlyOnceWith(input.context, result.lease, expect.any(String));
    expect(readWorkload).toHaveBeenCalledTimes(2);
    expect(readWorkload).toHaveBeenNthCalledWith(1, input.context, input.lease, "workload:assignment:7", input.signal);
    expect(readWorkload).toHaveBeenNthCalledWith(2, input.context, result.lease, "workload:assignment:8", input.signal);
    expect(input.owner.parentFor(result.lease)).toEqual(heartbeat);
    expect(input.owner.parentFor(input.lease)).toBeUndefined();
  });

  it.each([
    new Error("ambiguous transport failure"),
    new WorkerProtectedRouteError("wrong status", 401, rejected),
    new WorkerProtectedRouteError("wrong route", 403, { error: "REMOTE_WORKER_ASSIGNMENT_REJECTED" }),
    new WorkerProtectedRouteError("extra detail", 403, { ...rejected, detail: "other" }),
  ])("does not refresh on $message", async (error) => {
    const { input, renew } = await fixture();
    vi.mocked(readWorkload).mockRejectedValueOnce(error);
    await expect(readLeasedWorkerWorkload(input)).rejects.toBe(error);
    expect(renew).not.toHaveBeenCalled();
    expect(readWorkload).toHaveBeenCalledOnce();
  });

  it.each([
    ["unchanged heartbeat", parent],
    ["unchanged expiry", { ...heartbeat, durableRunLeaseExpiresAt: parent.durableRunLeaseExpiresAt }],
    ["different parent run", { ...heartbeat, durableRunId: "other" }],
    ["different attempt", { ...heartbeat, durableRunAttempt: 3 }],
    ["different owner", { ...heartbeat, dispatchOwnerId: "other" }],
    ["missing proof", undefined],
  ] as const)("withholds the second read for %s", async (_label, evidence) => {
    const { input, control } = await fixture();
    control.lease.parentDispatchAuthority = evidence;
    vi.mocked(readWorkload).mockRejectedValueOnce(denied);
    await expect(readLeasedWorkerWorkload(input)).rejects.toBe(denied);
    expect(readWorkload).toHaveBeenCalledOnce();
  });

  it.each(["cancelled", "different lease", "aborted", "renewal failed", "expired", "unrelated generation"])(
    "does not read again when %s",
    async (condition) => {
      const { input, control, renew, controller } = await fixture();
      if (condition === "cancelled") control.disposition = "cancel_requested";
      if (condition === "different lease") control.lease.leaseRevision++;
      if (condition === "aborted")
        vi.mocked(readControl).mockImplementationOnce(async () => {
          controller.abort();
          return { status: 200, body: control };
        });
      if (condition === "renewal failed") renew.mockRejectedValueOnce(new Error("renewal failed"));
      if (condition === "expired") vi.spyOn(input.owner, "remainingLeaseMs").mockReturnValue(0);
      if (condition === "unrelated generation") input.lease = { ...input.lease, assignmentGeneration: 4 };
      vi.mocked(readWorkload).mockRejectedValueOnce(denied);
      await expect(readLeasedWorkerWorkload(input)).rejects.toThrow();
      expect(readWorkload).toHaveBeenCalledOnce();
      if (condition === "unrelated generation") expect(renew).not.toHaveBeenCalled();
    },
  );

  it("propagates the second rejection without a third read", async () => {
    const { input, renew } = await fixture();
    vi.mocked(readWorkload).mockRejectedValue(denied);
    await expect(readLeasedWorkerWorkload(input)).rejects.toBe(denied);
    expect(readWorkload).toHaveBeenCalledTimes(2);
    expect(renew).toHaveBeenCalledOnce();
  });
});
