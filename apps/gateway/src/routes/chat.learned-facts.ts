import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { markMutationCommitted } from "../plugins/idempotency.js";
import { sendRouteError } from "./_error-handler.js";
import { sessionParamsSchema } from "./chat.shared.js";
import { withRouteAccess } from "./route-access.js";

const id = z.string().trim().min(1).max(256);
const changeBody = z.object({ workspaceId: id.optional(), revision: z.string().regex(/^[a-f0-9]{64}$/u) }).strict();

/** The facts a chat taught, with Undo, Save and Don't save in place. */
export function registerChatLearnedFactRoutes(app: FastifyInstance) {
  const base = "/api/v1/chat/sessions/:sessionId/learned-facts";
  app.get(base, withRouteAccess(app, "operator"), async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const query = z.object({ workspaceId: id.optional() }).strict().safeParse(request.query);
    if (!params.success || !query.success) return reply.code(400).send({ error: "Invalid learned fact scope." });
    try {
      return await app.services.chatAssistantSupport.listLearnedFacts(params.data.sessionId, query.data.workspaceId);
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });
  for (const action of ["undo", "save", "dismiss"] as const) {
    app.post(`${base}/:candidateId/${action}`, withRouteAccess(app, "operator"), async (request, reply) => {
      const params = z.object({ sessionId: id, candidateId: id }).strict().safeParse(request.params);
      const body = changeBody.safeParse(request.body);
      if (!params.success || !body.success) return reply.code(400).send({ error: "Invalid learned fact change." });
      try {
        const actorId = request.authActorId?.trim() || `ip:${request.ip ?? "unknown"}`;
        const result = await app.services.chatAssistantSupport.changeLearnedFact(
          { ...body.data, ...params.data, actorId },
          action,
        );
        await markMutationCommitted(request);
        return await reply.send(result);
      } catch (error) {
        return sendRouteError(reply, error, request.log);
      }
    });
  }
}
