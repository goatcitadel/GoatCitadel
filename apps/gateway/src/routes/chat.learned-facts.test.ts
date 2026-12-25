import Fastify from "fastify";
import { ConflictError, NotFoundError } from "@goatcitadel/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { registerChatLearnedFactRoutes } from "./chat.learned-facts.js";

const listLearnedFacts = vi.fn();
const changeLearnedFact = vi.fn();
const apps: Array<ReturnType<typeof Fastify>> = [];
const url = "/api/v1/chat/sessions/chat/learned-facts";
const headers = { authorization: "Bearer fixture" };
const payload = { workspaceId: "default", revision: "a".repeat(64) };
const actions = ["undo", "save", "dismiss"] as const;

function start() {
  const app = Fastify();
  apps.push(app);
  app.decorate("requireOperatorAuth", async (request, reply) => {
    if (request.headers.authorization !== "Bearer fixture") return reply.code(401).send({ error: "Unauthorized" });
    request.authActorId = "fixture-operator";
  });
  app.decorate("services", { chatAssistantSupport: { listLearnedFacts, changeLearnedFact } } as never);
  registerChatLearnedFactRoutes(app);
  return app;
}

afterEach(async () => {
  vi.resetAllMocks();
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

it("lets only the operator read or change a chat's learned facts", async () => {
  const app = start();
  expect((await app.inject({ url })).statusCode).toBe(401);
  for (const action of actions)
    expect((await app.inject({ url: `${url}/c1/${action}`, method: "POST", payload })).statusCode).toBe(401);
  expect(listLearnedFacts).not.toHaveBeenCalled();
  expect(changeLearnedFact).not.toHaveBeenCalled();
});

it("reads within the workspace it was asked for", async () => {
  listLearnedFacts.mockResolvedValue({ items: [] });
  const response = await start().inject({ url: `${url}?workspaceId=default`, headers });
  expect(response.json()).toEqual({ items: [] });
  expect(listLearnedFacts).toHaveBeenCalledExactlyOnceWith("chat", "default");
});

it.each(actions)("%s takes the actor from sign-in only", async (action) => {
  changeLearnedFact.mockResolvedValue({ status: "done" });
  const app = start();
  const target = { url: `${url}/c1/${action}`, method: "POST" as const, headers };
  expect((await app.inject({ ...target, payload: { ...payload, actorId: "spoof" } })).statusCode).toBe(400);
  expect((await app.inject({ ...target, payload: { revision: "short" } })).statusCode).toBe(400);
  expect((await app.inject({ ...target, payload })).json()).toEqual({ status: "done" });
  expect(changeLearnedFact).toHaveBeenCalledExactlyOnceWith(
    { ...payload, sessionId: "chat", candidateId: "c1", actorId: "fixture-operator" },
    action,
  );
});

it.each([
  [404, new NotFoundError({ entity: "Chat", id: "chat" })],
  [409, new ConflictError({ code: "WRITE_CONFLICT", message: "changed" })],
])("answers %i when the service refuses", async (status, error) => {
  changeLearnedFact.mockRejectedValue(error);
  const response = await start().inject({ url: `${url}/c1/undo`, method: "POST", headers, payload });
  expect(response.statusCode).toBe(status);
});
