import { ConflictError } from "@goatcitadel/contracts";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { protectedKeysRoutes } from "./protected-keys.js";

const START_OVER = "/api/v1/protected-keys/saved_requests/start-over";
let app: FastifyInstance;
let allowed: boolean;
const protectedKeys = { list: vi.fn(), startOver: vi.fn() };

beforeEach(async () => {
  vi.resetAllMocks();
  allowed = true;
  app = Fastify();
  app.decorate(
    "requireOperatorAuth",
    async (_request: unknown, reply: { code(status: number): { send(body: unknown): void } }) => {
      if (!allowed) reply.code(403).send({ error: "operator only" });
    },
  );
  app.decorate("services", { protectedKeys } as never);
  await app.register(protectedKeysRoutes);
});
afterEach(async () => await app.close());

it("lists problems and starts over for an operator", async () => {
  const items = [{ key: "saved_requests", problem: "missing", message: "m", canStartOver: true }];
  protectedKeys.list.mockResolvedValue({ items });
  protectedKeys.startOver.mockResolvedValue({ items: [] });
  expect((await app.inject({ url: "/api/v1/protected-keys/issues" })).json()).toEqual({ items });
  expect((await app.inject({ method: "POST", url: START_OVER })).json()).toEqual({ items: [] });
  expect(protectedKeys.startOver).toHaveBeenCalledExactlyOnceWith("saved_requests");
});

it("refuses a caller who is not the operator, an unknown key and a conflict", async () => {
  expect(
    (await app.inject({ method: "POST", url: START_OVER.replace("saved_requests", "citadel_vault") })).statusCode,
  ).toBe(400);
  allowed = false;
  expect((await app.inject({ method: "POST", url: START_OVER })).statusCode).toBe(403);
  expect((await app.inject({ url: "/api/v1/protected-keys/issues" })).statusCode).toBe(403);
  expect(protectedKeys.startOver).not.toHaveBeenCalled();
  allowed = true;
  protectedKeys.startOver.mockRejectedValue(new ConflictError({ message: "Reject it there" }));
  expect((await app.inject({ method: "POST", url: START_OVER })).statusCode).toBe(409);
});
