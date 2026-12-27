import type { ModelUsageEventListQuery, ModelUsageEventRecord } from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import { isGoalStepTurn } from "./chat-goal-run-messages.js";
import { estimateListPriceUsd } from "./llm-pricing.js";
import { estimateSubscriptionReferenceUsd } from "./subscription-reference-pricing.js";

const PAGE_SIZE = 200;

export type GoalUseStorage = Pick<
  AsyncStorage,
  "modelUsageEvents" | "chatTurnTraces" | "chatDelegationRuns" | "chatDelegationSteps"
>;

/**
 * What one saved model call counts as: its recorded cost, or else its tokens at the API price. A subscription sends no
 * bill, so this is only ever compared with a goal's limit and never saved as a cost. A call without a price counts as 0.
 */
export function valueOfModelCall(event: ModelUsageEventRecord): number {
  if (event.costUsd !== undefined) return event.costUsd;
  const { inputTokens, outputTokens, cachedInputTokens, effectiveProviderId: providerId } = event;
  if (inputTokens === undefined || outputTokens === undefined) return 0;
  for (const model of [event.effectiveModelId, event.dispatchedModelId]) {
    const call = { providerId, model, inputTokens, outputTokens, cachedInputTokens };
    const value = estimateSubscriptionReferenceUsd(call) ?? estimateListPriceUsd(call);
    if (value !== undefined) return value;
  }
  return 0;
}

/** What one chat turn's own model calls used. */
export function readTurnUseUsd(storage: GoalUseStorage, sessionId: string, turnId: string): Promise<number> {
  return sumModelCalls(storage, { sessionId, turnId });
}

/** What a goal's reply used: its own calls, and those of the helpers it started in chats of their own. */
export async function readGoalReplyUseUsd(storage: GoalUseStorage, sessionId: string, turnId: string): Promise<number> {
  const own = await readTurnUseUsd(storage, sessionId, turnId);
  const parentRunId = (await storage.chatTurnTraces.getByTurnIds([turnId])).get(turnId)?.durable?.runId;
  if (!parentRunId) return own;
  const runs = await storage.chatDelegationRuns.listRecent({ sessionId, parentRunId });
  const steps = await Promise.all(runs.map(({ runId }) => storage.chatDelegationSteps.listByRun(runId)));
  const helpers = new Set(steps.flat().flatMap(({ childSessionId }) => (childSessionId ? [childSessionId] : [])));
  const used = await Promise.all([...helpers].map((helperId) => sumModelCalls(storage, { sessionId: helperId })));
  return used.reduce((sum, value) => sum + value, own);
}

/** What a goal's own limit leaves while one of its replies is running. Undefined means nothing limits this reply. */
export async function readGoalUseLeftUsd(
  storage: GoalUseStorage & Pick<AsyncStorage, "chatGoalRuns">,
  { sessionId, turnId, userMessageId }: { sessionId: string; turnId: string; userMessageId: string },
): Promise<number | undefined> {
  if (!isGoalStepTurn(turnId, userMessageId)) return undefined;
  const run = await storage.chatGoalRuns.get(sessionId);
  if (run?.costLimitUsd === undefined || run.stepTurnId !== turnId) return undefined;
  return run.costLimitUsd - run.costUsd - (await readGoalReplyUseUsd(storage, sessionId, turnId));
}

async function sumModelCalls(storage: GoalUseStorage, query: { sessionId: string; turnId?: string }): Promise<number> {
  let total = 0;
  for await (const event of readModelCalls(storage, query)) total += valueOfModelCall(event);
  return total;
}

/** Every saved model call of one chat, turn or Assembly run. */
export async function* readModelCalls(
  storage: Pick<GoalUseStorage, "modelUsageEvents">,
  query: Pick<ModelUsageEventListQuery, "sessionId" | "turnId" | "assemblyRunId">,
): AsyncGenerator<ModelUsageEventRecord> {
  let cursor: string | undefined;
  do {
    const page = await storage.modelUsageEvents.list({ ...query, limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) });
    yield* page.items;
    cursor = page.nextCursor;
  } while (cursor);
}
