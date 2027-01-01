import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import {
  AgentTestCaseInputSchema,
  AgentTestEstimateInputSchema,
  AgentTestOpinionInputSchema,
  AgentTestReviewInputSchema,
  AgentTestRunInputSchema,
} from "@goatcitadel/contracts";
import { z } from "zod";
import { markMutationCommitted } from "../plugins/idempotency.js";
import { sendRouteError } from "./_error-handler.js";

const workspaceQuerySchema = z.object({ workspaceId: z.string().trim().min(1).optional() });
const casesQuerySchema = workspaceQuerySchema.extend({ after: z.string().min(1).optional() });
const runParamsSchema = z.object({ runId: z.string().trim().min(1) });
const caseParamsSchema = z.object({ caseId: z.string().trim().min(1) });

/** Who started or scored a test comes from the sign-in, never from the request body. */
function signedInActor(request: FastifyRequest) {
  const actorId = request.authActorSource === "none" ? undefined : request.authActorId?.trim() || undefined;
  return actorId ? { actorId, actorSource: request.authActorSource } : {};
}

export const agentTestsRoutes: FastifyPluginAsync = async (fastify) => {
  const tests = () => fastify.services.agents.tests;

  fastify.get("/api/v1/agent-tests", async (request, reply) => {
    const query = workspaceQuerySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: query.error.flatten() });
    try {
      return reply.send(await tests().listRuns(query.data.workspaceId));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/agent-tests", async (request, reply) => {
    const body = AgentTestRunInputSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
    try {
      const committed = () => markMutationCommitted(request);
      return reply.code(201).send(await tests().createRun(body.data, signedInActor(request), committed));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/agent-tests/estimate", async (request, reply) => {
    const body = AgentTestEstimateInputSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
    try {
      return reply.send(await tests().estimate(body.data));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get("/api/v1/agent-tests/cases", async (request, reply) => {
    const query = casesQuerySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: query.error.flatten() });
    try {
      return reply.send(await tests().listCases(query.data.workspaceId, query.data.after));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/agent-tests/cases", async (request, reply) => {
    const body = AgentTestCaseInputSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
    try {
      return reply.code(201).send(await tests().createCase(body.data, signedInActor(request).actorId));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.delete("/api/v1/agent-tests/cases/:caseId", async (request, reply) => {
    const params = caseParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: params.error.flatten() });
    try {
      await tests().deleteCase(params.data.caseId);
      return reply.send({ deleted: true });
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get("/api/v1/agent-tests/:runId", async (request, reply) => {
    const params = runParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: params.error.flatten() });
    try {
      return reply.send(await tests().getRun(params.data.runId));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.delete("/api/v1/agent-tests/:runId", async (request, reply) => {
    const params = runParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: params.error.flatten() });
    try {
      await tests().deleteRun(params.data.runId);
      return reply.send({ deleted: true });
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/agent-tests/:runId/stop", async (request, reply) => {
    const params = runParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: params.error.flatten() });
    try {
      return reply.send(await tests().stopRun(params.data.runId, signedInActor(request).actorId));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/agent-tests/:runId/reviews", async (request, reply) => {
    const params = runParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: params.error.flatten() });
    const body = AgentTestReviewInputSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
    try {
      const { actorId } = signedInActor(request);
      const committed = () => markMutationCommitted(request);
      return reply.code(201).send(await tests().review(params.data.runId, body.data, actorId, committed));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/agent-tests/:runId/opinion", async (request, reply) => {
    const params = runParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: params.error.flatten() });
    const body = AgentTestOpinionInputSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
    try {
      const { actorId } = signedInActor(request);
      const committed = () => markMutationCommitted(request);
      return reply.code(201).send(await tests().askForOpinion(params.data.runId, body.data, actorId, committed));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });
};
