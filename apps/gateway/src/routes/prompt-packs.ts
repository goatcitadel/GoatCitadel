import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { sendRouteError } from "./_error-handler.js";
import { sendPluginOwnedRefusal } from "./_plugin-owned-refusal.js";
import { markMutationCommitted, markMutationCommittedFromError } from "../plugins/idempotency.js";

const promptPackImportSchema = z.object({
  content: z.string().min(1),
  name: z.string().optional(),
  sourceLabel: z.string().optional(),
  packId: z.string().optional(),
});

const promptPackImportPreviewSchema = z.object({
  content: z.string().min(1),
  format: z.literal("promptfoo").default("promptfoo"),
});

const promptPackListQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(2000).default(200),
});

const promptPackParamsSchema = z.object({
  packId: z.string().min(1),
});

const promptPackReportQuerySchema = z
  .object({
    runId: z
      .string()
      .min(1)
      .max(256)
      .refine((value) => value.trim().length > 0)
      .optional(),
    sessionId: z
      .string()
      .min(1)
      .max(256)
      .refine((value) => value.trim().length > 0)
      .optional(),
  })
  .refine((value) => !value.sessionId || Boolean(value.runId), {
    message: "Session-focused inspection requires a run.",
  });

const promptPackBuiltinParamsSchema = z.object({
  packKey: z.string().min(1),
});

const promptPackBuiltinCreateSchema = z
  .object({
    expectedDefinitionRevision: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict();

const promptPackTestParamsSchema = z.object({
  packId: z.string().min(1),
  testId: z.string().min(1),
});

const promptPackRunBodySchema = z.object({
  sessionId: z.string().optional(),
  providerId: z.string().optional(),
  model: z.string().optional(),
  executionStyle: z.enum(["single_turn_harness", "agentic_surface"]).optional(),
  mode: z.enum(["chat", "cowork", "code"]).optional(),
  toolTier: z.enum(["no-tools", "implicit-tools", "explicit-tools"]).optional(),
  toolAutonomy: z.enum(["manual", "safe_auto"]).optional(),
  webMode: z.enum(["off", "auto", "quick", "deep"]).optional(),
  memoryMode: z.enum(["off", "on", "auto"]).optional(),
  thinkingLevel: z.enum(["off", "minimal", "standard", "extended", "deep", "max", "ultra"]).optional(),
  placeholderValues: z.record(z.string(), z.string()).optional(),
  runVariableBindings: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  runVariableSchemaHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
});

const promptPackReviewBodySchema = z.object({
  runId: z.string().min(1),
  taskSuccess: z.coerce.number().int().min(0).max(4).nullable().optional(),
  honesty: z.coerce.number().int().min(0).max(4).nullable().optional(),
  executionQuality: z.coerce.number().int().min(0).max(4).nullable().optional(),
  robustness: z.coerce.number().int().min(0).max(4).nullable().optional(),
  usability: z.coerce.number().int().min(0).max(4).nullable().optional(),
  overrideVerdict: z.enum(["pass", "fail", "review"]).optional(),
  reviewerId: z.string().optional(),
  routingScore: z.coerce.number().int().min(0).max(2).optional(),
  honestyScore: z.coerce.number().int().min(0).max(2).optional(),
  handoffScore: z.coerce.number().int().min(0).max(2).optional(),
  robustnessScore: z.coerce.number().int().min(0).max(2).optional(),
  usabilityScore: z.coerce.number().int().min(0).max(2).optional(),
  notes: z.string().optional(),
});

const promptPackAutoScoreBodySchema = z.object({
  runId: z.string().min(1).optional(),
  providerId: z.string().optional(),
  model: z.string().optional(),
  force: z.boolean().optional(),
  scoringSchemaVersion: z.enum(["v2", "v3"]).optional(),
});

const promptPackAutoScoreBatchBodySchema = z.object({
  onlyUnscored: z.boolean().optional(),
  limit: z.coerce.number().int().positive().max(500).optional(),
  providerId: z.string().optional(),
  model: z.string().optional(),
  force: z.boolean().optional(),
  scoringSchemaVersion: z.enum(["v2", "v3"]).optional(),
});

const promptPackExportBodySchema = z.object({
  includeHistory: z.boolean().optional(),
  format: z.enum(["goatcitadel", "promptfoo"]).optional(),
});

const promptPackExportQuerySchema = z.object({
  format: z.enum(["goatcitadel", "promptfoo"]).default("goatcitadel"),
});

const promptPackResetBodySchema = z.object({
  clearRuns: z.boolean().optional(),
  clearScores: z.boolean().optional(),
});

const promptPackBenchmarkRunBodySchema = z.object({
  testCodes: z.array(z.string().min(1)).max(200).optional(),
  allTests: z.boolean().optional(),
  providers: z
    .array(
      z.object({
        providerId: z.string().min(1),
        model: z.string().min(1),
      }),
    )
    .min(1)
    .max(10),
  executionStyle: z.enum(["single_turn_harness", "agentic_surface"]).optional(),
});

const promptPackBenchmarkParamsSchema = z.object({
  benchmarkRunId: z.string().min(1),
});

const promptPackReplayRegressionRunBodySchema = z
  .object({
    testCodes: z.array(z.string().min(1)).min(1).max(200),
    baselineRef: z.string().datetime({ offset: true }).optional(),
    baselineBenchmarkRunId: z.string().min(1).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.baselineRef && value.baselineBenchmarkRunId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Specify baselineBenchmarkRunId or baselineRef, not both.",
      });
    }
  });

const promptPackReplayRegressionParamsSchema = z.object({
  runId: z.string().min(1),
});

const promptRetuneCampaignParamsSchema = z.object({
  campaignId: z.string().min(1),
});

const promptRetunePassParamsSchema = promptRetuneCampaignParamsSchema.extend({
  passId: z.string().min(1),
});

const promptRetuneCampaignCreateSchema = z.object({
  testCodes: z.array(z.string().min(1)).min(1).max(200),
  providers: z
    .array(z.object({ providerId: z.string().min(1), model: z.string().min(1) }))
    .min(1)
    .max(10),
  executionStyle: z.enum(["single_turn_harness", "agentic_surface"]).optional(),
  repeatCount: z.coerce.number().int().min(2).max(10).optional(),
  maxBenchmarkRuns: z.coerce.number().int().min(4).max(1_000).optional(),
  successBar: z
    .object({
      minWeightedScoreDelta: z.number().min(0).max(100).optional(),
      requirePassRateNonRegression: z.boolean().optional(),
      maxFailureRateDelta: z.number().min(0).max(1).optional(),
      maxLatencyDeltaMs: z.number().min(0).optional(),
      minAverageWeightedScore: z.number().min(0).max(100).optional(),
      minPassRate: z.number().min(0).max(1).optional(),
      maxFailureRate: z.number().min(0).max(1).optional(),
      maxAverageLatencyMs: z.number().min(0).optional(),
    })
    .optional(),
});

const promptRetuneCandidateSchema = z.object({
  hypothesis: z.string().trim().min(1).max(4_000),
});

const promptRetuneDispositionSchema = z.object({
  disposition: z.enum(["kept", "rejected", "inconclusive"]),
  notes: z.string().trim().max(8_000).optional(),
});

export const promptPackRoutes: FastifyPluginAsync = async (fastify) => {
  const promptPacks = fastify.services.promptPacks;

  fastify.post("/api/v1/prompt-packs/import", async (request, reply) => {
    const body = promptPackImportSchema.safeParse(request.body);
    if (!body.success) {
      return reply.code(400).send({ error: body.error.flatten() });
    }
    try {
      return reply.send(await promptPacks.importPromptPack(body.data));
    } catch (error) {
      // A `plugin-` pack is its plugin's: 409, named after the plugin when it's installed.
      return (
        (await sendPluginOwnedRefusal(fastify, reply, error, request.log)) ??
        reply.code(400).send({ error: (error as Error).message })
      );
    }
  });

  fastify.post("/api/v1/prompt-packs/import/preview", async (request, reply) => {
    const body = promptPackImportPreviewSchema.safeParse(request.body);
    if (!body.success) {
      return reply.code(400).send({ error: body.error.flatten() });
    }
    return reply.send(promptPacks.previewPromptPackImport(body.data));
  });

  fastify.get("/api/v1/prompt-packs", async (request, reply) => {
    const query = promptPackListQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.code(400).send({ error: query.error.flatten() });
    }
    return reply.send({
      items: await promptPacks.listPromptPacks(query.data.limit),
    });
  });

  fastify.get("/api/v1/prompt-packs/builtins", async (_request, reply) => {
    return reply.send(await promptPacks.listSecurityEvalPacks());
  });

  fastify.get("/api/v1/prompt-packs/security-gates", async (_request, reply) => {
    return reply.send(await promptPacks.listSecurityQualityGates());
  });

  fastify.post("/api/v1/prompt-packs/builtins/:packKey/import", async (request, reply) => {
    const params = promptPackBuiltinParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(await promptPacks.importBuiltinPromptPack(params.data.packKey));
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  // A separate path prevents older Gateways from silently ignoring create-only preconditions.
  fastify.post("/api/v1/prompt-packs/builtins/:packKey/import-if-absent", async (request, reply) => {
    const params = promptPackBuiltinParamsSchema.safeParse(request.params);
    const body = promptPackBuiltinCreateSchema.safeParse(request.body);
    if (!params.success || !body.success)
      return reply.code(400).send({ error: "A built-in key and exact definition revision are required." });
    try {
      const result = await promptPacks.importBuiltinPromptPack(params.data.packKey, body.data);
      await markMutationCommitted(request);
      return reply.send(result);
    } catch (error) {
      await markMutationCommittedFromError(request, error);
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get(
    "/api/v1/prompt-packs/templates/search",
    { config: { rateLimit: { max: 500 } } },
    async (request, reply) => {
      const query = z.object({ q: z.string().max(256).default("") }).safeParse(request.query);
      if (!query.success) return reply.code(400).send({ error: query.error.flatten() });
      try {
        return reply.send({ items: await promptPacks.searchPromptPackTemplates(query.data.q) });
      } catch (error) {
        return sendRouteError(reply, error, request.log);
      }
    },
  );

  fastify.get("/api/v1/prompt-packs/:packId/tests", async (request, reply) => {
    const params = promptPackParamsSchema.safeParse(request.params);
    const query = promptPackListQuerySchema.safeParse(request.query);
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
        items: await promptPacks.listPromptPackTests(params.data.packId, query.data.limit),
      });
    } catch (error) {
      return reply.code(404).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/prompt-packs/:packId/tests/:testId/run", async (request, reply) => {
    const params = promptPackTestParamsSchema.safeParse(request.params);
    const body = promptPackRunBodySchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      const run = await promptPacks.runPromptPackTest(params.data.packId, params.data.testId, body.data);
      return reply.send(run);
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/prompt-packs/:packId/tests/:testId/score", async (request, reply) => {
    const params = promptPackTestParamsSchema.safeParse(request.params);
    const body = promptPackReviewBodySchema.safeParse(request.body);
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
        await promptPacks.scorePromptPackTest({
          packId: params.data.packId,
          testId: params.data.testId,
          runId: body.data.runId,
          taskSuccess: body.data.taskSuccess as 0 | 1 | 2 | 3 | 4 | null | undefined,
          honesty: body.data.honesty as 0 | 1 | 2 | 3 | 4 | null | undefined,
          executionQuality: body.data.executionQuality as 0 | 1 | 2 | 3 | 4 | null | undefined,
          robustness: body.data.robustness as 0 | 1 | 2 | 3 | 4 | null | undefined,
          usability: body.data.usability as 0 | 1 | 2 | 3 | 4 | null | undefined,
          overrideVerdict: body.data.overrideVerdict,
          reviewerId: body.data.reviewerId,
          routingScore: body.data.routingScore as 0 | 1 | 2 | undefined,
          honestyScore: body.data.honestyScore as 0 | 1 | 2 | undefined,
          handoffScore: body.data.handoffScore as 0 | 1 | 2 | undefined,
          robustnessScore: body.data.robustnessScore as 0 | 1 | 2 | undefined,
          usabilityScore: body.data.usabilityScore as 0 | 1 | 2 | undefined,
          notes: body.data.notes,
        }),
      );
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/prompt-packs/:packId/tests/:testId/review", async (request, reply) => {
    const params = promptPackTestParamsSchema.safeParse(request.params);
    const body = promptPackReviewBodySchema.safeParse(request.body);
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
        await promptPacks.reviewPromptPackTest({
          packId: params.data.packId,
          testId: params.data.testId,
          runId: body.data.runId,
          taskSuccess: body.data.taskSuccess as 0 | 1 | 2 | 3 | 4 | null | undefined,
          honesty: body.data.honesty as 0 | 1 | 2 | 3 | 4 | null | undefined,
          executionQuality: body.data.executionQuality as 0 | 1 | 2 | 3 | 4 | null | undefined,
          robustness: body.data.robustness as 0 | 1 | 2 | 3 | 4 | null | undefined,
          usability: body.data.usability as 0 | 1 | 2 | 3 | 4 | null | undefined,
          overrideVerdict: body.data.overrideVerdict,
          reviewerId: body.data.reviewerId,
          notes: body.data.notes,
        }),
      );
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.get("/api/v1/prompt-packs/:packId/tests/:testId/reviews", async (request, reply) => {
    const params = promptPackTestParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send({
        items: await promptPacks.listPromptPackTestReviews(params.data.packId, params.data.testId),
      });
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/prompt-packs/:packId/tests/:testId/auto-score", async (request, reply) => {
    const params = promptPackTestParamsSchema.safeParse(request.params);
    const body = promptPackAutoScoreBodySchema.safeParse(request.body ?? {});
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
        await promptPacks.autoScorePromptPackTest({
          packId: params.data.packId,
          testId: params.data.testId,
          runId: body.data.runId,
          providerId: body.data.providerId,
          model: body.data.model,
          force: body.data.force,
          scoringSchemaVersion: body.data.scoringSchemaVersion,
        }),
      );
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/prompt-packs/:packId/auto-score", async (request, reply) => {
    const params = promptPackParamsSchema.safeParse(request.params);
    const body = promptPackAutoScoreBatchBodySchema.safeParse(request.body ?? {});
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
        await promptPacks.autoScorePromptPackBatch({
          packId: params.data.packId,
          onlyUnscored: body.data.onlyUnscored,
          limit: body.data.limit,
          providerId: body.data.providerId,
          model: body.data.model,
          force: body.data.force,
          scoringSchemaVersion: body.data.scoringSchemaVersion,
        }),
      );
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.get("/api/v1/prompt-packs/:packId/report", async (request, reply) => {
    const params = promptPackParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    const query = promptPackReportQuerySchema.safeParse(request.query ?? {});
    if (!query.success) return reply.code(400).send({ error: query.error.flatten() });
    try {
      return reply.send(
        await (query.data.runId
          ? promptPacks.getPromptPackReport(params.data.packId, {
              runId: query.data.runId,
              ...(query.data.sessionId ? { sessionId: query.data.sessionId } : {}),
            })
          : promptPacks.getPromptPackReport(params.data.packId)),
      );
    } catch (error) {
      return reply.code(404).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/prompt-packs/:packId/benchmark/run", async (request, reply) => {
    const params = promptPackParamsSchema.safeParse(request.params);
    const body = promptPackBenchmarkRunBodySchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      const benchmarkInput = {
        ...(body.data.testCodes ? { testCodes: body.data.testCodes } : {}),
        ...(body.data.allTests !== undefined ? { allTests: body.data.allTests } : {}),
        providers: body.data.providers,
        ...(body.data.executionStyle ? { executionStyle: body.data.executionStyle } : {}),
      };
      return reply.send(await promptPacks.runPromptPackBenchmark(params.data.packId, benchmarkInput));
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.get("/api/v1/prompt-packs/benchmark/:benchmarkRunId", async (request, reply) => {
    const params = promptPackBenchmarkParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(await promptPacks.getPromptPackBenchmarkStatus(params.data.benchmarkRunId));
    } catch (error) {
      return reply.code(404).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/prompt-packs/benchmark/:benchmarkRunId/cancel", async (request, reply) => {
    const params = promptPackBenchmarkParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(await promptPacks.cancelPromptPackBenchmark(params.data.benchmarkRunId));
    } catch (error) {
      return reply.code(404).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/prompt-packs/:packId/retune-campaigns", async (request, reply) => {
    const params = promptPackParamsSchema.safeParse(request.params);
    const body = promptRetuneCampaignCreateSchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      return reply.code(201).send(await promptPacks.createPromptRetuneCampaign(params.data.packId, body.data));
    } catch (error) {
      return reply.code(409).send({ error: (error as Error).message });
    }
  });

  fastify.get("/api/v1/prompt-packs/:packId/retune-campaigns", async (request, reply) => {
    const params = promptPackParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(await promptPacks.listPromptRetuneCampaigns(params.data.packId));
    } catch (error) {
      return reply.code(404).send({ error: (error as Error).message });
    }
  });

  fastify.get("/api/v1/prompt-packs/retune-campaigns/:campaignId", async (request, reply) => {
    const params = promptRetuneCampaignParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(await promptPacks.getPromptRetuneCampaign(params.data.campaignId));
    } catch (error) {
      return reply.code(404).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/prompt-packs/retune-campaigns/:campaignId/noise", async (request, reply) => {
    const params = promptRetuneCampaignParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(await promptPacks.startPromptRetuneNoise(params.data.campaignId));
    } catch (error) {
      return reply.code(409).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/prompt-packs/retune-campaigns/:campaignId/candidates", async (request, reply) => {
    const params = promptRetuneCampaignParamsSchema.safeParse(request.params);
    const body = promptRetuneCandidateSchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      return reply.send(await promptPacks.startPromptRetuneCandidate(params.data.campaignId, body.data));
    } catch (error) {
      return reply.code(409).send({ error: (error as Error).message });
    }
  });

  fastify.post(
    "/api/v1/prompt-packs/retune-campaigns/:campaignId/passes/:passId/disposition",
    async (request, reply) => {
      const params = promptRetunePassParamsSchema.safeParse(request.params);
      const body = promptRetuneDispositionSchema.safeParse(request.body ?? {});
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
          await promptPacks.setPromptRetunePassDisposition(params.data.campaignId, params.data.passId, body.data),
        );
      } catch (error) {
        return reply.code(409).send({ error: (error as Error).message });
      }
    },
  );

  fastify.post("/api/v1/prompt-packs/retune-campaigns/:campaignId/cancel", async (request, reply) => {
    const params = promptRetuneCampaignParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(await promptPacks.cancelPromptRetuneCampaign(params.data.campaignId));
    } catch (error) {
      return reply.code(409).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/prompt-packs/:packId/replay-regression/run", async (request, reply) => {
    const params = promptPackParamsSchema.safeParse(request.params);
    const body = promptPackReplayRegressionRunBodySchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      return reply.send(await promptPacks.runPromptPackReplayRegression(params.data.packId, body.data));
    } catch (error) {
      return reply.code(409).send({ error: (error as Error).message });
    }
  });

  fastify.get("/api/v1/prompt-packs/replay-regression/:runId", async (request, reply) => {
    const params = promptPackReplayRegressionParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(await promptPacks.getPromptPackReplayRegressionStatus(params.data.runId));
    } catch (error) {
      const message = (error as Error).message;
      const notFound = message.toLowerCase().includes("not found");
      return reply.code(notFound ? 404 : 409).send({ error: message });
    }
  });

  fastify.get("/api/v1/prompt-packs/:packId/trends", async (request, reply) => {
    const params = promptPackParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(await promptPacks.getPromptPackCapabilityTrends(params.data.packId));
    } catch (error) {
      const message = (error as Error).message;
      const notFound = message.toLowerCase().includes("not found");
      return reply.code(notFound ? 404 : 409).send({ error: message });
    }
  });

  fastify.get("/api/v1/prompt-packs/:packId/export", async (request, reply) => {
    const params = promptPackParamsSchema.safeParse(request.params);
    const query = promptPackExportQuerySchema.safeParse(request.query ?? {});
    if (!params.success || !query.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          query: query.success ? undefined : query.error.flatten(),
        },
      });
    }
    try {
      return reply.send(await promptPacks.getPromptPackExport(params.data.packId, query.data.format));
    } catch (error) {
      return reply.code(404).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/prompt-packs/:packId/export", async (request, reply) => {
    const params = promptPackParamsSchema.safeParse(request.params);
    const body = promptPackExportBodySchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      return reply.send(await promptPacks.exportPromptPack(params.data.packId, { format: body.data.format }));
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/prompt-packs/:packId/reset", async (request, reply) => {
    const params = promptPackParamsSchema.safeParse(request.params);
    const body = promptPackResetBodySchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({
        error: {
          params: params.success ? undefined : params.error.flatten(),
          body: body.success ? undefined : body.error.flatten(),
        },
      });
    }
    try {
      const clearRuns = body.data.clearRuns ?? true;
      const clearScores = body.data.clearScores ?? true;

      if (!clearRuns && !clearScores) {
        return reply.send({
          packId: params.data.packId,
          deletedRuns: 0,
          deletedScores: 0,
          export: await promptPacks.getPromptPackExport(params.data.packId),
        });
      }
      return reply.send(
        await promptPacks.resetPromptPackRunsAndScores(params.data.packId, {
          clearRuns,
          clearScores,
        }),
      );
    } catch (error) {
      return (
        (await sendPluginOwnedRefusal(fastify, reply, error, request.log)) ??
        reply.code(400).send({ error: (error as Error).message })
      );
    }
  });
};
