import { AssistantReadinessService } from "./assistant-readiness-service.js";
import type { GatewayRouteCompositionPort } from "./gateway-route-composition-port.js";
import { resolveWorkspaceEmbeddingMode } from "./memory-embeddings-runtime.js";
export function createAssistantReadinessForGateway(
  gateway: Pick<
    GatewayRouteCompositionPort,
    "storage" | "config" | "readFeatureFlags" | "readSettingsRevision" | "chatAssistant"
  >,
) {
  // GatewayService assigns its config once and updates it in place, so one read here stays current.
  const config = gateway.config;
  return new AssistantReadinessService({
    setupReviewOwner: gateway.chatAssistant.setupPlans,
    readSession: async (sessionId) => {
      const storage = gateway.storage;
      const [meta, session, prefs, flags] = await Promise.all([
        storage.chatSessionMeta.get(sessionId),
        storage.sessions.getBySessionId(sessionId),
        storage.chatSessionPrefs.get(sessionId),
        gateway.readFeatureFlags(),
      ]);
      if (!meta) return undefined;
      // A route_local ward on this session's Citadel keeps its memory search on word match.
      const embeddingMode = await resolveWorkspaceEmbeddingMode(
        meta.workspaceId,
        { config, env: process.env },
        () => storage,
      );
      return {
        sessionId,
        workspaceId: meta.workspaceId,
        sessionIncarnationId: meta.lifecycleIntentId,
        active: meta.lifecycleStatus === "active",
        privateOperator: session.kind === "dm" && meta.origin === "operator",
        memoryMode: prefs?.memoryMode ?? "auto",
        configRevision: gateway.readSettingsRevision(),
        memoryEnabled: config.assistant.memory.enabled,
        flags: { ...flags },
        learnedSkillsSwitchOn:
          flags.learnedSkillsAutoActivateV1Enabled === true &&
          flags.autonomyV1Disabled !== true &&
          config.assistant.deploymentProfile !== "remote_hardened",
        memoryMatchMode: embeddingMode.matchMode,
      };
    },
    readLearningReadiness: (input) => gateway.chatAssistant.readLearningReadiness(input),
    readFollowThroughReadiness: async () => {
      const flags = await gateway.readFeatureFlags();
      if (flags.autonomyV1Disabled)
        return {
          followUp: { state: "blocked", reasonCode: "autonomy_disabled" },
          scheduledWork: { state: "blocked", reasonCode: "autonomy_disabled" },
        };
      if (!flags.durableKernelV1Enabled)
        return {
          followUp: { state: "disabled", reasonCode: "durable_execution_disabled" },
          scheduledWork: { state: "disabled", reasonCode: "durable_execution_disabled" },
        };
      // Capability readiness does not enroll a session or claim a job is scheduled.
      return {
        followUp: flags.commitmentScheduledTurnsV1Enabled
          ? { state: "ready", reasonCode: "accepted_commitments_only" }
          : { state: "disabled", reasonCode: "commitment_scheduling_disabled" },
        scheduledWork: flags.scheduledChatTurnsV1Enabled
          ? { state: "ready", reasonCode: "explicit_schedule_required" }
          : { state: "disabled", reasonCode: "scheduled_chat_disabled" },
      };
    },
  });
}
