import type { ChatThreadTurnRecord } from "@goatcitadel/contracts";
import type { MissionThreadedRenderSurfaceInput } from "@goatcitadel/threaded-surface-core";
import { presentRunStatus } from "@goatcitadel/mission-control-shared/content/status-vocabulary";
import { presentReply } from "./chat-finished-work";
import { isPlanOnly } from "./chat-vocabulary";

/** Each render reads one selected leaf. Never splice a previous turn's plan or a pending action from a different chat into it. */
export function currentWork(input: MissionThreadedRenderSurfaceInput, workspaceId: string) {
  const active = input.activeSessionSurfaceProps;
  const id = input.sessionRail.selectedSessionId;
  if (
    !id ||
    !active ||
    active.historicalReadOnly ||
    active.workspaceId !== workspaceId ||
    active.selectedSessionId !== id ||
    active.thread?.sessionId !== id
  )
    return null;
  const turn = active.thread.turns.filter((item) => item.branch.isSelectedPath).at(-1);
  if (
    !turn ||
    turn.trace?.sessionId !== id ||
    turn.trace.turnId !== turn.turnId ||
    (active.thread.activeLeafTurnId && active.thread.activeLeafTurnId !== turn.turnId)
  )
    return null;
  const { trace, turnId } = turn;
  const recorded = trace.executionPlan;
  const plan =
    recorded?.sessionId === id &&
    recorded.turnId === turnId &&
    (!trace.executionPlanId || trace.executionPlanId === recorded.planId)
      ? recorded
      : undefined;
  const attached = active.delegationRun?.attachedTurnId === turnId ? active.delegationRun : undefined;
  const delegation = trace.orchestration ?? attached;
  const tools = turn.toolRuns.filter((tool) => tool.sessionId === id && tool.turnId === turnId);
  const approval = active.pendingApproval;
  const review =
    approval &&
    (trace.pendingApprovalSummary?.approvalId === approval.approvalId ||
      tools.some((tool) => tool.status === "approval_required" && tool.approvalId === approval.approvalId))
      ? approval
      : null;
  const coding = trace.routing?.codingRun;
  const browser = tools.filter((tool) => tool.toolName === "browser.errand").at(-1);
  const background =
    trace.durable?.status === "backgrounded" ||
    trace.durable?.status === "paused" ||
    trace.durable?.status === "waiting";
  const working =
    background ||
    ["running", "queued", "waiting_for_tool", "waiting_for_approval", "waiting_for_user_input"].includes(trace.status);
  const supervised = !!(
    background ||
    plan ||
    delegation ||
    coding ||
    browser ||
    trace.codeModeRunId ||
    review ||
    trace.status === "waiting_for_approval" ||
    trace.status === "waiting_for_user_input"
  );
  if (!supervised && !turn.generatedArtifacts?.length && !tools.length && !turn.citations.length) return null;
  const steps = plan?.steps.length ? plan.steps : (delegation?.steps ?? []);
  const planOnly = plan
    ? plan.advisoryOnly || plan.status === "drafted" || isPlanOnly(plan)
    : !!delegation && isPlanOnly(delegation);
  const done = steps.filter((step) => step.status === "completed").length;
  const status = review
    ? { label: "Approval needed", tone: "waiting" as const }
    : planOnly
      ? { label: "Plan only", tone: "neutral" as const }
      : background && trace.durable?.status
        ? trace.durable.status === "backgrounded"
          ? { label: "In background", tone: "running" as const }
          : presentRunStatus(trace.durable.status)
        : presentReply(turn);
  return {
    turn,
    plan,
    delegation,
    tools,
    review,
    approvalId: review?.approvalId,
    coding,
    browser,
    steps,
    status,
    planOnly,
    title: plan?.objective || delegation?.objective || active.sessionTitle || "Latest response",
    progress: steps.length && !planOnly ? `${done} of ${steps.length} done` : undefined,
    reveal: working && supervised,
    // A promotion from plan to run, a wait or an approval resolution belongs to the same work.
    key: JSON.stringify([id, turnId]),
  };
}

export type CurrentWork = NonNullable<ReturnType<typeof currentWork>>;
export type WorkTarget = { approvalId: string } | { browserId: string } | { input: true };
export interface WorkActions {
  inspect: (turnId: ChatThreadTurnRecord["turnId"], tab: "turn" | "run" | "sources" | "files" | "background") => void;
  review: (target: WorkTarget) => void;
  artifact: (turnId: string, artifactId: string) => void;
}
