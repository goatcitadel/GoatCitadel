// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ChatFinishedWorkRecord, ChatFinishedWorkThingRecord, ChatThreadTurnRecord } from "@goatcitadel/contracts";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InspectorProvider } from "../../app/inspector";
import type { ChannelConversationContext } from "./channel-conversation";
import { ChatTranscript } from "./ChatTranscript";

vi.mock("./ChatLearnedFactNotice", () => ({ ChatLearnedFactNotices: () => null }));
vi.mock("./ChatLearnedSkillNotice", () => ({ ChatLearnedSkillNotices: () => null }));
vi.mock("./ChatWorkOverlaps", () => ({ ChatWorkOverlaps: () => null }));
vi.mock("./NativeMessageRenderer", () => ({
  NativeMessageRenderer: ({ content }: { content: string }) => <span>{content}</span>,
}));
const streamed = vi.hoisted(() => ({ preview: null as { turnId: string; visibleText: string } | null }));
vi.mock("@goatcitadel/mission-control-shared/state/chat-streaming-preview-store", () => ({
  useChatStreamingPreviewSnapshot: () => streamed.preview,
}));

const CHANGELOG: ChatFinishedWorkThingRecord = {
  text: "Add a line to the changelog",
  state: "unconfirmed",
  toolRunIds: [],
  reason: "No recorded result changes the changelog.",
  open: true,
};
const FIX: ChatFinishedWorkThingRecord = { text: "Fix the rounding bug", state: "shown", toolRunIds: ["run-1"] };

function reply(
  turnId: string,
  status: string,
  finishedWork?: ChatFinishedWorkRecord,
  answer = `Answer ${turnId}`,
): ChatThreadTurnRecord {
  return {
    turnId,
    userMessage: { messageId: `user-${turnId}`, content: `Request ${turnId}` },
    assistantMessage: answer ? { content: answer } : undefined,
    trace: { status, sessionId: "session-1", ...(finishedWork ? { routing: { finishedWork } } : {}) },
    toolRuns: [
      {
        toolRunId: "run-1",
        turnId,
        sessionId: "session-1",
        toolName: "fs.write",
        status: "executed",
        args: { path: "src/price.ts" },
      },
    ],
    citations: [],
    branch: { isSelectedPath: true },
  } as unknown as ChatThreadTurnRecord;
}

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  client.clear();
  streamed.preview = null;
});

function surface(turns: ChatThreadTurnRecord[], overrides: Record<string, unknown> = {}) {
  return {
    selectedSessionId: "session-1",
    workspaceId: "default",
    draft: "",
    canSend: true,
    onDraftChange: vi.fn(),
    onSend: vi.fn(),
    loading: false,
    historicalReadOnly: false,
    sending: false,
    pendingAttachments: [],
    commandSuggestions: [],
    thread: { sessionId: "session-1", turns },
    followOutput: true,
    hasActiveStream: false,
    composerRef: { current: null },
    onRefreshThread: vi.fn(),
    ...overrides,
  } as unknown as MissionThreadedActiveSessionSurfaceProps;
}
const running = (finishedWork: ChatFinishedWorkRecord | undefined, answer?: string) =>
  surface([reply("live", "running", finishedWork, answer)], { hasActiveStream: true, activeStreamingTurnId: "live" });

async function show(props: MissionThreadedActiveSessionSurfaceProps, channel?: ChannelConversationContext) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <InspectorProvider>
          <ChatTranscript props={props} channel={channel} />
        </InspectorProvider>
      </QueryClientProvider>,
    ),
  );
}
const badges = () => [...container.querySelectorAll('[data-tone="running"]')].map((badge) => badge.textContent);
const announced = () => container.querySelector('[aria-label="Messages"] > [role="status"]')?.textContent;
const continueButtons = () =>
  [...container.querySelectorAll("button")].filter((button) => button.textContent === "Continue");
/** The line and its button arrive with their own chunks. */
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 50))));

describe("while a finished reply is compared with its request", () => {
  it("says what happens beside the answer, once aloud, and lists what is still to do", async () => {
    await show(running(undefined));
    expect(badges()).toContain("Responding");

    await show(running({ phase: "checking", things: [] }));
    expect(badges()).toContain("Checking the work");
    expect(badges()).not.toContain("Responding");
    expect(announced()).toBe("Checking the work.");
    expect(container.textContent).toContain("Answer live");
    expect(container.textContent).not.toContain("Still to do");

    const tests = { ...CHANGELOG, text: "Run the tests." };
    const said = { ...CHANGELOG, text: "All tests pass", claim: true };
    await show(
      running(
        {
          phase: "continuing",
          comparison: "made",
          things: [FIX, tests, CHANGELOG, said],
          earlier: { answer: "Answer live", comparedResults: 1 },
        },
        "",
      ),
    );
    await vi.waitFor(() =>
      expect(container.textContent).toContain("Still to do: Run the tests; Add a line to the changelog"),
    );
    expect(badges()).toContain("Finishing what's missing");
    expect(announced()).toBe("Finishing what's missing.");
    expect(container.textContent).not.toContain("All tests pass");
    expect(container.textContent).not.toContain("Not confirmed");
    expect(container.querySelectorAll('[aria-label="Messages"] > [role="status"]')).toHaveLength(1);
  });

  const goesOn = (comparison: "made" | "unavailable"): ChatFinishedWorkRecord => ({
    phase: "continuing",
    comparison,
    things: [FIX, CHANGELOG],
    earlier: { answer: "I fixed the rounding.", comparedResults: 1 },
  });

  const replyText = () => container.querySelector("[data-turn-answer]")?.textContent;

  it.each<[string, ChatFinishedWorkRecord["phase"], string, string]>([
    ["what was said before a tool call", "checking", "Let me look.I fixed the rounding.", "I fixed the rounding."],
    [
      "both answers until the message is saved",
      "finished",
      "I fixed it.\n\nI fixed the rounding.",
      "I fixed the rounding.",
    ],
    ["text that starts again", "continuing", "I fixed", "I fixed the rounding."],
    ["no text any more", "continuing", "", "I fixed the rounding."],
    ["newer text below it", "continuing", "I fixed the rounding.\n\nNow", "I fixed the rounding.\n\nNow"],
  ])("keeps the finished answer on screen while the stream brings %s", async (_name, phase, visibleText, expected) => {
    streamed.preview = { turnId: "live", visibleText };
    await show(running({ ...goesOn("made"), phase }, ""));
    expect(replyText()).toBe(expected);
  });

  it("shows the final text as soon as it is there, also when it is shorter", async () => {
    streamed.preview = { turnId: "live", visibleText: "Done" };
    await show(running({ ...goesOn("made"), phase: "checking" }, "Done now."));
    expect(replyText()).toBe("Done");
    streamed.preview = null;
    await show(running(goesOn("made"), "Done now."));
    expect(replyText()).toBe("Done now.");
  });

  it.each(["waiting_for_approval", "waiting_for_input"])(
    "shows the finished answer while the further work waits: %s",
    async (status) => {
      await show(surface([reply("waits", status, goesOn("made"), "")]));
      expect(replyText()).toBe("I fixed the rounding.");
      expect(container.textContent).not.toContain("Not confirmed");
      expect(continueButtons()).toHaveLength(0);
    },
  );

  it("only responds when it goes on because of a message you sent meanwhile", async () => {
    await show(running(goesOn("unavailable"), ""));
    await settle();
    expect(badges()).toContain("Responding");
    expect(container.textContent).not.toContain("Still to do");
    expect(container.textContent).toContain("I fixed the rounding.");
  });
});

describe("under a finished reply", () => {
  it("names the thing that isn't confirmed, and Continue asks for exactly that", async () => {
    const turns = [reply("done", "completed", { phase: "finished", comparison: "made", things: [FIX, CHANGELOG] })];
    const props = surface(turns);
    await show(props);
    await vi.waitFor(() => expect(continueButtons()).toHaveLength(1));
    expect(container.textContent).toContain("Not confirmed: Add a line to the changelog");
    expect(container.textContent).not.toContain("may be incomplete");

    await act(async () => continueButtons()[0]!.click());
    const message = "Finish what is missing: Add a line to the changelog";
    expect(props.onDraftChange).toHaveBeenCalledExactlyOnceWith(message);
    await show({ ...props, draft: message } as MissionThreadedActiveSessionSurfaceProps);
    await vi.waitFor(() => expect(props.onSend).toHaveBeenCalledTimes(1));
  });

  it("says what isn't finished, and Continue asks for it, without calling the reply done or cut short", async () => {
    const tests: ChatFinishedWorkThingRecord = {
      text: "Run the tests",
      state: "not_done",
      toolRunIds: ["run-1"],
      reason: "The tests failed the last time they ran.",
      open: true,
    };
    const record: ChatFinishedWorkRecord = { phase: "finished", comparison: "made", things: [FIX, tests] };
    const props = surface([reply("done", "completed", record)]);
    await show(props);
    await vi.waitFor(() => expect(continueButtons()).toHaveLength(1));
    expect(container.textContent).toContain("Not finished: Run the tests");
    expect(container.textContent).toContain("Replied");
    expect(container.textContent).not.toMatch(/may be incomplete|Not confirmed/u);
    await act(async () => continueButtons()[0]!.click());
    expect(props.onDraftChange).toHaveBeenCalledExactlyOnceWith("Finish what is missing: Run the tests");
  });

  it("offers no Continue when the reply asks you something first", async () => {
    const things = [FIX, { text: "Publish the package", state: "waiting" as const, toolRunIds: [] }];
    await show(surface([reply("asks", "completed", { phase: "finished", comparison: "made", things })]));
    await vi.waitFor(() => expect(container.textContent).toContain("Waits for your answer: Publish the package"));
    await settle();
    expect(continueButtons()).toHaveLength(0);
  });

  it.each<[string, ChatFinishedWorkRecord | undefined]>([
    ["everything is shown", { phase: "finished", comparison: "made", things: [FIX] }],
    ["the reply is from before the feature", undefined],
  ])("shows nothing when %s", async (_name, record) => {
    await show(surface([reply("done", "completed", record)]));
    await settle();
    expect(container.textContent).not.toContain("Not confirmed");
    expect(continueButtons()).toHaveLength(0);
  });

  it("keeps the line on an older reply, without Continue", async () => {
    const record: ChatFinishedWorkRecord = { phase: "finished", comparison: "made", things: [CHANGELOG] };
    await show(surface([reply("old", "completed", record), reply("new", "completed")]));
    await vi.waitFor(() => expect(container.textContent).toContain("Not confirmed: Add a line to the changelog"));
    await settle();
    expect(continueButtons()).toHaveLength(0);
  });

  it.each<[string, object]>([
    ["its own limit", { replyStop: "user_limit", failureClass: "turn_budget_exceeded", message: "Your limit." }],
    ["the provider", { failureClass: "provider_timeout", message: "The model took too long." }],
  ])("offers Continue once for a reply that %s ended early", async (_name, failure) => {
    const record: ChatFinishedWorkRecord = { phase: "finished", comparison: "made", things: [FIX, CHANGELOG] };
    const early = reply("early", "partial", record);
    const props = surface([{ ...early, trace: { ...early.trace, failure } } as unknown as ChatThreadTurnRecord]);
    await show(props);
    await vi.waitFor(() => expect(container.textContent).toContain("Not confirmed: Add a line to the changelog"));
    await vi.waitFor(() => expect(continueButtons()).toHaveLength(1));
    await settle();
    expect(continueButtons()).toHaveLength(1);
    await act(async () => continueButtons()[0]!.click());
    expect(props.onDraftChange).toHaveBeenCalledExactlyOnceWith("Finish what is missing: Add a line to the changelog");
  });

  it("offers no Continue where a message would go out through a channel", async () => {
    const record: ChatFinishedWorkRecord = { phase: "finished", comparison: "made", things: [CHANGELOG] };
    const channel = { channelLabel: "Telegram", kind: "direct", title: "Sam", own: false } as never;
    await show(surface([reply("done", "completed", record)]), channel);
    await vi.waitFor(() => expect(container.textContent).toContain("Not confirmed: Add a line to the changelog"));
    await settle();
    expect(continueButtons()).toHaveLength(0);
  });

  it("offers no Continue for something it can't do again", async () => {
    const { open: _open, ...unsafe } = CHANGELOG;
    const record: ChatFinishedWorkRecord = { phase: "finished", comparison: "made", things: [unsafe] };
    await show(surface([reply("done", "completed", record)]));
    await vi.waitFor(() => expect(container.textContent).toContain("Not confirmed: Add a line to the changelog"));
    await settle();
    expect(continueButtons()).toHaveLength(0);
  });

  it("names nothing on a reply that was stopped during the further work", async () => {
    const record: ChatFinishedWorkRecord = {
      phase: "continuing",
      comparison: "made",
      things: [FIX, CHANGELOG],
      earlier: { answer: "Answer", comparedResults: 1 },
    };
    const props = surface([reply("stopped", "cancelled", record)]);
    await show(props);
    await vi.waitFor(() => expect(continueButtons()).toHaveLength(1));
    expect(container.textContent).not.toContain("Not confirmed");
    expect(container.textContent).not.toContain("Still to do");
    await act(async () => continueButtons()[0]!.click());
    expect(props.onDraftChange).toHaveBeenCalledExactlyOnceWith("Continue from where you stopped.");
  });
});
