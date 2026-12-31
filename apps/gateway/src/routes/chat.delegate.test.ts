import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { ConflictError, NotFoundError, PolicyViolationError, ValidationError } from "@goatcitadel/contracts";
import { registerChatDelegateRoutes } from "./chat.delegate.js";

describe("chat delegate routes", () => {
  let app: FastifyInstance | null = null;

  afterEach(async () => {
    if (!app) {
      return;
    }
    await app.close();
    app = null;
  });

  it("runs, fetches, suggests, and accepts delegation through the service facade", async () => {
    const rawResponse = {
      runId: "run-1",
      taskId: "task-1",
      status: "completed",
      steps: [
        {
          stepId: "step-1",
          runId: "run-1",
          role: "Researcher",
          status: "completed",
          index: 0,
          startedAt: "2026-07-09T00:00:00.000Z",
          output: "Authorization: Bearer delegated-step-secret",
        },
      ],
      stitchedOutput: "Result https://discord.com/api/webhooks/123/delegated-path-secret",
      citations: [],
    };
    const rawRun = {
      runId: "run-1",
      sessionId: "sess-1",
      taskId: "task-1",
      objective: "Operator objective Authorization: Bearer user-owned-secret",
      roles: ["Researcher"],
      mode: "sequential",
      status: "completed",
      startedAt: "2026-07-09T00:00:00.000Z",
      citations: [],
      finalSummary: "Provider used apiKey=get-run-secret",
    };
    const chatDelegate = {
      runChatDelegation: vi.fn(async () => rawResponse),
      getChatDelegationRun: vi.fn(() => rawRun),
      suggestChatDelegation: vi.fn(async () => ({
        suggestion: {
          suggestionId: "suggestion-1",
          sessionId: "sess-1",
          objective: "Operator suggestion Authorization: Bearer suggestion-user-secret",
          roles: ["Planner"],
          mode: "sequential",
          confidence: 0.9,
          reason: "Provider failed with Authorization: Bearer suggestion-reason-secret",
          source: "manual",
          createdAt: "2026-07-09T00:00:00.000Z",
        },
      })),
      acceptChatDelegation: vi.fn(async () => ({ ...rawResponse, runId: "run-accepted" })),
    };
    app = buildApp(chatDelegate);

    const run = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/delegate",
      payload: {
        objective: "Review the launch plan",
        roles: ["Researcher", "QA"],
        mode: "parallel",
        surfaceMode: "cowork",
        providerId: "openai",
        model: "gpt-5.4",
        steps: [{ role: "Researcher", parallelizable: true }],
        permissionProfileId: "profile-parent",
        localOperatorOverrideId: "override-parent",
      },
    });
    expect(run.statusCode).toBe(200);
    expect(run.json()).toMatchObject({
      steps: [{ output: "Authorization: [REDACTED]" }],
      stitchedOutput: "Result https://discord.com/api/webhooks/[REDACTED]/[REDACTED]",
    });
    expect(chatDelegate.runChatDelegation).toHaveBeenCalledWith("sess-1", {
      objective: "Review the launch plan",
      roles: ["Researcher", "QA"],
      mode: "parallel",
      surfaceMode: "chat",
      providerId: "openai",
      model: "gpt-5.4",
      steps: [{ role: "Researcher", parallelizable: true }],
      permissionProfileId: "profile-parent",
      localOperatorOverrideId: "override-parent",
    });

    const fetched = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions/sess-1/delegations/run-1",
    });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.json()).toMatchObject({
      objective: "Operator objective Authorization: Bearer user-owned-secret",
      finalSummary: "Provider used apiKey=[REDACTED]",
    });
    expect(chatDelegate.getChatDelegationRun).toHaveBeenCalledWith("sess-1", "run-1");

    const suggested = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/delegate/suggest",
      payload: { objective: "Plan it", roles: ["Planner"], mode: "sequential" },
    });
    expect(suggested.statusCode).toBe(200);
    expect(suggested.json()).toMatchObject({
      suggestion: {
        objective: "Operator suggestion Authorization: Bearer suggestion-user-secret",
        reason: "Provider failed with Authorization: [REDACTED]",
      },
    });
    expect(chatDelegate.suggestChatDelegation).toHaveBeenCalledWith("sess-1", {
      objective: "Plan it",
      roles: ["Planner"],
      mode: "sequential",
    });

    const accepted = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/delegate/accept",
      payload: {
        suggestionId: "suggestion-1",
        objective: "Run it",
        roles: ["Planner"],
        mode: "sequential",
        steps: [{ stepId: "step-1", role: "Planner", index: 0 }],
        permissionProfileId: "profile-parent",
        localOperatorOverrideId: "override-parent",
        policyRunId: "parent-run-1",
        policyTaskId: "parent-task-1",
      },
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toMatchObject({
      steps: [{ output: "Authorization: [REDACTED]" }],
      stitchedOutput: "Result https://discord.com/api/webhooks/[REDACTED]/[REDACTED]",
    });
    expect(chatDelegate.acceptChatDelegation).toHaveBeenCalledWith("sess-1", {
      suggestionId: "suggestion-1",
      objective: "Run it",
      roles: ["Planner"],
      mode: "sequential",
      steps: [{ stepId: "step-1", role: "Planner", index: 0 }],
      permissionProfileId: "profile-parent",
      localOperatorOverrideId: "override-parent",
      policyRunId: "parent-run-1",
      policyTaskId: "parent-task-1",
    });
    expect(rawResponse.steps[0]?.output).toContain("delegated-step-secret");
    expect(rawRun.finalSummary).toContain("get-run-secret");
  });

  it("rejects policy ids that do not belong to the session before delegating", async () => {
    const chatDelegate = {
      runChatDelegation: vi.fn(),
      runChatDelegationStream: vi.fn(),
      acceptChatDelegation: vi.fn(),
    };
    const assertCallerPolicyScope = vi.fn(async () => {
      throw new ConflictError({ message: "policyRunId foreign-run does not belong to Chat session sess-1." });
    });
    app = buildApp(chatDelegate, { assertCallerPolicyScope });

    for (const [path, payload] of [
      ["delegate", { objective: "Review", roles: ["QA"], policyRunId: "foreign-run" }],
      ["delegate/stream", { objective: "Review", roles: ["QA"], policyRunId: "foreign-run" }],
      [
        "delegate/accept",
        { objective: "Review", roles: ["QA"], policyRunId: "foreign-run", policyTaskId: "foreign-task" },
      ],
    ] as const) {
      const response = await app.inject({ method: "POST", url: `/api/v1/chat/sessions/sess-1/${path}`, payload });
      expect(response.statusCode, path).toBe(409);
      expect(response.json()).toMatchObject({
        error: "policyRunId foreign-run does not belong to Chat session sess-1.",
        code: "STATE_CONFLICT",
      });
    }

    expect(assertCallerPolicyScope).toHaveBeenCalledTimes(3);
    expect(assertCallerPolicyScope).toHaveBeenNthCalledWith(1, "sess-1", { policyRunId: "foreign-run" });
    expect(assertCallerPolicyScope).toHaveBeenNthCalledWith(3, "sess-1", {
      policyRunId: "foreign-run",
      policyTaskId: "foreign-task",
    });
    expect(chatDelegate.runChatDelegation).not.toHaveBeenCalled();
    expect(chatDelegate.runChatDelegationStream).not.toHaveBeenCalled();
    expect(chatDelegate.acceptChatDelegation).not.toHaveBeenCalled();
  });

  it("does not look up the policy scope of a delegation without policy ids", async () => {
    const assertCallerPolicyScope = vi.fn();
    const runChatDelegation = vi.fn(async () => ({
      runId: "run-1",
      taskId: "task-1",
      status: "completed",
      steps: [],
      stitchedOutput: "done",
      citations: [],
    }));
    app = buildApp({ runChatDelegation }, { assertCallerPolicyScope });

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/delegate",
      payload: { objective: "Review", roles: ["QA"] },
    });

    expect(response.statusCode).toBe(200);
    expect(assertCallerPolicyScope).not.toHaveBeenCalled();
    expect(runChatDelegation).toHaveBeenCalledTimes(1);
  });

  it("keeps Explorer SSE observation detached from durable cancellation authority", async () => {
    const runChatDelegationStream = vi.fn(async function* () {
      yield {
        type: "done",
        result: {
          runId: "explorer-run",
          taskId: "task-1",
          status: "completed",
          steps: [],
          stitchedOutput: "done",
          citations: [],
        },
      };
    });
    app = buildApp({ runChatDelegationStream });

    const explorer = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/delegate/stream",
      payload: {
        objective: "Inspect the workspace",
        roles: ["Workspace explorer"],
        executionProfile: "read_only_explorer",
        policyRunId: "durable-parent",
      },
    });
    expect(explorer.statusCode).toBe(200);
    expect(runChatDelegationStream.mock.calls[0]?.[2]).toEqual({});

    const standard = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions/sess-1/delegate/stream",
      payload: { objective: "Delegate normally", roles: ["QA"] },
    });
    expect(standard.statusCode).toBe(200);
    expect(runChatDelegationStream.mock.calls[1]?.[2]?.abortSignal).toBeInstanceOf(AbortSignal);
  });

  it("marks a streamed refusal only when no helper had started", async () => {
    const conflict = () => new ConflictError({ message: "The specialist changed." });
    const status = { type: "status", runId: "run-1", message: "started" };
    app = buildApp({
      runChatDelegationStream: vi
        .fn()
        // eslint-disable-next-line require-yield
        .mockImplementationOnce(async function* () {
          throw conflict();
        })
        .mockImplementationOnce(async function* () {
          yield status;
          throw conflict();
        })
        // eslint-disable-next-line require-yield
        .mockImplementationOnce(async function* () {
          throw new Error("storage failed");
        }),
    });
    const bodies: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/chat/sessions/sess-1/delegate/stream",
        payload: { objective: "Check it", roles: ["qa"] },
      });
      bodies.push(response.body);
    }
    expect(bodies.every((body) => body.includes('"type":"error"'))).toBe(true);
    expect(bodies.map((body) => body.includes('"refusedStatus":409'))).toEqual([true, false, false]);
    expect(bodies[2]).not.toContain("refusedStatus");
  });

  it("maps validation, service, not-found, and Goat errors to the public route contract", async () => {
    const chatDelegate = {
      runChatDelegation: vi
        .fn()
        .mockRejectedValueOnce(new ValidationError({ field: "steps", message: "delegation steps contain a cycle" }))
        .mockRejectedValueOnce(new ConflictError({ message: "Durable parent run-1 has a different persisted plan." }))
        .mockRejectedValueOnce(new NotFoundError({ entity: "Session", id: "sess-1" }))
        .mockRejectedValueOnce(new Error("delegation failed; Authorization: Bearer delegate-secret")),
      getChatDelegationRun: vi
        .fn()
        .mockImplementationOnce(() => {
          throw new Error("run not found");
        })
        .mockImplementationOnce(() => {
          throw new PolicyViolationError({ message: "delegation forbidden" });
        }),
      suggestChatDelegation: vi
        .fn()
        .mockRejectedValueOnce(
          new ValidationError({ code: "FIELD_REQUIRED", field: "objective", message: "No objective" }),
        )
        .mockRejectedValueOnce(new Error("suggest failed")),
      acceptChatDelegation: vi
        .fn()
        .mockRejectedValueOnce(new ValidationError({ field: "roles", message: "at least one role is required" }))
        .mockRejectedValueOnce(new Error("accept failed")),
    };
    app = buildApp(chatDelegate);
    const post = async (url: string, payload: Record<string, unknown>) =>
      await app!.inject({ method: "POST", url: `/api/v1/chat/sessions/sess-1${url}`, payload });
    const run = { objective: "run", roles: ["QA"] };

    await expect(post("/delegate", { roles: [] })).resolves.toMatchObject({ statusCode: 400 });
    expect(chatDelegate.runChatDelegation).not.toHaveBeenCalled();
    // Typed service errors keep their status and message.
    const invalid = await post("/delegate", run);
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toEqual({
      error: "delegation steps contain a cycle",
      code: "FIELD_INVALID",
      details: { field: "steps" },
    });
    const conflict = await post("/delegate", run);
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ error: "Durable parent run-1 has a different persisted plan." });
    await expect(post("/delegate", run)).resolves.toMatchObject({ statusCode: 404 });
    // Anything else is an internal failure: a generic 500 that echoes nothing.
    const internal = await post("/delegate", run);
    expect(internal.statusCode).toBe(500);
    expect(internal.json()).toEqual({ error: "Internal server error" });
    expect(internal.body).not.toContain("delegate-secret");

    await expect(
      app.inject({ method: "GET", url: "/api/v1/chat/sessions/sess-1/delegations/run-missing" }),
    ).resolves.toMatchObject({ statusCode: 404 });
    await expect(
      app.inject({ method: "GET", url: "/api/v1/chat/sessions/sess-1/delegations/run-forbidden" }),
    ).resolves.toMatchObject({ statusCode: 403 });

    const noObjective = await post("/delegate/suggest", {});
    expect(noObjective.statusCode).toBe(400);
    expect(noObjective.json()).toMatchObject({ error: "No objective", code: "FIELD_REQUIRED" });
    const suggestFailure = await post("/delegate/suggest", { objective: "suggest", roles: ["QA"] });
    expect(suggestFailure.statusCode).toBe(500);
    expect(suggestFailure.json()).toEqual({ error: "Internal server error" });

    const accept = { objective: "accept", roles: ["QA"] };
    await expect(post("/delegate/accept", accept)).resolves.toMatchObject({ statusCode: 400 });
    const acceptFailure = await post("/delegate/accept", accept);
    expect(acceptFailure.statusCode).toBe(500);
    expect(acceptFailure.json()).toEqual({ error: "Internal server error" });
  });

  it.each([
    [
      "Windows",
      "Explorer failed below F:\\private\\operator\\workspace\\secret.txt",
      "Explorer failed below [outside-workspace-path] Authorization: [REDACTED]",
    ],
    [
      "POSIX",
      "Explorer failed below /home/operator/private/workspace/secret.txt",
      "Explorer failed below [outside-workspace-path]; Authorization: [REDACTED]",
    ],
  ])("contains %s host paths and secrets in direct explorer errors", async (_platform, serviceMessage, safeMessage) => {
    const chatDelegate = {
      runChatDelegation: vi
        .fn()
        .mockRejectedValueOnce(
          new ValidationError({ message: `${serviceMessage}; Authorization: Bearer explorer-secret` }),
        )
        .mockRejectedValueOnce(new Error(`${serviceMessage}; Authorization: Bearer explorer-secret`)),
    };
    app = buildApp(chatDelegate);
    const explore = async () =>
      await app!.inject({
        method: "POST",
        url: "/api/v1/chat/sessions/sess-1/delegate",
        payload: {
          objective: "Inspect the workspace",
          roles: ["Workspace explorer"],
          mode: "sequential",
          executionProfile: "read_only_explorer",
          policyRunId: "durable-parent",
        },
      });

    const rejected = await explore();
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json()).toEqual({ error: safeMessage, code: "FIELD_INVALID" });
    const failed = await explore();
    expect(failed.statusCode).toBe(500);
    expect(failed.json()).toEqual({ error: "Internal server error" });
    for (const response of [rejected, failed]) {
      expect(response.body).not.toContain("operator");
      expect(response.body).not.toContain("explorer-secret");
    }
  });

  it("lists server-owned scope candidates and accepts only opaque candidate ids", async () => {
    const candidateId = "a".repeat(64);
    const chatDelegate = {
      listChatDelegatedScopeCandidates: vi.fn(async () => ({
        runId: "run-1",
        stepId: "step-1",
        scopeHash: "b".repeat(64),
        candidates: [{ candidateId, label: "docs", scopeHash: "b".repeat(64) }],
      })),
      requestChatDelegatedScopeExpansion: vi.fn(async () => ({
        runId: "run-1",
        stepId: "step-1",
        approvalId: "approval-1",
        waitingForApproval: true,
      })),
    };
    app = buildApp(chatDelegate);
    const base = "/api/v1/chat/sessions/sess-1/delegations/run-1/steps/step-1";

    const listed = await app.inject({ method: "GET", url: `${base}/scope-candidates` });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toMatchObject({ candidates: [{ candidateId, label: "docs" }] });
    expect(chatDelegate.listChatDelegatedScopeCandidates).toHaveBeenCalledWith({
      sessionId: "sess-1",
      runId: "run-1",
      stepId: "step-1",
    });

    const rawPath = await app.inject({
      method: "POST",
      url: `${base}/scope-expansion`,
      payload: { path: "C:\\private", candidateIds: [candidateId] },
    });
    expect(rawPath.statusCode).toBe(400);
    expect(chatDelegate.requestChatDelegatedScopeExpansion).not.toHaveBeenCalled();

    const requested = await app.inject({
      method: "POST",
      url: `${base}/scope-expansion`,
      payload: { candidateIds: [candidateId] },
    });
    expect(requested.statusCode).toBe(200);
    expect(requested.json()).toMatchObject({ approvalId: "approval-1", waitingForApproval: true });
    expect(chatDelegate.requestChatDelegatedScopeExpansion).toHaveBeenCalledWith({
      sessionId: "sess-1",
      runId: "run-1",
      stepId: "step-1",
      candidateIds: [candidateId],
    });
  });

  it.each([
    [
      "candidate list",
      "Windows",
      "GET",
      "/scope-candidates",
      undefined,
      "Unable to inspect F:\\private\\operator\\workspace; Authorization: Bearer scope-secret",
      "Unable to inspect [outside-workspace-path] Authorization: [REDACTED]",
    ],
    [
      "candidate list",
      "POSIX",
      "GET",
      "/scope-candidates",
      undefined,
      "Unable to inspect /home/operator/private/workspace; Authorization: Bearer scope-secret",
      "Unable to inspect [outside-workspace-path]; Authorization: [REDACTED]",
    ],
    [
      "expansion",
      "Windows",
      "POST",
      "/scope-expansion",
      { candidateIds: ["a".repeat(64)] },
      "Unable to expand F:\\private\\operator\\workspace; Authorization: Bearer scope-secret",
      "Unable to expand [outside-workspace-path] Authorization: [REDACTED]",
    ],
    [
      "expansion",
      "POSIX",
      "POST",
      "/scope-expansion",
      { candidateIds: ["a".repeat(64)] },
      "Unable to expand /home/operator/private/workspace; Authorization: Bearer scope-secret",
      "Unable to expand [outside-workspace-path]; Authorization: [REDACTED]",
    ],
  ])(
    "contains %s %s host paths and secrets in public scope errors",
    async (_route, _platform, method, suffix, payload, serviceMessage, safeMessage) => {
      const reject = vi.fn(async () => {
        throw new Error(serviceMessage);
      });
      app = buildApp({
        listChatDelegatedScopeCandidates: reject,
        requestChatDelegatedScopeExpansion: reject,
      });

      const response = await app.inject({
        method,
        url: `/api/v1/chat/sessions/sess-1/delegations/run-1/steps/step-1${suffix}`,
        ...(payload ? { payload } : {}),
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: safeMessage });
      expect(response.body).not.toContain("operator");
      expect(response.body).not.toContain("scope-secret");
    },
  );

  it("returns the latest persisted workspace explorer report for reload recovery", async () => {
    const getLatestChatWorkspaceExplorer = vi.fn(async () => ({
      item: {
        run: {
          runId: "explorer-run",
          parentRunId: "durable-parent",
          sessionId: "sess-1",
          taskId: "task-1",
          objective: "Find the owner",
          roles: ["workspace-explorer"],
          mode: "sequential",
          status: "completed",
          workflowTemplate: "read_only_workspace_explorer",
          stitchedOutput: "Gateway owns it.",
          citations: [],
          startedAt: "2026-08-12T00:00:00.000Z",
        },
        steps: [
          {
            stepId: "step-1",
            runId: "explorer-run",
            role: "workspace-explorer",
            status: "completed",
            index: 0,
            startedAt: "2026-08-12T00:00:00.000Z",
            scopeControl: {
              rootPath: "F:\\code\\personal-ai",
              requestedPaths: ["apps/gateway"],
              resolvedPaths: ["F:\\code\\personal-ai\\apps\\gateway"],
              approvedPaths: ["apps/gateway"],
              scopeHash: "scope-hash",
              dispatchGeneration: 1,
            },
          },
        ],
        explorer: {
          profile: "read_only_explorer",
          answer: "Gateway owns it.",
          evidenceReferences: ["apps/gateway/src/services/gateway-service.ts"],
          searchedScope: {
            kind: "server_owned_delegated_scope",
            approvedPaths: ["apps/gateway"],
            scopeHashes: ["scope-hash"],
          },
          partialResult: false,
          gaps: [],
        },
      },
    }));
    app = buildApp({ getLatestChatWorkspaceExplorer });

    const response = await app.inject({
      method: "GET",
      url: "/api/v1/chat/sessions/sess-1/delegations/latest-explorer",
    });

    expect(response.statusCode).toBe(200);
    expect(getLatestChatWorkspaceExplorer).toHaveBeenCalledWith("sess-1");
    expect(response.json()).toMatchObject({
      item: {
        run: { runId: "explorer-run", parentRunId: "durable-parent" },
        explorer: { answer: "Gateway owns it." },
        steps: [{ scopeControl: { approvedPaths: ["apps/gateway"], scopeHash: "scope-hash" } }],
      },
    });
    expect(response.body).not.toContain("rootPath");
    expect(response.body).not.toContain("resolvedPaths");
    expect(response.body).not.toContain("F:\\\\code");
  });

  it.each([
    ["latest explorer", "/api/v1/chat/sessions/sess-1/delegations/latest-explorer", "getLatestChatWorkspaceExplorer"],
    ["delegation detail", "/api/v1/chat/sessions/sess-1/delegations/explorer-run", "getChatDelegationRun"],
  ])("projects %s recovery errors without host paths or secrets", async (_label, url, method) => {
    const reject = vi.fn(async () => {
      throw new Error("ENOENT at F:\\private\\operator\\repo; Authorization: Bearer explorer-secret");
    });
    app = buildApp({ [method]: reject });

    const response = await app.inject({ method: "GET", url });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: "ENOENT at [outside-workspace-path] Authorization: [REDACTED]",
    });
    expect(response.body).not.toContain("operator");
    expect(response.body).not.toContain("explorer-secret");
  });
});

function buildApp(
  chatDelegate: Record<string, unknown>,
  chatSupport: Record<string, unknown> = { assertCallerPolicyScope: vi.fn(async () => undefined) },
): FastifyInstance {
  const next = Fastify();
  next.decorate("services", { chatDelegate, chatSupport } as never);
  registerChatDelegateRoutes(next);
  return next;
}
