import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { ConflictError, NotFoundError, ToolExecutionError, ValidationError } from "@goatcitadel/contracts";
import { idempotencyHeaderPlugin } from "../plugins/idempotency.js";
import { registerChatSessionRoutes } from "./chat.sessions.js";

describe("chat session routes", () => {
  let app: FastifyInstance | null = null;

  afterEach(async () => {
    if (!app) {
      return;
    }
    await app.close();
    app = null;
  });

  it("validates bounded scoped membership and marks only complete non-cursor reads", async () => {
    const service = createChatSessionsService();
    app = buildApp(service);
    const ids = ["sess-1", "missing"];
    const url = `/api/v1/chat/sessions?workspaceId=default&sessionIds=${encodeURIComponent(JSON.stringify(ids))}`;
    const response = await app.inject({ method: "GET", url });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ membership: { sessionIds: ids, complete: true } });
    expect(response.json().nextCursor).toBeUndefined();
    expect(response.headers["cache-control"]).toContain("no-store");
    expect(service.listChatSessions).toHaveBeenCalledWith(
      expect.objectContaining({ sessionIds: ids, workspaceId: "default" }),
    );
    for (const invalid of ["[]", "broken", JSON.stringify(Array(101).fill("sess-1"))]) {
      expect(
        (await app.inject({ method: "GET", url: `/api/v1/chat/sessions?sessionIds=${encodeURIComponent(invalid)}` }))
          .statusCode,
      ).toBe(400);
    }
    expect((await app.inject({ method: "GET", url: `${url}&cursor=x` })).statusCode).toBe(400);
  });

  it("blocks replay after a Workbench write and returns safe recovery instructions", async () => {
    const service = createChatSessionsService();
    const completed = new Set<string>();
    app = Fastify();
    await app.register(idempotencyHeaderPlugin, {
      mutationStore: {
        claim: async (input) => {
          const now = new Date().toISOString();
          const record = {
            ...input,
            actorScope: input.actorScope ?? "",
            claimToken: input.idempotencyKey,
            createdAt: now,
            updatedAt: now,
          };
          return completed.has(input.idempotencyKey)
            ? { outcome: "duplicate", record: { ...record, status: "completed" } }
            : { outcome: "claimed", claimKind: "new", record: { ...record, status: "pending" } };
        },
        markCompleted: async ({ idempotencyKey }) => {
          completed.add(idempotencyKey);
          return true;
        },
        markFailed: async ({ idempotencyKey }) => completed.delete(idempotencyKey),
      },
    });
    app.decorate("services", { chatSessions: service } as never);
    registerChatSessionRoutes(app);
    const patch = { patch: "diff --git a/a b/a" };
    const review = { expectedRevision: "a".repeat(64) };
    const post = (path: string, payload: object) =>
      app!.inject({
        method: "POST",
        url: "/api/v1/chat/sessions/sess-1/workbench/" + path,
        headers: { "idempotency-key": "test-" + path },
        payload,
      });
    service.applyChatSessionWorkbenchPatch.mockRejectedValueOnce(new ValidationError({ message: "Invalid patch." }));
    expect((await post("patch/apply", patch)).statusCode).toBe(400);
    expect(completed.size).toBe(0);
    for (const [path, run, payload] of [
      ["patch/apply", service.applyChatSessionWorkbenchPatch, patch],
      ["revert-file", service.revertChatSessionWorkbenchFile, { ...review, path: "a" }],
      ["revert-all", service.revertChatSessionWorkbenchChanges, review],
    ] as const) {
      run.mockRejectedValueOnce(
        Object.assign(
          new ToolExecutionError({
            message: "Refresh and inspect the files before retrying.",
            details: { reason: "WORKBENCH_WRITE_UNCONFIRMED" },
          }),
          { mutationCommitted: true, cause: new Error("internal failure") },
        ),
      );
      const response = await post(path, payload);
      expect(response.statusCode).toBe(500);
      expect(response.json()).toMatchObject({
        error: "Refresh and inspect the files before retrying.",
        details: { reason: "WORKBENCH_WRITE_UNCONFIRMED" },
      });
      expect(response.body).not.toContain("internal failure");
      expect((await post(path, payload)).statusCode).toBe(409);
    }
    expect(service.applyChatSessionWorkbenchPatch).toHaveBeenCalledTimes(2);
  });

  it("wires session, workbench, artifact, and knowledge routes to chat session services", async () => {
    const chatSessions = createChatSessionsService();
    app = buildApp(chatSessions);

    const listed = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions?scope=mission&workspaceId=default&limit=1&includeHidden=1",
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual({
      items: [{ sessionId: "sess-1", updatedAt: "2026-05-14T00:00:00.000Z" }],
      nextCursor: "p0|2026-05-14T00:00:00.000Z|sess-1",
    });
    expect(chatSessions.listChatSessions).toHaveBeenCalledWith({
      scope: "mission",
      workspaceId: "default",
      limit: 1,
      includeHidden: true,
    });

    const searched = await app.inject({
      method: "GET",
      url: "/api/v1/chat/session-search?query=deploy&mode=discovery&workspaceId=default&surface=code&limit=2",
    });
    expect(searched.statusCode).toBe(200);
    expect(searched.json()).toMatchObject({
      query: "deploy",
      mode: "discovery",
      items: [{ session: { sessionId: "sess-1" } }],
    });
    expect(chatSessions.searchChatSessions).toHaveBeenCalledWith({
      query: "deploy",
      mode: "discovery",
      workspaceId: "default",
      surface: "chat",
      limit: 2,
      view: "all",
    });

    const createdSession = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions",
      payload: { title: "New", mode: "cowork", tags: ["ops"], includeInHistory: false },
    });
    expect(createdSession.statusCode).toBe(201);
    expect(createdSession.json()).toMatchObject({ sessionId: "sess-created" });
    await expect(
      app.inject({
        method: "POST",
        url: "/api/v1/chat/generated-artifacts/artifact-1/versions",
        payload: { workspaceId: "default", baseContentHash: "a".repeat(64), content: "updated" },
      }),
    ).resolves.toMatchObject({ statusCode: 201 });
    expect(chatSessions.createChatGeneratedArtifactVersion).toHaveBeenCalledWith("artifact-1", {
      workspaceId: "default",
      baseContentHash: "a".repeat(64),
      content: "updated",
    });
    await expect(
      app.inject({
        method: "POST",
        url: "/api/v1/chat/document-patch-proposals",
        payload: {
          workspaceId: "default",
          sessionId: "sess-1",
          targetKind: "personal_note",
          targetId: "note-1",
          baseRevision: 1,
          proposedContent: "next",
        },
      }),
    ).resolves.toMatchObject({ statusCode: 201 });
    expect(chatSessions.createDocumentPatchProposal).toHaveBeenCalledWith(
      expect.objectContaining({ targetId: "note-1" }),
      "operator",
    );
    await expect(
      app.inject({
        method: "POST",
        url: "/api/v1/chat/document-patch-proposals",
        payload: {
          workspaceId: "default",
          targetKind: "personal_note",
          targetId: "note-1",
          baseRevision: 1,
          proposedContent: "forged",
          turnId: "turn-forged",
        },
      }),
    ).resolves.toMatchObject({ statusCode: 400 });
    await expect(
      app.inject({
        method: "POST",
        url: "/api/v1/chat/document-patch-proposals/proposal-1/apply",
        payload: { workspaceId: "default" },
      }),
    ).resolves.toMatchObject({ statusCode: 200 });
    expect(chatSessions.createChatSession).toHaveBeenCalledWith({
      title: "New",
      mode: "chat",
      tags: ["ops"],
      includeInHistory: false,
    });

    const status = await app.inject({ method: "GET", url: "/api/v1/chat/sessions/sess-1/status" });
    expect(status.statusCode).toBe(200);
    expect(status.headers["cache-control"]).toBe("private, no-store");
    expect(status.json()).toMatchObject({ schemaVersion: "chat.session-status.v1", sessionId: "sess-1" });
    expect(chatSessions.getChatSessionStatus).toHaveBeenCalledWith("sess-1");

    const usage = await app.inject({ method: "GET", url: "/api/v1/chat/sessions/sess-1/context-usage" });
    expect(usage.headers["cache-control"]).toBe("private, no-store");
    expect(usage.json()).toEqual({ sessionId: "sess-1", usage: null, compaction: "nothing_to_compact" });
    expect(chatSessions.getChatContextUsage).toHaveBeenCalledWith("sess-1", undefined);
    const compacted = await app.inject({ method: "POST", url: "/api/v1/chat/sessions/sess-1/compact" });
    expect(compacted.statusCode).toBe(200);
    expect(compacted.json()).toMatchObject({ compaction: "requested" });
    expect(chatSessions.compactChatContext).toHaveBeenCalledWith("sess-1");

    const timers = await app.inject({ method: "GET", url: "/api/v1/chat/sessions/sess-1/timers" });
    expect(timers.statusCode).toBe(200);
    expect(timers.json()).toEqual({ items: [{ timerId: "timer-1", status: "active" }] });
    expect(chatSessions.listChatTimers).toHaveBeenCalledWith("sess-1");

    const createdTimer = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/timers",
      payload: {
        dueAt: "2026-07-29T00:00:00.000Z",
        timezone: "America/Los_Angeles",
        message: "Review proof",
        cancelOnNextReply: true,
      },
    });
    expect(createdTimer.statusCode).toBe(201);
    expect(chatSessions.createChatTimer).toHaveBeenCalledWith(
      "sess-1",
      {
        dueAt: "2026-07-29T00:00:00.000Z",
        timezone: "America/Los_Angeles",
        message: "Review proof",
        cancelOnNextReply: true,
      },
      "operator",
      undefined,
    );

    const cancelledTimer = await app.inject({
      method: "DELETE",
      url: "/api/v1/chat/sessions/sess-1/timers/timer-1",
      payload: { expectedRevision: 3 },
    });
    expect(cancelledTimer.statusCode).toBe(200);
    expect(chatSessions.cancelChatTimer).toHaveBeenCalledWith("sess-1", "timer-1", 3);

    const retryUrl = "/api/v1/chat/sessions/sess-1/plan-limit-retry";
    const scheduled = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/turns/turn-2/plan-limit-retry",
    });
    expect(scheduled.statusCode).toBe(201);
    expect(scheduled.json()).toEqual({ item: { turnId: "turn-2", status: "waiting" } });
    expect(chatSessions.schedulePlanLimitRetry).toHaveBeenCalledWith(
      "sess-1",
      "turn-2",
      expect.objectContaining({ actorId: "operator" }),
    );
    const waiting = await app.inject({ method: "GET", url: retryUrl });
    expect(waiting.headers["cache-control"]).toBe("private, no-store");
    expect(waiting.json()).toEqual({ item: { turnId: "turn-2", status: "waiting" } });
    const cancelledRetry = await app.inject({ method: "DELETE", url: retryUrl });
    expect(cancelledRetry.json()).toEqual({ item: null });
    expect(chatSessions.cancelPlanLimitRetry).toHaveBeenCalledWith("sess-1");

    const forked = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/turns/turn-2/fork",
      payload: { expectedRevision: 7, title: "Forked launch" },
    });
    expect(forked.statusCode).toBe(201);
    expect(chatSessions.forkChatSessionFromTurn).toHaveBeenCalledWith(
      "sess-1",
      "turn-2",
      { expectedRevision: 7, title: "Forked launch" },
      "operator",
    );

    await expect(
      app.inject({
        method: "PATCH",
        url: "/api/v1/chat/sessions/sess-1",
        payload: { expectedRevision: 7, title: "Renamed", folderName: "Work" },
      }),
    ).resolves.toMatchObject({ statusCode: 200 });
    expect(chatSessions.updateChatSession).toHaveBeenCalledWith("sess-1", { title: "Renamed", folderName: "Work" }, 7);

    await expect(
      app.inject({ method: "DELETE", url: "/api/v1/chat/sessions/sess-1?mode=hard&expectedRevision=7" }),
    ).resolves.toMatchObject({
      statusCode: 200,
    });
    await expect(
      app.inject({ method: "POST", url: "/api/v1/chat/sessions/sess-1/pin", payload: { expectedRevision: 7 } }),
    ).resolves.toMatchObject({
      statusCode: 200,
    });
    await expect(
      app.inject({ method: "POST", url: "/api/v1/chat/sessions/sess-1/unpin", payload: { expectedRevision: 7 } }),
    ).resolves.toMatchObject({
      statusCode: 200,
    });
    await expect(
      app.inject({ method: "POST", url: "/api/v1/chat/sessions/sess-1/archive", payload: { expectedRevision: 7 } }),
    ).resolves.toMatchObject({
      statusCode: 200,
    });
    await expect(
      app.inject({ method: "POST", url: "/api/v1/chat/sessions/sess-1/restore", payload: { expectedRevision: 7 } }),
    ).resolves.toMatchObject({
      statusCode: 200,
    });

    const sideChat = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/side-chats",
      payload: { createdFromSurface: "code", sourceTurnId: "turn-1" },
    });
    expect(sideChat.statusCode).toBe(201);
    expect(chatSessions.createChatSideChat).toHaveBeenCalledWith("sess-1", {
      createdFromSurface: "chat",
      sourceTurnId: "turn-1",
    });
    const existingSideChat = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions/sess-1/side-chats",
    });
    expect(existingSideChat.statusCode).toBe(200);
    expect(chatSessions.getChatSideChat).toHaveBeenCalledWith("sess-1");

    const project = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/project",
      payload: { projectId: "project-1", expectedRevision: 7 },
    });
    expect(project.statusCode).toBe(200);
    expect(chatSessions.assignChatSessionProject).toHaveBeenCalledWith("sess-1", "project-1", 7);

    const bindingSet = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/binding",
      payload: { transport: "integration", connectionId: "conn-1", target: "slack", writable: false },
    });
    expect(bindingSet.statusCode).toBe(200);
    expect(chatSessions.setChatSessionBinding).toHaveBeenCalledWith({
      sessionId: "sess-1",
      transport: "integration",
      connectionId: "conn-1",
      target: "slack",
      writable: false,
    });

    await expect(app.inject({ method: "GET", url: "/api/v1/chat/sessions/sess-1/binding" })).resolves.toMatchObject({
      statusCode: 200,
    });
    await expect(app.inject({ method: "GET", url: "/api/v1/chat/sessions/sess-1/workbench" })).resolves.toMatchObject({
      statusCode: 200,
    });
    await expect(
      app.inject({
        method: "POST",
        url: "/api/v1/chat/sessions/sess-1/workbench/worktree",
        payload: { baseRef: "main" },
      }),
    ).resolves.toMatchObject({ statusCode: 200 });
    await expect(
      app.inject({ method: "GET", url: "/api/v1/chat/sessions/sess-1/workbench/tree" }),
    ).resolves.toMatchObject({ statusCode: 200 });
    await expect(
      app.inject({ method: "GET", url: "/api/v1/chat/sessions/sess-1/workbench/file?path=README.md" }),
    ).resolves.toMatchObject({ statusCode: 200 });
    await expect(
      app.inject({
        method: "PUT",
        url: "/api/v1/chat/sessions/sess-1/workbench/file",
        payload: { path: "README.md", content: "updated", expectedRevision: "a".repeat(64) },
      }),
    ).resolves.toMatchObject({ statusCode: 200 });
    await expect(
      app.inject({
        method: "POST",
        url: "/api/v1/chat/sessions/sess-1/workbench/file-operation",
        payload: { operation: "create_file", path: "src/new.ts", expectedRevision: "a".repeat(64) },
      }),
    ).resolves.toMatchObject({ statusCode: 200 });
    await expect(
      app.inject({ method: "GET", url: "/api/v1/chat/sessions/sess-1/workbench/file-diff?path=README.md" }),
    ).resolves.toMatchObject({ statusCode: 200 });
    await expect(
      app.inject({ method: "GET", url: "/api/v1/chat/sessions/sess-1/workbench/diff" }),
    ).resolves.toMatchObject({ statusCode: 200 });
    await expect(
      app.inject({ method: "GET", url: "/api/v1/chat/sessions/sess-1/workbench/output" }),
    ).resolves.toMatchObject({ statusCode: 200 });
    await expect(
      app.inject({
        method: "POST",
        url: "/api/v1/chat/sessions/sess-1/workbench/command",
        payload: { command: "pnpm", args: ["test"], timeoutMs: 1000 },
      }),
    ).resolves.toMatchObject({ statusCode: 200 });
    await expect(
      app.inject({
        method: "POST",
        url: "/api/v1/chat/sessions/sess-1/workbench/patch/apply",
        payload: { patch: "diff --git a/a b/a", checkOnly: true },
      }),
    ).resolves.toMatchObject({ statusCode: 200 });
    await expect(
      app.inject({
        method: "POST",
        url: "/api/v1/chat/sessions/sess-1/workbench/revert-file",
        payload: { path: "README.md", expectedRevision: "a".repeat(64) },
      }),
    ).resolves.toMatchObject({ statusCode: 200 });
    await expect(
      app.inject({ method: "POST", url: "/api/v1/chat/sessions/sess-1/workbench/revert-all" }),
    ).resolves.toMatchObject({ statusCode: 400 });
    await expect(
      app.inject({
        method: "POST",
        url: "/api/v1/chat/sessions/sess-1/workbench/revert-file",
        payload: { path: "README.md" },
      }),
    ).resolves.toMatchObject({ statusCode: 400 });
    expect(chatSessions.revertChatSessionWorkbenchChanges).not.toHaveBeenCalled();
    expect(chatSessions.revertChatSessionWorkbenchFile).toHaveBeenCalledTimes(1);
    await expect(
      app.inject({
        method: "POST",
        url: "/api/v1/chat/sessions/sess-1/workbench/revert-all",
        payload: { expectedRevision: "c".repeat(64) },
      }),
    ).resolves.toMatchObject({ statusCode: 200 });

    await expect(
      app.inject({
        method: "GET",
        url: "/api/v1/chat/generated-artifacts?workspaceId=default&projectId=project-1&sourceSurface=chat&kind=markdown&limit=2",
      }),
    ).resolves.toMatchObject({ statusCode: 200 });
    expect(chatSessions.listChatGeneratedArtifacts).toHaveBeenCalledWith({
      workspaceId: "default",
      projectId: "project-1",
      sourceSurface: "chat",
      kind: "markdown",
      limit: 2,
    });
    await expect(
      app.inject({
        method: "GET",
        url: "/api/v1/chat/generated-artifacts/artifact-1?workspaceId=default",
      }),
    ).resolves.toMatchObject({ statusCode: 200 });
    await expect(
      app.inject({
        method: "GET",
        url: "/api/v1/chat/sessions/sess-1/generated-artifacts?workspaceId=default",
      }),
    ).resolves.toMatchObject({ statusCode: 200 });
    await expect(
      app.inject({
        method: "POST",
        url: "/api/v1/chat/sessions/sess-1/turns/turn-1/generated-artifact",
        payload: { supersedeLatest: true },
      }),
    ).resolves.toMatchObject({ statusCode: 201 });

    await expect(
      app.inject({ method: "GET", url: "/api/v1/chat/sessions/sess-1/knowledge-attachments" }),
    ).resolves.toMatchObject({ statusCode: 200 });
    const attached = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/knowledge-attachments",
      payload: { url: "https://example.com/guide", retrievalMode: "full_text", title: "Guide" },
    });
    expect(attached.statusCode).toBe(201);
    expect(chatSessions.attachChatThreadKnowledgeAttachment).toHaveBeenCalledWith("sess-1", {
      url: "https://example.com/guide",
      retrievalMode: "full_text",
      title: "Guide",
    });
    await expect(
      app.inject({
        method: "DELETE",
        url: "/api/v1/chat/sessions/sess-1/knowledge-attachments/attachment-1",
      }),
    ).resolves.toMatchObject({ statusCode: 200 });
  });

  it("reads one document proposal by id within its workspace", async () => {
    const proposal = { proposalId: "proposal-1", workspaceId: "workspace-a", state: "pending" };
    const getDocumentPatchProposal = vi.fn(async (proposalId: string, workspaceId: string) => {
      if (proposalId !== "proposal-1" || workspaceId !== "workspace-a") {
        throw new NotFoundError({ entity: "Document patch proposal", id: proposalId });
      }
      return proposal;
    });
    app = buildApp(createChatSessionsService({ getDocumentPatchProposal }));

    const found = await app.inject({
      method: "GET",
      url: "/api/v1/chat/document-patch-proposals/proposal-1?workspaceId=workspace-a",
    });
    expect(found.statusCode).toBe(200);
    expect(found.json()).toEqual({ item: proposal });
    const missing = await app.inject({
      method: "GET",
      url: "/api/v1/chat/document-patch-proposals/missing?workspaceId=workspace-a",
    });
    expect(missing.statusCode).toBe(404);
    // Workspace scoping is the service's job (covered by its own test); the route must forward the
    // requested workspace exactly, never a default.
    expect(getDocumentPatchProposal.mock.calls).toEqual([
      ["proposal-1", "workspace-a"],
      ["missing", "workspace-a"],
    ]);
    const unscoped = await app.inject({ method: "GET", url: "/api/v1/chat/document-patch-proposals/proposal-1" });
    expect(unscoped.statusCode).toBe(400);
  });

  it("passes an activity request to the sessions list and returns each session's activity", async () => {
    const activity = {
      observedAt: "2026-10-05T10:00:00.000Z",
      latestTurn: { turnId: "turn-1", status: "running", startedAt: "2026-10-05T09:59:00.000Z" },
      turnCounts: { queued: 0, running: 1, waiting_for_tool: 0, waiting_for_approval: 0, waiting_for_user_input: 0 },
    };
    const chatSessions = createChatSessionsService({
      listChatSessions: vi.fn(() => [{ sessionId: "sess-1", updatedAt: "2026-05-14T00:00:00.000Z", activity }]),
    });
    app = buildApp(chatSessions);

    const listed = await app.inject({ method: "GET", url: "/api/v1/chat/sessions?includeActivity=true" });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().items[0].activity).toEqual(activity);
    expect(chatSessions.listChatSessions).toHaveBeenCalledWith(expect.objectContaining({ includeActivity: true }));
    const invalid = await app.inject({ method: "GET", url: "/api/v1/chat/sessions?includeActivity=maybe" });
    expect(invalid.statusCode).toBe(400);
  });

  it("passes an activity request to session search and keeps each result session's activity", async () => {
    const activity = {
      observedAt: "2026-10-05T10:00:00.000Z",
      latestTurn: { turnId: "turn-1", status: "waiting_for_approval", startedAt: "2026-10-05T09:59:00.000Z" },
      turnCounts: { queued: 0, running: 0, waiting_for_tool: 0, waiting_for_approval: 1, waiting_for_user_input: 0 },
    };
    const chatSessions = createChatSessionsService({
      searchChatSessions: vi.fn(() => ({
        query: "deploy",
        mode: "discovery",
        items: [
          {
            session: { sessionId: "sess-1", updatedAt: "2026-05-14T00:00:00.000Z", activity },
            hits: [],
            matchedFields: ["title"],
            score: 8,
          },
        ],
      })),
    });
    app = buildApp(chatSessions);

    const searched = await app.inject({
      method: "GET",
      url: "/api/v1/chat/session-search?query=deploy&includeActivity=true",
    });
    expect(searched.statusCode).toBe(200);
    expect(searched.json().items[0].session.activity).toEqual(activity);
    expect(chatSessions.searchChatSessions).toHaveBeenCalledWith(expect.objectContaining({ includeActivity: true }));
    const plain = await app.inject({ method: "GET", url: "/api/v1/chat/session-search?query=deploy" });
    expect(plain.statusCode).toBe(200);
    expect(chatSessions.searchChatSessions).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ includeActivity: expect.anything() }),
    );
    const invalid = await app.inject({
      method: "GET",
      url: "/api/v1/chat/session-search?query=deploy&includeActivity=maybe",
    });
    expect(invalid.statusCode).toBe(400);
  });

  it("projects public session titles and assistant or system search previews without mutating service state", async () => {
    const listedSession = {
      sessionId: "sess-secret",
      updatedAt: "2026-05-14T00:00:00.000Z",
      title: "Deploy with Bearer list-secret",
      searchHits: [
        {
          messageId: "assistant-message",
          excerpt: "Assistant observed Authorization: Bearer assistant-secret",
          matchedText: "observed",
          score: 4,
        },
      ],
    };
    const searchResponse = {
      query: "deploy",
      mode: "discovery",
      generatedAt: "2026-05-14T00:00:01.000Z",
      items: [
        {
          session: {
            ...listedSession,
            title: "DATABASE_PASSWORD=tiny-title-secret",
          },
          hits: [
            {
              messageId: "system-message",
              excerpt: "System context used https://example.test/hook?token=system-query-secret",
              matchedText: "context",
              score: 2,
            },
          ],
          matchedFields: ["title"],
          score: 10,
        },
      ],
    };
    const recentSession = {
      sessionId: "sess-secret",
      projectId: "project-1",
      projectLabel: "Gateway",
      title: "Authorization: Bearer recent-secret",
      sessionKey: "mission:operator:secret",
      mode: "chat",
      lastActivityAt: "2026-05-14T00:00:00.000Z",
      lifecycleStatus: "active",
    };
    const chatSessions = createChatSessionsService({
      listChatSessions: vi.fn(() => [listedSession]),
      searchChatSessions: vi.fn(() => searchResponse),
      listRecentCrossProjectSessions: vi.fn(() => [recentSession]),
    });
    app = buildApp(chatSessions);

    const listed = await app.inject({ method: "GET", url: "/api/v1/chat/sessions?limit=1&q=deploy" });
    const searched = await app.inject({
      method: "GET",
      url: "/api/v1/chat/session-search?query=deploy&mode=discovery",
    });
    const recents = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions/recents?workspaceId=default",
    });

    expect(listed.statusCode).toBe(200);
    expect(searched.statusCode).toBe(200);
    expect(recents.statusCode).toBe(200);
    for (const response of [listed, searched]) {
      expect(response.headers["cache-control"]).toBe("private, no-store");
      expect(response.headers.pragma).toBe("no-cache");
    }
    for (const payload of [listed.json(), searched.json(), recents.json()]) {
      const serialized = JSON.stringify(payload);
      expect(serialized).not.toContain("list-secret");
      expect(serialized).not.toContain("assistant-secret");
      expect(serialized).not.toContain("tiny-title-secret");
      expect(serialized).not.toContain("system-query-secret");
      expect(serialized).not.toContain("recent-secret");
      expect(serialized).toContain("[REDACTED]");
    }
    expect(listedSession.title).toContain("list-secret");
    expect(listedSession.searchHits[0]?.excerpt).toContain("assistant-secret");
    expect(searchResponse.items[0]?.session.title).toContain("tiny-title-secret");
    expect(searchResponse.items[0]?.hits[0]?.excerpt).toContain("system-query-secret");
    expect(recentSession.title).toContain("recent-secret");
  });

  it("returns validation and service errors without invoking invalid mutations", async () => {
    const chatSessions = createChatSessionsService({
      createChatSession: vi.fn(() => {
        throw new Error("create failed");
      }),
      getChatGeneratedArtifact: vi.fn(() => {
        throw new Error("artifact missing");
      }),
      archiveChatSessionsBulk: vi.fn(async () => {
        throw new Error("bulk failed");
      }),
      saveChatSessionWorkbenchFile: vi.fn(async () => {
        throw new Error("write failed");
      }),
    });
    app = buildApp(chatSessions);

    await expect(app.inject({ method: "GET", url: "/api/v1/chat/sessions?limit=0" })).resolves.toMatchObject({
      statusCode: 400,
    });
    await expect(
      app.inject({ method: "POST", url: "/api/v1/chat/sessions", payload: { mode: "invalid" } }),
    ).resolves.toMatchObject({ statusCode: 400 });
    await expect(
      app.inject({
        method: "POST",
        url: "/api/v1/chat/sessions/sess-1/side-chats",
        payload: { createdFromSurface: "unknown" },
      }),
    ).resolves.toMatchObject({ statusCode: 400 });
    await expect(
      app.inject({ method: "POST", url: "/api/v1/chat/sessions", payload: { title: "fails" } }),
    ).resolves.toMatchObject({ statusCode: 400 });
    await expect(
      app.inject({ method: "POST", url: "/api/v1/chat/sessions/archive-bulk", payload: { scope: "mission" } }),
    ).resolves.toMatchObject({ statusCode: 400 });
    await expect(
      app.inject({ method: "GET", url: "/api/v1/chat/generated-artifacts/artifact-1" }),
    ).resolves.toMatchObject({ statusCode: 400 });
    await expect(
      app.inject({ method: "GET", url: "/api/v1/chat/generated-artifacts/artifact-1?workspaceId=default" }),
    ).resolves.toMatchObject({ statusCode: 404 });
    await expect(
      app.inject({
        method: "PUT",
        url: "/api/v1/chat/sessions/sess-1/workbench/file",
        payload: { path: "README.md", content: "updated", expectedRevision: "a".repeat(64) },
      }),
    ).resolves.toMatchObject({ statusCode: 500 });
    await expect(
      app.inject({
        method: "POST",
        url: "/api/v1/chat/sessions/sess-1/knowledge-attachments",
        payload: { retrievalMode: "full_text" },
      }),
    ).resolves.toMatchObject({ statusCode: 400 });
  });

  it("returns structured client errors for invalid session and artifact scopes", async () => {
    const scopeError = () =>
      new ValidationError({
        field: "workspaceId",
        message: "workspace default belongs to citadel personal, not company",
      });
    app = buildApp(
      createChatSessionsService({
        listChatSessions: vi.fn(() => {
          throw scopeError();
        }),
        listChatGeneratedArtifacts: vi.fn(() => {
          throw scopeError();
        }),
      }),
    );

    const responses = await Promise.all([
      app.inject({
        method: "GET",
        url: "/api/v1/chat/sessions?citadelId=company&workspaceId=default",
      }),
      app.inject({
        method: "GET",
        url: "/api/v1/chat/generated-artifacts?citadelId=company&workspaceId=default",
      }),
    ]);

    for (const response of responses) {
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({
        error: "workspace default belongs to citadel personal, not company",
        code: "FIELD_INVALID",
        details: { field: "workspaceId" },
      });
    }
  });

  it("maps stale aggregate revisions to an HTTP 409 conflict", async () => {
    const updateChatSession = vi.fn(() => {
      throw new ConflictError({
        code: "WRITE_CONFLICT",
        message: "Chat session changed since it was read",
        details: { resourceKind: "chat_session", expectedRevision: 3, actualRevision: 4 },
      });
    });
    app = buildApp(createChatSessionsService({ updateChatSession }));

    const response = await app.inject({
      method: "PATCH",
      url: "/api/v1/chat/sessions/sess-1",
      payload: { expectedRevision: 3, title: "stale title" },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      code: "WRITE_CONFLICT",
      details: { resourceKind: "chat_session", expectedRevision: 3, actualRevision: 4 },
    });
    expect(updateChatSession).toHaveBeenCalledWith("sess-1", { title: "stale title" }, 3);
  });
});

describe("conversation size", () => {
  it.each([
    ["the owner of a Gateway without sign-in", "none", "auth:none", "none", { actorId: "auth:none", noSignIn: true }],
    ["a signed-in operator", "token", "token:operator-1", "token", { actorId: "token:operator-1" }],
    ["a caller without credentials while sign-in is on", "none", "auth:none", "token", undefined],
  ] as const)("is read as %s", async (_label, source, actorId, authMode, operator) => {
    const getChatContextUsage = vi.fn(async () => ({}));
    const app = Fastify();
    app.addHook("onRequest", async (request) => {
      request.authActorId = actorId;
      request.authActorSource = source;
    });
    app.decorate("gatewayConfig", { assistant: { auth: { mode: authMode } } } as never);
    app.decorate("services", { chatSessions: { getChatContextUsage } } as never);
    registerChatSessionRoutes(app);
    await app.inject({ method: "GET", url: "/api/v1/chat/sessions/sess-1/context-usage" });
    await app.close();
    expect(getChatContextUsage).toHaveBeenCalledWith("sess-1", operator);
  });
});

function buildApp(chatSessions: Record<string, unknown>): FastifyInstance {
  const next = Fastify();
  next.decorate("services", { chatSessions } as never);
  registerChatSessionRoutes(next);
  return next;
}

function createChatSessionsService(overrides: Record<string, unknown> = {}) {
  return {
    listChatSessions: vi.fn(() => [{ sessionId: "sess-1", updatedAt: "2026-05-14T00:00:00.000Z" }]),
    searchChatSessions: vi.fn(() => ({
      query: "deploy",
      mode: "discovery",
      items: [{ session: { sessionId: "sess-1" }, hits: [], matchedFields: ["title"], score: 8 }],
    })),
    createChatSession: vi.fn(() => ({ sessionId: "sess-created" })),
    archiveChatSessionsBulk: vi.fn(async () => ({ archived: 2 })),
    updateChatSession: vi.fn(() => ({ sessionId: "sess-1", title: "Renamed" })),
    deleteChatSession: vi.fn(async () => ({ deleted: true })),
    pinChatSession: vi.fn(() => ({ sessionId: "sess-1", pinned: true })),
    unpinChatSession: vi.fn(() => ({ sessionId: "sess-1", pinned: false })),
    archiveChatSession: vi.fn(() => ({ sessionId: "sess-1", lifecycleStatus: "archived" })),
    restoreChatSession: vi.fn(() => ({ sessionId: "sess-1", lifecycleStatus: "active" })),
    getChatSideChat: vi.fn(() => ({
      item: { sideChatId: "btw-1", parentSessionId: "sess-1", childSessionId: "sess-side" },
      childSession: { sessionId: "sess-side" },
    })),
    createChatSideChat: vi.fn(() => ({
      item: { sideChatId: "btw-1", parentSessionId: "sess-1", childSessionId: "sess-side" },
      childSession: { sessionId: "sess-side" },
    })),
    assignChatSessionProject: vi.fn(() => ({ sessionId: "sess-1", projectId: "project-1" })),
    setChatSessionBinding: vi.fn(() => ({ sessionId: "sess-1", transport: "integration" })),
    getChatSessionBinding: vi.fn(() => ({ sessionId: "sess-1", transport: "integration" })),
    getChatContextUsage: vi.fn(() => ({ sessionId: "sess-1", usage: null, compaction: "nothing_to_compact" })),
    compactChatContext: vi.fn(() => ({ sessionId: "sess-1", usage: null, compaction: "requested" })),
    getChatSessionStatus: vi.fn(() => ({ schemaVersion: "chat.session-status.v1", sessionId: "sess-1" })),
    listChatTimers: vi.fn(() => [{ timerId: "timer-1", status: "active" }]),
    createChatTimer: vi.fn(() => ({ timerId: "timer-created", status: "active" })),
    cancelChatTimer: vi.fn(() => ({ timerId: "timer-1", status: "cancelled" })),
    getPlanLimitRetry: vi.fn(() => ({ turnId: "turn-2", status: "waiting" })),
    schedulePlanLimitRetry: vi.fn(() => ({ turnId: "turn-2", status: "waiting" })),
    cancelPlanLimitRetry: vi.fn(async () => undefined),
    forkChatSessionFromTurn: vi.fn(async () => ({
      session: { sessionId: "sess-fork", revision: 1, updatedAt: "2026-05-14T00:00:00.000Z" },
      manifest: { forkId: "fork-1" },
    })),
    getChatSessionWorkbench: vi.fn(async () => ({ sessionId: "sess-1", status: "ready" })),
    createChatSessionWorkbenchWorktree: vi.fn(async () => ({ sessionId: "sess-1", worktreePath: "worktree" })),
    getChatSessionWorkbenchTree: vi.fn(async () => ({ rootPath: "repo", items: [] })),
    getChatSessionWorkbenchFile: vi.fn(async () => ({ path: "README.md", content: "notes" })),
    saveChatSessionWorkbenchFile: vi.fn(async () => ({ path: "README.md", changed: true })),
    runChatSessionWorkbenchFileOperation: vi.fn(async () => ({ operation: "create_file", path: "src/new.ts" })),
    getChatSessionWorkbenchFileDiff: vi.fn(async () => ({ path: "README.md", diff: "@@" })),
    getChatSessionWorkbenchDiff: vi.fn(async () => ({ changedFiles: ["README.md"], diff: "@@" })),
    getChatSessionWorkbenchOutput: vi.fn(async () => ({ output: "ok" })),
    runChatSessionWorkbenchCommand: vi.fn(async () => ({ exitCode: 0 })),
    applyChatSessionWorkbenchPatch: vi.fn(async () => ({ applied: true })),
    exportChatSessionWorkbenchPatch: vi.fn(async () => ({ patch: "@@" })),
    revertChatSessionWorkbenchFile: vi.fn(async () => ({ revertedFiles: ["README.md"] })),
    revertChatSessionWorkbenchChanges: vi.fn(async () => ({ revertedFiles: ["README.md"] })),
    listChatGeneratedArtifacts: vi.fn(() => [{ artifactId: "artifact-1" }]),
    getChatGeneratedArtifact: vi.fn(() => ({ artifactId: "artifact-1" })),
    createChatGeneratedArtifactFromTurn: vi.fn(() => ({ artifactId: "artifact-2" })),
    createChatGeneratedArtifactVersion: vi.fn(() => ({ artifactId: "artifact-v2" })),
    createDocumentPatchProposal: vi.fn(() => ({ proposalId: "proposal-1", state: "pending" })),
    createAssistantDocumentPatchProposal: vi.fn(() => ({ proposalId: "proposal-assistant", state: "pending" })),
    listDocumentPatchProposals: vi.fn(() => ({ items: [] })),
    applyDocumentPatchProposal: vi.fn(() => ({ proposalId: "proposal-1", state: "applied" })),
    rejectDocumentPatchProposal: vi.fn(() => ({ proposalId: "proposal-1", state: "rejected" })),
    listChatThreadKnowledgeAttachments: vi.fn(() => [{ attachmentId: "attachment-1" }]),
    attachChatThreadKnowledgeAttachment: vi.fn(async () => ({ attachmentId: "attachment-2" })),
    removeChatThreadKnowledgeAttachment: vi.fn(() => ({ removed: true })),
    ...overrides,
  };
}
