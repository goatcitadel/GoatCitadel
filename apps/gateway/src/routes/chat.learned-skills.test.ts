import Fastify from "fastify";
import { ConflictError, NotFoundError } from "@goatcitadel/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { registerChatLearnedSkillRoutes } from "./chat.learned-skills.js";

const listLearnedSkills = vi.fn();
const changeLearnedSkill = vi.fn();
const apps: Array<ReturnType<typeof Fastify>> = [];
const url = "/api/v1/chat/sessions/chat/learned-skills";
const headers = { authorization: "Bearer fixture" };
const payload = { workspaceId: "default", versionId: "v1", expectedRevision: 3 };

function start() {
  const app = Fastify();
  apps.push(app);
  app.decorate("requireOperatorAuth", async (request, reply) => {
    if (request.headers.authorization !== "Bearer fixture") return reply.code(401).send({ error: "Unauthorized" });
    request.authActorId = "fixture-operator";
  });
  app.decorate("services", { chatAssistantSupport: { listLearnedSkills, changeLearnedSkill } } as never);
  registerChatLearnedSkillRoutes(app);
  return app;
}

afterEach(async () => {
  vi.resetAllMocks();
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

it("lets only the operator read or change a chat's learned skills", async () => {
  const app = start();
  expect((await app.inject({ url })).statusCode).toBe(401);
  for (const action of ["undo", "switch-on"])
    expect((await app.inject({ url: `${url}/c1/${action}`, method: "POST", payload })).statusCode).toBe(401);
  expect(listLearnedSkills).not.toHaveBeenCalled();
  expect(changeLearnedSkill).not.toHaveBeenCalled();
});

it("reads within the workspace it was asked for", async () => {
  listLearnedSkills.mockResolvedValue({ items: [] });
  const response = await start().inject({ url: `${url}?workspaceId=default`, headers });
  expect(response.json()).toEqual({ items: [] });
  expect(listLearnedSkills).toHaveBeenCalledExactlyOnceWith("chat", "default");
});

it.each([
  ["undo", false],
  ["switch-on", true],
])("%s takes the actor from sign-in only", async (action, on) => {
  changeLearnedSkill.mockResolvedValue({ status: "done" });
  const app = start();
  const target = { url: `${url}/c1/${action}`, method: "POST" as const, headers };
  expect((await app.inject({ ...target, payload: { ...payload, actorId: "spoof" } })).statusCode).toBe(400);
  expect((await app.inject({ ...target, payload: { versionId: "v1" } })).statusCode).toBe(400);
  expect((await app.inject({ ...target, payload })).json()).toEqual({ status: "done" });
  expect(changeLearnedSkill).toHaveBeenCalledExactlyOnceWith(
    { ...payload, sessionId: "chat", candidateId: "c1", actorId: "fixture-operator" },
    on,
  );
});

it.each([
  [404, new NotFoundError({ entity: "Chat", id: "chat" })],
  [409, new ConflictError({ code: "WRITE_CONFLICT", message: "changed" })],
])("answers %i when the service refuses", async (status, error) => {
  changeLearnedSkill.mockRejectedValue(error);
  const response = await start().inject({ url: `${url}/c1/undo`, method: "POST", headers, payload });
  expect(response.statusCode).toBe(status);
});
