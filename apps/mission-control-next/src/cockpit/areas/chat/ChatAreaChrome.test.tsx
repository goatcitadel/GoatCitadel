// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RESPONSIVE_QUERIES } from "@goatcitadel/mission-control-shared/hooks/responsive-breakpoints";
import type { ChatSessionRecord, OnboardingState } from "@goatcitadel/contracts";
import { onboardingFixture } from "../../../features/native-routes/settings/onboarding.test-support";
import type { MissionThreadedRenderSurfaceInput } from "@goatcitadel/threaded-surface-core";
import { ScopeLineProvider } from "../../app/scope-line";
import { ChatHeaderSubtitle, ChatSessionHeader } from "./ChatAreaChrome";
import { ChatEmptyState, ChatSetupBanner, ChatSetupGate } from "./ChatSetupViews";
import type { ChannelConversationContext } from "./channel-conversation";

const media = vi.hoisted(() => ({ phone: false, workspace: "ready" }));
vi.mock("@goatcitadel/mission-control-shared/hooks/useMediaQuery", () => ({
  useMediaQuery: (query: string) =>
    media.phone && (query === RESPONSIVE_QUERIES.phone || query === RESPONSIVE_QUERIES.belowDesktop),
}));

vi.mock("../../data/use-citadel-name", () => ({ useCitadelNameRead: () => ({ phase: "ready", name: "Personal" }) }));
vi.mock("../../data/use-workspace-name", () => ({
  useWorkspaceNameRead: () => ({ phase: media.workspace, name: "Sandbox" }),
}));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeCitadelId: "personal", activeWorkspaceId: "sandbox" }),
}));

const outage = vi.hoisted(() => ({ recover: vi.fn() }));
vi.mock("./use-chat-outage-recovery", () => ({ useChatOutageRecovery: outage.recover }));

vi.mock("../../data/use-model-label", () => ({
  useModelLabel: (providerId?: string, modelId?: string) =>
    providerId === "anthropic" && modelId === "claude-sonnet" ? "Claude Sonnet · Anthropic" : "Unknown model",
}));

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  media.phone = false;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const session = {
  sessionId: "session-1",
  workspaceId: "workspace-a",
  title: "Release notes",
  lifecycleStatus: "active",
  activity: {
    turnCounts: { queued: 0, running: 0, waiting_for_tool: 0, waiting_for_approval: 0, waiting_for_user_input: 0 },
    latestTurn: null,
    observedAt: "2026-10-10T08:00:00.000Z",
  },
} as unknown as ChatSessionRecord;

function input(): MissionThreadedRenderSurfaceInput {
  return {
    sessionRail: {
      missionSessions: [session],
      externalSessions: [],
      selectedSessionId: "session-1",
      historyView: "active",
      loading: false,
      creatingSession: false,
      hasMoreSessions: false,
      loadingMoreSessions: false,
      renderSessionLabel: (sessionId: string) => sessionId,
      onSelectSession: vi.fn(),
      onHistoryViewChange: vi.fn(),
      onCreateSession: vi.fn(),
    },
    contextDockProps: null,
    activeSessionSurfaceProps: null,
  } as unknown as MissionThreadedRenderSurfaceInput;
}

function renderHeader(build = false, railYields = false, onReturnToSetup?: () => void) {
  const view = input();
  const onOpenProjects = vi.fn();
  const onToggle = vi.fn();
  const onOpenConversations = vi.fn();
  act(() =>
    root.render(
      <ChatSessionHeader
        input={view}
        active={null}
        session={session}
        selectedSessionId="session-1"
        buildEditor={build ? { open: false, onToggle } : null}
        onOpenProjects={onOpenProjects}
        onOpenConversations={onOpenConversations}
        onReturnToSetup={onReturnToSetup}
        onInspect={vi.fn()}
        railYields={railYields}
      />,
    ),
  );
  const header = container.querySelector("header") as HTMLElement;
  return { header, onOpenProjects, onOpenConversations, onToggle, rail: view.sessionRail };
}

describe("ChatSessionHeader", () => {
  it("shows the workspace below desktop width and not at desktop width (U-GL-027)", () => {
    const render = () =>
      act(() =>
        root.render(
          <ScopeLineProvider>
            <ChatSessionHeader
              input={input()}
              active={null}
              session={session}
              selectedSessionId="session-1"
              buildEditor={null}
              onOpenProjects={vi.fn()}
              onOpenConversations={vi.fn()}
              onInspect={vi.fn()}
            />
          </ScopeLineProvider>,
        ),
      );
    media.phone = true;
    render();
    expect(container.querySelector("header [data-cockpit-page-scope]")?.textContent).toBe("In Personal / Sandbox");
    act(() => root.unmount());
    root = createRoot(container);
    media.phone = false;
    render();
    expect(container.querySelector("[data-cockpit-page-scope]")).toBeNull();
  });

  it("hands the active conversation's error and refresh to the outage recovery (U-CH-026)", () => {
    const onDismissError = vi.fn();
    const onRefreshThread = vi.fn();
    const active = { streamError: "Network error: Failed to fetch", onDismissError, onRefreshThread };
    act(() =>
      root.render(
        <ChatSessionHeader
          input={input()}
          active={active as unknown as Parameters<typeof ChatSessionHeader>[0]["active"]}
          session={session}
          selectedSessionId="session-1"
          buildEditor={null}
          onOpenProjects={vi.fn()}
          onOpenConversations={vi.fn()}
          onInspect={vi.fn()}
        />,
      ),
    );
    expect(outage.recover).toHaveBeenLastCalledWith({
      streamError: "Network error: Failed to fetch",
      onDismissError,
      onRefreshThread,
    });
  });

  it("keeps the way back from an open build editor as a visible header button", () => {
    const view = input();
    const onToggle = vi.fn();
    const onOpenConversations = vi.fn();
    act(() =>
      root.render(
        <ChatSessionHeader
          input={view}
          active={null}
          session={session}
          selectedSessionId="session-1"
          buildEditor={{ open: true, onToggle }}
          onOpenProjects={vi.fn()}
          onOpenConversations={onOpenConversations}
          onInspect={vi.fn()}
        />,
      ),
    );
    const back = container.querySelector('button[aria-label="Back to conversation"]') as HTMLButtonElement;
    act(() => back.click());
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it("keeps the single-row header above phone width with a Conversations button below the rail", async () => {
    const { header, onOpenConversations } = renderHeader(true);
    const conversations = [...header.querySelectorAll("button")].find(
      (button) => button.textContent === "Conversations",
    )!;
    expect(conversations.parentElement).toBe(header);
    expect(conversations.className).toContain("lg:hidden");
    expect(conversations.getAttribute("aria-haspopup")).toBe("dialog");
    expect(header.querySelector("select")).toBeNull();
    expect(header.querySelector('button[aria-label="New conversation"]')?.parentElement).toBe(header);
    // A closed build editor lives in the overflow menu, so the header carries no "Build editor" button.
    expect(header.querySelector('button[aria-label="Open code workbench"]')).toBeNull();
    expect(header.querySelector('button[aria-label="Conversation actions"]')).not.toBeNull();
    await act(async () => conversations.click());
    expect(onOpenConversations).toHaveBeenCalledOnce();
  });

  it("shows Conversations and New until the rail appears at 1280 px, or 1600 px with the inspector open (U-CH-002)", () => {
    const find = (header: HTMLElement) => ({
      conversations: [...header.querySelectorAll("button")].find((button) => button.textContent === "Conversations")!,
      create: header.querySelector('button[aria-label="New conversation"]')!,
    });
    const normal = find(renderHeader().header);
    expect(normal.conversations.className).toContain("lg:hidden");
    expect(normal.conversations.className).not.toContain("md:hidden");
    expect(normal.create.className).toContain("lg:hidden");
    const yielding = find(renderHeader(false, true).header);
    expect(yielding.conversations.className).toContain("xl:hidden");
    expect(yielding.conversations.className).not.toContain("lg:hidden");
    expect(yielding.create.className).toContain("xl:hidden");
    expect(yielding.create.className).not.toContain("lg:hidden");
  });

  it("accessible name starts with the visible text", () => {
    const { header, rail } = renderHeader();
    const create = header.querySelector<HTMLButtonElement>('button[aria-label="New conversation"]')!;
    expect(create.getAttribute("aria-label")).toMatch(new RegExp(`^${create.textContent!.trim()}`));
    act(() => create.click());
    expect(rail.onCreateSession).toHaveBeenCalledOnce();
    // Projects opens from the conversation list's project filter, not from the header.
    expect([...header.querySelectorAll("button")].some((button) => button.textContent === "Projects")).toBe(false);
  });

  it("keeps the phone header to one row: title, Conversations and the actions menu", async () => {
    media.phone = true;
    const { header, onOpenProjects, onOpenConversations, onToggle } = renderHeader(true);
    expect(header.querySelector("h1")?.textContent).toBe("Chat");
    expect(header.textContent).toContain("No messages yet");
    expect(header.querySelector("h1")?.closest(".min-w-0.flex-1")?.parentElement).toBe(header);
    const buttons = [...header.querySelectorAll(":scope > button")];
    expect(buttons.map((button) => button.textContent || button.getAttribute("aria-label"))).toEqual([
      "Conversations",
      "Conversation actions",
    ]);
    expect(buttons[0]?.getAttribute("aria-label")).toBe("Conversations");
    expect(buttons[0]?.textContent).toBe("");
    expect(buttons[0]?.getAttribute("aria-haspopup")).toBe("dialog");
    expect(header.querySelector("select")).toBeNull();
    expect(header.querySelector('button[aria-label="New conversation"]')).toBeNull();
    expect([...header.querySelectorAll("button")].some((button) => button.textContent === "Projects")).toBe(false);
    await act(async () => (buttons[0] as HTMLButtonElement).click());
    expect(onOpenConversations).toHaveBeenCalledOnce();

    const items = await openPhoneMenu(buttons[1] as HTMLButtonElement);
    expect(items.map((item) => item.textContent)).toEqual(["New conversation", "Projects", "Open code workbench"]);
    await act(async () => items[1]!.click());
    expect(onOpenProjects).toHaveBeenCalledOnce();
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("starts a new conversation from the phone actions menu", async () => {
    media.phone = true;
    const { header, rail } = renderHeader(false);
    const items = await openPhoneMenu(
      header.querySelector<HTMLButtonElement>('button[aria-label="Conversation actions"]')!,
    );
    expect(items.map((item) => item.textContent)).toEqual(["New conversation", "Projects"]);
    await act(async () => items[0]!.click());
    expect(rail.onCreateSession).toHaveBeenCalledOnce();
  });

  it("routes the phone's Return to setup menu action to first-run setup", async () => {
    media.phone = true;
    const onReturnToSetup = vi.fn();
    const { header } = renderHeader(false, false, onReturnToSetup);
    const items = await openPhoneMenu(
      header.querySelector<HTMLButtonElement>('button[aria-label="Conversation actions"]')!,
    );
    const setup = items.find((item) => item.textContent === "Return to setup");
    expect(setup).toBeDefined();
    await act(async () => setup!.click());
    expect(onReturnToSetup).toHaveBeenCalledOnce();
  });
});

async function openPhoneMenu(trigger: HTMLButtonElement) {
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    trigger.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0 }));
    trigger.click();
  });
  return vi.waitFor(() => {
    const items = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(items.length).toBeGreaterThan(0);
    return items;
  });
}

it("names the model and run status in plain words, never their wire values", () => {
  const active = {
    activePersonality: { name: "Researcher" },
    selectedProviderId: "anthropic",
    selectedModel: "claude-sonnet",
    delegationRun: { status: "waiting_for_approval" },
  } as unknown as Parameters<typeof ChatHeaderSubtitle>[0]["active"];
  act(() => root.render(<ChatHeaderSubtitle active={active} projectName="Launch" />));
  expect(container.textContent).toBe("Launch · Researcher · Claude Sonnet · Anthropic · Run · Waiting on you");
  expect(container.textContent).not.toContain("waiting_for_approval");
  expect(container.textContent).not.toContain("claude-sonnet");
});

describe("ChatSessionHeader for a channel conversation", () => {
  const channel: ChannelConversationContext = {
    sessionId: "session-1",
    connectionId: "conn-1",
    channelKey: "telegram",
    channelLabel: "Telegram",
    title: "You",
    kind: "direct",
    own: true,
    status: "on",
    tracksReading: true,
  };
  // Enough of the conversation to count as open; the title and menu need only these.
  const active = { thread: { turns: [] }, sessionTitle: "Release notes" } as unknown as NonNullable<
    MissionThreadedRenderSurfaceInput["activeSessionSurfaceProps"]
  >;
  const dock = {
    selectedSession: { sessionId: "session-1", pinned: false },
    sessionControlPending: null,
    renameTitle: "Release notes",
    onRenameTitleChange: vi.fn(),
  } as unknown as NonNullable<MissionThreadedRenderSurfaceInput["contextDockProps"]>;

  function renderChannelHeader(props: { channel?: ChannelConversationContext; onFork?: () => void }) {
    const view = { ...input(), contextDockProps: dock, activeSessionSurfaceProps: active };
    act(() =>
      root.render(
        <ChatSessionHeader
          input={view}
          active={active}
          session={session}
          selectedSessionId="session-1"
          buildEditor={null}
          onOpenProjects={vi.fn()}
          onOpenConversations={vi.fn()}
          onInspect={vi.fn()}
          {...props}
        />,
      ),
    );
    return container.querySelector("header") as HTMLElement;
  }
  const continueButton = (header: HTMLElement) =>
    [...header.querySelectorAll("button")].find((button) => button.textContent === "Continue in a new chat");

  it("offers Continue in a new chat and forks from the latest turn", () => {
    const onFork = vi.fn();
    const header = renderChannelHeader({ channel, onFork });
    const button = continueButton(header)!;
    // A visible action in the header row, named by its visible text.
    expect(button.parentElement).toBe(header);
    expect(button.hasAttribute("aria-label")).toBe(false);
    act(() => button.click());
    expect(onFork).toHaveBeenCalledOnce();
  });

  it("hides Continue in a new chat until the conversation has a turn, and outside channel conversations", () => {
    expect(continueButton(renderChannelHeader({ channel }))).toBeUndefined();
    expect(continueButton(renderChannelHeader({ onFork: vi.fn() }))).toBeUndefined();
  });

  it("says which channel the conversation is held through", () => {
    const header = renderChannelHeader({ channel, onFork: vi.fn() });
    expect(header.textContent).toContain("via Telegram");
  });

  it("keeps the phone header to one row and moves the action into the actions menu", async () => {
    media.phone = true;
    const onFork = vi.fn();
    const header = renderChannelHeader({ channel, onFork });
    expect(continueButton(header)).toBeUndefined();
    const items = await openPhoneMenu(
      header.querySelector<HTMLButtonElement>('button[aria-label="Conversation actions"]')!,
    );
    const labels = items.map((item) => item.textContent);
    // The same action is not offered twice under two names.
    expect(labels.filter((label) => label === "Continue in a new chat")).toHaveLength(1);
    expect(labels).not.toContain("New conversation from latest message");
    await act(async () => items[labels.indexOf("Continue in a new chat")]!.click());
    expect(onFork).toHaveBeenCalledOnce();
  });

  it("does not offer the phone menu item until the conversation has a turn", async () => {
    media.phone = true;
    const header = renderChannelHeader({ channel });
    const items = await openPhoneMenu(
      header.querySelector<HTMLButtonElement>('button[aria-label="Conversation actions"]')!,
    );
    const labels = items.map((item) => item.textContent);
    expect(labels).not.toContain("Continue in a new chat");
    expect(labels).not.toContain("New conversation from latest message");
  });
});

describe("ChatSetupBanner", () => {
  it("does not promise chat before a model exists and links to setup", async () => {
    const onReturn = vi.fn();
    await act(async () => root.render(<ChatSetupBanner modelReady={false} onReturnToSetup={onReturn} />));
    expect(container.textContent).toContain("Connect a model before you send your first message.");
    expect(container.textContent).not.toContain("You can chat now");
    const action = [...container.querySelectorAll("button")].find((item) => item.textContent === "Set up a model")!;
    await act(async () => action.click());
    expect(onReturn).toHaveBeenCalledOnce();
  });

  it("keeps the advisory wording once a model is ready", async () => {
    await act(async () => root.render(<ChatSetupBanner modelReady onReturnToSetup={vi.fn()} />));
    expect(container.textContent).toContain("You can chat now. Finish setup to verify your first answer.");
    expect(container.textContent).toContain("Return to setup");
  });
});

describe("ChatSetupGate", () => {
  const withModel = onboardingFixture();
  const withoutModel = {
    ...withModel,
    settings: { ...withModel.settings, llm: { ...withModel.settings.llm, activeProviderId: "", activeModel: "" } },
  };
  const gate = async (onboarding: { data?: OnboardingState; isError: boolean }, hidden = false) =>
    act(async () => root.render(<ChatSetupGate onboarding={onboarding} hidden={hidden} onSetup={vi.fn()} />));

  it("shows nothing while the setup read is loading", async () => {
    await gate({ data: undefined, isError: false });
    expect(container.textContent).toBe("");
  });

  it("shows nothing when the setup read failed, even with an earlier result", async () => {
    await gate({ data: withoutModel, isError: true });
    expect(container.textContent).toBe("");
  });

  it("shows nothing when setup is complete or the build editor is open", async () => {
    await gate({ data: { ...withoutModel, completed: true }, isError: false });
    expect(container.textContent).toBe("");
    await gate({ data: withoutModel, isError: false }, true);
    expect(container.textContent).toBe("");
  });

  it("asks for a model when the read succeeded and no model is ready", async () => {
    await gate({ data: withoutModel, isError: false });
    expect(container.textContent).toContain("Connect a model before you send your first message.");
  });

  it("shows no setup instruction when a model is chosen and only its readiness was not reported", async () => {
    await gate({ data: { ...withModel, setupReadiness: undefined }, isError: false });
    expect(container.textContent).toBe("");
  });

  it("says the chosen model's provider is not ready, not that a model is missing", async () => {
    const readiness = withModel.setupReadiness!;
    const notReady = {
      ...withModel,
      setupReadiness: {
        ...readiness,
        items: readiness.items.map((item) => (item.id === "provider" ? { ...item, status: "blocked" as const } : item)),
      },
    };
    await gate({ data: notReady, isError: false });
    expect(container.textContent).toContain(
      "Your model's provider is not ready. Check its connection before you send your first message.",
    );
    expect(container.textContent).toContain("Check model setup");
    expect(container.textContent).not.toContain("Connect a model");
  });

  it("shows no setup instruction when the provider's readiness was reported as unknown", async () => {
    const readiness = withModel.setupReadiness!;
    const unknown = {
      ...withModel,
      setupReadiness: {
        ...readiness,
        items: readiness.items.map((item) => (item.id === "provider" ? { ...item, status: "unknown" as const } : item)),
      },
    };
    await gate({ data: unknown, isError: false });
    expect(container.textContent).toBe("");
  });

  it("keeps the advisory wording when a model is ready", async () => {
    await gate({ data: withModel, isError: false });
    expect(container.textContent).toContain("You can chat now.");
  });
});

describe("ChatEmptyState", () => {
  function renderEmpty(
    rail: Partial<MissionThreadedRenderSurfaceInput["sessionRail"]>,
    options: Partial<React.ComponentProps<typeof ChatEmptyState>> = {},
  ) {
    const base = input().sessionRail;
    act(() => root.render(<ChatEmptyState rail={{ ...base, selectedSessionId: null, ...rail }} {...options} />));
  }

  it("offers a blank conversation and editable first prompts when the list is empty", () => {
    const onStarter = vi.fn();
    renderEmpty({ missionSessions: [], search: "" }, { onStarter });
    expect(container.textContent).toContain("Start your first conversation");
    expect(container.querySelector("img[alt='']")?.getAttribute("src")).toContain("goatcitadel-mark-tray.svg");
    const buttons = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Conversation starters"] button')];
    expect(buttons.map((button) => button.textContent)).toEqual([
      "Help me plan my week",
      "Draft a reply to this email",
    ]);
    act(() => buttons[0]!.click());
    expect(onStarter).toHaveBeenCalledExactlyOnceWith("Help me plan my week");
    expect(container.textContent).not.toContain("Choose a conversation");
  });

  it("withholds first prompts while history is loading, unavailable, or a selection is opening", () => {
    const onStarter = vi.fn();
    for (const rail of [{ loading: true }, { historyUnavailable: true }, { selectedSessionId: "opening" }]) {
      renderEmpty({ missionSessions: [], ...rail }, { onStarter });
      expect(container.textContent).not.toContain("Help me plan my week");
    }
    renderEmpty({ missionSessions: [], creatingSession: true }, { onStarter });
    expect(container.querySelector<HTMLButtonElement>('[aria-label="Conversation starters"] button')?.disabled).toBe(
      true,
    );
  });

  it("waits for workspace identity before showing first-use guidance", () => {
    try {
      media.workspace = "failed";
      renderEmpty({ missionSessions: [], search: "" });
      expect(container.textContent).toContain("No conversations to show");
      expect(container.textContent).not.toContain("Start your first conversation");
    } finally {
      media.workspace = "ready";
    }
  });

  it("does not infer a first visit after a failed read", () => {
    renderEmpty({ missionSessions: [], search: "" }, { unavailable: true });
    expect(container.textContent).not.toContain("Start your first conversation");
  });

  it("keeps Choose a conversation when there are conversations", () => {
    renderEmpty({ search: "" });
    expect(container.textContent).toContain("Choose a conversation");
    expect(container.textContent).not.toContain("Start your first conversation");
  });

  it("keeps Choose a conversation for a search or the archive that found nothing", () => {
    renderEmpty({ missionSessions: [], search: "zebra" });
    expect(container.textContent).toContain("Choose a conversation");
    renderEmpty({ missionSessions: [], search: "", historyView: "archived" });
    expect(container.textContent).toContain("Choose a conversation");
  });

  it("keeps the read-only example available when setup is needed", () => {
    const onCreateSession = vi.fn();
    const onSetup = vi.fn();
    const state = onboardingFixture();
    renderEmpty(
      { missionSessions: [], onCreateSession },
      {
        onboarding: {
          data: {
            ...state,
            settings: {
              ...state.settings,
              llm: { ...state.settings.llm, activeProviderId: "", activeModel: "" },
            },
          },
          isError: false,
        },
        onSetup,
        onStarter: vi.fn(),
      },
    );
    expect(container.querySelector("summary")?.textContent).toBe("See a sample approval");
    expect(container.textContent).not.toContain("Help me plan my week");
    expect(container.querySelector("details")?.textContent).toContain("Recorded result");
    expect(onCreateSession).not.toHaveBeenCalled();
    const setup = container.querySelector<HTMLButtonElement>("button.bg-accent");
    expect(setup?.textContent).toBe("Set up a model");
    act(() => setup?.click());
    expect(onSetup).toHaveBeenCalledOnce();
  });

  it("does not treat a scoped, partial or failed read as first use", () => {
    for (const rail of [{ selectedProjectId: "project" }, { hasMoreSessions: true }, { selectedTag: "release" }]) {
      renderEmpty({ missionSessions: [], ...rail });
      expect(container.textContent).not.toContain("See a sample approval");
    }
    renderEmpty({ missionSessions: [], historyUnavailable: true });
    expect(container.textContent).toContain("Couldn't confirm conversation history");
    expect(container.textContent).not.toContain("See a sample approval");
  });
});
