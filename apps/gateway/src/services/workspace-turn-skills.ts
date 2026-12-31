import { agentSkillAllowed } from "@goatcitadel/contracts";
import { DEFAULT_CITADEL_ID } from "@goatcitadel/contracts";
import type { CapabilityCatalogEntry, CapabilityCatalogScope, SkillListItem } from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import type { CapabilityScopeResolver, EffectiveCapabilitySet } from "./capability-scope-resolver.js";
import type { CapabilitySystemService } from "./capability-system-service.js";
import { LEARNED_AUTOMATICALLY_TRUST_LABEL } from "./learned-skill-lifecycle.js";

/** Where a workspace's skill choices come from: its own selection and its Citadel's. */
export interface WorkspaceSkillChoiceSources {
  resolver: Pick<CapabilityScopeResolver, "resolveSkills">;
  /** The workspace's Citadel, read the same way the capability scope routes and the MCP scope gate read it. */
  resolveCitadelId(workspaceId: string): Promise<string>;
  /** Whether only the operator reads a session (`isOperatorPrivateSession`). Without it, no session counts as private. */
  isPrivateSession?: (sessionId: string) => Promise<boolean>;
  /** Reports a fault reading the session or the workspace's Citadel (`reportCapabilityScopeFault`). */
  onError?: (error: unknown) => void;
}

/**
 * A workspace's effective skill choices: its own selection narrowed by its Citadel's, or "ALL" when neither has
 * chosen. Both reads fail closed: a fault reading the Citadel or the choices leaves no installed skill chosen.
 */
export async function resolveWorkspaceSkillChoices(
  sources: WorkspaceSkillChoiceSources,
  workspaceId: string,
): Promise<EffectiveCapabilitySet> {
  let citadelId: string;
  try {
    citadelId = await sources.resolveCitadelId(workspaceId);
  } catch (error) {
    sources.onError?.(error);
    return new Set<string>();
  }
  return await sources.resolver.resolveSkills(citadelId || DEFAULT_CITADEL_ID, workspaceId);
}

/**
 * The operator's own Chat conversation, or a schedule they made. Groups, channel conversations, other agents' sessions
 * and delegated work are not.
 */
export async function isOperatorPrivateSession(
  storage: Pick<AsyncStorage, "sessions" | "chatSessionMeta">,
  sessionId: string,
): Promise<boolean> {
  const session = (await storage.sessions.listBySessionIds([sessionId])).get(sessionId);
  if (session?.channel !== "mission" || session.kind !== "dm") return false;
  if (session.account === "scheduler") return true;
  // Chats from before origins were stored have none.
  return ((await storage.chatSessionMeta.get(sessionId))?.origin ?? "operator") === "operator";
}

export type TurnSkillCatalogSource = Pick<CapabilitySystemService, "listSkills" | "listCatalog">;

/**
 * The skills a workspace's turns may load or call. Chat turns, scheduled turns, feature and mesh admission, the base
 * prompt's skill index, skill discovery and remote workers all read through here, so a skill the workspace's choices leave out is neither
 * loaded nor callable there. Its own approved self-authored skills always count as chosen, because no selection can
 * name them (`CapabilitySystemService.listSkills`). Lifecycle, each skill's own switch, deny-wins policy and
 * approvals still apply on top. With a session, a skill that switched on by itself is left out unless that session is
 * private to the operator: it was learned in a private chat, and nobody approved it for other readers. Without a workspace the reads stay install-wide, as before. Operator views (the
 * skill and catalog routes, the Skills tab, Library) read `CapabilitySystemService` directly.
 */
export class WorkspaceTurnSkills {
  public constructor(
    private readonly catalog: TurnSkillCatalogSource,
    private readonly choices: WorkspaceSkillChoiceSources,
  ) {}

  /** The same reads without the skills an agent's limits leave out. */
  public limitedTo(agentCeiling: unknown): WorkspaceTurnSkills {
    if (agentCeiling === undefined) return this;
    const { catalog } = this;
    return new WorkspaceTurnSkills(
      {
        listSkills: async (...args) =>
          (await catalog.listSkills(...args)).filter((skill) => agentSkillAllowed(agentCeiling, skill.skillId)),
        listCatalog: async (...args) =>
          (await catalog.listCatalog(...args)).filter(
            (entry) => entry.kind !== "skill" || (entry.skillId && agentSkillAllowed(agentCeiling, entry.skillId)),
          ),
      },
      this.choices,
    );
  }

  public async listSkills(workspaceId?: string, sessionId?: string): Promise<SkillListItem[]> {
    if (workspaceId === undefined) return await this.catalog.listSkills();
    const chosen = await resolveWorkspaceSkillChoices(this.choices, workspaceId);
    return await this.keepForSession(await this.catalog.listSkills(chosen, workspaceId), sessionId);
  }

  public async listCatalog(
    scope: CapabilityCatalogScope,
    workspaceId?: string,
    sessionId?: string,
  ): Promise<CapabilityCatalogEntry[]> {
    if (workspaceId === undefined) return await this.catalog.listCatalog(scope);
    const chosen = await resolveWorkspaceSkillChoices(this.choices, workspaceId);
    return await this.keepForSession(await this.catalog.listCatalog(scope, chosen, workspaceId), sessionId);
  }

  /** Freeze both views from the same workspace- and session-filtered catalog for one profile. */
  public createProfileCatalogReader(workspaceId: string, sessionId: string) {
    let snapshot: Promise<CapabilityCatalogEntry[]> | undefined;
    return async (scope: CapabilityCatalogScope) => {
      const entries = await (snapshot ??= this.listCatalog("inspectable", workspaceId, sessionId));
      return scope === "callable" ? entries.filter((entry) => entry.callable) : entries;
    };
  }

  private async keepForSession<T extends { trustLabel?: string }>(items: T[], sessionId?: string): Promise<T[]> {
    const isPrivateOnly = (item: T) => item.trustLabel === LEARNED_AUTOMATICALLY_TRUST_LABEL;
    if (sessionId === undefined || !items.some(isPrivateOnly) || (await this.isPrivate(sessionId))) return items;
    return items.filter((item) => !isPrivateOnly(item));
  }

  private async isPrivate(sessionId: string): Promise<boolean> {
    try {
      return (await this.choices.isPrivateSession?.(sessionId)) ?? false;
    } catch (error) {
      this.choices.onError?.(error);
      return false;
    }
  }
}
