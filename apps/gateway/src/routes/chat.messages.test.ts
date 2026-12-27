import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { ConflictError, NotFoundError } from "@goatcitadel/contracts";
import type { ChatStreamMutationLifecycle } from "../services/chat-turn-types.js";
import { chatRoutes } from "./chat.js";

describe("chat message routes", () => {
  let app: FastifyInstance | null = null;

  afterEach(async () => {
    if (!app) {
      return;
    }
    await app.close();
    app = null;
  });

  it.each(["success", "busy", "changed", "postcommit", "concurrent"])(
    "claims research only with the canonical Chat write (%s)",
    async (scenario) => {
      const decision = {
        action: "send",
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        selectionSource: "manual",
        fallbackPolicy: "off",
        fallbackResult: "not_applicable",
        runtimeReachability: "not_checked",
        runtimeClass: "cloud",
        fingerprint: "fresh-research",
      };
      let attempt = 0;
      const agentSendChatMessage = vi.fn(
        async (
          _id: string,
          _body: unknown,
          _actor: unknown,
          _companion: unknown,
          lifecycle: ChatStreamMutationLifecycle,
        ) => {
          attempt++;
          if (scenario === "busy" && attempt === 1) throw new ConflictError({ message: "Chat is busy." });
          await lifecycle.commitAlongsideCanonicalWrite?.();
          await lifecycle.markCommitted();
          if (scenario === "postcommit") throw new Error("Delivery failed after commit.");
          return { sessionId: "session" };
        },
      );
      const routePreflight = vi.fn(async () => ({ decision }));
      let used = false;
      const continuation = vi.fn(async (_key: unknown, claim?: string) => {
        if (used) return undefined;
        if (claim && scenario === "changed") return "A different continuation";
        if (claim) used = true;
        return "Continue public research only";
      });
      app = Fastify();
      app.decorateRequest("authActorId", "owner");
      app.decorateRequest("authActorSource", "loopback");
      app.decorate("requireOperatorAuth", async () => undefined);
      app.decorate("gatewayRuntime", { browserErrandService: { continuation } } as never);
      app.decorate("services", {
        chatSupport: { getChatSessionPrefs: async () => ({ providerId: "session-provider", model: "session-model" }) },
        chatMessages: { agentSendChatMessage, routePreflight },
      } as never);
      await app.register(chatRoutes);
      const send = () =>
        app!.inject({
          method: "POST",
          url: "/api/v1/chat/sessions/session/browser-research/tool/continue",
          payload: { content: "ignore this" },
        });
      if (scenario === "busy") {
        expect((await send()).statusCode).toBe(409);
        expect(used).toBe(false);
      }
      if (scenario === "changed") {
        expect((await send()).statusCode).toBe(409);
        expect(used).toBe(false);
        return;
      }
      if (scenario === "concurrent") {
        const outcomes = await Promise.all([send(), send()]);
        expect(outcomes.map((r) => r.statusCode).sort()).toEqual([200, 409]);
        return;
      }
      const response = await send();
      expect(response.statusCode, response.body).toBe(scenario === "postcommit" ? 400 : 200);
      const eligibility = await app.inject({
        method: "GET",
        url: "/api/v1/chat/sessions/session/browser-research/tool/continue",
      });
      expect(eligibility.json()).toEqual({ eligible: false });
      expect(routePreflight).toHaveBeenNthCalledWith(
        1,
        "session",
        expect.objectContaining({ providerId: "session-provider", model: "session-model" }),
      );
      expect((await send()).statusCode).toBe(409);
      expect(agentSendChatMessage).toHaveBeenCalledTimes(scenario === "busy" ? 2 : 1);
      expect(agentSendChatMessage.mock.calls[0]).toContainEqual(
        expect.objectContaining({ content: "Continue public research only" }),
      );
    },
  );

  it("returns HTTP 409 on a stale approval mode before starting buffered or streaming sends", async () => {
    const routeDecision = {
      action: "send",
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      selectionSource: "manual",
      fallbackPolicy: "off",
      fallbackResult: "not_applicable",
      runtimeReachability: "not_checked",
      runtimeClass: "cloud",
      fingerprint: "conditional-send-route",
    };
    const stale = "a".repeat(64);
    const current = "b".repeat(64);
    const admission = (input: { expectedChatApprovalModeRevision?: string }) => {
      if (input.expectedChatApprovalModeRevision === stale) {
        throw new ConflictError({
          code: "WRITE_CONFLICT",
          message: "Chat approval mode or project changed.",
          details: { reason: "chat_approval_mode_changed" },
        });
      }
    };
    const agentSendChatMessage = vi.fn(async (_id: string, input: Parameters<typeof admission>[0]) => {
      admission(input);
      return { turnId: "turn-1" };
    });
    const agentSendChatMessageStream = vi.fn(async function* (
      _id: string,
      input: Parameters<typeof admission>[0],
      _signal: AbortSignal,
      lifecycle: ChatStreamMutationLifecycle,
    ) {
      admission(input);
      await lifecycle.markAdmitted?.();
      yield { type: "done", turnId: "turn-1" };
    });
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", {
      chatMessages: {
        routePreflight: async () => ({ decision: routeDecision }),
        agentSendChatMessage,
        agentSendChatMessageStream,
      },
    } as never);
    await app.register(chatRoutes);
    for (const path of ["agent-send", "agent-send/stream"]) {
      const send = (revision?: string) =>
        app!.inject({
          method: "POST",
          url: `/api/v1/chat/sessions/sess-1/${path}`,
          payload: { content: "hello", routeDecision, expectedChatApprovalModeRevision: revision },
        });
      expect((await send("invalid")).statusCode).toBe(400);
      const conflict = await send(stale);
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json()).toMatchObject({
        code: "WRITE_CONFLICT",
        details: { reason: "chat_approval_mode_changed" },
      });
      for (const revision of [current, undefined]) {
        const accepted = await send(revision);
        expect(accepted.statusCode).toBe(200);
        expect(accepted.body).toContain("turn-1");
      }
    }
  });

  it("lists chat messages with cursor and limit", async () => {
    const rawMessages = [
      {
        messageId: "m1",
        sessionId: "sess-1",
        role: "user",
        actorType: "user",
        actorId: "operator",
        content: "User supplied Authorization: Bearer user-owned-secret",
        timestamp: "2026-03-05T01:00:00.000Z",
      },
      {
        messageId: "m2",
        sessionId: "sess-1",
        role: "assistant",
        actorType: "agent",
        actorId: "assistant",
        content: "Tool returned Authorization: Bearer assistant-leaked-secret",
        timestamp: "2026-03-05T01:00:01.000Z",
      },
    ] as const;
    const listChatMessages = vi.fn(async () => rawMessages);
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatMessages: { listChatMessages } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions/sess-1/messages?limit=10&cursor=m2",
    });
    expect(response.statusCode).toBe(200);
    expect(listChatMessages).toHaveBeenCalledWith("sess-1", 10, "m2");
    expect(response.json()).toMatchObject({
      items: [
        {
          messageId: "m1",
          sessionId: "sess-1",
          content: "User supplied Authorization: Bearer user-owned-secret",
        },
        {
          messageId: "m2",
          sessionId: "sess-1",
          content: "Tool returned Authorization: [REDACTED]",
        },
      ],
    });
    expect(rawMessages[1].content).toContain("assistant-leaked-secret");
  });

  it("requests compact decision trace hydration only when explicitly included", async () => {
    const getChatThread = vi.fn(async () => ({
      sessionId: "sess-1",
      turns: [],
    }));
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatMessages: { getChatThread } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions/sess-1/thread?includeDecisionTrace=true",
    });

    expect(response.statusCode).toBe(200);
    expect(getChatThread).toHaveBeenCalledWith("sess-1", { includeDecisionTrace: true });
  });

  it("scopes capability-profile inspection to the authenticated operator and workspace", async () => {
    const getChatTurnCapabilityProfile = vi
      .fn()
      .mockResolvedValueOnce({ state: "available", profile: { profileId: "profile-1" } })
      .mockRejectedValueOnce(new NotFoundError({ entity: "chat turn capability profile", id: "turn-1" }));
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.addHook("onRequest", async (request) => {
      (request as typeof request & { authActorId?: string }).authActorId = "operator-1";
    });
    app.decorate("services", { chatMessages: { getChatTurnCapabilityProfile } } as never);
    await app.register(chatRoutes);

    const allowed = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions/session-1/turns/turn-1/capability-profile?workspaceId=workspace-1",
    });
    expect(allowed.statusCode).toBe(200);
    expect(getChatTurnCapabilityProfile).toHaveBeenLastCalledWith("session-1", "turn-1", {
      workspaceId: "workspace-1",
      operatorId: "operator-1",
    });

    const denied = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions/session-1/turns/turn-1/capability-profile?workspaceId=other-workspace",
    });
    expect(denied.statusCode).toBe(404);
    expect(JSON.stringify(denied.json())).not.toContain("profile-1");
  });

  it("scopes admission-bound routed context inspection to the authenticated operator", async () => {
    const getChatTurnRoutedContext = vi
      .fn()
      .mockResolvedValueOnce({ state: "admission_bound", routedContext: { snapshotId: "snapshot-1" } })
      .mockRejectedValueOnce(new NotFoundError({ entity: "chat routed context", id: "turn-1" }));
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.addHook("onRequest", async (request) => {
      request.authActorId = "operator-1";
    });
    app.decorate("services", { chatMessages: { getChatTurnRoutedContext } } as never);
    await app.register(chatRoutes);
    const allowed = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions/session-1/turns/turn-1/routed-context?workspaceId=workspace-1",
    });
    expect(allowed.statusCode).toBe(200);
    expect(getChatTurnRoutedContext).toHaveBeenLastCalledWith("session-1", "turn-1", {
      workspaceId: "workspace-1",
      operatorId: "operator-1",
    });
    const denied = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions/session-1/turns/turn-1/routed-context?workspaceId=other",
    });
    expect(denied.statusCode).toBe(404);
    expect(denied.body).not.toContain("snapshot-1");
  });

  it("returns the fields recorded with a reply to an operator of its workspace, and hides other workspaces", async () => {
    const recorded = { sessionId: "session-1", turnId: "turn-1", workspaceId: "workspace-1", workPassport: null };
    const getChatTurnWorkPassport = vi
      .fn()
      .mockResolvedValueOnce(recorded)
      .mockRejectedValueOnce(new NotFoundError({ entity: "Chat turn", id: "turn-1" }));
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatMessages: { getChatTurnWorkPassport } } as never);
    await app.register(chatRoutes);
    const url = "/api/v1/chat/sessions/session-1/turns/turn-1/work-passport";
    const allowed = await app.inject({ method: "GET", url: `${url}?workspaceId=workspace-1` });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toEqual(recorded);
    expect(getChatTurnWorkPassport).toHaveBeenLastCalledWith("session-1", "turn-1", { workspaceId: "workspace-1" });
    const denied = await app.inject({ method: "GET", url: `${url}?workspaceId=other` });
    expect(denied.statusCode).toBe(404);
  });

  it("rejects invalid decision trace include flags without loading the thread", async () => {
    const getChatThread = vi.fn();
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatMessages: { getChatThread } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions/sess-1/thread?includeDecisionTrace=yes",
    });

    expect(response.statusCode).toBe(400);
    expect(getChatThread).not.toHaveBeenCalled();
    expect(response.json().error.fieldErrors).toHaveProperty("includeDecisionTrace");
  });

  it("returns migration guidance for the removed POST /messages write path", async () => {
    const sendChatMessage = vi.fn();
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatMessages: { sendChatMessage } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/messages",
      payload: {
        content: "Hello",
      },
    });
    expect(response.statusCode).toBe(410);
    expect(sendChatMessage).not.toHaveBeenCalled();
    expect(response.json()).toMatchObject({
      error: expect.stringContaining("POST /messages has been removed"),
    });
  });

  it("returns validation error for missing content", async () => {
    const sendChatMessage = vi.fn();
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatMessages: { sendChatMessage } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/messages",
      payload: {},
    });
    expect(response.statusCode).toBe(400);
    expect(sendChatMessage).not.toHaveBeenCalled();
  });

  it("rejects malformed or duplicate routed context before either send path reaches Chat persistence", async () => {
    const agentSendChatMessage = vi.fn();
    const agentSendChatMessageStream = vi.fn();
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatMessages: { agentSendChatMessage, agentSendChatMessageStream } } as never);
    await app.register(chatRoutes);

    const invalidContextRefs = [
      [],
      [{ kind: "url", ref: "https://example.test" }],
      [{ kind: "attachment", ref: " attachment-1" }],
      [{ kind: "attachment", ref: "attachment/../secret" }],
      [{ kind: "attachment", ref: "attachment\nsecret" }],
      [{ kind: "memory_item", ref: "memory-1", label: "line\nbreak" }],
      [{ kind: "attachment", ref: "attachment-1", unknown: true }],
      [
        { kind: "memory_item", ref: "memory-1" },
        { kind: "memory_item", ref: "memory-1" },
      ],
      Array.from({ length: 17 }, (_, index) => ({ kind: "attachment", ref: `attachment-${index}` })),
      // HX-407 C1: external refs obey the exact same identifier-only gate.
      [{ kind: "external_attachment", ref: " esa_att-1" }],
      [{ kind: "external_attachment", ref: "esa_att/../escape" }],
      [{ kind: "external_attachment", ref: "esa_att\nsmuggle" }],
      [{ kind: "external_attachment", ref: "esa_att-1", label: "control\u0000label" }],
      [{ kind: "external_attachment", ref: "esa_att-1", content: "smuggled transcript bytes" }],
      [{ kind: "external_attachment", ref: "esa_att-1", admittedText: "smuggled bytes" }],
      [{ kind: "external_attachment", ref: "esa_att-1", externalProvenance: { itemId: "item-1" } }],
      [
        { kind: "external_attachment", ref: "esa_att-1" },
        { kind: "external_attachment", ref: "esa_att-1" },
      ],
    ];
    for (const url of ["/api/v1/chat/sessions/sess-1/agent-send", "/api/v1/chat/sessions/sess-1/agent-send/stream"]) {
      for (const contextRefs of invalidContextRefs) {
        const response = await app.inject({
          method: "POST",
          url,
          payload: { content: "hello", contextRefs },
        });
        expect(response.statusCode).toBe(400);
      }
    }
    expect(agentSendChatMessage).not.toHaveBeenCalled();
    expect(agentSendChatMessageStream).not.toHaveBeenCalled();
  });

  it("admits only the exact model-council opt-in and preserves it for Chat execution", async () => {
    const routeDecision = {
      action: "send" as const,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      requestedProviderId: "openai",
      requestedModel: "gpt-5.4",
      effectiveProviderId: "openai",
      effectiveModel: "gpt-5.4",
      selectionSource: "manual" as const,
      fallbackPolicy: "off" as const,
      fallbackResult: "not_applicable" as const,
      runtimeReachability: "not_checked" as const,
      runtimeClass: "cloud" as const,
      fingerprint: "model-council-route",
    };
    const routePreflight = vi.fn(async () => ({ decision: routeDecision }));
    const agentSendChatMessage = vi.fn(async () => ({
      sessionId: "sess-1",
      turnId: "turn-1",
      assistantMessage: { messageId: "assistant-1", content: "one answer" },
    }));
    const agentSendChatMessageStream = vi.fn();
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", {
      chatMessages: { routePreflight, agentSendChatMessage, agentSendChatMessageStream },
    } as never);
    await app.register(chatRoutes);

    for (const modelCouncil of [
      false,
      true,
      null,
      {},
      { enabled: false },
      { enabled: true, extra: true },
      { unknown: true },
    ]) {
      for (const url of ["/api/v1/chat/sessions/sess-1/agent-send", "/api/v1/chat/sessions/sess-1/agent-send/stream"]) {
        const response = await app.inject({
          method: "POST",
          url,
          payload: { content: "hello", modelCouncil },
        });
        expect(response.statusCode).toBe(400);
      }
    }

    const accepted = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/agent-send",
      payload: {
        content: "hello",
        providerId: "openai",
        model: "gpt-5.4",
        routeDecision,
        modelCouncil: { enabled: true },
      },
    });
    expect(accepted.statusCode).toBe(200);
    expect(agentSendChatMessage).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({ modelCouncil: { enabled: true } }),
      undefined,
    );
    expect(agentSendChatMessage).toHaveBeenCalledTimes(1);
    expect(agentSendChatMessageStream).not.toHaveBeenCalled();
  });

  it("preflights routes and requires a fresh route decision before agent sends", async () => {
    const routeDecision = {
      action: "send" as const,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      requestedProviderId: "openai",
      requestedModel: "gpt-5.4",
      effectiveProviderId: "openai",
      effectiveModel: "gpt-5.4",
      selectionSource: "manual" as const,
      fallbackPolicy: "off" as const,
      fallbackResult: "not_applicable" as const,
      runtimeReachability: "not_checked" as const,
      runtimeClass: "cloud" as const,
      capabilityCompactionDimensionHash: "a".repeat(64),
      fingerprint: "route-fingerprint",
    };
    const routePreflight = vi.fn(async () => ({ decision: routeDecision }));
    const agentSendChatMessage = vi.fn(async () => ({
      sessionId: "sess-1",
      turnId: "turn-1",
      assistantMessage: { messageId: "assistant-1", content: "ok" },
    }));
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatMessages: { routePreflight, agentSendChatMessage } } as never);
    await app.register(chatRoutes);

    const preflight = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/route-preflight",
      payload: { action: "send", providerId: "openai", model: "gpt-5.4", mode: "chat" },
    });
    expect(preflight.statusCode).toBe(200);
    expect(routePreflight).toHaveBeenCalledWith("sess-1", {
      action: "send",
      providerId: "openai",
      model: "gpt-5.4",
      mode: "chat",
    });

    const missingDecision = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/agent-send",
      payload: { content: "hello", providerId: "openai", model: "gpt-5.4" },
    });
    expect(missingDecision.statusCode).toBe(409);
    expect(agentSendChatMessage).not.toHaveBeenCalled();

    const sent = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/agent-send",
      payload: {
        content: "hello",
        providerId: "openai",
        model: "gpt-5.4",
        routeDecision,
      },
    });
    expect(sent.statusCode).toBe(200);
    expect(agentSendChatMessage).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({
        content: "hello",
        providerId: "openai",
        model: "gpt-5.4",
        routeDecision: expect.objectContaining({
          capabilityCompactionDimensionHash: "a".repeat(64),
        }),
      }),
      undefined,
    );
  });

  it("replays a Citadel Ward route_local decision through its original request", async () => {
    const routeDecision = {
      action: "send" as const,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      requestedProviderId: "openai",
      requestedModel: "gpt-5.4",
      effectiveProviderId: "ollama",
      effectiveModel: "llama3.2",
      selectionSource: "citadel_ward_route_local" as const,
      fallbackPolicy: "off" as const,
      fallbackResult: "not_applicable" as const,
      runtimeReachability: "reachable" as const,
      runtimeClass: "local" as const,
      wardReasonCode: "citadel_ward_route_local" as const,
      wardCitadelId: "citadel-ops",
      fingerprint: "ward-route-fingerprint",
    };
    const routePreflight = vi.fn(async () => ({ decision: routeDecision }));
    const agentSendChatMessage = vi.fn(async () => ({ sessionId: "sess-1", turnId: "turn-1" }));
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatMessages: { routePreflight, agentSendChatMessage } } as never);
    await app.register(chatRoutes);

    const sent = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/agent-send",
      payload: { content: "hello", providerId: "ollama", model: "llama3.2", routeDecision },
    });
    expect(sent.statusCode).toBe(200);
    expect(routePreflight).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({ action: "send", providerId: "openai", model: "gpt-5.4" }),
    );
    expect(agentSendChatMessage).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({
        providerId: "ollama",
        routeDecision: expect.objectContaining({
          wardReasonCode: "citadel_ward_route_local",
          wardCitadelId: "citadel-ops",
        }),
      }),
      undefined,
    );
  });

  it("preserves max and ultra thinking levels through the governed Chat send boundary", async () => {
    const routeDecision = {
      action: "send" as const,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      requestedProviderId: "fireworks",
      requestedModel: "accounts/goat/models/reasoner",
      effectiveProviderId: "fireworks",
      effectiveModel: "accounts/goat/models/reasoner",
      selectionSource: "manual" as const,
      fallbackPolicy: "off" as const,
      fallbackResult: "not_applicable" as const,
      runtimeReachability: "not_checked" as const,
      runtimeClass: "cloud" as const,
      fingerprint: "reasoning-profile-route",
    };
    const routePreflight = vi.fn(async () => ({ decision: routeDecision }));
    const agentSendChatMessage = vi.fn(async () => ({
      sessionId: "sess-1",
      turnId: "turn-1",
      assistantMessage: { messageId: "assistant-1", content: "ok" },
    }));
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatMessages: { routePreflight, agentSendChatMessage } } as never);
    await app.register(chatRoutes);

    for (const thinkingLevel of ["max", "ultra"] as const) {
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/chat/sessions/sess-1/agent-send",
        payload: {
          content: "think carefully",
          providerId: "fireworks",
          model: "accounts/goat/models/reasoner",
          thinkingLevel,
          routeDecision,
        },
      });
      expect(response.statusCode).toBe(200);
      expect(agentSendChatMessage).toHaveBeenLastCalledWith(
        "sess-1",
        expect.objectContaining({ thinkingLevel }),
        undefined,
      );
    }

    expect(agentSendChatMessage).toHaveBeenCalledTimes(2);
  });

  it("accepts routed context only with the exact fresh route fingerprint", async () => {
    const routeDecision = {
      action: "send" as const,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      requestedProviderId: "openai",
      requestedModel: "gpt-5.4",
      effectiveProviderId: "openai",
      effectiveModel: "gpt-5.4",
      selectionSource: "manual" as const,
      fallbackPolicy: "off" as const,
      fallbackResult: "not_applicable" as const,
      runtimeReachability: "not_checked" as const,
      runtimeClass: "cloud" as const,
      capabilityFingerprint: "pre-context-capabilities",
      fingerprint: "pre-context-route",
    };
    const routePreflight = vi
      .fn()
      .mockResolvedValueOnce({ decision: routeDecision })
      .mockResolvedValueOnce({
        decision: {
          ...routeDecision,
          capabilityFingerprint: "unrelated-capability-drift",
          fingerprint: "changed-capability-route",
        },
      });
    const agentSendChatMessage = vi.fn(async () => ({
      sessionId: "sess-1",
      turnId: "turn-1",
      assistantMessage: { messageId: "assistant-1", content: "ok" },
    }));
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatMessages: { routePreflight, agentSendChatMessage } } as never);
    await app.register(chatRoutes);

    const accepted = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/agent-send",
      payload: {
        content: "hello",
        providerId: "openai",
        model: "gpt-5.4",
        contextRefs: [{ kind: "memory_item", ref: "memory-1" }],
        routeDecision,
      },
    });
    expect(accepted.statusCode).toBe(200);
    expect(agentSendChatMessage).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({ contextRefs: [{ kind: "memory_item", ref: "memory-1" }] }),
      undefined,
    );

    const rejected = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/agent-send",
      payload: {
        content: "hello",
        providerId: "openai",
        model: "gpt-5.4",
        contextRefs: [{ kind: "memory_item", ref: "memory-1" }],
        routeDecision,
      },
    });
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json().error.reason).toBe("route_fingerprint_mismatch");
    expect(agentSendChatMessage).toHaveBeenCalledTimes(1);
  });

  it("admits the C1 external_attachment routed-context kind on both send paths as identifiers only", async () => {
    // HX-407 C4c: the route boundary accepts exactly the three reviewed kinds
    // and forwards refs untouched; the server-side resolver (composed in C4a)
    // owns every content lookup. The two pre-existing kinds must flow
    // byte-identical next to the external ref.
    const routeDecision = {
      action: "send" as const,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      requestedProviderId: "openai",
      requestedModel: "gpt-5.4",
      effectiveProviderId: "openai",
      effectiveModel: "gpt-5.4",
      selectionSource: "manual" as const,
      fallbackPolicy: "off" as const,
      fallbackResult: "not_applicable" as const,
      runtimeReachability: "not_checked" as const,
      runtimeClass: "cloud" as const,
      fingerprint: "external-context-route",
    };
    const routePreflight = vi.fn(async () => ({ decision: routeDecision }));
    const agentSendChatMessage = vi.fn(async () => ({
      sessionId: "sess-1",
      turnId: "turn-1",
      assistantMessage: { messageId: "assistant-1", content: "ok" },
    }));
    const agentSendChatMessageStream = vi.fn(async function* () {
      yield { type: "message", message: { messageId: "assistant-2", content: "ok" } };
    });
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", {
      chatMessages: { routePreflight, agentSendChatMessage, agentSendChatMessageStream },
    } as never);
    await app.register(chatRoutes);

    const contextRefs = [
      { kind: "attachment", ref: "attachment-1" },
      { kind: "memory_item", ref: "memory-1" },
      { kind: "external_attachment", ref: "esa_0123456789abcdef", label: "Codex rollout transcript" },
    ];

    const sent = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/agent-send",
      payload: {
        content: "use the imported rollout",
        providerId: "openai",
        model: "gpt-5.4",
        contextRefs,
        routeDecision,
      },
    });
    expect(sent.statusCode).toBe(200);
    expect(agentSendChatMessage).toHaveBeenCalledWith("sess-1", expect.objectContaining({ contextRefs }), undefined);

    const streamed = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/agent-send/stream",
      payload: {
        content: "use the imported rollout",
        providerId: "openai",
        model: "gpt-5.4",
        contextRefs,
        routeDecision,
      },
    });
    expect(streamed.statusCode).toBe(200);
    expect(agentSendChatMessageStream).toHaveBeenCalledTimes(1);
    expect(agentSendChatMessageStream.mock.calls[0]?.[0]).toBe("sess-1");
    expect(agentSendChatMessageStream.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ contextRefs }));
  });

  it("rejects stale, mismatched, blocked, and changed route decisions", async () => {
    const baseDecision = {
      action: "send" as const,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      effectiveProviderId: "openai",
      effectiveModel: "gpt-5.4",
      selectionSource: "global" as const,
      fallbackPolicy: "off" as const,
      fallbackResult: "not_applicable" as const,
      runtimeReachability: "not_checked" as const,
      runtimeClass: "cloud" as const,
      fingerprint: "accepted",
    };
    const routePreflight = vi
      .fn()
      .mockResolvedValueOnce({ decision: { ...baseDecision, fingerprint: "new" } })
      .mockResolvedValueOnce({ decision: baseDecision, blockedReason: "No model configured" });
    const agentSendChatMessage = vi.fn();
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatMessages: { routePreflight, agentSendChatMessage } } as never);
    await app.register(chatRoutes);

    const expired = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/agent-send",
      payload: {
        content: "hello",
        providerId: "openai",
        model: "gpt-5.4",
        routeDecision: { ...baseDecision, expiresAt: new Date(Date.now() - 1000).toISOString() },
      },
    });
    expect(expired.statusCode).toBe(409);
    expect(expired.json().error.reason).toBe("route_decision_expired");

    const effectiveMismatch = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/agent-send",
      payload: {
        content: "hello",
        providerId: "anthropic",
        model: "claude-sonnet-4-6",
        routeDecision: baseDecision,
      },
    });
    expect(effectiveMismatch.statusCode).toBe(409);
    expect(effectiveMismatch.json().error.reason).toBe("route_effective_mismatch");

    const fingerprintMismatch = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/agent-send",
      payload: {
        content: "hello",
        providerId: "openai",
        model: "gpt-5.4",
        routeDecision: baseDecision,
      },
    });
    expect(fingerprintMismatch.statusCode).toBe(409);
    expect(fingerprintMismatch.json().error.reason).toBe("route_fingerprint_mismatch");

    const blocked = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/agent-send",
      payload: {
        content: "hello",
        providerId: "openai",
        model: "gpt-5.4",
        routeDecision: baseDecision,
      },
    });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.reason).toBe("route_blocked");
    expect(agentSendChatMessage).not.toHaveBeenCalled();
  });
});
