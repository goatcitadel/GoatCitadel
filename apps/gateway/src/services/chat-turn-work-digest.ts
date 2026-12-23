import type { ChatCompletionRequest } from "@goatcitadel/contracts";

const SHORTENED = " [shortened]";

/**
 * The conversation and every tool result of a turn as plain text, for the tool-free answer pass that ends a long
 * turn. Plain text, because some providers refuse earlier tool calls in a request that offers no tools. When it does
 * not fit, the longest entries are shortened first, so early findings are not lost to later ones.
 */
export function buildTurnWorkDigest(messages: ChatCompletionRequest["messages"], maxChars: number): string {
  const entries = messages.flatMap(describeMessage);
  const separators = Math.max(0, entries.length - 1);
  const limit = resolveEntryLimit(
    entries.map((entry) => entry.length),
    maxChars - separators,
  );
  return entries
    .map((entry) => (entry.length <= limit ? entry : shorten(entry, limit)))
    .join("\n")
    .slice(0, maxChars);
}

function shorten(entry: string, limit: number): string {
  // With almost no room, the marker alone would take the whole share.
  return limit <= SHORTENED.length ? entry.slice(0, limit) : `${entry.slice(0, limit - SHORTENED.length)}${SHORTENED}`;
}

/** The largest per-entry length at which all entries together fit in the budget. */
function resolveEntryLimit(lengths: number[], budget: number): number {
  const ascending = [...lengths].sort((left, right) => left - right);
  let remaining = Math.max(0, budget);
  for (const [index, length] of ascending.entries()) {
    const share = Math.floor(remaining / (ascending.length - index));
    if (length > share) return share;
    remaining -= length;
  }
  return Number.POSITIVE_INFINITY;
}

function describeMessage(message: ChatCompletionRequest["messages"][number]): string[] {
  if (message.role === "system") return [];
  const text = readText(message.content);
  // The id comes first, so a shortened entry still shows which call a result belongs to.
  if (message.role === "tool") return [`Tool result ${message.tool_call_id}: ${text}`];
  const calls = readToolCalls(message).map((call) => `Tool call ${call}`);
  const speaker = message.role === "user" ? "User" : "Assistant";
  return [...(text ? [`${speaker}: ${text}`] : []), ...calls];
}

function readText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n")
    .trim();
}

function readToolCalls(message: unknown): string[] {
  const calls = isRecord(message) ? message.tool_calls : undefined;
  if (!Array.isArray(calls)) return [];
  return calls.flatMap((call: unknown) => {
    if (!isRecord(call)) return [];
    const fn = call.function;
    return isRecord(fn) && typeof fn.name === "string"
      ? [
          `${typeof call.id === "string" ? call.id : ""}: ${fn.name}(${typeof fn.arguments === "string" ? fn.arguments : ""})`,
        ]
      : [];
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
