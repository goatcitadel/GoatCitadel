import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import {
  AgentAccessSchema,
  AgentAppearanceSchema,
  AgentModelSchema,
  AgentRunLimitsSchema,
  AgentSpecialistSchema,
} from "@goatcitadel/contracts";
import { z } from "zod";
import { projectImportProvenanceReferencesForPublic } from "../services/import-provenance-public-projection.js";
import { sendRouteError } from "./_error-handler.js";

const listQuerySchema = z.object({
  view: z.enum(["active", "archived", "all"]).optional(),
  limit: z.coerce.number().int().positive().max(1000).default(300),
});

const catalogListQuerySchema = z.object({
  workspaceId: z.string().min(1).optional(),
  division: z.string().min(1).optional(),
  search: z.string().min(1).optional(),
  state: z.enum(["disabled", "approved", "active", "retired", "all"]).optional(),
  parseStatus: z.enum(["supported", "supported_with_warnings", "unsupported", "all"]).optional(),
  limit: z.coerce.number().int().positive().max(1000).default(300),
});

const catalogImportSchema = z
  .object({
    workspaceId: z.string().min(1).optional(),
    repoUrl: z.string().min(1).optional(),
    ref: z.string().min(1).optional(),
  })
  .optional();

const catalogStatePatchSchema = z.object({
  state: z.enum(["disabled", "approved", "active", "retired"]),
});

const catalogActivationSchema = z.object({
  sessionId: z.string().min(1),
});

const presetDefaultsSchema = z.object({
  presetLabel: z.string().min(1).optional(),
  presetSummary: z.string().min(1).optional(),
  routeHint: z.enum(["chat", "cowork", "code"]).optional(),
  preferredProviderId: z.string().min(1).optional(),
  preferredModel: z.string().min(1).optional(),
  toolsPosture: z.enum(["safe_auto", "manual"]).optional(),
  knowledgeAttachmentIds: z.array(z.string().min(1)).optional(),
  promptFraming: z.string().min(1).optional(),
  runVariableSchema: z.unknown().optional(),
  runVariableDefaults: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
});

const createSchema = z.object({
  imported: z.literal(true).optional(),
  specialist: AgentSpecialistSchema.optional(),
  access: AgentAccessSchema.optional(),
  model: AgentModelSchema.optional(),
  limits: AgentRunLimitsSchema.optional(),
  appearance: AgentAppearanceSchema.optional(),
  roleId: z.string().min(1),
  name: z.string().min(1),
  title: z.string().min(1),
  summary: z.string().min(1),
  specialties: z.array(z.string().min(1)).optional(),
  defaultTools: z.array(z.string().min(1)).optional(),
  aliases: z.array(z.string().min(1)).optional(),
  presetDefaults: presetDefaultsSchema.optional(),
});

const updateSchema = z.object({
  specialist: AgentSpecialistSchema.nullable().optional(),
  access: AgentAccessSchema.nullable().optional(),
  model: AgentModelSchema.nullable().optional(),
  limits: AgentRunLimitsSchema.nullable().optional(),
  appearance: AgentAppearanceSchema.nullable().optional(),
  expectedUpdatedAt: z.string().min(1).max(64).optional(),
  name: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  summary: z.string().min(1).optional(),
  specialties: z.array(z.string().min(1)).optional(),
  defaultTools: z.array(z.string().min(1)).optional(),
  aliases: z.array(z.string().min(1)).optional(),
  presetDefaults: presetDefaultsSchema.optional(),
});

const duplicateSchema = z.strictObject({
  roleId: z.string().trim().min(1),
  name: z.string().trim().min(1).optional(),
});

const revisionParamsSchema = z.object({
  agentId: z.string().min(1),
  revision: z.coerce.number().int().positive(),
});

// The Gateway's own rule for a workspace ID, so a bad one is a 400 here.
const noteQuerySchema = z.strictObject({
  workspaceId: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9._-]{1,80}$/),
});
const notesQuerySchema = noteQuerySchema.extend({ before: z.string().min(1).max(200).optional() });

const revisionListQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(200).default(50),
  before: z.coerce.number().int().positive().optional(),
});

const revisionRestoreSchema = z.strictObject({
  expectedUpdatedAt: z.string().min(1).max(64),
});

const archiveSchema = z
  .object({
    archivedBy: z.string().min(1).optional(),
    archiveReason: z.string().min(1).max(400).optional(),
  })
  .optional();

const deleteQuerySchema = z.object({
  mode: z.literal("hard"),
});

/** Who saved a version comes from the sign-in, never from the request body. */
function signedInActor(request: FastifyRequest): string | undefined {
  return request.authActorSource === "none" ? undefined : request.authActorId?.trim() || undefined;
}

export const agentsRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get("/api/v1/agents", async (request, reply) => {
    const parsed = listQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const view = parsed.data.view ?? "active";
    const items = await fastify.services.agents.listAgents(view, parsed.data.limit);
    return reply.send({ items, view });
  });

  fastify.get("/api/v1/agents/catalog", async (request, reply) => {
    const parsed = catalogListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      return reply.send(
        projectImportProvenanceReferencesForPublic(await fastify.services.agents.listImportedAgentCatalog(parsed.data)),
      );
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get("/api/v1/agents/catalog/:entryId", async (request, reply) => {
    const entryId = (request.params as { entryId: string }).entryId;
    try {
      return reply.send(
        projectImportProvenanceReferencesForPublic(await fastify.services.agents.getImportedAgentCatalogEntry(entryId)),
      );
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/agents/catalog/import/agency-agents", async (request, reply) => {
    const parsed = catalogImportSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      const imported = await fastify.services.agents.importAgencyAgentCatalog(parsed.data ?? {});
      return reply.code(201).send(projectImportProvenanceReferencesForPublic(imported));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.patch("/api/v1/agents/catalog/:entryId/state", async (request, reply) => {
    const entryId = (request.params as { entryId: string }).entryId;
    const parsed = catalogStatePatchSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      return reply.send(
        projectImportProvenanceReferencesForPublic(
          await fastify.services.agents.patchImportedAgentCatalogEntryState(entryId, parsed.data),
        ),
      );
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/agents/catalog/:entryId/activate-session", async (request, reply) => {
    const entryId = (request.params as { entryId: string }).entryId;
    const parsed = catalogActivationSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      return reply.send(
        projectImportProvenanceReferencesForPublic(
          await fastify.services.agents.activateImportedAgentCatalogEntryForSession(parsed.data.sessionId, entryId),
        ),
      );
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get("/api/v1/agents/:agentId", async (request, reply) => {
    const agentId = (request.params as { agentId: string }).agentId;
    try {
      return reply.send(await fastify.services.agents.getAgent(agentId));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/agents", async (request, reply) => {
    const parsed = createSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      const created = await fastify.services.agents.createAgentProfile(parsed.data, signedInActor(request));
      return reply.code(201).send(created);
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.patch("/api/v1/agents/:agentId", async (request, reply) => {
    const agentId = (request.params as { agentId: string }).agentId;
    const parsed = updateSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      return reply.send(await fastify.services.agents.updateAgentProfile(agentId, parsed.data, signedInActor(request)));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/agents/:agentId/duplicate", async (request, reply) => {
    const agentId = (request.params as { agentId: string }).agentId;
    const parsed = duplicateSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      const created = await fastify.services.agents.duplicateAgentProfile(agentId, parsed.data, signedInActor(request));
      return reply.code(201).send(created);
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get("/api/v1/agents/:agentId/effective", async (request, reply) => {
    try {
      return reply.send(
        await fastify.services.agents.previewAgentRuntime((request.params as { agentId: string }).agentId),
      );
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get("/api/v1/agents/:agentId/notes", async (request, reply) => {
    const { agentId } = request.params as { agentId: string };
    const query = notesQuerySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: query.error.flatten() });
    try {
      return reply.send(
        await fastify.services.agents.listAgentNotes(query.data.workspaceId, agentId, query.data.before),
      );
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.delete("/api/v1/agents/:agentId/notes/:noteId", async (request, reply) => {
    const { agentId, noteId } = request.params as { agentId: string; noteId: string };
    const query = noteQuerySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: query.error.flatten() });
    try {
      await fastify.services.agents.deleteAgentNote(query.data.workspaceId, agentId, noteId);
      return reply.send({ deleted: true, noteId });
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get("/api/v1/agents/:agentId/revisions", async (request, reply) => {
    const agentId = (request.params as { agentId: string }).agentId;
    const parsed = revisionListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      return reply.send(
        await fastify.services.agents.listAgentRevisions(agentId, parsed.data.limit, parsed.data.before),
      );
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.get("/api/v1/agents/:agentId/revisions/:revision", async (request, reply) => {
    const parsed = revisionParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      return reply.send(await fastify.services.agents.getAgentRevision(parsed.data.agentId, parsed.data.revision));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/agents/:agentId/revisions/:revision/restore", async (request, reply) => {
    const params = revisionParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    const body = revisionRestoreSchema.safeParse(request.body);
    if (!body.success) {
      return reply.code(400).send({ error: body.error.flatten() });
    }
    try {
      const { agentId, revision } = params.data;
      const { expectedUpdatedAt } = body.data;
      return reply.send(
        await fastify.services.agents.restoreAgentRevision(
          agentId,
          revision,
          expectedUpdatedAt,
          signedInActor(request),
        ),
      );
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/agents/:agentId/archive", async (request, reply) => {
    const agentId = (request.params as { agentId: string }).agentId;
    const parsed = archiveSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      return reply.send(await fastify.services.agents.archiveAgentProfile(agentId, parsed.data ?? {}));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post("/api/v1/agents/:agentId/restore", async (request, reply) => {
    const agentId = (request.params as { agentId: string }).agentId;
    try {
      return reply.send(await fastify.services.agents.restoreAgentProfile(agentId));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.delete("/api/v1/agents/:agentId", async (request, reply) => {
    const agentId = (request.params as { agentId: string }).agentId;
    const parsed = deleteQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }

    try {
      const deleted = await fastify.services.agents.hardDeleteAgentProfile(agentId);
      if (!deleted) {
        return reply.code(404).send({ error: `Agent profile ${agentId} not found` });
      }
      return reply.send({ deleted: true, agentId, mode: parsed.data.mode });
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });
};
