import {
  agentMemoryAccess,
  turnMaySaveMemory,
  type ChatMemoryMode,
  type ChatTurnMemoryMode,
} from "@goatcitadel/contracts";
import { narrowMemoryMode } from "./agent-access-runtime.js";
import { currentChatAgentCeiling } from "./agent-runtime-resolver.js";

type AgentLimitStorage = Parameters<typeof currentChatAgentCeiling>[0];
interface NoteChatStorage {
  agentNotes: { hasUsedNotes(sessionId: string): Promise<boolean> };
}
type MessageMemoryStorage = AgentLimitStorage &
  NoteChatStorage & {
    chatTurnTraces: { listMemoryModesByMessage(sessionId: string, messageId: string): Promise<ChatTurnMemoryMode[]> };
  };

/**
 * Whether anything may be learned from a message. Each turn it belongs to decides. A message outside any turn, such as
 * a command, follows the agent its chat uses now, and nothing is saved when that agent can't be read.
 */
export async function messageMaySaveMemory(
  storage: MessageMemoryStorage,
  sessionId: string,
  messageId: string,
): Promise<boolean> {
  if (await storage.agentNotes.hasUsedNotes(sessionId)) return false;
  const modes = await storage.chatTurnTraces.listMemoryModesByMessage(sessionId, messageId);
  if (modes.length) return modes.every((memoryMode) => turnMaySaveMemory({ memoryMode }));
  try {
    return agentMemoryAccess(await currentChatAgentCeiling(storage, sessionId)).write;
  } catch {
    return false;
  }
}

/**
 * Nothing is learned from a turn in a chat where an agent used its own notes: any answer there can quote them, whoever
 * gives it.
 */
export async function noteChatMemoryMode(
  storage: NoteChatStorage,
  sessionId: string,
  mode: ChatTurnMemoryMode,
): Promise<ChatTurnMemoryMode> {
  return mode !== "off" && (await storage.agentNotes.hasUsedNotes(sessionId)) ? "read_only" : mode;
}

/** The memory mode to record for a turn that stopped before it recorded its own. Off when its agent can't be read. */
export async function interruptedTurnMemoryMode(
  storage: AgentLimitStorage & NoteChatStorage,
  sessionId: string,
  mode: ChatTurnMemoryMode,
): Promise<ChatTurnMemoryMode> {
  try {
    const narrowed = narrowMemoryMode(mode, await currentChatAgentCeiling(storage, sessionId));
    return await noteChatMemoryMode(storage, sessionId, narrowed);
  } catch {
    return "off";
  }
}

/** Whether learned memory may be written for a chat, or for one of its messages, and why not. */
export async function readLearnedMemoryPolicy(
  storage: MessageMemoryStorage & {
    chatSessionPrefs: { ensure(sessionId: string): Promise<{ memoryMode: ChatMemoryMode }> };
  },
  replayScratch: boolean,
  sessionId: string,
  messageId?: string,
) {
  if (replayScratch) return { allowWrite: false, reason: "replay_scratch" as const };
  const { memoryMode } = await storage.chatSessionPrefs.ensure(sessionId);
  if (messageId !== undefined && !(await messageMaySaveMemory(storage, sessionId, messageId))) {
    return { allowWrite: false, memoryMode, reason: "agent_memory_limit" as const };
  }
  return memoryMode === "off"
    ? { allowWrite: false, memoryMode, reason: "memory_mode_off" as const }
    : { allowWrite: true, memoryMode, reason: "allowed" as const };
}
