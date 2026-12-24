import type { FastifyInstance } from "fastify";
import {
  CHAT_GOAL_BUDGET_CHOICES,
  CHAT_GOAL_COMMAND_MAX,
  CHAT_GOAL_STEP_CHOICES,
  CHAT_GOAL_TEXT_MAX,
} from "@goatcitadel/contracts";
import { z } from "zod";
import { markMutationCommitted } from "../plugins/idempotency.js";
import { sendRouteError } from "./_error-handler.js";
import { sessionParamsSchema } from "./chat.shared.js";
import { withRouteAccess } from "./route-access.js";

const oneOf = (choices: readonly number[]) => z.number().refine((value) => choices.includes(value));
const startBody = z
  .object({
    goal: z.string().trim().min(1).max(CHAT_GOAL_TEXT_MAX),
    checkCommand: z
      .string()
      .trim()
      .max(CHAT_GOAL_COMMAND_MAX)
      .regex(/^[^\r\n]*$/u)
      .optional(),
    maxSteps: oneOf(CHAT_GOAL_STEP_CHOICES),
    budgetUsd: oneOf(CHAT_GOAL_BUDGET_CHOICES),
  })
  .strict();
const goalParams = z
  .object({ sessionId: z.string().trim().min(1).max(256), goalId: z.string().trim().min(1).max(256) })
  .strict();

/** Work until this is done: only a signed-in operator can start a goal, so only they can name its check command. */
export function registerChatGoalRunRoutes(app: FastifyInstance) {
  const base = "/api/v1/chat/sessions/:sessionId/goal-runs";
  app.get(base, withRouteAccess(app, "operator"), async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid chat." });
    try {
      return await app.services.chatAssistantSupport.getGoalRun(params.data.sessionId);
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });
  app.post(base, withRouteAccess(app, "operator"), async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = startBody.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: "Invalid goal." });
    const { checkCommand, ...input } = body.data;
    try {
      const result = await app.services.chatAssistantSupport.startGoalRun({
        sessionId: params.data.sessionId,
        input: { ...input, ...(checkCommand ? { checkCommand } : {}) },
        actorId: request.authActorId?.trim() || `ip:${request.ip ?? "unknown"}`,
        ...(request.authActorSource ? { actorSource: request.authActorSource } : {}),
      });
      await markMutationCommitted(request);
      return await reply.send(result);
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });
  for (const [path, action] of [
    ["pause", "pause"],
    ["keep-going", "keep_going"],
    ["end", "end"],
  ] as const) {
    app.post(`${base}/:goalId/${path}`, withRouteAccess(app, "operator"), async (request, reply) => {
      const params = goalParams.safeParse(request.params);
      if (!params.success) return reply.code(400).send({ error: "Invalid goal." });
      try {
        const result = await app.services.chatAssistantSupport.changeGoalRun({ ...params.data, action });
        await markMutationCommitted(request);
        return await reply.send(result);
      } catch (error) {
        return sendRouteError(reply, error, request.log);
      }
    });
  }
}
