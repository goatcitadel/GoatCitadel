import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { voiceRoutes } from "./voice.js";

describe("voice talk state route", () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => await app?.close());

  async function start(updateTalkSessionLoopState: ReturnType<typeof vi.fn>) {
    app = Fastify();
    app.decorate("services", { voice: { updateTalkSessionLoopState } } as never);
    await app.register(voiceRoutes);
    return app;
  }

  it("records the talk loop state", async () => {
    const update = vi.fn(async () => ({ talkSessionId: "talk-1", state: "running", loopState: "speaking" }));
    const response = await (
      await start(update)
    ).inject({ method: "POST", url: "/api/v1/voice/talk/sessions/talk-1/state", payload: { loopState: "speaking" } });
    expect(response.statusCode).toBe(200);
    expect(update).toHaveBeenCalledWith("talk-1", "speaking");
  });

  it("rejects a state the loop does not have", async () => {
    const update = vi.fn();
    const response = await (
      await start(update)
    ).inject({ method: "POST", url: "/api/v1/voice/talk/sessions/talk-1/state", payload: { loopState: "dancing" } });
    expect(response.statusCode).toBe(400);
    expect(update).not.toHaveBeenCalled();
  });

  it("answers 409 for a stopped or unknown talk session", async () => {
    const update = vi.fn(async () => {
      throw new Error("Talk session talk-1 is stopped.");
    });
    const response = await (
      await start(update)
    ).inject({ method: "POST", url: "/api/v1/voice/talk/sessions/talk-1/state", payload: { loopState: "listening" } });
    expect(response.statusCode).toBe(409);
  });
});
