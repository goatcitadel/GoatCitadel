import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { TRIGGER_FIRE_PATH, type TriggerWebhookService } from "../services/trigger-webhook-service.js";
import {
  createAcceptedWebhookRateLimit,
  enforceAcceptedWebhookRateLimit,
  WebhookSignatureFailureThrottle,
} from "../services/webhook-rate-limit.js";
import { createWebhookRouteOptions } from "./integration-webhooks-shared.js";
import { triggerFailureDiagnostic } from "../services/trigger-failure-diagnostic.js";
import { readHeaderValue, validateWebhookHostHeader } from "./webhook-handler-factory.js";

type TriggerWebhookRoutesOptions = {
  service: TriggerWebhookService;
  now?: () => number;
  enabled: () => Promise<boolean>;
};
const TERMINAL_AUTH_REJECTION = { error: "Invalid webhook authentication" };
const TRIGGER_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u;
const EVENT_ID = /^[\x21-\x2b\x2d-\x7e]{1,200}$/u;
const JSON_MEDIA_TYPE = /^application\/(?:json|[^;\s]+\+json)(?:\s*;|$)/iu;

export const triggerWebhookRoutes: FastifyPluginAsync<TriggerWebhookRoutesOptions> = async (
  fastify,
  { service, enabled, now = Date.now },
) => {
  const ingress = createWebhookRouteOptions();
  const failureThrottle = new WebhookSignatureFailureThrottle();
  const acceptedLimits = new WeakMap<FastifyRequest, number>();
  const acceptedRateLimit = createAcceptedWebhookRateLimit(
    fastify,
    "trigger",
    (request) => acceptedLimits.get(request) ?? 1,
  );

  // Encapsulation keeps signed bytes opaque to the Gateway's global JSON parser.
  fastify.removeAllContentTypeParsers();
  fastify.addContentTypeParser("*", { parseAs: "buffer" }, (_request, bytes, done) => done(null, bytes));
  fastify.post<{ Params: { triggerId: string }; Body: Buffer | undefined }>(
    TRIGGER_FIRE_PATH,
    {
      ...ingress,
      config: {
        goatcitadelRouteAccessClass: "webhook",
        rateLimit: { ...ingress.config.rateLimit, allowList: [], skipOnError: false },
      },
      onRequest: async (request, reply) => {
        if (!(await enabled())) return reply.code(404).send({ error: "Webhook unavailable" });
        // The fire URL carries no query parameters or URL credentials.
        if (request.url.includes("?"))
          return reply.code(400).send({ error: "Webhook query parameters are not allowed" });
        const hostError = validateWebhookHostHeader(request);
        if (hostError) return reply.code(400).send({ error: hostError });
        const retryAfter = failureThrottle.retryAfter(request.ip, now());
        if (retryAfter) return sendThrottled(reply, retryAfter);
      },
    },
    async (request, reply) => {
      const { triggerId } = request.params;
      const eventId = readHeaderValue(request.headers["x-goatcitadel-event-id"]);
      if (!TRIGGER_ID.test(triggerId) || !eventId || !EVENT_ID.test(eventId)) {
        return reply.code(400).send({ error: "A valid trigger ID and X-GoatCitadel-Event-Id are required" });
      }
      const rawBody = request.body ?? Buffer.alloc(0);
      const nowMs = now();
      try {
        const trigger = await service.verify({
          triggerId,
          eventId,
          rawBody,
          nowMs,
          timestamp: readHeaderValue(request.headers["x-goatcitadel-timestamp"]),
          signature: readHeaderValue(request.headers["x-goatcitadel-signature"]),
        });
        if (!trigger) {
          failureThrottle.recordFailure(request.ip, nowMs);
          return reply.code(401).send(TERMINAL_AUTH_REJECTION);
        }
        acceptedLimits.set(request, trigger.maxPerMinute);
        if (await enforceAcceptedWebhookRateLimit(acceptedRateLimit, request, reply)) return reply;

        const contentType = readHeaderValue(request.headers["content-type"]);
        let payload: unknown = { text: rawBody.toString("utf8") };
        if (contentType && JSON_MEDIA_TYPE.test(contentType)) {
          try {
            payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
          } catch {
            return reply.code(400).send({ error: "Invalid JSON webhook body" });
          }
        }
        const result = await service.record(trigger, eventId, payload, nowMs);
        if (result.outcome === "not_found") return reply.code(401).send(TERMINAL_AUTH_REJECTION);
        const outcome = result.outcome === "duplicate" ? "duplicate" : result.delivery.outcome;
        return reply
          .code(outcome === "duplicate" ? 200 : outcome === "accepted" ? 202 : 409)
          .send({ outcome, deliveryId: result.delivery.deliveryId });
      } catch (error) {
        request.log.warn(triggerFailureDiagnostic(error), "Trigger webhook admission unavailable");
        return reply.code(503).send({ error: "Webhook admission is unavailable" });
      }
    },
  );
};

function sendThrottled(reply: FastifyReply, retryAfter: number) {
  return reply
    .header("retry-after", retryAfter)
    .code(429)
    .send({ error: "Webhook authentication rate limit exceeded" });
}
