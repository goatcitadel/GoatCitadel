import type { ChatMessageRecord, ChatToolRunRecord, ToolInvokeRequest } from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import { collectSourceAttributionFromToolRuns } from "./chat-turn-agent-runner/usage-and-attribution.js";
import { hasAttachedContent, toolRunIsOutside, turnIsOutside } from "./learned-skill-chat-provenance.js";

export type ToolCallSourceStorage = Pick<
  AsyncStorage,
  | "chatToolRuns"
  | "chatTurnTraces"
  | "chatMessages"
  | "chatSessionMeta"
  | "chatDelegationRuns"
  | "chatThreadKnowledgeAttachments"
  | "chatSideChats"
>;

/** What is looked through. A longer chat counts as holding outside text, since the rest of it stays unread. */
const MAX_TOOL_RUNS = 200;
const MAX_TURNS = 200;
const MAX_MESSAGES = 1_000;

/**
 * Where the text a call works with came from. Web and browser results carry no trust label, and other tools rely on
 * that. A note is read again in later chats, so a call that adds to one also counts whatever can have brought text
 * from elsewhere into its chat, and an earlier addition that may already be in the note: both leave it to the person.
 */
export async function readCallSources(
  { storage }: { storage: ToolCallSourceStorage },
  toolName: string,
  turn: { sessionId: string; parentDelegationStepId?: string },
  priorToolRuns: ChatToolRunRecord[] = [],
): Promise<ToolInvokeRequest["sourceAttribution"]> {
  const sources = collectSourceAttributionFromToolRuns(priorToolRuns);
  if (toolName !== "obsidian.append" || sources?.some(({ trustLevel }) => trustLevel === "untrusted_external")) {
    return sources;
  }
  // A helper's task can quote what its chat or another helper read.
  const sourceRef = turn.parentDelegationStepId
    ? "helper task"
    : (priorToolRuns.find(needsThePerson)?.toolName ?? (await findOutsideText(storage, turn.sessionId)));
  return sourceRef
    ? [...(sources ?? []), { sourceType: "text", sourceRef, trustLevel: "untrusted_external" }]
    : sources;
}

async function findOutsideText(storage: ToolCallSourceStorage, sessionId: string): Promise<string | undefined> {
  const [toolRuns, turns, messages, helperRuns, pinnedSources, sideChat, chat] = await Promise.all([
    storage.chatToolRuns.listBySession(sessionId, MAX_TOOL_RUNS),
    storage.chatTurnTraces.listBySession(sessionId, MAX_TURNS),
    storage.chatMessages.list(sessionId, MAX_MESSAGES),
    storage.chatDelegationRuns.listBySession(sessionId, 1),
    storage.chatThreadKnowledgeAttachments.listBySession(sessionId),
    storage.chatSideChats.getByChildSession(sessionId),
    storage.chatSessionMeta.get(sessionId),
  ]);
  const read = toolRuns.find(needsThePerson);
  if (read) return read.toolName;
  if (helperRuns.length > 0) return "helper task";
  const asked = messages.filter(({ role }) => role !== "assistant");
  if (pinnedSources.length > 0 || asked.some(hasAttachedContent)) return "attached file";
  if (asked.some(isFromSomebodyElse)) return "message from a channel";
  // What another agent asks for is stored as the operator's own message, but `A2ARouteService` tags its chat.
  if (chat?.tags.includes("a2a")) return "another agent";
  const isTooLong = toolRuns.length >= MAX_TOOL_RUNS || turns.length >= MAX_TURNS || messages.length >= MAX_MESSAGES;
  if (isTooLong || turns.some(turnIsOutside)) return "earlier reply";
  return sideChat ? findOutsideText(storage, sideChat.parentSessionId) : undefined;
}

function needsThePerson(run: ChatToolRunRecord): boolean {
  const { toolName, status, effectOutcomeKind } = run;
  // An addition that failed after it started may be in the note all the same.
  if (toolName === "obsidian.append" && status === "failed" && effectOutcomeKind !== "none") return true;
  // A failed call counts too: its error can quote what it read.
  return (status === "executed" || status === "failed") && toolRunIsOutside(run);
}

function isFromSomebodyElse({ sourceAuthority }: ChatMessageRecord): boolean {
  return sourceAuthority === "external_channel" || sourceAuthority === "unknown";
}
