import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { FeatureDisabledError, TRIGGER_FIELD_PATH_PATTERN, isGoatError } from "@goatcitadel/contracts";
import { z } from "zod";
import { markMutationCommitted } from "../plugins/idempotency.js";
import { TriggerManagementError, type TriggerManagementService } from "../services/trigger-management-service.js";
import { triggerFailureDiagnostic } from "../services/trigger-failure-diagnostic.js";
import { sendRouteError } from "./_error-handler.js";

const triggersPath = "/api/v1/workspaces/:workspaceId/triggers";
const config = { config: { goatcitadelRouteAccessClass: "operator" } } as const;
const workspace = z.object({ workspaceId: z.string().trim().min(1).max(200) });
const scopedTrigger = workspace.extend({ triggerId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u) });
const revision = z.object({ revision: z.number().int().positive() }).strict();
const searches = z.object({
  triggerSearch: z.string().trim().max(120).optional(),
  jobSearch: z.string().trim().max(120).optional(),
});
const testAttemptKey = z
  .string()
  .min(1)
  .max(256)
  .refine((key) => key.trim().length > 0);
const connectionId = z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/u);
const connectionRevision = z.string().regex(/^[a-f0-9]{64}$/u);
const create = z
  .object({
    kind: z.enum(["webhook", "gmail"]),
    jobId: z.string().min(1).max(200),
    expectedJobRevision: z.number().int().positive(),
    dailyRunCap: z.number().int().min(1).max(10_000),
    includeFields: z.array(z.string().regex(TRIGGER_FIELD_PATH_PATTERN).max(200)).max(20).optional(),
    gmail: z
      .object({
        connectionId,
        expectedConnectionRevision: connectionRevision,
        labelId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
        includeFullContent: z.boolean(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((input, context) => {
    if ((input.kind === "gmail") !== Boolean(input.gmail)) {
      context.addIssue({ code: "custom", message: "Gmail triggers need a saved connection and a label." });
    }
  });

export const triggerManagementRoutes: FastifyPluginAsync<{
  service: TriggerManagementService;
  enabled: () => Promise<boolean>;
}> = async (fastify, { service, enabled }) => {
  fastify.addHook("preHandler", async (request, reply) => {
    if (!(await enabled()))
      return sendRouteError(reply, new FeatureDisabledError("inboundTriggersV1Enabled"), request.log);
  });
  fastify.get(triggersPath, config, async (request, reply) => {
    return await withScope(request, reply, async (scope) => {
      const filters = searches.safeParse(request.query);
      if (!filters.success) return reply.code(400).send({ error: "Check the trigger or job search." });
      return await service.list(scope, filters.data);
    });
  });
  fastify.post(triggersPath, config, async (request, reply) => {
    return await withScope(request, reply, async (scope) => {
      const input = create.safeParse(request.body);
      if (!input.success)
        return reply.code(400).send({ error: "Check the trigger source, job, cap and payload fields." });
      const result = await service.create(scope, input.data);
      reply.header("cache-control", "no-store").code(201);
      await recordCommittedMutation(request);
      return result;
    });
  });
  fastify.patch(triggersPath + "/:triggerId", config, async (request, reply) => {
    return await withTrigger(
      request,
      reply,
      revision.extend({ enabled: z.boolean() }),
      async (scope, id, input) => await service.setEnabled(scope, id, input.revision, input.enabled),
    );
  });
  fastify.post(triggersPath + "/:triggerId/rotate", config, async (request, reply) => {
    reply.header("cache-control", "no-store");
    return await withTrigger(
      request,
      reply,
      revision,
      async (scope, id, input) => await service.rotate(scope, id, input.revision),
    );
  });
  fastify.post(triggersPath + "/:triggerId/rebind", config, async (request, reply) => {
    return await withTrigger(
      request,
      reply,
      revision.extend({ connectionId, expectedConnectionRevision: connectionRevision }),
      async (scope, id, input) => await service.rebindGmail(scope, id, input),
    );
  });
  fastify.get(triggersPath + "/:triggerId/test-receipt", config, async (request, reply) => {
    reply.header("cache-control", "no-store");
    return await withScope(request, reply, async (scope) => {
      const params = scopedTrigger.safeParse(request.params);
      const key = testAttemptKey.safeParse(request.headers["x-idempotency-key"]);
      if (!params.success || !key.success)
        return reply.code(400).send({ error: "A trigger and test attempt key are required." });
      return await service.readTestReceipt(scope, params.data.triggerId, key.data);
    });
  });
  fastify.post(triggersPath + "/:triggerId/test", config, async (request, reply) => {
    if (!testAttemptKey.safeParse(request.idempotencyKey).success) {
      return reply.code(400).send({ error: "A valid Idempotency-Key is required for a trigger test." });
    }
    return await withTrigger(
      request,
      reply,
      revision,
      async (scope, id, input) => await service.test(scope, id, input.revision, request.idempotencyKey),
    );
  });
};

type Scope = { workspaceId: string; actorId: string };

async function withScope(request: FastifyRequest, reply: FastifyReply, run: (scope: Scope) => Promise<unknown>) {
  const params = workspace.safeParse(request.params);
  if (!params.success) return reply.code(400).send({ error: "A workspace is required." });
  if (!request.authActorId) return reply.code(403).send({ error: "Operator authority is required." });
  try {
    return await run({ workspaceId: params.data.workspaceId, actorId: request.authActorId });
  } catch (error) {
    if (error instanceof TriggerManagementError) {
      return reply.code(error.status).send({ error: error.message, code: error.code });
    }
    if (isGoatError(error)) return sendRouteError(reply, error, request.log);
    request.log.warn({ failure: triggerFailureDiagnostic(error) }, "Trigger management operation unavailable");
    return reply.code(503).send({ error: "Trigger management is unavailable. Refresh before retrying." });
  }
}

async function withTrigger<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  schema: z.ZodType<T>,
  run: (scope: Scope, triggerId: string, input: T) => Promise<unknown>,
) {
  return await withScope(request, reply, async (scope) => {
    const params = scopedTrigger.safeParse(request.params);
    const input = schema.safeParse(request.body);
    if (!params.success || !input.success)
      return reply.code(400).send({ error: "A trigger and its current revision are required." });
    const result = await run(scope, params.data.triggerId, input.data);
    await recordCommittedMutation(request);
    return result;
  });
}

async function recordCommittedMutation(request: FastifyRequest) {
  try {
    await markMutationCommitted(request);
  } catch (error) {
    // The owner has already committed. Keep the response and let onResponse settle the claim.
    request.log.warn(
      { failure: triggerFailureDiagnostic(error) },
      "Trigger mutation committed before claim finalization",
    );
  }
}
