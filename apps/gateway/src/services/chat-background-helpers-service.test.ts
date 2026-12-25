import type { ChatDelegationStepRecord, ChatFanoutInvocationRecord, ChatMessageRecord } from "@goatcitadel/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  ChatBackgroundHelpersService,
  type ChatBackgroundHelpersDependencies,
} from "./chat-background-helpers-service.js";

const AT = "2026-12-24T10:00:00.000Z";
const ID = "chat-fanout-abc123";

function step(index: number, patch: Partial<ChatDelegationStepRecord> = {}): ChatDelegationStepRecord {
  return {
    index,
    status: "completed",
    output: `Findings ${index}`,
    durableRunId: `run-${index}`,
    childTurnId: `turn-${index}`,
    startedAt: AT,
    ...patch,
  } as ChatDelegationStepRecord;
}

function setup(
  options: {
    parent?: string;
    invocation?: Partial<ChatFanoutInvocationRecord>;
    steps?: ChatDelegationStepRecord[];
    session?: { lifecycleStatus: string } | null;
    undone?: boolean;
    busy?: boolean;
    trace?: string;
    tools?: { toolName: string; status: string }[];
  } = {},
) {
  let invocation = {
    invocationId: ID,
    sessionId: "session-1",
    workspaceId: "default",
    parentRunId: "parent-run",
    delegationRunId: "delegation-1",
    status: "completed",
    childCount: 2,
    subtasks: [
      { label: "Vendor A", objective: "a" },
      { label: "Vendor B", objective: "b" },
    ],
    createdAt: AT,
    background: {},
    ...options.invocation,
  } as unknown as ChatFanoutInvocationRecord;
  const posted: ChatMessageRecord[] = [];
  const state = {
    busy: options.busy ?? false,
    parent: options.parent ?? "completed",
    sessionAtPost: { lifecycleStatus: "active" } as { lifecycleStatus: string } | undefined,
    undone: options.undone ?? false,
    undoneBeforePost: false,
  };
  const enqueue = vi.fn(async () => undefined);
  const deliver = vi.fn(async (_id: string, at: string) => {
    if (invocation.background?.deliveredAt) return false;
    invocation = { ...invocation, background: { deliveredAt: at } };
    return true;
  });
  const fanout = {
    settleBackground: vi.fn(async () => invocation),
    cancel: vi.fn(async () => invocation),
  };
  const cancelRun = vi.fn(async () => undefined);
  const publishThreadUpdated = vi.fn(async () => undefined);
  const storage = {
    chatFanoutInvocations: {
      get: async () => invocation,
      listUndeliveredBackground: async () => (invocation.background?.deliveredAt ? [] : [invocation]),
      listBackgroundBySession: async () => [invocation],
      markBackgroundDelivered: deliver,
    },
    chatDelegationSteps: { listByRun: async () => options.steps ?? [step(0), step(1)] },
    chatMessages: { upsert: async (message: ChatMessageRecord) => void posted.push(message) },
    chatSessionMeta: {
      get: async () => (options.session === null ? undefined : (options.session ?? { lifecycleStatus: "active" })),
      getForUpdate: async () => {
        // The lock is granted once an undo that held it has finished.
        state.undone ||= state.undoneBeforePost;
        return state.sessionAtPost;
      },
    },
    chatToolRuns: { listByTurn: async () => options.tools ?? [] },
    chatTurnTraces: {
      get: async () => ({ status: options.trace ?? "running" }),
      getByTurnIds: async (ids: string[]) => new Map(state.undone ? [] : ids.map((id) => [id, {}])),
    },
    sessions: { getBySessionId: async () => ({ sessionKey: "key-1" }) },
    transcriptOutbox: { enqueue },
    durableRuns: {
      getRun: async (runId: string) => ({
        runId,
        status: runId === "parent-run" ? state.parent : "running",
        payload: { turnId: "turn-parent" },
      }),
    },
    sessionMutationAdmissions: { listActive: async () => (state.busy ? [{}] : []) },
    runImmediateTransaction: async (work: () => Promise<unknown>) => await work(),
  };
  const service = new ChatBackgroundHelpersService({
    storage: storage as unknown as ChatBackgroundHelpersDependencies["storage"],
    fanout: fanout as unknown as ChatBackgroundHelpersDependencies["fanout"],
    cancelRun,
    publishThreadUpdated,
    now: () => AT,
  });
  return { service, posted, enqueue, state, deliver, fanout, cancelRun, publishThreadUpdated };
}

describe("ChatBackgroundHelpersService delivery", () => {
  it("posts the findings once however often it is asked", async () => {
    const { service, posted, publishThreadUpdated } = setup();
    await service.settle(ID);
    await service.settle(ID);
    await service.sweep();
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({
      messageId: `helpers:turn-parent:${ID}`,
      role: "assistant",
      sourceAuthority: "agent_proposed",
      content: "**Helpers finished · 2 of 2**\n\n**Vendor A**\n\nFindings 0\n\n**Vendor B**\n\nFindings 1",
    });
    expect(publishThreadUpdated).toHaveBeenCalledTimes(1);
  });

  it("lets the person's own message go first", async () => {
    const { service, posted, state, deliver } = setup({ busy: true });
    await service.sweep();
    expect(posted).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
    state.busy = false;
    await service.sweep();
    expect(posted).toHaveLength(1);
  });

  it("posts nothing when the turn is undone just before the findings are saved", async () => {
    const { service, posted, enqueue, state, deliver, publishThreadUpdated } = setup();
    state.undoneBeforePost = true;
    await service.settle(ID);
    expect(posted).toEqual([]);
    expect(enqueue).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    await service.sweep();
    expect(posted).toEqual([]);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(publishThreadUpdated).not.toHaveBeenCalled();
  });

  it("waits for the turn that started the helpers", async () => {
    const { service, posted, state } = setup({ parent: "running" });
    await service.settle(ID);
    expect(posted).toEqual([]);
    state.parent = "completed";
    await service.settle(ID);
    expect(posted).toHaveLength(1);
  });

  it("records the message in the chat's transcript with it", async () => {
    const { service, enqueue } = setup();
    await service.settle(ID);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        eventId: `helpers:turn-parent:${ID}`,
        sessionKey: "key-1",
        sourceAuthority: "agent_proposed",
      }),
      AT,
    );
  });

  it.each([[undefined], [{ lifecycleStatus: "archived" }]])(
    "writes nothing when the chat is deleted or archived just before the post (%j)",
    async (sessionAtPost) => {
      const { service, posted, deliver, state } = setup();
      state.sessionAtPost = sessionAtPost;
      await service.settle(ID);
      expect(posted).toEqual([]);
      expect(deliver).not.toHaveBeenCalled();
    },
  );

  it("stops the helpers of a turn that was undone and frees the chat for new ones", async () => {
    const working = setup({ undone: true, invocation: { status: "waiting" } });
    await working.service.settle(ID);
    expect(working.fanout.cancel).toHaveBeenCalledWith(ID, "chat_or_turn_removed");
    const ended = setup({ undone: true });
    await ended.service.settle(ID);
    expect(ended.posted).toEqual([]);
    expect(ended.deliver).toHaveBeenCalledTimes(1);
  });

  it("stops the helpers of an archived chat and holds their findings", async () => {
    const working = setup({ session: { lifecycleStatus: "archived" }, invocation: { status: "waiting" } });
    await working.service.settle(ID);
    expect(working.fanout.cancel).toHaveBeenCalledWith(ID, "chat_archived");
    const { service, posted, deliver } = setup({ session: { lifecycleStatus: "archived" } });
    await service.settle(ID);
    expect(posted).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
  });

  it.each(["completed", "running"])("finishes a stop that missed a helper while the turn is %s", async (parent) => {
    const stopping = setup({ parent, invocation: { status: "waiting", terminalReason: "operator_stop" } });
    await stopping.service.sweep();
    expect(stopping.fanout.cancel).toHaveBeenCalledExactlyOnceWith(ID, "operator_stop");
    expect(stopping.fanout.settleBackground).not.toHaveBeenCalled();
    const working = setup({ parent, invocation: { status: "waiting" } });
    await working.service.sweep();
    expect(working.fanout.cancel).not.toHaveBeenCalled();
  });

  it("never writes into a chat that was deleted, and stops its helpers", async () => {
    const running = setup({ session: null, invocation: { status: "waiting" } });
    await running.service.settle(ID);
    expect(running.fanout.cancel).toHaveBeenCalledWith(ID, "chat_or_turn_removed");
    const ended = setup({ session: null });
    await ended.service.settle(ID);
    expect(ended.posted).toEqual([]);
    expect(ended.deliver).toHaveBeenCalledTimes(1);
  });

  it.each(["failed", "dead_lettered", "cancelled"])("stops helpers whose starting turn is %s", async (parent) => {
    const { service, fanout } = setup({ parent, invocation: { status: "waiting" } });
    await service.settle(ID);
    expect(fanout.cancel).toHaveBeenCalledWith(ID, `parent_${parent}`);
  });

  it("says nothing after the person cancelled the starting turn", async () => {
    const { service, posted, deliver } = setup({ parent: "cancelled", invocation: { status: "cancelled" } });
    await service.settle(ID);
    expect(posted).toEqual([]);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("closes a group whose helpers never ran without a message", async () => {
    const { service, posted, deliver } = setup({
      invocation: { status: "blocked" },
      steps: [step(0, { status: "failed", durableRunId: undefined })],
    });
    await service.settle(ID);
    expect(posted).toEqual([]);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("says plainly which helper failed, stopped or wrote nothing", async () => {
    const { service, posted } = setup({
      invocation: {
        status: "partial",
        childCount: 3,
        subtasks: [
          { label: "A", objective: "a" },
          { label: "B", objective: "b" },
          { label: "C", objective: "c" },
        ],
      } as Partial<ChatFanoutInvocationRecord>,
      steps: [
        step(0, { output: " " }),
        step(1, { status: "failed", error: "No access" }),
        step(2, { status: "cancelled" }),
      ],
    });
    await service.settle(ID);
    expect(posted[0]!.content).toBe(
      "**Helpers finished · 1 of 3**\n\n**A**\n\nFinished without writing anything.\n\n**B**\n\nFailed: No access\n\n**C**\n\nStopped before it finished.",
    );
  });

  it("closes a code block a helper left open", async () => {
    const { service, posted } = setup({
      steps: [step(0, { output: "~~~~js\na\n~~~\n```" }), step(1, { output: "```\nb\n```" })],
    });
    await service.settle(ID);
    expect(posted[0]!.content).toContain("```\n~~~~\n\n**Vendor B**");
    expect(posted[0]!.content.endsWith("```\nb\n```")).toBe(true);
  });

  it("says stopped when every helper was stopped on its own", async () => {
    const { service, posted } = setup({
      invocation: { status: "failed" },
      steps: [step(0, { status: "cancelled" }), step(1, { status: "cancelled" })],
    });
    await service.settle(ID);
    expect(posted[0]!.content).toContain("Helpers stopped · 0 of 2");
  });

  it("closes a code block that shortening cut open", async () => {
    const { service, posted } = setup({ steps: [step(0, { output: "```\n" + "x".repeat(9_000) }), step(1)] });
    await service.settle(ID);
    expect(posted[0]!.content).toContain("x\n```\n\n_Shortened.");
    expect(posted[0]!.content).toContain("Findings 1");
  });

  it("settles the other groups when one fails, and reports the failure", async () => {
    const { service, fanout } = setup();
    fanout.settleBackground.mockRejectedValueOnce(new Error("broken"));
    await expect(service.sweep()).rejects.toThrow("Some background helpers could not be settled.");
  });
});

describe("ChatBackgroundHelpersService card", () => {
  const waiting = { status: "waiting" } as Partial<ChatFanoutInvocationRecord>;

  it("shows what each helper is doing", async () => {
    const { service } = setup({
      invocation: waiting,
      steps: [step(0, { status: "running" }), step(1)],
      tools: [
        { toolName: "browser.navigate", status: "executed" },
        { toolName: "http.get", status: "executed" },
        { toolName: "http.get", status: "failed" },
        { toolName: "fs.list", status: "executed" },
      ],
    });
    expect((await service.list("session-1")).group?.helpers).toEqual([
      { index: 0, label: "Vendor A", startedAt: AT, runId: "run-0", status: "working", pagesRead: 2 },
      { index: 1, label: "Vendor B", startedAt: AT, runId: "run-1", status: "done" },
    ]);
  });

  it("says when a helper waits for an approval", async () => {
    const { service } = setup({
      invocation: waiting,
      steps: [step(0, { status: "running" }), step(1)],
      trace: "waiting_for_approval",
    });
    expect((await service.list("session-1")).group?.helpers[0]?.status).toBe("needs_approval");
  });

  it("stops only the chosen helper", async () => {
    const { service, cancelRun, fanout } = setup({
      invocation: waiting,
      steps: [step(0, { status: "running" }), step(1)],
    });
    await service.stop("session-1", ID, 0);
    expect(cancelRun).toHaveBeenCalledExactlyOnceWith("run-0", "operator");
    expect(fanout.cancel).not.toHaveBeenCalled();
  });

  it("stops a whole group only from its own chat", async () => {
    const { service, fanout } = setup({ invocation: waiting });
    await expect(service.stopGroup("session-2", ID)).rejects.toThrow();
    expect(fanout.cancel).not.toHaveBeenCalled();
    await service.stopGroup("session-1", ID);
    expect(fanout.cancel).toHaveBeenCalledWith(ID, "operator_stop");
  });

  it.each([
    ["another chat's helper", "session-2", 0, {}],
    ["a helper that is not there", "session-1", 2, {}],
    ["an ordinary delegated task", "session-1", 0, { background: undefined }],
  ])("refuses to stop %s", async (_label, sessionId, index, patch) => {
    const { service, cancelRun } = setup({ invocation: { ...waiting, ...patch } });
    await expect(service.stop(sessionId, ID, index)).rejects.toThrow();
    expect(cancelRun).not.toHaveBeenCalled();
  });
});
