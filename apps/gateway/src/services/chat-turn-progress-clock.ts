import type { AgentRunLimits, ChatCompletionRequest, ChatReplyLimits } from "@goatcitadel/contracts";
import { estimateFirstProviderRequestInputTokens } from "./chat-agent-prompt-budget-receipt.js";

/**
 * How long a Chat turn may keep working. The turn budget counts from the last tool call that returned something
 * new, so work that is getting somewhere continues, while a stuck turn still ends after one budget. Past that only
 * the model's context window ends the turn, and the limits the user set, if any.
 */
export interface TurnProgressClock {
  /** From here on nothing new starts. Infinity without a time limit. */
  readonly stopStartingAt: number;
  /** Infinity without a limit. */
  readonly maxToolCalls: number;
  /** Tool calls with a result when the deadline last moved. */
  readonly productiveToolRuns: number;
}

/** What one of the limits saved on an agent ends. These hold for every turn, whatever its budget. */
export type AgentTurnCeiling = "agent_time" | "agent_tool_runs" | "agent_spend";
/** `spend` is a goal's own limit, which also holds for a turn that keeps one window. */
export type TurnCeiling = "time" | "tool_runs" | "context" | "spend" | AgentTurnCeiling;

/** Always left for the answer written from the work so far. */
export const TURN_FINAL_ANSWER_RESERVE_MS = 60_000;

/** Assumed when a hosted model's window is not known. */
const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;
/** About a third of the window at four characters a token, leaving room for denser text and the answer. */
const DIGEST_CHARS_PER_WINDOW_TOKEN = 1.4;
const MAX_DIGEST_CHARS = 400_000;
/** Share of the window a continued turn may fill; the next tool results still need room. */
const MAX_CONTEXT_FILL = 0.85;

export function createTurnProgressClock(limits: ChatReplyLimits, now: number): TurnProgressClock {
  return {
    stopStartingAt: now + (limits.maxMinutes ?? Number.POSITIVE_INFINITY) * 60_000,
    maxToolCalls: limits.maxToolCalls ?? Number.POSITIVE_INFINITY,
    productiveToolRuns: 0,
  };
}

export function renewTurnDeadline(input: {
  readonly clock: TurnProgressClock;
  readonly deadline: number;
  readonly windowMs: number;
  readonly productiveToolRuns: number;
  readonly now: number;
}): { clock: TurnProgressClock; deadline: number } {
  if (input.productiveToolRuns <= input.clock.productiveToolRuns) {
    return { clock: input.clock, deadline: input.deadline };
  }
  return {
    clock: { ...input.clock, productiveToolRuns: input.productiveToolRuns },
    deadline: Math.max(input.deadline, input.now + input.windowMs),
  };
}

/** Time a browser errand took does not count against the turn. */
export function creditTurnProgressClock(clock: TurnProgressClock, elapsedMs: number): TurnProgressClock {
  return { ...clock, stopStartingAt: clock.stopStartingAt + Math.max(0, elapsedMs) };
}

/** Whether a limit the user set ends the gathering now. Work already running may finish. */
export function readTurnCeiling(input: {
  readonly clock: TurnProgressClock;
  readonly toolRunsUsed: number;
  readonly now: number;
}): "time" | "tool_runs" | undefined {
  // Time comes first: past the tool-call limit a proved coding run may still ask for its answer, past the time not.
  if (input.now >= input.clock.stopStartingAt) return "time";
  return input.toolRunsUsed >= input.clock.maxToolCalls ? "tool_runs" : undefined;
}

/** How much text the closing answer pass may read about the work so far. */
export function resolveTurnDigestChars(contextWindowTokens?: number): number {
  const windowTokens = contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
  return Math.min(MAX_DIGEST_CHARS, Math.floor(windowTokens * DIGEST_CHARS_PER_WINDOW_TOKEN));
}

/** Whether the conversation, with its tool results, has nearly filled what the model can read. Images are not counted. */
export function isTurnContextNearlyFull(input: {
  readonly messages: ChatCompletionRequest["messages"];
  readonly tools: ChatCompletionRequest["tools"];
  readonly maxOutputTokens: number;
  readonly contextWindowTokens?: number;
  /** What the model's server counted in an earlier, shorter request of the turn. The estimate runs low on dense code. */
  readonly tokensRead?: number;
}): boolean {
  const messages = input.messages.map((message) =>
    Array.isArray(message.content)
      ? { ...message, content: message.content.filter((part) => part.type === "text") }
      : message,
  );
  const estimated = Math.max(
    input.tokensRead ?? 0,
    estimateFirstProviderRequestInputTokens({ messages, tools: input.tools }),
  );
  const windowTokens = input.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
  return estimated + input.maxOutputTokens >= windowTokens * MAX_CONTEXT_FILL;
}

export function describeTurnCeiling(ceiling: TurnCeiling, limits: ChatReplyLimits = {}): string {
  if (ceiling === "spend") return "This goal used up the limit you set before the work was finished.";
  if (ceiling === "context") {
    return "This reply gathered nearly as much as the model can read at once before the work was finished.";
  }
  const amount =
    ceiling === "tool_runs"
      ? countOf(limits.maxToolCalls ?? 0, "tool call")
      : countOf(limits.maxMinutes ?? 0, "minute");
  return `This reply reached the limit you set (${amount}) before the work was finished.`;
}

export const isAgentCeiling = (ceiling: TurnCeiling): ceiling is AgentTurnCeiling => ceiling.startsWith("agent_");

export function describeAgentCeiling(ceiling: AgentTurnCeiling, limits: Partial<AgentRunLimits>): string {
  const amount =
    ceiling === "agent_spend"
      ? `$${limits.costUsd}`
      : ceiling === "agent_tool_runs"
        ? countOf(limits.toolCalls ?? 0, "tool call")
        : countOf(limits.minutes ?? 0, "minute");
  return `This run reached the limit set for its agent (${amount}) before the work was finished.`;
}

const countOf = (count: number, unit: string) => `${count.toLocaleString("en-US")} ${unit}${count === 1 ? "" : "s"}`;
