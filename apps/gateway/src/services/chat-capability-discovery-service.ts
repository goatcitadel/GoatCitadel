import {
  ConflictError,
  parseCapabilityDescribeArgs,
  parseCapabilitySearchArgs,
  type CapabilityCatalogEntry,
  type ChatSessionRecord,
  type ToolInvokeRequest,
} from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import {
  capabilityNotAvailableMessage,
  interleaveRankings,
  projectCapabilityDiscoveryResult,
  rankCallableCapabilities,
} from "./callable-capability-discovery.js";
import { buildTrustedSkillSnapshot } from "./chat-turn-capability-profile-service.js";
import { createChatTurnToolView, type ChatTurnToolViewHost } from "./chat-turn-tool-view.js";
import { readGovernedSkillContent } from "./governed-skill-instruction-service.js";
import type { WorkspaceTurnSkills } from "./workspace-turn-skills.js";

/** Policy probes one search may spend, and how many run at once. */
const MAX_SEARCH_PROBES = 40;
const PROBE_CONCURRENCY = 8;

/** Read-only Chat discovery ports. Execution and activation authority stay with their owners. */
export interface ChatCapabilityDiscoveryHost extends ChatTurnToolViewHost {
  requireEnabled(): Promise<void>;
  requireSession(sessionId: string): Promise<ChatSessionRecord>;
  /** The session workspace's turn-time reads: a skill its choices or the turn's agent leave out is neither found nor readable. */
  limitSkills(agentCeiling: unknown): Pick<WorkspaceTurnSkills, "listCatalog" | "listSkills">;
  listLifecycle(
    ...args: Parameters<AsyncStorage["skillLifecycle"]["list"]>
  ): ReturnType<AsyncStorage["skillLifecycle"]["list"]>;
  recordSkillUse(skillId: string): Promise<void>;
}

function notAvailable(toolId: string): Error {
  return new Error(capabilityNotAvailableMessage(toolId));
}

export class ChatCapabilityDiscoveryService {
  public constructor(private readonly host: ChatCapabilityDiscoveryHost) {}

  private async requireWorkspace(request: ToolInvokeRequest): Promise<string> {
    await this.host.requireEnabled();
    const session = await this.host.requireSession(request.sessionId);
    const workspaceId = session.workspaceId;
    if (
      !workspaceId ||
      (request.workspaceId && request.workspaceId !== workspaceId) ||
      (request.policyContext?.workspaceId && request.policyContext.workspaceId !== workspaceId)
    ) {
      throw new ConflictError({ message: "Capability discovery requires the current session workspace." });
    }
    return workspaceId;
  }

  /** The session workspace's callable catalog, read through one port for search, describe and skill reads. */
  private callableCatalog(workspaceId: string, request: ToolInvokeRequest): Promise<CapabilityCatalogEntry[]> {
    return this.host
      .limitSkills(request.policyContext?.agentCeiling)
      .listCatalog("callable", workspaceId, request.sessionId);
  }

  public async discover(request: ToolInvokeRequest): Promise<Record<string, unknown>> {
    const search = parseCapabilitySearchArgs(request.args);
    if (!search) throw new Error("Capability discovery requires bounded queries and a bounded limit.");
    const workspaceId = await this.requireWorkspace(request);
    const catalog = await this.callableCatalog(workspaceId, request);
    const view = await createChatTurnToolView(this.host, request, workspaceId);
    const rankings = rankCallableCapabilities({
      queries: search.queries,
      callableCatalog: catalog,
      toolCatalog: view.tools,
    });
    const ranked = interleaveRankings(rankings);
    const visible = new Set<CapabilityCatalogEntry>();
    // Denied tools must not use up a query's share, so keep probing until each query has it or has no more matches.
    const share = Math.ceil(search.limit / search.queries.length);
    const settled = () => {
      const unprobed = new Set(ranked.slice(next));
      return rankings.every(
        (ranking) =>
          ranking.filter((entry) => visible.has(entry)).length >= share ||
          !ranking.some((entry) => unprobed.has(entry)),
      );
    };
    // Each batch holds at most eight entries and never more tool probes than the search has left.
    let probes = 0;
    let next = 0;
    while (next < ranked.length && !(visible.size >= search.limit && settled()) && probes < MAX_SEARCH_PROBES) {
      const batch: CapabilityCatalogEntry[] = [];
      while (next < ranked.length && batch.length < PROBE_CONCURRENCY) {
        const entry = ranked[next]!;
        if (entry.kind === "tool") {
          if (probes >= MAX_SEARCH_PROBES) break;
          probes += 1;
        }
        batch.push(entry);
        next += 1;
      }
      const checks = await Promise.all(batch.map(view.visibility));
      batch.forEach((entry, index) => {
        if (checks[index]?.visible) visible.add(entry);
      });
    }
    const results = interleaveRankings(rankings.map((ranking) => ranking.filter((entry) => visible.has(entry))));
    return projectCapabilityDiscoveryResult(results.slice(0, search.limit));
  }

  /**
   * One callable, policy-allowed tool's full schema. The result also nominates the tool for the next model call;
   * that nomination goes through the runner's fresh policy pass and grants nothing. A denied, unknown or switched-off
   * tool gets the same answer, so describe never reveals what policy hides.
   */
  public async describe(request: ToolInvokeRequest): Promise<Record<string, unknown>> {
    const parsed = parseCapabilityDescribeArgs(request.args);
    if (!parsed) throw new Error("Capability describe requires one bounded tool ID.");
    const workspaceId = await this.requireWorkspace(request);
    const { toolId } = parsed;
    const entry = (await this.callableCatalog(workspaceId, request)).find(
      (candidate) => candidate.callable && candidate.kind === "tool" && candidate.toolName === toolId,
    );
    const view = await createChatTurnToolView(this.host, request, workspaceId);
    const registered = view.tools.find((tool) => tool.toolName === toolId);
    if (!entry || !registered) throw notAvailable(toolId);
    const visibility = await view.visibility(entry);
    if (!visibility.visible) throw notAvailable(toolId);
    return {
      discoveryOnly: true,
      toolId,
      description: registered.description.slice(0, 1024),
      schema: registered.argSchema,
      riskLevel: registered.riskLevel,
      requiresApproval: registered.requiresApproval || visibility.requiresApproval,
      ...projectCapabilityDiscoveryResult([entry]),
    };
  }

  public async readSkill(request: ToolInvokeRequest): Promise<Record<string, unknown>> {
    const workspaceId = await this.requireWorkspace(request);
    const skillId = String(request.args.skillId ?? "");
    const [catalog, lifecycleRows, loadedSkills] = await Promise.all([
      this.callableCatalog(workspaceId, request),
      this.host.listLifecycle(),
      this.host.limitSkills(request.policyContext?.agentCeiling).listSkills(workspaceId, request.sessionId),
    ]);
    const callableEntry = catalog.find((entry) => entry.kind === "skill" && entry.skillId === skillId);
    const content = await readGovernedSkillContent({
      skillId,
      ...(typeof request.args.relativePath === "string" ? { relativePath: request.args.relativePath } : {}),
      callableEntry,
      trustedSkill: buildTrustedSkillSnapshot(callableEntry ? [callableEntry] : [], lifecycleRows)[0],
      loadedSkill: loadedSkills.find((skill) => skill.skillId === skillId),
      lifecycle: lifecycleRows.find((lifecycle) => lifecycle.skillId === skillId),
    });
    await this.host.recordSkillUse(skillId);
    return content;
  }
}
