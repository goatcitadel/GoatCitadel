import type { ChatToolRunRecord } from "@goatcitadel/contracts";
import { listReadOnlyBuiltinToolNames } from "@goatcitadel/policy-engine";
import type { AsyncStorage, StoredChatGoalRun } from "@goatcitadel/storage";
import { evenOutTimes, isGoalStepTurn } from "./chat-goal-run-messages.js";
import { listNewToolResults } from "./chat-tool-loop.js";

/** How many of the goal's earlier replies a new one is compared with. */
const COMPARED_REPLIES = 50;

export type GoalProgressStorage = Pick<AsyncStorage, "chatTurnTraces" | "chatToolRuns">;

/**
 * Whether a reply got a tool result the goal did not have yet. The process number and the times in a result change on
 * every run, so they are evened out first. A reply that only talks brought nothing.
 */
export function broughtSomethingNew(
  earlier: readonly ChatToolRunRecord[],
  reply: readonly ChatToolRunRecord[],
): boolean {
  const readOnlyTools = listReadOnlyBuiltinToolNames();
  const before = earlier.map(withoutPerRunDetails);
  const all = [...before, ...reply.map(withoutPerRunDetails)];
  return listNewToolResults(all, readOnlyTools).length > listNewToolResults(before, readOnlyTools).length;
}

/** Compares a reply with this goal's earlier ones on the same branch of the chat; the operator's own turns are left out. */
export async function readReplyProgress(
  storage: GoalProgressStorage,
  run: Pick<StoredChatGoalRun, "sessionId" | "createdAt">,
  turnId: string,
): Promise<boolean> {
  const lineage = await storage.chatTurnTraces.listLineageFrom(run.sessionId, turnId);
  const earlierIds = lineage
    .filter((turn) => turn.turnId !== turnId && isGoalStepTurn(turn.turnId, turn.userMessageId))
    .filter((turn) => Date.parse(turn.startedAt) >= Date.parse(run.createdAt))
    .slice(0, COMPARED_REPLIES)
    .map((turn) => turn.turnId);
  const toolRuns = await storage.chatToolRuns.listByTurnIds([turnId, ...earlierIds]);
  return broughtSomethingNew(
    earlierIds.flatMap((id) => toolRuns.get(id) ?? []),
    toolRuns.get(turnId) ?? [],
  );
}

function withoutPerRunDetails(run: ChatToolRunRecord): ChatToolRunRecord {
  if (!run.result) return run;
  const { pid: _pid, ...result } = run.result;
  return { ...run, result: evenOutStrings(result) as ChatToolRunRecord["result"] };
}

function evenOutStrings(value: unknown): unknown {
  if (typeof value === "string") return evenOutTimes(value);
  if (Array.isArray(value)) return value.map(evenOutStrings);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, evenOutStrings(nested)]));
}
