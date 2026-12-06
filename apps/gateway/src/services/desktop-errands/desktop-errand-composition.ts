import { existsSync } from "node:fs";
import type { GatewayBrowserErrandInputs } from "../browser-errands/browser-errand-composition.js";
import {
  createDesktopErrandApprovalGate,
  ERRAND_STOPPED_ACTOR_ID,
  type ErrandApprovalRuntime,
} from "../browser-errands/errand-approval-gate.js";
import { runErrandLoop } from "../browser-errands/errand-loop.js";
import { createErrandOriginDeps } from "../browser-errands/errand-origin.js";
import { createUtilityModelUsageAttribution } from "../utility-model-usage-attribution.js";
import { classifyDesktopErrandAction, unsupportedDesktopInput } from "./desktop-action-classifier.js";
import { DesktopErrandService, type DesktopErrandHostPort } from "./desktop-errand-service.js";

type DesktopInputs = Pick<
  GatewayBrowserErrandInputs,
  "config" | "storage" | "chatCompletions" | "uploadAttachment" | "subscribeRealtime" | "readDiscordPairings"
> & { approvals: ErrandApprovalRuntime };

export function createGatewayDesktopErrandService(inputs: DesktopInputs, host?: DesktopErrandHostPort) {
  const { config, storage, approvals, chatCompletions, uploadAttachment, subscribeRealtime } = inputs;
  const docker = process.env.container === "docker" || existsSync("/.dockerenv");
  const enabled = () => config.assistant.features.desktopErrandsV1Enabled === true;
  return new DesktopErrandService({
    host,
    environment: () => ({
      enabled: enabled(),
      platform: process.platform,
      docker,
      nativeHost: Boolean(host),
      profile: config.assistant.deploymentProfile,
    }),
    origin: createErrandOriginDeps(inputs),
    async runSurface({ scope, goal, surface, signal, runId }) {
      const { sessionId, turnId, workspaceId, toolRunId } = scope;
      const gate = createDesktopErrandApprovalGate({
        sessionId,
        turnId,
        workspaceId,
        toolRunId,
        runId,
        storage,
        approvals,
        signal,
        now: Date.now,
        realtime: { subscribeRealtime },
        attachments: { upload: uploadAttachment },
      });
      const outcome = await runErrandLoop(
        {
          surface,
          signal,
          now: Date.now,
          onProgress: () => undefined,
          callModel: (request) =>
            chatCompletions(
              request,
              createUtilityModelUsageAttribution({
                operationId: toolRunId,
                utilityKind: "desktop_errand",
                requestedProviderId: request.providerId,
                requestedModelId: request.model,
                lineage: { sessionId, turnId, workspaceId },
              }),
            ),
          inspectAction: async (action, declared, frameId) => {
            if (!enabled()) return { kind: "refuse", reason: "Desktop errands are disabled." };
            const unsupported = unsupportedDesktopInput(action);
            if (unsupported) return { kind: "refuse", reason: unsupported };
            const inspected =
              action.type === "wait" || action.type === "screenshot"
                ? undefined
                : await surface.inspect(action, frameId);
            return classifyDesktopErrandAction(action, inspected, declared);
          },
          requestApproval: async (input: Parameters<typeof gate.request>[0]) => {
            try {
              return await gate.request(input);
            } catch (error) {
              // The gate bounds the storage wait and keeps timed-out withdrawals eligible for cleanup.
              await gate.withdrawPending(ERRAND_STOPPED_ACTOR_ID).catch(() => undefined);
              throw error;
            }
          },
          afterDesktopDispatch: (...receipt: Parameters<typeof gate.recordDispatch>) =>
            gate.recordDispatch(...receipt).catch(() => gate.recordDispatch(...receipt)),
          waitForHandBack: () => surface.waitForHandBack(signal),
        },
        { goal },
      );
      // Screenshots and arbitrary app content never become part of the enclosing tool response.
      return { status: outcome.status, steps: outcome.steps };
    },
  });
}
