import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { useChatOperatorPrompts } from "./useChatOperatorPrompts";
import type { ChatSessionRecord, ChatThreadResponse } from "@goatcitadel/contracts";
import { notifyGatewayAccessChanged } from "@goatcitadel/mission-control-shared/api/access-scope";
const api = vi.hoisted(() => ({ fetchChatPendingApprovals: vi.fn(), approveChatTool: vi.fn(), denyChatTool: vi.fn() }));
const code = vi.hoisted(() => ({
  load: undefined as (() => Promise<typeof import("./operator-prompt-action-code")>) | undefined,
}));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => api);
vi.mock("./load-operator-prompt-action-code", () => ({
  loadOperatorPromptActionCode: () => code.load?.() ?? import("./operator-prompt-action-code"),
}));
vi.mock("@goatcitadel/mission-control-shared/state/dev-diagnostics-store", () => ({ recordClientDiagnostic: vi.fn() }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let renderer: ReactTestRenderer;
let owner: ReturnType<typeof useChatOperatorPrompts>;
const reload = vi.fn(async () => undefined),
  notice = vi.fn(),
  error = vi.fn(),
  commit = vi.fn();
function Harness({ sessionId = "session-a" }) {
  owner = useChatOperatorPrompts({
    selectedSessionId: sessionId,
    selectedSession: { sessionId } as ChatSessionRecord,
    thread: null,
    loadSessionCoreState: reload,
    pushLocalNotice: notice,
    setError: error,
    commitThreadUpdate: commit,
  });
  return null;
}
const pending = (sessionId = "session-a", approvalId = "approval-a") => ({
  activeApprovalId: approvalId,
  remainingCount: 1,
  items: [{ approvalId, sessionId, riskLevel: "safe", kind: "tool_invoke" }],
});
beforeEach(() => {
  vi.clearAllMocks();
  code.load = undefined;
  api.fetchChatPendingApprovals.mockResolvedValue(pending());
});
it("reads the canonical queue eagerly and declines a replaced prompt while its action code loads", async () => {
  let release!: (module: typeof import("./operator-prompt-action-code")) => void;
  const held = new Promise<typeof import("./operator-prompt-action-code")>((resolve) => {
    release = resolve;
  });
  code.load = vi.fn(() => held);
  await act(async () => {
    renderer = create(<Harness />);
  });
  expect(owner.pendingApproval?.approvalId).toBe("approval-a");
  expect(code.load).not.toHaveBeenCalled();
  let action!: Promise<void>;
  await act(async () => {
    action = owner.handleApprovePending();
  });
  expect(owner.approvalPending).toBe(true);
  expect(code.load).toHaveBeenCalledOnce();
  api.fetchChatPendingApprovals.mockResolvedValue(pending("session-a", "approval-replacement"));
  await act(async () => owner.refreshThreadAndApprovals());
  await act(async () => {
    release(await import("./operator-prompt-action-code"));
    await action;
  });
  expect(api.approveChatTool).not.toHaveBeenCalled();
  expect(owner.pendingApproval?.approvalId).toBe("approval-replacement");
  expect(owner.approvalPending).toBe(false);
});

it("carries the Gateway's answer on whether the approval can be remembered", async () => {
  const queue = pending();
  api.fetchChatPendingApprovals.mockResolvedValue({
    ...queue,
    items: queue.items.map((item) => ({ ...item, rememberable: true })),
  });
  await act(async () => {
    renderer = create(<Harness />);
  });
  expect(owner.pendingApproval?.rememberable).toBe(true);
});

it("dispatches a current approval with the original owner and refreshes both canonical sessions", async () => {
  api.fetchChatPendingApprovals.mockResolvedValue(pending("session-child", "approval-child"));
  api.approveChatTool.mockResolvedValue({ resumed: true });
  await act(async () => {
    renderer = create(<Harness />);
  });
  api.fetchChatPendingApprovals.mockResolvedValue({ items: [], remainingCount: 0 });
  await act(async () => owner.handleApprovePending("session"));
  expect(api.approveChatTool).toHaveBeenCalledExactlyOnceWith("session-child", "approval-child", {
    allowScope: "session",
  });
  expect(api.fetchChatPendingApprovals.mock.calls.slice(1)).toEqual([["session-child"], ["session-a"]]);
  expect(reload).toHaveBeenCalledExactlyOnceWith("session-a", { background: true, includeThread: true });
  expect(owner.pendingApproval).toBeNull();
  expect(owner.approvalPending).toBe(false);
});
afterEach(async () => {
  await act(async () => renderer?.unmount());
});
it("reconciles the actual retained prompt from the canonical queue after another decision owner resolved it", async () => {
  await act(async () => {
    renderer = create(<Harness />);
  });
  expect(owner.pendingApproval?.approvalId).toBe("approval-a");
  api.fetchChatPendingApprovals.mockResolvedValue({ items: [], remainingCount: 0 });
  expect(owner.pendingApproval?.approvalId).toBe("approval-a");
  await act(async () => owner.refreshThreadAndApprovals());
  expect(owner.pendingApproval).toBeNull();
  expect(reload).toHaveBeenCalledExactlyOnceWith("session-a", { background: true, includeThread: true });
  expect(api.approveChatTool).not.toHaveBeenCalled();
  expect(api.denyChatTool).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
});
it("never applies an old session's held queue response to the newly selected session", async () => {
  await act(async () => {
    renderer = create(<Harness />);
  });
  let finish!: (value: ReturnType<typeof pending>) => void;
  api.fetchChatPendingApprovals.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  let refresh!: Promise<void>;
  await act(async () => {
    refresh = owner.refreshThreadAndApprovals();
  });
  api.fetchChatPendingApprovals.mockResolvedValue(pending("session-b", "approval-b"));
  await act(async () => renderer.update(<Harness sessionId="session-b" />));
  await act(async () => {
    finish(pending());
    await refresh;
  });
  expect(owner.pendingApproval?.approvalId).toBe("approval-b");
});
it("retains the blocker and reports a failed canonical refresh without resolving again", async () => {
  await act(async () => {
    renderer = create(<Harness />);
  });
  api.fetchChatPendingApprovals.mockRejectedValueOnce(new Error("owner unavailable"));
  await act(async () => owner.refreshThreadAndApprovals());
  expect(owner.pendingApproval?.approvalId).toBe("approval-a");
  expect(error).toHaveBeenCalledWith("owner unavailable", "approval");
  expect(api.approveChatTool).not.toHaveBeenCalled();
});

it("rejects a late queue response after access custody changes", async () => {
  await act(async () => {
    renderer = create(<Harness />);
  });
  let finish!: (value: { items: never[]; remainingCount: number }) => void;
  api.fetchChatPendingApprovals.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  let refresh!: Promise<void>;
  await act(async () => {
    refresh = owner.refreshThreadAndApprovals();
  });
  notifyGatewayAccessChanged();
  await act(async () => {
    finish({ items: [], remainingCount: 0 });
    await refresh;
  });
  expect(owner.pendingApproval?.approvalId).toBe("approval-a");
});

it("does not let a lagging thread snapshot reopen an approval the queue reports as settled", async () => {
  const waitingThread = () =>
    ({
      sessionId: "session-a",
      selectedTurnId: "turn-a",
      activeLeafTurnId: "turn-a",
      turns: [
        {
          turnId: "turn-a",
          toolRuns: [],
          trace: {
            status: "waiting_for_approval",
            toolRuns: [{ toolName: "documents.create", status: "approval_required", approvalId: "approval-a" }],
          },
        },
      ],
    }) as unknown as ChatThreadResponse;
  function ThreadHarness({ thread }: { thread: ChatThreadResponse }) {
    owner = useChatOperatorPrompts({
      selectedSessionId: "session-a",
      selectedSession: { sessionId: "session-a" } as ChatSessionRecord,
      thread,
      loadSessionCoreState: reload,
      pushLocalNotice: notice,
      setError: error,
      commitThreadUpdate: commit,
    });
    return null;
  }
  await act(async () => {
    renderer = create(<ThreadHarness thread={waitingThread()} />);
  });
  expect(owner.pendingApproval?.approvalId).toBe("approval-a");
  api.fetchChatPendingApprovals.mockResolvedValue({
    items: [{ approvalId: "approval-a", sessionId: "session-a", stale: true, staleReason: "approved" }],
    activeApprovalId: null,
    remainingCount: 0,
  });
  await act(async () => owner.refreshThreadAndApprovals());
  expect(owner.pendingApproval).toBeNull();
  // The background reload hands back a snapshot that has not caught up with the decision yet.
  await act(async () => renderer.update(<ThreadHarness thread={waitingThread()} />));
  expect(owner.pendingApproval).toBeNull();
});

const rememberableQueue = (approvalId: string) => {
  const queue = pending("session-a", approvalId);
  return { ...queue, items: queue.items.map((item) => ({ ...item, rememberable: true })) };
};

it("asks the queue whether an approval that arrived over the live stream can be remembered", async () => {
  api.fetchChatPendingApprovals.mockResolvedValue({ items: [], remainingCount: 0 });
  await act(async () => {
    renderer = create(<Harness />);
  });
  api.fetchChatPendingApprovals.mockClear().mockResolvedValue(rememberableQueue("approval-live"));
  const live = { approvalId: "approval-live", sessionId: "session-a", toolName: "http.get", reason: "Live text" };
  await act(async () => owner.setPendingApproval(live));
  expect(owner.pendingApproval).toEqual({ ...live, rememberable: true });
  expect(api.fetchChatPendingApprovals).toHaveBeenCalledExactlyOnceWith("session-a");
});

it("keeps a live approval, without remember choices, when the queue has not caught up or cannot be read", async () => {
  api.fetchChatPendingApprovals.mockResolvedValue({ items: [], remainingCount: 0 });
  await act(async () => {
    renderer = create(<Harness />);
  });
  api.fetchChatPendingApprovals.mockClear();
  await act(async () => owner.setPendingApproval({ approvalId: "approval-live", sessionId: "session-a" }));
  expect(owner.pendingApproval).toEqual({ approvalId: "approval-live", sessionId: "session-a" });
  expect(api.fetchChatPendingApprovals).toHaveBeenCalledOnce();
  api.fetchChatPendingApprovals.mockRejectedValue(new Error("offline"));
  await act(async () => owner.setPendingApproval({ approvalId: "approval-next", sessionId: "session-a" }));
  expect(owner.pendingApproval).toEqual({ approvalId: "approval-next", sessionId: "session-a" });
  expect(api.fetchChatPendingApprovals).toHaveBeenCalledTimes(2);
});

it("never applies one live approval's answer to the approval that replaced it or after access changes", async () => {
  api.fetchChatPendingApprovals.mockResolvedValue({ items: [], remainingCount: 0 });
  await act(async () => {
    renderer = create(<Harness />);
  });
  const finish: Array<(value: ReturnType<typeof rememberableQueue>) => void> = [];
  api.fetchChatPendingApprovals.mockImplementation(() => new Promise((resolve) => finish.push(resolve)));
  await act(async () => owner.setPendingApproval({ approvalId: "approval-one", sessionId: "session-a" }));
  await act(async () => owner.setPendingApproval({ approvalId: "approval-two", sessionId: "session-a" }));
  expect(finish).toHaveLength(2);
  await act(async () => finish[0]!(rememberableQueue("approval-one")));
  expect(owner.pendingApproval).toEqual({ approvalId: "approval-two", sessionId: "session-a" });
  notifyGatewayAccessChanged();
  await act(async () => finish[1]!(rememberableQueue("approval-two")));
  expect(owner.pendingApproval?.rememberable).toBeUndefined();
});

it("asks the queue whether an approval first seen in the thread can be remembered", async () => {
  const waiting = {
    sessionId: "session-a",
    selectedTurnId: "turn-a",
    turns: [
      {
        turnId: "turn-a",
        toolRuns: [],
        trace: {
          status: "waiting_for_approval",
          toolRuns: [{ toolName: "http.get", status: "approval_required", approvalId: "approval-thread" }],
        },
      },
    ],
  } as unknown as ChatThreadResponse;
  function ThreadHarness({ thread }: { thread: ChatThreadResponse | null }) {
    owner = useChatOperatorPrompts({
      selectedSessionId: "session-a",
      selectedSession: { sessionId: "session-a" } as ChatSessionRecord,
      thread,
      loadSessionCoreState: reload,
      pushLocalNotice: notice,
      setError: error,
      commitThreadUpdate: commit,
    });
    return null;
  }
  api.fetchChatPendingApprovals.mockResolvedValue({ items: [], remainingCount: 0 });
  await act(async () => {
    renderer = create(<ThreadHarness thread={null} />);
  });
  api.fetchChatPendingApprovals.mockResolvedValue(rememberableQueue("approval-thread"));
  await act(async () => renderer.update(<ThreadHarness thread={waiting} />));
  expect(owner.pendingApproval).toMatchObject({ approvalId: "approval-thread", rememberable: true });
});

it("retries an unanswered live approval a few times, then stops once answered or out of tries", async () => {
  vi.useFakeTimers();
  try {
    api.fetchChatPendingApprovals.mockResolvedValue({ items: [], remainingCount: 0 });
    await act(async () => {
      renderer = create(<Harness />);
    });
    api.fetchChatPendingApprovals
      .mockClear()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ items: [], remainingCount: 0 })
      .mockResolvedValue(rememberableQueue("approval-live"));
    await act(async () => owner.setPendingApproval({ approvalId: "approval-live", sessionId: "session-a" }));
    expect(owner.pendingApproval?.rememberable).toBeUndefined();
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(owner.pendingApproval).toEqual({
      approvalId: "approval-live",
      sessionId: "session-a",
      rememberable: true,
    });
    expect(api.fetchChatPendingApprovals).toHaveBeenCalledTimes(3);

    api.fetchChatPendingApprovals.mockClear().mockResolvedValue({ items: [], remainingCount: 0 });
    await act(async () => owner.setPendingApproval({ approvalId: "approval-missing", sessionId: "session-a" }));
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(api.fetchChatPendingApprovals).toHaveBeenCalledTimes(3);
    expect(owner.pendingApproval?.approvalId).toBe("approval-missing");

    api.fetchChatPendingApprovals.mockClear();
    await act(async () => owner.setPendingApproval({ approvalId: "approval-decided", sessionId: "session-a" }));
    await act(async () => owner.setPendingApproval(null));
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(api.fetchChatPendingApprovals).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});
