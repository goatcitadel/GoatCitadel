import {
  type AgentTestOutcome,
  type AgentTestResultStatus,
  type AgentTestToolCall,
  type ChatToolRunRecord,
  type ChatTurnTraceRecord,
} from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import { estimateListPriceUsd } from "./llm-pricing.js";

export type AgentTestTurnStorage = Pick<
  AsyncStorage,
  "chatTurnTraces" | "chatMessages" | "chatToolRuns" | "agentTests"
>;

export interface AgentTestTurn {
  status: AgentTestResultStatus;
  approvalId?: string;
  /** Only once the turn has ended. */
  outcome?: AgentTestOutcome;
}

/** What the saved turn says now. Undefined when it was never saved. */
export async function readAgentTestTurn(
  storage: AgentTestTurnStorage,
  turnId: string,
): Promise<AgentTestTurn | undefined> {
  const turn = (await storage.chatTurnTraces.getByTurnIds([turnId])).get(turnId);
  if (!turn) return undefined;
  const status = statusOf(turn);
  if (status === "needs_approval") {
    const runs = await storage.chatToolRuns.listByTurn(turnId);
    const approvalId = runs.find((run) => run.status === "approval_required" && run.approvalId)?.approvalId;
    return { status, ...(approvalId ? { approvalId } : {}) };
  }
  return status === "running" ? { status } : { status, outcome: await readOutcome(storage, turn) };
}

function statusOf({ status }: ChatTurnTraceRecord): AgentTestResultStatus {
  switch (status) {
    case "waiting_for_approval":
      return "needs_approval";
    case "completed":
      return "finished";
    case "partial":
      return "partial";
    case "cancelled":
      return "stopped";
    // No test can answer a question, so one that asks goes no further.
    case "waiting_for_user_input":
    case "failed":
      return "failed";
    default:
      return "running";
  }
}

async function readOutcome(storage: AgentTestTurnStorage, turn: ChatTurnTraceRecord): Promise<AgentTestOutcome> {
  const [answer, toolRuns, skills] = await Promise.all([
    turn.assistantMessageId ? storage.chatMessages.get(turn.assistantMessageId) : undefined,
    storage.chatToolRuns.listByTurn(turn.turnId),
    storage.agentTests.findSkills(turn.turnId),
  ]);
  const usage = turn.completion?.usage;
  const providerId = turn.routing.effectiveProviderId;
  const model = turn.routing.effectiveModel ?? turn.model;
  const { inputTokens, outputTokens, cachedInputTokens } = usage ?? {};
  const listPrice =
    usage?.costUsd === undefined && inputTokens !== undefined && outputTokens !== undefined
      ? estimateListPriceUsd({ providerId, model, inputTokens, outputTokens, cachedInputTokens })
      : undefined;
  const costUsd = usage?.costUsd ?? listPrice;
  const latencyMs =
    turn.completion?.latencyMs ??
    (turn.finishedAt ? Date.parse(turn.finishedAt) - Date.parse(turn.startedAt) : undefined);
  const error =
    turn.status === "waiting_for_user_input" ? "It asked a question instead of answering." : turn.failure?.message;
  return {
    // Chat puts a notice where the answer would be. It is not what the agent wrote.
    ...(answer?.content && turn.status !== "failed" ? { answer: answer.content } : {}),
    ...(error ? { error } : {}),
    ...(turn.finishedAt ? { finishedAt: turn.finishedAt } : {}),
    ...(latencyMs === undefined ? {} : { latencyMs }),
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(costUsd === undefined ? {} : { costUsd }),
    ...(costUsd !== undefined && usage?.costSource !== "provider_reported" ? { costIsListPrice: true } : {}),
    ...(providerId ? { providerId } : {}),
    ...(model ? { model } : {}),
    toolCalls: toolRuns.map(toToolCall),
    skills,
  };
}

export function toToolCall(run: ChatToolRunRecord): AgentTestToolCall {
  const { toolName, status, error } = run;
  if (status === "executed") return { toolName, status: "called" };
  if (status === "blocked" || status === "approval_required")
    return { toolName, status: "refused", reason: error ?? "It wasn't approved." };
  return { toolName, status: "failed", reason: error ?? "It didn't finish." };
}

/** The letter a result goes by: "A" to "Z", then "AA". */
export function labelOf(position: number): string {
  const letter = String.fromCharCode(65 + (position % 26));
  return position < 26 ? letter : labelOf(Math.floor(position / 26) - 1) + letter;
}
