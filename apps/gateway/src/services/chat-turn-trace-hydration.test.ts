import { describe, expect, it, vi } from "vitest";
import type { ChatTurnTraceRecord } from "@goatcitadel/contracts";
import {
  buildChatTurnChildrenMap,
  createHydratedChatTurnTrace,
  listHydratedChatTurnTraces,
  loadChatTurnSessionState,
  resolveChatActiveLeafTurnId,
} from "./chat-turn-trace-hydration.js";

describe("chat turn trace hydration", () => {
  it("hydrates only a continuous suffix and falls back for an older selected branch", async () => {
    const traces = Array.from({ length: 50 }, (_, index) =>
      createTrace({
        turnId: "t" + index,
        userMessageId: "u" + index,
        parentTurnId: index ? "t" + (index - 1) : undefined,
        startedAt: new Date(index * 1000).toISOString(),
      }),
    ).reverse();
    const storage = createStorage({ traces });
    storage.chatTurnTraces.listBySession = vi.fn((_id: string, limit: number) => traces.slice(0, limit));
    const deps = { storage, ensureChatMessageProjection: vi.fn() };
    const recent = await loadChatTurnSessionState(deps, "session-1", { initialWindow: true });
    expect(recent.historyPending).toBe(true);
    expect(recent.activeLeafTurnId).toBe("t49");
    expect(recent.traces).toHaveLength(40);
    expect(storage.chatTurnTraces.listLineageFrom).not.toHaveBeenCalled();
    expect(storage.chatMessages.listByMessageIds).toHaveBeenCalledWith(
      traces
        .slice(0, 40)
        .reverse()
        .map((trace) => trace.userMessageId),
    );

    storage.chatSessionBranchState.get = vi.fn(() => ({ activeLeafTurnId: "t4" }));
    const selected = await loadChatTurnSessionState(deps, "session-1", { initialWindow: true });
    expect(selected.historyPending).toBeUndefined();
    expect(selected.activeLeafTurnId).toBe("t4");
    expect(selected.traces).toHaveLength(50);
  });

  it("loads the full branch when the cut would hide an older sibling", async () => {
    const traces = Array.from({ length: 43 }, (_, index) =>
      createTrace({
        turnId: "t" + index,
        userMessageId: "u" + index,
        parentTurnId: index ? "t" + (index - 1) : undefined,
        startedAt: new Date(index * 1000).toISOString(),
      }),
    ).reverse();
    const sibling = createTrace({ turnId: "alternate", parentTurnId: "t2", userMessageId: "other" });
    const storage = createStorage({ traces });
    storage.chatTurnTraces.listBySession = vi.fn((_id: string, limit: number) => traces.slice(0, limit));
    storage.chatTurnTraces.listSiblingsByParentTurnIds = vi.fn(() => new Map([["t2", [sibling]]]));
    const state = await loadChatTurnSessionState({ storage, ensureChatMessageProjection: vi.fn() }, "session-1", {
      initialWindow: true,
    });
    expect(state.historyPending).toBeUndefined();
    expect(state.activeLeafTurnId).toBe("t42");
    expect(state.traces).toEqual(expect.arrayContaining([expect.objectContaining({ turnId: "alternate" })]));
    expect(state.tracesById.get("alternate")).toMatchObject({ userMessageId: "other", toolRuns: expect.any(Array) });
    expect(state.childrenByTurnId.get("t2")).toEqual(expect.arrayContaining(["t3", "alternate"]));
    expect(storage.chatMessages.listByMessageIds).toHaveBeenCalledWith(expect.arrayContaining(["u0", "other"]));
  });

  it("hydrates a single trace with persisted tool runs and default citations", async () => {
    const storage = createStorage();
    const trace = createTrace({ citations: undefined });

    const hydrated = await createHydratedChatTurnTrace({ storage }, "turn-1", trace);

    expect(storage.chatToolRuns.listByTurn).toHaveBeenCalledWith("turn-1");
    expect(hydrated).toEqual(
      expect.objectContaining({
        turnId: "turn-1",
        citations: [],
        toolRuns: [{ toolRunId: "tool-1", toolName: "memory.search", status: "executed" }],
      }),
    );
  });

  it("hydrates trace lists with ordered tool runs and skips missing execution plans", async () => {
    const storage = createStorage({
      traces: [
        createTrace({ turnId: "turn-1", executionPlanId: "plan-1", citations: undefined }),
        createTrace({ turnId: "turn-2", executionPlanId: "missing-plan", citations: [{ citationId: "c-2" }] }),
        createTrace({ turnId: "turn-3" }),
      ],
    });
    storage.chatExecutionPlans.get = vi.fn((planId: string) => {
      if (planId === "missing-plan") {
        throw new Error("missing plan");
      }
      return { planId, steps: [{ stepId: "step-1" }] };
    }) as never;

    const hydrated = await listHydratedChatTurnTraces({ storage }, "session-1", 3);

    expect(storage.chatTurnTraces.listBySession).toHaveBeenCalledWith("session-1", 3);
    expect(storage.chatToolRuns.listByTurnIds).toHaveBeenCalledWith(["turn-1", "turn-2", "turn-3"]);
    expect(hydrated).toEqual([
      expect.objectContaining({
        turnId: "turn-1",
        citations: [],
        toolRuns: [{ toolRunId: "tool-turn-1", toolName: "browser.search", status: "executed" }],
        executionPlan: { planId: "plan-1", steps: [{ stepId: "step-1" }] },
      }),
      expect.objectContaining({
        turnId: "turn-2",
        citations: [{ citationId: "c-2" }],
        toolRuns: [],
        executionPlan: undefined,
      }),
      expect.objectContaining({
        turnId: "turn-3",
        citations: [],
        executionPlan: undefined,
      }),
    ]);
  });

  it("only hydrates decision trace records when explicitly requested", async () => {
    const storage = createStorage({
      traces: [createTrace({ turnId: "turn-1" }), createTrace({ turnId: "turn-2" })],
    });
    storage.runtimeDecisionTraces = {
      list: vi.fn(() => [
        {
          decisionId: "decision-1",
          kind: "workflow_choice",
          scope: { sessionId: "session-1", turnId: "turn-1" },
          selected: "Use Cowork orchestration",
          rationale: "The turn requested supervised implementation.",
          alternatives: [],
          signals: [],
          evidenceRefs: [],
          createdAt: "2026-06-18T00:00:00.000Z",
        },
      ]),
    } as never;

    const defaultHydrated = await listHydratedChatTurnTraces({ storage }, "session-1", 2);
    const explicitHydrated = await listHydratedChatTurnTraces({ storage }, "session-1", 2, {
      includeDecisionTrace: true,
    });

    expect(defaultHydrated[0]?.decisionTrace).toBeUndefined();
    expect(explicitHydrated[0]?.decisionTrace?.[0]?.decisionId).toBe("decision-1");
    expect(storage.runtimeDecisionTraces.list).toHaveBeenCalledWith({ sessionId: "session-1", limit: 100 });
  });

  it("builds child turn maps and reuses persisted active leaves", async () => {
    const storage = createStorage();
    const traces = [
      createTrace({ turnId: "root", parentTurnId: undefined }),
      createTrace({ turnId: "child-a", parentTurnId: "root" }),
      createTrace({ turnId: "child-b", parentTurnId: "root" }),
      createTrace({ turnId: "grandchild", parentTurnId: "child-a" }),
    ];
    storage.chatSessionBranchState.get = vi.fn(() => ({
      sessionId: "session-1",
      activeLeafTurnId: "child-b",
    })) as never;

    expect(buildChatTurnChildrenMap(traces)).toEqual(
      new Map([
        ["root", ["child-a", "child-b"]],
        ["child-a", ["grandchild"]],
      ]),
    );
    expect(await resolveChatActiveLeafTurnId({ storage }, "session-1", traces)).toBe("child-b");
    expect(storage.chatSessionBranchState.setActiveLeaf).not.toHaveBeenCalled();
  });

  it("resolves and persists the newest leaf when branch state is absent or stale", async () => {
    const storage = createStorage();
    storage.chatSessionBranchState.get = vi.fn(() => ({
      sessionId: "session-1",
      activeLeafTurnId: "missing",
    })) as never;
    const traces = [
      createTrace({
        turnId: "root",
        parentTurnId: undefined,
        startedAt: "2026-05-14T00:00:00.000Z",
      }),
      createTrace({
        turnId: "new-parent",
        parentTurnId: "root",
        startedAt: "2026-05-14T00:02:00.000Z",
      }),
      createTrace({
        turnId: "new-leaf",
        parentTurnId: "new-parent",
        startedAt: "2026-05-14T00:03:00.000Z",
        finishedAt: "2026-05-14T00:04:00.000Z",
      }),
      createTrace({
        turnId: "older-leaf",
        parentTurnId: "root",
        startedAt: "2026-05-14T00:01:00.000Z",
      }),
    ];

    expect(await resolveChatActiveLeafTurnId({ storage }, "session-1", traces)).toBe("new-leaf");
    expect(storage.chatSessionBranchState.setActiveLeafIfCurrent).toHaveBeenCalledWith(
      "session-1",
      "missing",
      "new-leaf",
      "2026-05-14T00:04:00.000Z",
    );
  });

  it("keeps an active leaf that entered storage after the bounded thread snapshot", async () => {
    const earlier = createTrace({ turnId: "earlier", parentTurnId: undefined });
    const selected = createTrace({ turnId: "selected", parentTurnId: earlier.turnId, userMessageId: "selected-user" });
    const storage = createStorage({
      traces: [earlier],
      exactTraces: [selected],
      messages: new Map([["selected-user", { messageId: "selected-user", timestamp: selected.startedAt }]]),
    });
    storage.chatSessionBranchState.get = vi.fn(() => ({
      sessionId: "session-1",
      activeLeafTurnId: selected.turnId,
    })) as never;

    const state = await loadChatTurnSessionState(
      { storage, ensureChatMessageProjection: async () => undefined },
      "session-1",
    );

    expect(state.activeLeafTurnId).toBe(selected.turnId);
    expect(state.turnLineageById.get(selected.turnId)?.parentTurnId).toBe(earlier.turnId);
    expect(state.messagesById.has("selected-user")).toBe(true);
    expect(storage.chatSessionBranchState.setActiveLeaf).not.toHaveBeenCalled();
    expect(storage.chatSessionBranchState.setActiveLeafIfCurrent).not.toHaveBeenCalled();
  });

  it("hydrates the selected branch's older ancestors outside the recent snapshot", async () => {
    const root = createTrace({ turnId: "old-root", parentTurnId: undefined, userMessageId: "root-user" });
    const middle = createTrace({ turnId: "old-middle", parentTurnId: root.turnId, userMessageId: "middle-user" });
    const selected = createTrace({ turnId: "selected", parentTurnId: middle.turnId, userMessageId: "selected-user" });
    const unrelated = createTrace({ turnId: "recent", parentTurnId: undefined, userMessageId: "recent-user" });
    const storage = createStorage({
      traces: [unrelated],
      exactTraces: [selected],
      olderTraces: [middle, root],
      messages: new Map(
        [root, middle, selected, unrelated].map((trace) => [
          trace.userMessageId,
          { messageId: trace.userMessageId, timestamp: trace.startedAt },
        ]),
      ),
    });
    storage.chatSessionBranchState.get = vi.fn(() => ({
      sessionId: "session-1",
      activeLeafTurnId: selected.turnId,
    })) as never;

    const state = await loadChatTurnSessionState(
      { storage, ensureChatMessageProjection: async () => undefined },
      "session-1",
    );

    expect(state.activeLeafTurnId).toBe(selected.turnId);
    expect(state.turnLineageById.get(middle.turnId)?.parentTurnId).toBe(root.turnId);
    expect([...state.messagesById.keys()]).toEqual(["root-user", "middle-user", "selected-user"]);
  });

  it("keeps a concurrent branch selection when fallback initialization loses its compare-and-set", async () => {
    const selected = createTrace({ turnId: "selected", parentTurnId: undefined });
    const earlier = createTrace({ turnId: "earlier", parentTurnId: undefined });
    const storage = createStorage({ exactTraces: [selected] });
    storage.chatSessionBranchState.get = vi.fn().mockReturnValueOnce(undefined).mockReturnValue({
      sessionId: "session-1",
      activeLeafTurnId: selected.turnId,
    }) as never;
    storage.chatSessionBranchState.setActiveLeafIfCurrent = vi.fn(() => false) as never;

    expect(await resolveChatActiveLeafTurnId({ storage }, "session-1", [earlier])).toBe(selected.turnId);
    expect(storage.chatSessionBranchState.setActiveLeafIfCurrent).toHaveBeenCalledWith(
      "session-1",
      undefined,
      earlier.turnId,
      earlier.startedAt,
    );
    expect(storage.chatSessionBranchState.setActiveLeaf).not.toHaveBeenCalled();
  });

  it("uses turn id ordering as the active-leaf tie breaker for equal start times", async () => {
    const storage = createStorage();
    const traces = [
      createTrace({
        turnId: "turn-a",
        parentTurnId: undefined,
        startedAt: "2026-05-14T00:00:00.000Z",
      }),
      createTrace({
        turnId: "turn-b",
        parentTurnId: undefined,
        startedAt: "2026-05-14T00:00:00.000Z",
      }),
    ];

    expect(await resolveChatActiveLeafTurnId({ storage }, "session-1", traces)).toBe("turn-b");
    expect(storage.chatSessionBranchState.setActiveLeafIfCurrent).toHaveBeenCalledWith(
      "session-1",
      undefined,
      "turn-b",
      "2026-05-14T00:00:00.000Z",
    );
  });

  it("ignores malformed self-parent and missing-parent child edges", () => {
    const traces = [
      createTrace({ turnId: "root", parentTurnId: undefined }),
      createTrace({ turnId: "self-parent", parentTurnId: "self-parent" }),
      createTrace({ turnId: "missing-parent", parentTurnId: "missing" }),
      createTrace({ turnId: "child", parentTurnId: "root" }),
    ];

    expect(buildChatTurnChildrenMap(traces)).toEqual(new Map([["root", ["child"]]]));
  });

  it("returns undefined when there are no traces to hydrate into an active leaf", async () => {
    const storage = createStorage();

    expect(await resolveChatActiveLeafTurnId({ storage }, "session-1", [])).toBeUndefined();
    expect(storage.chatSessionBranchState.setActiveLeaf).not.toHaveBeenCalled();
  });

  it("retains a notice-only trace while clearing its stale conversation branch leaf", async () => {
    const heartbeat = createTrace({
      turnId: "heartbeat-turn",
      userMessageId: "heartbeat-hidden-user",
      assistantMessageId: "heartbeat-assistant",
    });
    const storage = createStorage({ traces: [heartbeat] });
    storage.chatSessionBranchState.get = vi.fn(() => ({
      sessionId: "session-1",
      activeLeafTurnId: "heartbeat-turn",
      updatedAt: "2026-07-15T00:00:00.000Z",
    })) as never;
    const ensureChatMessageProjection = vi.fn(async () => undefined);

    const state = await loadChatTurnSessionState({ storage, ensureChatMessageProjection }, "session-1", {
      isConversationTrace: () => false,
    });

    expect(state.traces).toEqual([heartbeat]);
    expect(state.activeLeafTurnId).toBeUndefined();
    expect(state.turnLineageById).toEqual(new Map());
    expect(state.childrenByTurnId).toEqual(new Map());
    expect(state.messagesById).toEqual(new Map());
    expect(storage.chatMessages.listByMessageIds).toHaveBeenCalledWith([]);
    expect(storage.chatSessionBranchState.clearIfCurrent).toHaveBeenCalledWith("session-1", "heartbeat-turn");
    expect(storage.chatSessionBranchState.setActiveLeaf).not.toHaveBeenCalled();
  });

  it("repairs a stale system leaf to the newest conversation leaf without hydrating system messages", async () => {
    const conversation = createTrace({
      turnId: "conversation-turn",
      parentTurnId: undefined,
      userMessageId: "conversation-user",
      assistantMessageId: "conversation-assistant",
      startedAt: "2026-07-15T00:00:00.000Z",
    });
    const heartbeat = createTrace({
      turnId: "heartbeat-turn",
      parentTurnId: undefined,
      userMessageId: "heartbeat-hidden-user",
      assistantMessageId: "heartbeat-assistant",
      startedAt: "2026-07-15T00:01:00.000Z",
    });
    const messages = new Map([
      ["conversation-user", { messageId: "conversation-user", timestamp: "2026-07-15T00:00:00.000Z" }],
      ["conversation-assistant", { messageId: "conversation-assistant", timestamp: "2026-07-15T00:00:01.000Z" }],
      ["heartbeat-assistant", { messageId: "heartbeat-assistant", timestamp: "2026-07-15T00:01:01.000Z" }],
    ]);
    const storage = createStorage({ traces: [conversation, heartbeat], messages });
    storage.chatSessionBranchState.get = vi.fn(() => ({
      sessionId: "session-1",
      activeLeafTurnId: "heartbeat-turn",
      updatedAt: "2026-07-15T00:01:00.000Z",
    })) as never;

    const state = await loadChatTurnSessionState(
      { storage, ensureChatMessageProjection: vi.fn(async () => undefined) },
      "session-1",
      { isConversationTrace: (trace) => trace.turnId !== "heartbeat-turn" },
    );

    expect(state.traces.map((trace) => trace.turnId)).toEqual(["conversation-turn", "heartbeat-turn"]);
    expect(state.activeLeafTurnId).toBe("conversation-turn");
    expect([...state.messagesById.keys()]).toEqual(["conversation-user", "conversation-assistant"]);
    expect(storage.chatMessages.listByMessageIds).toHaveBeenCalledWith(["conversation-user", "conversation-assistant"]);
    expect(storage.chatSessionBranchState.setActiveLeafIfCurrent).toHaveBeenCalledWith(
      "session-1",
      "heartbeat-turn",
      "conversation-turn",
      "2026-07-15T00:00:00.000Z",
    );
    expect(storage.chatSessionBranchState.clearIfCurrent).not.toHaveBeenCalled();
  });
});

function createTrace(patch: Partial<ChatTurnTraceRecord> = {}): ChatTurnTraceRecord {
  return {
    turnId: patch.turnId ?? "turn-1",
    sessionId: "session-1",
    userMessageId: "user-1",
    parentTurnId: "root",
    branchKind: "append",
    status: "completed",
    mode: "chat",
    webMode: "off",
    memoryMode: "off",
    thinkingLevel: "standard",
    startedAt: "2026-05-14T00:00:00.000Z",
    routing: {},
    toolRuns: [],
    citations: [],
    ...patch,
  };
}

function createStorage(
  options: {
    traces?: ChatTurnTraceRecord[];
    exactTraces?: ChatTurnTraceRecord[];
    olderTraces?: ChatTurnTraceRecord[];
    messages?: Map<string, unknown>;
  } = {},
) {
  return {
    chatExecutionPlans: {
      get: vi.fn((planId: string) => ({ planId, steps: [] })),
    },
    chatSessionBranchState: {
      get: vi.fn(() => undefined),
      setActiveLeaf: vi.fn(),
      setActiveLeafIfCurrent: vi.fn(() => true),
      clearIfCurrent: vi.fn(() => true),
      clear: vi.fn(),
    },
    chatMessages: {
      listByMessageIds: vi.fn(
        (messageIds: string[]) =>
          new Map(
            messageIds.flatMap((messageId) => {
              const message = options.messages?.get(messageId);
              return message ? [[messageId, message]] : [];
            }),
          ),
      ),
    },
    chatToolRuns: {
      listByTurn: vi.fn(() => [{ toolRunId: "tool-1", toolName: "memory.search", status: "executed" }]),
      listByTurnIds: vi.fn(
        () =>
          new Map([
            ["turn-1", [{ toolRunId: "tool-turn-1", toolName: "browser.search", status: "executed" }]],
            ["turn-2", []],
          ]),
      ),
    },
    chatTurnTraces: {
      listBySession: vi.fn(() => options.traces ?? []),
      listLineageFrom: vi.fn(() => options.olderTraces ?? []),
      getByTurnIds: vi.fn(
        (ids: string[]) =>
          new Map(
            (options.exactTraces ?? options.traces ?? [])
              .filter((trace) => ids.includes(trace.turnId))
              .map((trace) => [trace.turnId, trace]),
          ),
      ),
      listSiblingsByParentTurnIds: vi.fn(() => new Map()),
    },
    runtimeDecisionTraces: undefined,
  } as never;
}
