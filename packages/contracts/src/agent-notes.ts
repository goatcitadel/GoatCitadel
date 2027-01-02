import type { ToolExecutionTrustLevel } from "./internal-tooling.js";

/** Something one agent saved for itself. No other agent, and no search of shared memory, can read it. */
export interface AgentNoteRecord {
  noteId: string;
  agentId: string;
  workspaceId: string;
  /** Absent for a note made outside every project. The agent finds a note only where it was made. */
  projectId?: string;
  namespace: string;
  title: string;
  content: string;
  sourceHash: string;
  trustLevel: ToolExecutionTrustLevel;
  sourceSessionId: string;
  createdAt: string;
  updatedAt: string;
}

/** One page, newest first. `nextBefore` is there when older notes follow. */
export interface AgentNotePage<Note = AgentNoteListItem> {
  items: Note[];
  nextBefore?: string;
}

/** A note as the operator sees it. */
export interface AgentNoteListItem extends AgentNoteRecord {
  projectName?: string;
  /** Absent when the chat was deleted. */
  sourceChatTitle?: string;
}
