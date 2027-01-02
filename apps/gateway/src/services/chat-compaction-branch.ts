import { createHash } from "node:crypto";
import type { ChatCompactionStateRecord, ChatMessageRecord } from "@goatcitadel/contracts";
import { createHelperResultPlacer } from "./chat-background-helper-message.js";
import { hasLargeRepeatedPaste } from "./chat-continuity-ledger.js";
import { sourcePasteTokens } from "./chat-source-blocks.js";
import type { ChatTurnSessionState } from "./chat-turn-prep-service.js";

export const CHAT_COMPACTION_RECENT_TURN_LIMIT = 6;
export const CHAT_COMPACTION_WINDOW_SIZE = 8;
// Smaller local windows can fill in just a few long exchanges. Pairs also
// divide every previously committed eight-turn boundary exactly.
export const LOCAL_COMPACTION_GROUP = { windowSize: 2, recentTurns: 2 };
// Keep the durable boundary within the storage contract. Once a session grows
// beyond this prefix, the remaining turns stay verbatim instead of risking an
// oversized state write or silently dropping context.
const CHAT_COMPACTION_MAX_BOUNDARY_TURNS = 512;

export function buildBranchRecordGroups(
  branchTurnIds: string[],
  records: ChatMessageRecord[],
): {
  turnMessagesById: Map<string, ChatMessageRecord[]>;
  trailingMessages: ChatMessageRecord[];
} {
  const turnMessagesById = new Map<string, ChatMessageRecord[]>();
  let cursor = 0;
  for (const turnId of branchTurnIds) {
    const turnMessages: ChatMessageRecord[] = [];
    if (cursor < records.length) {
      turnMessages.push(records[cursor]!);
      cursor += 1;
    }
    if (cursor < records.length && records[cursor]?.role === "assistant") {
      turnMessages.push(records[cursor]!);
      cursor += 1;
    }
    turnMessagesById.set(turnId, turnMessages);
  }
  return {
    turnMessagesById,
    trailingMessages: records.slice(cursor),
  };
}

/** The branch's messages in order, and grouped by the turn that owns them. */
export function buildBranchTurnRecords(
  sessionState: Pick<ChatTurnSessionState, "messagesById" | "tracesById">,
  sessionId: string,
  pathTurnIds: string[],
): { orderedMessages: ChatMessageRecord[]; turnRecordsById: Map<string, ChatMessageRecord[]> } {
  const orderedMessages: ChatMessageRecord[] = [];
  const turnRecordsById = new Map<string, ChatMessageRecord[]>();
  // Only explicit turn links may cross into later history. Older unlinked
  // steers cannot be safely assigned to a branch by timestamp.
  const steers = new Map<string, ChatMessageRecord[]>();
  for (const message of sessionState.messagesById.values()) {
    if (!message.steered || message.role !== "user" || message.sessionId !== sessionId) continue;
    const owner = /^steer:(.+):[a-f0-9-]{36}$/.exec(message.messageId)?.[1];
    if (!owner) continue;
    const records = steers.get(owner) ?? [];
    records.push(message);
    steers.set(owner, records);
  }
  const helperResults = createHelperResultPlacer(sessionState.messagesById.values(), sessionId, pathTurnIds);
  let previousRecords: ChatMessageRecord[] | undefined;
  for (const turnId of pathTurnIds) {
    const trace = sessionState.tracesById.get(turnId);
    if (!trace) {
      continue;
    }
    const userMessage = sessionState.messagesById.get(trace.userMessageId);
    const turnRecords: ChatMessageRecord[] = [];
    helperResults.place(orderedMessages, previousRecords, userMessage?.timestamp ?? trace.startedAt);
    if (userMessage) {
      orderedMessages.push(userMessage);
      turnRecords.push(userMessage);
    }
    for (const steer of (steers.get(turnId) ?? []).sort((a, b) => a.timestamp.localeCompare(b.timestamp))) {
      orderedMessages.push(steer);
      turnRecords.push(steer);
    }
    if (trace.assistantMessageId) {
      const assistantMessage = sessionState.messagesById.get(trace.assistantMessageId);
      if (assistantMessage) {
        orderedMessages.push(assistantMessage);
        turnRecords.push(assistantMessage);
      }
    }
    turnRecordsById.set(turnId, turnRecords);
    previousRecords = turnRecords;
  }
  helperResults.place(orderedMessages, previousRecords);
  return { orderedMessages, turnRecordsById };
}

/** The older turns that can be summarized: whole windows from the start of the branch, up to the first unsafe turn. */
export function collectCompactableTurnIds(
  branchTurnIds: string[],
  grouped: Map<string, ChatMessageRecord[]>,
  protectedTurnIds: readonly string[],
  { windowSize, recentTurns } = {
    windowSize: CHAT_COMPACTION_WINDOW_SIZE,
    recentTurns: CHAT_COMPACTION_RECENT_TURN_LIMIT,
  },
): string[] {
  const olderTurnIds = branchTurnIds.slice(0, -recentTurns);
  const safePrefixTurnIds = collectSafeCompleteSummaryTurnIds(olderTurnIds, grouped, windowSize);
  // A summary boundary is always an exact *contiguous prefix* of the branch.
  // Filtering an active parent out of a later window would make the resulting
  // list non-contiguous, then the render path could hide that protected turn
  // while calculating a count-based prefix. Stop before it instead.
  const firstProtectedIndex = safePrefixTurnIds.findIndex((turnId) => protectedTurnIds.includes(turnId));
  const compactablePrefixTurnIds =
    firstProtectedIndex >= 0 ? safePrefixTurnIds.slice(0, firstProtectedIndex) : safePrefixTurnIds;
  const compactableBoundaryLength =
    Math.floor(Math.min(compactablePrefixTurnIds.length, CHAT_COMPACTION_MAX_BOUNDARY_TURNS) / windowSize) * windowSize;
  return compactablePrefixTurnIds.slice(0, compactableBoundaryLength);
}

// A large paste can strand a full pair just outside the boundary and force
// another cold read next turn. Allow a one-exchange floor for compressible
// rows or fenced source costing at least 1/8 of context. The caller still stops at its target.
export function extendBoundaryForLargePaste(
  { branchTurnIds, protectedTurnIds = [] }: { branchTurnIds: string[]; protectedTurnIds?: readonly string[] },
  grouped: Map<string, ChatMessageRecord[]>,
  boundary: string[],
  contextWindow: number,
): string[] {
  if (boundary.length + LOCAL_COMPACTION_GROUP.windowSize !== branchTurnIds.length - 1) return boundary;
  const paste = grouped.get(branchTurnIds.at(-2)!) ?? [];
  const threshold = contextWindow / 8;
  if (!hasLargeRepeatedPaste(paste, threshold) && !paste.some((message) => sourcePasteTokens(message) >= threshold))
    return boundary;
  return collectCompactableTurnIds(branchTurnIds, grouped, protectedTurnIds, {
    ...LOCAL_COMPACTION_GROUP,
    recentTurns: 1,
  });
}

function collectSafeCompleteSummaryTurnIds(
  olderTurnIds: string[],
  grouped: Map<string, ChatMessageRecord[]>,
  windowSize: number,
): string[] {
  const safeTurnIds: string[] = [];
  const completeTurnCount = Math.floor(olderTurnIds.length / windowSize) * windowSize;
  for (let index = 0; index < completeTurnCount; index += windowSize) {
    const windowTurnIds = olderTurnIds.slice(index, index + windowSize);
    const windowRecords = windowTurnIds.flatMap((turnId) => grouped.get(turnId) ?? []);
    const hasCompleteTurns = windowTurnIds.every((turnId) => {
      const records = grouped.get(turnId) ?? [];
      return records.some((record) => record.role === "user") && records.some((record) => record.role === "assistant");
    });
    if (!hasCompleteTurns || windowRecords.length === 0 || windowRecords.some(hasRichMessageContent)) {
      break;
    }
    safeTurnIds.push(...windowTurnIds);
  }
  return safeTurnIds;
}

export function selectCompatibleCompactionState(
  states: ChatCompactionStateRecord[],
  branchTurnIds: string[],
  grouped: Map<string, ChatMessageRecord[]>,
): ChatCompactionStateRecord | undefined {
  return states
    .filter((state) => isExactPrefix(state.boundaryTurnIds, branchTurnIds))
    .filter((state) => state.boundarySourceHash === hashBranchTurnSource(state.boundaryTurnIds, grouped))
    .sort((left, right) => right.boundaryTurnIds.length - left.boundaryTurnIds.length)[0];
}

export function hashBranchTurnSource(turnIds: string[], grouped: Map<string, ChatMessageRecord[]>): string {
  const records = turnIds.flatMap((turnId) => grouped.get(turnId) ?? []);
  return createHash("sha256").update(serializeSummarySource(turnIds, records)).digest("hex");
}

export function serializeSummarySource(turnIds: string[], messages: ChatMessageRecord[]): string {
  return JSON.stringify({
    version: 2,
    turnIds,
    messages: messages.map((message) => ({
      messageId: message.messageId,
      role: message.role,
      actorType: message.actorType,
      sourceAuthority: message.sourceAuthority ?? "unknown",
      parentDelegationStepId: message.parentDelegationStepId ?? null,
      content: message.content,
      parts: message.parts ?? null,
      attachments: message.attachments ?? null,
    })),
  });
}

export function hasRichMessageContent(message: ChatMessageRecord): boolean {
  if (message.attachments?.length) return true;
  // The send path always persists a text part. Only drop redundant framing.
  const parts = message.parts;
  if (!parts?.length) return false;
  return parts.length !== 1 || parts[0]?.type !== "text" || parts[0].text !== message.content;
}

function isExactPrefix(prefix: string[], path: string[]): boolean {
  return prefix.length <= path.length && prefix.every((turnId, index) => turnId === path[index]);
}
