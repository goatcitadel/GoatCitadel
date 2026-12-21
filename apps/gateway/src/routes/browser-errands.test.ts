import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import rateLimit from "@fastify/rate-limit";
import type { BrowserErrandService } from "../services/browser-errands/browser-errand-service.js";
import {
  buildService,
  errandRequest,
  fakeGate,
  outcome,
} from "../services/browser-errands/browser-errand-test-fixtures.js";
import { browserErrandsRoutes } from "./browser-errands.js";

describe("browser errand routes", () => {
  let app: FastifyInstance | undefined;
  let service: BrowserErrandService | undefined;

  afterEach(async () => {
    await app?.close();
    await service?.dispose();
    app = undefined;
    service = undefined;
  });

  async function buildApp(errands: BrowserErrandService, options: { rateLimit?: boolean } = {}) {
    service = errands;
    app = Fastify();
    // As the Gateway registers it, minus its loopback allowance, so these requests count.
    if (options.rateLimit) await app.register(rateLimit, { global: false, timeWindow: "1 minute", allowList: [] });
    app.decorateRequest("authActorId", "operator-test");
    app.decorateRequest("authActorSource", "loopback");
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("gatewayRuntime", { browserErrandService: errands });
    await app.register(browserErrandsRoutes);
    return app;
  }

  it("stop route stops a running errand and withdraws its pending approval", async () => {
    let approvalAsked!: () => void;
    const asked = new Promise<void>((resolve) => (approvalAsked = resolve));
    // The gate waits on the operator until the errand's signal aborts, like the real one.
    const gate = fakeGate(vi.fn);
    const built = buildService(vi.fn, {
      createGate: (deps) => {
        gate.request = vi.fn(
          () =>
            new Promise<"stopped">((resolve) => {
              approvalAsked();
              deps.signal.addEventListener("abort", () => resolve("stopped"), { once: true });
            }),
        );
        return gate;
      },
      runLoop: async (deps) => {
        const answer = await deps.requestApproval({} as never);
        return outcome(answer === "stopped" ? "stopped" : "done");
      },
    });
    const fastify = await buildApp(built.service);
    const running = built.service.run(errandRequest());
    await asked;

    const status = await fastify.inject({ method: "GET", url: "/api/v1/browser-errands/by-tool-run/tool-run-1" });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({ toolRunId: "tool-run-1", state: "waiting_on_you" });
    const errandId = status.json().errandId as string;

    expect(
      (await fastify.inject({ method: "POST", url: `/api/v1/browser-errands/${errandId}/finish` })).statusCode,
    ).toBe(409);
    const stopped = await fastify.inject({ method: "POST", url: `/api/v1/browser-errands/${errandId}/stop` });
    expect(stopped.statusCode).toBe(200);
    expect(stopped.json()).toEqual({ stopped: true });
    expect(gate.withdrawPending).toHaveBeenCalledWith("operator-test");
    await expect(running).resolves.toMatchObject({ outcome: "stopped" });

    const again = await fastify.inject({ method: "POST", url: `/api/v1/browser-errands/${errandId}/stop` });
    expect(again.json()).toEqual({ stopped: false });
    const finished = await fastify.inject({ method: "GET", url: "/api/v1/browser-errands/by-tool-run/tool-run-1" });
    expect(finished.json()).toMatchObject({ state: "finished", outcome: "stopped" });
  });

  describe("remote hand-over", () => {
    const GESTURE = "gesture-0001";
    /** The pause a screen image names, read the way the routes serve it. */
    async function pauseOf(service: ReturnType<typeof buildService>["service"], errandId: string) {
      const screen = await service.remote.readScreen(errandId);
      if (!screen.ok) throw new Error("not paused");
      return screen.pause;
    }
    async function pausedOnBotCheck(options: { rateLimit?: boolean } = {}) {
      const built = buildService(vi.fn, {
        runLoop: async (deps) => outcome((await deps.waitForHandBack("bot_check")) === "stopped" ? "stopped" : "done"),
      });
      const fastify = await buildApp(built.service, options);
      const running = built.service.run(errandRequest());
      await vi.waitFor(() => expect(built.service.getStatus("tool-run-1")?.handOverReason).toBe("bot_check"));
      const errandId = built.service.getStatus("tool-run-1")!.errandId;
      const pause = await pauseOf(built.service, errandId);
      return { ...built, fastify, running, errandId, pause };
    }

    it("keeps room for the release after presses and moves use up their limit", async () => {
      const { fastify, running, errandId, pause } = await pausedOnBotCheck({ rateLimit: true });
      const pointer = (payload: { type: string; x: number; y: number }) =>
        fastify.inject({
          method: "POST",
          url: `/api/v1/browser-errands/${errandId}/remote/pointer`,
          payload: { gesture: GESTURE, page: 0, pause, ...payload },
        });
      expect((await pointer({ type: "down", x: 5, y: 5 })).statusCode).toBe(200);
      for (let index = 1; index < 600; index += 1) await pointer({ type: "move", x: 5, y: 5 });
      expect((await pointer({ type: "move", x: 5, y: 5 })).statusCode).toBe(429);
      const up = await pointer({ type: "up", x: 5, y: 5 });
      expect(up.statusCode).toBe(200);
      expect(up.json()).toMatchObject({ status: "accepted" });
      await fastify.inject({
        method: "POST",
        url: `/api/v1/browser-errands/${errandId}/remote/hand-back`,
        payload: { pause },
      });
      await running;
    });

    it("sends nothing and answers 503 when the audit log cannot record the input", async () => {
      const built = buildService(
        vi.fn,
        {
          runLoop: async (deps) =>
            outcome((await deps.waitForHandBack("bot_check")) === "stopped" ? "stopped" : "done"),
        },
        async () => {
          throw new Error("audit store unavailable");
        },
      );
      const fastify = await buildApp(built.service);
      const running = built.service.run(errandRequest());
      await vi.waitFor(() => expect(built.service.getStatus("tool-run-1")?.handOverReason).toBe("bot_check"));
      const errandId = built.service.getStatus("tool-run-1")!.errandId;
      const base = `/api/v1/browser-errands/${errandId}/remote`;
      const pause = await pauseOf(built.service, errandId);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const down = await fastify.inject({
        method: "POST",
        url: `${base}/pointer`,
        payload: { type: "down", x: 1, y: 1, gesture: GESTURE, page: 0, pause },
      });
      expect(down.statusCode).toBe(503);
      expect(down.json().error).toMatch(/could not be recorded/);
      const handBack = await fastify.inject({ method: "POST", url: `${base}/hand-back`, payload: { pause } });
      expect(handBack.statusCode).toBe(503);
      expect(built.browser.pointerEvents).toEqual([]);
      expect(built.service.getStatus("tool-run-1")?.state).toBe("waiting_on_you");
      warn.mockRestore();
      await built.service.stop(errandId, "operator-test");
      await running;
    });

    it("serves the page, relays a press and hands back while paused on a bot check", async () => {
      const { fastify, running, errandId, browser, pause } = await pausedOnBotCheck();
      const base = `/api/v1/browser-errands/${errandId}/remote`;

      const screen = await fastify.inject({ method: "GET", url: `${base}/screen` });
      expect(screen.statusCode).toBe(200);
      expect(screen.headers["content-type"]).toBe("image/png");
      expect(screen.headers["cache-control"]).toBe("private, no-store");
      expect(screen.rawPayload).toEqual(Buffer.from("people-png"));
      expect(screen.headers["x-errand-page"]).toBe("0");
      expect(screen.headers["x-errand-pause"]).toBe(pause);
      expect(screen.headers["access-control-expose-headers"]).toBe("X-Errand-Pause, X-Errand-Page");

      const down = await fastify.inject({
        method: "POST",
        url: `${base}/pointer`,
        payload: { type: "down", x: 640, y: 400, gesture: GESTURE, page: 0, pause },
      });
      expect(down.statusCode).toBe(200);
      const again = await fastify.inject({
        method: "POST",
        url: `${base}/pointer`,
        payload: { type: "down", x: 1, y: 1, gesture: GESTURE, page: 0, pause },
      });
      expect(again.statusCode).toBe(409);
      expect(again.json()).toEqual({ error: "A press is already held. Let go first.", reason: "already_pressed" });
      const otherDevice = await fastify.inject({
        method: "POST",
        url: `${base}/pointer`,
        payload: { type: "up", x: 1, y: 1, gesture: "another-gesture" },
      });
      expect(otherDevice.statusCode).toBe(409);
      expect(otherDevice.json()).toEqual({ error: "Another device is holding the press.", reason: "not_yours" });
      const up = await fastify.inject({
        method: "POST",
        url: `${base}/pointer`,
        payload: { type: "up", x: 640, y: 400, gesture: GESTURE },
      });
      expect(up.statusCode).toBe(200);
      expect(up.json()).toMatchObject({ status: "accepted", heldMs: expect.any(Number) });
      expect(browser.pointerEvents.map((event) => event.type)).toEqual(["down", "up"]);
      const stalePage = await fastify.inject({
        method: "POST",
        url: `${base}/pointer`,
        payload: { type: "down", x: 1, y: 1, gesture: GESTURE, page: 5, pause },
      });
      expect(stalePage.statusCode).toBe(409);
      expect(stalePage.json()).toEqual({ error: "The page changed. Look again, then press.", reason: "page_changed" });
      const stalePause = await fastify.inject({
        method: "POST",
        url: `${base}/pointer`,
        payload: { type: "down", x: 1, y: 1, gesture: GESTURE, page: 0, pause: "pause-from-another-screen" },
      });
      expect(stalePause.statusCode).toBe(409);
      expect(stalePause.json()).toMatchObject({ reason: "page_changed" });
      expect(browser.pointerEvents).toHaveLength(2);
      const noPause = await fastify.inject({ method: "POST", url: `${base}/hand-back` });
      expect(noPause.statusCode).toBe(400);
      const otherPause = await fastify.inject({
        method: "POST",
        url: `${base}/hand-back`,
        payload: { pause: "pause-from-another-screen" },
      });
      expect(otherPause.statusCode).toBe(409);

      const handBack = await fastify.inject({ method: "POST", url: `${base}/hand-back`, payload: { pause } });
      expect(handBack.statusCode).toBe(202);
      expect(handBack.json()).toEqual({ accepted: true });
      await expect(running).resolves.toMatchObject({ outcome: "done" });

      const late = await fastify.inject({ method: "GET", url: `${base}/screen` });
      expect(late.statusCode).toBe(404);
    });

    it("rejects malformed pointer input without touching the page", async () => {
      const { fastify, service: errands, errandId, browser, running } = await pausedOnBotCheck();
      const url = `/api/v1/browser-errands/${errandId}/remote/pointer`;
      for (const payload of [
        { type: "keypress", x: 1, y: 1, gesture: GESTURE },
        { type: "tap", x: -1, y: 1, gesture: GESTURE },
        { type: "tap", x: 1, gesture: GESTURE },
        { type: "tap", x: 1, y: 1, gesture: GESTURE, text: "hello" },
        { type: "tap", x: 1, y: 1 },
        { type: "tap", x: 1, y: 1, gesture: "short" },
        { type: "tap", x: 1, y: 1, gesture: GESTURE, page: -1 },
        { type: "tap", x: 1, y: 1, gesture: GESTURE, page: 0, pause: "no" },
      ]) {
        expect((await fastify.inject({ method: "POST", url, payload })).statusCode).toBe(400);
      }
      expect(browser.pointerEvents).toEqual([]);
      await errands.stop(errandId, "operator");
      await running;
    });

    it("refuses with 409 while the errand is running", async () => {
      let release!: () => void;
      const built = buildService(vi.fn, {
        runLoop: async () => {
          await new Promise<void>((resolve) => (release = resolve));
          return outcome("done");
        },
      });
      const fastify = await buildApp(built.service);
      const running = built.service.run(errandRequest());
      await vi.waitFor(() => expect(built.service.getStatus("tool-run-1")?.state).toBe("running"));
      const errandId = built.service.getStatus("tool-run-1")!.errandId;
      const base = `/api/v1/browser-errands/${errandId}/remote`;
      const pause = "pause-from-another-screen";
      expect((await fastify.inject({ method: "GET", url: `${base}/screen` })).statusCode).toBe(409);
      expect(
        (
          await fastify.inject({
            method: "POST",
            url: `${base}/pointer`,
            payload: { type: "tap", x: 1, y: 1, gesture: GESTURE, page: 0, pause },
          })
        ).statusCode,
      ).toBe(409);
      expect((await fastify.inject({ method: "POST", url: `${base}/hand-back`, payload: { pause } })).statusCode).toBe(
        409,
      );
      expect(built.browser.pointerEvents).toEqual([]);
      release();
      await running;
    });
  });

  it("status route returns 404 for an unknown tool run", async () => {
    const fastify = await buildApp(buildService(vi.fn).service);
    const response = await fastify.inject({ method: "GET", url: "/api/v1/browser-errands/by-tool-run/nope" });
    expect(response.statusCode).toBe(404);
  });

  it("checks the Browser Errands setting for a local Chrome read without launching a browser", async () => {
    let enabled = false;
    const { service: errands, launchBrowser } = buildService(vi.fn, {
      readAvailability: async () => (enabled ? "available" : "disabled"),
    });
    const fastify = await buildApp(errands);
    const endpoint = "/api/v1/browser-errands/chrome-read";
    const address = await fastify.listen({ port: 0, host: "127.0.0.1" });

    const disabled = await fetch(address + endpoint);
    expect(await disabled.json()).toEqual({ allowed: false });
    enabled = true;
    const allowed = await fetch(address + endpoint);
    expect(await allowed.json()).toEqual({ allowed: true });
    expect(allowed.headers.get("cache-control")).toBe("no-store");
    expect(launchBrowser).not.toHaveBeenCalled();
  });
});
