import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { ValidationError } from "@goatcitadel/contracts";
import { z } from "zod";
import { sendRouteError } from "./_error-handler.js";
import { withRouteAccess } from "./route-access.js";

const id = z.string().trim().min(1).max(200);
const projectParams = z.object({ projectId: id });
const reviewParams = projectParams.extend({ reviewRunId: id });
const findingParams = reviewParams.extend({ findingId: id, action: z.string() });
const projectScope = z.object({ workspaceId: id.optional(), citadelId: id.optional() });
const startBody = z.object({
  models: z
    .array(z.object({ providerId: id, model: id }))
    .min(1)
    .max(6),
  costLimitUsd: z.number().positive().optional(),
});
const findingAction = z.discriminatedUnion("kind", [
  z.object({ kind: z.enum(["accept", "dismiss", "reopen"]) }),
  z.object({ kind: z.literal("request-fix"), sessionId: id }),
  z.object({ kind: z.literal("close"), followUpReviewRunId: id.optional() }),
]);

const PROJECT = "/api/v1/review/projects/:projectId";
const REVIEW = `${PROJECT}/runs/:reviewRunId`;

/** Every address names the project, and the service checks its workspace and Citadel before it does anything else. */
export const projectCodeReviewRoutes: FastifyPluginAsync = async (fastify, _opts) => {
  const operatorOnly = withRouteAccess(fastify, "operator");
  const reviews = fastify.gatewayRuntime.projectCodeReviewService;

  fastify.get(
    `${PROJECT}/changes`,
    operatorOnly,
    answer(async (request) => await reviews.readChanges(scopeOf(request))),
  );

  fastify.get(
    `${PROJECT}/runs`,
    operatorOnly,
    answer(async (request) => await reviews.list(scopeOf(request))),
  );

  fastify.post(
    `${PROJECT}/runs`,
    operatorOnly,
    answer(async (request) => {
      const input = read(startBody, request.body);
      return await reviews.start(scopeOf(request), { ...input, actorId: actorOf(request) });
    }, 202),
  );

  fastify.get(
    REVIEW,
    operatorOnly,
    answer(async (request) => await reviews.get(scopeOf(request), read(reviewParams, request.params).reviewRunId)),
  );

  fastify.post(
    `${REVIEW}/stop`,
    operatorOnly,
    answer(async (request) => {
      const { reviewRunId } = read(reviewParams, request.params);
      return await reviews.stop(scopeOf(request), reviewRunId, actorOf(request));
    }),
  );

  fastify.post(
    `${REVIEW}/findings/:findingId/:action`,
    operatorOnly,
    answer(async (request) => {
      const { reviewRunId, findingId, action } = read(findingParams, request.params);
      const change = read(findingAction, { ...Object(request.body), kind: action });
      return await reviews.changeFinding(scopeOf(request), reviewRunId, findingId, change, actorOf(request));
    }),
  );
};

function answer(work: (request: FastifyRequest) => Promise<unknown>, status = 200) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      return reply.code(status).send(await work(request));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  };
}

function scopeOf(request: FastifyRequest) {
  return { ...read(projectScope, request.query), projectId: read(projectParams, request.params).projectId };
}

function actorOf(request: FastifyRequest): string {
  return request.authActorId?.trim() || `ip:${request.ip ?? "unknown"}`;
}

function read<Output>(schema: z.ZodType<Output>, value: unknown): Output {
  const parsed = schema.safeParse(value ?? {});
  if (parsed.success) return parsed.data;
  const [issue] = parsed.error.issues;
  throw new ValidationError({ field: issue?.path.join("."), message: issue?.message ?? "The request is not valid." });
}
