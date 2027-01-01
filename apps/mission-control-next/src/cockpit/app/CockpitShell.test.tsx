// @vitest-environment happy-dom
import { act, StrictMode, useContext, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UiPreferencesProvider, useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { notifyGatewayAccessChanged } from "@goatcitadel/mission-control-shared/api/access-scope";
import { useSessionDraft, __resetSessionDraftsForTests } from "../../features/native-routes/library/session-drafts";
import { __resetFormDirtyRegistryForTests } from "../../features/native-routes/library/use-form-dirty";
import { CockpitNavigationProvider } from "./CockpitNavigationProvider";
import { useCockpitNavigation } from "./cockpit-navigation-context";
import { CockpitShell } from "./CockpitShell";
import { ConversationSidebar } from "./conversation-sidebar";
import { commitCockpitNavigation } from "./cockpit-history";
import { SHELL_HISTORY_POSITION } from "../../app/shell-transition";
import { resolveCockpitCompatibility } from "./cockpit-compatibility";

vi.mock("@goatcitadel/mission-control-shared/api/citadels", () => ({
  getCitadelStructureSnapshot: vi.fn(async () => {
    throw new Error("No Citadel in this shell fixture.");
  }),
  listCitadels: vi.fn(async () => ({ items: [] })),
}));
// The Inbox bulk-reject zone reads installation-wide pending approvals.
vi.mock("@goatcitadel/mission-control-shared/api/approvals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@goatcitadel/mission-control-shared/api/approvals")>()),
  fetchApprovals: vi.fn(async () => ({ items: [] })),
}));
vi.mock("@goatcitadel/mission-control-shared/api/durable", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@goatcitadel/mission-control-shared/api/durable")>()),
  fetchDurableRunHistory: vi.fn(async () => ({ items: [], nextCursor: "more" })),
}));
vi.unmock("vaul");
const paletteCode = vi.hoisted(() => ({
  evaluated: vi.fn(),
  held: undefined as Promise<void> | undefined,
}));
vi.mock("./CommandPalette", async () => {
  paletteCode.evaluated();
  await paletteCode.held;
  return {
    CommandPalette: ({ open }: { open: boolean }) =>
      open ? (
        <section role="dialog" aria-label="Command palette" data-state="open">
          Palette fixture
        </section>
      ) : null,
  };
});
const libraryArea = vi.hoisted(() => ({ failure: null as Error | null, redirectOnMount: false }));
vi.mock("../areas/library/LibraryArea", () => ({
  LibraryArea: () => {
    useEffect(() => {
      // An area that tidies its own address as it mounts, as Capabilities does from its bare route.
      if (libraryArea.redirectOnMount) commitCockpitNavigation("/library/memory", { replace: true });
    }, []);
    if (libraryArea.failure) throw libraryArea.failure;
    return <p>Library content</p>;
  },
}));
vi.mock("../areas/capabilities/CapabilitiesArea", () => ({
  CapabilitiesArea: () => <p>Capabilities content</p>,
}));
vi.mock("../areas/scripts/ScriptsArea", () => ({ ScriptsArea: () => <p>Scripts content</p> }));
import { useGatewayUnavailable } from "./gateway-unavailable-context";
// Keep the shell fixture off the network while exercising the placement of Chat-owned controls.
const chatArea = vi.hoisted(() => ({ failure: null as Error | null, effects: 0, composer: false }));
vi.mock("../areas/chat/ChatArea", () => ({
  ChatArea: () => {
    useEffect(() => {
      chatArea.effects++;
      return () => {
        chatArea.effects--;
      };
    }, []);
    const composer = useRef<HTMLTextAreaElement>(null);
    const slots = useContext(ConversationSidebar);
    useEffect(() => {
      // The real composer focuses itself once it has loaded; a zero timer stands in for that.
      if (!chatArea.composer) return;
      const timer = setTimeout(() => composer.current?.focus(), 0);
      return () => clearTimeout(timer);
    }, []);
    if (chatArea.failure) throw chatArea.failure;
    return (
      <>
        {slots ? createPortal(<button type="button">New chat</button>, slots.newChat) : null}
        {slots ? createPortal(<nav aria-label="Conversations" />, slots.history) : null}
        {chatArea.composer ? <textarea ref={composer} id="cockpit-chat-draft" aria-label="Message" /> : null}
        <p>Chat content</p>
        <p data-chat-gateway-unavailable>{String(useGatewayUnavailable())}</p>
        <input aria-label="Retained conversation draft" defaultValue="Draft" />
      </>
    );
  },
}));
vi.mock("../areas/chat/ChatProjects", () => ({ ChatProjects: () => <p>Native projects content</p> }));
const health = vi.hoisted(() => ({
  sources: vi.fn(async () => {
    throw new Error("Health owner unavailable in shell fixture.");
  }),
  digest: vi.fn(async () => {
    throw new Error("Health owner unavailable in shell fixture.");
  }),
}));
vi.mock("../areas/system/system-health-sources", () => ({
  loadSystemHealthSources: health.sources,
  loadSystemHealthDigest: health.digest,
}));

vi.mock("@goatcitadel/mission-control-shared/api/workspaces", () => ({
  fetchWorkspaces: vi.fn(async () => ({ items: [{ workspaceId: "default", name: "Default Workspace" }] })),
}));
vi.mock("@goatcitadel/mission-control-shared/api/capabilities", () => ({
  fetchCapabilityCatalog: vi.fn(async (scope: string) => ({ scope, items: [] })),
}));
vi.mock("@goatcitadel/mission-control-shared/api/operator-inbox", () => ({
  fetchOperatorInbox: vi.fn(async (workspaceId: string) => ({
    authority: "derived_projection",
    workspaceId,
    generatedAt: "2026-09-28T00:00:00Z",
    items: [],
    coverage: [],
    counts: Object.fromEntries(
      ["needs_decision", "proposals", "needs_attention", "updates"].map((group) => [
        group,
        { known: 0, complete: true },
      ]),
    ),
  })),
}));

const selectedSession = vi.hoisted(() => ({ control: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/hooks/useOpsRuntimeSnapshot", () => ({
  useOpsRuntimeSnapshot: () => ({
    data: {
      sessions: [
        {
          sessionId: "session-linked",
          displayName: "Linked session",
          channel: "web",
          lastActivityAt: "2026-10-13T00:00:00Z",
        },
      ],
      dashboard: { pendingApprovals: 0, activeSubagents: 0, recentEvents: [] },
      sourceStatus: { sessions: { status: "ok" }, dashboard: { status: "ok" } },
    },
    loading: false,
    error: null,
    isStale: false,
    reload: vi.fn(),
  }),
}));
vi.mock("../areas/chat/SessionControlManager", () => ({
  SessionControlManager: (props: { sessionId: string; workspaceId: string }) => {
    selectedSession.control(props);
    return <p>Canonical session control</p>;
  },
}));
let shellPreferences: ReturnType<typeof useUiPreferences>;
function ShellScopeProbe() {
  shellPreferences = useUiPreferences();
  return null;
}
let navigation: ReturnType<typeof useCockpitNavigation>;
let shellDraft: ReturnType<typeof useSessionDraft<{ text: string }>>;
function PendingProbe() {
  navigation = useCockpitNavigation();
  shellDraft = useSessionDraft("shell-shortcuts", { text: "" }, 1, { label: "Shortcut draft" });
  return null;
}
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  __resetSessionDraftsForTests();
  __resetFormDirtyRegistryForTests();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("Shell tests must not access the network.");
    }),
  );
  window.history.replaceState(null, "", "/inbox");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete document.documentElement.dataset.shell;
  expect(globalThis.fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  __resetSessionDraftsForTests();
  __resetFormDirtyRegistryForTests();
});

describe("CockpitShell", () => {
  it("loads the palette controller on first open and keeps the phone More focus handoff", async () => {
    let finish!: () => void;
    paletteCode.held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.stubGlobal("matchMedia", (media: string) => ({
      media,
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const status = () => container.querySelector('[role="status"][data-palette-loading]');
    const palette = () => document.querySelector('[aria-label="Command palette"]');
    try {
      await act(async () =>
        root.render(
          <QueryClientProvider client={client}>
            <CockpitShell />
          </QueryClientProvider>,
        ),
      );
      expect(paletteCode.evaluated).not.toHaveBeenCalled();
      expect(palette()).toBeNull();
      await act(async () => {
        await vi.dynamicImportSettled();
      });
      const more = container.querySelector<HTMLButtonElement>('button[aria-label="More areas and settings"]')!;
      more.focus();
      await act(async () => {
        more.click();
        await vi.dynamicImportSettled();
      });
      const sheet = document.querySelector<HTMLElement>('[data-vaul-drawer][data-state="open"]')!;
      expect(sheet).not.toBeNull();
      const search = [...sheet.querySelectorAll("button")].find((item) => item.textContent?.trim() === "Search")!;
      expect(search).toBeDefined();
      await act(async () => search.focus());
      expect(document.activeElement).toBe(search);
      await act(async () => search.click());
      expect(more.getAttribute("aria-expanded")).toBe("false");
      // The browser drawer restores its opener on close. Happy DOM does not run that animation.
      await act(async () => more.focus());
      expect(document.activeElement).toBe(more);
      expect(palette()).toBeNull();
      expect(paletteCode.evaluated).toHaveBeenCalledOnce();
      expect(status()).not.toBeNull();
      expect(status()?.textContent).toContain("Loading command palette");

      await act(async () => notifyGatewayAccessChanged(false));
      expect(status()).toBeNull();
      await act(async () => finish());
      expect(palette()).toBeNull();
      expect(document.activeElement).toBe(more);

      await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true })));
      await vi.waitFor(() => expect(palette()).not.toBeNull());
      expect(paletteCode.evaluated).toHaveBeenCalledOnce();
    } finally {
      finish();
      paletteCode.held = undefined;
      client.clear();
    }
  });
  it.each(["classic", undefined])(
    "preserves transferred shell ownership during real StrictMode unmount (%s)",
    async (nextOwner) => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      await act(async () => {
        root.render(
          <StrictMode>
            <QueryClientProvider client={client}>
              <CockpitShell />
            </QueryClientProvider>
          </StrictMode>,
        );
      });
      expect(document.documentElement.dataset.shell).toBe("cockpit");
      if (nextOwner) document.documentElement.dataset.shell = nextOwner;
      await act(async () => {
        root.render(<div>Replacement owner</div>);
      });
      expect(document.documentElement.dataset.shell).toBe(nextOwner);
      expect(container.textContent).toBe("Replacement owner");
      client.clear();
    },
  );
  it("renders the sidebar destinations in order, preserves the current route, and switches with g sequences", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <CockpitShell streamState="retrying" />
        </QueryClientProvider>,
      );
    });
    const nav = container.querySelector('nav[aria-label="Areas"]');
    // SH-28: area items are real links (new-tab capable), not buttons.
    expect([...nav!.querySelectorAll("a[href]")].map((node) => node.getAttribute("aria-label"))).toEqual([
      "Chat",
      "Inbox",
      "Work",
      "Projects",
      "Agents",
      "Library",
      "Capabilities",
      "System",
      "Settings",
    ]);
    expect(nav!.querySelector('[aria-current="page"]')?.textContent).toContain("Inbox");
    expect(container.textContent).toContain("Reconnecting live updates");
    expect(container.textContent).not.toContain("All systems ok");

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "g" }));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "l" }));
    });
    expect(window.location.pathname).toBe("/library/files");
  });
  it("opens Capabilities from its link and from g then a", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <CockpitShell />
        </QueryClientProvider>,
      );
    });
    const nav = container.querySelector('nav[aria-label="Areas"]')!;
    const capabilitiesLink = nav.querySelector<HTMLAnchorElement>('a[aria-label="Capabilities"]')!;
    expect(new URL(capabilitiesLink.href).pathname).toBe("/capabilities");
    await act(async () => capabilitiesLink.click());
    expect(window.location.pathname).toBe("/capabilities");
    await vi.waitFor(() => expect(container.textContent).toContain("Capabilities content"));
    expect(nav.querySelector('[aria-current="page"]')?.getAttribute("aria-label")).toBe("Capabilities");
    expect(document.title).toBe("GoatCitadel Capabilities");

    await act(async () => nav.querySelector<HTMLAnchorElement>('a[aria-label^="Inbox"]')!.click());
    expect(window.location.pathname).toBe("/inbox");
    expect(container.textContent).not.toContain("Capabilities content");
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "g" }));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    });
    expect(window.location.pathname).toBe("/capabilities");
    await vi.waitFor(() => expect(container.textContent).toContain("Capabilities content"));
  });
  it("opens Capabilities › Plugins for the old capability packs address", async () => {
    window.history.replaceState(null, "", "/settings/advanced?shell=cockpit#addons");
    await act(async () => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <CockpitShell />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => expect(container.textContent).toContain("Capabilities content"));
    expect(window.location.pathname).toBe("/capabilities/plugins");
    expect(window.location.hash).toBe("");
    const nav = container.querySelector('nav[aria-label="Areas"]')!;
    expect(nav.querySelector('[aria-current="page"]')?.getAttribute("aria-label")).toBe("Capabilities");
  });
  it("sidebar search: accessible name starts with the visible text", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <CockpitShell streamState="open" />
        </QueryClientProvider>,
      );
    });
    const sidebar = container.querySelector('aside[aria-label="Cockpit sidebar"]')!;
    const search = [...sidebar.querySelectorAll("button")].find((node) => node.textContent?.startsWith("Search"))!;
    expect(search.getAttribute("aria-label")).toMatch(/^Search/);
    // The shortcut is announced as a shortcut, not folded into the name.
    expect(search.getAttribute("aria-keyshortcuts")).toMatch(/^(Control|Meta)\+K$/);
    // The live-updates row shows its state as text; no hidden aria-label renames it.
    expect(sidebar.querySelector('[data-stream-state="open"]')?.hasAttribute("aria-label")).toBe(false);
    expect(sidebar.querySelector('[data-stream-state="open"]')?.textContent).toContain("Live updates on");
  });
  it("shows a prominent Gateway outage without claiming an SSE retry is an outage", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <CockpitShell streamState="retrying" />
        </QueryClientProvider>,
      ),
    );
    expect(container.querySelector("[data-gateway-banner]")).toBeNull();
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <CockpitShell
            streamState="retrying"
            gatewayReachability={{ unavailable: true, lastConfirmedAt: null, checking: false, lastCheckedAt: null }}
          />
        </QueryClientProvider>,
      ),
    );
    const alert = container.querySelector("[data-gateway-banner]");
    expect(alert?.querySelector('[role="alert"]')?.textContent).toContain("GoatCitadel is unreachable.");
    // Above the scrolling area, so it never scrolls away and phones see it.
    expect(alert?.closest("#main-content")).toBeNull();
    // Only Chat sends, so other areas must not claim that sending is paused.
    expect(alert?.textContent).toContain("GoatCitadel is unreachable. What you see here may be out of date.");
    expect(alert?.textContent).not.toContain("Sending is paused");
    expect(alert?.textContent).toContain("goatcitadel up");
    const retry = vi.fn();
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <CockpitShell
            streamState="retrying"
            gatewayReachability={{
              unavailable: true,
              lastConfirmedAt: null,
              checking: false,
              lastCheckedAt: null,
              retry,
            }}
          />
        </QueryClientProvider>,
      ),
    );
    const check = [...container.querySelectorAll("[data-gateway-banner] button")].find(
      (b) => b.textContent?.trim() === "Check again",
    );
    await act(async () => (check as HTMLButtonElement).click());
    expect(retry).toHaveBeenCalledOnce();
    client.clear();
  });

  it("sets a per-area document title and restores the previous one on unmount", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    document.title = "Before";
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <CockpitShell />
        </QueryClientProvider>,
      ),
    );
    expect(document.title).toMatch(/^GoatCitadel /);
    expect(document.title).not.toBe("GoatCitadel Mission Control Next");
    await act(async () => root.render(<></>));
    expect(document.title).toBe("Before");
    client.clear();
  });
  it("moves focus to the main region when the area changes and focus is outside it (U-GL-025)", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <CockpitShell />
        </QueryClientProvider>,
      ),
    );
    container.querySelector<HTMLElement>('nav[aria-label="Areas"] a[href]')!.focus();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "g" }));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "l" }));
    });
    expect(window.location.pathname).toBe("/library/files");
    expect(document.activeElement?.id).toBe("main-content");
    client.clear();
  });
  it.each(["/system", "/chat"])("holds hidden text of %s inside the scrolling region, not the page", async (path) => {
    window.history.replaceState(null, "", `${path}?shell=cockpit`);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <CockpitShell />
        </QueryClientProvider>,
      ),
    );
    // sr-only text is absolutely positioned: without a positioned scroller it lengthens the document instead.
    expect(container.querySelector("#main-content")!.classList.contains("relative")).toBe(true);
    client.clear();
  });
  async function renderShell() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <CockpitShell />
        </QueryClientProvider>,
      ),
    );
    return client;
  }
  const goToLibrary = () =>
    act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "g" }));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "l" }));
    });
  it("leaves focus alone when it is already inside the page (U-GL-025)", async () => {
    const client = await renderShell();
    const inside = document.createElement("button");
    inside.type = "button";
    document.getElementById("main-content")!.appendChild(inside);
    inside.focus();
    await goToLibrary();
    expect(window.location.pathname).toBe("/library/files");
    expect(document.activeElement).toBe(inside);
    inside.remove();
    client.clear();
  });
  it("ends on the composer when the new page focuses it itself", async () => {
    chatArea.composer = true;
    const client = await renderShell();
    container.querySelector<HTMLElement>('nav[aria-label="Areas"] a[href]')!.focus();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "g" }));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "c" }));
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(window.location.pathname).toBe("/chat");
    expect(document.activeElement?.id).toBe("cockpit-chat-draft");
    chatArea.composer = false;
    client.clear();
  });
  it("waits for a closing dialog, then moves focus to the page and not to the dialog's trigger", async () => {
    const client = await renderShell();
    const trigger = container.querySelector<HTMLElement>('nav[aria-label="Areas"] a[href]')!;
    trigger.focus();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.tabIndex = -1;
    document.body.appendChild(dialog);
    dialog.focus();
    await goToLibrary();
    expect(window.location.pathname).toBe("/library/files");
    expect(document.activeElement).toBe(dialog);
    // The layer closes and hands focus back to what opened it, as a closing dialog does.
    dialog.remove();
    trigger.focus();
    await vi.waitFor(() => expect(document.activeElement?.id).toBe("main-content"));
    client.clear();
  });
  it("still moves focus when the new area replaces its own address as it mounts", async () => {
    libraryArea.redirectOnMount = true;
    const client = await renderShell();
    container.querySelector<HTMLElement>('nav[aria-label="Areas"] a[href]')!.focus();
    await goToLibrary();
    expect(window.location.pathname).toBe("/library/memory");
    expect(document.activeElement?.id).toBe("main-content");
    libraryArea.redirectOnMount = false;
    client.clear();
  });
  it("moves focus to the page when Back crosses areas", async () => {
    const client = await renderShell();
    await goToLibrary();
    container.querySelector<HTMLElement>('nav[aria-label="Areas"] a[href]')!.focus();
    await act(async () => {
      // The browser restores the earlier entry (its own number) before it fires popstate.
      window.history.replaceState({ [SHELL_HISTORY_POSITION]: 0 }, "", "/inbox?shell=cockpit");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(window.location.pathname).toBe("/inbox");
    expect(document.activeElement?.id).toBe("main-content");
    client.clear();
  });
  it("does not move focus for a redirect that replaces the address (U-GL-025)", async () => {
    const client = await renderShell();
    const trigger = container.querySelector<HTMLElement>('nav[aria-label="Areas"] a[href]')!;
    trigger.focus();
    await act(async () => {
      commitCockpitNavigation("/library", { replace: true });
    });
    expect(window.location.pathname).toBe("/library");
    await act(async () => new Promise((resolve) => setTimeout(resolve, 100)));
    expect(document.activeElement).toBe(trigger);
    client.clear();
  });
  it("does not move focus on the first page of a visit", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <CockpitShell />
        </QueryClientProvider>,
      ),
    );
    expect(document.activeElement).toBe(document.body);
    client.clear();
  });
  it("collapses to an accessible rail with Ctrl+B and preserves the route", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <CockpitShell />
        </QueryClientProvider>,
      ),
    );
    const sidebar = container.querySelector('[aria-label="Cockpit sidebar"]')!;
    expect(sidebar.getAttribute("data-collapsed")).toBe("false");
    const href = window.location.href;
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true, bubbles: true }));
    });
    expect(sidebar.getAttribute("data-collapsed")).toBe("true");
    expect(sidebar.classList.contains("w-14")).toBe(true);
    expect(sidebar.querySelector('[aria-label="Chat"]')).not.toBeNull();
    // SH-01: the rail's live-update icon is focusable and named, so its tooltip is reachable without hover.
    const live = sidebar.querySelector<HTMLElement>('[data-stream-state] [role="img"]')!;
    expect(live.tabIndex).toBe(0);
    expect(live.getAttribute("aria-label")).toBe("Live updates off");
    expect(window.location.href).toBe(href);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Expand sidebar"]')!.click());
    expect(sidebar.getAttribute("data-collapsed")).toBe("false");
    client.clear();
  });

  it("keeps rail icons full size and shows a visible Inbox count when collapsed", async () => {
    const { fetchOperatorInbox } = await import("@goatcitadel/mission-control-shared/api/operator-inbox");
    vi.mocked(fetchOperatorInbox).mockResolvedValue({
      authority: "derived_projection",
      workspaceId: "default",
      generatedAt: "2026-09-28T00:00:00Z",
      items: [
        {
          id: "a",
          kind: "approval",
          group: "needs_decision",
          title: "t",
          summary: "s",
          createdAt: "x",
          source: { workspaceId: "default" },
          href: "/x",
        },
      ],
      coverage: [],
      counts: {
        needs_decision: { known: 1, complete: true },
        proposals: { known: 0, complete: true },
        needs_attention: { known: 0, complete: true },
        updates: { known: 0, complete: true },
      },
    } as never);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <CockpitShell />
        </QueryClientProvider>,
      ),
    );
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true, bubbles: true }));
    });
    const sidebar = container.querySelector('[aria-label="Cockpit sidebar"]')!;
    expect(sidebar.getAttribute("data-collapsed")).toBe("true");
    for (const icon of sidebar.querySelectorAll('nav[aria-label="Areas"] a > svg')) {
      expect(icon.getAttribute("class")).toContain("shrink-0");
    }
    const inbox = sidebar.querySelector('nav[aria-label="Areas"] a[aria-label^="Inbox"]')!;
    expect(inbox.getAttribute("aria-label")).toBe("Inbox, 1 decision");
    const badge = inbox.querySelector('[title="Outstanding decisions"]')!;
    expect(badge.textContent).toBe("1");
    expect(badge.className).not.toContain("sr-only");
    expect(container.querySelector("#cockpit-work-running-summary")?.className).toContain("absolute");
    client.clear();
  });

  it("defaults tablet navigation to the rail and leaves editor Ctrl+B untouched", async () => {
    vi.stubGlobal("matchMedia", (media: string) => ({
      media,
      matches: media === "(640px <= width < 1024px)" || media === "(width >= 640px)",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CockpitShell />
        </QueryClientProvider>,
      );
    });
    const sidebar = container.querySelector('[aria-label="Cockpit sidebar"]')!;
    expect(sidebar.getAttribute("data-collapsed")).toBe("true");
    const input = document.createElement("textarea");
    container.append(input);
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true, bubbles: true }));
    });
    expect(sidebar.getAttribute("data-collapsed")).toBe("true");
    input.remove();
    client.clear();
  });

  it("says the system is being checked, then offers a retry when the checks are unavailable (NV-04)", async () => {
    let fail!: () => void;
    health.digest.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = () => reject(new Error("Health owner unavailable in shell fixture."));
        }),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CockpitShell />
        </QueryClientProvider>,
      );
    });
    const sidebar = () => container.querySelector('[aria-label="Cockpit sidebar"]')!;
    expect(sidebar().textContent).toContain("Checking…");
    expect(sidebar().textContent).not.toContain("Checks unavailable");
    const calls = health.digest.mock.calls.length;
    await act(async () => {
      fail();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await vi.waitFor(() => expect(sidebar().textContent).toContain("Checks unavailable"));
    const retry = [...sidebar().querySelectorAll("button")].find((node) => node.textContent === "Retry")!;
    expect(retry).toBeDefined();
    await act(async () => retry.click());
    expect(health.digest.mock.calls.length).toBe(calls + 1);
    expect(health.sources).not.toHaveBeenCalled();
    client.clear();
  });

  it("renders no sidebar on phones and keeps status in the More sheet, not the bottom chrome (NV-13, SH-22)", async () => {
    vi.stubGlobal("matchMedia", (media: string) => ({
      media,
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    health.sources.mockClear();
    health.digest.mockClear();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CockpitShell streamState="open" />
        </QueryClientProvider>,
      );
    });
    expect(container.querySelector('[aria-label="Cockpit sidebar"]')).toBeNull();
    expect(container.querySelector('[aria-label="System status"]')).toBeNull();
    expect(container.querySelector("[data-cockpit-tabbar]")?.parentElement?.className).toContain("cockpit-safe-bottom");
    // The tab bar reads the digest once for its attention marker; the full sources fan-out never runs.
    expect(health.digest).toHaveBeenCalledTimes(1);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="More areas and settings"]')!.click();
    });
    const strip = await vi.waitFor(() => {
      const found = document.querySelector('[aria-label="System status"]');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(strip.textContent).toContain("Live updates on");
    expect(health.sources).not.toHaveBeenCalled();
    client.clear();
  });

  it("withholds Ctrl+K during same-event leave consent and its accepted preflight, then resumes normal editor behavior", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <UiPreferencesProvider>
            <CockpitNavigationProvider>
              <PendingProbe />
              <CockpitShell />
            </CockpitNavigationProvider>
          </UiPreferencesProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      shellDraft.setValue({ text: "Keep this draft" });
    });
    let finish!: () => void;
    await act(async () => {
      navigation.requestTransition(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
    });
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(document.body.textContent).toContain("Unsaved changes");
    expect(document.querySelector('[aria-label="Command palette"]')).toBeNull();
    const keep = [...document.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Keep draft and close",
    )!;
    await act(async () => {
      keep.click();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }));
    });
    expect(document.querySelector('[aria-label="Command palette"]')).toBeNull();
    await act(async () => {
      finish();
    });
    const input = document.createElement("textarea");
    container.append(input);
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
    });
    expect(document.querySelector('[aria-label="Command palette"]')).not.toBeNull();
    expect(shellDraft.value.text).toBe("Keep this draft");
    input.remove();
    client.clear();
  });

  it("keeps the shell usable when one area fails to render", async () => {
    libraryArea.failure = new Error("synthetic Library failure");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    window.history.replaceState(null, "", "/library?shell=cockpit");
    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <CockpitShell />
          </QueryClientProvider>,
        );
      });
      await vi.waitFor(() =>
        expect(
          [...container.querySelectorAll('[role="alert"]')].some((node) =>
            node.textContent?.includes("Library couldn't be shown"),
          ),
        ).toBe(true),
      );
      expect(container.querySelector('nav[aria-label="Areas"]')).not.toBeNull();
    } finally {
      libraryArea.failure = null;
      consoleError.mockRestore();
    }
  });

  const failedView = (label: string) =>
    [...container.querySelectorAll('[role="alert"]')].some((node) =>
      node.textContent?.includes(`${label} couldn't be shown`),
    );

  it("retries a failed area when Back moves to another page of the same area", async () => {
    libraryArea.failure = new Error("synthetic Library failure");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    window.history.replaceState(null, "", "/library?shell=cockpit");
    window.history.pushState(null, "", "/library/memory?shell=cockpit");
    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <CockpitShell />
          </QueryClientProvider>,
        );
      });
      await vi.waitFor(() => expect(failedView("Library")).toBe(true));
      libraryArea.failure = null;
      await act(async () => window.history.back());
      expect(window.location.pathname).toBe("/library");
      await vi.waitFor(() => expect(container.textContent).toContain("Library content"));
      expect(failedView("Library")).toBe(false);
    } finally {
      libraryArea.failure = null;
      consoleError.mockRestore();
    }
  });

  it("retries a failed area when only its query string changes", async () => {
    libraryArea.failure = new Error("synthetic Library failure");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    window.history.replaceState(null, "", "/library?type=proposal&shell=cockpit");
    window.history.pushState(null, "", "/library?type=candidate_skill&shell=cockpit");
    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <CockpitShell />
          </QueryClientProvider>,
        );
      });
      await vi.waitFor(() => expect(failedView("Library")).toBe(true));
      libraryArea.failure = null;
      await act(async () => window.history.back());
      expect(window.location.search).toBe("?type=proposal&shell=cockpit");
      await vi.waitFor(() => expect(container.textContent).toContain("Library content"));
      expect(failedView("Library")).toBe(false);
    } finally {
      libraryArea.failure = null;
      consoleError.mockRestore();
    }
  });

  it("retries a failed Chat when the route opens another conversation", async () => {
    chatArea.failure = new Error("synthetic Chat failure");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    window.history.replaceState(null, "", "/chat?shell=cockpit&sessionId=session-a");
    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <CockpitNavigationProvider>
              <PendingProbe />
              <CockpitShell />
            </CockpitNavigationProvider>
          </QueryClientProvider>,
        );
      });
      expect(failedView("Chat")).toBe(true);
      chatArea.failure = null;
      // What the palette's New chat does once the conversation is created and verified.
      await act(async () => navigation.navigate("/chat?shell=cockpit&sessionId=session-b"));
      expect(window.location.search).toContain("sessionId=session-b");
      expect(failedView("Chat")).toBe(false);
      expect(container.textContent).toContain("Chat content");
    } finally {
      chatArea.failure = null;
      consoleError.mockRestore();
    }
  });

  it("contains a Chat render failure in the Chat view while the navigation stays usable", async () => {
    chatArea.failure = new Error("synthetic Chat failure");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    window.history.replaceState(null, "", "/chat?shell=cockpit");
    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <CockpitShell />
          </QueryClientProvider>,
        );
      });
      expect(failedView("Chat")).toBe(true);
      expect(container.querySelector('main [role="alert"]')?.textContent).toContain("Chat couldn't be shown");
      const nav = container.querySelector('nav[aria-label="Areas"]')!;
      await act(async () => nav.querySelector<HTMLAnchorElement>('a[aria-label^="Inbox"]')!.click());
      expect(window.location.pathname).toBe("/inbox");
      expect(nav.querySelector('[aria-current="page"]')?.getAttribute("aria-label")).toMatch(/^Inbox/);
    } finally {
      chatArea.failure = null;
      consoleError.mockRestore();
    }
  });

  it("opens Chat from a failed area's Go to Chat", async () => {
    libraryArea.failure = new Error("synthetic Library failure");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    window.history.replaceState(null, "", "/library?shell=cockpit");
    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <CockpitShell />
          </QueryClientProvider>,
        );
      });
      await vi.waitFor(() => expect(failedView("Library")).toBe(true));
      const goToChat = [...container.querySelectorAll<HTMLButtonElement>('[role="alert"] button')].find(
        (button) => button.textContent === "Go to Chat",
      );
      await act(async () => goToChat!.click());
      expect(window.location.pathname + window.location.search).toBe("/chat?shell=cockpit");
      expect(container.textContent).toContain("Chat content");
      expect(failedView("Library")).toBe(false);
    } finally {
      libraryArea.failure = null;
      consoleError.mockRestore();
    }
  });
});

it("tells Chat whether GoatCitadel is unreachable, so its decision buttons can pause (U-CH-027)", async () => {
  window.history.replaceState(null, "", "/chat?shell=cockpit");
  const unreachable = { unavailable: true, lastConfirmedAt: null, checking: false, lastCheckedAt: null };
  const render = (gatewayReachability?: typeof unreachable) =>
    act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <CockpitShell streamState="retrying" gatewayReachability={gatewayReachability} />
        </QueryClientProvider>,
      ),
    );
  const seen = () => container.querySelector("[data-chat-gateway-unavailable]")?.textContent;
  await render();
  expect(seen()).toBe("false");
  await render(unreachable);
  expect(seen()).toBe("true");
  await render({ ...unreachable, unavailable: false });
  expect(seen()).toBe("false");
});

// `/ops/runtime` now redirects natively to System › Health (cockpit-compatibility), so it no longer belongs here.
it.each(["/missing", "/system/missing", "/library/knowledge"])("does not show Chat or Health for %s", async (path) => {
  window.history.replaceState(null, "", path + "?workspaceId=w#record");
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <CockpitShell />
      </QueryClientProvider>,
    ),
  );
  expect(container.textContent).not.toContain("Chat content");
  if (path === "/library/knowledge") {
    expect(container.textContent).toContain("Library content");
    expect(container.textContent).not.toContain("This view is available in Classic");
  } else expect(container.textContent).toContain("Page not found");
});

it("routes the legacy sessions bookmark to its exact native session owner after known-scope review", async () => {
  selectedSession.control.mockClear();
  window.history.replaceState(
    { evidence: "legacy-sessions-bookmark" },
    "",
    "/ops/sessions?workspaceId=w&sessionId=session-linked&source=legacy#record",
  );
  await act(async () =>
    root.render(
      <UiPreferencesProvider>
        <ShellScopeProbe />
        <QueryClientProvider client={new QueryClient()}>
          <CockpitShell />
        </QueryClientProvider>
      </UiPreferencesProvider>,
    ),
  );
  const originalScope = {
    citadelId: shellPreferences.activeCitadelId,
    workspaceId: shellPreferences.activeWorkspaceId,
  };
  try {
    await act(async () => shellPreferences.setActiveScope({ citadelId: "personal", workspaceId: "default" }));
    expect(container.querySelector('[aria-label="Linked scope review"]')?.textContent).toContain(
      "This link is for a workspace that isn't in your list.",
    );
    expect(shellPreferences.activeWorkspaceId).toBe("default");
    // Trusted fixture selection represents a directory-reviewed scope; the URL never selects it.
    await act(async () => shellPreferences.setActiveScope({ citadelId: "personal", workspaceId: "w" }));
    // Settle the actual destination, without waiting on unrelated held lazy imports.
    await act(async () => {
      await import("../areas/system/SystemArea");
    });
    await vi.waitFor(() => expect(container.textContent).toContain("Canonical session control"));
    expect(selectedSession.control).toHaveBeenCalledWith({ sessionId: "session-linked", workspaceId: "w" });
    expect(container.querySelector('[aria-label="Linked scope review"]')).toBeNull();
    expect(container.textContent).toContain("Recent sessions");
    expect(container.textContent).not.toContain("Chat content");
    expect(container.textContent).not.toContain("Health owner unavailable");
    expect(container.textContent).not.toContain("This view is available in Classic");
    const resolution = resolveCockpitCompatibility(
      "/ops/sessions?workspaceId=w&sessionId=session-linked&source=legacy#record",
    );
    expect(resolution).toEqual({
      kind: "native",
      href: "/system/sessions?workspaceId=w&sessionId=session-linked&source=legacy#record",
    });
    expect(window.location.pathname).toBe("/system/sessions");
    expect(window.location.search).toBe("?workspaceId=w&sessionId=session-linked&source=legacy&shell=cockpit");
    expect(window.location.hash).toBe("#record");
    expect(window.history.state).toMatchObject({ evidence: "legacy-sessions-bookmark" });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  } finally {
    await act(async () => shellPreferences.setActiveScope(originalScope));
  }
});

it("retains Chat state but suspends its effects while native Projects owns the destination", async () => {
  window.history.replaceState(null, "", "/chat?sessionId=conversation-a&shell=cockpit");
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <CockpitNavigationProvider>
          <CockpitShell />
          <PendingProbe />
        </CockpitNavigationProvider>
      </QueryClientProvider>,
    ),
  );
  const draft = container.querySelector<HTMLInputElement>('[aria-label="Retained conversation draft"]')!;
  draft.value = "Keep my conversation input";
  const sidebar = container.querySelector('[aria-label="Cockpit sidebar"]')!;
  const history = () => sidebar.querySelector('nav[aria-label="Conversations"]');
  expect(history()).not.toBeNull();
  expect(sidebar.textContent).toContain("New chat");
  await act(async () => sidebar.querySelector<HTMLButtonElement>('[aria-label="Collapse sidebar"]')!.click());
  expect(history()).toBeNull();
  expect(sidebar.textContent).not.toContain("New chat");
  await act(async () => sidebar.querySelector<HTMLButtonElement>('[aria-label="Expand sidebar"]')!.click());
  expect(history()).not.toBeNull();
  expect(container.querySelector('[aria-label="Retained conversation draft"]')).toBe(draft);
  expect(chatArea.effects).toBe(1);
  await act(async () => navigation.navigate("/chat/projects/project-a"));
  await vi.waitFor(() => expect(container.textContent).toContain("Native projects content"));
  expect(window.location.pathname).toBe("/chat/projects/project-a");
  expect(history()).toBeNull();
  expect(sidebar.querySelector('a[aria-label="Chat"]')).not.toBeNull();
  expect(chatArea.effects).toBe(0);
  expect(container.querySelector('[aria-label="Retained conversation draft"]')).toBe(draft);
  await act(async () => window.history.back());
  await vi.waitFor(() => expect(window.location.pathname).toBe("/chat"));
  expect(history()).not.toBeNull();
  expect(chatArea.effects).toBe(1);
  expect(draft.value).toBe("Keep my conversation input");
  await act(async () => window.history.forward());
  await vi.waitFor(() => expect(window.location.pathname).toBe("/chat/projects/project-a"));
  expect(chatArea.effects).toBe(0);
});

it("opens /chat/messaging/<connectionId> as a channel page, not a conversation", async () => {
  window.history.replaceState(null, "", "/chat/messaging/conn-1?shell=cockpit");
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <CockpitNavigationProvider>
          <CockpitShell />
        </CockpitNavigationProvider>
      </QueryClientProvider>,
    ),
  );
  // Chat hosts the page beside its Messaging list, so it keeps running instead of being suspended like Projects.
  expect(container.textContent).toContain("Chat content");
  expect(chatArea.effects).toBe(1);
  expect(container.textContent).not.toContain("Page not found");
  expect(container.textContent).not.toContain("Native projects content");
  expect(window.location.pathname).toBe("/chat/messaging/conn-1");
});
