// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ChatThreadTurnRecord } from "@goatcitadel/contracts";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InspectorProvider } from "../../app/inspector";
import { ChatTranscript } from "./ChatTranscript";

vi.mock("./ChatLearnedFactNotice", () => ({ ChatLearnedFactNotices: () => null }));
vi.mock("./ChatLearnedSkillNotice", () => ({ ChatLearnedSkillNotices: () => null }));
vi.mock("@goatcitadel/mission-control-shared/api/approvals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@goatcitadel/mission-control-shared/api/approvals")>()),
  fetchApproval: vi.fn(() => new Promise(() => {})),
}));
vi.mock("./NativeMessageRenderer", () => ({
  NativeMessageRenderer: ({ content }: { content: string }) => <span>{content}</span>,
}));
vi.mock("@goatcitadel/mission-control-shared/state/chat-streaming-preview-store", () => ({
  useChatStreamingPreviewSnapshot: () => null,
}));

function turn(turnId: string): ChatThreadTurnRecord {
  return {
    turnId,
    userMessage: { messageId: `user-${turnId}`, content: `User ${turnId}` },
    assistantMessage: { content: `Assistant ${turnId}` },
    trace: { status: "completed" },
    toolRuns: [],
    citations: [],
    branch: { isSelectedPath: true },
  } as unknown as ChatThreadTurnRecord;
}

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
let composer: HTMLTextAreaElement;
function props(overrides: Partial<MissionThreadedActiveSessionSurfaceProps> = {}) {
  return {
    selectedSessionId: "session-1",
    workspaceId: "default",
    draft: "",
    onDraftChange: vi.fn(),
    loading: false,
    historicalReadOnly: false,
    sending: false,
    thread: { sessionId: "session-1", turns: [] },
    followOutput: true,
    hasActiveStream: false,
    composerRef: { current: composer },
    onRefreshThread: vi.fn(),
    ...overrides,
  } as unknown as MissionThreadedActiveSessionSurfaceProps;
}
function render(node: ReactNode) {
  return act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <InspectorProvider>{node}</InspectorProvider>
      </QueryClientProvider>,
    ),
  );
}
beforeEach(() => {
  container = document.createElement("div");
  composer = document.createElement("textarea");
  document.body.append(container, composer);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  composer.remove();
  client.clear();
});

it("shows only the pending turn while the first message sends (CH-04)", async () => {
  await render(
    <ChatTranscript
      props={props({
        optimisticUserMessage: { content: "First question", canonicalMessageId: "user-new" } as never,
      })}
    />,
  );
  // The message being sent is a user bubble with a Sending badge, not a line of grey text.
  const bubble = container.querySelector(".cockpit-chat-user-bubble")!;
  expect(bubble.textContent).toContain("First question");
  expect(bubble.querySelector('[data-tone="running"]')?.textContent).toBe("Sending");
  expect(container.textContent).not.toContain("No messages in this view.");
});

it("says messages can't load while the Gateway is unreachable instead of calling the view empty (CH-04)", async () => {
  await render(<ChatTranscript gatewayUnavailable props={props()} />);
  expect(container.textContent).toContain("Messages can’t load while GoatCitadel is unreachable.");
  expect(container.textContent).not.toContain("No messages in this view.");
});

it("offers Reload conversation when the conversation is unavailable (CH-22)", async () => {
  const onRefreshThread = vi.fn();
  await render(<ChatTranscript props={props({ thread: null, onRefreshThread })} />);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("This conversation couldn’t load.");
  const reload = [...container.querySelectorAll("button")].find((b) => b.textContent === "Reload conversation")!;
  await act(async () => reload.click());
  expect(onRefreshThread).toHaveBeenCalledTimes(1);
});

it("mentions a decision at the end of a response only when one is waiting (CH-10)", async () => {
  const thread = { sessionId: "session-1", turns: [turn("t1")] } as never;
  const status = () => container.querySelector('[aria-label="Messages"] > [role="status"]')?.textContent;
  await render(<ChatTranscript props={props({ thread, hasActiveStream: true })} />);
  await render(<ChatTranscript props={props({ thread, hasActiveStream: false })} />);
  expect(status()).toBe("Response ended.");
  await render(<ChatTranscript props={props({ thread, hasActiveStream: true })} />);
  await render(
    <ChatTranscript
      props={props({
        thread,
        hasActiveStream: false,
        pendingApproval: { approvalId: "a", riskLevel: "safe" } as never,
      })}
    />,
  );
  expect(status()).toBe("Response ended. A decision is waiting for you.");
});

it("announces a durable turn and its waiting approval only on transitions", async () => {
  const item = turn("durable");
  const thread = { sessionId: "session-1", turns: [item] } as never;
  const status = () => container.querySelector('[aria-label="Messages"] > [role="status"]')!;
  item.trace.status = "queued";
  await render(<ChatTranscript props={props({ thread })} />);
  expect(status().textContent).toBe("");
  item.trace.status = "running";
  await render(<ChatTranscript props={props({ thread })} />);
  expect(status().textContent).toBe("Work is running.");
  item.trace.status = "waiting_for_approval";
  const pendingApproval = { approvalId: "a", riskLevel: "safe" } as never;
  await render(<ChatTranscript props={props({ thread, pendingApproval })} />);
  expect(status().textContent).toBe("An approval is waiting for you.");
  const text = status().firstChild;
  await render(<ChatTranscript props={props({ thread, pendingApproval })} />);
  expect(status().firstChild).toBe(text);
  item.trace.status = "cancelled";
  await render(<ChatTranscript props={props({ thread })} />);
  expect(status().textContent).toBe("Response stopped.");
});

it("names the waiting approval on Jump to latest, and moves focus to its card (CH-18)", async () => {
  const thread = { sessionId: "session-1", turns: [turn("t1")] } as never;
  await render(
    <ChatTranscript
      props={props({ thread, followOutput: false, pendingApproval: { approvalId: "a", riskLevel: "safe" } as never })}
    />,
  );
  const jump = await vi.waitFor(() => {
    const button = [...container.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Jump to"));
    expect(button?.textContent).toBe("Jump to the approval waiting for you");
    return button!;
  });
  jump.focus();
  await act(async () => {
    jump.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(document.activeElement?.hasAttribute("data-chat-waiting-decision")).toBe(true);
});

it("keeps Jump to latest, and moves focus to the composer, when no decision is waiting (CH-18)", async () => {
  const thread = { sessionId: "session-1", turns: [turn("t1")] } as never;
  await render(<ChatTranscript props={props({ thread, followOutput: false })} />);
  const jump = [...container.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Jump to"))!;
  expect(jump.textContent).toBe("Jump to latest");
  jump.focus();
  await act(async () => {
    jump.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(document.activeElement).toBe(composer);
});
