import type { ChatContextUsageResponse } from "@goatcitadel/contracts";

/** From here on the conversation says how full it is above the message box. */
export const CONTEXT_NOTICE_PERCENT = 75;

/** How full the conversation is, or undefined while its size or the model's window is unknown. */
export function contextPercent(usage: ChatContextUsageResponse["usage"] | undefined): number | undefined {
  if (!usage?.contextWindowTokens) return undefined;
  return Math.min(100, Math.round((usage.usedTokens / usage.contextWindowTokens) * 100));
}

/** Sizes are approximate, so they are shown to two or three meaningful digits. */
function roundTokens(tokens: number): string {
  const step = tokens >= 10_000 ? 1_000 : tokens >= 1_000 ? 100 : 10;
  return (Math.max(1, Math.round(tokens / step)) * step).toLocaleString();
}

export function describeContextUsage(usage: ChatContextUsageResponse["usage"]): string {
  if (!usage) return "The size shows after the next answer.";
  const used = roundTokens(usage.usedTokens);
  const percent = contextPercent(usage);
  return percent === undefined
    ? `About ${used} tokens. This model's limit isn't known.`
    : `About ${used} of ${usage.contextWindowTokens!.toLocaleString()} tokens (${percent}%)`;
}
