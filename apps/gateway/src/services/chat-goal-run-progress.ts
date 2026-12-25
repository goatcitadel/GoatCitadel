import { createHash } from "node:crypto";
import type { ChatToolRunRecord } from "@goatcitadel/contracts";
import { listReadOnlyBuiltinToolNames, SUBAGENT_FANOUT_TOOL_NAME } from "@goatcitadel/policy-engine";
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

/**
 * A long result is kept as a file, and what is left of it in the record names that file. This adds one key for the
 * whole result, so the same output can be recognised in a later reply.
 */
export function withGoalComparisonKey(
  full: Record<string, unknown>,
  shortened: Record<string, unknown>,
): Record<string, unknown> {
  const {
    pid: _pid,
    outputId: _outputId,
    processIdentity: _identity,
    query: _query,
    namespace: _namespace,
    ...content
  } = full;
  const goalComparisonKey = createHash("sha256")
    .update(JSON.stringify(evenOutStrings(content)))
    .digest("hex");
  return { ...shortened, goalComparisonKey };
}

function withoutPerRunDetails(run: ChatToolRunRecord): ChatToolRunRecord {
  if (!run.result) return run;
  if (run.toolName === "tool_artifact.read") return readBack(run, run.result);
  if (run.toolName === SUBAGENT_FANOUT_TOOL_NAME) return helperFindings(run, run.result);
  const { pid: _pid, outputId: _outputId, processIdentity: _identity, goalComparisonKey, ...result } = run.result;
  const compared = { ...run, result: goalComparisonKey ? { goalComparisonKey } : asResult(evenOutStrings(result)) };
  // Its arguments only name the process, which is another one each time the command is started.
  return run.toolName === "shell.background_output" ? { ...compared, args: {} } : compared;
}

/** Every stored copy of the same output has its own ID, and names the process that printed it. */
function readBack(run: ChatToolRunRecord, result: Record<string, unknown>): ChatToolRunRecord {
  const { artifactId: _artifactId, ...args } = run.args ?? {};
  const content =
    typeof result.content === "string"
      ? result.content.replace(/"pid":\s*\d+|"outputId":\s*"[^"]*"/gu, "")
      : result.content;
  return { ...run, args, result: asResult(evenOutStrings({ sourceToolName: result.sourceToolName, content })) };
}

/** What finished helpers reported. Their IDs are new every time, and helpers that did not finish found nothing. */
function helperFindings(run: ChatToolRunRecord, result: Record<string, unknown>): ChatToolRunRecord {
  const helpers = Array.isArray(result.results) ? (result.results as Record<string, unknown>[]) : [];
  const findings = helpers
    .filter(({ status }) => status === "completed")
    .map(({ output, summary }) => evenOutStrings({ output, summary }));
  return { ...run, args: {}, result: findings.length > 0 ? { findings } : {} };
}

const asResult = (value: unknown) => value as ChatToolRunRecord["result"];

function evenOutStrings(value: unknown): unknown {
  if (typeof value === "string") return evenOutTimes(value);
  if (Array.isArray(value)) return value.map(evenOutStrings);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, evenOutStrings(nested)]));
}
