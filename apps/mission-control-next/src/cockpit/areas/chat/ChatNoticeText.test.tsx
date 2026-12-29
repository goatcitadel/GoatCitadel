// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ChatThreadTurnRecord } from "@goatcitadel/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatTranscriptNotices } from "./ChatTranscriptNotices";

const load = vi.hoisted(() => vi.fn(() => Promise.reject(new Error("This file left with the last update."))));
vi.mock("./ChatLaterNotices", load);

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  load.mockClear();
});

const show = async (props: Partial<ComponentProps<typeof ChatTranscriptNotices>>) => {
  await act(async () => root.render(<ChatTranscriptNotices notices={[]} selectedSessionId="chat 1" {...props} />));
  await vi.waitFor(() => expect(load).toHaveBeenCalled());
  await act(async () => vi.dynamicImportSettled());
};

it("suppresses only the routine approval wait covered by the current decision card", async () => {
  const turn = {
    turnId: "t",
    trace: { sessionId: "chat 1", status: "waiting_for_approval", pendingApprovalSummary: { approvalId: "a" } },
    toolRuns: [],
  } as unknown as ChatThreadTurnRecord;
  const wait = {
    id: "lifecycle-approval-t",
    tone: "neutral" as const,
    content: "Waiting for your approval.",
    timestamp: "2026-12-25T00:00:00.000Z",
  };
  const render = async (pendingApprovalId: string) =>
    act(async () =>
      root.render(
        <ChatTranscriptNotices
          selectedSessionId="chat 1"
          pendingApprovalId={pendingApprovalId}
          turn={turn}
          notices={[wait, { ...wait, id: "warning", tone: "warning", content: "Check the action." }]}
        />,
      ),
    );
  await render("another-approval");
  expect(container.textContent).toContain(wait.content);
  await render("a");
  expect(container.textContent).not.toContain(wait.content);
  expect(container.textContent).toContain("Check the action.");
});

describe("the notice area when its later file can't load", () => {
  it("shows a command list as plain text", async () => {
    const content = "Command completed: /new - Start a fresh session.\n/help - Show command catalog.";
    await show({ notices: [{ id: "help", tone: "success", content, timestamp: "2026-12-25T00:00:00.000Z" }] });
    expect(container.textContent).toBe(content);
  });

  it("goes on without the work of other chats", async () => {
    const turn = { turnId: "turn 1", toolRuns: [{}], trace: { sessionId: "chat 1", status: "running" } };
    await show({ turn: turn as unknown as ChatThreadTurnRecord });
    expect(container.textContent).toBe("");
  });
});
