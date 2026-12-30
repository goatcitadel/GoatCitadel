import { createHash } from "node:crypto";
import type { ChatMessageRecord } from "@goatcitadel/contracts";
import {
  buildChatCompactionStateKey,
  type AsyncStorage,
  type ChatCompactionStateUpsertInput,
} from "@goatcitadel/storage";
import {
  CHAT_COMPACTION_RECENT_TURN_LIMIT,
  CHAT_COMPACTION_WINDOW_SIZE,
  LOCAL_COMPACTION_GROUP,
  buildBranchTurnRecords,
  collectCompactableTurnIds,
  hashBranchTurnSource,
} from "./chat-compaction-branch.js";
import type { ChatTurnSessionState } from "./chat-turn-prep-service.js";

/**
 * "Compact now" is stored as a compaction state under its own dimension. The state a request reads is tied to its exact
 * model, tools and skills, so compacting only the last answer's dimension would be lost as soon as one of them changes.
 * It is armed while it waits, and disarmed once a message has gone out with those turns shortened.
 */
export const COMPACTION_REQUEST_DIMENSION_HASH = createHash("sha256")
  .update("chat-compaction:operator-request:v1")
  .digest("hex");

// A request that relies on smaller groups or a shorter recent tail must wait for a local route.
const LOCAL_REQUEST_DIMENSION_HASH = createHash("sha256")
  .update("chat-compaction:local-operator-request:v1")
  .digest("hex");

export async function listCompactionRequests(
  summaries: Pick<AsyncStorage["chatConversationSummaries"], "listCompactionStates">,
  sessionId: string,
  local: boolean,
) {
  const shared = await summaries.listCompactionStates(sessionId, COMPACTION_REQUEST_DIMENSION_HASH);
  if (!local) return shared;
  return [...shared, ...(await summaries.listCompactionStates(sessionId, LOCAL_REQUEST_DIMENSION_HASH))];
}

/** The older turns the operator asks to shorten, or undefined when there are none. */
export function buildCompactionRequest(
  state: Pick<ChatTurnSessionState, "messagesById" | "tracesById">,
  sessionId: string,
  branchTurnIds: string[],
  protectedTurnIds: readonly string[],
  inputTokens = 0,
  local = false,
): ChatCompactionStateUpsertInput | undefined {
  const { turnRecordsById } = buildBranchTurnRecords(state, sessionId, branchTurnIds);
  const boundaryTurnIds = collectCompactableTurnIds(
    branchTurnIds,
    turnRecordsById,
    protectedTurnIds,
    local ? LOCAL_COMPACTION_GROUP : undefined,
  );
  if (boundaryTurnIds.length === 0) return undefined;
  return requestCompactionOf(boundaryTurnIds, {
    sessionId,
    turnRecordsById,
    observedTurnCount: branchTurnIds.length,
    inputTokens,
  });
}

/** The request for exactly these older turns. */
export function requestCompactionOf(
  boundaryTurnIds: string[],
  branch: {
    sessionId: string;
    turnRecordsById: Map<string, ChatMessageRecord[]>;
    observedTurnCount: number;
    inputTokens: number;
  },
): ChatCompactionStateUpsertInput {
  const { sessionId, observedTurnCount, inputTokens } = branch;
  const boundarySourceHash = hashBranchTurnSource(boundaryTurnIds, branch.turnRecordsById);
  const dimensionHash =
    boundaryTurnIds.length % CHAT_COMPACTION_WINDOW_SIZE === 0 &&
    observedTurnCount - boundaryTurnIds.length >= CHAT_COMPACTION_RECENT_TURN_LIMIT
      ? COMPACTION_REQUEST_DIMENSION_HASH
      : LOCAL_REQUEST_DIMENSION_HASH;
  return {
    stateKey: buildChatCompactionStateKey(sessionId, dimensionHash, boundaryTurnIds, boundarySourceHash),
    sessionId,
    dimensionHash,
    boundaryTurnIds,
    boundarySourceHash,
    baselineInputTokens: inputTokens,
    lastObservedInputTokens: inputTokens,
    observedTurnCount,
    armed: true,
  };
}
