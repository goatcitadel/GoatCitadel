import { logger } from "@goatcitadel/gateway-core";
import { ChatLearningReceiptService } from "./chat-learning-receipt-service.js";
import { LearnedSkillChatService } from "./learned-skill-chat-service.js";
import type { GatewayRouteCompositionPort } from "./gateway-route-composition-port.js";
export function createChatLearningReceiptForGateway(
  gateway: Pick<GatewayRouteCompositionPort, "storage" | "config" | "memoryLifecycleService" | "readFeatureFlags">,
) {
  return new ChatLearningReceiptService({
    storage: gateway.storage,
    memory: gateway.memoryLifecycleService,
    readMemoryReady: async (sessionId) => {
      const [prefs, flags] = await Promise.all([
        gateway.storage.chatSessionPrefs.get(sessionId),
        gateway.readFeatureFlags(),
      ]);
      return Boolean(
        gateway.config.assistant.memory.enabled &&
        gateway.config.assistant.memory.qmd.enabled &&
        gateway.config.assistant.memory.qmd.applyToChat &&
        flags.memoryLifecycleAdminV1Enabled &&
        prefs?.memoryMode !== "off",
      );
    },
  });
}

export function createLearnedSkillChatForGateway(
  gateway: Pick<
    GatewayRouteCompositionPort,
    "storage" | "config" | "capabilitySystemService" | "chatAssistant" | "resolveApproval"
  >,
) {
  return new LearnedSkillChatService({
    storage: gateway.storage,
    rootDir: gateway.config.rootDir,
    candidateRoot: gateway.config.assistant.capabilities.candidateRoot,
    capabilities: gateway.capabilitySystemService,
    activation: gateway.chatAssistant.learnedSkills,
    resolveApproval: (approvalId, input) => gateway.resolveApproval(approvalId, input),
    deploymentProfile: () => gateway.config.assistant.deploymentProfile,
    onError: (candidateId, error) => logger.warn("A learned skill could not be read for Chat.", { candidateId, error }),
  });
}
