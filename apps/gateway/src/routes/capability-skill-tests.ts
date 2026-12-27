import type { FastifyInstance, FastifyPluginAsync, FastifyReply } from "fastify";
import { z } from "zod";
import { ServiceUnavailableError } from "@goatcitadel/contracts";
import { markMutationCommitted } from "../plugins/idempotency.js";
import { sendRouteError } from "./_error-handler.js";
import { withRouteAccess } from "./route-access.js";

const text = z.string().trim().min(1);
const id = z.string().min(1).max(200);
const targetSchema = z.object({ workspaceId: id, skillId: z.string().min(1).max(300) }).strict();
const saveSchema = targetSchema.extend({
  expectedVersion: z.number().int().nonnegative(),
  tests: z.array(z.object({ testId: id.optional(), request: text, mustMention: z.array(text).min(1) }).strict()),
});
const modelChoiceSchema = targetSchema.extend({ providerId: text.optional(), model: text.optional() });
const runSchema = modelChoiceSchema.extend({ testId: id.optional() });
const stopSchema = targetSchema.extend({ runId: id });

const TESTS_URL = "/api/v1/capabilities/skills/tests";
// A page reads every few seconds while tests run.
const READ_RATE_LIMIT = { max: 120, timeWindow: "1 minute" } as const;
const CHANGE_RATE_LIMIT = { max: 60, timeWindow: "1 minute" } as const;

/** A skill's own tests: what a person wrote, running them with a real model, and tests a model suggests. */
export const capabilitySkillTestRoutes: FastifyPluginAsync = async (fastify) => {
  const read = withRouteAccess(fastify, "operator", { config: { rateLimit: READ_RATE_LIMIT } });
  const change = withRouteAccess(fastify, "operator", { config: { rateLimit: CHANGE_RATE_LIMIT } });

  fastify.get(TESTS_URL, read, async (request, reply) => {
    const query = targetSchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: query.error.flatten() });
    try {
      markNoStore(reply);
      return await reply.send(await requireTests(fastify).read(query.data));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  /** Saves the whole list. A list based on an older version is a 400 that says so. */
  fastify.put(TESTS_URL, change, async (request, reply) => {
    const body = saveSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
    try {
      markNoStore(reply);
      const saved = await requireTests(fastify).save(body.data);
      await markMutationCommitted(request);
      return await reply.send(saved);
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  /** 202 once the run is saved as started. The tests themselves run after the answer. */
  fastify.post(`${TESTS_URL}/run`, change, async (request, reply) => {
    const body = runSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
    try {
      markNoStore(reply);
      const started = await requireTests(fastify).run(body.data);
      await markMutationCommitted(request);
      return await reply.code(202).send(started);
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  fastify.post(`${TESTS_URL}/stop`, change, async (request, reply) => {
    const body = stopSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
    try {
      markNoStore(reply);
      return await reply.send(await requireTests(fastify).stop(body.data, () => markMutationCommitted(request)));
    } catch (error) {
      return sendRouteError(reply, error, request.log);
    }
  });

  /**
   * Saves nothing, but the call can cost something: once a model was asked, the same request never asks again. The
   * call ends when the page that wanted it goes away.
   */
  fastify.post(`${TESTS_URL}/suggest`, change, async (request, reply) => {
    const body = modelChoiceSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
    const abandoned = requestAbandoned(reply);
    const onAsk = () => markMutationCommitted(request);
    try {
      markNoStore(reply);
      return await reply.send(await requireTests(fastify).suggest(body.data, abandoned, onAsk));
    } catch (error) {
      if (abandoned.aborted) return reply.code(499).send();
      return sendRouteError(reply, error, request.log);
    }
  });
};

function requireTests(fastify: FastifyInstance) {
  const owner = fastify.services.capabilitySkillTests;
  if (!owner) throw new ServiceUnavailableError("Skills can't be tested right now.");
  return owner;
}

function markNoStore(reply: FastifyReply): void {
  reply.header("cache-control", "no-store");
}

function requestAbandoned(reply: FastifyReply): AbortSignal {
  const abandoned = new AbortController();
  const closed = () => {
    if (!reply.raw.writableEnded) abandoned.abort();
  };
  // It can already have gone while the request waited its turn, and "close" doesn't come again.
  if (reply.raw.destroyed) closed();
  else reply.raw.once("close", closed);
  return abandoned.signal;
}
