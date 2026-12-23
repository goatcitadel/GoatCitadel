import type {
  CapabilityCatalogEntry,
  ChatTurnCapabilityProfileRecord,
  ToolAccessEvaluateRequest,
  ToolAccessEvaluateResponse,
  ToolCatalogEntry,
  ToolInvokeRequest,
} from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import { buildToolAccessProbeArgs } from "./chat-turn-agent-runner.js";
import { CODE_MODE_ONLY_TOOL_NAMES } from "./chat-tool-families.js";

/** Read-only ports for one Chat turn's view of the registered tools. Nothing here grants access. */
export interface ChatTurnToolViewHost {
  /** Registered tool schemas: parameter text for ranking, and the schema, risk and approval need describe returns. */
  listToolCatalog(): readonly ToolCatalogEntry[];
  inspectToolAccess(
    request: ToolAccessEvaluateRequest,
  ): Promise<Pick<ToolAccessEvaluateResponse, "allowed" | "requiresApproval" | "reasonCodes">>;
  getTurnProfile?(turnId: string): Promise<ChatTurnCapabilityProfileRecord | undefined>;
}

/** The Gateway ports a turn's tool view is assembled from. */
export interface ChatTurnToolViewPorts {
  runtime: Pick<ChatTurnToolViewHost, "listToolCatalog" | "inspectToolAccess">;
  profiles: Pick<AsyncStorage["chatTurnCapabilityProfiles"], "findByTurn">;
}

/** One set of tool-view callbacks for the explanation and discovery services, so each Gateway port is read once. */
export function createChatTurnToolViewHost(ports: ChatTurnToolViewPorts): Required<ChatTurnToolViewHost> {
  const runtime = ports.runtime;
  const profiles = ports.profiles;
  return {
    listToolCatalog: () => runtime.listToolCatalog(),
    inspectToolAccess: (request) => runtime.inspectToolAccess(request),
    getTurnProfile: async (turnId) => (await profiles.findByTurn(turnId)) ?? undefined,
  };
}

/** Whether this turn may see a catalog entry, and whether calling it would need approval. */
export type ChatTurnToolVisibility = { visible: false } | { visible: true; requiresApproval: boolean };

export interface ChatTurnToolView {
  tools: readonly ToolCatalogEntry[];
  visibility(entry: CapabilityCatalogEntry): Promise<ChatTurnToolVisibility>;
}

const HIDDEN: ChatTurnToolVisibility = { visible: false };

// No turnId: a remembered approval must not read as a loosened posture, which would hide the tool for the turn.
function probeRequest(request: ToolInvokeRequest, toolName: string, workspaceId: string): ToolAccessEvaluateRequest {
  return {
    toolName,
    agentId: request.agentId,
    sessionId: request.sessionId,
    workspaceId,
    ...(request.citadelId ? { citadelId: request.citadelId } : {}),
    ...(request.taskId ? { taskId: request.taskId } : {}),
    ...(request.runId ? { runId: request.runId } : {}),
    ...(request.trustLevel ? { trustLevel: request.trustLevel } : {}),
    ...(request.sourceAttribution ? { sourceAttribution: request.sourceAttribution } : {}),
    ...(request.turnId ? { admittedTurnId: request.turnId } : {}),
    args: buildToolAccessProbeArgs(toolName),
    ...(request.permissionProfileId ? { permissionProfileId: request.permissionProfileId } : {}),
    ...(request.localOperatorOverrideId ? { localOperatorOverrideId: request.localOperatorOverrideId } : {}),
    ...(request.surface ? { surface: request.surface } : {}),
    ...(request.policyContext ? { policyContext: request.policyContext } : {}),
  };
}

/**
 * The turn's view of a tool: never Code-Mode-only helpers, never outside a frozen capability profile's selection
 * or its decisions, and never what a fresh deny-wins policy probe refuses. A probe that fails hides the tool.
 */
export async function createChatTurnToolView(
  host: ChatTurnToolViewHost,
  request: ToolInvokeRequest,
  workspaceId: string,
): Promise<ChatTurnToolView> {
  const profile = request.turnId ? await host.getTurnProfile?.(request.turnId) : undefined;
  const inspect = (toolName: string) => host.inspectToolAccess(probeRequest(request, toolName, workspaceId));
  return {
    tools: host.listToolCatalog(),
    visibility: async (entry) => {
      if (entry.kind === "skill") return { visible: true, requiresApproval: false };
      const toolName = entry.toolName;
      if (!toolName || CODE_MODE_ONLY_TOOL_NAMES.has(toolName)) return HIDDEN;
      const frozen = profile?.governance?.policyDecisions.find((decision) => decision.toolName === toolName);
      if (profile && (!profile.selection.tools.some((tool) => tool.canonicalName === toolName) || !frozen?.allowed)) {
        return HIDDEN;
      }
      try {
        const access = await inspect(toolName);
        if (!access.allowed) return HIDDEN;
        // The runner refuses a call whose frozen approval need has since loosened, so it is not offered either.
        if (frozen?.requiresApproval === true && !access.requiresApproval) return HIDDEN;
        return { visible: true, requiresApproval: access.requiresApproval || frozen?.requiresApproval === true };
      } catch {
        return HIDDEN;
      }
    },
  };
}
