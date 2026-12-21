import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { z } from "zod";
import { sendRouteError } from "./_error-handler.js";
import { withRouteAccess } from "./route-access.js";
import {
  RemoteInputNotRecordedError,
  type ErrandRemotePointerRefusal,
} from "../services/browser-errands/errand-remote-pointer.js";

const toolRunParamsSchema = z.object({
  toolRunId: z.string().trim().min(1).max(200),
});

const errandParamsSchema = z.object({
  errandId: z.string().trim().min(1).max(200),
});

/** The pause a screen image was taken in (`X-Errand-Pause`), as a press, tap or Hand back names it. */
const remotePauseSchema = z.string().regex(/^[A-Za-z0-9-]{8,64}$/);

/** Viewport pixels; the errand browser clamps them to its own viewport as well. */
const remotePointerSchema = z
  .object({
    type: z.enum(["down", "move", "up", "tap"]),
    x: z.number().finite().min(0).max(4_096),
    y: z.number().finite().min(0).max(4_096),
    /** The device's id for this gesture: only the gesture that pressed can drag or let go. */
    gesture: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
    /** For a press or tap: the page revision from the screen image (`X-Errand-Page`) it was aimed at. */
    page: z.number().int().min(0).optional(),
    /** For a press or tap: the pause from the screen image it was aimed at; a press or tap without it is refused. */
    pause: remotePauseSchema.optional(),
  })
  .strict();

const remoteHandBackSchema = z.object({ pause: remotePauseSchema }).strict();

const REMOTE_SCREEN_PER_MINUTE = 300;
const REMOTE_POINTER_PER_MINUTE = 600;

const REMOTE_REFUSED_COPY: Record<ErrandRemotePointerRefusal, string> = {
  already_pressed: "A press is already held. Let go first.",
  not_pressed: "Nothing is pressed.",
  not_yours: "Another device is holding the press.",
  page_changed: "The page changed. Look again, then press.",
  ended: "The errand is no longer paused for you.",
};

/**
 * Releases count apart from presses and moves, so a burst of moves can never use up the room a release needs: the
 * finger can always be lifted. Both still share the same per-minute bound.
 */
function remotePointerRateKey(request: { ip?: string; body?: unknown }): string {
  const release = (request.body as { type?: unknown } | undefined)?.type === "up";
  return `${request.ip ?? "unknown"}:remote-pointer:${release ? "release" : "input"}`;
}

function sendRemoteUnavailable(reply: FastifyReply, reason: "not_found" | "not_paused") {
  return reason === "not_found"
    ? reply.code(404).send({ error: "No errand is running with that id." })
    : reply.code(409).send({ error: "The errand isn't paused on a bot check." });
}

/**
 * The errand card's live state, its Stop button, and the remote hand-over for bot checks. Errands drive the operator's
 * own browser, so only the operator (and, for the remote hand-over, their paired phone) can reach these.
 */
export const browserErrandsRoutes: FastifyPluginAsync = async (fastify) => {
  const operatorOnly = withRouteAccess(fastify, "operator");
  const resolveActorId = (request: { authActorId?: string; ip?: string }) =>
    request.authActorId?.trim() || `ip:${request.ip ?? "unknown"}`;

  fastify.get("/api/v1/browser-errands/chrome-read", operatorOnly, async (request, reply) => {
    try {
      const peer = request.raw.socket.remoteAddress;
      const local = peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
      const allowed = local && (await fastify.gatewayRuntime.browserErrandService.canReadChromeHandoff());
      return reply.header("Cache-Control", "no-store").send({ allowed });
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get("/api/v1/browser-errands/by-tool-run/:toolRunId", operatorOnly, async (request, reply) => {
    try {
      const { toolRunId } = toolRunParamsSchema.parse(request.params);
      const view = fastify.gatewayRuntime.browserErrandService.getStatus(toolRunId);
      if (!view) {
        return reply.code(404).send({ error: "No errand ran for this tool run." });
      }
      return reply.send(view);
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/browser-errands/:errandId/finish", operatorOnly, async (request, reply) => {
    try {
      const { errandId } = errandParamsSchema.parse(request.params);
      const accepted = fastify.gatewayRuntime.browserErrandService.finish(errandId);
      if (!accepted) return reply.code(409).send({ error: "Wait for the current browser action to finish." });
      return reply.send({ accepted });
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });
  // Remote hand-over: while an errand is paused on a bot check, the operator (or their paired phone) sees the page,
  // relays their own pointer to it and hands it back. Every route refuses with 409 outside that pause.
  const remoteRead = withRouteAccess(fastify, "operator-or-companion", {
    onRequest: async (_request, reply) => {
      reply.header("Cache-Control", "private, no-store");
    },
    onSend: async (_request, reply, payload) => {
      reply.header("Cache-Control", "private, no-store");
      return payload;
    },
    // A live view refreshes a few times a second while the operator works on the check.
    config: { rateLimit: { max: REMOTE_SCREEN_PER_MINUTE, timeWindow: "1 minute" } },
  });
  const remoteInput = withRouteAccess(fastify, "operator-or-companion", {
    config: { rateLimit: { max: REMOTE_POINTER_PER_MINUTE, timeWindow: "1 minute" } },
  });
  // A press sends a move about every 800 ms, and a drag up to every 100 ms. Counted after the body is read, so releases
  // get their own room.
  const remotePointer = withRouteAccess(fastify, "operator-or-companion", {
    config: {
      rateLimit: {
        max: REMOTE_POINTER_PER_MINUTE,
        timeWindow: "1 minute",
        hook: "preHandler",
        keyGenerator: remotePointerRateKey,
      },
    },
  });

  fastify.get("/api/v1/browser-errands/:errandId/remote/screen", remoteRead, async (request, reply) => {
    try {
      const { errandId } = errandParamsSchema.parse(request.params);
      const screen = await fastify.gatewayRuntime.browserErrandService.remote.readScreen(errandId);
      if (!screen.ok) return sendRemoteUnavailable(reply, screen.reason);
      // The pause the image was taken in, and the page revision it shows (absent when the page changed during the
      // capture): a press, tap or Hand back names what it was aimed at.
      const image = reply
        .type("image/png")
        .header("X-Content-Type-Options", "nosniff")
        .header("X-Errand-Pause", screen.pause)
        .header("Access-Control-Expose-Headers", "X-Errand-Pause, X-Errand-Page");
      if (screen.page !== undefined) image.header("X-Errand-Page", String(screen.page));
      return image.send(screen.png);
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/browser-errands/:errandId/remote/pointer", remotePointer, async (request, reply) => {
    try {
      const { errandId } = errandParamsSchema.parse(request.params);
      const input = remotePointerSchema.safeParse(request.body);
      if (!input.success) return reply.code(400).send({ error: "Invalid pointer input." });
      const result = await fastify.gatewayRuntime.browserErrandService.remote.relayPointer(
        errandId,
        input.data,
        resolveActorId(request),
      );
      if (result.status === "unavailable") return sendRemoteUnavailable(reply, result.reason);
      if (result.status === "refused") {
        return reply.code(409).send({ error: REMOTE_REFUSED_COPY[result.reason], reason: result.reason });
      }
      return reply.send(result);
    } catch (error) {
      if (error instanceof RemoteInputNotRecordedError) return reply.code(503).send({ error: error.message });
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/browser-errands/:errandId/remote/hand-back", remoteInput, async (request, reply) => {
    try {
      const { errandId } = errandParamsSchema.parse(request.params);
      const body = remoteHandBackSchema.safeParse(request.body);
      if (!body.success) return reply.code(400).send({ error: "Invalid hand back." });
      const accepted = await fastify.gatewayRuntime.browserErrandService.remote.handBack(
        errandId,
        resolveActorId(request),
        body.data.pause,
      );
      if (!accepted) return sendRemoteUnavailable(reply, "not_paused");
      // Taken, not yet resumed: the errand lets go of any held press first, and its status says how it went on.
      return reply.code(202).send({ accepted });
    } catch (error) {
      if (error instanceof RemoteInputNotRecordedError) return reply.code(503).send({ error: error.message });
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/browser-errands/:errandId/stop", operatorOnly, async (request, reply) => {
    try {
      const { errandId } = errandParamsSchema.parse(request.params);
      const stopped = await fastify.gatewayRuntime.browserErrandService.stop(errandId, resolveActorId(request));
      return reply.send({ stopped });
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });
};
