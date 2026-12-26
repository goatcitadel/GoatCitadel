import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { markMutationCommitted } from "../plugins/idempotency.js";
import { sendRouteError } from "./_error-handler.js";
import { withRouteAccess } from "./route-access.js";

const keyParamsSchema = z.object({ key: z.enum(["evidence_signing", "saved_requests"]) });

export const protectedKeysRoutes: FastifyPluginAsync = async (fastify) => {
  const operatorOnly = withRouteAccess(fastify, "operator");
  const { protectedKeys } = fastify.services;

  // Keys that saved data needs and that cannot be used. Empty when nothing is wrong.
  fastify.get("/api/v1/protected-keys/issues", operatorOnly, async (request, reply) => {
    try {
      return reply.send(await protectedKeys.list());
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  // Gives up what the missing key protected, so a new key can be created on next use.
  fastify.post("/api/v1/protected-keys/:key/start-over", operatorOnly, async (request, reply) => {
    const params = keyParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      const issues = await protectedKeys.startOver(params.data.key);
      await markMutationCommitted(request);
      return reply.send(issues);
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });
};
