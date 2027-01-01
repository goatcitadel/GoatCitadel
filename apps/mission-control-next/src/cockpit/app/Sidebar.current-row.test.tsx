// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const route = vi.hoisted(() => ({ pathname: "/chat", search: "", hash: "", area: "chat", navigate: vi.fn() }));
const desktop = vi.hoisted(() => ({ installedVersion: undefined as string | undefined }));
vi.mock("../../features/desktop-updates/desktop-update-bridge", () => ({
  useDesktopUpdates: () => (desktop.installedVersion === undefined ? null : desktop),
}));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: { items: [] } }) }));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({
    activeCitadelId: "personal",
    activeWorkspaceId: "default",
    themePreference: "light",
    setTheme: vi.fn(),
  }),
}));
vi.mock("./use-cockpit-route", () => ({ useCockpitRoute: () => route }));
vi.mock("./use-cockpit-preload", () => ({ useCockpitPreload: () => vi.fn() }));
vi.mock("./use-cockpit-shell-switch", () => ({ useCockpitShellSwitch: () => ({ request: vi.fn(), feedback: null }) }));
vi.mock("./use-health-digest", () => ({
  useHealthDigestStatus: () => ({
    tone: "waiting",
    phase: "ready",
    label: "1 check needs review",
    title: "Backups: no backup yet.",
    retry: vi.fn(),
  }),
}));
vi.mock("../data/use-operator-inbox", () => ({ useOperatorInbox: () => ({ data: undefined, isError: false }) }));
vi.mock("./ScopeSwitcher", () => ({ ScopeSwitcher: () => null }));
vi.mock("./WorkRunningIndicator", () => ({ WorkRunningIndicator: () => null }));
vi.mock("../ui/Menu", () => ({
  Menu: ({ children }: { children: ReactNode }) => <>{children}</>,
  MenuTrigger: ({ children, ...props }: { children: ReactNode; [key: string]: unknown }) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  MenuContent: ({ children }: { children: ReactNode }) => <div role="menu">{children}</div>,
  MenuItem: ({ children }: { children: ReactNode }) => <div role="menuitem">{children}</div>,
}));

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  route.area = "chat";
  route.pathname = "/chat";
  route.navigate.mockClear();
  desktop.installedVersion = undefined;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function renderSidebar(collapsed: boolean) {
  const { Sidebar } = await import("./Sidebar");
  await act(async () => root.render(<Sidebar onOpenPalette={vi.fn()} streamState="open" collapsed={collapsed} />));
}

// U-GL-005: a current row must differ from a hovered one by more than the tint.
it.each([false, true])("marks only the current area link as the current row (collapsed: %s)", async (collapsed) => {
  await renderSidebar(collapsed);
  const rows = [...host.querySelectorAll<HTMLElement>("nav a")];
  const current = rows.filter((row) => row.getAttribute("aria-current") === "page");
  expect(current).toHaveLength(1);
  expect(current[0]!.hasAttribute("data-current-row")).toBe(true);
  expect(current[0]!.className).toContain("aria-[current=page]:font-semibold");
  expect(rows.every((row) => row.hasAttribute("data-current-row"))).toBe(true);
});

it.each([false, true])(
  "links Settings directly while keeping theme and layout actions (collapsed: %s)",
  async (collapsed) => {
    route.area = "settings";
    route.pathname = "/settings/models";
    await renderSidebar(collapsed);
    const settings = host.querySelector<HTMLAnchorElement>('nav a[aria-label="Settings"]')!;
    expect(settings.closest("aside")?.classList.contains("overflow-y-auto")).toBe(true);
    expect(settings.getAttribute("aria-current")).toBe("page");
    expect(settings.pathname).toBe("/settings/general");
    expect(host.querySelector('[aria-label="Appearance and layout"]')).not.toBeNull();
    const actions = [...host.querySelectorAll('[role="menuitem"]')].map((node) => node.textContent);
    expect(actions).toContain("Use dark theme");
    expect(actions).toContain("Switch to the classic view");
    expect(actions).not.toContain("Settings");
    await act(async () => settings.click());
    expect(route.navigate).toHaveBeenCalledWith("/settings/general");
  },
);

it.each([false, true])(
  "marks Projects on detail routes and keeps all destinations in order (collapsed: %s)",
  async (collapsed) => {
    route.pathname = "/chat/projects/demo";
    await renderSidebar(collapsed);
    const links = [...host.querySelectorAll<HTMLAnchorElement>("nav a")];
    expect(links.map((link) => link.textContent)).toEqual([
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
    const current = links.filter((link) => link.getAttribute("aria-current") === "page");
    expect(current).toHaveLength(1);
    expect(current[0]!.pathname).toBe("/chat/projects");
    expect(current[0]!.title).toBe("Projects");
    expect(new URL(current[0]!.href).searchParams.get("shell")).toBe("cockpit");
    await act(async () => current[0]!.click());
    expect(route.navigate).toHaveBeenCalledWith("/chat/projects");
  },
);

it("reserves Projects for the expanded conversation tree in Chat only", async () => {
  const { Sidebar } = await import("./Sidebar");
  const render = (collapsed: boolean) =>
    act(async () =>
      root.render(
        <Sidebar
          onOpenPalette={vi.fn()}
          streamState="open"
          collapsed={collapsed}
          historySlot={vi.fn()}
          newChatSlot={vi.fn()}
        />,
      ),
    );
  const projects = () => host.querySelectorAll('nav a[aria-label="Projects"]');
  await render(false);
  expect(projects()).toHaveLength(0);
  await render(true);
  expect(projects()).toHaveLength(1);
  route.area = "work";
  route.pathname = "/work";
  await render(false);
  expect(projects()).toHaveLength(1);
});

it.each([false, true])("shows the exact installed release near Settings (collapsed: %s)", async (collapsed) => {
  desktop.installedVersion = "1.2.3-preview.42.abcdef0";
  await renderSidebar(collapsed);
  const version = "Version 1.2.3-preview.42.abcdef0";
  expect(host.textContent).toContain(version);
  expect(host.querySelector('[role="menu"]')?.textContent?.includes(version)).toBe(collapsed);
});

it.each([undefined, "unknown", "source checkout"])(
  "omits unavailable release versions (%s)",
  async (installedVersion) => {
    desktop.installedVersion = installedVersion;
    await renderSidebar(false);
    expect(host.textContent).not.toContain("Version");
  },
);
