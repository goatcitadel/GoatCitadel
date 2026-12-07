import type { TriggerDeliveryAcceptor } from "./trigger-dispatch-service.js";
import type { TriggerRecord } from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import type { FastifyRequest } from "fastify";
import { verifyGenericChannelInboundSignature } from "./generic-channel-webhook.js";

export const TRIGGER_FIRE_PATH = "/api/v1/triggers/:triggerId/fire";
export const TRIGGER_SECRET_PREFIX = "keychain:goatcitadel:trigger:";
const KEY_ID = /^[a-zA-Z0-9_-]{1,128}$/u;

export function isTriggerFireRequest(request: Pick<FastifyRequest, "method" | "routeOptions">): boolean {
  return request.method === "POST" && request.routeOptions.url === TRIGGER_FIRE_PATH;
}

type SignedTriggerInput = {
  triggerId: string;
  eventId: string;
  timestamp?: string;
  signature?: string;
  rawBody: Buffer;
  nowMs: number;
};

export type TriggerWebhookService = ReturnType<typeof createTriggerWebhookService>;

type TriggerWebhookDependencies = {
  storage: { triggers: Pick<AsyncStorage["triggers"], "getEnabledWebhookById"> };
  secretStore: { getSecretAsync(account: string): Promise<string | undefined> };
};

export function createTriggerWebhookService(deps: TriggerWebhookDependencies, accept: TriggerDeliveryAcceptor) {
  const { triggers } = deps.storage;
  return {
    async verify(input: SignedTriggerInput): Promise<TriggerRecord | undefined> {
      if (!input.timestamp || !input.signature) return undefined;
      const trigger = await triggers.getEnabledWebhookById(input.triggerId);
      const account = trigger && triggerSecretAccount(trigger);
      if (!account) return undefined;
      const secret = await deps.secretStore.getSecretAsync(account);
      if (!secret) return undefined;
      // Bind the delivery key and target to the same HMAC as the original body.
      // The signing bytes are v1:<timestamp>:<JSON [triggerId,eventId]>\n<raw body>.
      const rawBody = Buffer.concat([
        Buffer.from(JSON.stringify([input.triggerId, input.eventId]) + "\n", "utf8"),
        input.rawBody,
      ]);
      return verifyGenericChannelInboundSignature({ ...input, rawBody, secret }) ? trigger : undefined;
    },
    record: accept,
  };
}

export function triggerSecretAccount(trigger: TriggerRecord): string | undefined {
  const ref = trigger.secretRef;
  if (!ref?.startsWith(TRIGGER_SECRET_PREFIX)) return undefined;
  const suffix = ref.slice(TRIGGER_SECRET_PREFIX.length);
  const ownerPrefix = `${trigger.triggerId}:`;
  if (
    suffix === trigger.triggerId ||
    (suffix.startsWith(ownerPrefix) && KEY_ID.test(suffix.slice(ownerPrefix.length)))
  ) {
    return `trigger:${suffix}`;
  }
  return undefined;
}
