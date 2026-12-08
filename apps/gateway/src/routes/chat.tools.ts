import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  CHAT_TOOL_GRANT_DURATIONS,
  ConflictError,
  OUTSIDE_ROOT_WRITE_GRANT_DURATION_CHOICES,
  OUTSIDE_ROOT_WRITE_ROOT_ID_PATTERN,
} from "@goatcitadel/contracts";
import type { CodeModeApprovalQueueItem } from "../services/capability-system-service.js";
import { markMutationCommitted, markMutationCommittedFromError } from "../plugins/idempotency.js";

const chatToolDecisionSchema = z.object({
  sessionId: z.string().min(1),
  approvalId: z.string().min(1),
  allowScope: z.enum(["once", "session", "workspace"]).optional(),
  /** Outside-root write approvals only: open one server-offered folder for a bounded time. */
  writeGrant: z
    .object({
      rootId: z.string().regex(OUTSIDE_ROOT_WRITE_ROOT_ID_PATTERN),
      duration: z.enum(OUTSIDE_ROOT_WRITE_GRANT_DURATION_CHOICES),
    })
    .strict()
    .optional(),
});

const temporaryChatToolApprovalSchema = z
  .object({
    sessionId: z.string().min(1),
    approvalId: z.string().min(1),
    duration: z.enum(CHAT_TOOL_GRANT_DURATIONS),
  })
  .strict();

const repeatChatToolApprovalSchema = z
  .object({
    sessionId: z.string().min(1),
    approvalId: z.string().min(1),
    scope: z.enum(["session", "workspace"]),
  })
  .strict();

const chatToolApprovalsQuerySchema = z.object({
  sessionId: z.string().min(1),
});

const chatToolArtifactParamsSchema = z.object({
  artifactId: z.guid(),
});

const chatToolArtifactQuerySchema = z.object({
  workspaceId: z.string().min(1),
});

export function registerChatToolRoutes(fastify: FastifyInstance): void {
  const resolveActorId = (request: { authActorId?: string; ip?: string }) =>
    request.authActorId?.trim() || `ip:${request.ip ?? "unknown"}`;

  fastify.get("/api/v1/chat/tools/approvals", async (request, reply) => {
    const query = chatToolApprovalsQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.code(400).send({ error: query.error.flatten() });
    }
    const items = (await fastify.services.chatTools.listChatPendingApprovals(
      query.data.sessionId,
    )) as CodeModeApprovalQueueItem[];
    const activeItems = items.filter((item) => !item.stale);
    return reply.send({
      items,
      activeApprovalId: activeItems[0]?.approvalId ?? null,
      remainingCount: Math.max(0, activeItems.length - 1),
    });
  });

  fastify.get("/api/v1/chat/tools/artifacts/:artifactId", async (request, reply) => {
    const params = chatToolArtifactParamsSchema.safeParse(request.params);
    const query = chatToolArtifactQuerySchema.safeParse(request.query ?? {});
    if (!params.success || !query.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          query: query.success ? undefined : query.error.flatten(),
        },
      });
    }
    try {
      const result = await fastify.services.chatTools.getChatToolArtifactContent(params.data.artifactId, {
        workspaceId: query.data.workspaceId,
      });
      return reply.send(result);
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/chat/tools/approve", async (request, reply) => {
    const body = chatToolDecisionSchema.safeParse(request.body);
    if (!body.success) {
      return reply.code(400).send({ error: body.error.flatten() });
    }
    // Remembering an approval needs the same authority here as on the dedicated routes below.
    if (body.data.allowScope && body.data.allowScope !== "once" && !body.data.writeGrant) {
      await fastify.requireOperatorAuth(request, reply);
      if (reply.sent) return reply;
    }
    try {
      const result = await fastify.services.chatTools.resolveChatToolApproval(
        body.data.sessionId,
        body.data.approvalId,
        "approve",
        {
          allowScope: body.data.allowScope ?? "once",
          resolvedBy: resolveActorId(request),
          ...(body.data.writeGrant ? { writeGrant: body.data.writeGrant } : {}),
        },
      );
      await markMutationCommitted(request);
      return reply.send({
        ok: true,
        approvalId: body.data.approvalId,
        allowScope: result.allowScope,
        grant: result.grant,
        grantError: result.grantError,
        resumed: result.resumed,
        resumedTurnId: result.resumedTurnId,
        resumedRunId: result.resumedRunId,
      });
    } catch (error) {
      await markMutationCommittedFromError(request, error);
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  // A separate, strict route prevents a newer client from accidentally
  // creating an indefinite grant when connected to an older Gateway.
  fastify.post(
    "/api/v1/chat/tools/approve-temporarily",
    { preHandler: fastify.requireOperatorAuth },
    async (request, reply) => {
      const body = temporaryChatToolApprovalSchema.safeParse(request.body);
      if (!body.success) {
        return reply.code(400).send({ error: body.error.flatten() });
      }
      const { sessionId, approvalId, duration } = body.data;
      try {
        const result = await fastify.services.chatTools.resolveChatToolApproval(sessionId, approvalId, "approve", {
          allowScope: "session",
          temporaryGrantDuration: duration,
          resolvedBy: resolveActorId(request),
        });
        await markMutationCommitted(request);
        return reply.send({ ok: true, approvalId, ...result });
      } catch (error) {
        await markMutationCommittedFromError(request, error);
        return reply.code(error instanceof ConflictError ? 409 : 400).send({ error: (error as Error).message });
      }
    },
  );

  fastify.post(
    "/api/v1/chat/tools/approve-repeatedly",
    { preHandler: fastify.requireOperatorAuth },
    async (request, reply) => {
      const body = repeatChatToolApprovalSchema.safeParse(request.body);
      if (!body.success) {
        return reply.code(400).send({ error: body.error.flatten() });
      }
      const { sessionId, approvalId, scope } = body.data;
      try {
        const result = await fastify.services.chatTools.resolveChatToolApproval(sessionId, approvalId, "approve", {
          repeatGrantScope: scope,
          resolvedBy: resolveActorId(request),
        });
        await markMutationCommitted(request);
        return reply.send({ ok: true, approvalId, ...result });
      } catch (error) {
        await markMutationCommittedFromError(request, error);
        return reply.code(error instanceof ConflictError ? 409 : 400).send({ error: (error as Error).message });
      }
    },
  );

  fastify.post("/api/v1/chat/tools/deny", async (request, reply) => {
    const body = chatToolDecisionSchema.safeParse(request.body);
    if (!body.success) {
      return reply.code(400).send({ error: body.error.flatten() });
    }
    try {
      await fastify.services.chatTools.resolveChatToolApproval(body.data.sessionId, body.data.approvalId, "reject", {
        resolvedBy: resolveActorId(request),
      });
      await markMutationCommitted(request);
      return reply.send({ ok: true, approvalId: body.data.approvalId });
    } catch (error) {
      await markMutationCommittedFromError(request, error);
      return reply.code(400).send({ error: (error as Error).message });
    }
  });
}
