// @vitest-environment happy-dom
import { act, useCallback } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { MissionThreadedRenderSurfaceInput } from "@goatcitadel/threaded-surface-core";
import { UiPreferencesProvider, useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { expect, it, vi } from "vitest";
import { InspectorContext, type InspectorApi } from "../../app/inspector-context";
import { ChatAreaView } from "./ChatArea";
import { InspectorProvider, InspectorPanel, useInspector } from "../../app/inspector";

vi.mock("./ChatLearnedFactNotice", () => ({ ChatLearnedFactNotices: () => null }));
vi.mock("./ChatLearnedSkillNotice", () => ({ ChatLearnedSkillNotices: () => null }));
vi.mock("./ThreadList", () => ({ ThreadList: () => null }));
vi.mock("./SelectedThreadActivity", () => ({ SelectedThreadActivity: () => null }));
vi.mock("./ChatContextFullNotice", () => ({ ChatContextFullNotice: () => null }));
vi.mock("./ChatTextComposer", () => ({ ChatTextComposer: () => null }));
vi.mock("./ChatSessionControls", () => ({ ChatSessionTitle: () => null, ChatSessionOverflow: () => null }));
vi.mock("./ChatTranscript", () => ({
  ChatTranscript: ({
    props,
    onInspectTurn,
  }: {
    props: { selectedSessionId: string };
    onInspectTurn: (id: string) => void;
  }) => (
    <button type="button" onClick={() => onInspectTurn(`${props.selectedSessionId}-turn`)}>
      Inspect exact turn
    </button>
  ),
}));
vi.mock("./ChatInspector", () => ({
  ChatInspector: ({
    input,
    targetTurnId,
    initialTab,
  }: {
    input: MissionThreadedRenderSurfaceInput;
    targetTurnId: string | null;
    initialTab: string;
  }) => (
    <p>
      {input.sessionRail.selectedSessionId}:{targetTurnId ?? "latest"}:{initialTab}
    </p>
  ),
}));
let preferences: ReturnType<typeof useUiPreferences>;
function Scope() {
  preferences = useUiPreferences();
  return null;
}
// Minimal rendering-only controller fixture; every runtime/mutation leaf is replaced above.
function input(id: string, extra: Record<string, unknown> = {}): MissionThreadedRenderSurfaceInput {
  return {
    sessionRail: { selectedSessionId: id, missionSessions: [], onCreateSession: vi.fn(), creatingSession: false },
    activeSessionSurfaceProps: {
      selectedSessionId: id,
      notices: [],
      sessionTitle: id,
      onSelectTurn: vi.fn(),
      thread: { turns: [] },
      ...extra,
    },
  } as unknown as MissionThreadedRenderSurfaceInput;
}
it("reveals supervised work once without taking the draft, and collapses instead of becoming a modal on resize", async () => {
  let wide = true;
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", (media: string) => ({
    media,
    get matches() {
      if (media === "(width >= 1280px)") return wide;
      return !wide && (media === "(width < 1280px)" || media === "(width < 1024px)");
    },
    addEventListener: (_: string, f: () => void) => listeners.add(f),
    removeEventListener: (_: string, f: () => void) => listeners.delete(f),
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["system", "onboarding"], { completed: true });
  const container = document.createElement("div");
  const draft = document.createElement("textarea");
  document.body.append(draft, container);
  draft.focus();
  const root = createRoot(container);
  const updates = vi.fn();
  function ObservedChat({ input }: { input: MissionThreadedRenderSurfaceInput }) {
    const api = useInspector();
    const { updateIfOpen } = api;
    const update = useCallback<InspectorApi["updateIfOpen"]>(
      (source, content) => {
        updates(source);
        updateIfOpen(source, content);
      },
      [updateIfOpen],
    );
    return (
      <InspectorContext.Provider value={{ ...api, updateIfOpen: update }}>
        <ChatAreaView input={input} />
      </InspectorContext.Provider>
    );
  }
  const render = (turnId: string) =>
    root.render(
      <QueryClientProvider client={client}>
        <UiPreferencesProvider>
          <InspectorProvider>
            <ObservedChat
              input={input("a", {
                workspaceId: "default",
                thread: {
                  sessionId: "a",
                  turns: [
                    {
                      turnId,
                      branch: { isSelectedPath: true },
                      trace: { turnId, sessionId: "a", status: "waiting_for_approval" },
                      toolRuns: [],
                      citations: [],
                    },
                  ],
                },
              })}
            />
            <InspectorPanel />
          </InspectorProvider>
        </UiPreferencesProvider>
      </QueryClientProvider>,
    );
  const panel = () => document.querySelector('[aria-label="Inspector: Current work"]');
  try {
    await act(async () => render("one"));
    expect(panel()).not.toBeNull();
    expect(updates).not.toHaveBeenCalled();
    await act(async () => render("one"));
    expect(updates).toHaveBeenCalledExactlyOnceWith("chat-work");
    expect(document.activeElement).toBe(draft);
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Close inspector"]')!.click());
    await act(async () => render("one"));
    expect(panel()).toBeNull();
    await act(async () => render("two"));
    expect(panel()).not.toBeNull();
    await act(async () => {
      wide = false;
      listeners.forEach((f) => f());
    });
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(draft);
    expect(container.querySelector<HTMLButtonElement>('button[aria-label^="Current work"]')?.hidden).toBe(false);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    draft.remove();
    client.clear();
    vi.unstubAllGlobals();
  }
});

it("registers B/latest after inspecting A/turn and drops the target again on same-ID workspace change", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["system", "onboarding"], { completed: true });
  const render = (id: string) => (
    <QueryClientProvider client={client}>
      <UiPreferencesProvider>
        <InspectorProvider>
          <Scope />
          <ChatAreaView input={input(id)} />
          <InspectorPanel />
        </InspectorProvider>
      </UiPreferencesProvider>
    </QueryClientProvider>
  );
  const key = () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "i", ctrlKey: true }));
  };
  const inspect = () =>
    [...container.querySelectorAll("button")].find((button) => button.textContent === "Inspect exact turn")!;
  try {
    await act(async () => {
      root.render(render("a"));
    });
    await act(async () => {
      inspect().click();
    });
    expect(document.body.textContent).toContain("a:a-turn:turn");
    await act(async () => {
      key();
      root.render(render("b"));
    });
    await act(async () => {
      key();
    });
    expect(document.body.textContent).toContain("b:latest:turn");
    expect(document.body.textContent).not.toContain("a-turn");
    await act(async () => {
      inspect().click();
    });
    expect(document.body.textContent).toContain("b:b-turn:turn");
    await act(async () => {
      preferences.setActiveScope({ citadelId: "foreign", workspaceId: "foreign" });
    });
    expect(document.body.querySelector('[data-inspector-body="true"]')).toBeNull();
    await act(async () => {
      key();
    });
    expect(document.body.textContent).toContain("b:latest:turn");
    expect(document.body.textContent).not.toContain("b-turn");
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    client.clear();
  }
});

it("opens the Inspect panel on Message for an ordinary turn", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["system", "onboarding"], { completed: true });
  let inspector: ReturnType<typeof useInspector> | undefined;
  function Probe() {
    inspector = useInspector();
    return null;
  }
  const ordinary = { turnId: "plain", branch: { isSelectedPath: true } };
  const withRun = { turnId: "delegated", branch: { isSelectedPath: true } };
  const render = (surface: MissionThreadedRenderSurfaceInput) => (
    <QueryClientProvider client={client}>
      <UiPreferencesProvider>
        <InspectorProvider>
          <Probe />
          <ChatAreaView input={surface} />
          <InspectorPanel />
        </InspectorProvider>
      </UiPreferencesProvider>
    </QueryClientProvider>
  );
  const inspectButton = () => container.querySelector<HTMLButtonElement>('button[aria-label="Inspect"]')!;
  try {
    await act(async () => {
      root.render(render(input("a", { thread: { turns: [ordinary] } })));
    });
    await act(async () => {
      inspectButton().click();
    });
    // The header's Inspect opens the Chat inspector on the Message tab for an ordinary latest turn.
    expect(inspector?.content?.source).toBe("chat");
    expect(document.body.textContent).toContain("a:latest:turn");
    // A press on Inspect hands focus to the panel (U-GL-039).
    expect(document.activeElement?.closest("aside")).not.toBeNull();
    const updated = input("a", {
      thread: { turns: [ordinary, withRun] },
      delegationRun: { attachedTurnId: "delegated" },
    });
    // Refreshing the registered details body must not change its initial tab
    // and reset the operator's current tab while the inspector is open.
    await act(async () => root.render(render(updated)));
    expect(document.body.textContent).toContain("a:latest:turn");
    await act(async () => {
      inspectButton().click();
    });
    // Only a turn with an attached run opens on Run.
    await act(async () => {
      inspectButton().click();
    });
    expect(document.body.textContent).toContain("a:latest:run");
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    client.clear();
  }
});
