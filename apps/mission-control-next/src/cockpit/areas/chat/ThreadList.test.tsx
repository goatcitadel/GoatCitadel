// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { MissionThreadedSessionRailData } from "@goatcitadel/threaded-surface-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationListPanel } from "./ConversationListPanel";
import { ThreadList } from "./ThreadList";
import { ChatConversationRail } from "./ChatConversationRail";
import { ConversationSidebar } from "../../app/conversation-sidebar";

const viewportContract = vi.hoisted(() => ({ threshold: -1, bounded: false }));
vi.mock("../../ui/WindowedRecordList", () => ({
  WindowedRecordList: ({
    items,
    children,
    itemKey,
    threshold,
    bounded,
  }: {
    items: unknown[];
    children: (item: unknown) => ReactNode;
    itemKey: (item: unknown) => string;
    threshold: number;
    bounded: boolean;
  }) => {
    viewportContract.threshold = threshold;
    viewportContract.bounded = bounded;
    return (
      <div>
        {items.map((item) => (
          <div key={itemKey(item)}>{children(item)}</div>
        ))}
      </div>
    );
  },
}));

vi.mock("./use-thread-activity", () => ({
  useThreadActivity: () => ({}),
}));

// Messaging reads its own overview (covered by MessagingSection.test.tsx); here it only needs to be present.
vi.mock("./MessagingSection", () => ({ MessagingSection: () => <section data-testid="messaging" /> }));

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("says what a search found nothing for and offers to clear it", async () => {
  const onSearchChange = vi.fn();
  const rail = {
    missionSessions: [],
    externalSessions: [],
    selectedSessionId: null,
    availableFolders: [],
    selectedFolderId: "all",
    selectedProjectId: "all",
    search: "zzz",
    loading: false,
    onSearchChange,
    onHistoryViewChange: vi.fn(),
    onSelectProjectId: vi.fn(),
    onCreateSession: vi.fn(),
    historyView: "active",
  } as unknown as MissionThreadedSessionRailData;
  await act(async () => root.render(<ThreadList rail={rail} />));
  expect(container.textContent).toContain("No conversations match “zzz”.");
  expect(container.textContent).not.toContain("No conversations in this view.");
  const clear = [...container.querySelectorAll("button")].find((button) => button.textContent === "Clear search");
  await act(async () => clear?.click());
  expect(onSearchChange).toHaveBeenCalledWith("");
  await act(async () => root.render(<ThreadList rail={{ ...rail, search: "" }} />));
  expect(container.textContent).toContain("No conversations in this view.");
});

it("distinguishes unavailable history from a zero-result search and retries through Chat", async () => {
  const retry = vi.fn();
  const rail = {
    missionSessions: [],
    externalSessions: [],
    availableFolders: [],
    historyView: "active",
    search: "offsite",
    historyUnavailable: true,
  } as unknown as MissionThreadedSessionRailData;
  await act(async () => root.render(<ThreadList rail={rail} onRetryHistory={retry} />));
  expect(container.textContent).toContain("Couldn’t load conversations.");
  expect(container.textContent).not.toContain("No conversations match");
  const action = [...container.querySelectorAll("button")].find(
    (item) => item.textContent === "Retry loading conversations",
  )!;
  await act(async () => action.click());
  expect(retry).toHaveBeenCalledOnce();
  await act(async () => root.render(<ConversationListPanel inSheet rail={rail} />));
  expect(container.textContent).not.toContain("Retry loading conversations");
});

it("keeps full titles, server previews and exact search targets on desktop and phone", async () => {
  const hit = { messageId: "message-2", turnId: "turn-2", excerpt: "The matching result", sequence: 2 };
  const title = "A long conversation title with a distinct ending retained for assistive technology";
  const rail = {
    missionSessions: [
      {
        sessionId: "session-1",
        title,
        lifecycleStatus: "active",
        lastActivityAt: "2026-10-06T01:00:00Z",
        lastMessagePreview: "Visible server preview",
        searchHits: [hit],
      },
    ],
    externalSessions: [],
    selectedSessionId: "session-1",
    availableFolders: [],
    selectedFolderId: "all",
    search: "result",
    renderSessionLabel: () => title,
    onSelectSession: vi.fn(),
    onSearchChange: vi.fn(),
    onHistoryViewChange: vi.fn(),
    onSelectProjectId: vi.fn(),
    historyView: "active",
  } as unknown as MissionThreadedSessionRailData;
  await act(async () => root.render(<ThreadList rail={rail} />));
  // #500: the row has an explicit name that starts with its title and keeps its time, status and preview, rather
  // than the title alone or a name only some tools derive from its nested content.
  const row = [...container.querySelectorAll("button")].find((button) => button.textContent?.startsWith(title));
  const name = row?.getAttribute("aria-label") ?? "";
  expect(name.startsWith(`${title}, `)).toBe(true);
  expect(name).toContain(row?.querySelector("time")?.textContent ?? "missing time");
  expect(name).toContain(", Visible server preview, ");
  expect(row?.textContent).toContain("Visible server preview");
  expect(container.textContent).toContain("Visible server preview");
  // Each row is two lines: the title alone, then the preview and the time; the search excerpt still wraps to two lines.
  const titleLine = row?.firstElementChild?.firstElementChild;
  expect(titleLine?.classList.contains("truncate")).toBe(true);
  expect(titleLine?.querySelector("time")).toBeNull();
  expect(row?.firstElementChild?.lastElementChild?.querySelector("time")).not.toBeNull();
  expect(row?.textContent).not.toContain("Active");
  expect(container.querySelectorAll(".line-clamp-2").length).toBeGreaterThanOrEqual(1);
  expect([...container.querySelectorAll(".line-clamp-2")].every((node) => !node.classList.contains("block"))).toBe(
    true,
  );
  expect(container.querySelector("time")?.dateTime).toBe("2026-10-06T01:00:00.000Z");
  await act(async () =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent?.includes("Open matching message"))
      ?.click(),
  );
  expect(rail.onSelectSession).toHaveBeenLastCalledWith("session-1", { searchHit: hit });
  // The phone sheet lists the same rows and exact search targets as buttons, and a choice closes the sheet.
  const onDone = vi.fn();
  await act(async () => root.render(<ConversationListPanel rail={rail} inSheet onDone={onDone} />));
  expect(container.querySelector('select[aria-label="Choose conversation"]')).toBeNull();
  expect(container.querySelector("h2")).toBeNull();
  const match = [...container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Open matching message"),
  )!;
  expect(match.textContent).toContain(hit.excerpt);
  expect(match.className).toContain("min-h-11");
  await act(async () => match.click());
  expect(rail.onSelectSession).toHaveBeenLastCalledWith("session-1", { searchHit: hit });
  expect(onDone).toHaveBeenCalledOnce();
});

it.each([0, 1, 99, 100, 1000])(
  "keeps the conversation rail bounded and delegates windowing only above100 for %s records",
  async (count) => {
    viewportContract.threshold = -1;
    viewportContract.bounded = false;
    const sessions = Array.from({ length: count }, (_, index) => ({
      sessionId: "rail-" + index,
      lifecycleStatus: "active",
      lastActivityAt: "2026-10-13T00:00:00Z",
    }));
    const rail = {
      missionSessions: sessions,
      externalSessions: [],
      availableFolders: [],
      selectedSessionId: count ? "rail-0" : null,
      selectedFolderId: "all",
      selectedProjectId: "all",
      search: "",
      historyView: "active",
      renderSessionLabel: (id: string) => id,
      onSelectSession: vi.fn(),
      onSearchChange: vi.fn(),
      onHistoryViewChange: vi.fn(),
      onSelectProjectId: vi.fn(),
      onCreateSession: vi.fn(),
    } as unknown as MissionThreadedSessionRailData;
    await act(async () => root.render(<ThreadList rail={rail} />));
    if (!count) {
      expect(container.textContent).toContain("No conversations in this view");
      return;
    }
    expect(viewportContract.threshold).toBe(100);
    expect(viewportContract.bounded).toBe(true);
    const selected = container.querySelector<HTMLButtonElement>('[aria-current="page"]')!;
    // U-GL-005: the current row carries the marker hook for the accent edge.
    expect(selected.hasAttribute("data-current-row")).toBe(true);
    selected.focus();
    await act(async () =>
      root.render(
        <ThreadList rail={{ ...rail, missionSessions: sessions.map((record) => ({ ...record })) as never }} />,
      ),
    );
    expect(container.querySelector('[aria-current="page"]')).toBe(selected);
    expect(document.activeElement).toBe(selected);
    await act(async () => selected.click());
    expect(rail.onSelectSession).toHaveBeenCalledWith("rail-0");
  },
);

describe("channel conversations and the conversation list", () => {
  const messaging = { workspaceId: "default", onOpenChannel: vi.fn() };
  const session = (sessionId: string, extra: Record<string, unknown> = {}) => ({
    sessionId,
    lifecycleStatus: "active",
    lastActivityAt: "2026-10-25T00:00:00Z",
    ...extra,
  });
  const railWith = (overrides: Record<string, unknown> = {}) =>
    ({
      missionSessions: [session("mission-1")],
      externalSessions: [
        session("channel-1", { scope: "external", channelConnectionId: "conn-1" }),
        session("channel-2", { scope: "external", channelConnectionId: "conn-2" }),
        session("external-1", { scope: "external" }),
      ],
      availableFolders: [],
      selectedSessionId: null,
      selectedFolderId: "all",
      selectedProjectId: "all",
      search: "",
      historyView: "active",
      renderSessionLabel: (id: string) => `Title of ${id}`,
      onSelectSession: vi.fn(),
      onSearchChange: vi.fn(),
      onHistoryViewChange: vi.fn(),
      onSelectProjectId: vi.fn(),
      onCreateSession: vi.fn(),
      ...overrides,
    }) as unknown as MissionThreadedSessionRailData;
  const listedTitles = () =>
    [...container.querySelectorAll("nav[aria-label='Conversations'] button")].map(
      (row) => row.getAttribute("aria-label")?.split(", ")[0],
    );

  it("does not repeat channel conversations in the conversation list", async () => {
    await act(async () => root.render(<ThreadList rail={railWith()} messaging={messaging} />));
    // Mission sessions and external sessions without a channel stay; channel conversations belong to Messaging.
    expect(listedTitles()).toEqual(["Title of mission-1", "Title of external-1"]);
    expect(container.querySelector('[data-testid="messaging"]')).not.toBeNull();
  });

  it("lists channel conversations in the Archived view, which Messaging does not show", async () => {
    await act(async () =>
      root.render(<ThreadList rail={railWith({ historyView: "archived" })} messaging={messaging} />),
    );
    expect(listedTitles()).toEqual([
      "Title of mission-1",
      "Title of channel-1",
      "Title of channel-2",
      "Title of external-1",
    ]);
  });

  it("lists channel conversations that a search finds, which Messaging does not filter", async () => {
    await act(async () => root.render(<ThreadList rail={railWith({ search: "channel" })} messaging={messaging} />));
    expect(listedTitles()).toEqual([
      "Title of mission-1",
      "Title of channel-1",
      "Title of channel-2",
      "Title of external-1",
    ]);
    // A search that is only spaces is no search.
    await act(async () => root.render(<ThreadList rail={railWith({ search: "  " })} messaging={messaging} />));
    expect(listedTitles()).toEqual(["Title of mission-1", "Title of external-1"]);
  });

  it("keeps channel conversations listed when Messaging is not shown", async () => {
    await act(async () => root.render(<ThreadList rail={railWith()} />));
    expect(listedTitles()).toEqual([
      "Title of mission-1",
      "Title of channel-1",
      "Title of channel-2",
      "Title of external-1",
    ]);
    expect(container.querySelector('[data-testid="messaging"]')).toBeNull();
  });
});

it("marks a pinned conversation with a Pinned glyph and in its row name", async () => {
  const rail = {
    missionSessions: [
      {
        sessionId: "p",
        title: "Pinned one",
        pinned: true,
        lifecycleStatus: "active",
        lastActivityAt: "2026-10-06T01:00:00Z",
      },
      {
        sessionId: "n",
        title: "Plain one",
        pinned: false,
        lifecycleStatus: "active",
        lastActivityAt: "2026-10-06T01:00:00Z",
      },
    ],
    externalSessions: [],
    selectedSessionId: null,
    availableFolders: [],
    selectedFolderId: "all",
    search: "",
    renderSessionLabel: (id: string) => (id === "p" ? "Pinned one" : "Plain one"),
    onSelectSession: vi.fn(),
    onSearchChange: vi.fn(),
    onHistoryViewChange: vi.fn(),
    onSelectProjectId: vi.fn(),
    historyView: "active",
  } as unknown as MissionThreadedSessionRailData;
  await act(async () => root.render(<ThreadList rail={rail} />));
  const rows = [...container.querySelectorAll("button")];
  const pinned = rows.find((button) => button.textContent?.startsWith("Pinned one"))!;
  const plain = rows.find((button) => button.textContent?.startsWith("Plain one"))!;
  expect(pinned.querySelector('[aria-label="Pinned"]')).not.toBeNull();
  expect(pinned.getAttribute("aria-label")).toContain(", Pinned, ");
  expect(plain.querySelector('[aria-label="Pinned"]')).toBeNull();
  expect(plain.getAttribute("aria-label")).not.toContain("Pinned,");
});

it("projects New chat and history into one sidebar with project access and keyboard search", async () => {
  const rail = {
    missionSessions: [],
    externalSessions: [],
    selectedSessionId: null,
    availableFolders: [],
    selectedFolderId: "all",
    selectedProjectId: "all",
    search: "",
    loading: false,
    onSearchChange: vi.fn(),
    onHistoryViewChange: vi.fn(),
    onSelectProjectId: vi.fn(),
    onCreateSession: vi.fn(),
    historyView: "active",
  } as unknown as MissionThreadedSessionRailData;
  const slots = { history: document.createElement("div"), newChat: document.createElement("div") };
  const sidebar = document.createElement("aside");
  sidebar.append(slots.newChat, slots.history);
  document.body.appendChild(sidebar);
  try {
    const onOpenProjects = vi.fn();
    const view = (
      <QueryClientProvider client={new QueryClient()}>
        <ChatConversationRail
          rail={rail}
          projectOptions={[]}
          onOpenProjects={onOpenProjects}
          sheetOpen={false}
          onSheetOpenChange={vi.fn()}
        />
      </QueryClientProvider>
    );
    await act(async () =>
      root.render(<ConversationSidebar.Provider value={slots}>{view}</ConversationSidebar.Provider>),
    );
    expect(container.querySelector("aside")).toBeNull();
    expect(slots.newChat.textContent).toBe("New chat");
    await act(async () => slots.newChat.querySelector("button")!.click());
    expect(rail.onCreateSession).toHaveBeenCalledOnce();
    const projects = [...slots.history.querySelectorAll("button")].find((button) => button.textContent === "Projects");
    await act(async () => projects!.click());
    expect(onOpenProjects).toHaveBeenCalledOnce();
    const search = slots.history.querySelector<HTMLButtonElement>('button[aria-label="Search conversations"]')!;
    await act(async () => search.click());
    const field = slots.history.querySelector("input")!;
    expect(document.activeElement).toBe(field);
    await act(async () => {
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.activeElement).toBe(search);
    expect(slots.history.querySelector("input")).toBeNull();
    await act(async () =>
      root.render(<ConversationSidebar.Provider value={null}>{view}</ConversationSidebar.Provider>),
    );
    expect(sidebar.textContent).toBe("");
  } finally {
    sidebar.remove();
  }
});
