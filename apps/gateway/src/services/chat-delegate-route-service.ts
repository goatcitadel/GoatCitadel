import { createRouteService, type RoutePort, type RouteService } from "./route-service-factory.js";

export const chatDelegateRouteMethods = [
  "acceptChatDelegation",
  "getChatDelegationRun",
  "listChatHelpers",
  "stopChatHelper",
  "getLatestChatWorkspaceExplorer",
  "listChatDelegatedScopeCandidates",
  "requestChatDelegatedScopeExpansion",
  "runChatDelegation",
  "runChatDelegationStream",
  "suggestChatDelegation",
  "stopChatFanout",
] as const;

export type ChatDelegateRouteMethod = (typeof chatDelegateRouteMethods)[number];
export type ChatDelegateRoutePort = RoutePort<ChatDelegateRouteMethod>;
export type ChatDelegateRouteService = RouteService<ChatDelegateRouteMethod>;

export function createChatDelegateRouteService(port: ChatDelegateRoutePort): ChatDelegateRouteService {
  return createRouteService(port, chatDelegateRouteMethods);
}
