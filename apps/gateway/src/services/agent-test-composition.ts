import type { ChatSendMessageRequest } from "@goatcitadel/contracts";
import { AgentActivityService } from "./agent-activity-service.js";
import { AgentSharingService } from "./agent-sharing-service.js";
import { AgentTestService } from "./agent-test-service.js";
import { createAgentsRouteService, type AgentsRoutePort, type AgentsRouteService } from "./agents-route-service.js";
import { deleteChatSession, updateChatSessionPrefs, type ChatSessionDependencies } from "./chat-session-service.js";
import type { GatewayRouteCompositionPort } from "./gateway-route-composition-port.js";

interface AgentAreaParts {
  tests: AgentTestService;
  activity: AgentActivityService;
  sharing: AgentSharingService;
}

/** Everything the agent routes use: the saved agents, the tests that compare them, what they worked on, and files and drafts. */
export type AgentAreaRouteService = AgentsRouteService & AgentAreaParts;
/** The async boundary check pairs a `…RouteService` with the `…RoutePort` beside it. */
type AgentAreaRoutePort = AgentsRoutePort;
export type AgentAreaRouteDependencies = AgentAreaRoutePort & AgentAreaParts;

export function createAgentAreaRouteService({
  tests,
  activity,
  sharing,
  ...agents
}: AgentAreaRouteDependencies): AgentAreaRouteService {
  return { ...createAgentsRouteService(agents), tests, activity, sharing };
}

/** Connects agent tests to the ordinary Chat path, activity to its records, and files and drafts to this installation's catalog. */
export function createAgentAreaPartsForGateway(
  gateway: Pick<
    GatewayRouteCompositionPort,
    | "storage"
    | "llmService"
    | "normalizeWorkspaceId"
    | "createChatSession"
    | "createChatCompletion"
    | "chatTurnRuntime"
    | "capabilitySystemService"
  >,
  chat: ChatSessionDependencies,
): AgentAreaParts {
  const { storage, llmService: llm } = gateway;
  const normalizeWorkspaceId = (workspaceId?: string) => gateway.normalizeWorkspaceId(workspaceId);
  const complete: GatewayRouteCompositionPort["createChatCompletion"] = (request, attribution) =>
    gateway.createChatCompletion(request, attribution);
  const tests = new AgentTestService({
    storage,
    llm,
    normalizeWorkspaceId,
    createHiddenChat: async (workspaceId) =>
      // "system" keeps it out of learning, follow-ups and Auto approval too. The title must not say who answers.
      (await gateway.createChatSession({ workspaceId, title: "Agent test", origin: "system", includeInHistory: false }))
        .sessionId,
    configureChat: (sessionId, settings) => updateChatSessionPrefs(chat, sessionId, settings),
    send: (sessionId, turnId, content, { actorId, actorSource }) =>
      gateway.chatTurnRuntime.agentSendChatMessage(
        sessionId,
        {
          content,
          mode: "chat",
          normalizationProfile: "live",
          ...(actorId ? { operatorId: actorId, authActorId: actorId } : {}),
          ...(actorSource ? { authActorSource: actorSource as ChatSendMessageRequest["authActorSource"] } : {}),
        },
        { turnIdentity: { turnId, userMessageId: `user-${turnId}`, assistantMessageId: `assistant-${turnId}` } },
      ),
    cancel: (sessionId, turnId, actorId) => gateway.chatTurnRuntime.cancelChatTurn(sessionId, turnId, actorId),
    deleteChat: (sessionId) => deleteChatSession(chat, sessionId),
    complete,
  });
  const sharing = new AgentSharingService({
    profiles: storage.agentProfiles,
    llm,
    normalizeWorkspaceId,
    listCapabilities: () => gateway.capabilitySystemService.listCatalog("inspectable"),
    complete,
  });
  return { tests, activity: new AgentActivityService({ storage, normalizeWorkspaceId }), sharing };
}
