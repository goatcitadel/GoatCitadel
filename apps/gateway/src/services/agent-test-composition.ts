import type { ChatSendMessageRequest } from "@goatcitadel/contracts";
import { AgentTestService } from "./agent-test-service.js";
import { createAgentsRouteService, type AgentsRoutePort, type AgentsRouteService } from "./agents-route-service.js";
import { deleteChatSession, updateChatSessionPrefs, type ChatSessionDependencies } from "./chat-session-service.js";
import type { GatewayRouteCompositionPort } from "./gateway-route-composition-port.js";

/** Everything the agent routes use: the saved agents, and the tests that compare them. */
export type AgentAreaRouteService = AgentsRouteService & { tests: AgentTestService };
/** The async boundary check pairs a `…RouteService` with the `…RoutePort` beside it. */
type AgentAreaRoutePort = AgentsRoutePort;
export type AgentAreaRouteDependencies = AgentAreaRoutePort & { tests: AgentTestService };

export function createAgentAreaRouteService({ tests, ...agents }: AgentAreaRouteDependencies): AgentAreaRouteService {
  return { ...createAgentsRouteService(agents), tests };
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
