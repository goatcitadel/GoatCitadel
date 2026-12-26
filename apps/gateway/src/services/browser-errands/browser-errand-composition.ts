import { env } from "../../env.js";
import path from "node:path";
import { ConflictError, ServiceUnavailableError } from "@goatcitadel/contracts";
import type {
  ChannelSendInput,
  ChatAttachmentRecord,
  ChatCompletionRequest,
  ChatCompletionResponse,
  DiscordPairingRecord,
  ModelUsageAttributionContext,
  RealtimeEvent,
  ToolInvokeRequest,
  ToolInvokeResult,
} from "@goatcitadel/contracts";
import { hasGatewayErrandEgress, launchErrandBrowser } from "@goatcitadel/policy-engine";
import type { AsyncStorage } from "@goatcitadel/storage";
import type { GatewayRuntimeConfig } from "../../config.js";
import type { ChatAttachmentUploadInput } from "../chat-attachment-service.js";
import { CODEX_SIGN_IN_UNREADABLE } from "../openai-codex-oauth-service.js";
import { createUtilityModelUsageAttribution } from "../utility-model-usage-attribution.js";
import { researchCheckpoints } from "./errand-checkpoint.js";
import { BrowserErrandService, type BrowserErrandServiceDeps } from "./browser-errand-service.js";
import type { ErrandApprovalRuntime } from "./errand-approval-gate.js";
import { createErrandPressGuard } from "./errand-approval-press-guard.js";
import {
  createErrandAwaitsAnswer,
  createErrandReplyHandler,
  type ErrandChannelReplies,
  type ErrandReplyHandlerOptions,
} from "./errand-channel-replies.js";
import { createGatewayErrandButtonClearer, type ClearChannelMessageButtons } from "./errand-approval-buttons.js";
import { createGatewayErrandChannelNotices } from "./errand-channel-notices-gateway.js";
import { createErrandOriginDeps } from "./errand-origin.js";
import { createGatewayErrandEscalation, type ErrandEscalationSources } from "./errand-escalation-gateway.js";
import { createErrandWebSearch } from "./errand-web-search.js";

export const BROWSER_ERRAND_UTILITY_KIND = "browser_errand";

/** Check before approval and again on execution without changing the approved request. */
export async function checkProvider(
  request: ToolInvokeRequest,
  provider: {
    getOpenAICodexOAuthStatus(): { connected: boolean; available?: boolean };
    withPublicCodexStatusSnapshot<T>(read: () => T | Promise<T>): Promise<T>;
  },
): Promise<ToolInvokeRequest> {
  if (request.toolName !== "browser.errand") return request;
  const status = await provider.withPublicCodexStatusSnapshot(() => provider.getOpenAICodexOAuthStatus());
  if (status.available === false) {
    throw new ServiceUnavailableError(CODEX_SIGN_IN_UNREADABLE);
  }
  if (!status.connected) {
    throw new ConflictError({
      message:
        "Browser Errands requires a ChatGPT connection. Connect ChatGPT (Codex) in Settings > Models before starting an errand.",
    });
  }
  return request;
}

export interface GatewayBrowserErrandInputs {
  config: GatewayRuntimeConfig;
  storage: AsyncStorage;
  /** Also issues the remote-action token an errand approval is sent to a channel conversation with. */
  approvals: ErrandApprovalRuntime & ErrandEscalationSources["approvals"];
  isEnabled(): Promise<boolean>;
  chatCompletions(
    request: ChatCompletionRequest,
    attribution: ModelUsageAttributionContext,
  ): Promise<ChatCompletionResponse>;
  uploadAttachment(input: ChatAttachmentUploadInput): Promise<ChatAttachmentRecord>;
  subscribeRealtime(listener: (event: RealtimeEvent) => void): () => void;
  /** The Gateway's Discord pairing records, for the owner rule on Discord connections. */
  readDiscordPairings(): Promise<DiscordPairingRecord[]>;
  /** Sends a channel message as GoatCitadel's own delivery. */
  sendChannelMessage(input: ChannelSendInput & { idempotencyKey?: string }): Promise<unknown>;
  /** Removes the Approve / Deny buttons from one sent channel message. */
  clearChannelMessageButtons: ClearChannelMessageButtons;
  /** The Gateway's governed tool invocation; errands run `browser.search` through it for their research. */
  invokeTool?(request: ToolInvokeRequest): Promise<ToolInvokeResult>;
}

/** Where the errand browser keeps its own logins, apart from the operator's everyday Chrome. */
export function browserErrandProfileDir(config: Pick<GatewayRuntimeConfig, "rootDir" | "assistant">): string {
  return path.join(path.resolve(config.rootDir, config.assistant.dataDir), "browser-errands", "profile");
}

/** Builds the Gateway's errand service from live Gateway pieces; GatewayService only wires the result. */
export function createGatewayBrowserErrandService(inputs: GatewayBrowserErrandInputs): BrowserErrandService {
  const { config, storage, approvals, sendChannelMessage, invokeTool } = inputs;
  const origin = createErrandOriginDeps(inputs);
  // Read only once an approval escalates, after the service below exists.
  const escalate = createGatewayErrandEscalation(inputs, () => errandService);
  const deps: BrowserErrandServiceDeps = {
    readAvailability: async () => {
      if (!(await inputs.isEnabled())) return "disabled";
      return config.assistant.deploymentProfile === "remote_hardened" ? "remote_hardened" : "available";
    },
    hasGatewayEgress: hasGatewayErrandEgress,
    origin,
    ...(invokeTool ? { searchWeb: createErrandWebSearch(invokeTool) } : {}),
    // APPROVE / DENY / STOP replies: the service's own deliveries, the owner rule, the approval runtime, a plain send.
    channelReplies: (service): ErrandChannelReplies => {
      const pendingDeliveryFor: ErrandReplyHandlerOptions["pendingDeliveryFor"] = (connectionId, target, sentAt) =>
        service.pendingDeliveryFor(connectionId, target, sentAt);
      return {
        handle: createErrandReplyHandler({
          pendingDeliveryFor,
          assertOwner: createErrandPressGuard(origin),
          resolveApproval: (approvalId, decision, resolvedBy) =>
            approvals.resolveApproval(approvalId, { decision, resolvedBy }),
          stopErrand: (errandId, actorId) => service.stop(errandId, actorId),
        }),
        awaitsAnswer: createErrandAwaitsAnswer(pendingDeliveryFor),
        // The answer is fixed copy, sent without the channel's markup parsing.
        send: async (input) => void (await sendChannelMessage({ ...input, plainText: true })),
        notices: createGatewayErrandChannelNotices(inputs),
        clearButtons: createGatewayErrandButtonClearer(inputs),
      };
    },
    launchBrowser: (signal) =>
      launchErrandBrowser({
        profileDir: browserErrandProfileDir(config),
        channel: "chrome",
        // Errands browse the public web like Chat's full-web mode; private and LAN addresses stay blocked.
        networkAllowlist: ["*"],
        blockedHosts: [env.GATEWAY_HOST],
        signal,
      }),
    callModel: (request, lineage) =>
      inputs.chatCompletions(
        request,
        createUtilityModelUsageAttribution({
          operationId: lineage.errandId,
          utilityKind: BROWSER_ERRAND_UTILITY_KIND,
          ...(request.providerId ? { requestedProviderId: request.providerId } : {}),
          ...(request.model ? { requestedModelId: request.model } : {}),
          lineage: {
            sessionId: lineage.sessionId,
            turnId: lineage.turnId,
            ...(lineage.workspaceId ? { workspaceId: lineage.workspaceId } : {}),
          },
        }),
      ),
    gate: {
      approvals,
      escalate,
      storage,
      realtime: { subscribeRealtime: (listener) => inputs.subscribeRealtime(listener) },
      attachments: {
        // The record's sha256 is computed from exactly these bytes as they are stored.
        upload: async (input) => {
          const record = await inputs.uploadAttachment(input);
          return { attachmentId: record.attachmentId, sha256: record.sha256 };
        },
      },
    },
  };
  const errandService = new BrowserErrandService(deps, researchCheckpoints(storage), (entry) =>
    storage.audit.append("approvals", { event: "browser_errand_remote_input", ...entry }),
  );
  return errandService;
}
