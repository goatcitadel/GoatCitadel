import {
  CHAT_GOAL_NO_PROGRESS_LIMIT,
  CHAT_GOAL_SAME_FAILURE_LIMIT,
  isChatGoalBudgetUsd,
  type ChatGoalRunRecord,
} from "@goatcitadel/contracts";
import { formatCostUsd } from "@goatcitadel/mission-control-shared/content/cost-summary";

/** Whole dollars stay whole; any other amount shows its cents. */
const goalMoney = (value: number) => (Number.isInteger(value) ? `$${value}` : formatCostUsd(value));

export function goalTitle(run: ChatGoalRunRecord): string {
  if (run.status === "done")
    return run.reason === "check_passed" ? "Goal done: the check passed" : "Goal finished, not checked";
  switch (run.reason) {
    case "same_failure":
      return `Goal paused: the check failed the same way ${CHAT_GOAL_SAME_FAILURE_LIMIT} times`;
    case "no_progress":
      return `Goal paused: its last ${CHAT_GOAL_NO_PROGRESS_LIMIT} replies brought nothing new`;
    case "budget_used":
      return `Goal paused: ${goalUse(run)}`;
    case "needs_you":
      return "Goal paused: it needs something from you";
    case "step_stopped":
      return "Goal paused: you stopped the reply";
    case "step_failed":
      return "Goal paused: a reply did not finish";
    case "check_blocked":
      return "Goal paused: the check could not run";
    default:
      return "Goal paused";
  }
}

export function goalProgress(run: ChatGoalRunRecord): string {
  const parts = ["Working", goalUse(run)];
  return run.lastCheck && !run.lastCheck.passed ? [...parts, "Last check failed"].join(" · ") : parts.join(" · ");
}

/** "Used", never "spent": a subscription sends no bill for a reply. */
export function goalUse({ costUsd, costLimitUsd }: ChatGoalRunRecord): string {
  const used = formatCostUsd(costUsd);
  return costLimitUsd === undefined ? `${used} used` : `${used} of ${goalMoney(costLimitUsd)} used`;
}

export const goalTotal = (run: ChatGoalRunRecord) => `${formatCostUsd(run.costUsd)} used`;

/** What a paused goal says under its title. */
export function goalPausedDetail(run: ChatGoalRunRecord): string | undefined {
  const why = run.reason === "same_failure" ? run.lastCheck?.output.trim().split(/\r?\n/u).at(-1)?.trim() : run.detail;
  return [why, moreAllowed(run)].filter(Boolean).join("\n") || undefined;
}

/** "Keep going" allows more only once the limit is reached and no reply is still waiting to be checked. */
function moreAllowed(run: ChatGoalRunRecord): string | undefined {
  const { budgetPerRunUsd, costLimitUsd, costUsd, reason } = run;
  if (budgetPerRunUsd === undefined || costLimitUsd === undefined || costUsd < costLimitUsd) return undefined;
  const replyInHand =
    reason === "check_blocked" || reason === "paused_by_you" || (reason === "step_failed" && run.detail);
  return replyInHand ? undefined : `Keep going allows another ${goalMoney(budgetPerRunUsd)}.`;
}

/** Reads what the operator typed as a limit: nothing means no limit, and anything unclear is refused. */
export function parseGoalLimit(text: string): { ok: true; budgetUsd?: number } | { ok: false } {
  const typed = text.trim();
  if (!typed) return { ok: true };
  const amount = /^\$?\s*(\d+(?:\.\d+)?|\.\d+)$/u.exec(typed)?.[1];
  const budgetUsd = Number(amount);
  return amount && isChatGoalBudgetUsd(budgetUsd) ? { ok: true, budgetUsd } : { ok: false };
}
