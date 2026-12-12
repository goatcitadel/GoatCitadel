import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { EventEmitter } from "node:events";
import type { DevDiagnosticsEvent } from "@goatcitadel/contracts";
import { devDiagnosticsRoutes, matchesDevDiagnosticsRouteFilter } from "./dev-diagnostics.js";

describe("dev diagnostics routes", () => {
  it.each(["replay", "keep-alive"])("releases stream resources on a failed %s write", async (stage) => {
    const unsubscribe = vi.fn();
    const subscribe = vi.fn(() => unsubscribe);
    const get = vi.fn();
    await devDiagnosticsRoutes(
      {
        get,
        services: {
          devDiagnostics: {
            isDevDiagnosticsEnabled: () => true,
            listDevDiagnostics: () => ({ items: stage === "replay" ? [{}] : [] }),
            subscribeDevDiagnostics: subscribe,
          },
        },
      } as never,
      {},
    );
    const handler = get.mock.calls.find(([path]) => path.endsWith("/stream"))![1];
    const raw = Object.assign(new EventEmitter(), {
      writeHead: vi.fn(),
      end: vi.fn(),
      write: vi.fn(() => true),
      destroyed: false,
    });
    const hijack = vi.fn();
    if (stage === "replay")
      raw.write.mockImplementationOnce(() => {
        raw.destroyed = true;
        return true;
      });
    vi.useFakeTimers();
    try {
      await handler({ raw: new EventEmitter(), query: {}, ip: "127.0.0.1" }, { raw, hijack, getHeader: vi.fn() });
      expect(hijack).toHaveBeenCalledBefore(raw.writeHead);
      if (stage === "keep-alive") {
        raw.destroyed = true;
        await vi.advanceTimersByTimeAsync(25000);
        expect(unsubscribe).toHaveBeenCalledTimes(1);
      } else {
        expect(subscribe).not.toHaveBeenCalled();
      }
      expect(raw.end).toHaveBeenCalledTimes(1);
      raw.emit("close");
      expect(raw.end).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  let app: FastifyInstance | null = null;

  afterEach(async () => {
    if (!app) {
      return;
    }
    await app.close();
    app = null;
  });

  it("returns 404 when dev diagnostics are disabled", async () => {
    app = Fastify();
    app.decorate("services", {
      devDiagnostics: { isDevDiagnosticsEnabled: () => false },
    } as never);
    await app.register(devDiagnosticsRoutes);

    const response = await app.inject({
      method: "GET",
      url: "/api/v1/dev/diagnostics",
    });

    expect(response.statusCode).toBe(404);
  });

  it("returns 404 when the dev diagnostics stream is disabled", async () => {
    app = Fastify();
    app.decorate("services", {
      devDiagnostics: { isDevDiagnosticsEnabled: () => false },
    } as never);
    await app.register(devDiagnosticsRoutes);

    const response = await app.inject({
      method: "GET",
      url: "/api/v1/dev/diagnostics/stream",
    });

    expect(response.statusCode).toBe(404);
  });

  it("returns 404 when startup diagnostics are disabled", async () => {
    app = Fastify();
    app.decorate("services", {
      devDiagnostics: { isDevDiagnosticsEnabled: () => false },
    } as never);
    await app.register(devDiagnosticsRoutes);

    const response = await app.inject({
      method: "GET",
      url: "/api/v1/dev/diagnostics/startup",
    });

    expect(response.statusCode).toBe(404);
  });

  it("rejects malformed diagnostic list and stream filters", async () => {
    app = Fastify();
    app.decorate("services", {
      devDiagnostics: { isDevDiagnosticsEnabled: () => true },
    } as never);
    await app.register(devDiagnosticsRoutes);

    const listResponse = await app.inject({
      method: "GET",
      url: "/api/v1/dev/diagnostics?limit=0",
    });
    const streamResponse = await app.inject({
      method: "GET",
      url: "/api/v1/dev/diagnostics/stream?replay=0",
    });

    expect(listResponse.statusCode).toBe(400);
    expect(streamResponse.statusCode).toBe(400);
  });

  it("lists diagnostics with forwarded filters", async () => {
    const listDevDiagnostics = vi.fn(() => ({
      items: [
        {
          id: "evt-1",
          timestamp: "2026-03-08T00:00:00.000Z",
          level: "info",
          category: "gateway",
          event: "request.start",
          message: "request started",
          source: "gateway",
        },
      ],
    }));
    app = Fastify();
    app.decorate("services", {
      devDiagnostics: { isDevDiagnosticsEnabled: () => true, listDevDiagnostics },
    } as never);
    await app.register(devDiagnosticsRoutes);

    const response = await app.inject({
      method: "GET",
      url: [
        "/api/v1/dev/diagnostics",
        "?category=gateway&level=info&correlationId=corr-1&runtimeKind=tool",
        "&runtimeStatus=running&runId=run-1&toolName=shell.exec&meetingSessionId=meeting-1&limit=25",
      ].join(""),
    });

    expect(response.statusCode).toBe(200);
    expect(listDevDiagnostics).toHaveBeenCalledWith({
      category: "gateway",
      correlationId: "corr-1",
      level: "info",
      meetingSessionId: "meeting-1",
      limit: 25,
      runId: "run-1",
      runtimeKind: "tool",
      runtimeStatus: "running",
      toolName: "shell.exec",
    });
    expect(response.json()).toEqual({
      items: [
        {
          id: "evt-1",
          timestamp: "2026-03-08T00:00:00.000Z",
          level: "info",
          category: "gateway",
          event: "request.start",
          message: "request started",
          source: "gateway",
        },
      ],
    });
  });

  it("returns the startup phase snapshot from the diagnostics service", async () => {
    const snapshot = {
      phases: [
        {
          id: "build_app",
          owner: "gateway.main",
          status: "completed",
          startedAt: "2026-03-08T00:00:00.000Z",
          finishedAt: "2026-03-08T00:00:01.000Z",
          durationMs: 1000,
        },
      ],
      inProgress: [],
      ready: true,
    };
    const getStartupPhaseSnapshot = vi.fn(() => snapshot);
    app = Fastify();
    app.decorate("services", {
      devDiagnostics: { isDevDiagnosticsEnabled: () => true, getStartupPhaseSnapshot },
    } as never);
    await app.register(devDiagnosticsRoutes);

    const response = await app.inject({
      method: "GET",
      url: "/api/v1/dev/diagnostics/startup",
    });

    expect(response.statusCode).toBe(200);
    expect(getStartupPhaseSnapshot).toHaveBeenCalledTimes(1);
    expect(response.json()).toEqual(snapshot);
  });

  it("matches streamed diagnostics only when all requested filters match", () => {
    const event: DevDiagnosticsEvent = {
      id: "evt-1",
      timestamp: "2026-03-08T00:00:00.000Z",
      level: "info",
      category: "gateway",
      event: "request.start",
      message: "request started",
      source: "gateway",
      correlationId: "corr-1",
      runtimeKind: "tool",
      runtimeStatus: "running",
      runId: "run-1",
      toolName: "shell.exec",
      meetingSessionId: "meeting-1",
    };

    expect(matchesDevDiagnosticsRouteFilter(event, {})).toBe(true);
    expect(
      matchesDevDiagnosticsRouteFilter(event, {
        category: "gateway",
        correlationId: "corr-1",
        level: "info",
        meetingSessionId: "meeting-1",
        runId: "run-1",
        runtimeKind: "tool",
        runtimeStatus: "running",
        toolName: "shell.exec",
      }),
    ).toBe(true);
    expect(matchesDevDiagnosticsRouteFilter(event, { level: "error" })).toBe(false);
    expect(matchesDevDiagnosticsRouteFilter(event, { category: "llm" })).toBe(false);
    expect(matchesDevDiagnosticsRouteFilter(event, { correlationId: "corr-2" })).toBe(false);
    expect(matchesDevDiagnosticsRouteFilter(event, { runtimeKind: "chat" })).toBe(false);
    expect(matchesDevDiagnosticsRouteFilter(event, { runtimeStatus: "failed" })).toBe(false);
    expect(matchesDevDiagnosticsRouteFilter(event, { runId: "run-2" })).toBe(false);
    expect(matchesDevDiagnosticsRouteFilter(event, { toolName: "browser.search" })).toBe(false);
    expect(matchesDevDiagnosticsRouteFilter(event, { meetingSessionId: "meeting-2" })).toBe(false);
  });
});
