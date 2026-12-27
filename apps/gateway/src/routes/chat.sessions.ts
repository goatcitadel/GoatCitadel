/* eslint-disable max-lines -- Chat session route registration stays centralized so revision, fork, timer, variable, and document-editing admission rules remain auditable together. */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { encodeChatSessionListCursor } from "@goatcitadel/storage";
import { sendRouteError } from "./_error-handler.js";
import { markMutationCommitted, markMutationCommittedFromError } from "../plugins/idempotency.js";
import { resolveAuthenticatedOperatorAdmissionContext } from "./session-control-request-context.js";
import { readCompactionRecoveryOperator } from "./chat.compaction-breaker-actions.js";
import {
  managedDownloadSchema,
  managedListQuerySchema,
  managedPublishSchema,
  managedRestoreSchema,
} from "../services/chat-managed-project-files.js";
import {
  projectChatGeneratedArtifactForPublic,
  projectChatSessionForPublic,
  projectChatSessionSearchResponseForPublic,
  projectChatWorkbenchExecutionForPublic,
  projectRecentCrossProjectSessionForPublic,
} from "../services/chat-secret-projection.js";

const chatOnlyModeSchema = z.enum(["chat", "cowork", "code"]).transform(() => "chat" as const);
const chatApprovalModeParamsSchema = z.object({ sessionId: z.string().trim().min(1).max(256) });
const chatApprovalModeUpdateSchema = z.strictObject({
  mode: z.enum(["standard", "auto"]),
  expectedModeRevision: z.string().regex(/^[a-f0-9]{64}$/),
});

async function requireLocalChatApprovalOperator(request: FastifyRequest, reply: FastifyReply) {
  if (!resolveAuthenticatedOperatorAdmissionContext(request)?.directLocal) {
    return reply.code(403).send({ error: "Chat approval mode requires a local operator connection." });
  }
}

const listChatSessionsSchema = z
  .object({
    sessionIds: z.preprocess(
      (value) => {
        if (typeof value !== "string") return value;
        try {
          return JSON.parse(value);
        } catch {
          return null;
        }
      },
      z.array(z.string().trim().min(1).max(256)).min(1).max(100).optional(),
    ),
    sessionId: z.string().trim().min(1).max(256).optional(),
    scope: z.enum(["mission", "external", "all"]).optional(),
    citadelId: z.string().min(1).optional(),
    workspaceId: z.string().min(1).optional(),
    projectId: z.string().min(1).optional(),
    folderId: z.string().min(1).optional(),
    tag: z.string().min(1).optional(),
    q: z.string().max(512).optional(),
    view: z.enum(["active", "archived", "all"]).optional(),
    mode: chatOnlyModeSchema.optional(),
    limit: z.coerce.number().int().positive().max(1000).default(200),
    cursor: z.string().optional(),
    includeHidden: z
      .enum(["true", "false", "1", "0"])
      .transform((value) => value === "true" || value === "1")
      .optional(),
    includeActivity: z
      .enum(["true", "false", "1", "0"])
      .transform((value) => value === "true" || value === "1")
      .optional(),
  })
  .refine(
    (query) => !query.sessionIds || (query.sessionId === undefined && query.cursor === undefined),
    "Batch membership cannot use sessionId or cursor",
  );

const searchChatSessionsSchema = z.object({
  query: z.string().trim().min(1).max(512),
  mode: z.enum(["discovery", "scroll", "browse"]).default("discovery"),
  view: z.enum(["active", "archived", "all"]).default("all"),
  citadelId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  surface: chatOnlyModeSchema.optional(),
  limit: z.coerce.number().int().positive().max(200).default(20),
  cursor: z.string().optional(),
  includeHidden: z
    .enum(["true", "false", "1", "0"])
    .transform((value) => value === "true" || value === "1")
    .optional(),
  includeActivity: z
    .enum(["true", "false", "1", "0"])
    .transform((value) => value === "true" || value === "1")
    .optional(),
});

const sessionParamsSchema = z.object({
  sessionId: z.string().min(1),
});

const sessionTurnParamsSchema = z.object({
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
});

const artifactParamsSchema = z.object({
  artifactId: z.string().min(1),
});

const artifactWorkspaceQuerySchema = z.object({
  citadelId: z.string().min(1).optional(),
  workspaceId: z.string().min(1),
});

const createArtifactVersionSchema = z
  .object({
    workspaceId: z.string().trim().min(1).max(120),
    baseContentHash: z.string().regex(/^[a-f0-9]{64}$/u),
    content: z.string().max(256 * 1024),
    title: z.string().trim().min(1).max(300).optional(),
  })
  .strict();

const documentPatchProposalQuerySchema = z.object({
  workspaceId: z.string().trim().min(1).max(120),
  sessionId: z.string().trim().min(1).optional(),
  state: z.enum(["pending", "applied", "rejected", "conflicted"]).optional(),
});

const createDocumentPatchProposalSchema = z
  .object({
    workspaceId: z.string().trim().min(1).max(120),
    sessionId: z.string().trim().min(1).optional(),
    targetKind: z.enum(["personal_note", "generated_artifact"]),
    targetId: z.string().trim().min(1).max(256),
    baseRevision: z.number().int().positive().optional(),
    baseContentHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    proposedContent: z.string().max(256 * 1024),
  })
  .strict();

const documentPatchProposalParamsSchema = z.object({ proposalId: z.string().trim().min(1) });
const documentPatchProposalActionSchema = z.object({ workspaceId: z.string().trim().min(1).max(120) }).strict();

const createSessionSchema = z.object({
  citadelId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  title: z.string().optional(),
  folderId: z.string().optional(),
  folderName: z.string().optional(),
  tags: z.array(z.string()).max(32).optional(),
  projectId: z.string().optional(),
  mode: chatOnlyModeSchema.optional(),
  origin: z.enum(["operator", "prompt_pack", "system"]).optional(),
  includeInHistory: z.boolean().optional(),
});

const forkSessionSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  expectedRevision: z.number().int().positive().optional(),
});

const createSideChatSchema = z.object({
  createdFromSurface: chatOnlyModeSchema.optional(),
  sourceTurnId: z.string().min(1).optional(),
});

const bulkArchiveSessionsSchema = z.object({
  citadelId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  scope: z.enum(["mission", "external", "all"]).default("mission"),
  includeHidden: z.boolean().optional(),
});

const updateSessionSchema = z.object({
  expectedRevision: z.number().int().positive(),
  title: z.string().optional(),
  folderId: z.string().optional(),
  folderName: z.string().optional(),
  tags: z.array(z.string()).max(32).optional(),
});

const assignProjectSchema = z.object({
  expectedRevision: z.number().int().positive(),
  projectId: z.string().optional(),
});

const sessionRevisionSchema = z.object({
  expectedRevision: z.number().int().positive(),
});

const createChatTimerSchema = z
  .object({
    dueAt: z.string().datetime({ offset: true }),
    timezone: z.string().trim().min(1).max(128),
    message: z.string().trim().min(1).max(4_000),
    notificationRuleId: z.string().trim().min(1).max(256).nullable().optional(),
    cancelOnNextReply: z.boolean().optional(),
  })
  .strict();

const planLimitRetryParamsSchema = z.object({
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
});

const timerParamsSchema = z.object({
  sessionId: z.string().min(1),
  timerId: z.string().min(1),
});

const deleteSessionQuerySchema = z.object({
  mode: z.literal("hard"),
  expectedRevision: z.coerce.number().int().positive(),
});

const bindingSchema = z.object({
  transport: z.enum(["llm", "integration"]),
  connectionId: z.string().optional(),
  target: z.string().optional(),
  writable: z.boolean().optional(),
});

const workbenchWorktreeBodySchema = z.object({
  baseRef: z.string().min(1).optional(),
});

const workbenchFileQuerySchema = z.object({
  path: z.string().min(1),
});

const workbenchReadQuerySchema = z.object({
  preview: z
    .enum(["true", "false"])
    .optional()
    .transform((value) => value === "true"),
});
const workbenchFileReadQuerySchema = workbenchFileQuerySchema.extend(workbenchReadQuerySchema.shape);

const workbenchSaveFileBodySchema = z.object({
  path: z.string().min(1),
  content: z.string(),
  expectedRevision: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
});

const workbenchFileOperationPreviewBodySchema = z.object({
  operation: z.enum(["create_file", "create_folder", "rename", "delete", "duplicate", "move"]),
  path: z.string().min(1).max(2048),
  targetPath: z.string().min(1).max(2048).optional(),
  content: z
    .string()
    .max(256 * 1024)
    .optional(),
});
const workbenchFileOperationBodySchema = workbenchFileOperationPreviewBodySchema.extend({
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
});

const workbenchCommandRunBodySchema = z.object({
  command: z.string().min(1).max(128),
  args: z.array(z.string().max(4096)).max(64).optional(),
  timeoutMs: z.number().int().positive().max(120_000).optional(),
});

const workbenchPatchApplyBodySchema = z.object({
  patch: z
    .string()
    .min(1)
    .max(4 * 1024 * 1024),
  checkOnly: z.boolean().optional(),
});

const workbenchRevertBodySchema = z.strictObject({
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
});

const workbenchRevertFileBodySchema = workbenchRevertBodySchema.extend({
  path: z.string().min(1),
  expectedFileRevision: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});

const generatedArtifactsQuerySchema = z.object({
  citadelId: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  sourceSurface: chatOnlyModeSchema.optional(),
  kind: z.enum(["markdown", "html", "mermaid", "code", "text", "image", "video"]).optional(),
  mediaType: z.enum(["media", "image", "video", "other"]).optional(),
  limit: z.coerce.number().int().positive().max(1000).default(300),
});

const createGeneratedArtifactSchema = z.object({
  supersedeLatest: z.boolean().optional(),
});

const attachKnowledgeSchema = z
  .object({
    chatAttachmentId: z.string().min(1).optional(),
    url: z.string().url().optional(),
    title: z.string().optional(),
    retrievalMode: z.enum(["full_text", "retrieval"]),
  })
  .refine((value) => Boolean(value.chatAttachmentId || value.url), {
    message: "chatAttachmentId or url is required",
  });

const crossProjectRecentsQuerySchema = z.object({
  citadelId: z.string().min(1).optional(),
  workspaceId: z.string().min(1),
  limit: z.coerce.number().int().positive().max(20).default(8),
});

export function registerChatSessionRoutes(fastify: FastifyInstance): void {
  fastify.get(
    "/api/v1/chat/sessions/:sessionId/approval-mode",
    { preValidation: requireLocalChatApprovalOperator },
    async (request, reply) => {
      const params = chatApprovalModeParamsSchema.safeParse(request.params);
      if (!params.success) return reply.code(400).send({ error: "Invalid Chat session." });
      try {
        return reply.send(await fastify.services.chatSessions.getChatApprovalMode(params.data.sessionId));
      } catch (error) {
        return sendRouteError(reply, error, request.log);
      }
    },
  );

  fastify.patch(
    "/api/v1/chat/sessions/:sessionId/approval-mode",
    { preValidation: requireLocalChatApprovalOperator },
    async (request, reply) => {
      const params = chatApprovalModeParamsSchema.safeParse(request.params);
      const body = chatApprovalModeUpdateSchema.safeParse(request.body);
      if (!params.success || !body.success)
        return reply.code(400).send({ error: "Invalid Chat approval mode update." });
      try {
        const mode = await fastify.services.chatSessions.updateChatApprovalMode(params.data.sessionId, body.data);
        await markMutationCommitted(request);
        return reply.send(mode);
      } catch (error) {
        return sendRouteError(reply, error, request.log);
      }
    },
  );

  fastify.get(
    "/api/v1/chat/sessions/:sessionId/managed-files",
    { preValidation: requireLocalChatApprovalOperator },
    async (request, reply) => {
      const params = chatApprovalModeParamsSchema.safeParse(request.params);
      const input = managedListQuerySchema.safeParse(request.query);
      if (!params.success || !input.success) return reply.code(400).send({ error: "Invalid managed file list query." });
      try {
        return reply
          .header("Cache-Control", "no-store")
          .send(
            await fastify.services.chatSessions.listManagedProjectFiles(
              params.data.sessionId,
              request.authActorId,
              input.data,
            ),
          );
      } catch (error) {
        return sendRouteError(reply, error, request.log);
      }
    },
  );

  fastify.get(
    "/api/v1/chat/sessions/:sessionId/managed-files/download",
    { preValidation: requireLocalChatApprovalOperator },
    async (request, reply) => {
      const params = chatApprovalModeParamsSchema.safeParse(request.params);
      const input = managedDownloadSchema.safeParse(request.query);
      if (!params.success || !input.success) return reply.code(400).send({ error: "Invalid managed file download." });
      try {
        const { path, bytes } = await fastify.services.chatSessions.downloadManagedProjectFile(
          params.data.sessionId,
          request.authActorId,
          input.data,
        );
        const name = String(path).split("/").at(-1) ?? "managed-file";
        const encoded = encodeURIComponent(name).replace(
          /['()*]/gu,
          (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
        );
        return reply
          .header("Cache-Control", "no-store")
          .header("X-Content-Type-Options", "nosniff")
          .header("Content-Disposition", "attachment; filename=\"managed-file\"; filename*=UTF-8''" + encoded)
          .type("application/octet-stream")
          .send(bytes);
      } catch (error) {
        return sendRouteError(reply, error, request.log);
      }
    },
  );

  fastify.post(
    "/api/v1/chat/sessions/:sessionId/managed-files/restore",
    { preValidation: requireLocalChatApprovalOperator },
    async (request, reply) => {
      const params = chatApprovalModeParamsSchema.safeParse(request.params);
      const input = managedRestoreSchema.safeParse(request.body);
      if (!params.success || !input.success) return reply.code(400).send({ error: "Invalid managed file restore." });
      try {
        const receipt = await fastify.services.chatSessions.restoreManagedProjectFile(
          params.data.sessionId,
          request.authActorId,
          input.data,
        );
        await markMutationCommitted(request);
        return reply.header("Cache-Control", "no-store").send(receipt);
      } catch (error) {
        return sendRouteError(reply, error, request.log);
      }
    },
  );

  fastify.post(
    "/api/v1/chat/sessions/:sessionId/managed-files/publish",
    { preValidation: requireLocalChatApprovalOperator },
    async (request, reply) => {
      const params = chatApprovalModeParamsSchema.safeParse(request.params);
      const input = managedPublishSchema.safeParse(request.body);
      if (!params.success || !input.success)
        return reply.code(400).send({ error: "Invalid managed file publish request." });
      try {
        const result = await fastify.services.chatSessions.publishManagedProjectFile(
          params.data.sessionId,
          request.authActorId,
          input.data,
        );
        if (result.status === "published") await markMutationCommitted(request);
        return reply.header("Cache-Control", "no-store").send(result);
      } catch (error) {
        await markMutationCommittedFromError(request, error);
        return sendRouteError(reply, error, request.log);
      }
    },
  );

  fastify.get("/api/v1/chat/generated-artifacts", async (request, reply) => {
    const parsed = generatedArtifactsQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      return reply.send({
        items: (await fastify.services.chatSessions.listChatGeneratedArtifacts(parsed.data)).map(
          projectChatGeneratedArtifactForPublic,
        ),
      });
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/turns/:turnId/fork", async (request, reply) => {
    const params = sessionTurnParamsSchema.safeParse(request.params);
    const body = forkSessionSchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      const result = await fastify.services.chatSessions.forkChatSessionFromTurn(
        params.data.sessionId,
        params.data.turnId,
        body.data,
        request.authActorId || "operator",
      );
      return reply.code(201).send({ ...result, session: projectChatSessionForPublic(result.session) });
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get("/api/v1/chat/generated-artifacts/:artifactId", async (request, reply) => {
    const params = artifactParamsSchema.safeParse(request.params);
    const query = artifactWorkspaceQuerySchema.safeParse(request.query ?? {});
    if (!params.success || !query.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          query: query.success ? undefined : query.error.flatten(),
        },
      });
    }
    try {
      return reply.send({
        item: projectChatGeneratedArtifactForPublic(
          await fastify.services.chatSessions.getChatGeneratedArtifact(params.data.artifactId, {
            workspaceId: query.data.workspaceId,
            citadelId: query.data.citadelId,
          }),
        ),
      });
    } catch (error) {
      return reply.code(404).send({ error: (error as Error).message });
    }
  });

  fastify.get("/api/v1/chat/session-search", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    reply.header("pragma", "no-cache");
    const parsed = searchChatSessionsSchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      return reply.send(
        projectChatSessionSearchResponseForPublic(await fastify.services.chatSessions.searchChatSessions(parsed.data)),
      );
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.get("/api/v1/chat/sessions", async (request, reply) => {
    const parsed = listChatSessionsSchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    if (parsed.data.q?.trim() || parsed.data.sessionIds) {
      reply.header("cache-control", "private, no-store");
      reply.header("pragma", "no-cache");
    }
    try {
      const items = await fastify.services.chatSessions.listChatSessions(parsed.data);
      const last = items.at(-1);
      const nextCursor =
        !parsed.data.sessionIds && items.length === parsed.data.limit && last
          ? encodeChatSessionListCursor(last)
          : undefined;
      return reply.send({
        items: items.map(projectChatSessionForPublic),
        nextCursor,
        ...(parsed.data.sessionIds ? { membership: { sessionIds: parsed.data.sessionIds, complete: true } } : {}),
      });
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/chat/sessions", async (request, reply) => {
    const parsed = createSessionSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      const created = await fastify.services.chatSessions.createChatSession(parsed.data);
      return reply.code(201).send(projectChatSessionForPublic(created));
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/chat/sessions/archive-bulk", async (request, reply) => {
    const parsed = bulkArchiveSessionsSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      return reply.send(await fastify.services.chatSessions.archiveChatSessionsBulk(parsed.data));
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.get("/api/v1/chat/sessions/recents", async (request, reply) => {
    const parsed = crossProjectRecentsQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const workspaceId = parsed.data.workspaceId;
    const items = (
      await fastify.services.chatSessions.listRecentCrossProjectSessions({
        citadelId: parsed.data.citadelId,
        workspaceId,
        limit: parsed.data.limit,
      })
    ).map(projectRecentCrossProjectSessionForPublic);
    return reply.send({
      items,
      workspaceId,
      generatedAt: new Date().toISOString(),
    });
  });

  fastify.get("/api/v1/chat/sessions/:sessionId/status", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      reply.header("cache-control", "private, no-store");
      return reply.send(await fastify.services.chatSessions.getChatSessionStatus(params.data.sessionId));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get("/api/v1/chat/sessions/:sessionId/context-usage", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: params.error.flatten() });
    try {
      reply.header("cache-control", "private, no-store");
      const operator = readCompactionRecoveryOperator(fastify, request);
      return reply.send(await fastify.services.chatSessions.getChatContextUsage(params.data.sessionId, operator));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get("/api/v1/chat/sessions/:sessionId/work-coordination", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: params.error.flatten() });
    try {
      reply.header("cache-control", "private, no-store");
      return reply.send(await fastify.services.chatSessions.getChatWorkCoordination(params.data.sessionId));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/compact", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: params.error.flatten() });
    try {
      const usage = await fastify.services.chatSessions.compactChatContext(params.data.sessionId);
      await markMutationCommitted(request);
      return reply.send(usage);
    } catch (error) {
      await markMutationCommittedFromError(request, error);
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get("/api/v1/chat/sessions/:sessionId/timers", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: params.error.flatten() });
    try {
      reply.header("cache-control", "private, no-store");
      return reply.send({ items: await fastify.services.chatSessions.listChatTimers(params.data.sessionId) });
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/timers", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = createChatTimerSchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      const item = await fastify.services.chatSessions.createChatTimer(
        params.data.sessionId,
        body.data,
        request.authActorId || "operator",
        request.idempotencyKey
          ? { key: request.idempotencyKey, replayOnly: request.mutationIdempotencyOutcome === "committed" }
          : undefined,
      );
      await markMutationCommitted(request);
      return reply.code(201).send({ item });
    } catch (error) {
      await markMutationCommittedFromError(request, error);
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.delete("/api/v1/chat/sessions/:sessionId/timers/:timerId", async (request, reply) => {
    const params = timerParamsSchema.safeParse(request.params);
    const body = sessionRevisionSchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      return reply.send({
        item: await fastify.services.chatSessions.cancelChatTimer(
          params.data.sessionId,
          params.data.timerId,
          body.data.expectedRevision,
        ),
      });
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  // The one retry this conversation holds until its plan limit resets.
  fastify.get("/api/v1/chat/sessions/:sessionId/plan-limit-retry", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: params.error.flatten() });
    try {
      reply.header("cache-control", "private, no-store");
      return reply.send({ item: await fastify.services.chatSessions.getPlanLimitRetry(params.data.sessionId) });
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/turns/:turnId/plan-limit-retry", async (request, reply) => {
    const params = planLimitRetryParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: params.error.flatten() });
    try {
      const item = await fastify.services.chatSessions.schedulePlanLimitRetry(
        params.data.sessionId,
        params.data.turnId,
        { actorId: request.authActorId || "operator", authActorSource: request.authActorSource },
      );
      await markMutationCommitted(request);
      return reply.code(201).send({ item });
    } catch (error) {
      await markMutationCommittedFromError(request, error);
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.delete("/api/v1/chat/sessions/:sessionId/plan-limit-retry", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: params.error.flatten() });
    try {
      await fastify.services.chatSessions.cancelPlanLimitRetry(params.data.sessionId);
      await markMutationCommitted(request);
      return reply.send({ item: null });
    } catch (error) {
      await markMutationCommittedFromError(request, error);
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.patch("/api/v1/chat/sessions/:sessionId", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = updateSessionSchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      const { expectedRevision, ...input } = body.data;
      return reply.send(
        projectChatSessionForPublic(
          await fastify.services.chatSessions.updateChatSession(params.data.sessionId, input, expectedRevision),
        ),
      );
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.delete("/api/v1/chat/sessions/:sessionId", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const query = deleteSessionQuerySchema.safeParse(request.query ?? {});
    if (!params.success || !query.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          query: query.success ? undefined : query.error.flatten(),
        },
      });
    }
    try {
      return reply.send(
        await fastify.services.chatSessions.deleteChatSession(params.data.sessionId, query.data.expectedRevision),
      );
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/pin", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = sessionRevisionSchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      return reply.send(
        projectChatSessionForPublic(
          await fastify.services.chatSessions.pinChatSession(params.data.sessionId, body.data.expectedRevision),
        ),
      );
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/unpin", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = sessionRevisionSchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      return reply.send(
        projectChatSessionForPublic(
          await fastify.services.chatSessions.unpinChatSession(params.data.sessionId, body.data.expectedRevision),
        ),
      );
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/archive", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = sessionRevisionSchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      return reply.send(
        projectChatSessionForPublic(
          await fastify.services.chatSessions.archiveChatSession(params.data.sessionId, body.data.expectedRevision),
        ),
      );
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/restore", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = sessionRevisionSchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      return reply.send(
        projectChatSessionForPublic(
          await fastify.services.chatSessions.restoreChatSession(params.data.sessionId, body.data.expectedRevision),
        ),
      );
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/project", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = assignProjectSchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      return reply.send(
        projectChatSessionForPublic(
          await fastify.services.chatSessions.assignChatSessionProject(
            params.data.sessionId,
            body.data.projectId,
            body.data.expectedRevision,
          ),
        ),
      );
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get("/api/v1/chat/sessions/:sessionId/side-chats", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      const result = await fastify.services.chatSessions.getChatSideChat(params.data.sessionId);
      return reply.send({
        ...result,
        ...(result.childSession ? { childSession: projectChatSessionForPublic(result.childSession) } : {}),
      });
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/side-chats", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = createSideChatSchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      const result = await fastify.services.chatSessions.createChatSideChat(params.data.sessionId, body.data);
      return reply.code(201).send({
        ...result,
        childSession: projectChatSessionForPublic(result.childSession),
      });
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/binding", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = bindingSchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      return reply.send(
        await fastify.services.chatSessions.setChatSessionBinding({
          sessionId: params.data.sessionId,
          ...body.data,
        }),
      );
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.get("/api/v1/chat/sessions/:sessionId/binding", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send({
        item: (await fastify.services.chatSessions.getChatSessionBinding(params.data.sessionId)) ?? null,
      });
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.get("/api/v1/chat/sessions/:sessionId/workbench", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const query = workbenchReadQuerySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: query.error.flatten() });
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send({
        state: await (query.data.preview
          ? fastify.services.chatSessions.getChatSessionWorkbench(params.data.sessionId, { preview: true })
          : fastify.services.chatSessions.getChatSessionWorkbench(params.data.sessionId)),
      });
    } catch (error) {
      return query.data.preview
        ? sendRouteError(reply, error, request.log)
        : reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/workbench/worktree", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = workbenchWorktreeBodySchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      return reply.send({
        state: await fastify.services.chatSessions.createChatSessionWorkbenchWorktree(params.data.sessionId, body.data),
      });
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.get("/api/v1/chat/sessions/:sessionId/workbench/tree", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const query = workbenchReadQuerySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: query.error.flatten() });
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(
        await (query.data.preview
          ? fastify.services.chatSessions.getChatSessionWorkbenchTree(params.data.sessionId, { preview: true })
          : fastify.services.chatSessions.getChatSessionWorkbenchTree(params.data.sessionId)),
      );
    } catch (error) {
      return query.data.preview
        ? sendRouteError(reply, error, request.log)
        : reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.get("/api/v1/chat/sessions/:sessionId/workbench/file", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const query = workbenchFileReadQuerySchema.safeParse(request.query);
    if (!params.success || !query.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          query: query.success ? undefined : query.error.flatten(),
        },
      });
    }
    try {
      return reply.send(
        await (query.data.preview
          ? fastify.services.chatSessions.getChatSessionWorkbenchFile(params.data.sessionId, query.data.path, {
              preview: true,
            })
          : fastify.services.chatSessions.getChatSessionWorkbenchFile(params.data.sessionId, query.data.path)),
      );
    } catch (error) {
      return query.data.preview
        ? sendRouteError(reply, error, request.log)
        : reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.put("/api/v1/chat/sessions/:sessionId/workbench/file", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = workbenchSaveFileBodySchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      const saved = await fastify.services.chatSessions.saveChatSessionWorkbenchFile(params.data.sessionId, body.data);
      await markMutationCommitted(request);
      return reply.send(saved);
    } catch (error) {
      await markMutationCommittedFromError(request, error);
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/workbench/file-operation/preview", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = workbenchFileOperationPreviewBodySchema.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: "Invalid file action review request." });
    try {
      return reply.send(
        await fastify.services.chatSessions.previewChatSessionWorkbenchFileOperation(params.data.sessionId, body.data),
      );
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/workbench/file-operation", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = workbenchFileOperationBodySchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      const result = await fastify.services.chatSessions.runChatSessionWorkbenchFileOperation(
        params.data.sessionId,
        body.data,
      );
      await markMutationCommitted(request);
      return reply.send(result);
    } catch (error) {
      await markMutationCommittedFromError(request, error);
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get("/api/v1/chat/sessions/:sessionId/workbench/file-diff", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const query = workbenchFileQuerySchema.safeParse(request.query);
    if (!params.success || !query.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          query: query.success ? undefined : query.error.flatten(),
        },
      });
    }
    try {
      return reply.send(
        await fastify.services.chatSessions.getChatSessionWorkbenchFileDiff(params.data.sessionId, query.data.path),
      );
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.get("/api/v1/chat/sessions/:sessionId/workbench/diff", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(await fastify.services.chatSessions.getChatSessionWorkbenchDiff(params.data.sessionId));
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.get("/api/v1/chat/sessions/:sessionId/workbench/output", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(
        projectChatWorkbenchExecutionForPublic(
          await fastify.services.chatSessions.getChatSessionWorkbenchOutput(params.data.sessionId),
        ),
      );
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/workbench/command", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = workbenchCommandRunBodySchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      return reply.send(
        projectChatWorkbenchExecutionForPublic(
          await fastify.services.chatSessions.runChatSessionWorkbenchCommand(params.data.sessionId, body.data),
        ),
      );
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/workbench/patch/apply", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = workbenchPatchApplyBodySchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      const result = await fastify.services.chatSessions.applyChatSessionWorkbenchPatch(
        params.data.sessionId,
        body.data,
      );
      if (result.applied) await markMutationCommitted(request);
      return reply.send(result);
    } catch (error) {
      await markMutationCommittedFromError(request, error);
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get("/api/v1/chat/sessions/:sessionId/workbench/patch/export", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(await fastify.services.chatSessions.exportChatSessionWorkbenchPatch(params.data.sessionId));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/workbench/revert-file", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = workbenchRevertFileBodySchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      const result = await fastify.services.chatSessions.revertChatSessionWorkbenchFile(
        params.data.sessionId,
        body.data,
      );
      await markMutationCommitted(request);
      return reply.send(result);
    } catch (error) {
      await markMutationCommittedFromError(request, error);
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/workbench/revert-all", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = workbenchRevertBodySchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      const result = await fastify.services.chatSessions.revertChatSessionWorkbenchChanges(
        params.data.sessionId,
        body.data,
      );
      await markMutationCommitted(request);
      return reply.send(result);
    } catch (error) {
      await markMutationCommittedFromError(request, error);
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get("/api/v1/chat/sessions/:sessionId/generated-artifacts", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const query = generatedArtifactsQuerySchema.safeParse(request.query ?? {});
    if (!params.success || !query.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          query: query.success ? undefined : query.error.flatten(),
        },
      });
    }
    try {
      return reply.send({
        items: (
          await fastify.services.chatSessions.listChatGeneratedArtifacts({
            ...query.data,
            sessionId: params.data.sessionId,
          })
        ).map(projectChatGeneratedArtifactForPublic),
      });
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/turns/:turnId/generated-artifact", async (request, reply) => {
    const params = sessionTurnParamsSchema.safeParse(request.params);
    const body = createGeneratedArtifactSchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      return reply.code(201).send({
        item: projectChatGeneratedArtifactForPublic(
          await fastify.services.chatSessions.createChatGeneratedArtifactFromTurn({
            sessionId: params.data.sessionId,
            turnId: params.data.turnId,
            supersedeLatest: body.data.supersedeLatest,
          }),
        ),
      });
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/chat/generated-artifacts/:artifactId/versions", async (request, reply) => {
    const params = artifactParamsSchema.safeParse(request.params);
    const body = createArtifactVersionSchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      return reply.code(201).send({
        item: projectChatGeneratedArtifactForPublic(
          await fastify.services.chatSessions.createChatGeneratedArtifactVersion(params.data.artifactId, body.data),
        ),
      });
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get("/api/v1/chat/document-patch-proposals", async (request, reply) => {
    const query = documentPatchProposalQuerySchema.safeParse(request.query ?? {});
    if (!query.success) return reply.code(400).send({ error: query.error.flatten() });
    try {
      return reply.send(await fastify.services.chatSessions.listDocumentPatchProposals(query.data));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get("/api/v1/chat/document-patch-proposals/:proposalId", async (request, reply) => {
    const params = documentPatchProposalParamsSchema.safeParse(request.params);
    const query = documentPatchProposalActionSchema.safeParse(request.query ?? {});
    if (!params.success || !query.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          query: query.success ? undefined : query.error.flatten(),
        },
      });
    }
    try {
      return reply.send({
        item: await fastify.services.chatSessions.getDocumentPatchProposal(
          params.data.proposalId,
          query.data.workspaceId,
        ),
      });
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/chat/document-patch-proposals", async (request, reply) => {
    const body = createDocumentPatchProposalSchema.safeParse(request.body ?? {});
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
    try {
      return reply.code(201).send({
        item: await fastify.services.chatSessions.createDocumentPatchProposal(body.data, resolveActorId(request)),
      });
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/chat/document-patch-proposals/:proposalId/apply", async (request, reply) => {
    const params = documentPatchProposalParamsSchema.safeParse(request.params);
    const body = documentPatchProposalActionSchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) return reply.code(400).send({ error: "Invalid proposal apply request." });
    try {
      return reply.send({
        item: await fastify.services.chatSessions.applyDocumentPatchProposal(
          params.data.proposalId,
          body.data.workspaceId,
          resolveActorId(request),
        ),
      });
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/chat/document-patch-proposals/:proposalId/reject", async (request, reply) => {
    const params = documentPatchProposalParamsSchema.safeParse(request.params);
    const body = documentPatchProposalActionSchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) return reply.code(400).send({ error: "Invalid proposal rejection request." });
    try {
      return reply.send({
        item: await fastify.services.chatSessions.rejectDocumentPatchProposal(
          params.data.proposalId,
          body.data.workspaceId,
          resolveActorId(request),
        ),
      });
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get("/api/v1/chat/sessions/:sessionId/knowledge-attachments", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send({
        items: await fastify.services.chatSessions.listChatThreadKnowledgeAttachments(params.data.sessionId),
      });
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/knowledge-attachments", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = attachKnowledgeSchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      return reply.code(201).send({
        item: await fastify.services.chatSessions.attachChatThreadKnowledgeAttachment(params.data.sessionId, body.data),
      });
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.delete("/api/v1/chat/sessions/:sessionId/knowledge-attachments/:attachmentId", async (request, reply) => {
    const params = z
      .object({
        sessionId: z.string().min(1),
        attachmentId: z.string().min(1),
      })
      .safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(
        await fastify.services.chatSessions.removeChatThreadKnowledgeAttachment(
          params.data.sessionId,
          params.data.attachmentId,
        ),
      );
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });
}

function resolveActorId(request: { authActorId?: string }): string {
  return request.authActorId?.trim() || "operator";
}
