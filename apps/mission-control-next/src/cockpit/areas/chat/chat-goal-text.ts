import { CHAT_GOAL_SAME_FAILURE_LIMIT, type ChatGoalRunRecord } from "@goatcitadel/contracts";
import { formatCostUsd } from "@goatcitadel/mission-control-shared/content/cost-summary";
import { plural } from "@goatcitadel/mission-control-shared/content/format";

/** Limits are whole dollars unless "Keep going" added one to an uneven spend. */
export const goalMoney = (value: number) => (Number.isInteger(value) ? `$${value}` : formatCostUsd(value));

export function goalTitle(run: ChatGoalRunRecord): string {
  if (run.status === "done")
    return run.reason === "check_passed" ? "Goal done: the check passed" : "Goal finished, not checked";
  switch (run.reason) {
    case "same_failure":
      return `Goal paused: the check failed the same way ${CHAT_GOAL_SAME_FAILURE_LIMIT} times`;
    case "steps_used":
      return `Goal paused: ${run.stepsUsed} of ${run.stepLimit} steps used`;
    case "budget_used":
      return `Goal paused: ${formatCostUsd(run.costUsd)} of ${goalMoney(run.costLimitUsd)} spent`;
    case "needs_you":
      return "Goal paused: it needs something from you";
    case "step_stopped":
      return "Goal paused: you stopped the reply";
    case "step_failed":
      return "Goal paused: a step did not finish";
    case "check_blocked":
      return "Goal paused: the check could not run";
    default:
      return "Goal paused";
  }
}

export function goalProgress(run: ChatGoalRunRecord): string {
  const parts = [
    run.stepsUsed > 0 ? `Step ${run.stepsUsed} of ${run.stepLimit}` : `Up to ${plural(run.stepLimit, "step")}`,
    `${formatCostUsd(run.costUsd)} of ${goalMoney(run.costLimitUsd)}`,
  ];
  return run.lastCheck && !run.lastCheck.passed ? [...parts, "Last check failed"].join(" · ") : parts.join(" · ");
}

export const goalTotals = (run: ChatGoalRunRecord) =>
  `${plural(run.stepsUsed, "step")} · ${formatCostUsd(run.costUsd)}`;

/** What a paused goal says under its title. */
export function goalPausedDetail(run: ChatGoalRunRecord): string | undefined {
  if (run.reason === "same_failure") return run.lastCheck?.output.trim().split(/\r?\n/u).at(-1)?.trim() || undefined;
  if (run.stepsUsed >= run.stepLimit || run.costUsd >= run.costLimitUsd) {
    const more = `Keep going allows another ${plural(run.stepsPerRun, "step")} and ${goalMoney(run.budgetPerRunUsd)}.`;
    return run.detail ? `${run.detail} ${more}` : more;
  }
  return run.detail;
}
