import type { ChatThreadResponse } from "@goatcitadel/contracts";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/client";
import { freshReadsActive } from "@goatcitadel/mission-control-shared/api/fresh-reads";
import { setGatewayCallerScope } from "@goatcitadel/mission-control-shared/api/access-scope";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveChatSteerTurnId } from "./chat-page-pure-helpers";
import { useChatGoalActions } from "./useChatGoalActions";

const steer = vi.hoisted(() => vi.fn());
const goalRequest = vi.hoisted(() => vi.fn());
vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({
  steerChatSession: steer,
  setChatSessionGoal: goalRequest,
  clearChatSessionGoal: goalRequest,
  fetchChatSessionGoal: goalRequest,
  ApiRequestError: class extends Error {},
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("the intended Chat turn", () => {
  let root: ReactTestRenderer;
  afterEach(() => {
    if (root) act(() => root.unmount());
    vi.clearAllMocks();
  });

  it.each(["set", "clear", "status", "failed status"])(
    "drops a late goal result after reselection (%s)",
    async (operation) => {
      const setPinnedGoal = vi.fn();
      const loadSidebar = vi.fn();
      const pushLocalNotice = vi.fn();
      const setUiError = vi.fn();
      const selectedSessionRevisionRef = { current: 0 };
      const selectedSessionIntentRef = { current: "one" };
      let actions!: ReturnType<typeof useChatGoalActions>;
      function Harness() {
        actions = useChatGoalActions({
          workspaceId: "workspace",
          selectedSessionId: "one",
          selectedSession: { sessionId: "one", revision: 2 },
          selectedSessionRevisionRef,
          selectedSessionIntentRef,
          historyView: "active",
          setPinnedGoal,
          loadSidebar,
          pushLocalNotice,
          setUiError,
        } as unknown as Parameters<typeof useChatGoalActions>[0]);
        return null;
      }
      act(() => {
        root = create(<Harness />);
      });
      const gate = Promise.withResolvers<{ goal: string }>();
      goalRequest.mockReturnValueOnce(gate.promise);
      const pending =
        operation === "set"
          ? actions.handleSetGoal("original goal")
          : operation === "clear"
            ? actions.handleClearGoal()
            : actions.handleGoalStatus();
      await vi.waitFor(() => expect(goalRequest).toHaveBeenCalledOnce());
      selectedSessionRevisionRef.current++;
      if (operation === "failed status") gate.reject(new Error("late error"));
      else gate.resolve({ goal: "original goal" });
      await pending;
      expect(setPinnedGoal).not.toHaveBeenCalled();
      expect(loadSidebar).not.toHaveBeenCalled();
      expect(pushLocalNotice).not.toHaveBeenCalled();
      expect(setUiError).not.toHaveBeenCalled();
    },
  );

  function renderGoalActions() {
    const selectedSessionRevisionRef = { current: 0 };
    const refreshChatSessionAggregate = vi.fn();
    const setUiError = vi.fn();
    const setPinnedGoal = vi.fn();
    const loadSidebar = vi.fn();
    const pushLocalNotice = vi.fn();
    let actions!: ReturnType<typeof useChatGoalActions>;
    function Harness() {
      actions = useChatGoalActions({
        workspaceId: "workspace",
        selectedSessionId: "one",
        selectedSession: { sessionId: "one", revision: 2 },
        selectedSessionRevisionRef,
        selectedSessionIntentRef: { current: "one" },
        historyView: "active",
        refreshChatSessionAggregate,
        setUiError,
        setPinnedGoal,
        loadSidebar,
        pushLocalNotice,
      } as unknown as Parameters<typeof useChatGoalActions>[0]);
      return null;
    }
    act(() => {
      root = create(<Harness />);
    });
    return {
      actions,
      selectedSessionRevisionRef,
      refreshChatSessionAggregate,
      setUiError,
      setPinnedGoal,
      loadSidebar,
      pushLocalNotice,
    };
  }

  it.each(["set", "clear"])("skips the %s write if selection changes while the action loads", async (operation) => {
    const { actions, selectedSessionRevisionRef, setPinnedGoal, setUiError } = renderGoalActions();
    const pending = operation === "set" ? actions.handleSetGoal("draft") : actions.handleClearGoal();
    selectedSessionRevisionRef.current++;
    await pending;
    expect(goalRequest).not.toHaveBeenCalled();
    expect(setPinnedGoal).not.toHaveBeenCalled();
    expect(setUiError).not.toHaveBeenCalled();
  });

  it.each(["set", "clear"])("keeps the revision, pinned goal and notice consistent on %s", async (operation) => {
    const { actions, setPinnedGoal, loadSidebar, pushLocalNotice, setUiError } = renderGoalActions();
    goalRequest.mockResolvedValueOnce({ goal: "saved goal" });
    if (operation === "set") {
      await actions.handleSetGoal("draft", 4);
      expect(goalRequest).toHaveBeenCalledWith("one", { goal: "draft", turnBudget: 4, expectedRevision: 2 });
    } else {
      await actions.handleClearGoal();
      expect(goalRequest).toHaveBeenCalledWith("one", 2);
    }
    expect(setPinnedGoal.mock.calls[0]![0]("old")).toBe(operation === "set" ? "saved goal" : undefined);
    expect(loadSidebar).toHaveBeenCalledWith("active", { bypassCache: true, preserveSelection: true });
    expect(pushLocalNotice).toHaveBeenCalledWith(
      operation === "set" ? "Goal set: saved goal" : "Goal cleared.",
      "success",
      expect.any(Function),
    );
    expect(setUiError).not.toHaveBeenCalled();
  });

  it.each([
    ["set", "Your goal draft is preserved"],
    ["clear", "Review the latest goal"],
  ])("explains what to do after a successful conflict refresh (%s)", async (operation, guidance) => {
    const { actions, refreshChatSessionAggregate, setUiError, pushLocalNotice } = renderGoalActions();
    const fresh = vi.fn(freshReadsActive);
    refreshChatSessionAggregate.mockImplementationOnce(async () => {
      fresh();
    });
    goalRequest.mockRejectedValueOnce(Object.assign(Object.create(ApiRequestError.prototype), { status: 409 }));
    await (operation === "set" ? actions.handleSetGoal("draft") : actions.handleClearGoal());
    expect(refreshChatSessionAggregate).toHaveBeenCalledWith("one", {
      preserveSelection: true,
      current: expect.any(Function),
    });
    expect(fresh).toHaveReturnedWith(true);
    expect(freshReadsActive()).toBe(false);
    expect(setUiError).toHaveBeenCalledWith(expect.stringContaining(guidance));
    expect(pushLocalNotice).not.toHaveBeenCalled();
  });

  it.each(["set", "clear"])("shows recovery guidance if the conflict refresh fails (%s)", async (operation) => {
    const { actions, refreshChatSessionAggregate, setUiError } = renderGoalActions();
    refreshChatSessionAggregate.mockRejectedValueOnce(new Error("offline"));
    goalRequest.mockRejectedValueOnce(Object.assign(Object.create(ApiRequestError.prototype), { status: 409 }));
    await (operation === "set" ? actions.handleSetGoal("draft") : actions.handleClearGoal());
    expect(refreshChatSessionAggregate).toHaveBeenCalledOnce();
    expect(freshReadsActive()).toBe(false);
    expect(setUiError).toHaveBeenCalledWith(expect.stringContaining("Reload the chat"));
  });

  it.each(["set", "clear"])("does not report a late conflict in a reselected chat (%s)", async (operation) => {
    const { actions, selectedSessionRevisionRef, refreshChatSessionAggregate, setUiError } = renderGoalActions();
    refreshChatSessionAggregate.mockImplementationOnce(async () => {
      selectedSessionRevisionRef.current++;
      if (operation === "set") throw new Error("offline");
    });
    goalRequest.mockRejectedValueOnce(Object.assign(Object.create(ApiRequestError.prototype), { status: 409 }));
    await (operation === "set" ? actions.handleSetGoal("draft") : actions.handleClearGoal());
    expect(refreshChatSessionAggregate.mock.calls[0]![1].current()).toBe(false);
    expect(setUiError).not.toHaveBeenCalled();
  });

  it("uses a matching live stream or the displayed active reply, never a prior or foreign turn", () => {
    const thread = {
      sessionId: "one",
      turns: [{ turnId: "a", trace: { status: "running" } }],
    } as ChatThreadResponse;
    expect(resolveChatSteerTurnId("one", thread)).toBe("a");
    expect(resolveChatSteerTurnId("two", thread)).toBeUndefined();
    expect(resolveChatSteerTurnId("one", thread, { sessionId: "one" })).toBeUndefined();
    expect(resolveChatSteerTurnId("one", thread, { sessionId: "two", turnId: "b" })).toBeUndefined();
    expect(resolveChatSteerTurnId("one", thread, { sessionId: "one", turnId: "b" })).toBe("b");
    thread.turns[0]!.trace.status = "completed";
    expect(resolveChatSteerTurnId("one", thread)).toBeUndefined();
    expect(resolveChatSteerTurnId("one", thread, { sessionId: "one", turnId: "a" })).toBeUndefined();
    expect(resolveChatSteerTurnId("one", thread, { sessionId: "one", turnId: "b" })).toBe("b");
  });

  it.each(["accepted", "rejected", "error", "caller changed", "selection changed"])(
    "discards late steering notices and errors after a scope change (%s)",
    async (outcome) => {
      const notice = vi.fn();
      const error = vi.fn();
      const selectedSessionRevisionRef = { current: 0 };
      const selectedSessionIntentRef = { current: "one" };
      let submit!: ReturnType<typeof useChatGoalActions>["handleSteerMidTurn"];
      function Harness({ sessionId }: { sessionId: string }) {
        submit = useChatGoalActions({
          workspaceId: "workspace",
          selectedSessionId: sessionId,
          selectedSessionRevisionRef,
          selectedSessionIntentRef,
          expectedTurnId: "a",
          pushLocalNotice: notice,
          setUiError: error,
        } as unknown as Parameters<typeof useChatGoalActions>[0]).handleSteerMidTurn;
        return null;
      }
      act(() => {
        root = create(<Harness sessionId="one" />);
      });
      const gate = Promise.withResolvers<void>();
      steer.mockImplementationOnce(async () => {
        await gate.promise;
        if (outcome === "error") throw new Error("old session");
        return { sessionId: "one", turnId: "a", accepted: outcome !== "rejected" };
      });
      const pending = submit("stay within budget");
      expect(steer).toHaveBeenCalledWith("one", { expectedTurnId: "a", instruction: "stay within budget" });
      if (outcome === "caller changed") {
        act(() => {
          setGatewayCallerScope("new caller");
          setGatewayCallerScope("");
        });
      } else if (outcome === "selection changed") {
        selectedSessionRevisionRef.current++;
      } else {
        selectedSessionIntentRef.current = "two";
        act(() => root.update(<Harness sessionId="two" />));
      }
      gate.resolve();
      expect(await pending).toBe(outcome !== "error" && outcome !== "rejected");
      expect(notice).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    },
  );

  it("keeps the submitted turn ID through a rerender and requires a matching acceptance", async () => {
    const notice = vi.fn();
    let submit!: ReturnType<typeof useChatGoalActions>["handleSteerMidTurn"];
    function Harness({ id }: { id?: string }) {
      submit = useChatGoalActions({
        workspaceId: "workspace",
        selectedSessionId: "one",
        selectedSessionRevisionRef: { current: 0 },
        selectedSessionIntentRef: { current: "one" },
        expectedTurnId: id,
        pushLocalNotice: notice,
        setUiError: vi.fn(),
      } as unknown as Parameters<typeof useChatGoalActions>[0]).handleSteerMidTurn;
      return null;
    }
    act(() => {
      root = create(<Harness />);
    });
    expect(await submit("first")).toBe(false);
    expect(steer).not.toHaveBeenCalled();
    act(() => root.update(<Harness id="a" />));
    const beforeChange = submit;
    act(() => root.update(<Harness id="b" />));
    steer.mockResolvedValue({ sessionId: "one", turnId: "b", accepted: true });
    expect(await beforeChange("first")).toBe(false);
    expect(steer).toHaveBeenCalledWith("one", { expectedTurnId: "a", instruction: "first" });
    expect(notice).toHaveBeenLastCalledWith(expect.any(String), "warning", expect.any(Function));
    expect(await submit("second")).toBe(true);
    expect(steer).toHaveBeenLastCalledWith("one", { expectedTurnId: "b", instruction: "second" });
  });
});
