import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { HOOK_TRIGGER_VALUES, SECRET_REDACTION_MARKER, isGoatError, type HookTrigger } from "@goatcitadel/contracts";
import {
  projectHookRecordForPublicResponse,
  projectHookRecordsForPublicResponse,
  projectHookRunsForPublicResponse,
} from "../services/hooks-public-projection.js";
import { markMutationCommitted, markMutationCommittedFromError } from "../plugins/idempotency.js";
import { sendRouteError } from "./_error-handler.js";
import { sendPluginOwnedRefusal } from "./_plugin-owned-refusal.js";

const workspaceParamsSchema = z.object({
  workspaceId: z.string().min(1),
});

const hookParamsSchema = workspaceParamsSchema.extend({
  hookId: z.string().min(1),
});

const hookRunParamsSchema = workspaceParamsSchema.extend({
  runId: z.string().min(1),
});

const listRunsQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(500).default(200),
});

const hookWebhookSchema = z.object({
  url: z.string().url(),
  /** Raw write-only input; the service replaces it with an opaque keychain reference. */
  secret: z.string().min(1).optional(),
  secretRef: z.string().min(1).optional(),
});

const managedPackageActionSchema = z.object({
  type: z.literal("managed_package"),
  managedPackage: z.object({ packageId: z.string().min(1), manifestHash: z.string().min(16) }),
});

const hookActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("webhook"), webhook: hookWebhookSchema }),
  managedPackageActionSchema,
]);

/** Every answer hides the saved address behind the marker, so an edit that sends the marker back keeps that address. */
const hookActionUpdateSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("webhook"),
    webhook: hookWebhookSchema.extend({
      url: z.union([z.literal(SECRET_REDACTION_MARKER), hookWebhookSchema.shape.url]),
    }),
  }),
  managedPackageActionSchema,
]);

const createHookSchema = z.object({
  label: z.string().min(1),
  trigger: z.enum(HOOK_TRIGGER_VALUES as unknown as [HookTrigger, ...HookTrigger[]]),
  mode: z.enum(["observe", "mutate", "intercept"]),
  enabled: z.boolean().optional(),
  priority: z.number().int().optional(),
  timeoutMs: z.number().int().positive().optional(),
  failPolicy: z.enum(["open", "closed"]).optional(),
  dataScope: z.enum(["metadata", "content"]).optional(),
  action: hookActionSchema,
});

const updateHookSchema = z.object({
  label: z.string().min(1).optional(),
  enabled: z.boolean().optional(),
  priority: z.number().int().optional(),
  timeoutMs: z.number().int().positive().optional(),
  failPolicy: z.enum(["open", "closed"]).optional(),
  dataScope: z.enum(["metadata", "content"]).optional(),
  action: hookActionUpdateSchema.optional(),
});

/**
 * Answers when saving a hook ended in an error. A refusal is a 400 with its reason. Any other error may have come after
 * the save, whose audit line is written last, so it is a server error: a 400 says that nothing was saved.
 */
async function sendHookSaveError(request: FastifyRequest, reply: FastifyReply, error: unknown): Promise<FastifyReply> {
  await markMutationCommittedFromError(request, error);
  if (isGoatError(error) && error.httpStatus < 500) return reply.code(400).send({ error: error.message });
  return sendRouteError(reply, error, request.log);
}

export const hooksRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get("/api/v1/workspaces/:workspaceId/hooks", async (request, reply) => {
    const params = workspaceParamsSchema.safeParse(request.params);
    const query = listRunsQuerySchema.safeParse(request.query ?? {});
    if (!params.success || !query.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          query: query.success ? undefined : query.error.flatten(),
        },
      });
    }
    return reply.send({
      items: projectHookRecordsForPublicResponse(
        await fastify.services.hooks.listWorkspaceHooks(params.data.workspaceId, query.data.limit),
      ),
    });
  });

  fastify.get("/api/v1/workspaces/:workspaceId/hooks/runs", async (request, reply) => {
    const params = workspaceParamsSchema.safeParse(request.params);
    const query = listRunsQuerySchema.safeParse(request.query ?? {});
    if (!params.success || !query.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          query: query.success ? undefined : query.error.flatten(),
        },
      });
    }
    return reply.send({
      items: projectHookRunsForPublicResponse(
        await fastify.services.hooks.listWorkspaceHookRuns(params.data.workspaceId, query.data.limit),
      ),
    });
  });

  fastify.post("/api/v1/workspaces/:workspaceId/hooks", async (request, reply) => {
    const params = workspaceParamsSchema.safeParse(request.params);
    const body = createHookSchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      const created = await fastify.services.hooks.createWorkspaceHook({
        ...body.data,
        workspaceId: params.data.workspaceId,
      });
      await markMutationCommitted(request);
      return reply.code(201).send(projectHookRecordForPublicResponse(created));
    } catch (error) {
      return await sendHookSaveError(request, reply, error);
    }
  });

  fastify.patch("/api/v1/workspaces/:workspaceId/hooks/:hookId", async (request, reply) => {
    const params = hookParamsSchema.safeParse(request.params);
    const body = updateHookSchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      const updated = await fastify.services.hooks.updateWorkspaceHook(
        params.data.workspaceId,
        params.data.hookId,
        body.data,
      );
      await markMutationCommitted(request);
      return reply.send(projectHookRecordForPublicResponse(updated));
    } catch (error) {
      // A hook a plugin added only switches on and off here: any other edit is a 409 naming the plugin.
      return (
        (await sendPluginOwnedRefusal(fastify, reply, error, request.log)) ??
        (await sendHookSaveError(request, reply, error))
      );
    }
  });

  fastify.delete("/api/v1/workspaces/:workspaceId/hooks/:hookId", async (request, reply) => {
    const params = hookParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send({
        deleted: await fastify.services.hooks.deleteWorkspaceHook(params.data.workspaceId, params.data.hookId),
      });
    } catch (error) {
      // Only uninstalling its plugin removes a plugin's hook; anything else fails as it did before.
      const refused = await sendPluginOwnedRefusal(fastify, reply, error, request.log);
      if (refused) return refused;
      throw error;
    }
  });

  fastify.post("/api/v1/workspaces/:workspaceId/hooks/:hookId/test", async (request, reply) => {
    const params = hookParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: params.error.flatten() });
    try {
      return reply
        .code(202)
        .send(
          projectHookRunsForPublicResponse([
            await fastify.services.hooks.testWorkspaceHook(params.data.workspaceId, params.data.hookId),
          ])[0],
        );
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/workspaces/:workspaceId/hooks/runs/:runId/redrive", async (request, reply) => {
    const params = hookRunParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: params.error.flatten() });
    try {
      return reply
        .code(202)
        .send(
          projectHookRunsForPublicResponse([
            await fastify.services.hooks.redriveWorkspaceHookRun(params.data.workspaceId, params.data.runId),
          ])[0],
        );
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });
};
