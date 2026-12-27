import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import { CITADEL_WARD_APPROVAL_KIND_PREFIX } from "@goatcitadel/contracts";
import { approvalTargetLine } from "@goatcitadel/contracts/approval-target";
import {
  COMPANION_APPROVE_REFUSED_MESSAGE,
  companionSignedDecisionSchema,
  refuseCompanionNote,
  refuseCompanionReject,
} from "../services/companion-signed-approval.js";
import { timingSafeStringEqual } from "../services/crypto-equals.js";
import { DEVICE_ACCESS_APPROVAL_KIND } from "../services/device-access-helpers.js";
import {
  buildErrandPhoneApprovalView,
  readErrandPhoneScreenshot,
  type ErrandPhoneApprovalView,
  type ErrandScreenshotReads,
} from "../services/browser-errands/errand-phone-approval-view.js";
import { markMutationCommitted, markMutationCommittedFromError } from "../plugins/idempotency.js";
import { projectPublicSecretValue } from "../services/public-secret-projection.js";
import { sendRouteError } from "./_error-handler.js";
import { withRouteAccess } from "./route-access.js";

const chatOnlyModeSchema = z.enum(["chat", "cowork", "code"]).transform(() => "chat" as const);

const createSchema = z.object({
  kind: z.string().min(1),
  riskLevel: z.enum(["safe", "caution", "danger", "nuclear"]),
  payload: z.record(z.string(), z.unknown()),
  preview: z.record(z.string(), z.unknown()),
  linkage: z
    .object({
      sessionId: z.string().min(1).optional(),
      turnId: z.string().min(1).optional(),
      taskId: z.string().min(1).optional(),
      workspaceId: z.string().min(1).optional(),
      runId: z.string().min(1).optional(),
      durableRunId: z.string().min(1).optional(),
      proactiveRunId: z.string().min(1).optional(),
      originSurface: chatOnlyModeSchema.optional(),
      connectorId: z.string().min(1).optional(),
      traceId: z.string().min(1).optional(),
      toolName: z.string().min(1).optional(),
      actionType: z.string().min(1).optional(),
      permissionProfileId: z.string().min(1).optional(),
      localOperatorOverrideId: z.string().min(1).optional(),
    })
    .optional(),
  expiresAt: z.string().datetime().nullable().optional(),
  sourceConnectorId: z.string().min(1).optional(),
  sourceTraceId: z.string().min(1).optional(),
});

const resolveSchema = z.object({
  decision: z.enum(["approve", "reject", "edit"]),
  editedPayload: z.record(z.string(), z.unknown()).optional(),
  resolutionNote: z.string().optional(),
  /** A paired phone's signature over the decision; read only for a companion approve or edit. */
  signedDecision: companionSignedDecisionSchema.optional(),
});

// SECURITY (codex finding #21): The bulk-resolve route previously accepted
// `decision: "approve"`, which would let an authenticated principal (or an
// XSS in an operator session) approve and execute every pending dangerous
// action with a single request. There is no legitimate "approve everything
// pending" use case — each privileged action must be reviewed individually
// — so we restrict the bulk route to rejection. A future operator-only
// per-id bulk-approve route can be added with explicit confirmation and a
// hard batch cap; until then the absence of any bulk-approve path is the
// safer default.
const bulkResolveSchema = z.object({
  decision: z.literal("reject"),
  resolutionNote: z.string().optional(),
  status: z.literal("pending").optional(),
});

const remoteTokenSchema = z.object({
  connectorId: z
    .string()
    .trim()
    .min(1)
    .transform((connectorId) => (connectorId === "mission-control" ? "browser:mission-control" : connectorId)),
  expiresInMs: z
    .number()
    .int()
    .positive()
    .max(24 * 60 * 60 * 1000)
    .optional(),
});

const remoteResolveSchema = z.object({
  token: z.string().trim().min(1).max(4096),
  decision: z.enum(["approve", "reject", "edit"]),
  editedPayload: z.record(z.string(), z.unknown()).optional(),
  resolutionNote: z.string().max(4096).optional(),
});

const listQuerySchema = z
  .object({
    status: z.enum(["pending", "approved", "rejected", "edited"]).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100),
    cursor: z.string().min(1).optional(),
    workspaceId: z.string().trim().min(1).optional(),
    runId: z.string().trim().min(1).max(256).optional(),
    sessionId: z.string().trim().min(1).max(256).optional(),
  })
  .superRefine((input, context) => {
    if (input.runId && !input.workspaceId)
      context.addIssue({
        code: "custom",
        path: ["workspaceId"],
        message: "Workspace is required for run-linked approval history",
      });
    if (input.sessionId && !input.runId)
      context.addIssue({
        code: "custom",
        path: ["runId"],
        message: "Run is required for session-linked approval history",
      });
  });

const approvalParamsSchema = z.object({ approvalId: z.string().trim().min(1).max(256) });
const getQuerySchema = z.object({ workspaceId: z.string().min(1).optional() });

const MAX_REMOTE_APPROVAL_TOKEN_LENGTH = 4096;
const REMOTE_APPROVAL_CREATE_TOKEN_HEADER = "x-goatcitadel-approval-create-token";

export const approvalsRoutes: FastifyPluginAsync = async (fastify) => {
  const resolveActorId = (request: ApprovalActorRequest) => resolveApprovalActorId(request);
  const operatorOnly = withRouteAccess(fastify, "operator");
  const operatorOrCompanion = withRouteAccess(fastify, "operator-or-companion");
  const approvals = fastify.services.approvals;

  fastify.post(
    "/api/v1/approvals",
    {
      config: {
        goatcitadelRouteAccessClass: "webhook",
        rateLimit: {
          max: 180,
        },
      },
    },
    async (request, reply) => {
      const parsed = createSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.flatten() });
      }

      const ingress = validateApprovalCreateIngress(request, parsed.data);
      if (!ingress.ok) {
        return reply.code(ingress.statusCode).send({ error: ingress.error });
      }

      if (!request.idempotencyKey?.trim()) {
        return reply.code(400).send({
          error: "Idempotency-Key header is required for approval creation.",
        });
      }

      if (ingress.kind === "remote" && (!parsed.data.sourceConnectorId || !parsed.data.sourceTraceId)) {
        return reply.code(400).send({
          error: "Remote approval creation requires sourceConnectorId and sourceTraceId.",
        });
      }

      // Without the device's own request behind it, no decision could settle it and it would stay in every Inbox.
      if (parsed.data.kind === DEVICE_ACCESS_APPROVAL_KIND) {
        return reply.code(400).send({
          error: "Device access must be requested by the device itself, through POST /api/v1/auth/device-requests.",
        });
      }
      // The same holds without the sealed request a rule puts behind it, and the wording would be the caller's own.
      if (parsed.data.kind.startsWith(CITADEL_WARD_APPROVAL_KIND_PREFIX)) {
        return reply
          .code(400)
          .send({ error: "Only a Citadel rule can ask for this approval, when it holds an action." });
      }

      const { sourceConnectorId, sourceTraceId, ...approvalInput } = parsed.data;
      const linkage = {
        ...(approvalInput.linkage ?? {}),
        ...(sourceConnectorId ? { connectorId: sourceConnectorId } : {}),
        ...(sourceTraceId ? { traceId: sourceTraceId } : {}),
      };

      try {
        const approval = await approvals.createApproval({
          ...approvalInput,
          ...(Object.keys(linkage).length > 0 ? { linkage } : {}),
        });
        await markMutationCommitted(request);
        return reply.code(201).send(projectApprovalPublicResponse(approval));
      } catch (error) {
        await markMutationCommittedFromError(request, error);
        return sendRouteError(reply, error, request.log);
      }
    },
  );

  fastify.get("/api/v1/approvals", operatorOrCompanion, async (request, reply) => {
    const parsed = listQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }

    try {
      const pagedApprovals = approvals as typeof approvals & {
        listApprovalsPage?: (input: {
          status?: "pending" | "approved" | "rejected" | "edited";
          limit?: number;
          cursor?: string;
          workspaceId?: string;
          runId?: string;
          sessionId?: string;
        }) => Promise<{ items: unknown[]; nextCursor?: string }>;
      };
      if (parsed.data.runId && !pagedApprovals.listApprovalsPage)
        return reply.code(503).send({ error: "Run-linked approval history is unavailable." });
      if (request.authActorSource === "companion") {
        reply.header("Cache-Control", "private, no-store");
      }
      return reply.send(
        projectApprovalPublicResponse(
          pagedApprovals.listApprovalsPage
            ? await pagedApprovals.listApprovalsPage({
                status: parsed.data.status,
                limit: parsed.data.limit,
                cursor: parsed.data.cursor,
                workspaceId: parsed.data.workspaceId,
                ...(parsed.data.runId ? { runId: parsed.data.runId, sessionId: parsed.data.sessionId } : {}),
              })
            : {
                items: await approvals.listApprovals(parsed.data.status, parsed.data.limit, parsed.data.workspaceId),
              },
        ),
      );
    } catch (error) {
      await markMutationCommittedFromError(request, error);
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get("/api/v1/approvals/:approvalId", operatorOrCompanion, async (request, reply) => {
    const params = approvalParamsSchema.safeParse(request.params);
    const query = getQuerySchema.safeParse(request.query ?? {});
    if (!params.success || !query.success) {
      return reply.code(400).send({ error: "Invalid approval read." });
    }
    const companion = request.authActorSource === "companion";
    if (companion) {
      // Set before the read, so a failed read is not cached either.
      reply.header("Cache-Control", "private, no-store");
    }
    try {
      const approval = await approvals.getApproval(params.data.approvalId, query.data.workspaceId);
      const projected = projectApprovalPublicResponse(approval);
      if (!companion) {
        const targetLabel = approvalTargetLine(projected.kind, projected.preview) ?? null;
        return reply.send({ ...projected, targetLabel, observedAt: new Date().toISOString() });
      }
      // Only the paired phone gets an errand's plain line and spotlight screenshot.
      const errandPhoneView = await buildErrandPhoneApprovalView(
        approval,
        errandScreenshotReads(fastify),
        query.data.workspaceId,
      );
      return reply.send(
        errandPhoneView ? { ...projected, errandPhoneView: projectErrandPhoneViewText(errandPhoneView) } : projected,
      );
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get(
    "/api/v1/approvals/:approvalId/errand-screenshot",
    withRouteAccess(fastify, "companion", {
      // Run before access/validation/read failures, so sensitive images and their failures cannot be cached.
      onRequest: async (_request, reply) => {
        reply.header("Cache-Control", "private, no-store");
      },
      onSend: async (_request, reply, payload) => {
        reply.header("Cache-Control", "private, no-store");
        return payload;
      },
      // Bound repeated multi-MiB image responses more tightly than ordinary metadata reads.
      config: { rateLimit: { max: 60 } },
    }),
    async (request, reply) => {
      const params = approvalParamsSchema.safeParse(request.params);
      const query = getQuerySchema.safeParse(request.query ?? {});
      if (!params.success || !query.success) {
        return reply.code(400).send({ error: "Invalid approval read." });
      }
      try {
        const approval = await approvals.getApproval(params.data.approvalId, query.data.workspaceId);
        const bytes = await readErrandPhoneScreenshot(approval, errandScreenshotReads(fastify));
        if (bytes) {
          return reply.type("image/png").header("X-Content-Type-Options", "nosniff").send(bytes);
        }
      } catch {
        // Intentionally use the same 404 below for missing/scope/read failures; owner errors may contain secrets.
      }
      return reply.code(404).send({ error: "Errand screenshot unavailable." });
    },
  );

  fastify.post("/api/v1/approvals/bulk-resolve", operatorOnly, async (request, reply) => {
    const parsed = bulkResolveSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }

    try {
      const result = await approvals.resolveApprovalsBulk({
        ...parsed.data,
        resolvedBy: resolveActorId(request),
      });
      await markMutationCommitted(request);
      return reply.send(projectApprovalPublicResponse(result));
    } catch (error) {
      await markMutationCommittedFromError(request, error);
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/approvals/:approvalId/resolve", operatorOrCompanion, async (request, reply) => {
    const params = z.object({ approvalId: z.guid() }).safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: "Invalid approval ID format." });
    }
    const approvalId = params.data.approvalId;
    const parsed = resolveSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const { signedDecision, ...decisionInput } = parsed.data;

    try {
      if (request.authActorSource === "companion") {
        const refusal =
          decisionInput.decision === "reject"
            ? refuseCompanionReject(decisionInput)
            : await refuseUnsignedCompanionDecision(fastify, request, approvalId, {
                decision: decisionInput.decision,
                editedPayload: decisionInput.editedPayload,
                resolutionNote: decisionInput.resolutionNote,
                signedDecision,
              });
        if (refusal) {
          return reply.code(refusal.statusCode).send({ error: refusal.error });
        }
      }
      const result = await approvals.resolveApproval(approvalId, {
        ...decisionInput,
        resolvedBy: resolveActorId(request),
      });
      await markMutationCommitted(request);
      return reply.send(projectApprovalPublicResponse(result));
    } catch (error) {
      await markMutationCommittedFromError(request, error);
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/approvals/:approvalId/remote-token", operatorOnly, async (request, reply) => {
    const params = z.object({ approvalId: z.guid() }).safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: "Invalid approval ID format." });
    }
    const parsed = remoteTokenSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }

    try {
      const token = await approvals.createApprovalRemoteActionToken(params.data.approvalId, {
        connectorId: parsed.data.connectorId,
        expiresInMs: parsed.data.expiresInMs,
        issuedBy: resolveActorId(request),
      });
      await markMutationCommitted(request);
      return reply.header("Cache-Control", "private, no-store").code(201).send(token);
    } catch (error) {
      await markMutationCommittedFromError(request, error);
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post(
    "/api/v1/approvals/remote-resolve",
    withRouteAccess(fastify, "public", {
      bodyLimit: 64 * 1024,
      config: {
        rateLimit: {
          max: 20,
          allowList: () => false,
        },
      },
    }),
    async (request, reply) => {
      const parsed = remoteResolveSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.flatten() });
      }

      try {
        const result = await approvals.resolveApprovalWithRemoteToken({
          ...parsed.data,
          connectorId: "browser:mission-control",
        });
        await markMutationCommitted(request);
        return reply.send(projectApprovalPublicResponse(result));
      } catch (error) {
        await markMutationCommittedFromError(request, error);
        return sendRouteError(reply, error, request.log);
      }
    },
  );

  fastify.get("/api/v1/approvals/:approvalId/replay", operatorOnly, async (request, reply) => {
    const params = z.object({ approvalId: z.guid() }).safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: "Invalid approval ID format." });
    }
    const approvalId = params.data.approvalId;
    try {
      return reply.send(
        projectApprovalPublicResponse(await approvals.getApprovalReplay(approvalId, resolveActorId(request))),
      );
    } catch (error) {
      await markMutationCommittedFromError(request, error);
      return sendRouteError(reply, error, request.log);
    }
  });
};

function projectApprovalPublicResponse<T>(value: T): T {
  return projectPublicSecretValue(value);
}

function isOperatorAuthenticatedRequest(request: { authActorSource?: string }): boolean {
  return (
    request.authActorSource === "token" || request.authActorSource === "basic" || request.authActorSource === "loopback"
  );
}

function validateApprovalCreateIngress(
  request: {
    headers: Record<string, unknown>;
    authActorSource?: string;
    ip?: string;
    ips?: string[];
    raw: { socket: { remoteAddress?: string | null } };
  },
  input: { sourceConnectorId?: string; sourceTraceId?: string },
): { ok: true; kind: "local" | "operator" | "remote" } | { ok: false; statusCode: 401 | 403; error: string } {
  if (isOperatorAuthenticatedRequest(request)) {
    return { ok: true, kind: "operator" };
  }

  const configuredToken = resolveRemoteApprovalCreateToken();
  if (!configuredToken) {
    return {
      ok: false,
      statusCode: 403,
      error: "Remote approval creation is disabled because no scoped approval-create token is configured.",
    };
  }

  const providedToken = readHeader(request.headers[REMOTE_APPROVAL_CREATE_TOKEN_HEADER]);
  if (!providedToken || !timingSafeStringEqual(providedToken, configuredToken)) {
    return {
      ok: false,
      statusCode: 401,
      error: "A valid scoped approval-create token is required for remote approval creation.",
    };
  }

  if (!input.sourceConnectorId || !input.sourceTraceId) {
    return {
      ok: false,
      statusCode: 403,
      error: "Remote approval creation requires sourceConnectorId and sourceTraceId.",
    };
  }

  return { ok: true, kind: "remote" };
}

function resolveRemoteApprovalCreateToken(): string | undefined {
  const envName = process.env.GOATCITADEL_REMOTE_APPROVAL_CREATE_TOKEN_ENV?.trim();
  const fromNamedEnv = envName ? process.env[envName]?.trim() : undefined;
  return fromNamedEnv || process.env.GOATCITADEL_REMOTE_APPROVAL_CREATE_TOKEN?.trim() || undefined;
}

function readHeader(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_REMOTE_APPROVAL_TOKEN_LENGTH) {
    return undefined;
  }
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * A paired phone may approve or edit only with a verified signature from its grant's active approval key, and only
 * while the signed approvals switch is on (off in shipped builds). The approval must still be waiting: its one-time
 * move out of `pending` is what makes each signed decision, and so each nonce, usable once. Device access requests
 * stay operator-only. Returns the refusal, or undefined to go on.
 */
async function refuseUnsignedCompanionDecision(
  fastify: FastifyInstance,
  request: FastifyRequest,
  approvalId: string,
  input: {
    decision: "approve" | "edit";
    editedPayload?: Record<string, unknown>;
    resolutionNote?: string;
    signedDecision?: z.infer<typeof companionSignedDecisionSchema>;
  },
): Promise<{ statusCode: number; error: string } | undefined> {
  const mobile = fastify.services.mobile as Partial<typeof fastify.services.mobile> | undefined;
  if (!mobile?.admitSignedCompanionDecision) {
    return { statusCode: 403, error: COMPANION_APPROVE_REFUSED_MESSAGE };
  }
  const admission = await mobile.admitSignedCompanionDecision({
    approvalId,
    decision: input.decision,
    editedPayload: input.editedPayload,
    grantId: request.authGrantId,
    companionSessionId: request.authCompanionSessionId,
    signedDecision: input.signedDecision,
  });
  if (!admission.admitted) {
    return { statusCode: admission.statusCode, error: admission.error };
  }
  const noteRefusal = refuseCompanionNote(input.resolutionNote);
  if (noteRefusal) {
    return noteRefusal;
  }
  const approval = await fastify.services.approvals.getApproval(approvalId);
  if (approval.kind === DEVICE_ACCESS_APPROVAL_KIND) {
    return { statusCode: 403, error: "Device access requests are approved at the PC." };
  }
  if (approval.status !== "pending") {
    return { statusCode: 409, error: "This approval was already answered, so the phone's decision was not used." };
  }
  return undefined;
}

/**
 * The phone view's text goes through the same public secret projection as the rest of the response, so its line and
 * page never show what `preview` redacts. The screenshot is bytes the approval recorded by sha256, not text.
 */
function projectErrandPhoneViewText(view: ErrandPhoneApprovalView): ErrandPhoneApprovalView {
  const text = projectApprovalPublicResponse({ line: view.line, ...(view.page ? { page: view.page } : {}) });
  return { ...view, line: text.line, ...(text.page ? { page: text.page } : {}) };
}

/** The errand screenshot reads, through the chat attachments owner; absent attachments mean no screenshot. */
function errandScreenshotReads(fastify: FastifyInstance): ErrandScreenshotReads {
  const attachments = fastify.services.chatAttachments;
  return {
    record: async (attachmentId) => {
      if (!attachments?.getChatAttachment) throw new Error("Chat attachments are unavailable.");
      return await attachments.getChatAttachment(attachmentId);
    },
    bytes: async (attachmentId, options) => {
      if (!attachments?.readChatAttachmentContent) throw new Error("Chat attachments are unavailable.");
      return (await attachments.readChatAttachmentContent(attachmentId, options)).bytes;
    },
  };
}

interface ApprovalActorRequest {
  authActorId?: string;
  authDeviceId?: string;
  authCompanionSessionId?: string;
  ip?: string;
}

// Server-stamp the resolving actor for audit fidelity. In the default
// `auth.mode === "none"` deployment the auth plugin collapses `authActorId`
// to the generic literal `auth:none`, which erases who acted. Prefer a more
// specific, attributable identity when the request carries one — a companion
// session id or a paired device id — before falling back to the generic actor
// or the request IP. This is purely additive precision; it never widens
// authorization (the route guards already ran) and never trusts a
// client-supplied `resolvedBy`.
export function resolveApprovalActorId(request: ApprovalActorRequest): string {
  const companionSessionId = request.authCompanionSessionId?.trim();
  if (companionSessionId) {
    return `companion:${companionSessionId}`;
  }
  const deviceId = request.authDeviceId?.trim();
  if (deviceId) {
    return `device:${deviceId}`;
  }
  // `authActorId` (including the generic `auth:none`) is the next-best
  // attribution; only when it is entirely absent do we fall back to the IP.
  const actorId = request.authActorId?.trim();
  if (actorId) {
    return actorId;
  }
  return `ip:${request.ip ?? "unknown"}`;
}
