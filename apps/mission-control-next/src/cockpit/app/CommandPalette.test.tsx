// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import axe from "axe-core";
import { CommandPalette } from "./CommandPalette";
import type { PaletteSearchGroup } from "./command-palette-search";

const controls = vi.hoisted(() => ({
  navigate: vi.fn(),
  transition: vi.fn(),
  setTheme: vi.fn(),
  setDensity: vi.fn(),
  switchShell: vi.fn(),
  theme: "dark",
  inspect: vi.fn(),
  create: vi.fn(),
  search: {
    groups: [] as PaletteSearchGroup[],
    loading: false,
    error: undefined as string | undefined,
    retry: vi.fn(),
    retrying: false,
  },
  attempt: undefined as undefined | { state: string; message: string; mode: string; sessionId?: string },
  read: { isFetching: false, isError: false, dataUpdatedAt: 0 },
}));
vi.mock("./use-cockpit-route", () => ({
  useCockpitRoute: () => ({ navigate: controls.navigate, requestTransition: controls.transition }),
}));
vi.mock("./use-cockpit-shell-switch", () => ({
  useCockpitShellSwitch: () => ({ request: controls.switchShell, feedback: null }),
}));
vi.mock("./inspector", () => ({ useInspector: () => ({ open: controls.inspect }) }));
vi.mock("./use-command-palette-search", () => ({ useCommandPaletteSearch: () => controls.search }));
vi.mock("./use-command-new-chat", () => ({
  useCommandNewChat: () => ({ create: controls.create, blocked: false, attempt: controls.attempt }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({
    data: {
      activeProviderId: "local",
      activeModel: "recorded-model",
      items: [{ workspaceId: "workspace-a", name: "Research" }],
    },
    isPending: false,
    ...controls.read,
  }),
}));
vi.mock("../data/use-model-label", () => ({
  useModelLabel: (providerId?: string, modelId?: string) =>
    providerId === "local" && modelId === "recorded-model" ? "Recorded Model · Local runtime" : "Unknown model",
}));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({
    theme: "dark",
    themePreference: controls.theme,
    density: "comfortable",
    activeWorkspaceId: "workspace-a",
    activeCitadelId: "citadel-a",
    setTheme: controls.setTheme,
    setDensity: controls.setDensity,
  }),
}));

async function ready() {
  await act(async () => {
    await import("./CommandPaletteView");
  });
  await vi.waitFor(() => expect(document.querySelector("[cmdk-input]")).not.toBeNull());
}

const setQuery = (value: string) => {
  const input = document.querySelector<HTMLInputElement>("[cmdk-input]")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
/** Each result's name, without the line under it that says where it lives. */
const names = (selector = "[cmdk-item]") =>
  [...document.querySelectorAll(selector)].map((item) => item.firstChild?.textContent ?? "");
const placeOf = (name: string) =>
  [...document.querySelectorAll("[cmdk-item]")].find((item) => item.firstChild?.textContent === name)?.lastChild
    ?.textContent;

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.clearAllMocks();
  controls.transition.mockImplementation(
    (action: (review: { isCurrent: () => boolean; signal: AbortSignal; navigate: typeof controls.navigate }) => void) =>
      action({ isCurrent: () => true, signal: new AbortController().signal, navigate: controls.navigate }),
  );
  controls.search = { groups: [], loading: false, error: undefined, retry: vi.fn(), retrying: false };
  controls.attempt = undefined;
  controls.theme = "dark";
  controls.read = { isFetching: false, isError: false, dataUpdatedAt: 0 };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("CommandPalette", () => {
  it("shows each source still searching on its own, keeping other groups", async () => {
    controls.search.groups = [
      { id: "threads", label: "Conversations", items: [], coverage: "", searching: true },
      {
        id: "notes",
        label: "Notes",
        items: [{ id: "n1", label: "Needle note", description: "Note", target: { href: "/library/notes" } }],
        coverage: "Bounded window.",
      },
    ];
    act(() => root.render(<CommandPalette open onOpenChange={() => undefined} />));
    await ready();
    const threads = document.querySelector<HTMLElement>('section[aria-label="Conversations search coverage"]')!;
    expect(threads.textContent).toContain("Searching…");
    expect(threads.textContent).not.toContain("No matches");
    expect(document.body.textContent).toContain("Needle note");
  });
  it("keeps the last known default model while it is read again and beside a failed read", async () => {
    controls.read = { isFetching: true, isError: false, dataUpdatedAt: Date.now() };
    act(() => root.render(<CommandPalette open onOpenChange={() => undefined} />));
    await ready();
    expect(document.body.textContent).toContain("Default model: Recorded Model · Local runtime.");
    expect(document.body.textContent).not.toContain("Reading the default model…");
    expect(document.body.textContent).not.toContain("recorded-model");
    controls.read = { isFetching: false, isError: true, dataUpdatedAt: Date.now() };
    act(() => root.render(<CommandPalette open onOpenChange={() => undefined} />));
    await ready();
    expect(document.body.textContent).toContain(
      "Default model: Recorded Model · Local runtime. Showing the last version from",
    );
  });

  it("names the workspace instead of printing its id", async () => {
    act(() => root.render(<CommandPalette open onOpenChange={() => undefined} />));
    await ready();
    const text = document.querySelector('[role="dialog"]')!.textContent ?? "";
    expect(text).toContain("Workspace: Research.");
    expect(text).not.toContain("workspace-a");
  });

  it("does not replay a confirmed creation that was already opened before this palette open", async () => {
    const opened = {
      state: "confirmed",
      message: "Conversation created.",
      mode: "chat",
      sessionId: "s1",
    };
    controls.attempt = opened;
    act(() => root.render(<CommandPalette open={false} onOpenChange={() => undefined} />));
    act(() => root.render(<CommandPalette open onOpenChange={() => undefined} />));
    await ready();
    expect(document.querySelector('[role="dialog"]')!.textContent).not.toContain("Conversation created");
    controls.attempt = { ...opened, sessionId: "s2" };
    act(() => root.render(<CommandPalette open onOpenChange={() => undefined} />));
    await ready();
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain("Conversation created");
  });

  it("keeps an unconfirmed creation visible so it is never retried blindly", async () => {
    controls.attempt = { state: "unknown", message: "Creation outcome is unconfirmed.", mode: "chat" };
    act(() => root.render(<CommandPalette open={false} onOpenChange={() => undefined} />));
    act(() => root.render(<CommandPalette open onOpenChange={() => undefined} />));
    await ready();
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain("Creation outcome is unconfirmed.");
  });

  it.each(["Enter", " "])("keeps disclosure activation %j separate from the selected New chat command", async (key) => {
    controls.search.groups = [
      {
        id: "threads",
        label: "Conversations",
        coverage: "Up to ten current workspace matches.",
        items: [],
      },
    ];
    act(() => {
      root.render(<CommandPalette open onOpenChange={() => undefined} />);
    });
    await ready();
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const selected = dialog.querySelector<HTMLElement>('[cmdk-item][aria-selected="true"]')!;
    expect(selected.textContent).toMatch(/^New chat/);
    // One disclosure level (SH-26): the source's coverage sits inside the single "Search coverage" disclosure.
    const details = dialog.querySelector('section[aria-label="Conversations search coverage"]')!.closest("details")!;
    const summary = details.querySelector<HTMLElement>(":scope > summary")!;
    expect(details.querySelector("details")).toBeNull();
    expect(details.open).toBe(false);
    const activation = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    act(() => {
      summary.focus();
      summary.dispatchEvent(activation);
    });
    expect(document.activeElement).toBe(summary);
    expect(activation.defaultPrevented).toBe(false);
    expect(controls.create).not.toHaveBeenCalled();
    expect(controls.navigate).not.toHaveBeenCalled();
    // Happy DOM does not synthesize keyboard default activation. Its native summary
    // click proves the untouched disclosure still opens; the browser lane proves keys.
    act(() => {
      summary.click();
    });
    expect(details.open).toBe(true);
    expect(controls.create).not.toHaveBeenCalled();
    const input = dialog.querySelector<HTMLInputElement>("[cmdk-input]")!;
    act(() => {
      input.focus();
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(controls.create).toHaveBeenCalledTimes(1);
  });

  it("swaps a failed search's Try again for the searching line while the retry runs", async () => {
    controls.search = {
      groups: [],
      loading: false,
      error: "Some owners are unavailable.",
      retry: vi.fn(),
      retrying: true,
    };
    act(() => {
      root.render(<CommandPalette open onOpenChange={() => undefined} />);
    });
    await ready();
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Searching…");
    expect(dialog.textContent).not.toContain("Search didn't respond.");
    expect(dialog.querySelector("[role='alert']")).toBeNull();
  });

  it("leaves Enter on Try again to the button instead of running the selected command", async () => {
    controls.search = {
      groups: [],
      loading: false,
      error: "Some owners are unavailable.",
      retry: vi.fn(),
      retrying: false,
    };
    act(() => {
      root.render(<CommandPalette open onOpenChange={() => undefined} />);
    });
    await ready();
    const retry = document.querySelector<HTMLButtonElement>('[role="dialog"] [role="alert"] button')!;
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    act(() => {
      retry.focus();
      retry.dispatchEvent(enter);
    });
    // cmdk prevents the default of an Enter it handles, which would stop the button's own activation.
    expect(enter.defaultPrevented).toBe(false);
    expect(controls.create).not.toHaveBeenCalled();
  });

  it("keeps source evidence and live messages outside the selectable cmdk listbox", async () => {
    controls.search = {
      retry: vi.fn(),
      retrying: false,
      loading: true,
      error: "Some owners are unavailable.",
      groups: [
        {
          id: "threads",
          label: "Conversations",
          coverage: "Up to ten current workspace matches.",
          items: [
            {
              id: "session-a",
              label: "Exact conversation",
              description: "Workspace conversation",
              target: { href: "/chat?shell=cockpit&sessionId=session-a" },
            },
          ],
        },
        { id: "inbox", label: "Inbox", coverage: "Recent scoped items.", items: [] },
        { id: "library", label: "Library", coverage: "Unavailable.", items: [], error: "Library unavailable." },
      ],
    };
    act(() => {
      root.render(<CommandPalette open onOpenChange={() => undefined} />);
    });
    await ready();
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const report = await axe.run(dialog, { runOnly: ["aria-required-children", "aria-required-parent"] });
    expect(report.violations.map(({ id, nodes }) => ({ id, nodes: nodes.map(({ html }) => html) }))).toEqual([]);
    const listbox = dialog.querySelector('[role="listbox"]')!;
    expect(listbox.querySelector("details, summary, [role='status'], [role='alert']")).toBeNull();
    expect(dialog.textContent).toContain("Library unavailable.");
    const alert = dialog.querySelector("[role='alert']")!;
    expect(alert.querySelector("p")?.textContent).toBe("Search didn't respond.");
    expect(alert.querySelector("button")?.textContent).toBe("Try again");
    act(() => {
      alert.querySelector<HTMLButtonElement>("button")!.click();
    });
    expect(controls.search.retry).toHaveBeenCalledTimes(1);
    expect(dialog.querySelector("[role='status']")?.textContent?.trim()).toBe("Searching…");
    expect(dialog.textContent).toContain("No matches in the loaded results.");
    expect(dialog.textContent).toContain("Up to ten current workspace matches.");
    const item = [...listbox.querySelectorAll<HTMLElement>('[role="option"]')].find((node) =>
      node.textContent?.startsWith("Exact conversation"),
    );
    expect(item).toBeDefined();
    act(() => {
      item!.click();
    });
    expect(controls.navigate).toHaveBeenCalledWith("/chat?shell=cockpit&sessionId=session-a");
  });

  it("uses the real cmdk input label while keeping the dialog name distinct", async () => {
    act(() => {
      root.render(<CommandPalette open onOpenChange={() => undefined} />);
    });
    await ready();
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    const input = dialog?.querySelector<HTMLInputElement>('input[role="combobox"][cmdk-input]');
    expect(dialog).not.toBeNull();
    expect(input).not.toBeNull();
    // cmdk supplies aria-labelledby; that generated label takes priority over aria-label.
    const inputLabel = document.getElementById(input!.getAttribute("aria-labelledby")!);
    expect(inputLabel?.textContent).toBe("Search or run a command");
    expect(inputLabel?.getAttribute("for")).toBe(input!.id);
    expect(input!.hasAttribute("aria-label")).toBe(false);
    const dialogLabel = document.getElementById(dialog!.getAttribute("aria-labelledby")!);
    expect(dialogLabel?.textContent).toBe("Command palette");
    expect(dialogLabel).not.toBe(inputLabel);
  });

  it.each([
    ["light", ["Use light theme", "Match system theme"]],
    ["Use light theme", ["Use light theme"]],
    ["Match system theme", ["Match system theme"]],
    ["dark", ["Match system theme"]],
    ["comfortable", []],
    ["compact density", ["Switch to compact density"]],
    ["Switch to compact density", ["Switch to compact density"]],
  ] as const)("offers only the requested theme or density for %s", async (query, expected) => {
    act(() => root.render(<CommandPalette open onOpenChange={() => undefined} />));
    await ready();
    const input = document.querySelector<HTMLInputElement>("[cmdk-input]")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, query);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(names('[cmdk-item][data-value^="theme-"], [cmdk-item][data-value="density"]')).toEqual(expected);
  });

  it("links both errand controls to their own settings destinations", async () => {
    act(() => root.render(<CommandPalette open onOpenChange={() => undefined} />));
    await ready();
    const input = document.querySelector<HTMLInputElement>("[cmdk-input]")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "errands");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    for (const name of ["Browser", "Desktop"]) {
      const hit = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((item) =>
        item.textContent?.startsWith(`${name} errandsSettings › Safety`),
      );
      act(() => hit!.click());
      expect(controls.navigate).toHaveBeenLastCalledWith(`/settings/safety#${name.toLowerCase()}-errands`);
    }
  });

  it.each([
    ["settings tools", ["Tool rules"]],
    ["Settings › tools", ["Tool rules"]],
    ["settings runtime", ["Server"]],
    ["settings runtime configuration", ["Server"]],
    ["settings managed command path", ["Server"]],
    ["settings voice", ["Voice"]],
    ["settings errands", ["Browser errands", "Desktop errands"]],
  ])("finds the split Settings tabs for %s", async (query, expected) => {
    act(() => root.render(<CommandPalette open onOpenChange={() => undefined} />));
    await ready();
    const input = document.querySelector<HTMLInputElement>("[cmdk-input]")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, query);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    for (const label of expected) {
      expect(names()).toContain(label);
      expect(placeOf(label)).toMatch(/^Settings › (Safety|Advanced)/u);
    }
  });

  it("hides command groups with no match instead of stacking empty headings above a record hit", async () => {
    controls.search.groups = [
      {
        id: "library",
        label: "Capabilities",
        coverage: "Bounded window.",
        items: [
          {
            id: "c1",
            label: "Schedules capability",
            description: "Capability",
            target: { href: "/capabilities/skills" },
          },
        ],
      },
    ];
    act(() => root.render(<CommandPalette open onOpenChange={() => undefined} />));
    await ready();
    const input = document.querySelector<HTMLInputElement>("[cmdk-input]")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "sched");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const headings = [...document.querySelectorAll("[cmdk-group-heading]")].map((node) => node.textContent);
    expect(headings).toEqual(["Best matches", "Capabilities"]);
    expect(document.body.textContent).toContain("Go to Work › Schedules");
    expect(document.body.textContent).not.toContain("Go to Chat");
    expect(document.body.textContent).toContain("Schedules capability");
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "theme");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(names()).toContain("Match system theme");
    expect(names()).not.toContain("New chat");
  });

  it.each([
    ["change model", "Choose default model…"],
    ["telegram", "Add Telegram"],
    ["backup", "Back up now"],
    ["back up", "Back up now"],
    ["allow without asking", "Approval prompts"],
    ["night mode", "Match system theme"],
    ["image generation", "Image generation in Chat"],
    ["code mode", "Code Mode"],
    ["speech", "Voice"],
    ["approvals", "Go to Inbox"],
    ["api key", "Providers & models"],
    ["lib", "Go to Library"],
    ["sys", "Go to System"],
    ["go to", "Go to Chat"],
    ["notification routing", "Notification routing"],
  ])("finds %s as %s, first or second", async (query, expected) => {
    act(() => root.render(<CommandPalette open onOpenChange={() => undefined} />));
    await ready();
    setQuery(query);
    expect(names().slice(0, 2)).toContain(expected);
  });

  it("changes to the dark theme from the everyday words for it", async () => {
    controls.theme = "light";
    act(() => root.render(<CommandPalette open onOpenChange={() => undefined} />));
    await ready();
    setQuery("dark mode");
    expect(names().slice(0, 3)).toEqual(["Use dark theme", "Match system theme", "Appearance"]);
    act(() => document.querySelector<HTMLElement>("[cmdk-item]")!.click());
    expect(controls.setTheme).toHaveBeenCalledWith("dark");
  });

  it("runs the best match with Enter", async () => {
    act(() => root.render(<CommandPalette open onOpenChange={() => undefined} />));
    await ready();
    setQuery("backup");
    expect(names()).toEqual(["Back up now", "Restore a backup"]);
    await vi.waitFor(() =>
      expect(document.querySelector('[cmdk-item][aria-selected="true"]')?.textContent).toMatch(/^Back up now/u),
    );
    act(() => {
      document
        .querySelector("[cmdk-input]")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(controls.navigate).toHaveBeenCalledExactlyOnceWith("/system");
    expect(controls.create).not.toHaveBeenCalled();
  });

  it("finds nothing when one of the words matches nothing, and says so", async () => {
    act(() => root.render(<CommandPalette open onOpenChange={() => undefined} />));
    await ready();
    setQuery("telegram budget");
    expect(names()).toEqual([]);
    expect(document.querySelector('[role="dialog"] [role="status"]')?.textContent).toBe(
      "Nothing matches “telegram budget”. Try fewer words, or a page name such as Settings or Health.",
    );
  });

  it("matches static tab destinations at once and drops the two-character hint (UX-08)", async () => {
    act(() => root.render(<CommandPalette open onOpenChange={() => undefined} />));
    await ready();
    expect(document.body.textContent).toContain("Type at least two characters to search.");
    const input = document.querySelector<HTMLInputElement>("[cmdk-input]")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "mem");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.body.textContent).toContain("Go to Library › Memory");
    expect(document.body.textContent).not.toContain("Type at least two characters to search.");
    const item = [...document.querySelectorAll("[cmdk-item]")].find((node) =>
      node.textContent?.includes("Library › Memory"),
    );
    act(() => item?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(controls.navigate).toHaveBeenCalledWith("/library/memory");
  });

  it("matches a tab destination typed as plain words without the › separator", async () => {
    act(() => root.render(<CommandPalette open onOpenChange={() => undefined} />));
    await ready();
    const input = document.querySelector<HTMLInputElement>("[cmdk-input]")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "library  memory");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.body.textContent).toContain("Go to Library › Memory");
  });

  it("finds System › Repairs when searching for repairs", async () => {
    act(() => root.render(<CommandPalette open onOpenChange={() => undefined} />));
    await ready();
    const input = document.querySelector<HTMLInputElement>("[cmdk-input]")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "repairs");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const item = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((node) =>
      node.textContent?.includes("Go to System › Repairs"),
    );
    expect(item).toBeDefined();
    act(() => item!.click());
    expect(controls.navigate).toHaveBeenCalledWith("/system/repairs");
  });

  it.each([
    ["Skills", "/capabilities/skills"],
    ["Plugins", "/capabilities/plugins"],
    ["Connectors", "/capabilities/connectors"],
    ["Tools", "/capabilities/tools"],
  ])("lists Capabilities › %s as a tab destination", async (label, path) => {
    act(() => root.render(<CommandPalette open onOpenChange={() => undefined} />));
    await ready();
    const input = document.querySelector<HTMLInputElement>("[cmdk-input]")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, `capabilities ${label}`);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.body.textContent).toContain(`Go to Capabilities › ${label}`);
    const item = [...document.querySelectorAll("[cmdk-item]")].find((node) =>
      node.textContent?.includes(`Capabilities › ${label}`),
    );
    act(() => item?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(controls.navigate).toHaveBeenCalledWith(path);
  });

  it("keeps the Capabilities tabs out of the empty palette", async () => {
    act(() => root.render(<CommandPalette open onOpenChange={() => undefined} />));
    await ready();
    expect(document.body.textContent).toContain("Go to Capabilities");
    expect(document.body.textContent).not.toContain("Capabilities › Tools");
  });

  it("offers all areas and the classic view", async () => {
    act(() => {
      root.render(<CommandPalette open onOpenChange={() => undefined} />);
    });
    await ready();
    const body = document.body.textContent ?? "";
    for (const label of [
      "Go to Chat",
      "Go to Inbox",
      "Go to Work",
      "Go to Capabilities",
      "Go to Library",
      "Go to System",
      "Switch to the classic view",
    ]) {
      expect(body).toContain(label);
    }
    expect(body).toContain("Switch to compact density");
    expect(body).toContain("Default model: Recorded Model · Local runtime");
    expect(body).toContain("Conversation overrides stay in Chat");
    expect(body).toContain("New chat");
  });

  it("finds Capabilities by the words people use for it", async () => {
    act(() => {
      root.render(<CommandPalette open onOpenChange={() => undefined} />);
    });
    await ready();
    const input = document.querySelector<HTMLInputElement>("[cmdk-input]")!;
    for (const word of ["plugins", "connectors", "mcp", "integrations", "install"]) {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, word);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(document.body.textContent, word).toContain("Go to Capabilities");
      expect(document.body.textContent, word).not.toContain("Go to Work");
    }
  });

  it("still finds the classic view by its older words", async () => {
    act(() => {
      root.render(<CommandPalette open onOpenChange={() => undefined} />);
    });
    await ready();
    const input = document.querySelector<HTMLInputElement>("[cmdk-input]")!;
    for (const words of ["classic Mission Control", "switch to classic", "classic view"]) {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, words);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(document.body.textContent, words).toContain("Switch to the classic view");
    }
  });

  it("dispatches explicit owner actions and preserves the guarded classic handoff", async () => {
    const close = vi.fn();
    act(() => {
      root.render(<CommandPalette open onOpenChange={close} />);
    });
    await ready();
    const click = (text: string) => {
      const item = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((node) =>
        node.textContent?.startsWith(text),
      );
      expect(item).toBeDefined();
      act(() => {
        item!.click();
      });
    };
    click("New chat");
    expect(controls.create).toHaveBeenCalledTimes(1);
    expect(controls.navigate).not.toHaveBeenCalled();
    click("Choose default model");
    expect(controls.navigate).toHaveBeenCalledWith("/settings/models#providers");
    click("Switch to compact density");
    expect(controls.setDensity).toHaveBeenCalledWith("compact");
    // GL-15: the palette offers the theme choices that are not already saved, including Match system.
    expect(document.body.textContent).not.toContain("Use dark theme");
    click("Match system theme");
    expect(controls.setTheme).toHaveBeenCalledWith("system");
    click("Use light theme");
    expect(controls.setTheme).toHaveBeenCalledWith("light");
    click("Switch to the classic view");
    expect(controls.switchShell).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledWith(false);
  });
});
