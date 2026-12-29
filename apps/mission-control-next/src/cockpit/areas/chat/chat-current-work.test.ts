import { describe, it, expect } from "vitest";
import type { MissionThreadedRenderSurfaceInput } from "@goatcitadel/threaded-surface-core";
import { currentWork } from "./chat-current-work";

function fixture() {
  const steps = ["completed", "pending", "skipped"].map((status, index) => ({ status, stepId: String(index) }));
  const plan = { sessionId: "chat", turnId: "turn", planId: "p", steps, advisoryOnly: false, status: "running" };
  const trace = {
    sessionId: "chat",
    turnId: "turn",
    executionPlan: plan,
    status: "waiting_for_approval",
    pendingApprovalSummary: { approvalId: "approval" },
  };
  const turn = { trace, turnId: "turn", branch: { isSelectedPath: true }, citations: [], toolRuns: [] };
  const active = {
    thread: { sessionId: "chat", turns: [turn], activeLeafTurnId: "turn" },
    selectedSessionId: "chat",
    workspaceId: "local",
    pendingApproval: { approvalId: "approval" },
  };
  const input = {
    sessionRail: { selectedSessionId: "chat" },
    activeSessionSurfaceProps: active,
  } as unknown as MissionThreadedRenderSurfaceInput;
  return { active, trace, turn, plan, read: () => currentWork(input, "local") };
}

describe("Current work", () => {
  it("only counts finished steps and never treats an approval as a completed action", () => {
    const { read, active, trace } = fixture();
    const waiting = read();
    expect(waiting).toMatchObject({ progress: "1 of 3 done", reveal: true, review: { approvalId: "approval" } });
    active.pendingApproval.approvalId = "another";
    trace.status = "running";
    expect(read()).toMatchObject({
      review: null,
      key: waiting?.key,
      progress: "1 of 3 done",
      status: { tone: "running" },
    });
    trace.status = "cancelled";
    expect(read()).toMatchObject({ reveal: false, status: { label: "Cancelled" } });
  });

  it("hides progress for a proposal that did not execute", () => {
    const { read, plan } = fixture();
    plan.advisoryOnly = true;
    expect(read()).toMatchObject({ planOnly: true, progress: undefined });
  });

  it("never borrows steps from a different session or turn", () => {
    const { read, plan } = fixture();
    plan.sessionId = "previous";
    expect(read()?.steps).toEqual([]);
    plan.sessionId = "chat";
    plan.turnId = "different";
    expect(read()?.steps).toEqual([]);
  });

  it.each(["workspace", "session", "thread", "leaf", "branch", "trace", "turn"])("ignores stale %s", (part) => {
    const { active, turn, trace, read } = fixture();
    if (part === "workspace") active.workspaceId = "elsewhere";
    if (part === "session") active.selectedSessionId = "other";
    if (part === "thread") active.thread.sessionId = "other";
    if (part === "leaf") active.thread.activeLeafTurnId = "other";
    if (part === "branch") turn.branch.isSelectedPath = false;
    if (part === "trace") trace.sessionId = "other";
    if (part === "turn") trace.turnId = "other";
    expect(read()).toBeNull();
  });

  it("leaves ordinary chat alone", () => {
    const { read, plan, active, trace } = fixture();
    plan.turnId = "older";
    trace.status = "completed";
    active.pendingApproval.approvalId = "other";
    expect(read()).toBeNull();
  });
});
