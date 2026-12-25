import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalRequest } from "@goatcitadel/contracts";
import { readApprovalFollowOn } from "./approval-follow-on";
const api = vi.hoisted(() => ({ replay: vi.fn(), lifecycle: vi.fn(), run: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({
  fetchApprovalReplay: api.replay,
  fetchRuntimeLifecycle: api.lifecycle,
  fetchDurableRun: api.run,
}));
const approval = {
  approvalId: "a",
  linkage: { workspaceId: "one", sessionId: "s", turnId: "t", durableRunId: "wait" },
} as ApprovalRequest;
const wait = { runId: "wait", workflowKey: "approval.wait", status: "completed", payload: { approvalId: "a" } };
const verifiedChatTurn = { workspaceId: "one", sessionId: "s", turnId: "t" };
const payload = {
  ...verifiedChatTurn,
  version: "chat.turn.execute.v2",
  requestActor: { actorKind: "operator", actorId: "token:[REDACTED]", authActorId: "[REDACTED]" },
};
const original = { runId: "original", workflowKey: "chat.turn.execute", status: "waiting", payload, verifiedChatTurn };
beforeEach(() => {
  vi.resetAllMocks();
  api.replay.mockResolvedValue({ approval, durableRunId: "wait", effects: [], events: [] });
  api.lifecycle.mockResolvedValue({
    approval,
    canonical: { approvalId: "a", runId: "wait" },
    resolution: { runIdSource: "approval_linkage" },
    turns: [{ sessionId: "s", turnId: "t", durableRunId: "original" }],
  });
  api.run.mockImplementation(async (id) => (id === "wait" ? wait : original));
});
it.each(["waiting", "failed"])("distinguishes completed wait settlement from original %s work", async (status) => {
  api.run.mockImplementation(async (id) => (id === "wait" ? wait : { ...original, status }));
  const value = await readApprovalFollowOn(approval, "one", () => true);
  expect(value.wait?.status).toBe("completed");
  expect(value.run?.runId).toBe("original");
  expect(value.run?.status).toBe(status);
});
it("shows the original redacted Chat run after a denial without treating wait settlement as tool success", async () => {
  const denied = { ...approval, status: "rejected" } as ApprovalRequest;
  api.replay.mockResolvedValue({ approval: denied, durableRunId: "wait", effects: [], events: [] });
  api.run.mockImplementation(async (id) => (id === "wait" ? wait : { ...original, status: "completed" }));
  const result = await readApprovalFollowOn(denied, "one", () => true);
  expect(result.replay.approval.status).toBe("rejected");
  expect(result.run?.runId).toBe("original");
  expect(result.wait?.runId).toBe("wait");
});
it("requires the Gateway's verification even if the payload claims a matching identity", async () => {
  api.run.mockImplementation(async (id) =>
    id === "wait" ? wait : { ...original, verifiedChatTurn: undefined, payload: { ...payload, verifiedChatTurn } },
  );
  await expect(readApprovalFollowOn(approval, "one", () => true)).rejects.toThrow("could not be verified");
});
it("rejects an apparently verified record with no conversation identity", async () => {
  const unbound = { ...approval, linkage: { workspaceId: "one" } };
  api.replay.mockResolvedValue({ approval: unbound, durableRunId: "wait" });
  api.lifecycle.mockResolvedValue({ approval: unbound, canonical: { runId: "original" } });
  const missing = { workspaceId: "one" };
  api.run.mockImplementation(async (id) =>
    id === "wait" ? wait : { ...original, verifiedChatTurn: missing, payload: missing },
  );
  await expect(readApprovalFollowOn(approval, "one", () => true)).rejects.toThrow("could not be verified");
});
it.each(["workspaceId", "sessionId", "turnId"])("refuses a different verified %s", async (field) => {
  api.run.mockImplementation(async (id) =>
    id === "wait" ? wait : { ...original, verifiedChatTurn: { ...verifiedChatTurn, [field]: "foreign" } },
  );
  await expect(readApprovalFollowOn(approval, "one", () => true)).rejects.toThrow("conversation turn");
});
it("never treats wait-only canonical lifecycle as original execution", async () => {
  api.lifecycle.mockResolvedValue({
    approval,
    canonical: { runId: "wait" },
    resolution: { runIdSource: "approval_wait_run" },
    turns: [],
  });
  const result = await readApprovalFollowOn(approval, "one", () => true);
  expect(result.run).toBeUndefined();
  expect(result.wait?.status).toBe("completed");
});
it("refuses foreign scope and malformed original Chat binding", async () => {
  api.run.mockImplementation(async (id) =>
    id === "wait" ? wait : { ...original, payload: { ...payload, workspaceId: "foreign" } },
  );
  await expect(readApprovalFollowOn(approval, "one", () => true)).rejects.toThrow("workspace");
  api.run.mockImplementation(async (id) =>
    id === "wait" ? wait : { ...original, payload: { ...payload, turnId: "different" } },
  );
  await expect(readApprovalFollowOn(approval, "one", () => true)).rejects.toThrow(
    "conversation turn this approval was for",
  );
});
it("does not fetch work after current access changes during the lifecycle read", async () => {
  await expect(readApprovalFollowOn(approval, "one", () => false)).rejects.toThrow("access changed");
  expect(api.run).not.toHaveBeenCalled();
});
describe("an approval of no workspace (a skill change)", () => {
  const installWide = { approvalId: "a", kind: "skill.lifecycle", status: "approved" } as ApprovalRequest;
  it("accepts follow-on records of an install-wide approval that stay install-wide", async () => {
    api.replay.mockResolvedValue({ approval: installWide, effects: [], events: [] });
    api.lifecycle.mockResolvedValue({ approval: installWide, turns: [] });
    const result = await readApprovalFollowOn(installWide, "default", () => true);
    expect(result.replay.approval).toBe(installWide);
    expect(result.run).toBeUndefined();
    expect(result.wait).toBeUndefined();
    expect(api.run).not.toHaveBeenCalled();
  });
  it("accepts a decided device access request, whose linkage holds only its wait run", async () => {
    const device = { ...installWide, kind: "auth.device_access", linkage: { durableRunId: "wait" } } as ApprovalRequest;
    api.replay.mockResolvedValue({ approval: device, durableRunId: "wait", effects: [], events: [] });
    api.lifecycle.mockResolvedValue({
      approval: device,
      canonical: { approvalId: "a", runId: "wait" },
      resolution: { runIdSource: "approval_linkage" },
      turns: [],
    });
    const result = await readApprovalFollowOn(device, "default", () => true);
    expect(result.wait?.status).toBe("completed");
    expect(result.run).toBeUndefined();
  });
  it("refuses follow-on records of an install-wide approval that name a workspace", async () => {
    const linked = { ...installWide, linkage: { workspaceId: "default" } };
    for (const [replay, lifecycle] of [
      [installWide, linked],
      [linked, installWide],
      [linked, linked],
    ]) {
      api.replay.mockResolvedValue({ approval: replay, effects: [], events: [] });
      api.lifecycle.mockResolvedValue({ approval: lifecycle, turns: [] });
      await expect(readApprovalFollowOn(installWide, "default", () => true)).rejects.toThrow(
        "The follow-on record does not match this approval scope.",
      );
    }
  });
});
it("refuses a wait record from a different approval even with no original run", async () => {
  api.lifecycle.mockResolvedValue({
    approval,
    canonical: { runId: "wait" },
    resolution: { runIdSource: "approval_wait_run" },
    turns: [],
  });
  api.run.mockResolvedValue({ ...wait, payload: { approvalId: "foreign" } });
  await expect(readApprovalFollowOn(approval, "one", () => true)).rejects.toThrow("another request");
});
