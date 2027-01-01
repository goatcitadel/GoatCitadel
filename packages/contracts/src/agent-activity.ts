import { z } from "zod";
import type { AgentTestToolCall } from "./agent-testing.js";
import type { AgentAppearance } from "./agent-appearance.js";
import type { ApprovalStatus } from "./approvals.js";

/** `finished` means the run ended with an answer. It doesn't say the answer is right. */
export const AGENT_RUN_STATUSES = [
  /** Waiting for its turn, such as a worker that needs another one's result first. */
  "queued",
  "running",
  "needs_you",
  "finished",
  "partial",
  "failed",
  "stopped",
  /** Admitted, but nothing says what came of it. */
  "no_record",
] as const;
export type AgentRunStatus = (typeof AGENT_RUN_STATUSES)[number];
export const AGENT_RUN_ENDED_STATUSES: readonly AgentRunStatus[] = ["finished", "partial", "failed", "stopped"];

export type AgentRunOrigin = "chat" | "delegated" | "test";

const id = z.string().trim().min(1).max(200);
const flag = z.enum(["true", "false"]).transform((value) => value === "true");

export const AgentActivityQuerySchema = z.strictObject({
  workspaceId: id.optional(),
  agentId: id.optional(),
  projectId: id.optional(),
  model: id.optional(),
  status: z.enum(AGENT_RUN_STATUSES).optional(),
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
  tests: flag.optional(),
  /** Where the page before this one ended. */
  after: z.string().min(1).max(600).optional(),
});
export type AgentActivityQuery = z.infer<typeof AgentActivityQuerySchema>;

export const AgentRunRatingInputSchema = z.strictObject({
  /** Null takes the rating and its note away. */
  rating: z.enum(["helpful", "not_helpful"]).nullable(),
  note: z.string().trim().max(2_000).optional(),
});
export type AgentRunRatingInput = z.input<typeof AgentRunRatingInputSchema>;

export interface AgentRunRating {
  rating: "helpful" | "not_helpful";
  note?: string;
  ratedAt: string;
}

/** What the recorded model calls of one run or of many used. */
export interface AgentRunUse {
  inputTokens?: number;
  outputTokens?: number;
  /** Some calls didn't report their tokens, so the counts are the least it used. */
  tokensMissing: boolean;
  /** Together, what the calls with a recorded cost came to. Missing when none has one. */
  costUsd?: number;
  /** Some calls have no cost and were not covered by a subscription or a model on this computer. */
  costMissing: boolean;
  /** Every call without a cost ran on a subscription, or on this computer. */
  unbilled?: "subscription" | "local";
}

export interface AgentRun extends AgentRunUse {
  executionId: string;
  agentId: string;
  /** Its name now, or nothing once the agent is deleted. */
  agentName?: string;
  roleId: string;
  isBuiltin?: boolean;
  appearance?: AgentAppearance;
  /** The saved version this run used. */
  revision: number;
  origin: AgentRunOrigin;
  /** The start of what it was asked to do. Missing when that message is gone. */
  assignment?: string;
  status: AgentRunStatus;
  /** Where to read the whole exchange. A test's chat is hidden, so it has `testId` instead. */
  sessionId?: string;
  testId?: string;
  projectId?: string;
  providerId?: string;
  model?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  /** From start to end, waits for the person included. */
  durationMs?: number;
  toolCalls: number;
  approvals: number;
  rating?: AgentRunRating;
}

export interface AgentActivityTotals {
  runs: number;
  byStatus: Partial<Record<AgentRunStatus, number>>;
  costUsd?: number;
  /** Runs with at least one model call whose cost isn't known. */
  costMissingRuns: number;
  /** Runs paid for by a subscription or answered on this computer, with no cost of their own. */
  unbilledRuns: number;
  inputTokens: number;
  outputTokens: number;
  /** Runs whose tokens weren't all reported. */
  tokensMissingRuns: number;
  toolCalls: number;
  approvals: number;
  helpful: number;
  notHelpful: number;
}

export interface AgentActivityPage {
  items: AgentRun[];
  next?: string;
  /** Every run the filters match, not only this page. Sent with the first page. */
  totals?: AgentActivityTotals;
  /** What the filters can be set to, from the runs saved in this workspace. Sent with the first page. */
  options?: { agents: { agentId: string; name: string }[]; models: string[] };
}

export interface AgentRunToolCall extends Omit<AgentTestToolCall, "status"> {
  status: AgentTestToolCall["status"] | "waiting" | "running";
  /** What was decided when this call asked first. */
  approval?: ApprovalStatus;
  /** What to decide, while this call waits for a person. */
  approvalId?: string;
}

/** One run with what it did. */
export interface AgentRunDetail extends AgentRun {
  /** The whole assignment. */
  request?: string;
  /** Why it ended without finishing. */
  error?: string;
  skills: string[];
  tools: AgentRunToolCall[];
}
