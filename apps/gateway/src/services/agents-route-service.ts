import { NotFoundError } from "@goatcitadel/contracts";
import type {
  AgentNoteListItem,
  AgencyCatalogImportRequest,
  AgencyCatalogImportResponse,
  AgentProfileArchiveInput,
  AgentProfileCreateInput,
  AgentProfileDuplicateInput,
  AgentProfileRecord,
  AgentProfileUpdateInput,
  AgentRevisionPage,
  AgentRevisionRecord,
  AgentRuntimePreview,
  ChatMode,
  ChatSpecialistCandidateRecord,
  ChatSpecialistCandidateSuggestionRecord,
  ImportedAgentCatalogListInput,
  ImportedAgentCatalogRecord,
  ImportedAgentCatalogStatePatchInput,
} from "@goatcitadel/contracts";
import type { AsyncStorage as Storage } from "@goatcitadel/storage";
import { previewAgentRuntime } from "./agent-runtime-resolver.js";
import { checkAgentText, checkSpecialistInstructions } from "./agent-specialist-service.js";
import { buildCatalogSpecialistSuggestion, importAgencyCatalog } from "./agency-agent-catalog-service.js";
import { extractSpecialistObjectiveKeywords } from "./chat-turn-planning-helpers.js";
import { createRouteService, type RoutePort, type RouteService } from "./route-service-factory.js";

export const agentsRouteMethods = [
  "activateImportedAgentCatalogEntryForSession",
  "archiveAgentProfile",
  "createAgentProfile",
  "deleteAgentNote",
  "duplicateAgentProfile",
  "getAgent",
  "getAgentRevision",
  "getImportedAgentCatalogEntry",
  "hardDeleteAgentProfile",
  "importAgencyAgentCatalog",
  "listAgentNotes",
  "listAgentRevisions",
  "listAgents",
  "listImportedAgentCatalog",
  "patchImportedAgentCatalogEntryState",
  "previewAgentRuntime",
  "restoreAgentProfile",
  "restoreAgentRevision",
  "updateAgentProfile",
] as const;

export type AgentsRouteMethod = (typeof agentsRouteMethods)[number];
export type AgentsRoutePort = RoutePort<AgentsRouteMethod>;
export type AgentsRouteService = RouteService<AgentsRouteMethod>;

export interface AgentsRoutePortDependencies {
  storage: Storage;
  normalizeWorkspaceId: (workspaceId?: string) => string;
  getSession: (sessionId: string) => unknown | Promise<unknown>;
  getChatSessionPrefs: (sessionId: string) => { mode: ChatMode } | Promise<{ mode: ChatMode }>;
  createChatSessionSpecialistCandidate: (
    sessionId: string,
    input: {
      turnId?: string;
      suggestion: ChatSpecialistCandidateSuggestionRecord;
    },
  ) => ChatSpecialistCandidateRecord | Promise<ChatSpecialistCandidateRecord>;
  publishRealtime: (eventType: string, source: string, payload?: Record<string, unknown>) => Promise<unknown>;
  requireTypedRunVariables: () => void | Promise<void>;
  readAgentPreviewSources: () => Promise<Parameters<typeof previewAgentRuntime>[2]>;
}

export function createAgentsRoutePort(deps: AgentsRoutePortDependencies): AgentsRoutePort {
  const announce = (payload: Record<string, unknown>) => deps.publishRealtime("system", "agents", payload);

  const getAgent = async (agentId: string): Promise<AgentProfileRecord> => {
    const [agent] = await withActivity(deps.storage, [await deps.storage.agentProfiles.get(agentId)]);
    return agent!;
  };

  const getAgentRevision = async (agentId: string, revision: number): Promise<AgentRevisionRecord> =>
    deps.storage.agentProfiles.getRevision(agentId, revision);

  const checkSettings = async (
    settings: Parameters<typeof checkAgentText>[0] & Pick<AgentProfileUpdateInput, "specialist">,
  ): Promise<void> => {
    checkAgentText(settings);
    checkSpecialistInstructions(settings.specialist);
    if (settings.presetDefaults?.runVariableSchema) await deps.requireTypedRunVariables();
  };

  const announceCreated = async (created: AgentProfileRecord): Promise<AgentProfileRecord> => {
    const agent = await getAgent(created.agentId);
    await announce({
      type: "agent_profile_created",
      agentId: agent.agentId,
      roleId: agent.roleId,
      name: agent.name,
      isBuiltin: agent.isBuiltin,
    });
    return agent;
  };

  const announceUpdated = async (updated: AgentProfileRecord): Promise<AgentProfileRecord> => {
    const agent = await getAgent(updated.agentId);
    await announce({
      type: "agent_profile_updated",
      agentId: agent.agentId,
      roleId: agent.roleId,
      name: agent.name,
    });
    return agent;
  };

  return {
    activateImportedAgentCatalogEntryForSession: async (
      sessionId: string,
      entryId: string,
    ): Promise<{
      catalogEntry: ImportedAgentCatalogRecord;
      specialist: ChatSpecialistCandidateRecord;
    }> => {
      await deps.getSession(sessionId);
      const sessionWorkspaceId = deps.normalizeWorkspaceId(
        (await deps.storage.chatSessionMeta.ensure(sessionId)).workspaceId,
      );
      const entry = await deps.storage.importedAgentCatalog.get(entryId);
      if (entry.workspaceId !== sessionWorkspaceId) {
        throw new Error("Imported catalog entry belongs to a different workspace.");
      }

      const prefs = await deps.getChatSessionPrefs(sessionId);
      const draft = await deps.createChatSessionSpecialistCandidate(sessionId, {
        suggestion: buildCatalogSpecialistSuggestion(
          entry,
          prefs.mode,
          extractSpecialistObjectiveKeywords(entry.definition.frontmatter.description),
        ),
      });
      const specialist = await deps.storage.chatSpecialistCandidates.patch(draft.candidateId, {
        status: "active",
        routingMode: "manual_only",
      });
      const catalogEntry =
        entry.state === "active"
          ? entry
          : await deps.storage.importedAgentCatalog.patchState(entryId, {
              state: "active",
            });
      await announce({
        type: "imported_agent_catalog_activated",
        entryId,
        workspaceId: catalogEntry.workspaceId,
        sessionId,
        candidateId: specialist.candidateId,
      });
      return {
        catalogEntry,
        specialist,
      };
    },
    archiveAgentProfile: async (agentId: string, input: AgentProfileArchiveInput): Promise<AgentProfileRecord> => {
      const archived = await deps.storage.agentProfiles.archive(agentId, input);
      const agent = await getAgent(archived.agentId);
      await announce({
        type: "agent_profile_archived",
        agentId: agent.agentId,
        roleId: agent.roleId,
        archivedBy: input.archivedBy,
      });
      return agent;
    },
    createAgentProfile: async (
      { imported, ...input }: AgentProfileCreateInput,
      actorId?: string,
    ): Promise<AgentProfileRecord> => {
      await checkSettings(input);
      const source = imported ? "imported" : "created";
      return announceCreated(await deps.storage.agentProfiles.create(input, undefined, { source, actorId }));
    },
    duplicateAgentProfile: async (
      agentId: string,
      input: AgentProfileDuplicateInput,
      actorId?: string,
    ): Promise<AgentProfileRecord> => {
      const original = await deps.storage.agentProfiles.get(agentId);
      // Check what the copy will hold: its own role ID and name, and no aliases.
      await checkSettings({ ...original, roleId: input.roleId, name: input.name ?? original.name, aliases: [] });
      return announceCreated(await deps.storage.agentProfiles.duplicate(agentId, input, actorId));
    },
    getAgent,
    getAgentRevision,
    getImportedAgentCatalogEntry: async (entryId: string): Promise<ImportedAgentCatalogRecord> =>
      deps.storage.importedAgentCatalog.get(entryId),
    deleteAgentNote: async (workspaceId: string, agentId: string, noteId: string): Promise<void> => {
      if (!(await deps.storage.agentNotes.delete(deps.normalizeWorkspaceId(workspaceId), agentId, noteId)))
        throw new NotFoundError("This note was already deleted.");
    },
    hardDeleteAgentProfile: async (agentId: string): Promise<boolean> => {
      const deleted = await deps.storage.agentProfiles.hardDelete(agentId);
      if (deleted) {
        await announce({
          type: "agent_profile_deleted",
          agentId,
        });
      }
      return deleted;
    },
    importAgencyAgentCatalog: async (input: AgencyCatalogImportRequest = {}): Promise<AgencyCatalogImportResponse> => {
      const workspaceId = deps.normalizeWorkspaceId(input.workspaceId);
      const imported = await importAgencyCatalog({
        storage: deps.storage,
        workspaceId,
        repoUrl: input.repoUrl,
        ref: input.ref,
      });
      await announce({
        type: "imported_agent_catalog_imported",
        workspaceId,
        importedCount: imported.importedCount,
        ref: imported.ref,
        repoUrl: imported.repoUrl,
      });
      return imported;
    },
    listAgentNotes: (workspaceId: string, agentId: string) =>
      listNotes(deps.storage, deps.normalizeWorkspaceId(workspaceId), agentId),
    listAgentRevisions: async (agentId: string, limit?: number, before?: number): Promise<AgentRevisionPage> =>
      deps.storage.agentProfiles.listRevisions(agentId, limit, before),
    listAgents: async (view = "active", limit = 500): Promise<AgentProfileRecord[]> => {
      const merged = await withActivity(deps.storage, await deps.storage.agentProfiles.list(view, limit));
      return merged.sort((left, right) => {
        if (left.status !== right.status) {
          return left.status === "active" ? -1 : 1;
        }
        if (left.isBuiltin !== right.isBuiltin) {
          return left.isBuiltin ? -1 : 1;
        }
        const leftUpdated = Date.parse(left.lastUpdatedAt ?? left.updatedAt);
        const rightUpdated = Date.parse(right.lastUpdatedAt ?? right.updatedAt);
        if (leftUpdated !== rightUpdated) {
          return rightUpdated - leftUpdated;
        }
        return left.name.localeCompare(right.name);
      });
    },
    listImportedAgentCatalog: async (
      input: ImportedAgentCatalogListInput = {},
    ): Promise<{
      workspaceId: string;
      divisions: string[];
      items: ImportedAgentCatalogRecord[];
    }> => {
      const workspaceId = deps.normalizeWorkspaceId(input.workspaceId);
      return {
        workspaceId,
        divisions: await deps.storage.importedAgentCatalog.listDivisions(workspaceId),
        items: await deps.storage.importedAgentCatalog.list({
          ...input,
          workspaceId,
        }),
      };
    },
    patchImportedAgentCatalogEntryState: async (
      entryId: string,
      input: ImportedAgentCatalogStatePatchInput,
    ): Promise<ImportedAgentCatalogRecord> => {
      const updated = await deps.storage.importedAgentCatalog.patchState(entryId, input);
      await announce({
        type: "imported_agent_catalog_updated",
        entryId: updated.entryId,
        workspaceId: updated.workspaceId,
        state: updated.state,
      });
      return updated;
    },
    previewAgentRuntime: async (agentId: string): Promise<AgentRuntimePreview> =>
      previewAgentRuntime(deps.storage.agentProfiles, agentId, await deps.readAgentPreviewSources()),
    restoreAgentProfile: async (agentId: string): Promise<AgentProfileRecord> => {
      const restored = await deps.storage.agentProfiles.restore(agentId);
      const agent = await getAgent(restored.agentId);
      await announce({
        type: "agent_profile_restored",
        agentId: agent.agentId,
        roleId: agent.roleId,
      });
      return agent;
    },
    restoreAgentRevision: async (
      agentId: string,
      revision: number,
      expectedUpdatedAt: string,
      actorId?: string,
    ): Promise<AgentProfileRecord> => {
      // The checks may have become stricter since this version was saved.
      const { config } = await getAgentRevision(agentId, revision);
      await checkSettings(config);
      return announceUpdated(
        await deps.storage.agentProfiles.restoreRevision(agentId, revision, expectedUpdatedAt, actorId),
      );
    },
    updateAgentProfile: async (
      agentId: string,
      input: AgentProfileUpdateInput,
      actorId?: string,
    ): Promise<AgentProfileRecord> => {
      await checkSettings(input);
      return announceUpdated(
        await deps.storage.agentProfiles.update(agentId, input, undefined, { source: "edited", actorId }),
      );
    },
  };
}

export function createAgentsRouteService(port: AgentsRoutePort): AgentsRouteService {
  return createRouteService(port, agentsRouteMethods);
}

/** Adds what each agent is doing now and how often it really ran. */
async function withActivity(
  storage: Pick<Storage, "agentProfiles" | "taskSubagents">,
  profiles: AgentProfileRecord[],
): Promise<AgentProfileRecord[]> {
  const runtime = await buildAgentRuntimeRollups(storage, profiles);
  const usage = new Map((await storage.agentProfiles.readUsage()).map((entry) => [entry.agentId, entry]));
  return profiles.map((profile) => {
    const { sessionCount = 0, activeSessions = 0, lastUpdatedAt } = runtime.get(profile.roleId) ?? {};
    const runs = usage.get(profile.agentId);
    return {
      ...profile,
      status: activeSessions > 0 ? "active" : "idle",
      sessionCount,
      activeSessions,
      lastUpdatedAt,
      runCount: runs?.runs ?? 0,
      ...(runs ? { lastRunAt: runs.lastRunAt } : {}),
    };
  });
}

async function buildAgentRuntimeRollups(
  storage: Pick<Storage, "taskSubagents">,
  profiles: Pick<AgentProfileRecord, "roleId" | "name" | "aliases">[],
): Promise<Map<string, { sessionCount: number; activeSessions: number; lastUpdatedAt?: string }>> {
  const byRoleId = new Map<string, { sessionCount: number; activeSessions: number; lastUpdatedAt?: string }>();
  const lookup = new Map<string, string>();

  for (const profile of profiles) {
    const roleKey = normalizeLookupValue(profile.roleId);
    if (roleKey) {
      lookup.set(roleKey, profile.roleId);
    }
    const nameKey = normalizeLookupValue(profile.name);
    if (nameKey) {
      lookup.set(nameKey, profile.roleId);
    }
    for (const alias of profile.aliases) {
      const aliasKey = normalizeLookupValue(alias);
      if (aliasKey) {
        lookup.set(aliasKey, profile.roleId);
      }
    }
  }

  const sessions = await storage.taskSubagents.listAll(5000);
  for (const session of sessions) {
    const roleId = inferSessionRoleId(session.agentName, session.agentSessionId, lookup);
    if (!roleId) {
      continue;
    }

    const current = byRoleId.get(roleId) ?? {
      sessionCount: 0,
      activeSessions: 0,
      lastUpdatedAt: undefined as string | undefined,
    };
    current.sessionCount += 1;
    if (session.status === "active") {
      current.activeSessions += 1;
    }
    if (!current.lastUpdatedAt || Date.parse(session.updatedAt) > Date.parse(current.lastUpdatedAt)) {
      current.lastUpdatedAt = session.updatedAt;
    }
    byRoleId.set(roleId, current);
  }

  return byRoleId;
}

function inferSessionRoleId(
  agentName: string | undefined,
  agentSessionId: string,
  lookup: Map<string, string>,
): string | undefined {
  const directCandidates = [agentName, agentSessionId];
  for (const candidate of directCandidates) {
    if (!candidate) {
      continue;
    }
    const found = lookup.get(normalizeLookupValue(candidate));
    if (found) {
      return found;
    }
  }

  const normalizedName = normalizeLookupValue(agentName ?? "");
  const normalizedSessionId = normalizeLookupValue(agentSessionId);
  for (const [key, roleId] of lookup.entries()) {
    if (!key) {
      continue;
    }
    if (normalizedName.includes(key) || normalizedSessionId.includes(key)) {
      return roleId;
    }
  }

  return undefined;
}

function normalizeLookupValue(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** An agent's notes with the names a person knows their project and chat by. */
async function listNotes(storage: Storage, workspaceId: string, agentId: string): Promise<AgentNoteListItem[]> {
  const notes = await storage.agentNotes.listForOperator(workspaceId, agentId);
  const projects = await namesOf(
    notes.flatMap(({ projectId }) => projectId ?? []),
    async (id) => (await storage.chatProjects.find(id))?.name,
  );
  const chats = await namesOf(
    notes.map(({ sourceSessionId }) => sourceSessionId),
    async (id) => {
      const chat = await storage.chatSessionMeta.get(id);
      return chat && (chat.title?.trim() || "Untitled chat");
    },
  );
  return notes.map((note) => {
    const projectName = note.projectId && projects.get(note.projectId);
    const sourceChatTitle = chats.get(note.sourceSessionId);
    return { ...note, ...(projectName ? { projectName } : {}), ...(sourceChatTitle ? { sourceChatTitle } : {}) };
  });
}

async function namesOf(
  ids: readonly string[],
  read: (id: string) => Promise<string | undefined>,
): Promise<Map<string, string | undefined>> {
  return new Map(await Promise.all([...new Set(ids)].map(async (id) => [id, await read(id)] as const)));
}
