import { createGatewayRouteServices, type GatewayRouteServices } from "./gateway-route-services.js";
import type { GatewayRouteCompositionPort } from "./gateway-route-composition-port.js";
import type { RuntimeSettings } from "./gateway/runtime-settings.js";
import { composeChatAssistantSupport, composeChatRouteDependencies } from "./gateway-route-composition-chat.js";
import { composeIntegrationChannelRouteDependencies } from "./gateway-route-composition-integrations.js";
import { composeRuntimeAdminRouteDependencies } from "./gateway-route-composition-runtime.js";
import { composeMemoryKnowledgeRouteDependencies } from "./gateway-route-composition-memory.js";
import { composeToolsMcpRouteDependencies } from "./gateway-route-composition-tools.js";
import { composeRuntimeRepairs } from "./runtime-repair/runtime-repair-composition.js";
import {
  composeCommunicationsMailDraftRecovery,
  composeCommunicationsMailDraftStore,
  composeSystemRouteDependencies,
} from "./gateway-route-composition-system.js";

export {
  createGatewayRouteCompositionPort,
  type GatewayRouteCompositionHost,
  type GatewayRouteCompositionPort,
  type GatewayRouteCompositionPrivateDependencies,
} from "./gateway-route-composition-port.js";
export {
  createChatThreadKnowledgeDependenciesForGateway,
  createRuntimeConfigurationOwnerChecks,
  createSettingsAuthRuntimeDependenciesForGateway,
  createSettingsRuntimeDependenciesForGateway,
} from "./gateway-route-composition-shared.js";
export {
  buildCitadelWardRequestVaultForGateway,
  buildIntegrationActionHostForGateway,
  createCommsHostForGateway,
  createIntegrationChannelServiceForGateway,
  createIntegrationDiagnosticsServiceForGateway,
} from "./gateway-route-composition-integrations.js";

export function composeGatewayRouteServices(
  gateway: GatewayRouteCompositionPort,
  readSettings: () => Promise<RuntimeSettings>,
): GatewayRouteServices {
  return {
    ...createGatewayRouteServices({
      ...composeChatRouteDependencies(gateway),
      ...composeIntegrationChannelRouteDependencies(gateway),
      ...composeRuntimeAdminRouteDependencies(gateway),
      ...composeMemoryKnowledgeRouteDependencies(gateway),
      ...composeToolsMcpRouteDependencies(gateway),
      ...composeSystemRouteDependencies(gateway, readSettings),
    }),
    chatAssistantSupport: composeChatAssistantSupport(gateway),
    mailDrafts: composeCommunicationsMailDraftStore(gateway),
    mailDraftRecovery: composeCommunicationsMailDraftRecovery(gateway),
    runtimeRepairs: composeRuntimeRepairs(gateway),
  };
}
