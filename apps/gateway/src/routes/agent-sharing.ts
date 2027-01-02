import type { FastifyPluginAsync } from "fastify";
import { AgentDraftInputSchema, AgentFileReviewInputSchema } from "@goatcitadel/contracts";
import { z } from "zod";
import { sendRouteError } from "./_error-handler.js";

const agentParamsSchema = z.object({ agentId: z.string().trim().min(1) });

/** An agent file is at most 256 KB. Inside JSON its quotes and line breaks take more room. */
const FILE_BODY_LIMIT = 1024 * 1024;

export const agentSharingRoutes: FastifyPluginAsync = async (fastify) => {
  const sharing = () => fastify.services.agents.sharing;

  fastify.get("/api/v1/agents/:agentId/export", async (request, reply) => {
    const params = agentParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: params.error.flatten() });
    try {
      return reply.send(await sharing().exportAgent(params.data.agentId));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/agents/import/review", { bodyLimit: FILE_BODY_LIMIT }, async (request, reply) => {
    const body = AgentFileReviewInputSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
    try {
      return reply.send(await sharing().reviewFile(body.data.content));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/agents/draft", async (request, reply) => {
    const body = AgentDraftInputSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
    // Nobody is waiting for the draft once the page is gone, so stop paying for it.
    const stop = new AbortController();
    const disconnected = () => {
      if (!reply.raw.writableFinished) stop.abort();
    };
    reply.raw.once("close", disconnected);
    try {
      return reply.send(await sharing().draft(body.data, stop.signal));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    } finally {
      reply.raw.off("close", disconnected);
    }
  });
};
