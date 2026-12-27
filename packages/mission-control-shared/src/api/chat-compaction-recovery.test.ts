import { beforeEach, describe, expect, it, vi } from "vitest";

const request = vi.hoisted(() => vi.fn());
vi.mock("./client-core.js", () => ({ request }));
import {
  requestCompactionRecoveryApproval,
  startCompactionRecovery,
  repairCompactionRecord,
} from "./chat-compaction-recovery.js";

const pause = {
  actionKind: "force" as const,
  lastOutcome: "no_progress" as const,
  dimensionHash: "sha256:dimension",
  breakerRevision: 2,
};

beforeEach(() => {
  request.mockReset();
});

describe("compaction recovery api", () => {
  it("asks for the approval that belongs to exactly this pause", async () => {
    request.mockResolvedValue({ approval: { approvalId: "approval-1" }, approvalBindingHash: "sha256:binding" });
    await expect(requestCompactionRecoveryApproval("session/1", pause)).resolves.toMatchObject({
      approval: { approvalId: "approval-1" },
    });
    const [path, init] = request.mock.calls[0]!;
    expect(path).toBe("/api/v1/chat/sessions/session%2F1/compaction-breaker/approval-requests");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({
      dimensionHash: "sha256:dimension",
      actionKind: "force",
      expectedBreakerRevision: 2,
      reason: "The owner asked for another try at shortening this conversation.",
      expiresInSeconds: 300,
    });
  });

  it("starts the approved action with the same reason, because the approval is bound to it", async () => {
    request.mockResolvedValue({ action: { actionId: "action-1", status: "pending" } });
    await expect(
      startCompactionRecovery("session/1", { ...pause, actionKind: "repair" }, "approval-1"),
    ).resolves.toEqual({ actionId: "action-1", status: "pending" });
    const [path, init] = request.mock.calls[0]!;
    expect(path).toBe("/api/v1/chat/sessions/session%2F1/compaction-breaker/actions");
    expect(JSON.parse(init.body)).toEqual({
      dimensionHash: "sha256:dimension",
      actionKind: "repair",
      expectedBreakerRevision: 2,
      reason: "The owner asked to set the damaged shortening record of this conversation aside.",
      // The longest time there is. The Gateway ends the action with its approval, which this page can't time exactly.
      expiresInSeconds: 300,
      approvalId: "approval-1",
    });
  });

  it("runs the repair of an action", async () => {
    request.mockResolvedValue({ breaker: { status: "tripped", revision: 3 } });
    await expect(repairCompactionRecord("session/1", "action/1")).resolves.toMatchObject({ breaker: { revision: 3 } });
    expect(request).toHaveBeenCalledWith(
      "/api/v1/chat/sessions/session%2F1/compaction-breaker/actions/action%2F1/repair",
      { method: "POST" },
    );
  });
});
