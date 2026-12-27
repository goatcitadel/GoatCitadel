import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  SemanticValidationError,
  ServiceUnavailableError,
  type ImprovementCandidateReviewInput,
} from "@goatcitadel/contracts";
import { sendRouteError } from "./_error-handler.js";
import { markMutationCommitted, markMutationCommittedFromError } from "../plugins/idempotency.js";
import { ImprovementCandidateDecisionPostCommitError } from "../services/improvement-review-precondition.js";
import { projectPublicErrorValue } from "../services/public-secret-projection.js";

const reportListQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(260).default(24),
});

const runListQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(300).default(40),
});

const ledgerListQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(500).default(100),
  workspaceId: z.string().trim().min(1).optional(),
});

const curatorReviewQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(300).default(100),
  workspaceId: z.string().trim().min(1).optional(),
});

const reportParamsSchema = z.object({
  reportId: z.string().min(1),
});

const runParamsSchema = z.object({
  runId: z.string().min(1),
});

const replayRunParamsSchema = z.object({
  replayRunId: z.string().min(1),
});

const tuneParamsSchema = z.object({
  tuneId: z.string().min(1),
});

const tunePlanBodySchema = z
  .object({
    workspaceId: z.string().trim().min(1).max(256).default("default"),
  })
  .strict();

const signalParamsSchema = z.object({
  signalId: z.string().min(1),
});

const candidateParamsSchema = z.object({
  candidateId: z.string().min(1),
});

const candidateLifecycleBodySchema = z.object({
  actorId: z.string().trim().min(1).max(200).optional(),
  reason: z.string().trim().min(1).max(2000).optional(),
  snoozeUntil: z.string().trim().min(1).optional(),
});

const candidateReviewBodySchema = candidateLifecycleBodySchema.extend({
  reviewPrecondition: z
    .object({
      workspaceId: z.string().trim().min(1).max(256),
      expectedStatus: z.enum([
        "proposed",
        "evaluating",
        "ready_for_approval",
        "approval_pending",
        "approved",
        "rejected",
        "superseded",
      ]),
      expectedRevisionId: z.string().trim().min(1).max(256).nullable(),
      expectedChangeHash: z.string().trim().min(1).max(256).nullable(),
    })
    .strict()
    .refine(
      (review) => (review.expectedRevisionId === null) === (review.expectedChangeHash === null),
      "Revision and change hash must both be supplied or both be null.",
    )
    .optional(),
});

const activationParamsSchema = z.object({
  activationId: z.string().min(1),
});

// HX-402 P3: the activation lifecycle surface is approval-first — these
// requests commit one canonical `improvement.lifecycle` approval and never
// mutate; the optional actor identifies the requester in the immutable
// Journey evidence.
const activationLifecycleBodySchema = z.object({
  actorId: z.string().trim().min(1).max(200).optional(),
});

const repairCandidateValidationBodySchema = z.object({
  status: z.enum(["not_started", "queued", "running", "needs_review", "passed", "failed"]),
  summary: z.string().trim().min(1).max(2000).optional(),
});

const manualReplayBodySchema = z.object({
  sampleSize: z.coerce.number().int().positive().max(2000).optional(),
});

const replayOverrideStepSchema = z.object({
  stepKey: z.string().min(1),
  overrideKind: z.enum(["tool_output", "prompt_patch", "policy_decision"]),
  override: z.record(z.string(), z.unknown()).default({}),
});

const replayDraftBodySchema = z.object({
  overrides: z.array(replayOverrideStepSchema).default([]),
});

export const improvementRoutes: FastifyPluginAsync = async (fastify) => {
  const improvement = fastify.services.improvement;
  const replyWithImprovementMutationError = async (reply: FastifyReply, error: unknown, request?: FastifyRequest) => {
    if (request) {
      await markMutationCommittedFromError(request, error);
      if (request.mutationCommitted) {
        const response = projectPublicErrorValue({
          error:
            "The candidate decision was saved, but its review or audit delivery failed. Refresh its current state before taking another action.",
          code: "mutation_committed",
          retryable: false,
          canonicalResult:
            error instanceof ImprovementCandidateDecisionPostCommitError ? error.canonicalResult : undefined,
        });
        reply.log.error(response, "improvement candidate decision failed after commit");
        return reply.code(500).send(response);
      }
    }
    const message = error instanceof Error ? error.message : String(error);
    const statusCode = message.toLowerCase().includes("not found") ? 404 : 409;
    return reply.code(statusCode).send({ error: message });
  };
  const handleCandidateLifecycleAction = (
    paramsValue: unknown,
    bodyValue: unknown,
    reply: FastifyReply,
    handler: (candidateId: string, body: ImprovementCandidateReviewInput) => unknown,
    bodySchema: z.ZodType<ImprovementCandidateReviewInput>,
    request: FastifyRequest,
  ) => {
    const params = candidateParamsSchema.safeParse(paramsValue);
    const body = bodySchema.safeParse(bodyValue ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      return Promise.resolve(handler(params.data.candidateId, body.data))
        .then(async (result) => {
          await markMutationCommitted(request);
          return reply.send(result);
        })
        .catch((error) => replyWithImprovementMutationError(reply, error, request));
    } catch (error) {
      return replyWithImprovementMutationError(reply, error, request);
    }
  };
  const handleGovernedCandidateActivation = async (
    request: FastifyRequest,
    reply: FastifyReply,
    action: "activate" | "promote",
  ) => {
    const params = candidateParamsSchema.safeParse(request.params);
    const body = candidateLifecycleBodySchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      const evolution = fastify.services.evolution;
      if (!evolution || !(await evolution.isEnabled())) {
        const result =
          action === "activate"
            ? await improvement.activateImprovementCandidate(params.data.candidateId, body.data)
            : await improvement.promoteImprovementCandidate(params.data.candidateId, body.data);
        return reply.send(result);
      }
      const review = await improvement.getCuratorReviewItem(params.data.candidateId);
      if (review.candidate.kind === "skill_revision") {
        throw new SemanticValidationError(
          "Skill revisions must be reviewed through their linked Code Mode capability proposal in Chat.",
        );
      }
      const plan = await evolution.create({
        actor: {
          workspaceId: review.candidate.workspaceId,
          actorId: body.data.actorId ?? request.authActorId?.trim() ?? `ip:${request.ip ?? "unknown"}`,
          surface: "settings",
          requestId: request.id,
        },
        request: { kind: "improvement_candidate", candidateId: params.data.candidateId },
        idempotencyKey: `improvement-${action}:${request.id}:${params.data.candidateId}`,
      });
      return reply.code(202).send({
        action,
        status: "change_plan_pending",
        review,
        mutationApplied: false,
        changePlan: plan,
      });
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  };

  fastify.get("/api/v1/improvement/capability-gaps", async (request, reply) => {
    const parsed = ledgerListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    return reply.send({
      items: await improvement.listCapabilityGapEvents(parsed.data.limit),
    });
  });

  fastify.get("/api/v1/improvement/repair-candidates", async (request, reply) => {
    const parsed = ledgerListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    return reply.send({
      items: await improvement.listRepairCandidates(parsed.data.limit),
    });
  });

  fastify.patch("/api/v1/improvement/repair-candidates/:candidateId/validation", async (request, reply) => {
    const params = candidateParamsSchema.safeParse(request.params);
    const body = repairCandidateValidationBodySchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      return reply.send(await improvement.updateRepairCandidateValidation(params.data.candidateId, body.data));
    } catch (error) {
      return reply.code(404).send({ error: (error as Error).message });
    }
  });

  fastify.get("/api/v1/improvement/signals", async (request, reply) => {
    const parsed = ledgerListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    return reply.send({
      items: await improvement.listImprovementSignals(parsed.data.limit, parsed.data.workspaceId),
    });
  });

  fastify.get("/api/v1/improvement/signals/:signalId", async (request, reply) => {
    const params = signalParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(await improvement.getImprovementSignal(params.data.signalId));
    } catch (error) {
      return reply.code(404).send({ error: (error as Error).message });
    }
  });

  fastify.get("/api/v1/improvement/candidates", async (request, reply) => {
    const parsed = ledgerListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    return reply.send({
      items: await improvement.listImprovementCandidates(parsed.data.limit, parsed.data.workspaceId),
    });
  });

  fastify.get("/api/v1/improvement/candidates/:candidateId", async (request, reply) => {
    const params = candidateParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(await improvement.getImprovementCandidate(params.data.candidateId));
    } catch (error) {
      return reply.code(404).send({ error: (error as Error).message });
    }
  });

  fastify.get("/api/v1/improvement/curator-review", async (request, reply) => {
    const parsed = curatorReviewQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    return reply.send(await improvement.listCuratorReviewItems(parsed.data));
  });

  fastify.get("/api/v1/improvement/candidates/:candidateId/curator-review", async (request, reply) => {
    const params = candidateParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(await improvement.getCuratorReviewItem(params.data.candidateId));
    } catch (error) {
      return reply.code(404).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/improvement/candidates/:candidateId/validate", async (request, reply) =>
    handleCandidateLifecycleAction(
      request.params,
      request.body,
      reply,
      (candidateId, body) => improvement.validateImprovementCandidate(candidateId, body),
      candidateLifecycleBodySchema,
      request,
    ),
  );

  fastify.post("/api/v1/improvement/candidates/:candidateId/approve", async (request, reply) =>
    handleCandidateLifecycleAction(
      request.params,
      request.body,
      reply,
      (candidateId, body) => improvement.approveImprovementCandidate(candidateId, body),
      candidateReviewBodySchema,
      request,
    ),
  );

  fastify.post("/api/v1/improvement/candidates/:candidateId/reject", async (request, reply) =>
    handleCandidateLifecycleAction(
      request.params,
      request.body,
      reply,
      (candidateId, body) => improvement.rejectImprovementCandidate(candidateId, body),
      candidateReviewBodySchema,
      request,
    ),
  );

  fastify.post("/api/v1/improvement/candidates/:candidateId/snooze", async (request, reply) =>
    handleCandidateLifecycleAction(
      request.params,
      request.body,
      reply,
      (candidateId, body) => improvement.snoozeImprovementCandidate(candidateId, body),
      candidateReviewBodySchema,
      request,
    ),
  );

  fastify.post(
    "/api/v1/improvement/candidates/:candidateId/activate",
    async (request, reply) => await handleGovernedCandidateActivation(request, reply, "activate"),
  );

  fastify.post(
    "/api/v1/improvement/candidates/:candidateId/promote",
    async (request, reply) => await handleGovernedCandidateActivation(request, reply, "promote"),
  );

  fastify.post("/api/v1/improvement/candidates/:candidateId/activation-request", async (request, reply) => {
    const params = candidateParamsSchema.safeParse(request.params);
    const body = activationLifecycleBodySchema.safeParse(request.body ?? {});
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
        await Promise.resolve(
          improvement.requestImprovementActivation(params.data.candidateId, { requesterId: body.data.actorId }),
        ),
      );
    } catch (error) {
      return replyWithImprovementMutationError(reply, error);
    }
  });

  fastify.get("/api/v1/improvement/activations/:activationId", async (request, reply) => {
    const params = activationParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(await improvement.getImprovementActivation(params.data.activationId));
    } catch (error) {
      return reply.code(404).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/improvement/activations/:activationId/pause", async (request, reply) => {
    const params = activationParamsSchema.safeParse(request.params);
    const body = activationLifecycleBodySchema.safeParse(request.body ?? {});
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
        await Promise.resolve(
          improvement.pauseImprovementActivation(params.data.activationId, { requesterId: body.data.actorId }),
        ),
      );
    } catch (error) {
      return replyWithImprovementMutationError(reply, error);
    }
  });

  fastify.post("/api/v1/improvement/activations/:activationId/rollback", async (request, reply) => {
    const params = activationParamsSchema.safeParse(request.params);
    const body = activationLifecycleBodySchema.safeParse(request.body ?? {});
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
        await Promise.resolve(
          improvement.rollbackImprovementActivation(params.data.activationId, { requesterId: body.data.actorId }),
        ),
      );
    } catch (error) {
      return replyWithImprovementMutationError(reply, error);
    }
  });

  fastify.get("/api/v1/improvement/reports", async (request, reply) => {
    const parsed = reportListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    return reply.send({
      items: await improvement.listImprovementReports(parsed.data.limit),
    });
  });

  fastify.get("/api/v1/improvement/harness-audit", async (_request, reply) => {
    return reply.send(await improvement.getHarnessAuditReport());
  });

  fastify.get("/api/v1/improvement/reports/:reportId", async (request, reply) => {
    const params = reportParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(await improvement.getImprovementReport(params.data.reportId));
    } catch (error) {
      return reply.code(404).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/improvement/replay/run", async (request, reply) => {
    const parsed = manualReplayBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      return reply.send(await improvement.runImprovementReplayManually(parsed.data));
    } catch (error) {
      return reply.code(500).send({ error: (error as Error).message });
    }
  });

  fastify.get("/api/v1/improvement/replay/runs", async (request, reply) => {
    const parsed = runListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    return reply.send({
      items: await improvement.listDecisionReplayRuns(parsed.data.limit),
    });
  });

  fastify.get("/api/v1/improvement/replay/runs/:runId", async (request, reply) => {
    const params = runParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(await improvement.getDecisionReplayRun(params.data.runId));
    } catch (error) {
      return reply.code(404).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/improvement/autotune/:tuneId/approve", async (request, reply) => {
    const params = tuneParamsSchema.safeParse(request.params);
    const body = tunePlanBodySchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      const tune = await improvement.approveDecisionAutoTune(params.data.tuneId);
      const candidateId = typeof tune.result?.candidateId === "string" ? tune.result.candidateId : undefined;
      if (!candidateId) {
        throw new ServiceUnavailableError("The decision tune did not produce a governed improvement candidate.");
      }
      const evolution = fastify.services.evolution;
      if (!evolution) {
        throw new ServiceUnavailableError("The Evolution Control Plane is unavailable.");
      }
      const plan = await evolution.create({
        actor: {
          workspaceId: body.data.workspaceId,
          actorId: request.authActorId?.trim() || `ip:${request.ip ?? "unknown"}`,
          surface: "settings",
        },
        request: { kind: "improvement_candidate", candidateId },
        idempotencyKey: `decision-tune:${params.data.tuneId}:change-plan`,
      });
      return reply.send({
        ...tune,
        result: {
          ...(tune.result ?? {}),
          changePlanId: plan.planId,
          changePlanStatus: plan.status,
          requiredAction: plan.requiredAction?.kind ?? null,
        },
      });
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/improvement/autotune/:tuneId/revert", async (request, reply) => {
    const params = tuneParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(await improvement.revertDecisionAutoTune(params.data.tuneId));
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/replay/runs/:runId/draft", async (request, reply) => {
    const params = runParamsSchema.safeParse(request.params);
    const body = replayDraftBodySchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      return reply.send(await improvement.createReplayOverrideDraft(params.data.runId, body.data.overrides));
    } catch (error) {
      return reply.code(409).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/replay/runs/:runId/execute", async (request, reply) => {
    const params = runParamsSchema.safeParse(request.params);
    const body = replayDraftBodySchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      return reply.send(await improvement.executeReplayOverride(params.data.runId, body.data.overrides));
    } catch (error) {
      return reply.code(409).send({ error: (error as Error).message });
    }
  });

  fastify.get("/api/v1/replay/:replayRunId/diff", async (request, reply) => {
    const params = replayRunParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(await improvement.getReplayDiffSummary(params.data.replayRunId));
    } catch (error) {
      const message = (error as Error).message;
      const notFound = message.toLowerCase().includes("not found");
      return reply.code(notFound ? 404 : 409).send({ error: message });
    }
  });
};
