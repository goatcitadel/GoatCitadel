import type { VideoGenerationProviderId } from "@goatcitadel/contracts";
import type { ToolPolicyEngine } from "@goatcitadel/policy-engine";
import type { AsyncStorage } from "@goatcitadel/storage";
import type { GatewayRouteCompositionPort } from "../gateway-route-composition-port.js";
import { createVideoGenerationGovernance, type VideoGenerationSettings } from "./video-generation-governance.js";
import {
  approveVideoFollowUps,
  findVideoPreapprovalGrant,
  projectVideoPreapprovalGrantUses,
  readVideoPreapprovalTerms,
  resolveVideoPreapprovalScope,
} from "./video-generation-preapproval.js";

export function createGatewayVideoGovernance({
  storage,
  settings,
  providerReady,
  enabled,
  remoteHardened,
  inspectAccess,
}: {
  storage: Pick<
    AsyncStorage,
    | "approvals"
    | "chatTurnTraces"
    | "chatMessages"
    | "chatSessionMeta"
    | "toolGrants"
    | "systemSettings"
    | "durableRuns"
  >;
  settings(): VideoGenerationSettings | undefined;
  providerReady(id: VideoGenerationProviderId): boolean;
  enabled(): Promise<boolean>;
  remoteHardened(): boolean;
  inspectAccess: ToolPolicyEngine["inspectAccess"];
}) {
  return createVideoGenerationGovernance({
    settings,
    providerReady,
    enabled,
    getApproval: (id) => storage.approvals.get(id),
    preapproval: {
      resolveScope: (request) => resolveVideoPreapprovalScope(storage, request, remoteHardened()),
      canOffer: async (request) => {
        const access = await inspectAccess(request);
        return access.allowed && !access.requiresApproval && !access.wardEffect;
      },
      listActive: (sessionId) => storage.toolGrants.listActive("session", sessionId),
      getGrant: (id) => findVideoPreapprovalGrant(storage, id),
      getTerms: (grants) => readVideoPreapprovalTerms(storage, grants),
      getRuns: (ids) => storage.durableRuns.getRunsByIds(ids),
      hasSubmitted: async (id) =>
        Boolean(await storage.durableRuns.getLatestCheckpointByKind(id, "video_operation_submitted")),
      canDispatch: async (run, payload, actorId) => {
        if (remoteHardened()) return false;
        const session = await storage.chatSessionMeta.get(payload.sessionId);
        if (session?.workspaceId !== payload.workspaceId || session.lifecycleStatus !== "active") return false;
        const subject = run.metadata?.videoPreapprovalSubject;
        if (
          typeof subject !== "object" ||
          !subject ||
          !("agentId" in subject) ||
          typeof subject.agentId !== "string" ||
          !("actorId" in subject) ||
          subject.actorId !== actorId
        )
          return false;
        const access = await inspectAccess({
          toolName: "video.generate",
          agentId: subject.agentId,
          sessionId: payload.sessionId,
          workspaceId: payload.workspaceId,
          surface: "chat",
          citadelId: "citadelId" in subject && typeof subject.citadelId === "string" ? subject.citadelId : undefined,
          permissionProfileId:
            "permissionProfileId" in subject && typeof subject.permissionProfileId === "string"
              ? subject.permissionProfileId
              : undefined,
          args: {
            action: "start",
            prompt: payload.prompt,
            durationSeconds: payload.durationSeconds,
            aspectRatio: payload.aspectRatio,
          },
          trustLevel: "trusted_operator",
          policyContext: {
            surface: "chat",
            authActorId: actorId,
            workspaceId: payload.workspaceId,
            sessionId: payload.sessionId,
          },
        });
        return access.allowed && !access.requiresApproval && !access.wardEffect;
      },
    },
  });
}

export function createVideoApprovalRoute(
  gateway: Pick<
    GatewayRouteCompositionPort,
    "requireFeatureEnabled" | "storage" | "config" | "policyEngine" | "approvalRuntime"
  >,
) {
  return async (input: { sessionId: string; approvalId: string; actorId: string; requestHash: string }) => {
    await gateway.requireFeatureEnabled("chatVideoGenerationV1Enabled");
    return approveVideoFollowUps(
      {
        storage: gateway.storage,
        resolveScope: async (request) => {
          const scope = await resolveVideoPreapprovalScope(
            gateway.storage,
            request,
            gateway.config.assistant.deploymentProfile === "remote_hardened",
          );
          if (!scope) return undefined;
          const access = await gateway.policyEngine.inspectAccess(request);
          return access.allowed && !access.requiresApproval && !access.wardEffect ? scope : undefined;
        },
        approveOnce: async (sessionId, approvalId, actorId) => {
          await gateway.approvalRuntime.resolveChatToolApproval(sessionId, approvalId, "approve", {
            allowScope: "once",
            resolvedBy: actorId,
          });
        },
      },
      input,
    );
  };
}

export function createVideoAwareToolGrantReader(
  gateway: Pick<GatewayRouteCompositionPort, "storage" | "approvalRuntime">,
) {
  return async (...args: Parameters<GatewayRouteCompositionPort["approvalRuntime"]["listToolGrants"]>) =>
    projectVideoPreapprovalGrantUses(gateway.storage, await gateway.approvalRuntime.listToolGrants(...args));
}
