import { NotFoundError, type AgentNotePage } from "@goatcitadel/contracts";
import type { AsyncStorage as Storage } from "@goatcitadel/storage";

/** What the operator may do with an agent's own notes: see them and delete them. */
export function createAgentNoteRoutes(deps: {
  storage: Pick<Storage, "agentNotes" | "chatProjects" | "chatSessionMeta">;
  normalizeWorkspaceId: (workspaceId?: string) => string;
}) {
  return {
    deleteAgentNote: async (workspaceId: string, agentId: string, noteId: string): Promise<void> => {
      if (!(await deps.storage.agentNotes.delete(deps.normalizeWorkspaceId(workspaceId), agentId, noteId)))
        throw new NotFoundError("This note was already deleted.");
    },
    /** With the names a person knows each note's project and chat by. */
    listAgentNotes: async (workspaceId: string, agentId: string, before?: string): Promise<AgentNotePage> => {
      const { agentNotes, chatProjects, chatSessionMeta } = deps.storage;
      const page = await agentNotes.listForOperator(deps.normalizeWorkspaceId(workspaceId), agentId, before);
      const notes = page.items;
      const projects = await namesOf(
        notes.flatMap(({ projectId }) => projectId ?? []),
        async (id) => (await chatProjects.find(id))?.name,
      );
      const chats = await namesOf(
        notes.map(({ sourceSessionId }) => sourceSessionId),
        async (id) => {
          const chat = await chatSessionMeta.get(id);
          return chat && (chat.title?.trim() || "Untitled chat");
        },
      );
      const items = notes.map((note) => {
        const projectName = note.projectId && projects.get(note.projectId);
        const sourceChatTitle = chats.get(note.sourceSessionId);
        return { ...note, ...(projectName ? { projectName } : {}), ...(sourceChatTitle ? { sourceChatTitle } : {}) };
      });
      return { ...page, items };
    },
  };
}

async function namesOf(
  ids: readonly string[],
  read: (id: string) => Promise<string | undefined>,
): Promise<Map<string, string | undefined>> {
  return new Map(await Promise.all([...new Set(ids)].map(async (id) => [id, await read(id)] as const)));
}
