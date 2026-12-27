/* eslint-disable max-lines -- Chat message admission keeps send, retry, edit, and stream request schemas with their shared route registration so turn-policy validation cannot drift. */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  ConflictError,
  MOBILE_NATIVE_CAPABILITY_IDS,
  NotFoundError,
  type ChatSendMessageRequest,
  type ChatStreamChunk,
  type RoutingPreflightRequest,
  type RoutingPreflightResult,
} from "@goatcitadel/contracts";
import type { OperatorDeskSendResult, OperatorDeskTurnResponse } from "../services/channel-desk-turn.js";
import { z } from "zod";
import { sendRouteError } from "./_error-handler.js";
import { providerFallbackPreferenceSchema } from "./chat.provider-fallback-schema.js";
import { routedContextRefsSchema } from "./chat.routed-context-schema.js";
import {
  projectChatContextManifestForPublic,
  projectChatHistoryMessageForPublic,
  projectChatMessageForPublic,
} from "../services/chat-secret-projection.js";
import {
  sessionParamsSchema,
  turnParamsSchema,
  streamResumeQuerySchema,
  streamSseReply,
  sendChatWriteError,
  assertChatPolicyScope,
} from "./chat.shared.js";
import {
  commitMutationIdempotencyAlongsideCanonicalWrite,
  markMutationCommitted,
  markMutationCommittedFromError,
} from "../plugins/idempotency.js";
import { projectAndCapChatHistoryWindow, projectChatHistoryContinuation } from "../services/chat-history-service.js";
import { withRouteAccess } from "./route-access.js";
import {
  rejectExternalTranscriptRead,
  resolveAuthenticatedOperatorAdmissionContext,
  resolveExternalCompanionAdmissionContext,
  resolveSendAdmissionArgs,
} from "./session-control-request-context.js";
import { registerChatSecureConfigurationRoute } from "./chat.secure-configuration.js";
import type { CallerPolicyScope } from "../services/chat-policy-scope-service.js";

const listMessagesSchema = z.object({
  limit: z.coerce.number().int().positive().max(1000).default(200),
  cursor: z.string().optional(),
});

const chatHistoryReadSchema = z
  .object({
    workspaceId: z.string().trim().min(1),
    limit: z.coerce.number().int().positive().max(101).default(21),
    cursor: z.string().trim().min(1).optional(),
    cursorSequence: z.coerce.number().int().positive().safe().optional(),
    direction: z.enum(["older", "newer"]).optional(),
    offset: z.coerce.number().int().nonnegative().max(1_000_000).optional(),
    snapshotMaxSequence: z.coerce.number().int().positive().safe().optional(),
    snapshotMessageCount: z.coerce.number().int().nonnegative().safe().optional(),
    messageId: z.string().trim().min(1).optional(),
    sequence: z.coerce.number().int().positive().safe().optional(),
    maxBytes: z.coerce.number().int().min(1_024).max(1_048_576).default(65_536),
  })
  .superRefine((value, context) => {
    if (value.cursor !== undefined && value.offset !== undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "cursor and offset cannot be used together",
        path: ["cursor"],
      });
    }
    if ((value.messageId === undefined) !== (value.sequence === undefined)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "messageId and sequence are required together",
        path: [value.messageId === undefined ? "messageId" : "sequence"],
      });
    }
    if (value.messageId !== undefined && (value.cursor !== undefined || value.offset !== undefined)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "anchored history cannot be combined with cursor or offset",
        path: [value.cursor !== undefined ? "cursor" : "offset"],
      });
    }
    const continuationFields = [value.direction, value.cursorSequence].filter((item) => item !== undefined).length;
    if (
      continuationFields > 0 &&
      (value.direction === undefined || value.cursor === undefined || value.cursorSequence === undefined)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "direction, cursor, and cursorSequence are required together",
        path: [value.direction === undefined ? "direction" : value.cursor === undefined ? "cursor" : "cursorSequence"],
      });
    }
    if (value.direction !== undefined && (value.offset !== undefined || value.messageId !== undefined)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "history continuation cannot be combined with offset or anchor identity",
        path: [value.offset !== undefined ? "offset" : "messageId"],
      });
    }
    if (value.snapshotMaxSequence !== undefined && value.offset === undefined && value.direction === undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "snapshotMaxSequence requires offset pagination",
        path: ["snapshotMaxSequence"],
      });
    }
    if (value.snapshotMessageCount !== undefined && value.offset === undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "snapshotMessageCount requires offset pagination",
        path: ["snapshotMessageCount"],
      });
    }
    if (value.direction !== undefined && value.snapshotMaxSequence === undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "snapshotMaxSequence is required for history continuation",
        path: ["snapshotMaxSequence"],
      });
    }
  });

const chatThreadQuerySchema = z.object({
  includeDecisionTrace: z
    .enum(["true", "false", "1", "0"])
    .transform((value) => value === "true" || value === "1")
    .optional(),
});

const capabilityProfileQuerySchema = z.object({
  workspaceId: z.string().trim().min(1).optional(),
});

const routeDecisionSchema = z.object({
  action: z.enum(["send", "retry", "edit"]),
  turnId: z.string().optional(),
  issuedAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  requestedProviderId: z.string().optional(),
  requestedModel: z.string().optional(),
  effectiveProviderId: z.string().optional(),
  effectiveModel: z.string().optional(),
  selectionSource: z.enum(["manual", "session", "global", "citadel_ward_route_local"]),
  normalizationReason: z.string().optional(),
  providerFallback: providerFallbackPreferenceSchema.optional(),
  fallbackTargets: z
    .array(z.object({ providerId: z.string(), model: z.string() }).strict())
    .max(3)
    .optional(),
  fallbackPreferenceSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  fallbackPolicy: z.enum(["off", "armed"]),
  fallbackResult: z.enum(["not_applicable", "same_boundary", "local_to_cloud", "cloud_to_local"]),
  runtimeReachability: z.enum(["not_checked", "reachable", "unreachable", "models_unavailable"]),
  runtimeClass: z.enum(["local", "cloud", "unknown"]),
  blockedReason: z.string().optional(),
  degradedReason: z.string().optional(),
  wardReasonCode: z
    .enum(["citadel_ward_route_local", "citadel_ward_route_local_unavailable", "citadel_ward_deny"])
    .optional(),
  wardCitadelId: z.string().optional(),
  capabilityFingerprint: z.string().min(1).optional(),
  capabilityContentHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  capabilityProfileSchemaVersion: z.literal("chat.turn.capability-profile.v1").optional(),
  capabilityCompactionDimensionHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  fingerprint: z.string().min(1),
});

const mobileCapabilityIdSchema = z.enum(MOBILE_NATIVE_CAPABILITY_IDS);
const chatOnlyModeSchema = z.enum(["chat", "cowork", "code"]).transform(() => "chat" as const);
const workspaceSnapshotRequestSchema = z
  .object({ capture: z.literal(true), requestId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/u) })
  .strict();

const sideChatContextSchema = z.object({
  parentSessionId: z.string().min(1),
  originSurface: chatOnlyModeSchema,
  selectedTurnId: z.string().min(1).optional(),
  recentTurnLimit: z.coerce.number().int().positive().max(12).optional(),
});

const mobileContextSchema = z.object({
  contextId: z.string().trim().min(1).optional(),
  capabilityId: mobileCapabilityIdSchema,
  capturedAt: z.string().datetime(),
  expiresAt: z.string().datetime().optional(),
  sensitivity: z.enum(["low", "moderate", "high"]),
  summary: z.string().trim().min(1),
  structuredFields: z.record(z.string(), z.string()),
  attachmentIds: z.array(z.string().trim().min(1)).optional(),
  userVisibleReason: z.string().trim().min(1),
  provenance: z
    .object({
      platform: z.enum(["android", "ios", "web", "unknown"]).optional(),
      appVersion: z.string().trim().min(1).optional(),
      deviceId: z.string().trim().min(1).optional(),
      grantId: z.string().trim().min(1).optional(),
      companionSessionId: z.string().trim().min(1).optional(),
      sessionId: z.string().trim().min(1).optional(),
      source: z.enum(["mobile_app", "native_module", "gateway"]).optional(),
    })
    .optional(),
});

const sendMessageSchema = z.object({
  content: z.string().min(1),
  expectedChatApprovalModeRevision: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  workspaceSnapshot: workspaceSnapshotRequestSchema.optional(),
  templateInvocation: z
    .object({
      ownerKind: z.enum(["prompt_pack", "agent_preset"]),
      ownerId: z.string().min(1),
      ownerRevision: z.string().min(1),
      templateId: z.string().min(1).optional(),
      schemaHash: z.string().regex(/^[a-f0-9]{64}$/u),
      values: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
    })
    .strict()
    .optional(),
  parts: z
    .array(
      z.union([
        z.object({
          type: z.literal("text"),
          text: z.string().min(1),
        }),
        z.object({
          type: z.literal("image_ref"),
          attachmentId: z.string().min(1),
          mimeType: z.string().optional(),
          detail: z.enum(["low", "high", "auto"]).optional(),
        }),
        z.object({
          type: z.literal("audio_ref"),
          attachmentId: z.string().min(1),
          mimeType: z.string().optional(),
        }),
        z.object({
          type: z.literal("video_ref"),
          attachmentId: z.string().min(1),
          mimeType: z.string().optional(),
        }),
        z.object({
          type: z.literal("file_ref"),
          attachmentId: z.string().min(1),
          mimeType: z.string().optional(),
        }),
      ]),
    )
    .optional(),
  mobileContext: z.array(mobileContextSchema).max(12).optional(),
  contextRefs: routedContextRefsSchema.optional(),
  providerId: z.string().optional(),
  model: z.string().optional(),
  routeDecision: routeDecisionSchema.optional(),
  useMemory: z.boolean().optional(),
  attachments: z.array(z.string()).optional(),
  mode: chatOnlyModeSchema.optional(),
  permissionProfileId: z.string().min(1).optional(),
  localOperatorOverrideId: z.string().min(1).optional(),
  policyRunId: z.string().min(1).optional(),
  policyTaskId: z.string().min(1).optional(),
  fullWebAccess: z.boolean().optional(),
  webMode: z.enum(["auto", "off", "quick", "deep"]).optional(),
  memoryMode: z.enum(["auto", "on", "off"]).optional(),
  thinkingLevel: z.enum(["off", "minimal", "standard", "extended", "deep", "max", "ultra"]).optional(),
  speedMode: z.enum(["standard", "fast"]).optional(),
  subagentPolicy: z.enum(["off", "ask_when_useful", "auto_when_useful"]).optional(),
  modelCouncil: z
    .object({
      enabled: z.literal(true),
    })
    .strict()
    .optional(),
  commandText: z.string().optional(),
  prefsOverride: z
    .object({
      mode: chatOnlyModeSchema.optional(),
      providerId: z.string().optional(),
      model: z.string().optional(),
      imageProviderId: z.string().optional(),
      imageModel: z.string().optional(),
      webMode: z.enum(["auto", "off", "quick", "deep"]).optional(),
      memoryMode: z.enum(["auto", "on", "off"]).optional(),
      thinkingLevel: z.enum(["off", "minimal", "standard", "extended", "deep", "max", "ultra"]).optional(),
      speedMode: z.enum(["standard", "fast"]).optional(),
      subagentPolicy: z.enum(["off", "ask_when_useful", "auto_when_useful"]).optional(),
      toolAutonomy: z.enum(["safe_auto", "manual"]).optional(),
      visionFallbackModel: z.string().optional(),
      providerFallback: providerFallbackPreferenceSchema.nullable().optional(),
      orchestrationEnabled: z.boolean().optional(),
      orchestrationIntensity: z.enum(["minimal", "balanced", "deep"]).optional(),
      orchestrationVisibility: z.enum(["hidden", "summarized", "expandable", "explicit"]).optional(),
      orchestrationProviderPreference: z.enum(["speed", "quality", "balanced", "low_cost"]).optional(),
      orchestrationReviewDepth: z.enum(["off", "standard", "strict"]).optional(),
      orchestrationParallelism: z.enum(["auto", "sequential", "parallel"]).optional(),
      codeAutoApply: z.enum(["manual", "low_risk_auto", "aggressive_auto"]).optional(),
      proactiveMode: z.enum(["off", "suggest", "auto_safe", "auto_full"]).optional(),
      autonomyBudget: z
        .object({
          maxActionsPerHour: z.coerce.number().int().positive().max(200).optional(),
          maxActionsPerTurn: z.coerce.number().int().positive().max(25).optional(),
          cooldownSeconds: z.coerce.number().int().min(0).max(3600).optional(),
        })
        .optional(),
      retrievalMode: z.enum(["standard", "layered"]).optional(),
      reflectionMode: z.enum(["off", "on"]).optional(),
    })
    .optional(),
  sideChatContext: sideChatContextSchema.optional(),
});

const retryTurnSchema = sendMessageSchema
  .omit({ expectedChatApprovalModeRevision: true })
  .omit({ templateInvocation: true, workspaceSnapshot: true })
  .partial()
  .extend({ content: z.string().optional() });

const editTurnSchema = sendMessageSchema.omit({
  expectedChatApprovalModeRevision: true,
  templateInvocation: true,
  workspaceSnapshot: true,
});

function stampChatOperatorContext<TInput extends Partial<ChatSendMessageRequest>>(
  request: FastifyRequest,
  input: TInput,
): TInput {
  return {
    ...input,
    operatorId: request.authActorId,
    authActorId: request.authActorId,
    authActorSource: request.authActorSource,
  } as TInput;
}

const routePreflightSchema = z.object({
  action: z.enum(["send", "retry", "edit"]),
  turnId: z.string().optional(),
  content: z.string().optional(),
  workspaceSnapshot: workspaceSnapshotRequestSchema.optional(),
  providerId: z.string().optional(),
  model: z.string().optional(),
  providerFallback: providerFallbackPreferenceSchema.nullable().optional(),
  mode: chatOnlyModeSchema.optional(),
  webMode: z.enum(["auto", "off", "quick", "deep"]).optional(),
  memoryMode: z.enum(["auto", "on", "off"]).optional(),
  thinkingLevel: z.enum(["off", "minimal", "standard", "extended", "deep", "max", "ultra"]).optional(),
  speedMode: z.enum(["standard", "fast"]).optional(),
  subagentPolicy: z.enum(["off", "ask_when_useful", "auto_when_useful"]).optional(),
  prefsOverride: sendMessageSchema.shape.prefsOverride,
  permissionProfileId: z.string().min(1).optional(),
  localOperatorOverrideId: z.string().min(1).optional(),
  policyRunId: z.string().min(1).optional(),
  policyTaskId: z.string().min(1).optional(),
  fullWebAccess: z.boolean().optional(),
});

const cancelTurnSchema = z.object({
  cancelledBy: z.string().min(1).optional(),
});

const answerUserInputPromptSchema = z
  .object({
    response: z.discriminatedUnion("kind", [
      z
        .object({
          kind: z.literal("single_select"),
          optionId: z.string().trim().min(1).max(256),
        })
        .strict(),
      z
        .object({
          kind: z.literal("text"),
          text: z.string().trim().min(1).max(20_000),
        })
        .strict(),
    ]),
    // Compatibility-only input. The Gateway intentionally ignores this value
    // and derives responder identity from authenticated request decorations.
    responder: z
      .object({
        actorId: z.string().min(1),
        authActorSource: z.enum([
          "none",
          "token",
          "basic",
          "loopback",
          "sse",
          "device",
          "companion",
          "a2a_peer",
          "mesh_node",
        ]),
      })
      .strict()
      .optional(),
  })
  .strict();

export function registerChatMessageRoutes(fastify: FastifyInstance): void {
  // HX-411: the reviewed bounded transcript reads and the canonical send routes
  // are the only Chat surface an external `session_control_client` companion may
  // reach. The operator branch is unchanged; the external branch is gated on
  // exact purpose (central guard), session binding, and — for transcript reads —
  // delegated `read`, or — for sends — a signed request, control token, `send`,
  // generation, and live lease enforced during canonical admission.
  const operatorOrCompanionRoute = withRouteAccess(fastify, "operator-or-session-control-companion");
  const assertPolicyScope = async (sessionId: string, scope: CallerPolicyScope) =>
    await assertChatPolicyScope(fastify, sessionId, scope);

  fastify.get("/api/v1/chat/sessions/:sessionId/messages", operatorOrCompanionRoute, async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    reply.header("pragma", "no-cache");
    const params = sessionParamsSchema.safeParse(request.params);
    const query = listMessagesSchema.safeParse(request.query);
    if (!params.success || !query.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          query: query.success ? undefined : query.error.flatten(),
        },
      });
    }
    if (await rejectExternalTranscriptRead(fastify, request, reply, params.data.sessionId)) {
      return reply;
    }
    try {
      const items = await fastify.services.chatMessages.listChatMessages(
        params.data.sessionId,
        query.data.limit,
        query.data.cursor,
      );
      return reply.send({ items: items.map(projectChatMessageForPublic) });
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.get("/api/v1/chat/sessions/:sessionId/history", operatorOrCompanionRoute, async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    reply.header("pragma", "no-cache");
    const params = sessionParamsSchema.safeParse(request.params);
    const query = chatHistoryReadSchema.safeParse(request.query);
    if (!params.success || !query.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          query: query.success ? undefined : query.error.flatten(),
        },
      });
    }
    if (await rejectExternalTranscriptRead(fastify, request, reply, params.data.sessionId)) {
      return reply;
    }
    try {
      if (
        query.data.direction !== undefined &&
        query.data.cursor !== undefined &&
        query.data.cursorSequence !== undefined &&
        query.data.snapshotMaxSequence !== undefined
      ) {
        const raw = await fastify.services.chatMessages.readChatHistoryContinuation({
          workspaceId: query.data.workspaceId,
          sessionId: params.data.sessionId,
          direction: query.data.direction,
          cursorMessageId: query.data.cursor,
          cursorSequence: query.data.cursorSequence,
          snapshotMaxSequence: query.data.snapshotMaxSequence,
          limit: query.data.limit,
        });
        return reply.send(projectChatHistoryContinuation(raw, query.data.maxBytes, projectChatHistoryMessageForPublic));
      }
      if (query.data.messageId !== undefined && query.data.sequence !== undefined) {
        const raw = await fastify.services.chatMessages.readChatHistoryWindow(
          {
            workspaceId: query.data.workspaceId,
            sessionId: params.data.sessionId,
            messageId: query.data.messageId,
            sequence: query.data.sequence,
          },
          query.data.limit,
        );
        return reply.send(projectAndCapChatHistoryWindow(raw, query.data.maxBytes, projectChatHistoryMessageForPublic));
      }
      const page = await fastify.services.chatMessages.listChatMessagePage({
        workspaceId: query.data.workspaceId,
        sessionId: params.data.sessionId,
        limit: query.data.limit,
        cursor: query.data.cursor,
        offset: query.data.offset,
        snapshotMaxSequence: query.data.snapshotMaxSequence,
        snapshotMessageCount: query.data.snapshotMessageCount,
      });
      return reply.send({
        ...page,
        items: page.items.map(projectChatHistoryMessageForPublic),
      });
    } catch (error) {
      return reply.code(error instanceof NotFoundError ? 404 : 400).send({ error: (error as Error).message });
    }
  });

  fastify.get(
    "/api/v1/chat/sessions/:sessionId/core-state",
    withRouteAccess(fastify, "operator"),
    async (request, reply) => {
      reply.header("cache-control", "private, no-store");
      reply.header("pragma", "no-cache");
      const params = sessionParamsSchema.safeParse(request.params);
      const query = z
        .object({ includeThread: z.enum(["true", "false"]).default("true") })
        .strict()
        .safeParse(request.query ?? {});
      if (!params.success || !query.success)
        return reply.code(400).send({ error: "Invalid conversation core-state request." });
      try {
        const sessionId = params.data.sessionId;
        const [thread, binding, prefs] = await Promise.all([
          query.data.includeThread === "true"
            ? fastify.services.chatMessages.getChatThread(sessionId, {
                includeDecisionTrace: false,
                ...(request.headers.prefer === "goatcitadel-recent-turns" ? { initialWindow: true } : {}),
              })
            : undefined,
          fastify.services.chatSessions.getChatSessionBinding(sessionId),
          fastify.services.chatSupport.getChatSessionPrefs(sessionId),
        ]);
        return reply.send({ sessionId, ...(thread ? { thread } : {}), binding: binding ?? null, prefs });
      } catch (error) {
        return sendRouteError(reply, error, request.log);
      }
    },
  );

  fastify.get("/api/v1/chat/sessions/:sessionId/thread", operatorOrCompanionRoute, async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    reply.header("pragma", "no-cache");
    const params = sessionParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    const query = chatThreadQuerySchema.safeParse(request.query ?? {});
    if (!query.success) {
      return reply.code(400).send({ error: query.error.flatten() });
    }
    if (await rejectExternalTranscriptRead(fastify, request, reply, params.data.sessionId)) {
      return reply;
    }
    try {
      return reply.send(
        await fastify.services.chatMessages.getChatThread(params.data.sessionId, {
          includeDecisionTrace: query.data.includeDecisionTrace === true,
        }),
      );
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/messages", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = sendMessageSchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    return reply.code(410).send({
      error: "POST /messages has been removed. Use /api/v1/chat/sessions/:sessionId/agent-send instead.",
    });
  });

  const researchParams = z.object({
    sessionId: z.string().min(1).max(200),
    toolRunId: z.string().regex(/^[a-zA-Z0-9_.:-]{1,200}$/),
  });
  const continuationPath = "/api/v1/chat/sessions/:sessionId/browser-research/:toolRunId/continue";
  fastify.get(continuationPath, withRouteAccess(fastify, "operator"), async (request, reply) => {
    try {
      const ids = researchParams.parse(request.params);
      await assertPolicyScope(ids.sessionId, {});
      const content = await fastify.gatewayRuntime.browserErrandService.continuation({
        ...ids,
        actorId: request.authActorId ?? "",
        actorSource: request.authActorSource ?? "",
      });
      return reply.header("Cache-Control", "no-store").send({ eligible: !!content });
    } catch (error) {
      return sendChatWriteError(reply, error);
    }
  });

  // An explicit research continuation is a fresh operator turn. It carries no previous tool grants.
  fastify.post(continuationPath, withRouteAccess(fastify, "operator"), async (request, reply) => {
    const parsed = researchParams.safeParse(request.params);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid research reference." });
    const { sessionId } = parsed.data;
    const key = { ...parsed.data, actorId: request.authActorId ?? "", actorSource: request.authActorSource ?? "" };
    const service = fastify.gatewayRuntime.browserErrandService;
    try {
      await assertPolicyScope(sessionId, {});
      const content = await service.continuation(key);
      if (!content)
        return reply.code(409).send({ error: "This research is unavailable, expired or already continued." });
      const prefs = await fastify.services.chatSupport.getChatSessionPrefs(sessionId);
      const route = await fastify.services.chatMessages.routePreflight(sessionId, {
        action: "send",
        providerId: prefs.providerId,
        model: prefs.model,
        content,
        operatorId: request.authActorId,
        authActorId: request.authActorId,
        authActorSource: request.authActorSource,
      });
      if (route.blockedReason) return reply.code(409).send({ error: "Review the model selection in Chat first." });
      const body = sendMessageSchema.parse({
        content,
        routeDecision: route.decision,
        providerId: route.decision.effectiveProviderId,
        model: route.decision.effectiveModel,
      });
      if (
        await requireFreshRouteDecision(reply, fastify.services.chatMessages, {
          sessionId,
          action: "send",
          body,
          actor: request,
        })
      )
        return reply;
      const desk = await resolveDeskSend(fastify, request, sessionId, body);
      if (desk?.mode === "blocked" || desk?.mode === "refused" || desk?.mode === "ask")
        return reply.code(409).send({ error: "Review this request in Chat." });
      const sent = await fastify.services.chatMessages.agentSendChatMessage(
        sessionId,
        stampChatOperatorContext(request, body),
        resolveAuthenticatedOperatorAdmissionContext(request),
        undefined,
        {
          commitAlongsideCanonicalWrite: async () => {
            if ((await service.continuation(key, content)) !== content) {
              throw new ConflictError({ message: "Research changed. Refresh Chat." });
            }
            await commitMutationIdempotencyAlongsideCanonicalWrite(request);
          },
          markCommitted: () => markMutationCommitted(request),
        },
      );
      return reply.send({ sessionId: sent.sessionId });
    } catch (error) {
      await markMutationCommittedFromError(request, error);
      return sendChatWriteError(reply, error);
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/agent-send", operatorOrCompanionRoute, async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = sendMessageSchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      // Resolve the external controller binding first: it fails closed with a
      // typed control error when the token/generation/client-instance headers
      // are absent for a purpose-bound companion, and returns undefined for
      // operators (who keep the unchanged send path).
      const externalCompanion = resolveExternalCompanionAdmissionContext(request);
      await assertPolicyScope(params.data.sessionId, body.data);
      if (!externalCompanion) {
        const decisionRejected = await requireFreshRouteDecision(reply, fastify.services.chatMessages, {
          sessionId: params.data.sessionId,
          action: "send",
          body: body.data,
          actor: request,
        });
        if (decisionRejected) {
          return reply;
        }
        const desk = await resolveDeskSend(fastify, request, params.data.sessionId, body.data);
        if (desk?.mode === "blocked" || desk?.mode === "refused") {
          return reply.code(desk.mode === "blocked" ? 409 : 400).send({ error: desk.message });
        }
        if (desk?.mode === "ask") {
          await markMutationCommitted(request);
          return reply.send(desk.response);
        }
      }
      const sent = await fastify.services.chatMessages.agentSendChatMessage(
        params.data.sessionId,
        stampChatOperatorContext(request, body.data),
        ...resolveSendAdmissionArgs(request, externalCompanion),
      );
      await markMutationCommitted(request);
      return reply.send(sent);
    } catch (error) {
      await markMutationCommittedFromError(request, error);
      return sendChatWriteError(reply, error);
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/route-preflight", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = routePreflightSchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      await assertPolicyScope(params.data.sessionId, body.data);
      const result = await fastify.services.chatMessages.routePreflight(params.data.sessionId, {
        ...body.data,
        operatorId: request.authActorId,
        authActorId: request.authActorId,
        authActorSource: request.authActorSource,
      });
      return reply.send(result);
    } catch (error) {
      return sendChatWriteError(reply, error);
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/messages/stream", async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = sendMessageSchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    return reply.code(410).send({
      error: "POST /messages/stream has been removed. Use /api/v1/chat/sessions/:sessionId/agent-send/stream instead.",
    });
  });

  fastify.post(
    "/api/v1/chat/sessions/:sessionId/agent-send/stream",
    operatorOrCompanionRoute,
    async (request, reply) => {
      const params = sessionParamsSchema.safeParse(request.params);
      const body = sendMessageSchema.safeParse(request.body);
      if (!params.success || !body.success) {
        return reply.code(400).send({
          error: {
            params: params.success ? undefined : params.error.flatten(),
            body: body.success ? undefined : body.error.flatten(),
          },
        });
      }
      let externalCompanion: ReturnType<typeof resolveExternalCompanionAdmissionContext>;
      let deskResponse: OperatorDeskTurnResponse | undefined;
      try {
        externalCompanion = resolveExternalCompanionAdmissionContext(request);
        await assertPolicyScope(params.data.sessionId, body.data);
        if (!externalCompanion) {
          const decisionRejected = await requireFreshRouteDecision(reply, fastify.services.chatMessages, {
            sessionId: params.data.sessionId,
            action: "send",
            body: body.data,
            actor: request,
          });
          if (decisionRejected) {
            return reply;
          }
          const desk = await resolveDeskSend(fastify, request, params.data.sessionId, body.data);
          if (desk?.mode === "blocked" || desk?.mode === "refused") {
            return reply.code(desk.mode === "blocked" ? 409 : 400).send({ error: desk.message });
          }
          if (desk?.mode === "ask") {
            await markMutationCommitted(request);
            deskResponse = desk.response;
          }
        }
      } catch (error) {
        return sendChatWriteError(reply, error);
      }

      if (deskResponse) {
        // The desk question is accepted; its answer arrives with the turn the inbound worker runs for it.
        return streamSseReply(reply, request, params.data.sessionId, () => streamDeskTurnAccepted(deskResponse), {
          trackMutation: true,
        });
      }

      return streamSseReply(
        reply,
        request,
        params.data.sessionId,
        (signal, lifecycle) =>
          fastify.services.chatMessages.agentSendChatMessageStream(
            params.data.sessionId,
            stampChatOperatorContext(request, body.data),
            signal,
            lifecycle,
            ...resolveSendAdmissionArgs(request, externalCompanion),
          ),
        { trackMutation: true, waitForAdmission: body.data.expectedChatApprovalModeRevision !== undefined },
      );
    },
  );

  registerChatSecureConfigurationRoute(fastify);

  fastify.get(
    "/api/v1/chat/sessions/:sessionId/turns/:turnId/stream",
    operatorOrCompanionRoute,
    async (request, reply) => {
      const params = turnParamsSchema.safeParse(request.params);
      const query = streamResumeQuerySchema.safeParse(request.query ?? {});
      if (!params.success || !query.success) {
        return reply.code(400).send({
          error: {
            params: params.success ? undefined : params.error.flatten(),
            query: query.success ? undefined : query.error.flatten(),
          },
        });
      }
      if (await rejectExternalTranscriptRead(fastify, request, reply, params.data.sessionId)) {
        return reply;
      }
      const headerEventId =
        typeof request.headers["last-event-id"] === "string" ? request.headers["last-event-id"] : undefined;
      const sinceEventId = query.data.sinceEventId ?? headerEventId;
      return streamSseReply(reply, request, params.data.sessionId, (signal) =>
        fastify.services.chatMessages.resumeAgentChatTurnStream(
          params.data.sessionId,
          params.data.turnId,
          sinceEventId,
          signal,
        ),
      );
    },
  );

  fastify.get("/api/v1/chat/sessions/:sessionId/turns/:turnId/context-manifest", async (request, reply) => {
    const params = turnParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      const detail = await fastify.services.chatMessages.getTurnContextManifestForSession(
        params.data.sessionId,
        params.data.turnId,
      );
      if (!detail) {
        return reply.code(404).send({ error: "Context manifest not found" });
      }
      return reply.send(projectChatContextManifestForPublic(detail));
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.get("/api/v1/chat/sessions/:sessionId/turns/:turnId/routed-context", async (request, reply) => {
    const params = turnParamsSchema.safeParse(request.params);
    const query = capabilityProfileQuerySchema.safeParse(request.query ?? {});
    if (!params.success || !query.success) return reply.code(400).send({ error: "Invalid routed context scope." });
    try {
      return reply.send(
        await fastify.services.chatMessages.getChatTurnRoutedContext(params.data.sessionId, params.data.turnId, {
          workspaceId: query.data.workspaceId,
          operatorId: request.authActorId,
        }),
      );
    } catch (error) {
      return sendChatWriteError(reply, error);
    }
  });

  fastify.get("/api/v1/chat/sessions/:sessionId/turns/:turnId/work-passport", async (request, reply) => {
    const params = turnParamsSchema.safeParse(request.params);
    const query = capabilityProfileQuerySchema.safeParse(request.query ?? {});
    if (!params.success || !query.success) return reply.code(400).send({ error: "Invalid work passport scope." });
    try {
      return reply.send(
        await fastify.services.chatMessages.getChatTurnWorkPassport(params.data.sessionId, params.data.turnId, {
          workspaceId: query.data.workspaceId,
        }),
      );
    } catch (error) {
      return sendChatWriteError(reply, error);
    }
  });

  fastify.get("/api/v1/chat/sessions/:sessionId/turns/:turnId/capability-profile", async (request, reply) => {
    const params = turnParamsSchema.safeParse(request.params);
    const query = capabilityProfileQuerySchema.safeParse(request.query ?? {});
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
        await fastify.services.chatMessages.getChatTurnCapabilityProfile(params.data.sessionId, params.data.turnId, {
          workspaceId: query.data.workspaceId,
          operatorId: request.authActorId,
        }),
      );
    } catch (error) {
      return sendChatWriteError(reply, error);
    }
  });

  fastify.post(
    "/api/v1/chat/sessions/:sessionId/turns/:turnId/user-input/:promptId/respond",
    async (request, reply) => {
      const params = z
        .object({
          sessionId: z.string().min(1),
          turnId: z.string().min(1),
          promptId: z.string().trim().min(1).max(96),
        })
        .safeParse(request.params);
      const body = answerUserInputPromptSchema.safeParse(request.body);
      if (!params.success || !body.success) {
        return reply.code(400).send({
          error: {
            params: params.success ? undefined : params.error.flatten(),
            body: body.success ? undefined : body.error.flatten(),
          },
        });
      }
      try {
        const result = await fastify.services.chatMessages.answerChatUserInputPrompt(
          params.data.sessionId,
          params.data.turnId,
          params.data.promptId,
          body.data.response,
          {
            actorId: request.authActorId,
            authActorSource: request.authActorSource,
          },
        );
        await markMutationCommitted(request);
        return reply.send(result);
      } catch (error) {
        await markMutationCommittedFromError(request, error);
        return sendChatWriteError(reply, error);
      }
    },
  );

  fastify.post("/api/v1/chat/sessions/:sessionId/turns/:turnId/select", async (request, reply) => {
    const params = turnParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      const result = await fastify.services.chatMessages.selectChatBranchTurn(
        params.data.sessionId,
        params.data.turnId,
      );
      await markMutationCommitted(request);
      return reply.send(result);
    } catch (error) {
      await markMutationCommittedFromError(request, error);
      return sendChatWriteError(reply, error);
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/turns/:turnId/retry", async (request, reply) => {
    const params = turnParamsSchema.safeParse(request.params);
    const body = retryTurnSchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      await assertPolicyScope(params.data.sessionId, body.data);
      const decisionRejected = await requireFreshRouteDecision(reply, fastify.services.chatMessages, {
        sessionId: params.data.sessionId,
        action: "retry",
        turnId: params.data.turnId,
        body: body.data,
        actor: request,
      });
      if (decisionRejected) {
        return reply;
      }
      const result = await fastify.services.chatMessages.retryChatTurn(
        params.data.sessionId,
        params.data.turnId,
        stampChatOperatorContext(request, body.data),
        resolveAuthenticatedOperatorAdmissionContext(request),
      );
      await markMutationCommitted(request);
      return reply.send(result);
    } catch (error) {
      await markMutationCommittedFromError(request, error);
      return sendChatWriteError(reply, error);
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/turns/:turnId/retry/stream", async (request, reply) => {
    const params = turnParamsSchema.safeParse(request.params);
    const body = retryTurnSchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      await assertPolicyScope(params.data.sessionId, body.data);
      const decisionRejected = await requireFreshRouteDecision(reply, fastify.services.chatMessages, {
        sessionId: params.data.sessionId,
        action: "retry",
        turnId: params.data.turnId,
        body: body.data,
        actor: request,
      });
      if (decisionRejected) {
        return reply;
      }
    } catch (error) {
      return sendChatWriteError(reply, error);
    }
    return streamSseReply(
      reply,
      request,
      params.data.sessionId,
      (signal, lifecycle) =>
        fastify.services.chatMessages.retryChatTurnStream(
          params.data.sessionId,
          params.data.turnId,
          stampChatOperatorContext(request, body.data),
          signal,
          lifecycle,
          resolveAuthenticatedOperatorAdmissionContext(request),
        ),
      { trackMutation: true },
    );
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/turns/:turnId/edit", async (request, reply) => {
    const params = turnParamsSchema.safeParse(request.params);
    const body = editTurnSchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      await assertPolicyScope(params.data.sessionId, body.data);
      const decisionRejected = await requireFreshRouteDecision(reply, fastify.services.chatMessages, {
        sessionId: params.data.sessionId,
        action: "edit",
        turnId: params.data.turnId,
        body: body.data,
        actor: request,
      });
      if (decisionRejected) {
        return reply;
      }
      const result = await fastify.services.chatMessages.editChatTurn(
        params.data.sessionId,
        params.data.turnId,
        stampChatOperatorContext(request, body.data),
        resolveAuthenticatedOperatorAdmissionContext(request),
      );
      await markMutationCommitted(request);
      return reply.send(result);
    } catch (error) {
      await markMutationCommittedFromError(request, error);
      return sendChatWriteError(reply, error);
    }
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/turns/:turnId/edit/stream", async (request, reply) => {
    const params = turnParamsSchema.safeParse(request.params);
    const body = editTurnSchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      await assertPolicyScope(params.data.sessionId, body.data);
      const decisionRejected = await requireFreshRouteDecision(reply, fastify.services.chatMessages, {
        sessionId: params.data.sessionId,
        action: "edit",
        turnId: params.data.turnId,
        body: body.data,
        actor: request,
      });
      if (decisionRejected) {
        return reply;
      }
    } catch (error) {
      return sendChatWriteError(reply, error);
    }
    return streamSseReply(
      reply,
      request,
      params.data.sessionId,
      (signal, lifecycle) =>
        fastify.services.chatMessages.editChatTurnStream(
          params.data.sessionId,
          params.data.turnId,
          stampChatOperatorContext(request, body.data),
          signal,
          lifecycle,
          resolveAuthenticatedOperatorAdmissionContext(request),
        ),
      { trackMutation: true },
    );
  });

  fastify.post("/api/v1/chat/sessions/:sessionId/turns/:turnId/cancel", async (request, reply) => {
    const params = turnParamsSchema.safeParse(request.params);
    const body = cancelTurnSchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      const result = await fastify.services.chatMessages.cancelChatTurn(
        params.data.sessionId,
        params.data.turnId,
        body.data.cancelledBy,
      );
      await markMutationCommitted(request);
      return reply.send(result);
    } catch (error) {
      await markMutationCommittedFromError(request, error);
      return sendChatWriteError(reply, error);
    }
  });
}

/**
 * In a channel conversation a desk send depends on whose conversation it is: in the operator's own it is a question
 * for GoatCitadel, a removed or switched-off channel refuses it, and any other conversation keeps the verbatim post.
 * It is decided before the normal send entry, so a desk question never holds a turn admission of its own. The desk
 * question answers with the request's checked provider and model; files and templates are refused there, not dropped.
 */
async function resolveDeskSend(
  fastify: FastifyInstance,
  request: FastifyRequest,
  sessionId: string,
  body: z.infer<typeof sendMessageSchema>,
): Promise<OperatorDeskSendResult | undefined> {
  // The composed route port always provides this owner; route test doubles written before desk questions leave it
  // out and keep the unchanged send path.
  return (await fastify.services.integrationWebhooks?.sendOperatorDeskMessage?.(sessionId, {
    content: body.content,
    ...(body.expectedChatApprovalModeRevision === undefined
      ? {}
      : { expectedChatApprovalModeRevision: body.expectedChatApprovalModeRevision }),
    idempotencyKey: request.idempotencyKey,
    providerId: body.providerId,
    model: body.model,
    attachments: body.attachments,
    parts: body.parts,
    templateInvocation: body.templateInvocation,
    workspaceSnapshot: body.workspaceSnapshot,
  })) as OperatorDeskSendResult | undefined;
}

/** Ends a streamed desk send with its normal terminal event, naming the turn that will answer it. */
async function* streamDeskTurnAccepted(response: OperatorDeskTurnResponse): AsyncGenerator<ChatStreamChunk> {
  yield {
    type: "done",
    sessionId: response.sessionId,
    eventId: `${response.turnId}:desk-accepted`,
    sequence: 1,
    turnId: response.turnId,
    messageId: response.userMessage.messageId,
  };
}

async function requireFreshRouteDecision(
  reply: FastifyReply,
  chatMessages: {
    routePreflight: (sessionId: string, input: RoutingPreflightRequest) => Promise<RoutingPreflightResult>;
  },
  input: {
    sessionId: string;
    action: "send" | "retry" | "edit";
    turnId?: string;
    body: Partial<z.infer<typeof sendMessageSchema>> & { routeDecision?: z.infer<typeof routeDecisionSchema> };
    actor?: Pick<FastifyRequest, "authActorId" | "authActorSource">;
  },
) {
  const decision = input.body.routeDecision;
  if (!decision) {
    sendRouteChanged(reply, "route_decision_required");
    return true;
  }
  if (decision.action !== input.action || (decision.turnId ?? undefined) !== (input.turnId ?? undefined)) {
    sendRouteChanged(reply, "route_action_mismatch");
    return true;
  }
  const expiresAtMs = Date.parse(decision.expiresAt);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
    sendRouteChanged(reply, "route_decision_expired");
    return true;
  }
  if (
    (input.body.providerId ?? undefined) !== (decision.effectiveProviderId ?? undefined) ||
    (input.body.model ?? undefined) !== (decision.effectiveModel ?? undefined)
  ) {
    sendRouteChanged(reply, "route_effective_mismatch");
    return true;
  }
  // A ward-switched route replays its original request explicitly so the ward
  // re-derives the same local route and fingerprint.
  const shouldReplayManualSelection =
    decision.selectionSource === "manual" || decision.selectionSource === "citadel_ward_route_local";
  const shouldReplaySessionSelection = decision.selectionSource === "session";
  const replayedPrefsOverride = shouldReplaySessionSelection
    ? {
        ...(input.body.prefsOverride ?? {}),
        providerId: decision.requestedProviderId,
        model: decision.requestedModel,
      }
    : input.body.prefsOverride;
  const current = await chatMessages.routePreflight(input.sessionId, {
    action: input.action,
    turnId: input.turnId,
    content: input.body.content,
    workspaceSnapshot: input.body.workspaceSnapshot,
    providerId: shouldReplayManualSelection ? decision.requestedProviderId : undefined,
    model: shouldReplayManualSelection ? decision.requestedModel : undefined,
    mode: input.body.mode,
    webMode: input.body.webMode,
    memoryMode: input.body.memoryMode,
    thinkingLevel: input.body.thinkingLevel,
    speedMode: input.body.speedMode,
    subagentPolicy: input.body.subagentPolicy,
    prefsOverride: replayedPrefsOverride,
    permissionProfileId: input.body.permissionProfileId,
    localOperatorOverrideId: input.body.localOperatorOverrideId,
    policyRunId: input.body.policyRunId,
    policyTaskId: input.body.policyTaskId,
    fullWebAccess: input.body.fullWebAccess,
    operatorId: input.actor?.authActorId,
    authActorId: input.actor?.authActorId,
    authActorSource: input.actor?.authActorSource,
  });
  if (current.blockedReason) {
    sendRouteChanged(reply, "route_blocked", current.blockedReason);
    return true;
  }
  if (current.decision.fingerprint !== decision.fingerprint) {
    sendRouteChanged(reply, "route_fingerprint_mismatch");
    return true;
  }
  return false;
}

function sendRouteChanged(reply: FastifyReply, reason: string, detail?: string) {
  return reply.code(409).send({
    error: {
      code: "route_changed",
      message: "The provider route changed. Refresh route status and send again.",
      reason,
      detail,
    },
  });
}
