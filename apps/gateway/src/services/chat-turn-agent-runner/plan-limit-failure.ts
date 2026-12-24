import type { ChatPlanLimitFailureRecord } from "@goatcitadel/contracts";

const PLAN_LIMIT_TYPE = /"type"\s*:\s*"usage_limit_reached"/i;
const RESETS_AT_SECONDS = /"resets_at"\s*:\s*(\d+)/i;
const RESETS_IN_SECONDS = /"resets_in_seconds"\s*:\s*(\d+)/i;
/** Plans reset within hours, a week or a month; anything later is a misread value, not a time to promise. */
const MAX_RESET_AHEAD_MS = 32 * 24 * 60 * 60_000;
const MAX_CAUSE_DEPTH = 5;

/**
 * The plan limit behind a failed answer, or undefined when something else stopped it. An ordinary rate limit and an
 * unpaid API account are not plan limits: neither has a reset the operator can wait for.
 */
export function extractPlanLimitFailureRecord(
  error: unknown,
  now = Date.now(),
): ChatPlanLimitFailureRecord | undefined {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth += 1) {
    const limit = readPlanLimit(current, now);
    if (limit) return limit;
    current = current.cause;
  }
  return undefined;
}

function readPlanLimit(error: Error, now: number): ChatPlanLimitFailureRecord | undefined {
  if ("reasonCode" in error && error.reasonCode === "claude_cli_usage_limited") {
    if (!("planLimitReached" in error) || error.planLimitReached !== true) return undefined;
    const resetsAt =
      "planLimitResetsAt" in error && typeof error.planLimitResetsAt === "string"
        ? Date.parse(error.planLimitResetsAt)
        : undefined;
    return withResetTime(resetsAt, now);
  }
  if (!PLAN_LIMIT_TYPE.test(error.message)) return undefined;
  const at = RESETS_AT_SECONDS.exec(error.message)?.[1];
  const wait = RESETS_IN_SECONDS.exec(error.message)?.[1];
  return withResetTime(at ? Number(at) * 1_000 : wait ? now + Number(wait) * 1_000 : undefined, now);
}

function withResetTime(at: number | undefined, now: number): ChatPlanLimitFailureRecord {
  if (at === undefined || !Number.isFinite(at) || at <= now || at - now > MAX_RESET_AHEAD_MS) return {};
  return { resetsAt: new Date(at).toISOString() };
}
