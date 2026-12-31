import { describe, expect, it, vi } from "vitest";
import type { ToolInvokeRequest } from "@goatcitadel/contracts";
import { createGoalCheckMarker } from "@goatcitadel/policy-engine";
import type { StoredChatGoalRun } from "@goatcitadel/storage";
import { createChatGoalRunDeps, type ChatGoalRunGateway } from "./chat-goal-run-runtime.js";

vi.mock("@goatcitadel/policy-engine", async (load) => {
  const actual = await load<typeof import("@goatcitadel/policy-engine")>();
  return { ...actual, createGoalCheckMarker: vi.fn(actual.createGoalCheckMarker) };
});

const run = {
  goalId: "goal-1",
  sessionId: "chat-1",
  workspaceId: "default",
  checkCommand: "pnpm test",
  checkFolder: "C:/work/project",
  stepsUsed: 2,
  actorId: "op-1",
  actorSource: "token",
} as StoredChatGoalRun;

function setup() {
  const invokeTool = vi.fn(
    async (_request: ToolInvokeRequest, _options?: object): Promise<Record<string, unknown>> => ({
      outcome: "executed",
      policyReason: "",
      result: { exitCode: 1, stdout: "3 failed", stderr: "boom" },
    }),
  );
  const access = { allowed: true, requiresApproval: false, reasonCodes: [] as string[] };
  const chat = {
    origin: "operator",
    kind: "dm",
    transport: undefined as string | undefined,
    parents: new Map(),
    agentId: undefined as string | undefined,
  };
  const flags: Record<string, boolean> = { durableKernelV1Enabled: true, shellCommandsInChatEnabled: true };
  const send = vi.fn(
    async (_session: string, _input: Record<string, unknown>, _options: Record<string, unknown>) => ({}),
  );
  const host = { admitted: true };
  const gateway = {
    config: {
      rootDir: "C:/app",
      assistant: { workspaceDir: "workspace", durable: { enabled: true, executionEnabled: true } },
    },
    storage: {
      chatSessionPrefs: { get: async () => ({ agentId: chat.agentId }) },
      agentProfiles: { find: async () => undefined },
      chatSessionMeta: {
        get: async () => ({ workspaceId: "default", origin: chat.origin, lifecycleStatus: "active" }),
      },
      sessions: {
        listBySessionIds: async (ids: string[]) => new Map(ids.map((id) => [id, { kind: chat.kind }])),
      },
      modelUsageEvents: {
        list: async (query: { sessionId: string; turnId?: string }) => ({
          items:
            query.sessionId !== "chat-1"
              ? [{ costUsd: 0.25 }]
              : query.turnId === "turn-1"
                ? [{ costUsd: 1 }, { costUsd: 0.5 }]
                : query.turnId
                  ? []
                  : [{ costUsd: 9 }],
        }),
      },
      chatDelegationRuns: {
        listRecent: async (query: { sessionId: string; parentRunId: string }) =>
          query.sessionId === "chat-1" && query.parentRunId === "run-1" ? [{ runId: "helpers" }] : [],
      },
      chatSessionBindings: { get: async () => (chat.transport ? { transport: chat.transport } : undefined) },
      chatDelegationSteps: {
        listParentsByChildSessionIds: async () => chat.parents,
        listByRun: async () => [{ childSessionId: "helper-1" }, { childSessionId: "helper-2" }, {}],
      },
      sessionMutationAdmissions: { listActive: async () => [] },
      chatToolRuns: {
        listByTurnIds: async (ids: string[]) =>
          new Map(
            ids.map((id) => [id, id === "turn-1" ? [{ toolName: "x", status: "executed", result: { a: 1 } }] : []]),
          ),
      },
      chatTurnTraces: {
        listLineageFrom: async (_session: string, turnId: string) => [{ turnId }],
        getByTurnIds: async () =>
          new Map([
            [
              "turn-1",
              {
                sessionId: "chat-1",
                status: "completed",
                assistantMessageId: "a-1",
                durable: { runId: "run-1" },
              },
            ],
          ]),
      },
      chatMessages: { get: async () => ({ content: "Goal met." }) },
    },
    readFeatureFlags: async () => flags,
    inspectToolAccess: vi.fn(async (_request: ToolInvokeRequest, _options?: object) => access),
    toolInvocationCoordinator: { invokeTool },
    chatTurnRuntime: { agentSendChatMessage: send },
    runSharedHostCronWork: async (_label: string, work: () => Promise<void>) => {
      if (host.admitted) await work();
    },
  };
  return {
    deps: createChatGoalRunDeps(gateway as unknown as ChatGoalRunGateway),
    gateway,
    invokeTool,
    access,
    chat,
    flags,
    send,
    host,
  };
}

describe("chat goal run runtime", () => {
  it("runs exactly the stored command, in the stored folder, with a marker for those arguments", async () => {
    const t = setup();
    const signal = new AbortController().signal;
    expect(await t.deps.runCheck(run, signal)).toEqual({ kind: "ran", exitCode: 1, output: "3 failed\nboom" });
    const [request, options] = t.invokeTool.mock.calls[0]!;
    expect(request).toMatchObject({
      toolName: "shell.exec",
      sessionId: "chat-1",
      args: { command: "pnpm test", cwd: "C:/work/project" },
      policyContext: { operatorId: "op-1", authActorId: "op-1", authActorSource: "token" },
      signal,
    });
    expect(options).toHaveProperty("goalCheck.goalId", "goal-1");
    expect(vi.mocked(createGoalCheckMarker).mock.lastCall?.[0].args).toEqual(request.args);
  });

  it("runs no check in a chat whose agent can't be used", async () => {
    const t = setup();
    t.chat.agentId = "deleted";
    expect(await t.deps.runCheck(run, new AbortController().signal)).toMatchObject({
      kind: "blocked",
      detail: expect.stringContaining("no longer exists"),
    });
    expect(t.invokeTool).not.toHaveBeenCalled();
  });

  it("asks policy first, so a refused command leaves no approval behind", async () => {
    const t = setup();
    t.access.requiresApproval = true;
    expect(await t.deps.runCheck(run, new AbortController().signal)).toMatchObject({ kind: "blocked" });
    expect(t.invokeTool).not.toHaveBeenCalled();
    expect(await t.deps.inspectCheck({ ...run, checkCommand: "pnpm test", checkFolder: "C:/work" })).toMatch(
      /approval/u,
    );
  });

  it("reports a check that policy blocked at the last moment, or that could not start", async () => {
    const t = setup();
    t.invokeTool.mockResolvedValueOnce({ outcome: "blocked", policyReason: "A Ward blocks it." });
    expect(await t.deps.runCheck(run, new AbortController().signal)).toEqual({
      kind: "blocked",
      detail: "A Ward blocks it.",
    });
    t.invokeTool.mockRejectedValueOnce(new Error("no such folder"));
    expect(await t.deps.runCheck(run, new AbortController().signal)).toEqual({
      kind: "blocked",
      detail: "no such folder",
    });
  });

  it("waits while the Gateway holds background work", async () => {
    const t = setup();
    t.host.admitted = false;
    expect(await t.deps.runCheck(run, new AbortController().signal)).toEqual({ kind: "later" });
  });

  it("only works in a chat the operator started", async () => {
    const t = setup();
    expect(await t.deps.readChat("chat-1")).toEqual({ workspaceId: "default", eligible: true });
    t.chat.transport = "integration";
    expect(await t.deps.readChat("chat-1")).toMatchObject({ eligible: false });
    t.chat.transport = undefined;
    t.chat.origin = "system";
    expect(await t.deps.readChat("chat-1")).toMatchObject({ eligible: false });
    t.chat.origin = "operator";
    t.chat.kind = "group";
    expect(await t.deps.readChat("chat-1")).toMatchObject({ eligible: false });
    t.chat.kind = "dm";
    t.chat.parents = new Map([["chat-1", {}]]);
    expect(await t.deps.readChat("chat-1")).toMatchObject({ eligible: false });
  });

  it("refuses to check once the chat no longer qualifies", async () => {
    const t = setup();
    t.chat.transport = "integration";
    expect(await t.deps.runCheck(run, new AbortController().signal)).toMatchObject({ kind: "blocked" });
    expect(t.invokeTool).not.toHaveBeenCalled();
  });

  it("sends a step as a saved chat turn with fixed ids and no approval authority", async () => {
    const t = setup();
    await t.deps.sendStep(run, "turn-1", "Step 2");
    const [sessionId, input, options] = t.send.mock.calls[0]!;
    expect(sessionId).toBe("chat-1");
    expect(input).toMatchObject({ content: "Step 2", mode: "chat", normalizationProfile: "live", operatorId: "op-1" });
    expect(options).toEqual({
      turnIdentity: {
        turnId: "turn-1",
        userMessageId: "goal-step-turn-1",
        assistantMessageId: "assistant-goal-step-turn-1",
      },
    });
  });

  it("reads the step's state and answer", async () => {
    const t = setup();
    expect(await t.deps.readStep("chat-1", "turn-1")).toEqual({ status: "completed", answer: "Goal met." });
    expect(await t.deps.readStep("other-chat", "turn-1")).toBeUndefined();
  });

  it("prices a step from its own turn and the helpers it started, not from the rest of the chat", async () => {
    const t = setup();
    expect(await t.deps.readReplyUseUsd("chat-1", "turn-1")).toBeCloseTo(2);
    expect(await t.deps.readReplyUseUsd("chat-1", "other-turn")).toBe(0);
  });

  it("compares a reply with the goal's earlier ones", async () => {
    const t = setup();
    expect(await t.deps.broughtSomethingNew({ ...run, createdAt: "2026-12-24T10:00:00.000Z" }, "turn-1")).toBe(true);
    expect(await t.deps.broughtSomethingNew({ ...run, createdAt: "2026-12-24T10:00:00.000Z" }, "turn-0")).toBe(false);
  });

  it("reports what is switched on", async () => {
    const t = setup();
    expect(await t.deps.readiness()).toEqual({ savedTurns: true, checks: true, paused: false });
    t.flags.autonomyV1Disabled = true;
    t.flags.shellCommandsInChatEnabled = false;
    expect(await t.deps.readiness()).toEqual({ savedTurns: true, checks: false, paused: true });
  });
});
