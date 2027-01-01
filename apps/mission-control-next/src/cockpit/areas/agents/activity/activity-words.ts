import {
  AGENT_RUN_STATUSES,
  type AgentActivityTotals,
  type AgentRun,
  type AgentRunOrigin,
  type AgentRunStatus,
  type AgentRunToolCall,
  type ApprovalStatus,
} from "@goatcitadel/contracts";
import { formatMoney, formatMoneyLowerBound, plural } from "@goatcitadel/mission-control-shared/content/format";
import type { StatusPresentation } from "@goatcitadel/mission-control-shared/content/status-vocabulary";

const STATUSES: Readonly<Record<AgentRunStatus, StatusPresentation>> = {
  queued: { label: "Waiting to start", tone: "neutral" },
  running: { label: "Running", tone: "running" },
  needs_you: { label: "Needs you", tone: "waiting" },
  // Not "Succeeded": a run that ended says nothing about whether its answer is right.
  finished: { label: "Finished", tone: "done" },
  partial: { label: "Cut short", tone: "waiting" },
  failed: { label: "Failed", tone: "failed" },
  stopped: { label: "Stopped", tone: "neutral" },
  no_record: { label: "No result saved", tone: "neutral" },
};
/** A status a newer Gateway added reads as itself. */
export const runStatus = (status: AgentRunStatus): StatusPresentation =>
  STATUSES[status] ?? { label: status, tone: "neutral" };

const ORIGINS: Readonly<Record<AgentRunOrigin, string>> = {
  chat: "Asked in a chat",
  delegated: "Handed over in a chat",
  test: "Agent test",
};
export const describeOrigin = (origin: AgentRunOrigin) => ORIGINS[origin] ?? origin;

export const agentName = ({ agentName, roleId }: Pick<AgentRun, "agentName" | "roleId">) =>
  agentName ?? `${roleId} (deleted)`;

const COUNTED: Readonly<Record<AgentRunStatus, string>> = {
  queued: "waiting to start",
  running: "running",
  needs_you: "waiting for you",
  finished: "finished",
  partial: "cut short",
  failed: "failed",
  stopped: "stopped",
  no_record: "with no result saved",
};

/** "12 runs: 9 finished, 2 failed, 1 waiting for you." */
export function describeTotals({ runs, byStatus }: AgentActivityTotals): string {
  const parts = AGENT_RUN_STATUSES.flatMap((status) => {
    const count = byStatus[status];
    return count ? [{ count, words: `${count.toLocaleString()} ${COUNTED[status]}` }] : [];
  }).sort((a, b) => b.count - a.count);
  return `${plural(runs, "run")}${parts.length ? `: ${parts.map(({ words }) => words).join(", ")}` : ""}.`;
}

export function totalCost(totals: AgentActivityTotals): { value: string; hint?: string } {
  const { runs, costUsd, costMissingRuns, unbilledRuns } = totals;
  const value =
    costUsd === undefined
      ? costMissingRuns
        ? "Unknown"
        : "None"
      : costMissingRuns
        ? formatMoneyLowerBound(costUsd)
        : formatMoney(costUsd);
  const hint = [
    costMissingRuns && costMissingRuns < runs ? `Unknown for ${plural(costMissingRuns, "run")}` : "",
    unbilledRuns ? `${plural(unbilledRuns, "run")} on a subscription or this computer` : "",
  ].filter(Boolean);
  return { value, ...(hint.length ? { hint: hint.join(". ") } : {}) };
}

/** Undefined while nothing has been used yet. */
export function runCost({ costUsd, costMissing, unbilled, status }: AgentRun): string | undefined {
  if (costUsd !== undefined) return costMissing ? formatMoneyLowerBound(costUsd) : formatMoney(costUsd);
  if (costMissing) return "Cost unknown";
  if (unbilled) return unbilled === "local" ? "Ran on this computer" : "Covered by a subscription";
  return status === "failed" || status === "stopped" ? "No model was used" : undefined;
}

export function runTokens({
  inputTokens,
  outputTokens,
  tokensMissing,
}: Pick<AgentRun, "inputTokens" | "outputTokens"> & { tokensMissing?: boolean }): string {
  if (inputTokens === undefined && outputTokens === undefined) return "Unknown";
  return `${tokensMissing ? "At least " : ""}${inputTokens?.toLocaleString() ?? "unknown"} in, ${outputTokens?.toLocaleString() ?? "unknown"} out`;
}

const TOOL_RESULTS: Readonly<Record<AgentRunToolCall["status"], string>> = {
  called: "Done",
  refused: "Refused",
  failed: "Failed",
  waiting: "Waiting for you",
  running: "Running",
};
const DECISIONS: Readonly<Record<ApprovalStatus, string>> = {
  pending: "asked first, not decided",
  approved: "asked first, approved",
  edited: "asked first, approved with changes",
  rejected: "asked first, rejected",
};
export function describeToolCall({ status, approval, reason }: AgentRunToolCall): string {
  const asked = approval && status !== "waiting" ? `, ${DECISIONS[approval] ?? approval}` : "";
  return `${TOOL_RESULTS[status] ?? status}${asked}${reason ? `. ${reason}` : ""}`;
}
