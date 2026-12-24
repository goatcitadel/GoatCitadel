import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerChatGoalRunRoutes } from "./chat.goal-runs.js";

const app = () => {
  const instance = Fastify();
  const services = {
    getGoalRun: vi.fn(async () => ({ checksAvailable: true, goalRun: null })),
    startGoalRun: vi.fn(async (_input: object) => ({ checksAvailable: true, goalRun: null })),
    changeGoalRun: vi.fn(async (_input: object) => ({ checksAvailable: true, goalRun: null })),
  };
  instance.decorate("requireOperatorAuth", async (request, reply) => {
    if (request.headers.authorization !== "Bearer fixture") return reply.code(401).send({ error: "Unauthorized" });
    request.authActorId = "fixture-operator";
  });
  instance.decorate("services", { chatAssistantSupport: services } as never);
  registerChatGoalRunRoutes(instance);
  return { instance, services };
};
const headers = { authorization: "Bearer fixture" };
const url = "/api/v1/chat/sessions/chat-1/goal-runs";
const body = { goal: "Make the tests pass", checkCommand: "pnpm test", maxSteps: 20, budgetUsd: 3 };

describe("chat goal routes", () => {
  let t: ReturnType<typeof app>;
  beforeEach(() => {
    t = app();
  });
  afterEach(async () => {
    await t.instance.close();
  });

  it("needs the operator to be signed in", async () => {
    expect((await t.instance.inject({ url })).statusCode).toBe(401);
    for (const path of [url, `${url}/goal-1/pause`, `${url}/goal-1/keep-going`, `${url}/goal-1/end`])
      expect((await t.instance.inject({ method: "POST", url: path, payload: body })).statusCode).toBe(401);
    for (const service of Object.values(t.services)) expect(service).not.toHaveBeenCalled();
  });

  it("reads and starts a goal, recording who started it", async () => {
    expect((await t.instance.inject({ url, headers })).json()).toEqual({ checksAvailable: true, goalRun: null });
    const started = await t.instance.inject({ method: "POST", headers, url, payload: body });
    expect(started.statusCode).toBe(200);
    expect(t.services.startGoalRun).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "chat-1", input: body, actorId: "fixture-operator" }),
    );
  });

  it.each([
    ["a blank goal", { ...body, goal: "  " }],
    ["a step count that isn't offered", { ...body, maxSteps: 5000 }],
    ["a spend that isn't offered", { ...body, budgetUsd: 999 }],
    ["a command with a line break", { ...body, checkCommand: "pnpm test\nrm x" }],
    ["fields it doesn't know", { ...body, goalCheck: { kind: "goal_check" } }],
  ])("refuses %s", async (_name, payload) => {
    expect((await t.instance.inject({ method: "POST", headers, url, payload })).statusCode).toBe(400);
    expect(t.services.startGoalRun).not.toHaveBeenCalled();
  });

  it("treats an empty command as no command", async () => {
    await t.instance.inject({ method: "POST", headers, url, payload: { ...body, checkCommand: " " } });
    expect(t.services.startGoalRun).toHaveBeenCalledWith(
      expect.objectContaining({ input: expect.not.objectContaining({ checkCommand: expect.anything() }) }),
    );
  });

  it.each([
    ["pause", "pause"],
    ["keep-going", "keep_going"],
    ["end", "end"],
  ])("changes the named goal: %s", async (path, action) => {
    const result = await t.instance.inject({ method: "POST", headers, url: `${url}/goal-1/${path}`, payload: {} });
    expect(result.statusCode).toBe(200);
    expect(t.services.changeGoalRun).toHaveBeenCalledWith({ sessionId: "chat-1", goalId: "goal-1", action });
  });
});
