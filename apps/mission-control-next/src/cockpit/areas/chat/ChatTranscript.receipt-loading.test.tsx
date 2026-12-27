// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { expect, it, vi } from "vitest";
import { InspectorProvider } from "../../app/inspector";
import { ChatTranscript } from "./ChatTranscript";

vi.mock("./ChatLearnedFactNotice", () => ({ ChatLearnedFactNotices: () => null }));
vi.mock("./ChatLearnedSkillNotice", () => ({ ChatLearnedSkillNotices: () => null }));
vi.mock("./NativeMessageRenderer", () => ({ NativeMessageRenderer: () => null }));
// The receipt's code is still on its way.
vi.mock("./ChatTurnAnnotations", () => new Promise(() => {}));

it.each([
  ["was not compared with its request", undefined, "Done"],
  ["left something open", "not_done", "Replied"],
  ["may have left something open", "unconfirmed", "Replied"],
])("doesn't call a reply done before its receipt can say so: %s", async (_name, state, label) => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const things = [{ text: "Run the tests", state, toolRunIds: [] }];
  const turn = {
    turnId: "turn-1",
    userMessage: { messageId: "user-1", content: "Fix the rounding and run the tests." },
    assistantMessage: { content: "I fixed the rounding." },
    trace: { status: "completed", ...(state ? { routing: { finishedWork: { phase: "finished", things } } } : {}) },
    toolRuns: [],
    citations: [],
    branch: { isSelectedPath: true },
  };
  const props = {
    selectedSessionId: "session-1",
    workspaceId: "default",
    draft: "",
    thread: { sessionId: "session-1", turns: [turn] },
    followOutput: true,
    composerRef: { current: null },
  } as unknown as MissionThreadedActiveSessionSurfaceProps;
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <InspectorProvider>
            <ChatTranscript props={props} />
          </InspectorProvider>
        </QueryClientProvider>,
      ),
    );
    expect(container.textContent).toContain(label);
    expect(container.textContent?.includes("Done")).toBe(label === "Done");
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
