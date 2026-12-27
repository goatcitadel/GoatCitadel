import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { AUTONOMY_AUDIT_KINDS } from "@goatcitadel/contracts";
import { sendRouteError } from "./_error-handler.js";
import { withRouteAccess } from "./route-access.js";

/**
 * Operator-facing autonomy control surface (cross-cutting kill-switch & rollback).
 *
 *   GET  /api/v1/admin/autonomy/status        — kill-switch state + audit summary
 *   GET  /api/v1/admin/autonomy/revert-preview: what a revert since T would undo
 *   POST /api/v1/admin/autonomy/revert        — revert all autonomous changes since T
 *   POST /api/v1/admin/autonomy/kill-switch   — engage/disengage the master kill switch
 *
 * All routes are operator-gated (mirrors admin.ts). The `/api/v1/admin` prefix is
 * also covered by the route-access policy table, so operator auth is enforced
 * regardless; the explicit `withRouteAccess` wrapper attaches per-route limits.
 */

const RATE_LIMIT_READ_MAX = 500;
const RATE_LIMIT_MUTATION_MAX = 180;

const recentLimitQuery = z.object({
  recentLimit: z.coerce.number().int().positive().max(200).optional(),
});

const revertPreviewQuery = z.object({
  since: z.string().datetime({ offset: true }),
});

const revertSchema = z.object({
  since: z.string().datetime({ offset: true }),
  kinds: z.array(z.enum(AUTONOMY_AUDIT_KINDS as unknown as [string, ...string[]])).optional(),
  limit: z.coerce.number().int().positive().max(1000).optional(),
  // As many as a preview can hold (see `listUnrevertedSince`).
  expectedAuditIds: z.array(z.string().min(1)).max(10_000).optional(),
});

const killSwitchSchema = z.object({
  disabled: z.boolean(),
  expectedRevision: z.number().int().positive(),
});

export const autonomyControlRoutes: FastifyPluginAsync = async (fastify) => {
  const operatorReadRoute = withRouteAccess(fastify, "operator", {
    config: { rateLimit: { max: RATE_LIMIT_READ_MAX } },
  });
  const operatorMutationRoute = withRouteAccess(fastify, "operator", {
    config: { rateLimit: { max: RATE_LIMIT_MUTATION_MAX } },
  });
  const autonomyControl = fastify.services.autonomyControl;

  fastify.get("/api/v1/admin/autonomy/status", operatorReadRoute, async (request, reply) => {
    const parsed = recentLimitQuery.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      return reply.send(await autonomyControl.getStatus(parsed.data.recentLimit));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get("/api/v1/admin/autonomy/revert-preview", operatorReadRoute, async (request, reply) => {
    const parsed = revertPreviewQuery.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      return reply.send(await autonomyControl.previewAutonomousChangesSince(parsed.data.since));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/admin/autonomy/revert", operatorMutationRoute, async (request, reply) => {
    const parsed = revertSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const opts: { kinds?: string[]; limit?: number; expectedAuditIds?: string[] } = {};
    if (parsed.data.kinds !== undefined) {
      opts.kinds = parsed.data.kinds;
    }
    if (parsed.data.limit !== undefined) {
      opts.limit = parsed.data.limit;
    }
    if (parsed.data.expectedAuditIds !== undefined) {
      opts.expectedAuditIds = parsed.data.expectedAuditIds;
    }
    try {
      const summary = await autonomyControl.revertAutonomousChangesSince(parsed.data.since, opts);
      return reply.send(summary);
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/admin/autonomy/kill-switch", operatorMutationRoute, async (request, reply) => {
    const parsed = killSwitchSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      const status = await autonomyControl.setKillSwitch(parsed.data.disabled, parsed.data.expectedRevision);
      return reply.send(status);
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });
};
