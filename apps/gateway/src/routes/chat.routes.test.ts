import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { ConflictError, NotFoundError } from "@goatcitadel/contracts";
import { resolveSessionRoute } from "@goatcitadel/gateway-core";
import { routeOperatorDeskSend } from "../services/channel-desk-turn.js";
import { chatRoutes } from "./chat.js";

function testRouteDecision(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    action: "send",
    issuedAt: "2026-04-24T00:00:00.000Z",
    expiresAt: "2099-01-01T00:00:00.000Z",
    requestedProviderId: "openai",
    requestedModel: "gpt-5.1",
    effectiveProviderId: "openai",
    effectiveModel: "gpt-5.1",
    selectionSource: "manual",
    fallbackPolicy: "off",
    fallbackResult: "not_applicable",
    runtimeReachability: "not_checked",
    runtimeClass: "cloud",
    fingerprint: "route-fingerprint",
    ...overrides,
  };
}

function matchingRoutePreflight(overrides: Partial<Record<string, unknown>> = {}) {
  const decision = testRouteDecision(overrides);
  return {
    ...decision,
    decision,
  };
}

function decorateAuthenticatedOperator(app: FastifyInstance): void {
  app.decorateRequest("authActorId", "operator-test");
  app.decorateRequest("authActorSource", "loopback");
}

describe("chat routes additional coverage", () => {
  let app: FastifyInstance | null = null;

  afterEach(async () => {
    if (!app) {
      return;
    }
    await app.close();
    app = null;
  });

  it("validates and forwards exact-session reads through the existing scoped list owner", async () => {
    const listChatSessions = vi.fn(() => []);
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatSessions: { listChatSessions } } as never);
    await app.register(chatRoutes);
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions?workspaceId=workspace-a&sessionId=older%2Fchat&scope=mission&limit=1",
    });
    expect(response.statusCode).toBe(200);
    expect(listChatSessions).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "workspace-a", sessionId: "older/chat", scope: "mission", limit: 1 }),
    );
    listChatSessions.mockClear();
    for (const value of ["", "x".repeat(257)]) {
      expect(
        (await app.inject({ method: "GET", url: "/api/v1/chat/sessions?sessionId=" + encodeURIComponent(value) }))
          .statusCode,
      ).toBe(400);
    }
    expect(listChatSessions).not.toHaveBeenCalled();
  });

  it("creates sessions and returns pagination cursors", async () => {
    const listChatSessions = vi.fn(() => [
      {
        sessionId: "sess-2",
        updatedAt: "2026-03-05T10:00:02.000Z",
      },
      {
        sessionId: "sess-1",
        updatedAt: "2026-03-05T10:00:01.000Z",
        pinned: true,
      },
    ]);
    const createChatSession = vi.fn(() => ({
      sessionId: "sess-new",
      title: "Fresh chat",
    }));
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatSessions: { listChatSessions, createChatSession } } as never);
    await app.register(chatRoutes);

    const listResponse = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions?limit=2&includeHidden=true",
    });
    expect(listResponse.statusCode).toBe(200);
    expect(listResponse.json()).toMatchObject({
      nextCursor: "p1|2026-03-05T10:00:01.000Z|sess-1",
    });
    expect(listChatSessions).toHaveBeenCalledWith(
      expect.objectContaining({
        includeHidden: true,
        limit: 2,
      }),
    );

    const createResponse = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions",
      payload: {
        title: "Fresh chat",
        mode: "cowork",
        origin: "prompt_pack",
        includeInHistory: false,
      },
    });
    expect(createResponse.statusCode).toBe(201);
    expect(createChatSession).toHaveBeenCalledWith({
      title: "Fresh chat",
      mode: "chat",
      origin: "prompt_pack",
      includeInHistory: false,
    });
  });

  it("imports a chat project from a code source", async () => {
    const importChatProject = vi.fn(async () => ({
      project: {
        projectId: "proj-imported",
        workspaceId: "default",
        name: "demo-repo",
        workspacePath: "imports/demo-repo",
        lifecycleStatus: "active",
        createdAt: "2026-04-22T00:00:00.000Z",
        updatedAt: "2026-04-22T00:00:00.000Z",
      },
      sourceType: "github_repo",
      materializedPath: "imports/demo-repo",
      repoReady: true,
      imported: true,
    }));
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatProjects: { importChatProject } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/chat/projects/import",
      payload: {
        sourceType: "github_repo",
        repoUrl: "https://github.com/example/demo-repo.git",
        ref: "main",
      },
    });

    expect(response.statusCode).toBe(201);
    expect(importChatProject).toHaveBeenCalledWith({
      sourceType: "github_repo",
      repoUrl: "https://github.com/example/demo-repo.git",
      ref: "main",
    });
    expect(response.json()).toMatchObject({
      project: {
        projectId: "proj-imported",
      },
      repoReady: true,
    });
  });

  it("archives workspace chat sessions through the bulk archive route", async () => {
    const archiveChatSessionsBulk = vi.fn(async () => ({
      workspaceId: "default",
      scope: "mission",
      includeHidden: false,
      archivedCount: 4,
      skippedCount: 1,
      failedCount: 0,
      archivedSessionIds: ["sess-1", "sess-2", "sess-3", "sess-4"],
      failures: [],
    }));
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatSessions: { archiveChatSessionsBulk } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/archive-bulk",
      payload: {
        workspaceId: "default",
        scope: "mission",
      },
    });

    expect(response.statusCode).toBe(200);
    expect(archiveChatSessionsBulk).toHaveBeenCalledWith({
      workspaceId: "default",
      scope: "mission",
    });
    expect(response.json()).toMatchObject({
      archivedCount: 4,
      skippedCount: 1,
      failedCount: 0,
    });
  });

  it("serves session-scoped workbench routes", async () => {
    const getChatSessionWorkbench = vi.fn(async () => ({
      sessionId: "sess-1",
      projectId: "proj-1",
      worktreeStatus: "uninitialized",
      validationStatus: "idle",
      createdAt: "2026-04-10T00:00:00.000Z",
      updatedAt: "2026-04-10T00:00:00.000Z",
    }));
    const createChatSessionWorkbenchWorktree = vi.fn(async () => ({
      sessionId: "sess-1",
      projectId: "proj-1",
      baseRef: "main",
      worktreePath: "./.worktrees/sess-1",
      worktreeStatus: "ready",
      validationStatus: "idle",
      createdAt: "2026-04-10T00:00:00.000Z",
      updatedAt: "2026-04-10T00:01:00.000Z",
    }));
    const getChatSessionWorkbenchTree = vi.fn(async () => ({
      state: {
        sessionId: "sess-1",
        projectId: "proj-1",
        worktreeStatus: "ready",
        validationStatus: "idle",
        createdAt: "2026-04-10T00:00:00.000Z",
        updatedAt: "2026-04-10T00:01:00.000Z",
      },
      rootPath: "demo",
      changedFiles: ["index.ts"],
      items: [{ path: "index.ts", name: "index.ts", kind: "file", changed: true, depth: 0 }],
    }));
    const getChatSessionWorkbenchFile = vi.fn(async () => ({
      state: {
        sessionId: "sess-1",
        projectId: "proj-1",
        worktreeStatus: "ready",
        validationStatus: "idle",
        createdAt: "2026-04-10T00:00:00.000Z",
        updatedAt: "2026-04-10T00:01:00.000Z",
      },
      path: "index.ts",
      sizeBytes: 32,
      modifiedAt: "2026-04-10T00:01:00.000Z",
      contentType: "text/typescript",
      language: "ts",
      changed: true,
      content: "export const demo = true;",
    }));
    const saveChatSessionWorkbenchFile = vi.fn(async () => ({
      state: {
        sessionId: "sess-1",
        projectId: "proj-1",
        worktreeStatus: "ready",
        validationStatus: "idle",
        createdAt: "2026-04-10T00:00:00.000Z",
        updatedAt: "2026-04-10T00:02:00.000Z",
      },
      path: "index.ts",
      sizeBytes: 33,
      modifiedAt: "2026-04-10T00:02:00.000Z",
      contentType: "text/typescript",
      language: "ts",
      changed: true,
      content: "export const demo = false;",
      revision: "b".repeat(64),
    }));
    const getChatSessionWorkbenchFileDiff = vi.fn(async () => ({
      state: {
        sessionId: "sess-1",
        projectId: "proj-1",
        worktreeStatus: "ready",
        validationStatus: "idle",
        createdAt: "2026-04-10T00:00:00.000Z",
        updatedAt: "2026-04-10T00:02:00.000Z",
      },
      path: "index.ts",
      language: "ts",
      changed: true,
      originalContent: "export const demo = true;",
      modifiedContent: "export const demo = false;",
    }));
    const getChatSessionWorkbenchDiff = vi.fn(async () => ({
      state: {
        sessionId: "sess-1",
        projectId: "proj-1",
        worktreeStatus: "ready",
        validationStatus: "idle",
        createdAt: "2026-04-10T00:00:00.000Z",
        updatedAt: "2026-04-10T00:01:00.000Z",
      },
      scopePath: "demo",
      changedFiles: ["index.ts"],
      summary: { changedFiles: 1, additions: 4, deletions: 1 },
      diff: "diff --git a/index.ts b/index.ts",
    }));
    const rawWorkbenchOutput = {
      state: {
        sessionId: "sess-1",
        projectId: "proj-1",
        worktreeStatus: "ready",
        validationStatus: "passed",
        createdAt: "2026-04-10T00:00:00.000Z",
        updatedAt: "2026-04-10T00:01:00.000Z",
      },
      helperRuns: [],
      output: "Authorization: Bearer workbench-output-secret",
    };
    const getChatSessionWorkbenchOutput = vi.fn(async () => rawWorkbenchOutput);
    const rawWorkbenchCommand = {
      state: {
        sessionId: "sess-1",
        projectId: "proj-1",
        worktreeStatus: "ready",
        validationStatus: "passed",
        outputArtifactId: "workbench-command:run-1",
        createdAt: "2026-04-10T00:00:00.000Z",
        updatedAt: "2026-04-10T00:03:00.000Z",
      },
      run: {
        commandRunId: "workbench-command:run-1",
        sessionId: "sess-1",
        worktreePath: "./.worktrees/sess-1",
        command: "pnpm --api-key workbench-command-secret",
        args: ["test", "--token", "workbench-argument-secret"],
        status: "passed",
        exitCode: 0,
        timedOut: false,
        startedAt: "2026-04-10T00:03:00.000Z",
        completedAt: "2026-04-10T00:03:01.000Z",
        stdoutPreview: "token=workbench-stdout-secret",
        stderrPreview: "Authorization: Bearer workbench-stderr-secret",
        validationStatus: "passed",
        cwd: "./.worktrees/sess-1",
        durationMs: 1000,
        stdoutBytes: 2,
        stderrBytes: 0,
        stdoutTruncated: false,
        stderrTruncated: false,
      },
    };
    const runChatSessionWorkbenchCommand = vi.fn(async () => rawWorkbenchCommand);
    const runChatSessionWorkbenchFileOperation = vi.fn(async () => ({
      state: {
        sessionId: "sess-1",
        projectId: "proj-1",
        worktreeStatus: "ready",
        validationStatus: "passed",
        activeFilePath: "src/new.ts",
        createdAt: "2026-04-10T00:00:00.000Z",
        updatedAt: "2026-04-10T00:03:00.000Z",
      },
      operation: "create_file",
      path: "src/new.ts",
      changedFiles: ["src/new.ts"],
      tree: {
        state: {
          sessionId: "sess-1",
          projectId: "proj-1",
          worktreeStatus: "ready",
          validationStatus: "passed",
          createdAt: "2026-04-10T00:00:00.000Z",
          updatedAt: "2026-04-10T00:03:00.000Z",
        },
        rootPath: "workspace/demo",
        changedFiles: ["src/new.ts"],
        items: [{ path: "src/new.ts", name: "new.ts", kind: "file", changed: true, depth: 1 }],
      },
      output: {
        state: {
          sessionId: "sess-1",
          projectId: "proj-1",
          worktreeStatus: "ready",
          validationStatus: "passed",
          createdAt: "2026-04-10T00:00:00.000Z",
          updatedAt: "2026-04-10T00:03:00.000Z",
        },
        helperRuns: [],
        output: "Created file src/new.ts.",
      },
    }));
    const applyChatSessionWorkbenchPatch = vi.fn(async () => ({
      state: {
        sessionId: "sess-1",
        projectId: "proj-1",
        worktreeStatus: "ready",
        validationStatus: "passed",
        createdAt: "2026-04-10T00:00:00.000Z",
        updatedAt: "2026-04-10T00:04:00.000Z",
      },
      applied: true,
      checkOnly: false,
      changedFiles: ["index.ts"],
      output: {
        state: {
          sessionId: "sess-1",
          projectId: "proj-1",
          worktreeStatus: "ready",
          validationStatus: "passed",
          createdAt: "2026-04-10T00:00:00.000Z",
          updatedAt: "2026-04-10T00:04:00.000Z",
        },
        helperRuns: [],
        output: "git apply · passed",
      },
    }));
    const exportChatSessionWorkbenchPatch = vi.fn(async () => ({
      state: {
        sessionId: "sess-1",
        projectId: "proj-1",
        worktreeStatus: "ready",
        validationStatus: "idle",
        createdAt: "2026-04-10T00:00:00.000Z",
        updatedAt: "2026-04-10T00:04:00.000Z",
      },
      patch: "diff --git a/index.ts b/index.ts\n",
      changedFiles: ["index.ts"],
      summary: {
        changedFiles: 1,
        additions: 1,
        deletions: 1,
      },
      generatedAt: "2026-04-10T00:04:00.000Z",
    }));
    const revertChatSessionWorkbenchFile = vi.fn(async () => ({
      state: {
        sessionId: "sess-1",
        projectId: "proj-1",
        worktreeStatus: "ready",
        validationStatus: "idle",
        createdAt: "2026-04-10T00:00:00.000Z",
        updatedAt: "2026-04-10T00:04:00.000Z",
      },
      revertedFiles: ["index.ts"],
      changedFiles: [],
      output: {
        state: {
          sessionId: "sess-1",
          projectId: "proj-1",
          worktreeStatus: "ready",
          validationStatus: "idle",
          createdAt: "2026-04-10T00:00:00.000Z",
          updatedAt: "2026-04-10T00:04:00.000Z",
        },
        helperRuns: [],
        output: "Reverted index.ts.",
      },
    }));
    const revertChatSessionWorkbenchChanges = vi.fn(async () => ({
      state: {
        sessionId: "sess-1",
        projectId: "proj-1",
        worktreeStatus: "ready",
        validationStatus: "idle",
        createdAt: "2026-04-10T00:00:00.000Z",
        updatedAt: "2026-04-10T00:04:00.000Z",
      },
      revertedFiles: ["index.ts"],
      changedFiles: [],
      output: {
        state: {
          sessionId: "sess-1",
          projectId: "proj-1",
          worktreeStatus: "ready",
          validationStatus: "idle",
          createdAt: "2026-04-10T00:00:00.000Z",
          updatedAt: "2026-04-10T00:04:00.000Z",
        },
        helperRuns: [],
        output: "Reverted 1 file change(s).",
      },
    }));

    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", {
      chatSessions: {
        applyChatSessionWorkbenchPatch,
        exportChatSessionWorkbenchPatch,
        getChatSessionWorkbench,
        createChatSessionWorkbenchWorktree,
        getChatSessionWorkbenchTree,
        getChatSessionWorkbenchFile,
        saveChatSessionWorkbenchFile,
        getChatSessionWorkbenchFileDiff,
        getChatSessionWorkbenchDiff,
        getChatSessionWorkbenchOutput,
        revertChatSessionWorkbenchChanges,
        revertChatSessionWorkbenchFile,
        runChatSessionWorkbenchCommand,
        runChatSessionWorkbenchFileOperation,
      },
    } as never);
    await app.register(chatRoutes);

    const stateResponse = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions/sess-1/workbench",
    });
    expect(stateResponse.statusCode).toBe(200);
    expect(getChatSessionWorkbench).toHaveBeenCalledWith("sess-1");

    const worktreeResponse = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/workbench/worktree",
      payload: { baseRef: "main" },
    });
    expect(worktreeResponse.statusCode).toBe(200);
    expect(createChatSessionWorkbenchWorktree).toHaveBeenCalledWith("sess-1", { baseRef: "main" });

    const treeResponse = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions/sess-1/workbench/tree",
    });
    expect(treeResponse.statusCode).toBe(200);
    expect(treeResponse.json()).toMatchObject({
      changedFiles: ["index.ts"],
    });

    const fileResponse = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions/sess-1/workbench/file?path=index.ts",
    });
    expect(fileResponse.statusCode).toBe(200);
    expect(getChatSessionWorkbenchFile).toHaveBeenCalledWith("sess-1", "index.ts");

    for (const suffix of ["", "/tree", "/file?path=index.ts"]) {
      const previewUrl = `/api/v1/chat/sessions/sess-1/workbench${suffix}${suffix.includes("?") ? "&" : "?"}preview=`;
      expect((await app.inject({ method: "GET", url: `${previewUrl}true` })).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: `${previewUrl}invalid` })).statusCode).toBe(400);
    }
    expect(getChatSessionWorkbench).toHaveBeenCalledWith("sess-1", { preview: true });
    expect(getChatSessionWorkbenchTree).toHaveBeenCalledWith("sess-1", { preview: true });
    expect(getChatSessionWorkbenchFile).toHaveBeenCalledWith("sess-1", "index.ts", { preview: true });

    const saveFileResponse = await app.inject({
      method: "PUT",
      url: "/api/v1/chat/sessions/sess-1/workbench/file",
      payload: {
        path: "index.ts",
        content: "export const demo = false;",
        expectedRevision: "a".repeat(64),
      },
    });
    expect(saveFileResponse.statusCode).toBe(200);
    expect(saveChatSessionWorkbenchFile).toHaveBeenCalledWith("sess-1", {
      path: "index.ts",
      content: "export const demo = false;",
      expectedRevision: "a".repeat(64),
    });

    const fileDiffResponse = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions/sess-1/workbench/file-diff?path=index.ts",
    });
    expect(fileDiffResponse.statusCode).toBe(200);
    expect(fileDiffResponse.json()).toMatchObject({
      changed: true,
      path: "index.ts",
    });
    expect(getChatSessionWorkbenchFileDiff).toHaveBeenCalledWith("sess-1", "index.ts");

    const diffResponse = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions/sess-1/workbench/diff",
    });
    expect(diffResponse.statusCode).toBe(200);
    expect(diffResponse.json()).toMatchObject({
      summary: { changedFiles: 1 },
    });

    const outputResponse = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions/sess-1/workbench/output",
    });
    expect(outputResponse.statusCode).toBe(200);
    expect(outputResponse.json()).toMatchObject({
      output: "Authorization: [REDACTED]",
    });

    const commandResponse = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/workbench/command",
      payload: {
        command: "pnpm",
        args: ["test"],
        timeoutMs: 30_000,
      },
    });
    expect(commandResponse.statusCode).toBe(200);
    expect(commandResponse.json()).toMatchObject({
      run: {
        command: "pnpm --api-key [REDACTED]",
        args: ["test", "--token", "[REDACTED]"],
        status: "passed",
        exitCode: 0,
        stdoutPreview: "token=[REDACTED]",
        stderrPreview: "Authorization: [REDACTED]",
      },
      state: {
        validationStatus: "passed",
      },
    });
    expect(runChatSessionWorkbenchCommand).toHaveBeenCalledWith("sess-1", {
      command: "pnpm",
      args: ["test"],
      timeoutMs: 30_000,
    });
    expect(rawWorkbenchOutput.output).toContain("workbench-output-secret");
    expect(rawWorkbenchCommand.run.stdoutPreview).toContain("workbench-stdout-secret");

    const fileOperationResponse = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/workbench/file-operation",
      payload: {
        expectedRevision: "a".repeat(64),
        operation: "create_file",
        path: "src/new.ts",
      },
    });
    expect(fileOperationResponse.statusCode).toBe(200);
    expect(fileOperationResponse.json()).toMatchObject({
      operation: "create_file",
      path: "src/new.ts",
    });
    expect(runChatSessionWorkbenchFileOperation).toHaveBeenCalledWith("sess-1", {
      expectedRevision: "a".repeat(64),
      operation: "create_file",
      path: "src/new.ts",
    });

    const patchApplyResponse = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/workbench/patch/apply",
      payload: {
        patch: "diff --git a/index.ts b/index.ts\n",
      },
    });
    expect(patchApplyResponse.statusCode).toBe(200);
    expect(applyChatSessionWorkbenchPatch).toHaveBeenCalledWith("sess-1", {
      patch: "diff --git a/index.ts b/index.ts\n",
    });

    const patchExportResponse = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions/sess-1/workbench/patch/export",
    });
    expect(patchExportResponse.statusCode).toBe(200);
    expect(patchExportResponse.json()).toMatchObject({
      changedFiles: ["index.ts"],
      summary: { changedFiles: 1 },
    });
    expect(exportChatSessionWorkbenchPatch).toHaveBeenCalledWith("sess-1");

    const revertFileResponse = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/workbench/revert-file",
      payload: { path: "index.ts", expectedRevision: "a".repeat(64), expectedFileRevision: "b".repeat(64) },
    });
    expect(revertFileResponse.statusCode).toBe(200);
    expect(revertChatSessionWorkbenchFile).toHaveBeenCalledWith("sess-1", {
      path: "index.ts",
      expectedRevision: "a".repeat(64),
      expectedFileRevision: "b".repeat(64),
    });

    const revertAllResponse = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/workbench/revert-all",
      payload: { expectedRevision: "a".repeat(64) },
    });
    expect(revertAllResponse.statusCode).toBe(200);
    expect(revertChatSessionWorkbenchChanges).toHaveBeenCalledWith("sess-1", { expectedRevision: "a".repeat(64) });
  });

  it("deletes chat sessions through the gateway", async () => {
    const deleteChatSession = vi.fn(async () => ({
      deleted: true,
      sessionId: "sess-1",
    }));
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatSessions: { deleteChatSession } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "DELETE",
      url: "/api/v1/chat/sessions/sess-1?mode=hard&expectedRevision=1",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      deleted: true,
      sessionId: "sess-1",
    });
    expect(deleteChatSession).toHaveBeenCalledWith("sess-1", 1);
  });

  it("streams branch-aware chat message chunks over SSE", async () => {
    const agentSendChatMessageStream = vi.fn(async function* () {
      yield { type: "delta", value: "Hello" };
      yield { type: "done" };
    });
    const routePreflight = vi.fn(async () => matchingRoutePreflight());
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    decorateAuthenticatedOperator(app);
    app.decorate("services", { chatMessages: { agentSendChatMessageStream, routePreflight } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/agent-send/stream",
      payload: {
        content: "Hello",
        providerId: "openai",
        model: "gpt-5.1",
        routeDecision: testRouteDecision(),
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/event-stream");
    expect(response.body).toContain('"type":"delta"');
    expect(agentSendChatMessageStream).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({ content: "Hello" }),
      expect.any(AbortSignal),
      expect.objectContaining({ markCommitted: expect.any(Function) }),
      {
        kind: "authenticated_operator_http",
        actorId: "operator-test",
        authActorSource: "loopback",
        directLocal: true,
      },
    );
  });

  it("passes a server-authored operator admission context across send, retry, and edit while ignoring body forgery", async () => {
    const agentSendChatMessage = vi.fn(async () => ({ turnId: "turn-send" }));
    const agentSendChatMessageStream = vi.fn(async function* () {
      yield { type: "done" };
    });
    const retryChatTurn = vi.fn(async () => ({ turnId: "turn-retry" }));
    const retryChatTurnStream = vi.fn(async function* () {
      yield { type: "done" };
    });
    const editChatTurn = vi.fn(async () => ({ turnId: "turn-edit" }));
    const editChatTurnStream = vi.fn(async function* () {
      yield { type: "done" };
    });
    const routePreflight = vi.fn(async (_sessionId: string, input: { action: "send" | "retry" | "edit" }) =>
      matchingRoutePreflight({ action: input.action }),
    );
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    decorateAuthenticatedOperator(app);
    app.decorate("services", {
      chatMessages: {
        agentSendChatMessage,
        agentSendChatMessageStream,
        retryChatTurn,
        retryChatTurnStream,
        editChatTurn,
        editChatTurnStream,
        routePreflight,
      },
    } as never);
    await app.register(chatRoutes);

    const forgedBodyContext = {
      kind: "authenticated_operator_http",
      actorId: "spoofed-body-actor",
      authActorSource: "token",
    };
    const requests = [
      {
        url: "/api/v1/chat/sessions/sess-1/agent-send",
        action: "send" as const,
      },
      {
        url: "/api/v1/chat/sessions/sess-1/agent-send/stream",
        action: "send" as const,
      },
      {
        url: "/api/v1/chat/sessions/sess-1/turns/turn-1/retry",
        action: "retry" as const,
      },
      {
        url: "/api/v1/chat/sessions/sess-1/turns/turn-1/retry/stream",
        action: "retry" as const,
      },
      {
        url: "/api/v1/chat/sessions/sess-1/turns/turn-1/edit",
        action: "edit" as const,
      },
      {
        url: "/api/v1/chat/sessions/sess-1/turns/turn-1/edit/stream",
        action: "edit" as const,
      },
    ];
    for (const request of requests) {
      const response = await app.inject({
        method: "POST",
        url: request.url,
        payload: {
          content: `${request.action} this`,
          providerId: "openai",
          model: "gpt-5.1",
          routeDecision: testRouteDecision({
            action: request.action,
            ...(request.action === "send" ? {} : { turnId: "turn-1" }),
          }),
          authenticatedOperator: forgedBodyContext,
        },
      });
      expect(response.statusCode, `${request.url}: ${response.body}`).toBe(200);
    }

    const trustedContext = {
      kind: "authenticated_operator_http",
      actorId: "operator-test",
      authActorSource: "loopback",
      directLocal: true,
    };
    expect(agentSendChatMessage.mock.calls[0]?.at(-1)).toEqual(trustedContext);
    expect(agentSendChatMessageStream.mock.calls[0]?.at(-1)).toEqual(trustedContext);
    expect(retryChatTurn.mock.calls[0]?.at(-1)).toEqual(trustedContext);
    expect(retryChatTurnStream.mock.calls[0]?.at(-1)).toEqual(trustedContext);
    expect(editChatTurn.mock.calls[0]?.at(-1)).toEqual(trustedContext);
    expect(editChatTurnStream.mock.calls[0]?.at(-1)).toEqual(trustedContext);
    for (const call of [
      ...agentSendChatMessage.mock.calls,
      ...agentSendChatMessageStream.mock.calls,
      ...retryChatTurn.mock.calls,
      ...retryChatTurnStream.mock.calls,
      ...editChatTurn.mock.calls,
      ...editChatTurnStream.mock.calls,
    ]) {
      const stampedRequest = call.find((entry) => typeof entry === "object" && entry !== null && "content" in entry) as
        | Record<string, unknown>
        | undefined;
      expect(stampedRequest).not.toHaveProperty("authenticatedOperator");
      expect(stampedRequest).toMatchObject({
        operatorId: "operator-test",
        authActorId: "operator-test",
        authActorSource: "loopback",
      });
    }
  });

  it("answers retry and edit in a channel conversation with 409 before anything is sent or streamed", async () => {
    const refused = "Retry and edit aren't available in channel conversations. Ask again instead.";
    const retryChatTurn = vi.fn();
    const retryChatTurnStream = vi.fn();
    const editChatTurn = vi.fn();
    const editChatTurnStream = vi.fn();
    // The service refuses a channel conversation in the route-decision check the four routes run first.
    const routePreflight = vi.fn(async () => {
      throw new ConflictError({ message: refused });
    });
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    decorateAuthenticatedOperator(app);
    app.decorate("services", {
      chatMessages: { retryChatTurn, retryChatTurnStream, editChatTurn, editChatTurnStream, routePreflight },
    } as never);
    await app.register(chatRoutes);

    for (const [path, action] of [
      ["retry", "retry"],
      ["retry/stream", "retry"],
      ["edit", "edit"],
      ["edit/stream", "edit"],
    ] as const) {
      const response = await app.inject({
        method: "POST",
        url: `/api/v1/chat/sessions/sess-1/turns/turn-1/${path}`,
        payload: {
          content: "edited",
          providerId: "openai",
          model: "gpt-5.1",
          routeDecision: testRouteDecision({ action, turnId: "turn-1" }),
        },
      });
      expect(response.statusCode, path).toBe(409);
      expect(response.headers["content-type"], path).toContain("application/json");
      expect(response.json<{ error: string }>().error, path).toBe(refused);
    }
    expect(retryChatTurn).not.toHaveBeenCalled();
    expect(retryChatTurnStream).not.toHaveBeenCalled();
    expect(editChatTurn).not.toHaveBeenCalled();
    expect(editChatTurnStream).not.toHaveBeenCalled();
  });

  it("exposes chat route preflight through the gateway route stack", async () => {
    const routePreflight = vi.fn(async () => ({
      requestedProviderId: "ollama",
      requestedModel: "llama3.2",
      effectiveProviderId: "ollama",
      effectiveModel: "llama3.2",
      selectionSource: "global",
      fallbackPolicy: "armed",
      fallbackResult: "local_to_cloud",
      runtimeReachability: "reachable",
      runtimeClass: "local",
      degradedReason: "Fallback may move this run from local to cloud if the primary route fails.",
    }));
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatMessages: { routePreflight } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/route-preflight",
      payload: {
        action: "send",
        prefsOverride: {
          mode: "cowork",
          webMode: "auto",
          thinkingLevel: "extended",
        },
      },
    });

    expect(response.statusCode).toBe(200);
    expect(routePreflight).toHaveBeenCalledWith("sess-1", {
      action: "send",
      prefsOverride: {
        mode: "chat",
        webMode: "auto",
        thinkingLevel: "extended",
      },
    });
    expect(response.json()).toMatchObject({
      selectionSource: "global",
      fallbackResult: "local_to_cloud",
      runtimeReachability: "reachable",
    });
  });

  it("requires a fresh route decision before HTTP agent send", async () => {
    const agentSendChatMessage = vi.fn();
    const routePreflight = vi.fn(async () => matchingRoutePreflight());
    app = Fastify();
    app.addHook("preSerialization", async (_request, _reply, payload) => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      return payload;
    });
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatMessages: { agentSendChatMessage, routePreflight } } as never);
    await app.register(chatRoutes);
    app.get("/health/route-decision-proof", async () => ({ ok: true }));
    const address = await app.listen({ host: "127.0.0.1", port: 0 });

    const missing = await fetch(new URL("/api/v1/chat/sessions/sess-1/agent-send", `${address}/`), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        content: "Hello",
      }),
    });
    expect(missing.status).toBe(409);
    expect(((await missing.json()) as { error: unknown }).error).toMatchObject({
      code: "route_changed",
      reason: "route_decision_required",
    });

    const expired = await fetch(new URL("/api/v1/chat/sessions/sess-1/agent-send", `${address}/`), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        content: "Hello",
        routeDecision: testRouteDecision({ expiresAt: "2000-01-01T00:00:00.000Z" }),
      }),
    });
    expect(expired.status).toBe(409);
    expect(((await expired.json()) as { error: unknown }).error).toMatchObject({
      code: "route_changed",
      reason: "route_decision_expired",
    });

    const health = await fetch(new URL("/health/route-decision-proof", `${address}/`));
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });
    expect(agentSendChatMessage).not.toHaveBeenCalled();
  });

  it("rejects agent send when the route decision fingerprint changed", async () => {
    const agentSendChatMessage = vi.fn();
    const routePreflight = vi.fn(async () => matchingRoutePreflight({ fingerprint: "current-fingerprint" }));
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatMessages: { agentSendChatMessage, routePreflight } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/agent-send",
      payload: {
        content: "Hello",
        providerId: "openai",
        model: "gpt-5.1",
        routeDecision: testRouteDecision({ fingerprint: "stale-fingerprint" }),
      },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatchObject({ code: "route_changed", reason: "route_fingerprint_mismatch" });
    expect(agentSendChatMessage).not.toHaveBeenCalled();
  });

  it("validates fallback decisions against the requested route while sending the effective route", async () => {
    const agentSendChatMessage = vi.fn(async () => ({ turnId: "turn-1" }));
    const decision = testRouteDecision({
      requestedProviderId: "ollama",
      requestedModel: "llama3.2",
      effectiveProviderId: "openai",
      effectiveModel: "gpt-5.1",
      fallbackPolicy: "armed",
      fallbackResult: "local_to_cloud",
      fingerprint: "fallback-fingerprint",
    });
    const routePreflight = vi.fn(async () => matchingRoutePreflight(decision));
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    decorateAuthenticatedOperator(app);
    app.decorate("services", { chatMessages: { agentSendChatMessage, routePreflight } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/agent-send",
      payload: {
        content: "Hello",
        providerId: "openai",
        model: "gpt-5.1",
        routeDecision: decision,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(routePreflight).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({
        action: "send",
        providerId: "ollama",
        model: "llama3.2",
      }),
    );
    expect(agentSendChatMessage).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({
        providerId: "openai",
        model: "gpt-5.1",
      }),
      {
        kind: "authenticated_operator_http",
        actorId: "operator-test",
        authActorSource: "loopback",
        directLocal: true,
      },
    );
  });

  it("preserves session-selected route decisions when validating send freshness", async () => {
    const agentSendChatMessage = vi.fn(async () => ({ turnId: "turn-1" }));
    const decision = testRouteDecision({
      requestedProviderId: "openai-codex",
      requestedModel: "gpt-5.5",
      effectiveProviderId: "openai-codex",
      effectiveModel: "gpt-5.5",
      selectionSource: "session",
      fingerprint: "session-route-fingerprint",
    });
    const routePreflight = vi.fn(async () => matchingRoutePreflight(decision));
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    decorateAuthenticatedOperator(app);
    app.decorate("services", { chatMessages: { agentSendChatMessage, routePreflight } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/agent-send",
      payload: {
        content: "Hello",
        providerId: "openai-codex",
        model: "gpt-5.5",
        routeDecision: decision,
        mode: "chat",
        webMode: "auto",
        thinkingLevel: "standard",
      },
    });

    expect(response.statusCode).toBe(200);
    expect(routePreflight).toHaveBeenCalledTimes(1);
    const [, preflightInput] = routePreflight.mock.calls[0] as [string, Record<string, unknown>];
    expect(preflightInput).toMatchObject({
      action: "send",
      mode: "chat",
      webMode: "auto",
      thinkingLevel: "standard",
      prefsOverride: {
        providerId: "openai-codex",
        model: "gpt-5.5",
      },
    });
    expect(preflightInput.providerId).toBeUndefined();
    expect(preflightInput.model).toBeUndefined();
    expect(agentSendChatMessage).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({
        providerId: "openai-codex",
        model: "gpt-5.5",
      }),
      {
        kind: "authenticated_operator_http",
        actorId: "operator-test",
        authActorSource: "loopback",
        directLocal: true,
      },
    );
  });

  it("rejects agent send when the execution payload disagrees with the effective route decision", async () => {
    const agentSendChatMessage = vi.fn();
    const routePreflight = vi.fn(async () => matchingRoutePreflight());
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatMessages: { agentSendChatMessage, routePreflight } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/agent-send",
      payload: {
        content: "Hello",
        providerId: "anthropic",
        model: "claude-sonnet-4.5",
        routeDecision: testRouteDecision(),
      },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatchObject({ code: "route_changed", reason: "route_effective_mismatch" });
    expect(routePreflight).not.toHaveBeenCalled();
    expect(agentSendChatMessage).not.toHaveBeenCalled();
  });

  it("emits an error chunk without a fabricated done chunk when SSE streaming fails", async () => {
    const agentSendChatMessageStream = vi.fn(async function* () {
      yield* [];
      throw new Error("stream exploded");
    });
    const routePreflight = vi.fn(async () => matchingRoutePreflight());
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatMessages: { agentSendChatMessageStream, routePreflight } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/agent-send/stream",
      payload: {
        content: "Hello",
        providerId: "openai",
        model: "gpt-5.1",
        routeDecision: testRouteDecision(),
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('"type":"error"');
    expect(response.body).toContain("Check gateway diagnostics and retry");
    expect(response.body).not.toContain("stream exploded");
    expect(response.body).not.toContain('"type":"done"');
  });

  it("streams progressive delegation chunks over SSE", async () => {
    const runChatDelegationStream = vi.fn(async function* () {
      yield {
        type: "status" as const,
        runId: "run-1",
        taskId: "task-1",
        message: "Delegation started.",
      };
      yield {
        type: "step" as const,
        runId: "run-1",
        taskId: "task-1",
        step: {
          stepId: "step-2",
          runId: "run-1",
          role: "qa",
          status: "completed",
          index: 1,
          startedAt: "2026-03-11T20:00:02.000Z",
          finishedAt: "2026-03-11T20:00:03.000Z",
          output: "Authorization: Bearer delegation-sse-step-secret",
        },
      };
      yield {
        type: "step" as const,
        runId: "run-1",
        taskId: "task-1",
        step: {
          stepId: "step-1",
          runId: "run-1",
          role: "architect",
          status: "completed",
          index: 0,
          startedAt: "2026-03-11T20:00:00.000Z",
          finishedAt: "2026-03-11T20:00:04.000Z",
          output: "apiKey=delegation-sse-design-secret",
        },
      };
      yield {
        type: "done" as const,
        runId: "run-1",
        taskId: "task-1",
        result: {
          runId: "run-1",
          taskId: "task-1",
          executionPlanId: "plan-1",
          steps: [
            {
              stepId: "step-1",
              runId: "run-1",
              role: "architect",
              status: "completed",
              index: 0,
              startedAt: "2026-03-11T20:00:00.000Z",
              finishedAt: "2026-03-11T20:00:04.000Z",
              childSessionId: "sess-child-1",
              childTurnId: "turn-child-1",
              durableRunId: "durable-child-1",
              output: "apiKey=delegation-sse-done-secret",
            },
            {
              stepId: "step-2",
              runId: "run-1",
              role: "qa",
              status: "completed",
              index: 1,
              startedAt: "2026-03-11T20:00:02.000Z",
              finishedAt: "2026-03-11T20:00:03.000Z",
              childSessionId: "sess-child-2",
              childTurnId: "turn-child-2",
              durableRunId: "durable-child-2",
              output: "Authorization: Bearer delegation-sse-validation-secret",
            },
          ],
          stitchedOutput: "Authorization: Bearer delegation-sse-stitched-secret",
          citations: [],
        },
      };
    });
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatDelegate: { runChatDelegationStream } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/delegate/stream",
      payload: {
        objective: "Implement the fix",
        roles: ["Architect", "QA"],
        mode: "parallel",
        steps: [
          {
            stepId: "step-1",
            index: 0,
            role: "Architect",
            parallelizable: true,
          },
          {
            stepId: "step-2",
            index: 1,
            role: "QA",
            parallelizable: true,
          },
        ],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/event-stream");
    expect(response.body).toContain('"type":"status"');
    expect(response.body).toContain('"type":"step"');
    expect(response.body).toContain('"type":"done"');
    expect(response.body).toContain("[REDACTED]");
    expect(response.body).not.toContain("delegation-sse-step-secret");
    expect(response.body).not.toContain("delegation-sse-design-secret");
    expect(response.body).not.toContain("delegation-sse-done-secret");
    expect(response.body).not.toContain("delegation-sse-validation-secret");
    expect(response.body).not.toContain("delegation-sse-stitched-secret");
    expect(runChatDelegationStream).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({
        objective: "Implement the fix",
        roles: ["Architect", "QA"],
        mode: "parallel",
        steps: [
          {
            stepId: "step-1",
            index: 0,
            role: "Architect",
            parallelizable: true,
          },
          {
            stepId: "step-2",
            index: 1,
            role: "QA",
            parallelizable: true,
          },
        ],
      }),
      expect.objectContaining({ abortSignal: expect.any(AbortSignal) }),
    );
    expect(response.body.indexOf('"stepId":"step-2"')).toBeLessThan(response.body.indexOf('"stepId":"step-1"'));
    expect(response.body).toContain('"durableRunId":"durable-child-1"');
  });

  it("accepts dependency-aware delegation steps over the route stack", async () => {
    const runChatDelegation = vi.fn(async () => ({
      runId: "run-2",
      taskId: "task-2",
      executionPlanId: "plan-2",
      steps: [
        {
          stepId: "step-1",
          runId: "run-2",
          role: "architect",
          status: "completed",
          index: 0,
          startedAt: "2026-03-11T20:10:00.000Z",
          finishedAt: "2026-03-11T20:10:04.000Z",
          childSessionId: "sess-child-a",
          childTurnId: "turn-child-a",
          durableRunId: "durable-child-a",
          output: "Design complete.",
        },
        {
          stepId: "step-2",
          runId: "run-2",
          role: "coder",
          status: "skipped",
          index: 1,
          startedAt: "2026-03-11T20:10:05.000Z",
          error: "Skipped because architect failed dependency checks.",
        },
      ],
      stitchedOutput: "### Architect\nDesign complete.",
      citations: [],
    }));
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatDelegate: { runChatDelegation } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/delegate",
      payload: {
        objective: "Implement the fix",
        roles: ["Architect", "Coder"],
        mode: "parallel",
        steps: [
          {
            stepId: "step-1",
            index: 0,
            role: "Architect",
            parallelizable: true,
          },
          {
            stepId: "step-2",
            index: 1,
            role: "Coder",
            dependsOnStepIds: ["step-1"],
          },
        ],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(runChatDelegation).toHaveBeenCalledWith("sess-1", {
      objective: "Implement the fix",
      roles: ["Architect", "Coder"],
      mode: "parallel",
      steps: [
        {
          stepId: "step-1",
          index: 0,
          role: "Architect",
          parallelizable: true,
        },
        {
          stepId: "step-2",
          index: 1,
          role: "Coder",
          dependsOnStepIds: ["step-1"],
        },
      ],
    });
    expect(response.json()).toMatchObject({
      executionPlanId: "plan-2",
      steps: [
        {
          stepId: "step-1",
          childSessionId: "sess-child-a",
          childTurnId: "turn-child-a",
          durableRunId: "durable-child-a",
        },
        {
          stepId: "step-2",
          status: "skipped",
        },
      ],
    });
  });

  it("returns delegation run details for a matching session", async () => {
    const getChatDelegationRun = vi.fn(() => ({
      run: {
        runId: "run-1",
        sessionId: "sess-1",
        taskId: "task-1",
        objective: "Check route details",
        roles: ["QA"],
        mode: "sequential",
        status: "completed",
        startedAt: "2026-03-11T20:20:00.000Z",
        finishedAt: "2026-03-11T20:20:01.000Z",
        citations: [],
      },
      steps: [
        {
          stepId: "step-1",
          runId: "run-1",
          role: "QA",
          status: "completed",
          index: 0,
          startedAt: "2026-03-11T20:20:00.000Z",
          finishedAt: "2026-03-11T20:20:01.000Z",
          output: "Looks good.",
        },
      ],
    }));
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatDelegate: { getChatDelegationRun } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions/sess-1/delegations/run-1",
    });

    expect(response.statusCode).toBe(200);
    expect(getChatDelegationRun).toHaveBeenCalledWith("sess-1", "run-1");
    expect(response.json()).toMatchObject({
      run: { runId: "run-1", sessionId: "sess-1" },
      steps: [{ stepId: "step-1", runId: "run-1" }],
    });
  });

  it("returns 404 for missing delegation run details", async () => {
    const getChatDelegationRun = vi.fn(() => {
      throw new NotFoundError({ entity: "Delegation run", id: "run-missing" });
    });
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatDelegate: { getChatDelegationRun } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions/sess-1/delegations/run-missing",
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({
      code: "ENTITY_NOT_FOUND",
      error: "Delegation run run-missing not found",
    });
  });

  it("does not expose cross-session delegation run details", async () => {
    const getChatDelegationRun = vi.fn(() => {
      throw new NotFoundError("Delegation run run-1 not found for session sess-2");
    });
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatDelegate: { getChatDelegationRun } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions/sess-2/delegations/run-1",
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({
      code: "ENTITY_NOT_FOUND",
      error: "Delegation run run-1 not found for session sess-2",
    });
  });

  it("sanitizes delegation SSE failures without a fabricated done chunk", async () => {
    const runChatDelegationStream = vi.fn(async function* () {
      yield* [];
      throw new Error("delegate exploded");
    });
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatDelegate: { runChatDelegationStream } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/delegate/stream",
      payload: {
        objective: "Implement the fix",
        roles: ["Architect"],
        mode: "sequential",
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('"type":"error"');
    expect(response.body).toContain("Check gateway diagnostics and retry");
    expect(response.body).not.toContain("delegate exploded");
    expect(response.body).not.toContain('"type":"done"');
  });

  it("rejects removed legacy chat write routes", async () => {
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", {} as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/messages",
      payload: {
        content: "Hello",
      },
    });

    expect(response.statusCode).toBe(410);
    expect(response.json()).toMatchObject({
      error: expect.stringContaining("/agent-send"),
    });
  });

  it("validates and forwards ordered backup model preferences", async () => {
    const updateChatSessionPrefs = vi.fn(async (_sessionId: string, patch: unknown) => patch);
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatSupport: { updateChatSessionPrefs } } as never);
    await app.register(chatRoutes);

    const url = "/api/v1/chat/sessions/sess-1/prefs";
    const first = { providerId: "openai", model: "backup-a", allowLocalToCloud: false };
    const second = { ...first, model: "backup-b", allowLocalToCloud: true };
    const patch = (payload: Record<string, unknown>) => app.inject({ method: "PATCH", url, payload });
    for (const payload of [
      { expectedRevision: 1, providerFallbacks: [first, second] },
      { expectedRevision: 1, providerFallback: first },
      { expectedRevision: 1, providerFallback: null },
      { expectedRevision: 1, providerFallbacks: [] },
    ]) {
      expect((await patch(payload)).statusCode).toBe(200);
      expect(updateChatSessionPrefs).toHaveBeenLastCalledWith("sess-1", payload);
    }

    updateChatSessionPrefs.mockClear();
    for (const payload of [
      { providerFallbacks: [first, second, { ...first, model: "backup-c" }, { ...first, model: "backup-d" }] },
      { providerFallbacks: [first, { ...first, model: " backup-a ", allowLocalToCloud: true }] },
      { providerFallbacks: [{ providerId: "openai", model: "backup-a" }] },
      { providerFallbacks: [], providerFallback: null },
    ]) {
      expect((await patch({ expectedRevision: 1, ...payload })).statusCode).toBe(400);
    }
    expect(updateChatSessionPrefs).not.toHaveBeenCalled();
  });

  it("wires thread routes and planning-mode prefs through the gateway", async () => {
    const getChatThread = vi.fn(async () => ({
      sessionId: "sess-1",
      activeLeafTurnId: "turn-2",
      selectedTurnId: "turn-2",
      turns: [],
    }));
    const selectChatBranchTurn = vi.fn(async () => ({
      sessionId: "sess-1",
      activeLeafTurnId: "turn-3",
      selectedTurnId: "turn-3",
      turns: [],
    }));
    const updateChatSessionPrefs = vi.fn(() => ({
      sessionId: "sess-1",
      mode: "chat",
      planningMode: "advisory",
      providerId: "glm",
      model: "glm-5",
      webMode: "auto",
      memoryMode: "auto",
      thinkingLevel: "standard",
      toolAutonomy: "safe_auto",
      visionFallbackModel: undefined,
      proactiveMode: "off",
      autonomyBudget: {
        maxActionsPerHour: 2,
        maxActionsPerTurn: 1,
        cooldownSeconds: 60,
      },
      retrievalMode: "standard",
      reflectionMode: "off",
      createdAt: "2026-03-07T00:00:00.000Z",
      updatedAt: "2026-03-07T00:00:00.000Z",
    }));
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", {
      chatMessages: {
        getChatThread,
        selectChatBranchTurn,
      },
      chatSupport: {
        updateChatSessionPrefs,
      },
    } as never);
    await app.register(chatRoutes);

    const threadResponse = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions/sess-1/thread",
    });
    expect(threadResponse.statusCode).toBe(200);
    expect(getChatThread).toHaveBeenCalledWith("sess-1", { includeDecisionTrace: false });

    const selectResponse = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/turns/turn-2/select",
    });
    expect(selectResponse.statusCode).toBe(200);
    expect(selectChatBranchTurn).toHaveBeenCalledWith("sess-1", "turn-2");

    const prefsResponse = await app.inject({
      method: "PATCH",
      url: "/api/v1/chat/sessions/sess-1/prefs",
      payload: {
        expectedRevision: 1,
        planningMode: "advisory",
      },
    });
    expect(prefsResponse.statusCode).toBe(200);
    expect(updateChatSessionPrefs).toHaveBeenCalledWith("sess-1", {
      expectedRevision: 1,
      planningMode: "advisory",
    });

    // Quick is retired: an older client that still sends it saves Auto.
    const quickResponse = await app.inject({
      method: "PATCH",
      url: "/api/v1/chat/sessions/sess-1/prefs",
      payload: { expectedRevision: 2, webMode: "quick" },
    });
    expect(quickResponse.statusCode).toBe(200);
    expect(updateChatSessionPrefs).toHaveBeenLastCalledWith("sess-1", { expectedRevision: 2, webMode: "auto" });
  });

  it("streams large attachments as raw bytes and caps base64 JSON at 1 MiB", async () => {
    const received: Array<{ input: Record<string, unknown>; bytes: number }> = [];
    const uploadChatAttachment = vi.fn(async (input: Record<string, unknown>) => {
      const stream = input.stream as { body: AsyncIterable<Buffer>; declaredBytes: number } | undefined;
      let bytes = 0;
      if (stream) for await (const chunk of stream.body) bytes += chunk.length;
      received.push({
        input: { ...input, stream: stream ? { declaredBytes: stream.declaredBytes } : undefined },
        bytes,
      });
      return { attachmentId: "att-1", sessionId: input.sessionId, fileName: input.fileName, mimeType: input.mimeType };
    });
    const large = Buffer.alloc(1_500_000, 7);

    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatAttachments: { uploadChatAttachment } } as never);
    await app.register(chatRoutes);

    const streamed = await app.inject({
      method: "POST",
      url: "/api/v1/chat/attachments?sessionId=sess-1&fileName=large-image.png&mimeType=image%2Fpng",
      headers: { "content-type": "application/octet-stream" },
      payload: large,
    });
    const json = await app.inject({
      method: "POST",
      url: "/api/v1/chat/attachments",
      payload: {
        sessionId: "sess-1",
        fileName: "large-image.png",
        mimeType: "image/png",
        bytesBase64: large.toString("base64"),
      },
    });
    const noLength = await app.inject({
      method: "POST",
      url: "/api/v1/chat/attachments?sessionId=sess-1&fileName=a.png",
      headers: { "content-type": "application/octet-stream" },
      payload: Readable.from([Buffer.from("x")]),
    });
    const noSession = await app.inject({
      method: "POST",
      url: "/api/v1/chat/attachments?fileName=a.png",
      headers: { "content-type": "application/octet-stream" },
      payload: "x",
    });

    expect(streamed.statusCode).toBe(201);
    expect(received).toEqual([
      {
        input: {
          sessionId: "sess-1",
          fileName: "large-image.png",
          mimeType: "image/png",
          stream: { declaredBytes: large.length },
        },
        bytes: large.length,
      },
    ]);
    expect(json.statusCode).toBe(413);
    expect(noLength.statusCode).toBe(411);
    expect(noSession.statusCode).toBe(400);
    expect(uploadChatAttachment).toHaveBeenCalledTimes(1);
  });

  it.each([
    { actorId: "anonymous", authActorSource: "none" as const },
    { actorId: "token:operator-1", authActorSource: "token" as const },
    { actorId: "loopback:operator-1", authActorSource: "loopback" as const },
  ])("propagates trusted $authActorSource user-input responder identity", async ({ actorId, authActorSource }) => {
    const answerChatUserInputPrompt = vi.fn(async () => ({
      ok: true,
      sessionId: "sess-1",
      turnId: "turn-2",
      promptId: "prompt-1",
      resumed: false,
    }));
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorateRequest("authActorId", actorId);
    app.decorateRequest("authActorSource", authActorSource);
    app.decorate("services", { chatMessages: { answerChatUserInputPrompt } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/turns/turn-2/user-input/prompt-1/respond",
      payload: {
        responder: { actorId: "spoofed", authActorSource: "companion" },
        response: {
          kind: "single_select",
          optionId: "opt-1",
        },
      },
    });

    expect(response.statusCode).toBe(200);
    expect(answerChatUserInputPrompt).toHaveBeenCalledWith(
      "sess-1",
      "turn-2",
      "prompt-1",
      {
        kind: "single_select",
        optionId: "opt-1",
      },
      {
        actorId,
        authActorSource,
      },
    );
  });

  it("routes credentials only through the no-store secure configuration endpoint", async () => {
    const answerChatUserInputPrompt = vi.fn(async () => ({
      ok: true,
      sessionId: "sess-1",
      turnId: "turn-2",
      promptId: "prompt-secure",
      resumed: true,
    }));
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorateRequest("authActorId", "token:operator-1");
    app.decorateRequest("authActorSource", "token");
    app.decorate("services", { chatMessages: { answerChatUserInputPrompt } } as never);
    await app.register(chatRoutes);

    const generic = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/turns/turn-2/user-input/prompt-secure/respond",
      payload: { response: { kind: "secure_configuration", secret: "must-not-route-here" } },
    });
    expect(generic.statusCode).toBe(400);
    expect(answerChatUserInputPrompt).not.toHaveBeenCalled();

    const disguisedGeneric = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/turns/turn-2/user-input/prompt-secure/respond",
      payload: { response: { kind: "text", text: "continue", secret: "must-not-be-stripped" } },
    });
    expect(disguisedGeneric.statusCode).toBe(400);
    expect(answerChatUserInputPrompt).not.toHaveBeenCalled();

    const secureWithExtraField = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/turns/turn-2/user-input/prompt-secure/secure-configuration",
      payload: { secret: "direct-gateway-secret", targetId: "search.parallel" },
    });
    expect(secureWithExtraField.statusCode).toBe(400);
    expect(answerChatUserInputPrompt).not.toHaveBeenCalled();

    const proxiedPlaintext = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/turns/turn-2/user-input/prompt-secure/secure-configuration",
      headers: { forwarded: "for=192.0.2.10;proto=http" },
      payload: { secret: "must-not-cross-a-proxy" },
    });
    expect(proxiedPlaintext.statusCode).toBe(403);
    expect(answerChatUserInputPrompt).not.toHaveBeenCalled();

    const realIpProxy = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/turns/turn-2/user-input/prompt-secure/secure-configuration",
      headers: { "x-real-ip": "192.0.2.10" },
      payload: { secret: "must-not-cross-a-real-ip-proxy" },
    });
    expect(realIpProxy.statusCode).toBe(403);
    expect(answerChatUserInputPrompt).not.toHaveBeenCalled();

    const secure = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/turns/turn-2/user-input/prompt-secure/secure-configuration",
      payload: { secret: "direct-gateway-secret" },
    });

    expect(secure.statusCode).toBe(200);
    expect(secure.headers["cache-control"]).toBe("no-store");
    expect(secure.headers.pragma).toBe("no-cache");
    expect(answerChatUserInputPrompt).toHaveBeenCalledWith(
      "sess-1",
      "turn-2",
      "prompt-secure",
      { kind: "secure_configuration", secret: "direct-gateway-secret" },
      { actorId: "token:operator-1", authActorSource: "token" },
    );
  });

  it("rejects oversized user-input prompt identifiers and answers without mutation", async () => {
    const answerChatUserInputPrompt = vi.fn();
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorateRequest("authActorId", "anonymous");
    app.decorateRequest("authActorSource", "none");
    app.decorate("services", { chatMessages: { answerChatUserInputPrompt } } as never);
    await app.register(chatRoutes);

    const oversizedPrompt = await app.inject({
      method: "POST",
      url: `/api/v1/chat/sessions/sess-1/turns/turn-2/user-input/${"p".repeat(97)}/respond`,
      payload: { response: { kind: "text", text: "valid" } },
    });
    const oversizedOption = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/turns/turn-2/user-input/prompt-1/respond",
      payload: { response: { kind: "single_select", optionId: "o".repeat(257) } },
    });
    const oversizedText = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/turns/turn-2/user-input/prompt-1/respond",
      payload: { response: { kind: "text", text: "x".repeat(20_001) } },
    });

    expect([oversizedPrompt.statusCode, oversizedOption.statusCode, oversizedText.statusCode]).toEqual([400, 400, 400]);
    expect(answerChatUserInputPrompt).not.toHaveBeenCalled();
  });

  it("lists, creates, and updates specialist candidates through the gateway", async () => {
    const listChatSessionSpecialistCandidates = vi.fn(() => ({
      items: [
        {
          candidateId: "cand-1",
          sessionId: "sess-1",
          title: "Research Specialist",
          role: "researcher",
          summary: "Reusable researcher persona",
          reason: "Repeated research gap",
          source: "runtime_gap",
          status: "drafted",
          routingMode: "manual_only",
          confidence: 0.74,
          requiresApproval: true,
          routingHints: { preferredModes: ["cowork"] },
          evidence: [],
          createdAt: "2026-03-12T00:00:00.000Z",
          updatedAt: "2026-03-12T00:00:00.000Z",
        },
      ],
    }));
    const createChatSessionSpecialistCandidate = vi.fn(() => ({
      candidateId: "cand-2",
      sessionId: "sess-1",
      title: "Research Specialist",
      role: "researcher",
      summary: "Reusable researcher persona",
      reason: "Repeated research gap",
      source: "runtime_gap",
      status: "drafted",
      routingMode: "manual_only",
      confidence: 0.74,
      requiresApproval: true,
      routingHints: { preferredModes: ["cowork"] },
      evidence: [],
      createdAt: "2026-03-12T00:00:00.000Z",
      updatedAt: "2026-03-12T00:00:00.000Z",
    }));
    const updateChatSessionSpecialistCandidate = vi.fn(() => ({
      candidateId: "cand-2",
      sessionId: "sess-1",
      title: "Research Specialist",
      role: "researcher",
      summary: "Reusable researcher persona",
      reason: "Repeated research gap",
      source: "runtime_gap",
      status: "active",
      routingMode: "strong_match_only",
      confidence: 0.74,
      requiresApproval: true,
      routingHints: { preferredModes: ["cowork"] },
      evidence: [],
      createdAt: "2026-03-12T00:00:00.000Z",
      updatedAt: "2026-03-12T00:05:00.000Z",
      activatedAt: "2026-03-12T00:05:00.000Z",
    }));
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", {
      chatSupport: {
        listChatSessionSpecialistCandidates,
        createChatSessionSpecialistCandidate,
        updateChatSessionSpecialistCandidate,
      },
    } as never);
    await app.register(chatRoutes);

    const listResponse = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions/sess-1/specialist-candidates?limit=50",
    });
    expect(listResponse.statusCode).toBe(200);
    expect(listChatSessionSpecialistCandidates).toHaveBeenCalledWith("sess-1", 50);

    const createResponse = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/specialist-candidates",
      payload: {
        turnId: "turn-1",
        suggestion: {
          candidateId: "suggestion-1",
          title: "Research Specialist",
          role: "researcher",
          summary: "Reusable researcher persona",
          reason: "Repeated research gap",
          source: "runtime_gap",
          confidence: 0.74,
          suggestedStatus: "suggested",
          suggestedRoutingMode: "manual_only",
          requiresApproval: true,
          routingHints: { preferredModes: ["cowork"] },
          evidence: [],
        },
      },
    });
    expect(createResponse.statusCode).toBe(201);
    expect(createChatSessionSpecialistCandidate).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({
        turnId: "turn-1",
        suggestion: expect.objectContaining({
          title: "Research Specialist",
        }),
      }),
    );

    const patchResponse = await app.inject({
      method: "PATCH",
      url: "/api/v1/chat/sessions/sess-1/specialist-candidates/cand-2",
      payload: {
        status: "active",
        routingMode: "strong_match_only",
      },
    });
    expect(patchResponse.statusCode).toBe(200);
    expect(updateChatSessionSpecialistCandidate).toHaveBeenCalledWith("sess-1", "cand-2", {
      status: "active",
      routingMode: "strong_match_only",
    });
  });

  it("cancels active turns through the gateway", async () => {
    const cancelChatTurn = vi.fn(async () => ({
      sessionId: "sess-1",
      turnId: "turn-9",
      cancelled: true,
      trace: {
        turnId: "turn-9",
        sessionId: "sess-1",
        userMessageId: "msg-user-9",
        branchKind: "append",
        status: "cancelled",
        mode: "chat",
        startedAt: "2026-03-11T20:00:00.000Z",
        finishedAt: "2026-03-11T20:00:02.000Z",
        citations: [],
        toolRuns: [],
        routing: {},
      },
    }));
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatMessages: { cancelChatTurn } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/turns/turn-9/cancel",
      payload: {
        cancelledBy: "mission-control",
      },
    });

    expect(response.statusCode).toBe(200);
    expect(cancelChatTurn).toHaveBeenCalledWith("sess-1", "turn-9", "mission-control");
    expect(response.json()).toMatchObject({
      sessionId: "sess-1",
      turnId: "turn-9",
      cancelled: true,
      trace: {
        status: "cancelled",
      },
    });
  });

  it("returns persisted turn context manifests", async () => {
    const rawDetail = {
      manifest: {
        manifestId: "manifest-1",
        scope: "chat_turn",
        turnId: "turn-9",
        sessionId: "sess-1",
        createdAt: "2026-04-01T00:00:00.000Z",
        updatedAt: "2026-04-01T00:00:01.000Z",
        entryCount: 2,
      },
      entries: [
        {
          entryId: "entry-1",
          manifestId: "manifest-1",
          kind: "system_message",
          entryIndex: 0,
          sourceRef: "system:0",
          contentText: "System instructions Authorization: Bearer context-system-secret",
          contentHash: "hash-1",
          metadata: {},
          createdAt: "2026-04-01T00:00:00.000Z",
        },
        {
          entryId: "entry-2",
          manifestId: "manifest-1",
          kind: "memory_context",
          entryIndex: 1,
          sourceRef: "memory-1",
          contentText: "Relevant memory context password=context-memory-secret",
          contentHash: "hash-2",
          metadata: {
            status: "generated",
            webhookUrl: "https://hooks.example.test/services/team/context-path-secret",
          },
          createdAt: "2026-04-01T00:00:01.000Z",
        },
      ],
    };
    const getTurnContextManifestForSession = vi.fn(() => rawDetail);
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatMessages: { getTurnContextManifestForSession } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions/sess-1/turns/turn-9/context-manifest",
    });

    expect(response.statusCode).toBe(200);
    expect(getTurnContextManifestForSession).toHaveBeenCalledWith("sess-1", "turn-9");
    expect(response.json()).toMatchObject({
      manifest: {
        manifestId: "manifest-1",
        turnId: "turn-9",
      },
      entries: [{ kind: "system_message" }, { kind: "memory_context" }],
    });
    expect(response.json().entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          contentHash: "hash-1",
          publicProjection: expect.objectContaining({
            entryRedacted: true,
            contentRedacted: true,
            canonicalContentHashRefersToStoredEntry: true,
          }),
        }),
        expect.objectContaining({
          contentHash: "hash-2",
          publicProjection: expect.objectContaining({
            entryRedacted: true,
            contentRedacted: true,
            metadataRedacted: true,
            canonicalContentHashRefersToStoredEntry: true,
          }),
        }),
      ]),
    );
    for (const secret of ["context-system-secret", "context-memory-secret", "context-path-secret"]) {
      expect(response.body).not.toContain(secret);
    }
    expect(rawDetail.entries[0]!.contentText).toContain("context-system-secret");
    expect(rawDetail.entries[1]!.metadata.webhookUrl).toContain("context-path-secret");
  });

  it("returns 409 for branch-write conflicts on agent send", async () => {
    const agentSendChatMessage = vi.fn(async () => {
      const error = new Error("chat turn conflict");
      error.name = "ChatTurnWriteConflictError";
      throw error;
    });
    const routePreflight = vi.fn(async () => matchingRoutePreflight());
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatMessages: { agentSendChatMessage, routePreflight } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/agent-send",
      payload: {
        content: "Hello",
        providerId: "openai",
        model: "gpt-5.1",
        routeDecision: testRouteDecision(),
      },
    });

    expect(response.statusCode).toBe(409);
  });

  it("sanitizes non-conflict agent-send failures", async () => {
    const agentSendChatMessage = vi.fn(async () => {
      throw new Error("database exploded");
    });
    const routePreflight = vi.fn(async () => matchingRoutePreflight());
    app = Fastify();
    app.decorate("requireOperatorAuth", async () => undefined);
    app.decorate("services", { chatMessages: { agentSendChatMessage, routePreflight } } as never);
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/agent-send",
      payload: {
        content: "Hello",
        providerId: "openai",
        model: "gpt-5.1",
        routeDecision: testRouteDecision(),
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.body).toContain("Check gateway diagnostics and retry");
    expect(response.body).not.toContain("database exploded");
  });

  describe("desk sends in channel conversations", () => {
    const deskPayload = {
      content: "What's on my calendar today?",
      providerId: "openai",
      model: "gpt-5.1",
      routeDecision: testRouteDecision(),
    };

    async function createDeskApp(sendOperatorDeskMessage: ReturnType<typeof vi.fn>) {
      const agentSendChatMessage = vi.fn(async () => ({ turnId: "turn-verbatim" }));
      const agentSendChatMessageStream = vi.fn(async function* () {
        yield { type: "done" };
      });
      const routePreflight = vi.fn(async () => matchingRoutePreflight());
      app = Fastify();
      app.decorate("requireOperatorAuth", async () => undefined);
      decorateAuthenticatedOperator(app);
      app.decorateRequest("idempotencyKey", "request-key-1");
      app.decorate("services", {
        chatMessages: { agentSendChatMessage, agentSendChatMessageStream, routePreflight },
        integrationWebhooks: { sendOperatorDeskMessage },
      } as never);
      await app.register(chatRoutes);
      return { agentSendChatMessage, agentSendChatMessageStream };
    }

    it("routes a desk send in the operator's own conversation to a desk turn", async () => {
      const deskResponse = {
        sessionId: "sess-1",
        transport: "integration",
        turnId: "inbound-turn-1",
        userMessage: {
          messageId: "inbound-message-1",
          sessionId: "sess-1",
          role: "user",
          actorType: "user",
          actorId: "operator",
          sourceAuthority: "operator",
          content: "What's on my calendar today?",
          timestamp: "2026-10-25T10:00:00.000Z",
        },
      };
      const sendOperatorDeskMessage = vi.fn(async () => ({ mode: "ask", response: deskResponse }));
      const { agentSendChatMessage, agentSendChatMessageStream } = await createDeskApp(sendOperatorDeskMessage);

      const sent = await app!.inject({
        method: "POST",
        url: "/api/v1/chat/sessions/sess-1/agent-send",
        payload: deskPayload,
      });
      expect(sent.statusCode).toBe(200);
      expect(sent.json()).toEqual(deskResponse);
      // The route's provider and model choice travels with the desk question.
      expect(sendOperatorDeskMessage).toHaveBeenCalledWith("sess-1", {
        content: "What's on my calendar today?",
        idempotencyKey: "request-key-1",
        providerId: "openai",
        model: "gpt-5.1",
      });

      const streamed = await app!.inject({
        method: "POST",
        url: "/api/v1/chat/sessions/sess-1/agent-send/stream",
        payload: deskPayload,
      });
      expect(streamed.statusCode).toBe(200);
      expect(streamed.headers["content-type"]).toContain("text/event-stream");
      expect(streamed.body).toContain('"type":"done"');
      expect(streamed.body).toContain('"turnId":"inbound-turn-1"');
      expect(streamed.body).toContain('"messageId":"inbound-message-1"');
      expect(sendOperatorDeskMessage).toHaveBeenCalledTimes(2);
      // The desk text never takes the verbatim path that would post it into the channel.
      expect(agentSendChatMessage).not.toHaveBeenCalled();
      expect(agentSendChatMessageStream).not.toHaveBeenCalled();
    });

    it("refuses a desk send while the channel is off", async () => {
      const sendOperatorDeskMessage = vi.fn(async () => ({
        mode: "blocked",
        message: "Turn Telegram back on to reply.",
      }));
      const { agentSendChatMessage, agentSendChatMessageStream } = await createDeskApp(sendOperatorDeskMessage);

      for (const url of ["/api/v1/chat/sessions/sess-1/agent-send", "/api/v1/chat/sessions/sess-1/agent-send/stream"]) {
        const response = await app!.inject({ method: "POST", url, payload: deskPayload });
        expect(response.statusCode).toBe(409);
        expect(response.json()).toEqual({ error: "Turn Telegram back on to reply." });
      }
      expect(agentSendChatMessage).not.toHaveBeenCalled();
      expect(agentSendChatMessageStream).not.toHaveBeenCalled();
    });

    it("refuses files and templates in a desk send to the operator's own conversation", async () => {
      const session = resolveSessionRoute({ channel: "telegram", account: "telegram-1", peer: "4242" });
      const accept = vi.fn(async () => {
        throw new Error("must not accept");
      });
      // The real desk decision, on the operator's own Telegram conversation.
      const sendOperatorDeskMessage = vi.fn(async (sessionId: string, input: Record<string, unknown>) =>
        routeOperatorDeskSend(
          {
            ...(input as { content: string; idempotencyKey: string }),
            sessionId,
            sessionKey: session.sessionKey,
            binding: {
              sessionId,
              transport: "integration",
              connectionId: "telegram-1",
              target: "4242",
              conversation: { kind: "direct", counterpartActorId: "4242" },
              writable: true,
              createdAt: "2026-10-25T10:00:00.000Z",
              updatedAt: "2026-10-25T10:00:00.000Z",
            },
            connection: {
              connectionId: "telegram-1",
              revision: "r1",
              catalogId: "channel.telegram",
              kind: "channel",
              key: "telegram",
              label: "Telegram",
              enabled: true,
              status: "connected",
              config: { ownerActorIds: ["4242"] },
              createdAt: "2026-10-25T10:00:00.000Z",
              updatedAt: "2026-10-25T10:00:00.000Z",
            },
          },
          accept,
        ),
      );
      const { agentSendChatMessage, agentSendChatMessageStream } = await createDeskApp(sendOperatorDeskMessage);

      const extras = [
        { attachments: ["attachment-1"] },
        { parts: [{ type: "image_ref", attachmentId: "attachment-1" }] },
        {
          templateInvocation: {
            ownerKind: "prompt_pack",
            ownerId: "pack-1",
            ownerRevision: "rev-1",
            schemaHash: "a".repeat(64),
            values: {},
          },
        },
        { workspaceSnapshot: { capture: true, requestId: "snapshot-1" } },
      ];
      for (const extra of extras) {
        for (const url of [
          "/api/v1/chat/sessions/sess-1/agent-send",
          "/api/v1/chat/sessions/sess-1/agent-send/stream",
        ]) {
          const response = await app!.inject({ method: "POST", url, payload: { ...deskPayload, ...extra } });
          expect(response.statusCode).toBe(400);
          expect(response.json()).toEqual({ error: "Files and templates aren't sent in channel conversations." });
        }
      }
      expect(sendOperatorDeskMessage).toHaveBeenCalledTimes(extras.length * 2);
      expect(accept).not.toHaveBeenCalled();
      expect(agentSendChatMessage).not.toHaveBeenCalled();
      expect(agentSendChatMessageStream).not.toHaveBeenCalled();
    });

    it("keeps today's verbatim path for group and other people's conversations", async () => {
      const sendOperatorDeskMessage = vi.fn(async () => ({ mode: "post" }));
      const { agentSendChatMessage, agentSendChatMessageStream } = await createDeskApp(sendOperatorDeskMessage);

      const sent = await app!.inject({
        method: "POST",
        url: "/api/v1/chat/sessions/sess-1/agent-send",
        payload: deskPayload,
      });
      expect(sent.statusCode).toBe(200);
      expect(sent.json()).toEqual({ turnId: "turn-verbatim" });
      const streamed = await app!.inject({
        method: "POST",
        url: "/api/v1/chat/sessions/sess-1/agent-send/stream",
        payload: deskPayload,
      });
      expect(streamed.statusCode).toBe(200);
      expect(agentSendChatMessage).toHaveBeenCalledTimes(1);
      expect(agentSendChatMessageStream).toHaveBeenCalledTimes(1);
    });

    it("never checks desk routing before the route decision is fresh", async () => {
      const sendOperatorDeskMessage = vi.fn(async () => ({ mode: "ask", response: {} }));
      await createDeskApp(sendOperatorDeskMessage);

      const response = await app!.inject({
        method: "POST",
        url: "/api/v1/chat/sessions/sess-1/agent-send",
        payload: { ...deskPayload, routeDecision: undefined },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().error).toMatchObject({ code: "route_changed", reason: "route_decision_required" });
      expect(sendOperatorDeskMessage).not.toHaveBeenCalled();
    });
  });
});
