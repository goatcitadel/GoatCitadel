import type { FastifyPluginAsync } from "fastify";
import { AgentActivityQuerySchema, AgentRunRatingInputSchema } from "@goatcitadel/contracts";
import { z } from "zod";
import { markMutationCommitted } from "../plugins/idempotency.js";
import { sendRouteError } from "./_error-handler.js";

// The Gateway refuses a colon in an address, so the two parts of a run's ID are sent apart.
const paramsSchema = z
  .object({ kind: z.enum(["turn", "step"]), id: z.string().trim().min(1).max(300) })
  .transform(({ kind, id }) => `${kind}:${id}`);

const querySchema = AgentActivityQuerySchema.pick({ workspaceId: true });

export const agentActivityRoutes: FastifyPluginAsync = async (fastify) => {
  const activity = () => fastify.services.agents.activity;

  fastify.get("/api/v1/agent-activity", async (request, reply) => {
    const query = AgentActivityQuerySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: query.error.flatten() });
    try {
      return reply.send(await activity().list(query.data));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get("/api/v1/agent-activity/:kind/:id", async (request, reply) => {
    const params = paramsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: params.error.flatten() });
    const query = querySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: query.error.flatten() });
    try {
      return reply.send(await activity().get(query.data.workspaceId, params.data));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.put("/api/v1/agent-activity/:kind/:id/rating", async (request, reply) => {
    const params = paramsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: params.error.flatten() });
    const query = querySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: query.error.flatten() });
    const body = AgentRunRatingInputSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
    try {
      // Who rated comes from the sign-in, never from the request.
      const actorId = request.authActorSource === "none" ? undefined : request.authActorId?.trim() || undefined;
      const committed = () => markMutationCommitted(request);
      return reply.send(await activity().rate(query.data.workspaceId, params.data, body.data, actorId, committed));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });
};
