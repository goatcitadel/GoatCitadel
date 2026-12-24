import { formatClockTime, formatDayMonth } from "@goatcitadel/mission-control-shared/content/format";

/** Subscriptions the Gateway can sign in with, by the name people know them by. */
const PLAN_NAMES: Readonly<Record<string, string>> = {
  "openai-codex": "ChatGPT plan",
  "claude-code": "Claude plan",
  "claude-code-cli": "Claude plan",
};

export function planName(providerId: string | undefined, providerLabel: string | undefined): string {
  return (providerId ? PLAN_NAMES[providerId] : undefined) ?? providerLabel ?? "Your plan";
}

/** "today at 3:00 PM", "tomorrow at 3:00 PM" or "28 Dec at 3:00 PM", in the reader's own time zone. */
export function describeResetTime(resetsAt: string, now: number): string {
  const at = new Date(resetsAt);
  return `${describeDay(at, new Date(now))} at ${formatClockTime(at)}`;
}

/** The same time for a button, where today goes without saying: "at 3:00 PM", "tomorrow at 3:00 PM". */
export function describeRetryTime(resetsAt: string, now: number): string {
  return describeResetTime(resetsAt, now).replace(/^today /, "");
}

function describeDay(at: Date, now: Date): string {
  const days = Math.round((startOfDay(at) - startOfDay(now)) / 86_400_000);
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  if (days === -1) return "yesterday";
  return formatDayMonth(at);
}

/** When "today" stops being true for the reader: the next midnight on their own clock. */
export function nextMidnight(now: number): number {
  const at = new Date(now);
  return new Date(at.getFullYear(), at.getMonth(), at.getDate() + 1).getTime();
}

function startOfDay(value: Date): number {
  return new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
}
