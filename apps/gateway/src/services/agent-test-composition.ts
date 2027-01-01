import type { ChatSendMessageRequest } from "@goatcitadel/contracts";
import { AgentSharingService } from "./agent-sharing-service.js";
import { AgentTestService } from "./agent-test-service.js";
import { createAgentsRouteService, type AgentsRoutePort, type AgentsRouteService } from "./agents-route-service.js";
import { deleteChatSession, updateChatSessionPrefs, type ChatSessionDependencies } from "./chat-session-service.js";
import type { GatewayRouteCompositionPort } from "./gateway-route-composition-port.js";

interface AgentAreaServices {
  tests: AgentTestService;
  sharing: AgentSharingService;
}
/** Everything the agent routes use: the saved agents, the tests that compare them, and files and drafts. */
export type AgentAreaRouteService = AgentsRouteService & AgentAreaServices;
/** The async boundary check pairs a `…RouteService` with the `…RoutePort` beside it. */
type AgentAreaRoutePort = AgentsRoutePort;
export type AgentAreaRouteDependencies = AgentAreaRoutePort & AgentAreaServices;

export function createAgentAreaRouteService({
  tests,
  sharing,
  ...agents
}: AgentAreaRouteDependencies): AgentAreaRouteService {
  return { ...createAgentsRouteService(agents), tests, sharing };
}

/** Connects agent files and drafts to the saved agents, this installation's catalog and the ordinary model path. */
export function createAgentSharingForGateway(
  gateway: Pick<
    GatewayRouteCompositionPort,
    "storage" | "llmService" | "normalizeWorkspaceId" | "capabilitySystemService" | "createChatCompletion"
  >,
): AgentSharingService {
  return new AgentSharingService({
    profiles: gateway.storage.agentProfiles,
    llm: gateway.llmService,
    normalizeWorkspaceId: (workspaceId) => gateway.normalizeWorkspaceId(workspaceId),
    listCapabilities: () => gateway.capabilitySystemService.listCatalog("inspectable"),
    complete: (request, attribution) => gateway.createChatCompletion(request, attribution),
  });
}

/** Connects agent tests to the ordinary Chat path. */
export function createAgentTestsForGateway(
  gateway: Pick<
    GatewayRouteCompositionPort,
    "storage" | "llmService" | "normalizeWorkspaceId" | "createChatSession" | "createChatCompletion" | "chatTurnRuntime"
  >,
  chat: ChatSessionDependencies,
): AgentTestService {
  return new AgentTestService({
    storage: gateway.storage,
    llm: gateway.llmService,
    normalizeWorkspaceId: (workspaceId) => gateway.normalizeWorkspaceId(workspaceId),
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
    complete: (request, attribution) => gateway.createChatCompletion(request, attribution),
  });
}
