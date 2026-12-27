import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";
import type { ChatThreadTurnRecord } from "@goatcitadel/contracts";
import { FocusedActiveWorkSummary, deriveFocusedActiveWorkState } from "./FocusedActiveWorkSummary";

describe("FocusedActiveWorkSummary", () => {
  it("shows coding progress and keeps Stop available while the run is active", () => {
    const turn = failedFolderTurn();
    turn.trace.status = "running";
    turn.trace.failure = undefined;
    turn.trace.routing.codingRun = {
      activeUsedMs: 600_000,
      toolRunsUsed: 8,
      windowIndex: 1,
      nextAction: "Rerun tests after the patch.",
      latestTest: { passed: false, summary: "median mismatch" },
    };
    const state = deriveFocusedActiveWorkState({ turn, streamStatus: "streaming" });
    expect(state).toMatchObject({ kind: "running", canStop: true });
    expect(state?.detail).toContain("Rerun tests after the patch.");
    expect(state?.detail).toContain("Latest test: failed · 10 active min so far.");
    const limited = structuredClone(turn);
    limited.trace.routing.codingRun!.activeLimitMs = 2_700_000;
    expect(deriveFocusedActiveWorkState({ turn: limited, streamStatus: "streaming" })?.detail).toContain(
      "35 active min remaining.",
    );
    turn.trace.routing.codingRun.latestTest = { passed: true, evidenceLabel: "27/27 tests passed" };
    expect(deriveFocusedActiveWorkState({ turn, streamStatus: "streaming" })?.detail).toContain("27/27 tests passed");
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(
        <FocusedActiveWorkSummary
          state={state}
          onFocusComposer={vi.fn()}
          onFocusPendingInput={vi.fn()}
          onOpenActivity={vi.fn()}
          onOpenApprovals={vi.fn()}
          onRetry={vi.fn()}
          onStop={vi.fn()}
        />,
      );
    });
    expect(buttonLabels(renderer)).toContain("Stop");
    act(() => renderer.unmount());
  });

  it("keeps Stop available during a persisted tool wait", () => {
    const turn = failedFolderTurn();
    turn.trace.status = "waiting_for_tool";
    turn.trace.failure = undefined;
    expect(deriveFocusedActiveWorkState({ turn, streamStatus: "idle" })).toMatchObject({
      kind: "running",
      canStop: true,
    });
  });

  it("lets canonical cancellation override stale approval and streaming snapshots", () => {
    const turn = failedFolderTurn();
    turn.trace.status = "cancelled";
    expect(
      deriveFocusedActiveWorkState({
        turn,
        streamStatus: "streaming",
        pendingApproval: { approvalId: "cancelled-approval" },
      }),
    ).toBeNull();
  });
  it.each([undefined, "approval-focused"])(
    "opens the approval without forwarding the click event (%s)",
    (approvalId) => {
      const onOpenApprovals = vi.fn();
      const state = deriveFocusedActiveWorkState({
        turn: null,
        streamStatus: "idle",
        pendingApproval: { approvalId, reason: "Review this action." },
      });
      let renderer!: ReactTestRenderer;
      act(() => {
        renderer = create(
          <FocusedActiveWorkSummary
            state={state}
            onFocusComposer={vi.fn()}
            onFocusPendingInput={vi.fn()}
            onOpenActivity={vi.fn()}
            onOpenApprovals={onOpenApprovals}
            onRetry={vi.fn()}
            onStop={vi.fn()}
          />,
        );
      });
      act(() => {
        findButton(renderer, "Review approval").props.onClick({ type: "click", currentTarget: {} });
      });
      expect(onOpenApprovals.mock.calls).toEqual([approvalId ? [approvalId] : []]);
      act(() => renderer.unmount());
    },
  );
  it("defers the approval decision to the composer panel instead of repeating it", () => {
    const turn = failedFolderTurn();
    turn.trace.status = "waiting_for_approval";
    turn.trace.failure = undefined;
    const state = deriveFocusedActiveWorkState({
      turn,
      streamStatus: "idle",
      pendingApproval: { approvalId: "approval-1", reason: "Waiting for verification approval." },
    });
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(
        <FocusedActiveWorkSummary
          state={state}
          approvalActionsInComposer
          onFocusComposer={vi.fn()}
          onFocusPendingInput={vi.fn()}
          onOpenActivity={vi.fn()}
          onOpenApprovals={vi.fn()}
          onRetry={vi.fn()}
          onStop={vi.fn()}
        />,
      );
    });
    const text = JSON.stringify(renderer.toJSON());
    expect(buttonLabels(renderer)).toEqual(["Stop", "View activity"]);
    expect(text).toContain("Waiting for your approval");
    expect(text).toContain("Approve or deny it in the approval panel below.");
    expect(text).not.toContain("Waiting for verification approval.");
    act(() => renderer.unmount());
  });

  it("turns a missing project folder into a human-first recovery path", () => {
    const state = deriveFocusedActiveWorkState({
      turn: failedFolderTurn(),
      streamStatus: "idle",
    });

    expect(state).toMatchObject({
      kind: "folder_failure",
      title: "I couldn’t access the selected project folder",
      detail: "Tell me the correct relative project folder, then retry the step.",
      canRetry: true,
    });
    expect(JSON.stringify(state)).not.toContain("ENOENT");
    expect(JSON.stringify(state)).not.toContain("F:\\\\code");
  });

  it("does not blame the project folder for a missing stored tool artifact", () => {
    const turn = failedFolderTurn();
    turn.trace.failure!.message =
      "ENOENT: no such file or directory, open 'C:\\personal-ai\\workspace\\tool-artifacts\\10\\output.json'";
    const state = deriveFocusedActiveWorkState({ turn, streamStatus: "idle" });
    expect(state).toMatchObject({ kind: "failure", title: "I couldn’t read the saved tool output" });
    expect(state?.detail).not.toContain("project folder");
  });

  it("keeps a scoped artifact-reader failure out of folder recovery", () => {
    const turn = failedFolderTurn();
    turn.toolRuns.push({
      toolRunId: "read-artifact",
      turnId: turn.turnId,
      sessionId: "session-1",
      toolName: "tool_artifact.read",
      status: "failed",
      args: {},
      error: "Stored tool output could not be read.",
      startedAt: "2026-10-11T12:00:00.000Z",
    });
    expect(deriveFocusedActiveWorkState({ turn, streamStatus: "idle" })).toMatchObject({
      kind: "failure",
      title: "I couldn’t read the saved tool output",
    });
  });

  it("keeps an approval actionable without exposing diagnostics", () => {
    const state = deriveFocusedActiveWorkState({
      turn: failedFolderTurn(),
      streamStatus: "idle",
      pendingApproval: { reason: "This tool needs your confirmation." },
    });

    expect(state).toEqual({
      kind: "approval",
      title: "Waiting for your approval",
      detail: "This tool needs your confirmation.",
      turnId: "turn-1",
      canRetry: false,
      canStop: false,
    });
  });

  it("turns a transport error without a canonical failed turn into a human-first retry", () => {
    const onFocusComposer = vi.fn();
    const rawError = "Gateway stream dropped: ECONNRESET for request req-123";
    const state = deriveFocusedActiveWorkState({
      turn: null,
      streamStatus: "error",
      streamError: rawError,
    });

    expect(state).toMatchObject({
      kind: "stream_error",
      title: "I couldn’t complete that response",
      canRetry: false,
    });
    expect(JSON.stringify(state)).not.toContain("ECONNRESET");
    expect(JSON.stringify(state)).not.toContain("req-123");

    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(
        <FocusedActiveWorkSummary
          state={state}
          onFocusComposer={onFocusComposer}
          onFocusPendingInput={vi.fn()}
          onOpenActivity={vi.fn()}
          onOpenApprovals={vi.fn()}
          onRetry={vi.fn()}
          onStop={vi.fn()}
        />,
      );
    });

    expect(buttonLabels(renderer)).toContain("Try again");
    expect(JSON.stringify(renderer.toJSON())).not.toContain(rawError);
    act(() => {
      findButton(renderer, "Try again").props.onClick();
    });
    expect(onFocusComposer).toHaveBeenCalledOnce();
  });

  it("keeps arbitrary tool recovery diagnostics out of the compact failure summary", () => {
    const turn = failedFolderTurn();
    turn.trace.failure = undefined;
    turn.toolRuns = [
      {
        toolRunId: "tool-1",
        toolName: "browser.navigate",
        status: "blocked",
        error: "host access denied",
        failureGuidance:
          "Host internal.example.test is not allowlisted; source path F:\\private\\project; effect truth: uncertain.",
      },
    ] as any;

    const state = deriveFocusedActiveWorkState({ turn, streamStatus: "idle" });

    expect(state).toMatchObject({
      kind: "failure",
      title: "That step is blocked",
      detail: "Review the required approval or access setting in Activity, then continue.",
    });
    expect(JSON.stringify(state)).not.toContain("internal.example.test");
    expect(JSON.stringify(state)).not.toContain("F:\\private");
    expect(JSON.stringify(state)).not.toContain("effect truth");
  });

  it("focuses the composer for an honest folder correction and keeps retry under More", () => {
    const onFocusComposer = vi.fn();
    const onRetry = vi.fn();
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(
        <FocusedActiveWorkSummary
          state={deriveFocusedActiveWorkState({ turn: failedFolderTurn(), streamStatus: "idle" })}
          onFocusComposer={onFocusComposer}
          onFocusPendingInput={vi.fn()}
          onOpenActivity={vi.fn()}
          onOpenApprovals={vi.fn()}
          onRetry={onRetry}
          onStop={vi.fn()}
        />,
      );
    });

    expect(buttonLabels(renderer)).toContain("Tell me the correct folder");
    expect(buttonLabels(renderer)).toContain("View activity");
    expect(renderer.root.findByType("details").props.open).toBe(false);
    act(() => {
      findButton(renderer, "Tell me the correct folder").props.onClick();
    });
    expect(onFocusComposer).toHaveBeenCalledOnce();

    // Native <details> owns its own open state in the browser; the retry is
    // present in the closed disclosure and becomes available when More opens.
    findButton(renderer, "Retry").props.onClick();
    expect(onRetry).toHaveBeenCalledWith("turn-1");
  });

  it("closes More when a later folder recovery replaces the active turn", () => {
    const firstState = deriveFocusedActiveWorkState({ turn: failedFolderTurn(), streamStatus: "idle" });
    if (!firstState) throw new Error("Expected folder recovery state");
    const secondState = { ...firstState, turnId: "turn-2" };
    const callbacks = {
      onFocusComposer: vi.fn(),
      onFocusPendingInput: vi.fn(),
      onOpenActivity: vi.fn(),
      onOpenApprovals: vi.fn(),
      onRetry: vi.fn(),
      onStop: vi.fn(),
    };
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(<FocusedActiveWorkSummary state={firstState} {...callbacks} />);
    });

    const more = renderer.root.findByType("details");
    act(() => {
      more.props.onToggle({ currentTarget: { open: true } });
    });
    expect(renderer.root.findByType("details").props.open).toBe(true);

    act(() => {
      renderer.update(<FocusedActiveWorkSummary state={secondState} {...callbacks} />);
    });
    expect(renderer.root.findByType("details").props.open).toBe(false);
  });
});

function failedFolderTurn(): ChatThreadTurnRecord {
  return {
    turnId: "turn-1",
    branchKind: "append",
    userMessage: { messageId: "message-1", role: "user", content: "List files", timestamp: "2026-08-15T00:00:00.000Z" },
    trace: {
      turnId: "turn-1",
      sessionId: "session-1",
      userMessageId: "message-1",
      branchKind: "append",
      status: "failed",
      mode: "chat",
      webMode: "off",
      memoryMode: "off",
      thinkingLevel: "standard",
      startedAt: "2026-08-15T00:00:00.000Z",
      failure: {
        failureClass: "tool_failed",
        message: "ENOENT: no such file or directory, scandir 'F:\\code\\personal-ai\\workspace\\demo'",
        retryable: true,
      },
      toolRuns: [],
      citations: [],
      routing: {},
    },
    toolRuns: [],
    citations: [],
    branch: {
      siblingTurnIds: ["turn-1"],
      siblingCount: 1,
      activeSiblingIndex: 0,
      isSelectedPath: true,
    },
  } as unknown as ChatThreadTurnRecord;
}

function buttonLabels(renderer: ReactTestRenderer): string[] {
  return renderer.root.findAllByType("button").map((button) => button.children.join(""));
}

function findButton(renderer: ReactTestRenderer, label: string) {
  const button = renderer.root.findAllByType("button").find((candidate) => candidate.children.join("") === label);
  if (!button) {
    throw new Error(`Expected ${label} button`);
  }
  return button;
}

describe("FocusedActiveWorkSummary answer routing", () => {
  it("sends 'Answer request' to the pending prompt, never to the composer", () => {
    const onFocusComposer = vi.fn();
    const onFocusPendingInput = vi.fn();
    const state = deriveFocusedActiveWorkState({
      turn: null,
      streamStatus: "idle",
      pendingUserInput: { question: "Which database should I migrate first?" },
    });

    expect(state).toMatchObject({ kind: "input" });

    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(
        <FocusedActiveWorkSummary
          state={state}
          onFocusComposer={onFocusComposer}
          onFocusPendingInput={onFocusPendingInput}
          onOpenActivity={vi.fn()}
          onOpenApprovals={vi.fn()}
          onRetry={vi.fn()}
          onStop={vi.fn()}
        />,
      );
    });

    act(() => {
      findButton(renderer, "Answer request").props.onClick();
    });

    expect(onFocusPendingInput).toHaveBeenCalledOnce();
    expect(onFocusComposer).not.toHaveBeenCalled();
  });
});
