// @vitest-environment happy-dom
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsArea } from "./SettingsArea";
import { FIRST_RUN_LANE_DESTINATIONS } from "./FirstRunVerification";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import { CommandPalette } from "../../app/CommandPalette";
import { resolveCockpitCompatibility } from "../../app/cockpit-compatibility";
import { buildSettingsIndex } from "./settings-index";
import { selectedSettingsSection } from "./SettingsSectionTabs";
import type { CapabilityToolBlock } from "@goatcitadel/contracts";
import { SAFETY_RULES_HREF } from "../capabilities/tools/tool-links";
import { toolBlockHref } from "../capabilities/tools/tool-panel-links";
import { TOOL_BLOCK_LINES } from "../capabilities/tools/tool-view";

const owner = vi.hoisted(() => ({ mounted: vi.fn(), unmounted: vi.fn() }));
vi.mock("../../app/inspector", () => ({ useInspector: () => ({ open: vi.fn() }) }));
vi.mock("../../app/use-command-palette-search", () => ({
  useCommandPaletteSearch: () => ({ groups: [], loading: false }),
}));
vi.mock("../../data/use-model-label", () => ({ useModelLabel: () => "Default model" }));
vi.mock("../../data/use-workspace-name", () => ({ useWorkspaceName: () => "Workspace" }));
vi.mock("@goatcitadel/mission-control-shared/api/platform", () => ({ fetchLlmConfig: async () => ({}) }));
const onboarding = vi.hoisted(() => ({ verified: false }));
vi.mock("@goatcitadel/mission-control-shared/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@goatcitadel/mission-control-shared/api/client")>()),
  fetchOnboardingState: vi.fn(async () => ({
    settings: { llm: { activeProviderId: "p", activeModel: "m" }, toolApprovalMode: "approve_risky" },
    setupReadiness: { items: [{ id: "provider", status: "ready" }] },
    firstTask: { status: onboarding.verified ? "verified" : "pending" },
  })),
}));
const catalog = vi.hoisted(() => ({ read: vi.fn(async () => ({ items: [], issues: [], callableKnown: false })) }));
vi.mock("../library/capability-catalog", () => ({ loadCapabilityCatalog: catalog.read }));
vi.mock("@goatcitadel/mission-control-shared/api/settings", async (original) => ({
  ...(await original<object>()),
  fetchSettings: vi.fn(async () => ({
    revision: 1,
    llm: { activeProviderId: "", providers: [] },
    budgetMode: "balanced",
    automaticBackgroundUsdCap: 0.25,
  })),
}));
vi.mock("@goatcitadel/mission-control-shared/api/model-call-checks", () => ({
  fetchUncheckedModelCallCount: vi.fn(async () => 0),
}));
vi.mock("@goatcitadel/mission-control-shared/api/chat", async (original) => ({
  ...(await original<object>()),
  fetchChatMessaging: vi.fn(async (workspaceId: string) => ({ workspaceId, channels: [] })),
}));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeCitadelId: "citadel-a", activeWorkspaceId: "workspace-a" }),
}));
function OwnerProbe({ name }: { name: string }) {
  const [value, setValue] = useState("");
  useEffect(() => {
    owner.mounted(name);
    return () => owner.unmounted(name);
  }, [name]);
  return (
    <label>
      {name}
      <input aria-label={`${name} retained draft`} value={value} onChange={(event) => setValue(event.target.value)} />
    </label>
  );
}
vi.mock("./AppearanceSettings", () => ({ AppearanceSettings: () => <OwnerProbe name="Appearance owner" /> }));
vi.mock("./YourWorkSettings", () => ({ YourWorkSettings: () => <OwnerProbe name="Your work owner" /> }));
vi.mock("./PersonalitySettings", () => ({ PersonalitySettings: () => <OwnerProbe name="Personality owner" /> }));
vi.mock("./DeviceAccessSettings", () => ({ DeviceAccessSettings: () => <OwnerProbe name="Access owner" /> }));
vi.mock("./WorkspaceSettings", () => ({ WorkspaceSettings: () => <OwnerProbe name="Workspace owner" /> }));
vi.mock("./IntegrationConnectionsSettings", () => ({
  IntegrationConnectionsSettings: () => <OwnerProbe name="Integration owner" />,
}));
vi.mock("./ManagedRuntimeSettings", () => ({ ManagedRuntimeSettings: () => <OwnerProbe name="Runtime owner" /> }));
vi.mock("./DaemonDiagnostics", () => ({ DaemonDiagnostics: () => <OwnerProbe name="Daemon owner" /> }));
vi.mock("./SpokenReplyVoiceSettings", () => ({
  SpokenReplyVoiceSettings: () => <OwnerProbe name="Spoken voice owner" />,
}));
vi.mock("./VoiceRuntimeSettings", () => ({ VoiceRuntimeSettings: () => <OwnerProbe name="Voice owner" /> }));
vi.mock("./LlamaSetupSettings", () => ({ LlamaSetupSettings: () => <OwnerProbe name="Llama owner" /> }));
vi.mock("./CitadelOverviewSettings", () => ({ CitadelOverviewSettings: () => <OwnerProbe name="Overview owner" /> }));
vi.mock("./CitadelMasonSettings", () => ({ CitadelMasonSettings: () => <OwnerProbe name="Mason owner" /> }));
vi.mock("./CitadelWardsSettings", () => ({ CitadelWardsSettings: () => <OwnerProbe name="Wards owner" /> }));
vi.mock("./CitadelCouncilSettings", () => ({ CitadelCouncilSettings: () => <OwnerProbe name="Council owner" /> }));
vi.mock("./CitadelVaultSettings", () => ({ CitadelVaultSettings: () => <OwnerProbe name="Vault owner" /> }));
vi.mock("./CapabilityScopesSettings", () => ({
  CapabilityScopesSettings: ({ scopeKind, scopeId }: { scopeKind: string; scopeId: string }) => (
    <OwnerProbe name={`${scopeKind} capabilities ${scopeId}`} />
  ),
}));
vi.mock("./McpServersSettings", () => ({ McpServersSettings: () => <OwnerProbe name="MCP owner" /> }));
vi.mock("./WebSearchSettings", () => ({ WebSearchSettings: () => <OwnerProbe name="Web & Search owner" /> }));
vi.mock("./ApprovalModeControl", () => ({ ApprovalModeControl: () => <OwnerProbe name="Approval owner" /> }));
vi.mock("./ProtectedKeyIssues", () => ({ ProtectedKeyIssues: () => <OwnerProbe name="Protected keys owner" /> }));
vi.mock("./FilesystemWriteRootsControl", () => ({
  FilesystemWriteRootsControl: () => <OwnerProbe name="Filesystem write roots owner" />,
}));
vi.mock("./ModelsSettings", () => ({ ModelsSettings: () => <OwnerProbe name="Models owner" /> }));
vi.mock("./LocalAiSettings", () => ({ LocalAiSettings: () => <OwnerProbe name="Local AI owner" /> }));
vi.mock("./CitadelBlueprintSettings", () => ({
  CitadelBlueprintSettings: () => <OwnerProbe name="Blueprint owner" />,
}));
vi.mock("./ChannelsSettings", () => ({ ChannelsSettings: () => <OwnerProbe name="Channels owner" /> }));
vi.mock("./PublicWebAddressSettings", () => ({
  PublicWebAddressSettings: () => <OwnerProbe name="Public web address owner" />,
}));
vi.mock("./ToolGrantSettings", () => ({ ToolGrantSettings: () => <OwnerProbe name="Tool grants owner" /> }));
vi.mock("./PermissionProfileSettings", () => ({
  PermissionProfileSettings: () => <OwnerProbe name="Permission owner" />,
}));
vi.mock("./HooksSettings", () => ({
  HooksSettings: ({ workspaceId }: { workspaceId: string }) => <OwnerProbe name={`Hooks ${workspaceId}`} />,
}));
vi.mock("./TrustPolicySettings", () => ({ TrustPolicySettings: () => <OwnerProbe name="Trust owner" /> }));
vi.mock("./FirstRunArea", () => ({ FirstRunArea: () => <p>First run owner</p> }));
vi.mock("./FirstRunStatus", () => ({ FirstRunStatus: () => <p>First run status</p> }));
let root: Root, container: HTMLDivElement, queryClient: QueryClient;
const settingsView = (palette = false) => (
  <QueryClientProvider client={queryClient}>
    <CockpitNavigationProvider>
      <SettingsArea />
      {palette ? <CommandPalette open onOpenChange={() => undefined} /> : null}
    </CockpitNavigationProvider>
  </QueryClientProvider>
);
const tab = (label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((item) => item.textContent === label)!;
const active = () => container.querySelector('[role="tab"][aria-selected="true"]')?.textContent;
async function render(url = "/settings/general?shell=cockpit") {
  window.history.replaceState(null, "", url);
  await act(async () => root.render(settingsView()));
}
async function fill(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function activate(label: string) {
  await act(async () => {
    const element = tab(label);
    element.focus();
    element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}
beforeEach(() => {
  vi.clearAllMocks();
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  queryClient.clear();
  container.remove();
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
});

describe("Settings on a phone", () => {
  const named = (name: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
  const field = () => container.querySelector<HTMLInputElement>('input[type="search"]');
  const sections = () =>
    container.querySelector<HTMLSelectElement>('select[aria-label="General sections: choose a section"]');
  beforeEach(() => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query.includes("width < 640") || query.includes("width < 1024"),
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        }) as unknown as MediaQueryList,
    );
  });

  it("opens search from an icon, focuses the field, and gives focus back when it closes", async () => {
    await render("/settings/general");
    expect(field()).toBeNull();
    await act(async () => named("Search settings")!.click());
    expect(document.activeElement).toBe(field());
    expect(sections()).toBeNull();
    await fill(field()!, "budget");
    expect(container.querySelector("h1")?.textContent).toBe("Settings");
    await act(async () => named("Close search")!.click());
    expect(field()).toBeNull();
    expect(container.querySelector("h1")?.textContent).toBe("General");
    expect(document.activeElement).toBe(named("Search settings"));
  });

  it("picks a page's section from the header instead of a second row of tabs, keeping unsaved input", async () => {
    await render("/settings/general");
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    const [first, second] = [...sections()!.options];
    expect(sections()!.value).toBe(first!.value);
    const draft = await vi.waitFor(() => {
      const input = container.querySelector<HTMLInputElement>(
        '[role="group"][aria-label]:not([hidden]) input[aria-label$="draft"]',
      );
      expect(input).not.toBeNull();
      return input!;
    });
    await fill(draft, "kept");
    await act(async () => {
      sections()!.value = second!.value;
      sections()!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.querySelector('[role="group"][aria-label]:not([hidden])')?.getAttribute("aria-label")).toBe(
      second!.textContent!.replace(" · Experimental", ""),
    );
    expect(draft.isConnected).toBe(true);
    expect(draft.value).toBe("kept");
  });

  it("keeps Get started as a named icon link", async () => {
    await render("/settings/general");
    const link = container.querySelector<HTMLAnchorElement>('a[href="/settings/first-run"]')!;
    expect(link.querySelector(".sr-only")?.textContent).toBe("Get started");
  });
});

describe("Settings page anatomy (ST-N01, ST-N02, ST-N05, ST-N18)", () => {
  it("refreshes settings readers without invalidating Chat or System Activity", async () => {
    await render();
    const keys = [
      ["settings", "gateway-auth"],
      ["system", "settings-web-search"],
      ["chat", "sessions"],
      ["system", "retained-activity"],
    ];
    for (const key of keys) queryClient.setQueryData(key, {});
    const refresh = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Refresh",
    );
    await act(async () => refresh!.click());
    expect(keys.map((key) => queryClient.getQueryState(key)?.isInvalidated)).toEqual([true, true, false, false]);
  });

  it.each([
    ["/settings/general", "General"],
    ["/settings/models", "Models"],
  ])("titles %s with its own page name", async (path, title) => {
    await render(path);
    await vi.waitFor(() => expect(container.querySelector("h1")?.textContent).toBe(title));
  });
  it("reveals a destination opened from outside Settings search, including same-page history", async () => {
    await render("/settings/general?shell=cockpit");
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await fill(search, "no-such-setting");
    expect(container.textContent).toContain("Nothing matches “no-such-setting”.");
    await act(async () => {
      window.history.pushState(null, "", "/settings/general?shell=cockpit#work-personality");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(search.value).toBe("");
    expect(active()).toBe("Personalities · Experimental");
    await fill(search, "no-such-setting");
    await act(async () => {
      window.history.pushState(null, "", "/settings/models?shell=cockpit#providers");
      window.dispatchEvent(new Event("goatcitadel:cockpit-location"));
    });
    expect(search.value).toBe("");
    expect(container.querySelector("h1")?.textContent).toBe("Models");
    await vi.waitFor(() => expect(container.textContent).toContain("Models owner"));
  });
  it("titles each search result group as a section (text-lg), below the page h1 (U-GL-035)", async () => {
    await render();
    await fill(container.querySelector('input[type="search"]')!, "notifications");
    const heading = container.querySelector('section[aria-label$="search results"] h2')!;
    expect(heading).not.toBeNull();
    expect(heading.className).toContain("text-lg");
    expect(heading.className).toContain("font-display");
  });
  it.each([
    ["dark mode", "Appearance", "/settings/general#appearance"],
    ["change model", "Choose default model", "/settings/models#providers"],
    ["allow without asking", "Approval prompts", "/settings/safety#approval-mode"],
    ["image generation", "Image generation in Chat", "/settings/advanced#feature-switch-chat-image-generation"],
  ])("finds %s in Settings as %s", async (query, label, href) => {
    await render();
    await fill(container.querySelector('input[type="search"]')!, query);
    const found = [...container.querySelectorAll('section[aria-label="In Settings search results"] a')].slice(0, 2);
    const link = found.find((item) => item.textContent?.startsWith(label));
    expect(link?.getAttribute("href")).toBe(href);
    expect(link?.textContent).toContain("Settings › ");
  });
  it.each([
    ["telegram", ["Add Telegram"]],
    ["backup", ["Back up now", "Restore a backup"]],
  ])("shows what %s finds outside Settings under Elsewhere", async (query, expected) => {
    await render();
    await fill(container.querySelector('input[type="search"]')!, query);
    expect(container.textContent).toContain(`No setting matches “${query}”.`);
    expect(container.querySelector('section[aria-label="In Settings search results"]')).toBeNull();
    const found = [...container.querySelectorAll('section[aria-label="Elsewhere search results"] a')];
    expect(found.map((link) => link.querySelector("span span")?.textContent)).toEqual(expected);
  });
  it("finds nothing for two words that belong to different things", async () => {
    await render();
    await fill(container.querySelector('input[type="search"]')!, "telegram budget");
    expect(container.querySelector('section[aria-label$="search results"]')).toBeNull();
    expect(container.textContent).toContain("Nothing matches “telegram budget”.");
  });
  it("renders no section tablist on a page with one section", async () => {
    await render("/settings/access");
    await vi.waitFor(() => expect(container.textContent).toContain("Access owner"));
    expect(container.querySelector('[role="tablist"][aria-label$=" sections"]')).toBeNull();
  });
  it("keeps the settings search in the header actions", async () => {
    await render("/settings/general");
    const search = container.querySelector<HTMLInputElement>('input[type="search"]');
    expect(search?.closest("header")).not.toBeNull();
  });
  it("offers Get started in the header only while setup is unfinished", async () => {
    onboarding.verified = false;
    await render("/settings/general");
    await vi.waitFor(() =>
      expect([...container.querySelectorAll("header a")].map((link) => link.textContent)).toContain("Get started"),
    );
    act(() => root.unmount());
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    onboarding.verified = true;
    await render("/settings/general");
    await vi.waitFor(() => expect(container.textContent).toContain("Appearance owner"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect([...container.querySelectorAll("header a")].map((link) => link.textContent)).not.toContain("Get started");
    expect(container.textContent).not.toContain("Open three-step first-run setup");
  });
  it("keeps a section panel reachable by keyboard, as the tabs pattern asks for panels that open with text", async () => {
    await render("/settings/general");
    await vi.waitFor(() => expect(container.querySelector('[role="tabpanel"]')).not.toBeNull());
    for (const panel of container.querySelectorAll('[role="tabpanel"]'))
      expect(panel.getAttribute("tabindex")).toBe("0");
  });
});

describe("Settings section tabs", () => {
  it.each([
    ["Desktop errands", "desktop-errands"],
    ["Automatic background budget", "automatic-background-budget"],
  ])("reveals the filtered %s control when it is chosen again in the palette", async (label, anchor) => {
    await render(`/settings/safety?shell=cockpit#${anchor}`);
    await vi.waitFor(() => expect(container.querySelector(`#${anchor}`)).not.toBeNull());
    const target = container.querySelector<HTMLElement>(`#${anchor}`)!;
    target.scrollIntoView = vi.fn();
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await fill(search, "unrelated");
    expect(target.closest("[hidden]")).not.toBeNull();
    const original = window.location.href;
    await act(async () => root.render(settingsView(true)));
    await act(async () => {
      await import("../../app/CommandPaletteView");
    });
    await vi.waitFor(() => expect(document.querySelector("[cmdk-input]")).not.toBeNull());
    await fill(document.querySelector<HTMLInputElement>("[cmdk-input]")!, label);
    const hit = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((item) =>
      item.textContent?.startsWith(label),
    );
    await act(async () => hit!.click());
    expect(search.value).toBe("");
    expect(target.closest("[hidden]")).toBeNull();
    await vi.waitFor(() => expect(target.scrollIntoView).toHaveBeenCalled());
    if (anchor === "automatic-background-budget") {
      await act(async () => root.render(settingsView(false)));
      await vi.waitFor(() => expect(document.activeElement).toBe(target));
    }
    expect(window.location.href).toBe(original);
  });
  // ST-03: Get started shows a compact status with "Open setup"; only /settings/first-run mounts the full stepper.
  it.each(["/settings/onboarding", "/settings/models#onboarding"])(
    "renders the first-run status at %s",
    async (path) => {
      await render(path);
      await vi.waitFor(() => expect(container.textContent).toContain("First run status"));
      expect(container.textContent).not.toContain("First run owner");
      expect(container.textContent).not.toContain("Models owner");
    },
  );
  it("leaves the tabs in view when the open tab's own address is chosen again in the palette", async () => {
    await render("/settings/safety?shell=cockpit#browser-errands");
    await vi.waitFor(() => expect(container.querySelector("#browser-errands h3")).not.toBeNull());
    const target = container.querySelector<HTMLElement>("#browser-errands")!;
    target.scrollIntoView = vi.fn();
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await fill(search, "unrelated");
    await act(async () => root.render(settingsView(true)));
    await act(async () => {
      await import("../../app/CommandPaletteView");
    });
    await vi.waitFor(() => expect(document.querySelector("[cmdk-input]")).not.toBeNull());
    await fill(document.querySelector<HTMLInputElement>("[cmdk-input]")!, "Browser errands");
    const hit = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((item) =>
      item.textContent?.startsWith("Browser errands"),
    );
    await act(async () => hit!.click());
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 50))));
    expect(search.value).toBe("");
    expect(target.scrollIntoView).not.toHaveBeenCalled();
  });
  it.each([
    // Browser errands is the first control of its tab, so its link opens the tab as clicking it does.
    ["Browser errands", "browser-errands", false],
    ["Desktop errands", "desktop-errands", true],
    ["Daily spending limit", "daily-spending-limit", true],
    ["Chat reply limits", "chat-reply-limits", true],
    ["Automatic work", "automatic-work", true],
    ["Automatic background budget", "automatic-background-budget", true],
  ])("opens the %s control from a search result", async (label, anchor, scrolls) => {
    const scrolled: string[] = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
      scrolled.push(this.id);
    });
    // Visited first, so the control is already there when the result is clicked.
    await render(`/settings/safety?shell=cockpit#${anchor}`);
    await vi.waitFor(() => expect(container.querySelector(`#${anchor} h3`)).not.toBeNull());
    await activate("Approvals");
    scrolled.length = 0;
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await fill(search, label);
    const link = container.querySelector<HTMLAnchorElement>(`a[href="/settings/safety#${anchor}"]`)!;
    expect(link.textContent).toContain(label);
    await act(async () => link.click());
    await vi.waitFor(() => expect(container.querySelector(`#${anchor} h3`)?.textContent).toContain(label));
    expect(window.location.pathname).toBe("/settings/safety");
    expect(window.location.hash).toBe(`#${anchor}`);
    expect(container.querySelector(`#${anchor}`)?.closest("[hidden]")).toBeNull();
    expect(Boolean(container.querySelector(`[data-cockpit-scroll-target="${anchor}"] #${anchor}`))).toBe(scrolls);
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 50))));
    expect(scrolled.includes(anchor)).toBe(scrolls);
    expect(search.value).toBe("");
  });
  it("keeps the budget tab on the preference link and opens both controls there", async () => {
    await render("/settings/safety?shell=cockpit#approval-mode");
    await activate("Budgets");
    expect(window.location.hash).toBe("#budget-mode");
    expect(active()).toBe("Budgets");
    await vi.waitFor(() => expect(container.querySelector("#budget-mode select")).not.toBeNull());
    expect(container.querySelector("#automatic-background-budget input")?.closest("[hidden]")).toBeNull();
    expect(container.querySelector("[data-cockpit-scroll-target]")).toBeNull();
  });
  it.each([
    ["/settings/safety", "filesystem-write-roots"],
    ["/settings/tools", "filesystem-write-roots"],
    ["/settings/safety", "desktop-errands"],
    ["/settings/safety", "settings-approval-skip"],
    ["/settings/advanced", "spoken-reply-voice"],
    ["/settings/advanced", "gateway-daemon"],
  ])("keeps the control %s#%s names in view while the blocks above it load", async (path, anchor) => {
    await render(`${path}?shell=cockpit#${anchor}`);
    expect(container.querySelector("[data-cockpit-scroll-target]")?.getAttribute("data-cockpit-scroll-target")).toBe(
      anchor,
    );
  });
  it("never scrolls to a tab's own address, which would hide the tabs", async () => {
    await render("/settings/safety?shell=cockpit#hooks");
    for (const page of buildSettingsIndex())
      for (const entry of page.entries.filter((item) => item.href.includes("#"))) {
        await act(async () => {
          window.history.replaceState(null, "", entry.href.replace("#", "?shell=cockpit#"));
          window.dispatchEvent(new Event("goatcitadel:cockpit-location"));
        });
        expect(container.querySelector("[data-cockpit-scroll-target]"), entry.href).toBeNull();
      }
  });
  // ST-09: notification routing lives beside Attention on General, so its deep link is a valid General section.
  it("accepts the notification routing deep link on General", async () => {
    await render("/settings/general?shell=cockpit#notification-routing");
    await vi.waitFor(() => expect(container.textContent).toContain("Appearance owner"));
    expect(container.textContent).not.toContain("does not match a section");
  });
  it("renders the full first run at /settings/first-run", async () => {
    await render("/settings/first-run");
    await vi.waitFor(() => expect(container.textContent).toContain("First run owner"));
    expect(container.textContent).not.toContain("First run status");
  });
  it("keeps Models default on the provider owner and opens the Get started status from its tab", async () => {
    await render("/settings/models");
    await vi.waitFor(() => expect(container.textContent).toContain("Models owner"));
    await activate("Get started");
    await vi.waitFor(() => expect(container.textContent).toContain("First run status"));
    expect(window.location.hash).toBe("#onboarding");
  });
  it("keeps the real read-only Capabilities links in Tool rules and preserves unknown callability", async () => {
    await render("/settings/safety?shell=cockpit#tool-grants");
    expect(active()).toBe("Tool rules");
    await vi.waitFor(() =>
      expect(container.querySelector('a[href="/capabilities/tools?shell=cockpit"]')).not.toBeNull(),
    );
    const tools = container.querySelector<HTMLAnchorElement>('a[href="/capabilities/tools?shell=cockpit"]')!;
    const panel = tools.closest('[role="tabpanel"]')!;
    expect(panel.hasAttribute("hidden")).toBe(false);
    expect(tools.textContent).toBe("Open tools in Capabilities");
    expect(panel.querySelector('a[href="/capabilities/skills?shell=cockpit"]')?.textContent).toBe(
      "Open skills in Capabilities",
    );
    expect(panel.textContent).not.toContain("Library");
    expect(panel.textContent).toContain("Callability unknown");
    expect(panel.textContent).not.toContain("in the current callable catalog");
    expect(panel.textContent).toContain("does not bypass approvals or grant permission");
    expect(catalog.read).toHaveBeenCalledTimes(1);
    await act(async () => tools.click());
    expect(window.location.pathname + window.location.search).toBe("/capabilities/tools?shell=cockpit");
  });
  it("mounts llama.cpp setup and the managed runtime on one owner page each, linking from the other", async () => {
    await render("/settings/models?shell=cockpit#local-ai");
    await vi.waitFor(() => expect(container.textContent).toContain("Local AI owner"));
    expect(container.textContent).toContain("Llama owner");
    expect(container.textContent).not.toContain("Runtime owner");
    expect(container.querySelector('a[href="/settings/advanced#managed-runtime"]')?.textContent).toBe(
      "Advanced › Server",
    );
    await render("/settings/advanced?shell=cockpit#spoken-reply-voice");
    expect(container.textContent).toContain("Spoken voice owner");
    await render("/settings/advanced?shell=cockpit#managed-runtime");
    await vi.waitFor(() => expect(container.textContent).toContain("Runtime owner"));
    expect(container.textContent).not.toContain("Llama owner");
    expect(container.querySelector('a[href="/settings/models#local-ai"]')?.textContent).toBe("Models › Local AI");
    expect(owner.mounted.mock.calls.filter(([name]) => name === "Llama owner")).toHaveLength(1);
  });
  it("shows no capability packs or add-ons: their old address opens Capabilities › Plugins", async () => {
    // The cockpit routes the address to the Plugins tab, so Settings never mounts the packs section for it.
    expect(resolveCockpitCompatibility("/settings/advanced?shell=cockpit#addons")).toEqual({
      kind: "native",
      href: "/capabilities/plugins?shell=cockpit",
    });
    await render("/settings/advanced?shell=cockpit#addons");
    // Settings is handed the Plugins address, which is no Settings page (the shell opens Capabilities for it).
    await vi.waitFor(() => expect(container.textContent).toContain("Settings destination unavailable"));
    expect(container.textContent).toContain("This link does not match a settings page.");
    expect(container.textContent).not.toContain("Add-ons owner");
    expect(container.textContent).not.toContain("Runtime owner");
    expect(container.querySelector('a[href^="/settings/connections"]')).toBeNull();
  });
  it("keeps unsaved input while another tab of the same page is open", async () => {
    await render("/settings/safety?shell=cockpit#tool-grants");
    await vi.waitFor(() => expect(container.textContent).toContain("Tool grants owner"));
    const draft = container.querySelector<HTMLInputElement>('[aria-label="Tool grants owner retained draft"]')!;
    await fill(draft, "fs.write");
    await activate("Approvals");
    expect(window.location.hash).toBe("#approval-mode");
    await vi.waitFor(() => expect(container.textContent).toContain("Approval owner"));
    expect(draft.closest("[hidden]")).not.toBeNull();
    await activate("Tool rules");
    expect(window.location.hash).toBe("#tool-grants");
    expect(draft.isConnected).toBe(true);
    expect(draft.value).toBe("fs.write");
    expect(owner.unmounted).not.toHaveBeenCalled();
  });
  it("keeps unsaved input when a section's own link is followed by another tab", async () => {
    await render("/settings/tools?shell=cockpit#tool-grants");
    await vi.waitFor(() => expect(container.textContent).toContain("Tool grants owner"));
    const draft = container.querySelector<HTMLInputElement>('[aria-label="Tool grants owner retained draft"]')!;
    await fill(draft, "fs.write");
    await activate("Approvals");
    expect(window.location.pathname).toBe("/settings/safety");
    expect(draft.isConnected).toBe(true);
    expect(draft.value).toBe("fs.write");
    expect(owner.unmounted).not.toHaveBeenCalled();
  });
  it.each([
    ["voice transcription", "/settings/advanced#voice-runtime", "Voice", "Voice owner"],
    ["daemon", "/settings/advanced#managed-runtime", "Server", "Runtime owner"],
    ["write root", "/settings/safety#browser-errands", "Errands and files", "Filesystem write roots owner"],
    ["scoped allow", "/settings/safety#tool-grants", "Tool rules", "Tool grants owner"],
  ])("opens the tab that holds the control when %s is searched", async (query, href, label, name) => {
    await render();
    await fill(container.querySelector<HTMLInputElement>('input[type="search"]')!, query);
    await act(async () => container.querySelector<HTMLAnchorElement>(`a[href="${href}"]`)!.click());
    expect(active()).toBe(label);
    await vi.waitFor(() => expect(container.textContent).toContain(name));
  });
  it("describes each page in its own words", async () => {
    const said = new Set<string>();
    for (const page of buildSettingsIndex()) {
      await render(`/settings/${page.id}?shell=cockpit`);
      expect(page.description).toMatch(/^[A-Z].+\.$/u);
      expect(container.querySelector("header")?.textContent).toContain(page.description);
      said.add(page.description!);
    }
    expect(said.size).toBe(6);
  });
  it("links Trust & policy to the one explanation of how rules combine", async () => {
    await render("/settings/safety?shell=cockpit#trust-policy");
    await vi.waitFor(() => expect(container.textContent).toContain("Trust owner"));
    const link = container.querySelector<HTMLAnchorElement>('a[href="/settings/safety#permission-profile"]')!;
    expect(link.textContent).toBe("See how rules combine in Permissions");
    await act(async () => link.click());
    expect(window.location.hash).toBe("#permission-profile");
    await vi.waitFor(() => expect(container.textContent).toContain("Permission owner"));
  });
  it("refuses a controlled hidden capability hash without replacing the document and returns to Blueprint", async () => {
    await render("/settings/citadel?shell=cockpit#citadel-blueprint");
    await vi.waitFor(() => expect(container.textContent).toContain("Blueprint owner"));
    const documentOwner = document.documentElement;
    const current = window.location.pathname + window.location.search;
    await act(async () => {
      window.location.hash = "citadel-capabilities";
      window.dispatchEvent(new Event("hashchange"));
    });
    await vi.waitFor(() =>
      expect(container.textContent).toContain(
        "Citadel capabilities is not part of this release, so it can't be opened here.",
      ),
    );
    expect(window.location.pathname + window.location.search).toBe(current);
    expect(document.documentElement).toBe(documentOwner);
    expect(tab("Citadel capabilities")).toBeUndefined();
    expect(tab("Workspace capabilities")).toBeUndefined();
    expect(container.querySelector('[aria-label="citadel capabilities citadel-a retained draft"]')).toBeNull();
    expect(container.querySelector('[aria-label="workspace capabilities workspace-a retained draft"]')).toBeNull();
    await act(async () => {
      window.location.hash = "citadel-blueprint";
      window.dispatchEvent(new Event("hashchange"));
    });
    await vi.waitFor(() => expect(container.textContent).toContain("Blueprint owner"));
    expect(document.documentElement).toBe(documentOwner);
    expect(active()).toBe("Export/import · Blueprint");
  });
  it("withholds hidden capability owners on direct links and routes visible hooks to the active scope", async () => {
    await render("/settings/citadel?shell=cockpit#citadel-capabilities");
    expect(container.querySelector('[aria-label="citadel capabilities citadel-a retained draft"]')).toBeNull();
    expect(container.querySelector('[aria-label="workspace capabilities workspace-a retained draft"]')).toBeNull();
    expect(tab("Workspace capabilities")).toBeUndefined();
    expect(tab("Citadel capabilities")).toBeUndefined();
    expect(container.textContent).toContain("Settings destination unavailable");
    await render("/settings/citadel?shell=cockpit#workspace-capabilities");
    expect(container.querySelector('[aria-label="workspace capabilities workspace-a retained draft"]')).toBeNull();
    expect(container.textContent).toContain("is not part of this release, so it can't be opened here.");
    const entries = buildSettingsIndex().flatMap((page) => page.entries);
    expect(entries.find((entry) => entry.section === "citadel-capabilities")?.href).toBe(
      "/settings/citadel#citadel-capabilities",
    );
    expect(entries.find((entry) => entry.section === "workspace-capabilities")?.href).toBe(
      "/settings/citadel#workspace-capabilities",
    );
    await render("/settings/safety?shell=cockpit#hooks");
    expect(container.querySelector('[aria-label="Hooks workspace-a retained draft"]')).not.toBeNull();
    expect(entries.find((entry) => entry.section === "hooks")?.href).toBe("/settings/safety#hooks");
  });
  it("shows native General tabs without duplicate detailed cards and retains owner state across tabs and search", async () => {
    await render();
    expect(active()).toBe("Appearance");
    expect(container.querySelector('a[href="/settings/general?shell=classic"]')).toBeNull();
    expect(owner.mounted.mock.calls.map(([name]) => name)).toEqual(["Appearance owner"]);
    expect(container.querySelector('[aria-label="Personality owner retained draft"]')).toBeNull();
    await activate("Personalities · Experimental");
    const draft = container.querySelector<HTMLInputElement>('[aria-label="Personality owner retained draft"]')!;
    await fill(draft, "Unsaved voice");
    expect(window.location.hash).toBe("#work-personality");
    expect(window.location.search).toBe("?shell=cockpit");
    await activate("Appearance");
    expect(draft.closest('[role="tabpanel"]')?.hasAttribute("hidden")).toBe(true);
    await activate("Personalities · Experimental");
    expect(draft.value).toBe("Unsaved voice");
    await fill(container.querySelector('input[type="search"]')!, "notifications");
    const hit = container.querySelector('a[href="/settings/general#appearance"]')!;
    expect(hit).not.toBeNull();
    expect(hit.textContent).not.toContain("Opens cockpit controls");
    await fill(container.querySelector('input[type="search"]')!, "");
    expect(active()).toBe("Personalities · Experimental");
    expect(draft.value).toBe("Unsaved voice");
    expect(owner.mounted.mock.calls.map(([name]) => name)).toEqual(["Appearance owner", "Personality owner"]);
    expect(owner.unmounted).not.toHaveBeenCalled();
  });
  it("moves keyboard focus without implicit activation and binds the panel to its tab", async () => {
    await render();
    await act(async () => {
      tab("Appearance").focus();
      tab("Appearance").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(tab("Your work")));
    await act(async () =>
      tab("Your work").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })),
    );
    await vi.waitFor(() => expect(document.activeElement).toBe(tab("Personalities · Experimental")));
    expect(active()).toBe("Appearance");
    expect(owner.mounted.mock.calls.map(([name]) => name)).toEqual(["Appearance owner"]);
    await activate("Personalities · Experimental");
    const panel = document.getElementById(tab("Personalities · Experimental").getAttribute("aria-controls")!)!;
    expect(panel.getAttribute("role")).toBe("tabpanel");
    expect(panel.hasAttribute("hidden")).toBe(false);
    expect(panel.getAttribute("aria-labelledby")).toBe(tab("Personalities · Experimental").id);
    await act(async () =>
      tab("Personalities · Experimental").dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })),
    );
    await vi.waitFor(() => expect(document.activeElement).toBe(tab("Appearance")));
    expect(active()).toBe("Personalities · Experimental");
    expect(container.querySelector('[role="tablist"]')?.classList.contains("overflow-x-auto")).toBe(true);
    expect(container.querySelector('[role="tablist"]')?.classList.contains("max-w-full")).toBe(true);
  });
  it("restores exact section on Back and hash changes while supporting existing section routes", async () => {
    await render("/settings/personalities?shell=cockpit");
    expect(active()).toBe("Personalities · Experimental");
    await activate("Appearance");
    await activate("Personalities · Experimental");
    await act(async () => window.history.back());
    await vi.waitFor(() => expect(active()).toBe("Appearance"));
    await act(async () => {
      window.location.hash = "work-personality";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(active()).toBe("Personalities · Experimental");
    expect(owner.unmounted).not.toHaveBeenCalled();
  });
  it("keeps all grouped owner destinations in ordered tabs with native hrefs", async () => {
    const pages = buildSettingsIndex();
    expect(pages.flatMap((page) => page.entries)).toHaveLength(27);
    expect(pages.flatMap((page) => page.entries).every((entry) => !entry.href.includes("shell="))).toBe(true);
    for (const page of pages) {
      window.history.replaceState(null, "", `/settings/${page.id}?shell=cockpit`);
      await act(async () => window.dispatchEvent(new PopStateEvent("popstate")));
      await act(async () => root.render(settingsView()));
      const discoverable = page.entries.filter((entry) => entry.discoverable);
      // A page with one section shows no section tabs at all (ST-N02).
      expect([...container.querySelectorAll('[role="tab"]')].map((item) => item.textContent)).toEqual(
        discoverable.length <= 1
          ? []
          : discoverable.map(
              (entry) =>
                `${entry.tabLabel ?? entry.label}${entry.releaseStatus === "experimental" ? " · Experimental" : ""}`,
            ),
      );
    }
    expect(selectedSettingsSection(pages.find((page) => page.id === "safety")!, "safety", "approval-mode")).toBe(
      "approvals",
    );
    expect(
      selectedSettingsSection(pages.find((page) => page.id === "safety")!, "safety", "filesystem-write-roots"),
    ).toBe("errands");
    expect(selectedSettingsSection(pages[0]!, "general", "application-updates")).toBe("general");
  });
});

it.each(["#updates", "#application-updates"])(
  "opens the General appearance owner for the update links' %s anchor",
  async (anchor) => {
    await render(`/settings/general?shell=cockpit${anchor}`);
    await vi.waitFor(() => expect(container.textContent).toContain("Appearance owner"));
    expect(container.textContent).not.toContain("Settings destination unavailable");
    expect(active()).toBe("Appearance");
  },
);

it.each(["/settings/unknown?shell=cockpit", "/settings/general?shell=cockpit#unknown"])(
  "does not silently substitute another panel for %s",
  async (href) => {
    await render(href);
    expect(container.textContent).toContain("Settings destination unavailable");
    expect(container.querySelector('[aria-label="Appearance owner retained draft"]')).toBeNull();
    const home = [...container.querySelectorAll("a")].find((item) => item.textContent === "Open Settings");
    expect(home?.getAttribute("href")).toBe("/settings/general");
    await act(async () => home!.click());
    await vi.waitFor(() => expect(window.location.pathname).toBe("/settings/general"));
    expect(container.textContent).not.toContain("Settings destination unavailable");
  },
);

// Capabilities › Tools links each blocked tool to the rule that blocks it. Every one of those links has to land on a
// section SettingsArea accepts, with that section's owner mounted, and never on "Settings destination unavailable".
const BLOCK_TARGET_OWNERS: Record<string, string> = {
  "/settings/safety#permission-profile": "Permission owner",
  "/settings/safety#approval-mode": "Approval owner",
  "/settings/safety#tool-grants": "Tool grants owner",
  "/settings/safety#filesystem-write-roots": "Filesystem write roots owner",
  "/settings/citadel#citadel-wards": "Wards owner",
};

describe("the Settings targets of the Tools panel", () => {
  const blocks = Object.keys(TOOL_BLOCK_LINES) as CapabilityToolBlock[];
  const hrefs = new Set([
    SAFETY_RULES_HREF,
    ...blocks.flatMap((block) => (["files", "git"] as const).map((groupId) => toolBlockHref(block, groupId))),
  ]);

  it("covers every block and keeps a known owner for each target", () => {
    expect(blocks).toHaveLength(5);
    expect([...hrefs].sort()).toEqual(Object.keys(BLOCK_TARGET_OWNERS).sort());
  });

  it.each(Object.entries(BLOCK_TARGET_OWNERS))("opens %s on its owner", async (href, owner) => {
    await render(href.replace("#", "?shell=cockpit#"));
    await vi.waitFor(() => expect(container.textContent).toContain(owner));
    expect(container.textContent).not.toContain("Settings destination unavailable");
    expect(container.textContent).not.toContain("does not match");
  });
});

const LANE_TARGET_OWNERS: Record<string, string> = {
  "/settings/access#device-access": "Access owner",
  "/settings/advanced#voice-runtime": "Voice owner",
};

describe("the Settings targets of the Diagnostics lanes", () => {
  const targets = Object.values(FIRST_RUN_LANE_DESTINATIONS).filter((href) => href.startsWith("/settings/"));

  it("keeps a known owner for each Settings target", () => {
    expect([...targets].sort()).toEqual(Object.keys(LANE_TARGET_OWNERS).sort());
  });

  it.each(Object.entries(LANE_TARGET_OWNERS))(
    "opens the Diagnostics lane target %s on %s (U-FR-002)",
    async (href, owner) => {
      await render(href.replace("#", "?shell=cockpit#"));
      await vi.waitFor(() => expect(container.textContent).toContain(owner));
      expect(container.textContent).not.toContain("Settings destination unavailable");
    },
  );
});

it("names a held-back page as not part of this release (U-ST-018)", async () => {
  await render("/settings/citadel?shell=cockpit#workspace-capabilities");
  expect(container.textContent).toContain("is not part of this release, so it can't be opened here.");
  expect(container.textContent).not.toContain("Technical display preferences");
});
