import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import rateLimit from "@fastify/rate-limit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { idempotencyHeaderPlugin } from "../plugins/idempotency.js";
import { createSkillTestBench, held, target } from "../services/skill-tests/skill-test.test-support.js";
import { capabilitySkillTestRoutes } from "./capability-skill-tests.js";

const TESTS = "/api/v1/capabilities/skills/tests";
const QUERY = `${TESTS}?${new URLSearchParams(target)}`;
const TEST = { request: "List the fixes", mustMention: ["issue numbers"] };

let bench: Awaited<ReturnType<typeof createSkillTestBench>>;
let app: FastifyInstance;

/** What is noted about each change by its key: the same request is only ever run again while it is "open". */
const noted = new Map<string, "done" | "open">();
const mutationStore = {
  claim: async () => ({ outcome: "claimed", record: {} }),
  markCompleted: async ({ idempotencyKey }: { idempotencyKey: string }) => void noted.set(idempotencyKey, "done"),
  markFailed: async ({ idempotencyKey }: { idempotencyKey: string }) => void noted.set(idempotencyKey, "open"),
};
/** Comes after the answer. */
const noteOf = (key: string) =>
  vi.waitFor(() => {
    expect(noted.has(key)).toBe(true);
    return noted.get(key);
  });

async function build(services: object) {
  const server = Fastify();
  await server.register(rateLimit, { global: false });
  await server.register(idempotencyHeaderPlugin, { mutationStore: mutationStore as never });
  server.decorate("services", services as never);
  server.decorate("requireOperatorAuth", (async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers["x-visitor"]) await reply.code(403).send({ error: "Operator only" });
  }) as never);
  await server.register(capabilitySkillTestRoutes);
  return server;
}

beforeEach(async () => {
  noted.clear();
  bench = await createSkillTestBench();
  app = await build({ capabilitySkillTests: bench.service });
});
afterEach(async () => {
  await app.close();
  await bench.dispose();
});

let writes = 0;
function send(method: "PUT" | "POST", url: string, payload: object) {
  writes += 1;
  return app.inject({ method, url, payload, headers: { "idempotency-key": `write-${writes}` } });
}

describe("the routes for a skill's tests", () => {
  it("save, run, read and stop", async () => {
    const saved = await send("PUT", TESTS, { ...target, expectedVersion: 0, tests: [TEST] });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ version: 1, tests: [TEST] });

    bench.models.state.answer = () => held().promise;
    const started = await send("POST", `${TESTS}/run`, target);
    expect(started.statusCode).toBe(202);
    const { runId } = started.json().run;

    const read = await app.inject({ method: "GET", url: QUERY });
    expect(read.headers["cache-control"]).toBe("no-store");
    expect(read.json().run).toMatchObject({ runId, status: "running" });

    const stopped = await send("POST", `${TESTS}/stop`, { ...target, runId });
    expect(stopped.statusCode).toBe(200);
    expect(stopped.json().run.status).toBe("stopped");
  });

  it("count a run as stopped even though its skill has gone", async () => {
    await send("PUT", TESTS, { ...target, expectedVersion: 0, tests: [TEST] });
    bench.models.state.answer = () => held().promise;
    const { runId } = (await send("POST", `${TESTS}/run`, target)).json().run;
    bench.shelf.uninstall("reports");
    expect((await send("POST", `${TESTS}/stop`, { ...target, runId })).statusCode).toBe(404);
    expect(await noteOf(`write-${writes}`)).toBe("done");
  });

  it("never ask a model twice for the same request, whatever it answered", async () => {
    bench.models.state.answer = () => "Sorry, I have no ideas.";
    expect((await send("POST", `${TESTS}/suggest`, target)).statusCode).toBe(400);
    expect(await noteOf(`write-${writes}`)).toBe("done");

    // Nothing was asked here, so the same request may come again.
    bench.models.state.spendingStop = "Today's spending limit is reached.";
    expect((await send("POST", `${TESTS}/suggest`, target)).statusCode).toBe(400);
    expect(await noteOf(`write-${writes}`)).toBe("open");
    expect(bench.models.asked).toHaveLength(1);
  });

  it("suggest tests", async () => {
    bench.models.state.answer = () => JSON.stringify({ tests: [TEST] });
    const response = await send("POST", `${TESTS}/suggest`, { ...target, providerId: "other" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ suggestions: [TEST], providerId: "other" });
  });

  it("answer a refusal with words the page shows", async () => {
    bench.shelf.switchOff("reports");
    await send("PUT", TESTS, { ...target, expectedVersion: 0, tests: [TEST] });
    const refused = await send("POST", `${TESTS}/run`, target);
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toBe("This skill is off. Switch it on, then run its tests.");

    const outdated = await send("PUT", TESTS, { ...target, expectedVersion: 0, tests: [] });
    expect(outdated.statusCode).toBe(400);
    expect(outdated.json().error).toContain("changed in another window");
  });

  it("answer 404 for a skill this workspace doesn't have", async () => {
    const gone = { ...target, skillId: "bundled:unknown" };
    const answers = await Promise.all([
      app.inject({ method: "GET", url: `${TESTS}?${new URLSearchParams(gone)}` }),
      send("PUT", TESTS, { ...gone, expectedVersion: 0, tests: [TEST] }),
      send("POST", `${TESTS}/run`, gone),
      send("POST", `${TESTS}/stop`, { ...gone, runId: "run" }),
      send("POST", `${TESTS}/suggest`, gone),
    ]);
    expect(answers.map(({ statusCode }) => statusCode)).toEqual([404, 404, 404, 404, 404]);
    expect(bench.settings.rows.size).toBe(0);
  });

  it.each([
    ["a test without anything to check", { tests: [{ request: "x", mustMention: [] }] }],
    ["a test that says nothing", { tests: [{ request: "  ", mustMention: ["x"] }] }],
    ["a field nobody knows", { tests: [], workspace: "other" }],
    ["no version", { tests: [], expectedVersion: undefined }],
  ])("refuse %s", async (_what, body) => {
    const response = await send("PUT", TESTS, { ...target, expectedVersion: 0, ...body });
    expect(response.statusCode).toBe(400);
    expect(bench.settings.rows.size).toBe(0);
  });

  it("are for the operator only", async () => {
    const headers = { "x-visitor": "yes", "idempotency-key": "visitor" };
    const answers = await Promise.all([
      app.inject({ method: "GET", url: QUERY, headers }),
      app.inject({ method: "PUT", url: TESTS, headers, payload: { ...target, expectedVersion: 0, tests: [TEST] } }),
      app.inject({ method: "POST", url: `${TESTS}/run`, headers, payload: target }),
      app.inject({ method: "POST", url: `${TESTS}/stop`, headers, payload: { ...target, runId: "run" } }),
      app.inject({ method: "POST", url: `${TESTS}/suggest`, headers, payload: target }),
    ]);
    expect(answers.map(({ statusCode }) => statusCode)).toEqual([403, 403, 403, 403, 403]);
  });

  it("need a key against sending a change twice", async () => {
    const response = await app.inject({ method: "POST", url: `${TESTS}/run`, payload: target });
    expect(response.statusCode).toBe(400);
  });

  it("end the model call when the page that wanted suggestions has gone", async () => {
    bench.models.state.answer = () => held().promise;
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as AddressInfo;
    const page = new AbortController();
    const pending = fetch(`http://127.0.0.1:${port}${TESTS}/suggest`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "leaving" },
      body: JSON.stringify(target),
      signal: page.signal,
    });
    await vi.waitFor(() => expect(bench.models.inFlight.now).toBe(1));
    page.abort();
    await expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(bench.models.inFlight.now).toBe(0));
    expect(await noteOf("leaving")).toBe("done");
  });

  it("say so when skills can't be tested", async () => {
    const bare = await build({});
    const response = await bare.inject({ method: "GET", url: QUERY });
    expect(response.statusCode).toBe(503);
    await bare.close();
  });
});
