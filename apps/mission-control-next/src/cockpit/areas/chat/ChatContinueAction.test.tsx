// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatThreadTurnRecord } from "@goatcitadel/contracts";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { ChatContinueAction } from "./ChatContinueAction";
import { CONTINUE_MESSAGE } from "./chat-continue";

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const stopped = (status = "cancelled", content = "Partial text") =>
  ({ turnId: "t1", trace: { status }, assistantMessage: { content } }) as unknown as ChatThreadTurnRecord;

const partial = (replyStop?: string) =>
  ({
    turnId: "t1",
    trace: {
      status: "partial",
      failure: { failureClass: "turn_budget_exceeded", message: "It ended early.", replyStop },
    },
    assistantMessage: { content: "What I found" },
  }) as unknown as ChatThreadTurnRecord;

function props(over: Record<string, unknown> = {}) {
  return {
    draft: "",
    canSend: true,
    sending: false,
    hasActiveStream: false,
    historicalReadOnly: false,
    pendingAttachments: [],
    commandSuggestions: [],
    selectedSessionId: "s1",
    onDraftChange: vi.fn(),
    onSend: vi.fn(),
    ...over,
  } as unknown as MissionThreadedActiveSessionSurfaceProps;
}

function render(turn: ChatThreadTurnRecord, isLatest: boolean, p: MissionThreadedActiveSessionSurfaceProps) {
  act(() => root.render(<ChatContinueAction turn={turn} isLatest={isLatest} actions={p} />));
}
const button = () => container.querySelector("button");

describe("ChatContinueAction visibility", () => {
  it("shows on the latest stopped turn that kept text", () => {
    render(stopped(), true, props());
    expect(button()?.textContent).toBe("Continue");
  });
  it.each(["user_limit", "context_full"])("shows on a reply that ended early: %s", (replyStop) => {
    render(partial(replyStop), true, props());
    expect(button()?.textContent).toBe("Continue");
  });
  it.each([
    ["a partial turn that failed on its own", partial(), true, {}],
    ["an older turn", stopped(), false, {}],
    ["a completed turn", stopped("completed"), true, {}],
    ["a stopped turn with no text", stopped("cancelled", "  "), true, {}],
    ["while sending", stopped(), true, { sending: true }],
    ["while a stream runs", stopped(), true, { hasActiveStream: true }],
    ["with a pending approval", stopped(), true, { pendingApproval: { approvalId: "a" } }],
    ["in a read-only view", stopped(), true, { historicalReadOnly: true }],
    ["with a draft in the composer", stopped(), true, { draft: "my own text" }],
  ])("is hidden for %s", (_name, turn, latest, over) => {
    render(turn, latest, props(over));
    expect(button()).toBeNull();
  });
});

describe("ChatContinueAction click", () => {
  it("puts the continuation in the composer, then sends through the normal handler", () => {
    const p = props();
    render(stopped(), true, p);
    act(() => button()?.click());
    expect(p.onDraftChange).toHaveBeenCalledWith(CONTINUE_MESSAGE);
    expect(p.onSend).not.toHaveBeenCalled();
    render(stopped(), true, { ...p, draft: CONTINUE_MESSAGE });
    expect(p.onSend).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a coding run", "Fix Example.ps1 and run tests.ps1."],
    ["a coding run that was continued before", `Fix Example.ps1 and run tests.ps1.\n\n${CONTINUE_MESSAGE}`],
  ])("repeats the request of %s, because its words make the follow-up a coding run too", (_name, content) => {
    const message = `Fix Example.ps1 and run tests.ps1.\n\n${CONTINUE_MESSAGE}`;
    const p = props();
    const run = partial("user_limit");
    const turn = { ...run, userMessage: { content }, trace: { ...run.trace, routing: { codingRun: {} } } } as never;
    render(turn, true, p);
    act(() => button()?.click());
    expect(p.onDraftChange).toHaveBeenCalledWith(message);
    render(turn, true, { ...p, draft: message });
    expect(p.onSend).toHaveBeenCalledTimes(1);
  });

  it("keeps the same words where they are part of a coding request", () => {
    const content = `Make parser.ts accept this input:\n\n${CONTINUE_MESSAGE}\n\nThen run tests.ps1.`;
    const run = partial("user_limit");
    const p = props();
    render({ ...run, userMessage: { content }, trace: { ...run.trace, routing: { codingRun: {} } } } as never, true, p);
    act(() => button()?.click());
    expect(p.onDraftChange).toHaveBeenCalledWith(`${content}\n\n${CONTINUE_MESSAGE}`);
  });

  it("leaves the message in the composer when sending became blocked", () => {
    const p = props();
    render(stopped(), true, p);
    act(() => button()?.click());
    render(stopped(), true, { ...p, draft: CONTINUE_MESSAGE, pendingApproval: { approvalId: "a" } } as never);
    expect(p.onSend).not.toHaveBeenCalled();
  });
});
