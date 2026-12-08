import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { registerChatToolRoutes } from "./chat.tools.js";

const artifactId = "11111111-1111-4111-8111-111111111111";

describe("chat tool routes", () => {
  let app: FastifyInstance | null = null;

  afterEach(async () => {
    if (!app) {
      return;
    }
    await app.close();
    app = null;
  });

  function createApp(chatTools: Record<string, unknown>) {
    app = Fastify();
    app.decorateRequest("authActorId", "operator-test");
    app.decorateRequest("authActorSource", "loopback");
    app.decorate("requireOperatorAuth", async (request, reply) => {
      if (request.headers.authorization === "non-operator") await reply.code(403).send();
    });
    app.decorate("services", { chatTools } as never);
    registerChatToolRoutes(app);
    return app;
  }

  it("lists pending approvals with the active approval summary", async () => {
    const listChatPendingApprovals = vi.fn(async () => [
      { approvalId: "stale-approval", stale: true },
      { approvalId: "active-approval" },
      { approvalId: "queued-approval", stale: false },
    ]);
    createApp({ listChatPendingApprovals });

    const response = await app!.inject({
      method: "GET",
      url: "/api/v1/chat/tools/approvals?sessionId=session-1",
    });
    const invalid = await app!.inject({
      method: "GET",
      url: "/api/v1/chat/tools/approvals",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      items: [
        { approvalId: "stale-approval", stale: true },
        { approvalId: "active-approval" },
        { approvalId: "queued-approval", stale: false },
      ],
      activeApprovalId: "active-approval",
      remainingCount: 1,
    });
    expect(listChatPendingApprovals).toHaveBeenCalledWith("session-1");
    expect(invalid.statusCode).toBe(400);
  });

  it("serves chat tool artifacts and reports validation or service errors", async () => {
    const getChatToolArtifactContent = vi.fn(async () => ({ artifactId, content: "hello" }));
    createApp({ getChatToolArtifactContent });

    const response = await app!.inject({
      method: "GET",
      url: `/api/v1/chat/tools/artifacts/${artifactId}?workspaceId=workspace-1`,
    });
    const invalid = await app!.inject({
      method: "GET",
      url: "/api/v1/chat/tools/artifacts/not-a-uuid",
    });

    getChatToolArtifactContent.mockRejectedValueOnce(new Error("artifact not found"));
    const failed = await app!.inject({
      method: "GET",
      url: `/api/v1/chat/tools/artifacts/${artifactId}?workspaceId=workspace-1`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ artifactId, content: "hello" });
    expect(getChatToolArtifactContent).toHaveBeenCalledWith(artifactId, { workspaceId: "workspace-1" });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.params).toBeDefined();
    expect(invalid.json().error.query).toBeDefined();
    expect(failed.statusCode).toBe(400);
    expect(failed.json()).toEqual({ error: "artifact not found" });
  });

  it("approves and denies tool approvals with validation and service failures surfaced", async () => {
    const resolveChatToolApproval = vi.fn(async (_sessionId, _approvalId, decision, options) => ({
      allowScope: options?.allowScope ?? "once",
      grant: decision === "approve" ? { toolName: "shell.exec" } : undefined,
      resumed: decision === "approve",
      resumedTurnId: decision === "approve" ? "turn-1" : undefined,
      resumedRunId: decision === "approve" ? "run-1" : undefined,
    }));
    createApp({ resolveChatToolApproval });

    const defaultApproval = await app!.inject({
      method: "POST",
      url: "/api/v1/chat/tools/approve",
      payload: { sessionId: "session-1", approvalId: "approval-1" },
    });
    const workspaceApproval = await app!.inject({
      method: "POST",
      url: "/api/v1/chat/tools/approve",
      payload: { sessionId: "session-1", approvalId: "approval-2", allowScope: "workspace" },
    });
    const invalidApproval = await app!.inject({
      method: "POST",
      url: "/api/v1/chat/tools/approve",
      payload: { sessionId: "", approvalId: "approval-3" },
    });
    resolveChatToolApproval.mockRejectedValueOnce(new Error("approval failed"));
    const failedApproval = await app!.inject({
      method: "POST",
      url: "/api/v1/chat/tools/approve",
      payload: { sessionId: "session-1", approvalId: "approval-3" },
    });
    const invalidDenial = await app!.inject({
      method: "POST",
      url: "/api/v1/chat/tools/deny",
      payload: { sessionId: "session-1", approvalId: "" },
    });
    const denial = await app!.inject({
      method: "POST",
      url: "/api/v1/chat/tools/deny",
      payload: { sessionId: "session-1", approvalId: "approval-4" },
    });

    resolveChatToolApproval.mockRejectedValueOnce(new Error("approval already resolved"));
    const failedDenial = await app!.inject({
      method: "POST",
      url: "/api/v1/chat/tools/deny",
      payload: { sessionId: "session-1", approvalId: "approval-5" },
    });

    expect(defaultApproval.statusCode).toBe(200);
    expect(defaultApproval.json()).toMatchObject({
      ok: true,
      approvalId: "approval-1",
      allowScope: "once",
      resumed: true,
      resumedTurnId: "turn-1",
      resumedRunId: "run-1",
    });
    expect(workspaceApproval.json()).toMatchObject({ allowScope: "workspace", approvalId: "approval-2" });
    expect(resolveChatToolApproval).toHaveBeenCalledWith("session-1", "approval-1", "approve", {
      allowScope: "once",
      resolvedBy: "operator-test",
    });
    expect(resolveChatToolApproval).toHaveBeenCalledWith("session-1", "approval-2", "approve", {
      allowScope: "workspace",
      resolvedBy: "operator-test",
    });
    expect(invalidApproval.statusCode).toBe(400);
    expect(failedApproval.statusCode).toBe(400);
    expect(failedApproval.json()).toEqual({ error: "approval failed" });
    expect(invalidDenial.statusCode).toBe(400);
    expect(denial.statusCode).toBe(200);
    expect(denial.json()).toEqual({ ok: true, approvalId: "approval-4" });
    expect(resolveChatToolApproval).toHaveBeenCalledWith("session-1", "approval-4", "reject", {
      resolvedBy: "operator-test",
    });
    expect(failedDenial.statusCode).toBe(400);
    expect(failedDenial.json()).toEqual({ error: "approval already resolved" });
  });

  it.each(["session", "workspace"])("needs an operator to remember an approval for the %s", async (allowScope) => {
    const resolveChatToolApproval = vi.fn(async () => ({ allowScope: "once", resumed: true }));
    const gateway = createApp({ resolveChatToolApproval });
    const send = (scope: string) =>
      gateway.inject({
        method: "POST",
        url: "/api/v1/chat/tools/approve",
        payload: { sessionId: "session-1", approvalId: "approval-1", allowScope: scope },
        headers: { authorization: "non-operator" },
      });
    expect((await send(allowScope)).statusCode).toBe(403);
    expect(resolveChatToolApproval).not.toHaveBeenCalled();
    expect((await send("once")).statusCode).toBe(200);
  });

  it("passes a strict outside-root folder choice through and rejects malformed ones", async () => {
    const resolveChatToolApproval = vi.fn(async (_sessionId, _approvalId, _decision, options) => ({
      allowScope: options?.allowScope ?? "once",
      grant: { grantId: "grant-folder-1" },
    }));
    createApp({ resolveChatToolApproval });
    const writeGrant = { rootId: "owr_0123456789abcdef", duration: "8h" };

    const accepted = await app!.inject({
      method: "POST",
      url: "/api/v1/chat/tools/approve",
      payload: { sessionId: "session-1", approvalId: "approval-1", allowScope: "session", writeGrant },
    });
    const rejected = await Promise.all(
      [
        { rootId: "C:/Windows", duration: "1h" },
        { rootId: "owr_0123456789abcdef", duration: "24h" },
        { ...writeGrant, path: "C:/Windows" },
      ].map((bad) =>
        app!.inject({
          method: "POST",
          url: "/api/v1/chat/tools/approve",
          payload: { sessionId: "session-1", approvalId: "approval-2", allowScope: "session", writeGrant: bad },
        }),
      ),
    );

    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toMatchObject({ grant: { grantId: "grant-folder-1" } });
    expect(resolveChatToolApproval).toHaveBeenCalledWith("session-1", "approval-1", "approve", {
      allowScope: "session",
      resolvedBy: "operator-test",
      writeGrant,
    });
    expect(rejected.map((response) => response.statusCode)).toEqual([400, 400, 400]);
    expect(resolveChatToolApproval).toHaveBeenCalledTimes(1);
  });

  it.each(["1h", "24h", "7d"])(
    "accepts %s for an operator and rejects malformed temporary grants",
    async (duration) => {
      const resolveChatToolApproval = vi.fn(async () => ({ allowScope: "session", resumed: true }));
      const gateway = createApp({ resolveChatToolApproval });
      const url = "/api/v1/chat/tools/approve-temporarily";
      const payload = { sessionId: "session-1", approvalId: "approval-1", duration };
      for (const invalid of [
        { ...payload, duration: "48h" },
        { ...payload, allowScope: "workspace" },
      ]) {
        expect((await gateway.inject({ method: "POST", url, payload: invalid })).statusCode).toBe(400);
      }
      expect(
        (
          await gateway.inject({
            method: "POST",
            url,
            payload,
            headers: { authorization: "non-operator" },
          })
        ).statusCode,
      ).toBe(403);
      expect((await gateway.inject({ method: "POST", url, payload })).statusCode).toBe(200);
      expect(resolveChatToolApproval).toHaveBeenCalledExactlyOnceWith("session-1", "approval-1", "approve", {
        allowScope: "session",
        temporaryGrantDuration: duration,
        resolvedBy: "operator-test",
      });
    },
  );

  it.each(["session", "workspace"])("requires an operator and an exact %s repeat scope", async (scope) => {
    const resolveChatToolApproval = vi.fn(async () => ({ allowScope: scope, resumed: true }));
    const gateway = createApp({ resolveChatToolApproval });
    const url = "/api/v1/chat/tools/approve-repeatedly";
    const payload = { sessionId: "session-1", approvalId: "approval-1", scope };
    expect((await gateway.inject({ method: "POST", url, payload: { ...payload, scope: "global" } })).statusCode).toBe(
      400,
    );
    expect(
      (await gateway.inject({ method: "POST", url, payload: { ...payload, workspaceId: "other" } })).statusCode,
    ).toBe(400);
    expect(
      (await gateway.inject({ method: "POST", url, payload, headers: { authorization: "non-operator" } })).statusCode,
    ).toBe(403);
    expect((await gateway.inject({ method: "POST", url, payload })).statusCode).toBe(200);
    expect(resolveChatToolApproval).toHaveBeenCalledExactlyOnceWith("session-1", "approval-1", "approve", {
      repeatGrantScope: scope,
      resolvedBy: "operator-test",
    });
  });
});
