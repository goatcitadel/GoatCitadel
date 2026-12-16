import type { ChatThreadResponse } from "@goatcitadel/contracts";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveChatSteerTurnId } from "./chat-page-pure-helpers";
import { useChatGoalActions } from "./useChatGoalActions";

const steer = vi.hoisted(() => vi.fn());
vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({ steerChatSession: steer }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("the intended Chat turn", () => {
  let root: ReactTestRenderer;
  afterEach(() => {
    if (root) act(() => root.unmount());
    vi.clearAllMocks();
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
  });

  it("keeps the submitted turn ID through a rerender and requires a matching acceptance", async () => {
    const notice = vi.fn();
    let submit!: ReturnType<typeof useChatGoalActions>["handleSteerMidTurn"];
    function Harness({ id }: { id?: string }) {
      submit = useChatGoalActions({
        selectedSessionId: "one",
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
    expect(notice).toHaveBeenLastCalledWith(expect.any(String), "warning");
    expect(await submit("second")).toBe(true);
    expect(steer).toHaveBeenLastCalledWith("one", { expectedTurnId: "b", instruction: "second" });
  });
});
