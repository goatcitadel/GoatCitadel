import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { idempotencyHeaderPlugin } from "../plugins/idempotency.js";
import { promptPackRoutes } from "./prompt-packs.js";

describe("prompt-pack run route", () => {
  let app: FastifyInstance | null = null;

  afterEach(async () => {
    if (!app) {
      return;
    }
    await app.close();
    app = null;
  });

  it("searches a bounded draft without storing a mutation fingerprint", async () => {
    const searchPromptPackTemplates = vi.fn(async () => []);
    const claim = vi.fn();
    app = Fastify();
    app.decorate("services", { promptPacks: { searchPromptPackTemplates } } as never);
    await app.register(idempotencyHeaderPlugin, { mutationStore: { claim } as never });
    await app.register(promptPackRoutes);
    const url = "/api/v1/prompt-packs/templates/search";
    const headers = { "idempotency-key": "search-fixture" };
    const payload = { q: "Équipe" };
    expect((await app.inject({ method: "POST", url, payload })).statusCode).toBe(400);
    const response = await app.inject({ method: "POST", url, headers, payload });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ items: [] });
    const tooLong = await app.inject({ method: "POST", url, headers, payload: { q: "x".repeat(257) } });
    expect(tooLong.statusCode).toBe(400);
    expect(searchPromptPackTemplates).toHaveBeenCalledExactlyOnceWith("Équipe");
    expect(claim).not.toHaveBeenCalled();
  });

  it("passes placeholder values through to prompt-pack run service", async () => {
    const runPromptPackTest = vi.fn(async () => ({
      runId: "run-1",
      packId: "pack-1",
      testId: "test-1",
      status: "completed",
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    }));

    app = Fastify();
    app.decorate("services", {
      promptPacks: {
        runPromptPackTest,
      },
    } as never);
    await app.register(promptPackRoutes);

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/prompt-packs/pack-1/tests/test-1/run",
      payload: {
        providerId: "glm",
        model: "glm-5",
        placeholderValues: {
          "<PASTE A SIMPLE PUBLIC URL>": "https://example.com",
          "<TOPIC>": "ai tooling",
        },
      },
    });

    expect(response.statusCode).toBe(200);
    expect(runPromptPackTest).toHaveBeenCalledWith("pack-1", "test-1", {
      providerId: "glm",
      model: "glm-5",
      placeholderValues: {
        "<PASTE A SIMPLE PUBLIC URL>": "https://example.com",
        "<TOPIC>": "ai tooling",
      },
    });
  });
});
