import type {
  ApprovalStatus,
  AgentTestEstimate,
  AgentTestLevel,
  AgentTestResult,
  AgentTestResultStatus,
  AgentTestRun,
} from "@goatcitadel/contracts";
import { formatMoney, formatMoneyLowerBound, plural } from "@goatcitadel/mission-control-shared/content/format";
import type { StatusPresentation } from "@goatcitadel/mission-control-shared/content/status-vocabulary";

export const LEVELS: readonly { id: AgentTestLevel; label: string; meaning: string }[] = [
  {
    id: "answer_only",
    label: "Answer only",
    meaning: "The agents answer without tools. Nothing is saved, sent or changed.",
  },
  {
    id: "read_only",
    label: "Read only",
    meaning:
      "They can look things up with the tools you already allow without asking. Anything that needs your approval is refused, and nothing is changed.",
  },
  {
    id: "real_tools",
    label: "Real tools",
    meaning:
      "They can use their real tools, with your usual approvals. Changes they make are real. They still can't save memories, message people, set schedules or hand work to other agents, but a connected service may do any of these once you approve it.",
  },
];
export const levelLabel = (level: AgentTestLevel) => LEVELS.find(({ id }) => id === level)?.label ?? level;

const STATUSES: Readonly<Record<AgentTestResultStatus, StatusPresentation>> = {
  waiting: { label: "Waiting", tone: "neutral" },
  running: { label: "Answering", tone: "running" },
  needs_approval: { label: "Needs you", tone: "waiting" },
  finished: { label: "Finished", tone: "done" },
  partial: { label: "Cut short", tone: "waiting" },
  failed: { label: "Failed", tone: "failed" },
  stopped: { label: "Stopped", tone: "neutral" },
  not_run: { label: "Not run", tone: "neutral" },
};
/** A status a newer Gateway added reads as itself. */
export const resultStatus = (status: AgentTestResultStatus): StatusPresentation =>
  STATUSES[status] ?? { label: status, tone: "neutral" };

export const isActive = ({ status }: Pick<AgentTestResult, "status">) =>
  status === "waiting" || status === "running" || status === "needs_approval";

/** Only the decision. Whether the agent got any further shows in its own status. */
export const APPROVAL_DECIDED: Readonly<Record<Exclude<ApprovalStatus, "pending">, string>> = {
  approved: "This was approved.",
  edited: "This was approved with changes.",
  rejected: "This was rejected.",
};

export const OUTDATED: Readonly<Record<NonNullable<AgentTestResult["outdated"]>, string>> = {
  agent_changed: "This agent was changed after the test.",
  agent_deleted: "This agent has been deleted since.",
  model_changed: "Your default model has changed since.",
};

export function describeEstimate({ costUsd, unpriced, basis }: AgentTestEstimate, candidates: number): string {
  if (costUsd === undefined)
    return unpriced === candidates
      ? "Cost unknown: no known price"
      : `Cost unknown: no known price for ${plural(unpriced, "agent")}`;
  return `Estimated ${formatMoney(costUsd)}, from ${basis === "past_tests" ? "your earlier tests" : "a typical answer"}`;
}

/** What the answers are known to have cost together. */
export function describeTotal({ results, namesHidden }: AgentTestRun): string | undefined {
  if (namesHidden) return undefined;
  const ran = results.filter(({ status }) => status !== "waiting" && status !== "not_run");
  const costs = ran.flatMap(({ costUsd }) => (costUsd === undefined ? [] : [costUsd]));
  if (!costs.length) return ran.length ? "cost unknown" : undefined;
  const sum = costs.reduce((total, cost) => total + cost, 0);
  return costs.length === ran.length ? `cost ${formatMoney(sum)}` : formatMoneyLowerBound(sum).toLowerCase();
}

export function describeTools(result: AgentTestResult, level: AgentTestLevel): string {
  const calls = result.toolCalls ?? [];
  if (!calls.length) return level === "answer_only" ? "None available" : "None used";
  const count = (status: string) => calls.filter((call) => call.status === status).length;
  return (["called", "refused", "failed"] as const)
    .filter((status) => count(status))
    .map((status) => `${count(status)} ${status}`)
    .join(", ");
}

export const oneLine = (text: string) => text.replace(/\s+/gu, " ").trim();
