import { REMOTE_WORKER_ASSIGNMENT_DISPATCH_AUTHORITY_SCHEMA_VERSION } from "@goatcitadel/contracts";
import { describe, expect, it, vi } from "vitest";
import type { LeaseBinding, RouteContext } from "./connected-worker-routes.js";
import { callLeasedWorkerArtifact } from "./worker-artifact-lease.js";
import type { callWorkerArtifact } from "./worker-artifact-publication.js";
import { WorkerProtectedRouteError } from "./worker-protected-route-client.js";

const parent = {
  schemaVersion: REMOTE_WORKER_ASSIGNMENT_DISPATCH_AUTHORITY_SCHEMA_VERSION,
  durableRunId: "run",
  durableRunAttempt: 1,
  dispatchOwnerId: "owner",
  durableRunVersion: 18,
  durableRunLeaseExpiresAt: "2099-01-01T00:02:00.000Z",
};
const heartbeat = { ...parent, durableRunVersion: 19, durableRunLeaseExpiresAt: "2099-01-01T00:02:05.000Z" };
const rejection = { error: "REMOTE_WORKER_ASSIGNMENT_EXECUTION_REJECTED" };

function fixture(phase: "open" | "part" | "commit" = "open") {
  const lease: LeaseBinding = {
    registryWorkspaceId: "registry",
    assignmentId: "assignment",
    assignmentGeneration: 1,
    leaseRevision: 1,
    leaseToken: "a".repeat(43),
  };
  const owner = {
    remainingLeaseMs: () => 60_000,
    renew: vi.fn(async (current: LeaseBinding) => ({
      ...current,
      leaseRevision: current.leaseRevision + 1,
      leaseToken: String(current.leaseRevision + 1).repeat(43),
    })),
  };
  const control = {
    before: parent as unknown,
    after: heartbeat as unknown,
    heartbeatAt: undefined as string | undefined,
    cancelled: false,
    mismatch: false,
  };
  const readControl = vi.fn(async (_context: RouteContext, current: LeaseBinding, _idempotencyKey: string) => {
    const initial = current.leaseRevision === 2;
    return {
      status: 200,
      body: {
        disposition: !initial && control.cancelled ? "cancel_requested" : "active",
        assignmentId: current.assignmentId,
        assignmentGeneration: current.assignmentGeneration,
        lease: {
          ...current,
          assignmentId: !initial && control.mismatch ? "other" : current.assignmentId,
          parentDispatchAuthority: initial ? control.before : control.after,
          heartbeatAt: control.heartbeatAt,
        },
      },
    };
  });
  const call = vi.fn<typeof callWorkerArtifact>().mockResolvedValue({ uploadId: "upload" });
  const submission = Object.freeze(
    phase === "open" ? { kind: "artifact.open", uploadAttempt: 1 } : { kind: `artifact.${phase}`, uploadId: "upload" },
  );
  const input = { context: {} as RouteContext, owner, lease, workerSentThrough: 1, observed: {}, readControl };
  return { input: { ...input, phase, submission, call, replayBudget: { used: false } }, control };
}

function refused() {
  return new WorkerProtectedRouteError("upload refused", 403, rejection);
}

describe("leased worker artifact publication", () => {
  it.each(["advanced", "late", "cancelled", "changed owner", "refused"])(
    "renews before sending a commit near the parent tick exactly once (%s)",
    async (mode) => {
      vi.useFakeTimers();
      try {
        const { input, control } = fixture("commit");
        control.heartbeatAt = "2099-01-01T00:00:04.975Z";
        if (mode === "late") control.after = parent;
        if (mode === "cancelled") control.cancelled = true;
        if (mode === "changed owner") control.after = { ...heartbeat, dispatchOwnerId: "other" };
        if (mode === "refused") input.call.mockRejectedValueOnce(refused());
        const pending = callLeasedWorkerArtifact(input);
        const withheld = mode === "cancelled" || mode === "changed owner";
        const result =
          withheld || mode === "refused"
            ? expect(pending).rejects.toThrow()
            : expect(pending).resolves.toMatchObject({ value: { uploadId: "upload" } });
        await vi.advanceTimersByTimeAsync(124);
        expect(input.call).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await result;
        expect(input.call).toHaveBeenCalledTimes(withheld ? 0 : 1);
        if (!withheld) expect(input.call.mock.calls[0]![1].leaseRevision).toBe(3);
        expect(input.replayBudget.used).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("sends without a second preflight when the next tick is well outside the publication window", async () => {
    const { input, control } = fixture("commit");
    control.heartbeatAt = "2099-01-01T00:00:01.000Z";
    await callLeasedWorkerArtifact(input);
    expect(input.call).toHaveBeenCalledOnce();
    expect(input.call.mock.calls[0]![1].leaseRevision).toBe(2);
  });

  it.each(["open", "part"] as const)("replays the identical %s once under refreshed authority", async (phase) => {
    const { input } = fixture(phase);
    input.call.mockRejectedValueOnce(refused());
    const result = await callLeasedWorkerArtifact(input);
    expect(result.value).toEqual({ uploadId: "upload" });
    expect(input.call).toHaveBeenCalledTimes(2);
    const [first, second] = input.call.mock.calls;
    expect(second![1].leaseRevision).toBeGreaterThan(first![1].leaseRevision);
    expect(second![1].leaseToken).not.toBe(first![1].leaseToken);
    for (const [, lease, sentPhase, submission] of input.call.mock.calls) {
      expect(lease).toMatchObject({
        assignmentId: "assignment",
        assignmentGeneration: 1,
        registryWorkspaceId: "registry",
      });
      expect(sentPhase).toBe(phase);
      expect(submission).toEqual(input.submission);
      expect(input.readControl).toHaveBeenCalledWith(input.context, lease, expect.any(String));
    }
    expect(result.lease.leaseRevision).toBeGreaterThan(second![1].leaseRevision);
  });

  it.each([
    ["missing original authority", undefined, heartbeat],
    ["missing refreshed authority", parent, undefined],
    ["malformed timestamp", parent, { ...heartbeat, durableRunLeaseExpiresAt: "bad" }],
    ["unchanged heartbeat", parent, parent],
    ["unchanged expiry", parent, { ...heartbeat, durableRunLeaseExpiresAt: parent.durableRunLeaseExpiresAt }],
    ["unchanged revision", parent, { ...heartbeat, durableRunVersion: parent.durableRunVersion }],
    ["changed run", parent, { ...heartbeat, durableRunId: "other" }],
    ["changed attempt", parent, { ...heartbeat, durableRunAttempt: 2 }],
    ["changed owner", parent, { ...heartbeat, dispatchOwnerId: "other" }],
  ] as const)("stops on %s", async (_label, before, after) => {
    const { input, control } = fixture();
    Object.assign(control, { before, after });
    input.call.mockRejectedValueOnce(refused());
    await expect(callLeasedWorkerArtifact(input)).rejects.toThrow();
    expect(input.call).toHaveBeenCalledOnce();
  });

  it.each([
    ["commit", refused()],
    ["part", new WorkerProtectedRouteError("wrong status", 409, rejection)],
    ["open", new WorkerProtectedRouteError("wrong route", 403, { error: "REMOTE_WORKER_ASSIGNMENT_REJECTED" })],
    ["open", new WorkerProtectedRouteError("extra field", 403, { ...rejection, extra: true })],
    ["part", new Error("transport lost")],
  ] as const)("propagates a non-replayable %s failure (%s)", async (phase, error) => {
    const { input } = fixture(phase);
    input.call.mockRejectedValueOnce(error);
    await expect(callLeasedWorkerArtifact(input)).rejects.toBe(error);
    expect(input.call).toHaveBeenCalledOnce();
  });

  it.each(["cancelled", "mismatch", "renewal"] as const)("requires fresh authorization after %s", async (mode) => {
    const { input, control } = fixture();
    input.call.mockImplementationOnce(async () => {
      if (mode === "renewal") input.owner.renew.mockRejectedValueOnce(refused());
      else control[mode] = true;
      throw refused();
    });
    await expect(callLeasedWorkerArtifact(input)).rejects.toThrow();
    expect(input.call).toHaveBeenCalledOnce();
  });

  it("does not replay a part whose contents changed", async () => {
    const { input } = fixture("part");
    const submission = { kind: "artifact.part", uploadId: "upload", part: { globalSequence: 1 } };
    input.call.mockImplementationOnce(async () => {
      submission.part.globalSequence++;
      throw refused();
    });
    await expect(callLeasedWorkerArtifact({ ...input, submission })).rejects.toThrow("upload refused");
    expect(input.call).toHaveBeenCalledOnce();
  });

  it("shares a single replay across opening and sending a part", async () => {
    const { input } = fixture();
    input.call.mockRejectedValueOnce(refused());
    await callLeasedWorkerArtifact(input);
    const part = fixture("part").input;
    part.call.mockRejectedValueOnce(refused());
    await expect(callLeasedWorkerArtifact({ ...part, replayBudget: input.replayBudget })).rejects.toThrow(
      "upload refused",
    );
    expect(part.call).toHaveBeenCalledOnce();
  });

  it("propagates the second refusal without a third attempt", async () => {
    const { input } = fixture("part");
    const second = refused();
    input.call.mockRejectedValueOnce(refused()).mockRejectedValueOnce(second);
    await expect(callLeasedWorkerArtifact(input)).rejects.toBe(second);
    expect(input.call).toHaveBeenCalledTimes(2);
  });
});
