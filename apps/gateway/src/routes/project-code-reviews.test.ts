import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConflictError } from "@goatcitadel/contracts";
import { projectCodeReviewRoutes } from "./project-code-reviews.js";

const PROJECT = "/api/v1/review/projects/project-1";
const model = { providerId: "acme", model: "reader" };

const service = {
  readChanges: vi.fn(async () => ({ projectId: "project-1", state: "ready", changedFiles: 2 })),
  list: vi.fn(async () => ({ items: [] })),
  start: vi.fn(async () => ({ reviewRunId: "review-1" })),
  get: vi.fn(async () => ({ reviewRunId: "review-1" })),
  stop: vi.fn(async () => ({ reviewRunId: "review-1", status: "cancelled" })),
  changeFinding: vi.fn(async () => ({ findingId: "finding-1" })),
};

let app: FastifyInstance;
let signedIn: boolean;

beforeEach(async () => {
  vi.clearAllMocks();
  signedIn = true;
  app = Fastify();
  app.decorate("gatewayRuntime", { projectCodeReviewService: service } as never);
  app.decorateRequest("authActorId", undefined);
  app.decorate("requireOperatorAuth", (async (request: { authActorId?: string }, reply: never) => {
    if (!signedIn) return (reply as { code(status: number): { send(body: object): void } }).code(401).send({});
    request.authActorId = "ada";
  }) as never);
  await app.register(projectCodeReviewRoutes);
});
afterEach(async () => {
  await app.close();
});

const post = async (path: string, payload?: object) =>
  await app.inject({ method: "POST", url: `${PROJECT}${path}`, ...(payload ? { payload } : {}) });

describe("the routes of a project's code reviews", () => {
  it("are for the operator only", async () => {
    signedIn = false;
    const answers = [
      await app.inject(`${PROJECT}/changes`),
      await app.inject(`${PROJECT}/runs`),
      await app.inject(`${PROJECT}/runs/review-1`),
      await post("/runs", { models: [model] }),
      await post("/runs/review-1/stop"),
      await post("/runs/review-1/findings/finding-1/dismiss"),
    ];

    expect(answers.map(({ statusCode }) => statusCode)).toEqual(answers.map(() => 401));
    for (const method of Object.values(service)) expect(method).not.toHaveBeenCalled();
  });

  it("take the project from the address, with the workspace and Citadel the person is in", async () => {
    const scope = { projectId: "project-1", workspaceId: "shop", citadelId: "home" };
    const query = "?workspaceId=shop&citadelId=home";

    expect((await app.inject(`${PROJECT}/changes${query}`)).json()).toMatchObject({ state: "ready", changedFiles: 2 });
    await app.inject(`${PROJECT}/runs${query}`);
    await app.inject(`${PROJECT}/runs/review-1${query}`);
    await post(`/runs/review-1/stop${query}`);

    expect(service.readChanges).toHaveBeenCalledWith(scope);
    expect(service.list).toHaveBeenCalledWith(scope);
    expect(service.get).toHaveBeenCalledWith(scope, "review-1");
    expect(service.stop).toHaveBeenCalledWith(scope, "review-1", "ada");
  });

  it("start a review with the chosen models and an optional limit, and nothing else from the request", async () => {
    const response = await post("/runs", {
      models: [model],
      costLimitUsd: 0.5,
      rootPath: "C:/other",
      workspacePath: "x",
    });

    expect(response.statusCode).toBe(202);
    expect(service.start).toHaveBeenCalledWith(
      { projectId: "project-1" },
      { models: [model], costLimitUsd: 0.5, actorId: "ada" },
    );
  });

  it.each([
    ["no model", { models: [] }],
    ["seven models", { models: Array.from({ length: 7 }, () => model) }],
    ["a limit of nothing", { models: [model], costLimitUsd: 0 }],
    ["no body", undefined],
  ])("refuse a review with %s", async (_case, payload) => {
    expect((await post("/runs", payload)).statusCode).toBe(400);
    expect(service.start).not.toHaveBeenCalled();
  });

  it.each([
    ["accept", undefined, { kind: "accept" }],
    ["dismiss", undefined, { kind: "dismiss" }],
    ["reopen", undefined, { kind: "reopen" }],
    ["request-fix", { sessionId: "session-1" }, { kind: "request-fix", sessionId: "session-1" }],
    ["close", undefined, { kind: "close" }],
    ["close", { followUpReviewRunId: "review-2", kind: "dismiss" }, { kind: "close", followUpReviewRunId: "review-2" }],
  ])("change a finding with %s", async (action, payload, change) => {
    expect((await post(`/runs/review-1/findings/finding-1/${action}`, payload)).statusCode).toBe(200);
    expect(service.changeFinding).toHaveBeenCalledWith(
      { projectId: "project-1" },
      "review-1",
      "finding-1",
      change,
      "ada",
    );
  });

  it.each([
    ["delete", undefined],
    ["request-fix", undefined],
    ["close", { followUpReviewRunId: "" }],
  ])("refuse %s with %j", async (action, payload) => {
    expect((await post(`/runs/review-1/findings/finding-1/${action}`, payload)).statusCode).toBe(400);
    expect(service.changeFinding).not.toHaveBeenCalled();
  });

  it("pass on why the service refused", async () => {
    service.start.mockRejectedValueOnce(new ConflictError({ message: "A review of this project is already running." }));
    const response = await post("/runs", { models: [model] });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: "A review of this project is already running." });
  });
});
