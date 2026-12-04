import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  CANVAS_WIDGET_DOCUMENT_CSP,
  CanvasWidgetError,
  type CanvasWidgetService,
} from "../services/canvas-widget-service.js";
import { sendRouteError } from "./_error-handler.js";

const identifier = z.string().trim().min(1).max(256);
const widgetParams = z.strictObject({ id: identifier });
const widgetScope = z.strictObject({ workspaceId: identifier, sessionId: identifier });

/** Register behind the Gateway's operator authentication and canonical session access checks. */
export function registerCanvasRoutes(fastify: FastifyInstance, widgets: Pick<CanvasWidgetService, "document">): void {
  fastify.get("/api/v1/canvas/widgets/:id/document", async (request, reply) => {
    const params = widgetParams.safeParse(request.params);
    const scope = widgetScope.safeParse(request.query);
    if (!params.success || !scope.success) {
      return reply.code(400).send({ error: "Canvas requires a widget, workspace, and session." });
    }
    try {
      const document = await widgets.document(params.data.id, scope.data);
      return reply
        .header("Content-Security-Policy", `${CANVAS_WIDGET_DOCUMENT_CSP}; frame-ancestors 'none'`)
        .header("Content-Disposition", "attachment")
        .header("Cache-Control", "no-store")
        .header("Referrer-Policy", "no-referrer")
        .header("X-Content-Type-Options", "nosniff")
        .type("text/html; charset=utf-8")
        .send(document);
    } catch (error) {
      if (error instanceof CanvasWidgetError) return reply.code(error.statusCode).send({ error: error.message });
      return sendRouteError(reply, error, request.log);
    }
  });
}
