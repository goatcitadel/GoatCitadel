import type { ChatCompletionRequest } from "@goatcitadel/contracts";
import { estimateFirstProviderRequestInputTokens } from "./chat-agent-prompt-budget-receipt.js";

/**
 * How long a Chat turn may keep working. The turn budget counts from the last tool call that returned something
 * new, so work that is getting somewhere continues, while a stuck turn still ends after one budget. The totals
 * are the hard stop.
 */
export interface ChatTurnExtension {
  readonly totalBudgetMs: number;
  readonly totalToolRuns: number;
}

export interface TurnProgressClock {
  readonly hardDeadline: number;
  readonly totalToolRuns: number;
  /** Tool calls with a result when the deadline last moved. */
  readonly productiveToolRuns: number;
}

/** `spend` is a goal's own limit, which also holds for a turn without totals. */
export type TurnCeiling = "time" | "tool_runs" | "context" | "spend";

/** Kept free at the end of the total time for the answer written from the work so far. */
export const TURN_FINAL_ANSWER_RESERVE_MS = 60_000;

/** Assumed when a hosted model's window is not known. */
const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;
/** About a third of the window at four characters a token, leaving room for denser text and the answer. */
const DIGEST_CHARS_PER_WINDOW_TOKEN = 1.4;
const MAX_DIGEST_CHARS = 400_000;
/** Share of the window a continued turn may fill; the next tool results still need room. */
const MAX_CONTEXT_FILL = 0.85;

export function createTurnProgressClock(extension: ChatTurnExtension, now: number): TurnProgressClock {
  return {
    hardDeadline: now + extension.totalBudgetMs,
    totalToolRuns: extension.totalToolRuns,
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
    deadline: Math.max(input.deadline, Math.min(input.clock.hardDeadline, input.now + input.windowMs)),
  };
}

/** Time a browser errand took does not count against the turn. */
export function creditTurnProgressClock(clock: TurnProgressClock, elapsedMs: number): TurnProgressClock {
  return { ...clock, hardDeadline: clock.hardDeadline + Math.max(0, elapsedMs) };
}

/** Whether to stop gathering now, so the last model call and the final answer still fit in the totals. */
export function readTurnCeiling(input: {
  readonly clock: TurnProgressClock;
  readonly toolRunsUsed: number;
  readonly completionTimeoutMs: number;
  readonly now: number;
}): TurnCeiling | undefined {
  if (input.toolRunsUsed >= input.clock.totalToolRuns) return "tool_runs";
  const lastStart = input.clock.hardDeadline - input.completionTimeoutMs - TURN_FINAL_ANSWER_RESERVE_MS;
  return input.now >= lastStart ? "time" : undefined;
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
}): boolean {
  const messages = input.messages.map((message) =>
    Array.isArray(message.content)
      ? { ...message, content: message.content.filter((part) => part.type === "text") }
      : message,
  );
  const estimated = estimateFirstProviderRequestInputTokens({ messages, tools: input.tools });
  const windowTokens = input.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
  return estimated + input.maxOutputTokens >= windowTokens * MAX_CONTEXT_FILL;
}

export function describeTurnCeiling(ceiling: TurnCeiling, extension?: ChatTurnExtension): string {
  if (ceiling === "spend" || !extension) {
    return "This goal used up the limit you set before the work was finished.";
  }
  if (ceiling === "context") {
    return "This turn gathered nearly as much as the model can read at once before the work was finished.";
  }
  return ceiling === "tool_runs"
    ? `This turn reached its total of ${extension.totalToolRuns} tool calls before the work was finished.`
    : `This turn reached its total of ${Math.round(extension.totalBudgetMs / 60_000)} minutes before the work was finished.`;
}
