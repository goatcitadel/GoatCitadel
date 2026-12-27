// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import { retainsSettingsPage } from "../../app/cockpit-history";
import { SettingsArea } from "./SettingsArea";
import { FEATURE_SWITCHES, featureSwitchHref } from "./feature-switches";
import { MORE_FEATURES, SHOWN_FEATURE_GROUPS } from "./feature-switch-groups";
import {
  buildConnectorSetupPage,
  buildSettingsIndex,
  CONTROL_ANCHORS,
  hasSettingsDestination,
  SAFETY_CONTROLS,
  settingsEntryKey,
} from "./settings-index";
import { rankSearch } from "../../app/search-match";
import { buildSettingsSearchEntries } from "./settings-search";
import { cockpitSettingsGroups, SETTINGS_SUBSECTIONS, settingsSectionHref } from "./settings-route-homes";
import { selectedSettingsSection } from "./SettingsSectionTabs";

vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", async (original) => {
  const actual = await original<typeof import("@goatcitadel/mission-control-shared/state/ui-preferences")>();
  const scope = { activeCitadelId: "citadel-a", activeWorkspaceId: "workspace-a" };
  return { ...actual, useUiPreferences: () => ({ ...actual.useUiPreferences(), ...scope }) };
});
// The first-run stepper is its own page; the section status is what a Settings tab shows.
vi.mock("./FirstRunStatus", () => ({ FirstRunStatus: () => createElement("div", { id: "onboarding" }) }));

const pages = buildSettingsIndex();
const pageOf = (id: string) => pages.find((page) => page.id === id)!;

/** The tab each control's own link opens. A new anchor has to be added here with the tab that holds it. */
const TAB_OF_ANCHOR: Record<string, [page: string, tab: string]> = {
  "application-updates": ["general", "general"],
  "notification-routing": ["general", "general"],
  "chat-thinking-stream": ["models", "providers"],
  "claude-cli-tool-bridge": ["models", "providers"],
  "claude-cli-warm-continuation": ["models", "providers"],
  "approval-mode": ["safety", "approvals"],
  "settings-approval-skip": ["safety", "approvals"],
  "browser-errands": ["safety", "errands"],
  "browser-errand-approvals": ["safety", "errands"],
  "desktop-errands": ["safety", "errands"],
  "shell-commands": ["safety", "errands"],
  "filesystem-write-roots": ["safety", "errands"],
  "tool-grants": ["safety", "tool-rules"],
  "daily-spending-limit": ["safety", "budget"],
  "chat-reply-limits": ["safety", "budget"],
  "automatic-work": ["safety", "budget"],
  "automatic-background-budget": ["safety", "budget"],
  "voice-runtime": ["advanced", "voice"],
  "spoken-reply-voice": ["advanced", "voice"],
  "managed-runtime": ["advanced", "server"],
  "gateway-daemon": ["advanced", "server"],
  "gateway-auth": ["access", "access"],
};

describe("the tab each Settings link opens", () => {
  it("lists every control anchor", () => {
    expect(Object.keys(TAB_OF_ANCHOR).sort()).toEqual(
      [...CONTROL_ANCHORS.keys(), ...SAFETY_CONTROLS.map((entry) => entry.anchor)].sort(),
    );
  });

  it.each([
    ...Object.entries(TAB_OF_ANCHOR).map(([anchor, [page, tab]]) => [`/settings/${page}#${anchor}`, tab]),
    ...FEATURE_SWITCHES.map((entry) => [featureSwitchHref(entry.flag), "features"]),
    ["/settings/advanced", "features"],
    ["/settings/advanced#feature-switches", "features"],
    ["/settings/advanced#feature-preference-review", "features"],
    ["/settings/advanced#runtime", "server"],
    ["/settings/runtime", "server"],
    ["/settings/runtime#voice-runtime", "voice"],
    ["/settings/safety", "approvals"],
    ["/settings/safety#tools", "approvals"],
    ["/settings/tools", "approvals"],
    ["/settings/tools#browser-errands", "errands"],
    ["/settings/tools#desktop-errands", "errands"],
    ["/settings/permissions", "permissions"],
    ["/settings/budget", "budget"],
    ["/settings/general", "general"],
    ["/settings/general#your-work", "your-work"],
    ["/settings/personalities", "personalities"],
  ])("opens %s on %s", (href, tab) => {
    const url = new URL(href, "http://cockpit.invalid");
    const route = url.pathname.split("/")[2]!;
    const page =
      pages.find((item) => item.id === route) ??
      pages.find((item) => item.entries.some((entry) => entry.section === route))!;
    const hash = url.hash.slice(1);
    expect(selectedSettingsSection(page, route, hash)).toBe(tab);
    // Feature links are recognized by their own check.
    if (hash && !hash.startsWith("feature-")) expect(hasSettingsDestination(page, hash)).toBe(true);
  });

  it("recognizes a control's link only on the page that has its tab", () => {
    for (const [anchor, [id]] of Object.entries(TAB_OF_ANCHOR))
      expect(
        pages.filter((page) => hasSettingsDestination(page, anchor)).map((page) => page.id),
        anchor,
      ).toEqual([id]);
  });

  it("keeps every section's own address on a tab of that section", () => {
    for (const section of cockpitSettingsGroups().flatMap((group) => group.sections)) {
      const url = new URL(settingsSectionHref(section, { area: "settings" }), "http://cockpit.invalid");
      const page = pages.find((item) => item.entries.some((entry) => entry.section === section))!;
      const selected = selectedSettingsSection(page, section, url.hash.slice(1));
      expect(page.entries.find((entry) => settingsEntryKey(entry) === selected)?.section, section).toBe(section);
    }
  });

  it("keeps the page mounted when one of its tabs opens another", () => {
    for (const [path, id] of [
      ["general", "general"],
      ["advanced", "advanced"],
      ["safety", "safety"],
      // A link to the section itself keeps its own path until a tab is chosen.
      ["runtime", "advanced"],
      ["tools", "safety"],
    ] as const) {
      const from = `/settings/${path}?shell=cockpit#elsewhere`;
      for (const entry of pageOf(id).entries)
        expect(retainsSettingsPage(from, entry.href.replace("#", "?shell=cockpit#")), entry.href).toBe(true);
    }
  });

  it("leaves the connector setup tabs as they were", () => {
    const page = buildConnectorSetupPage();
    expect(page.entries.map(settingsEntryKey)).toEqual(["mcp", "integrations", "web-search"]);
    expect(page.entries.every((entry) => entry.subsection === undefined)).toBe(true);
    expect(selectedSettingsSection(page, undefined, "")).toBe("mcp");
    expect(selectedSettingsSection(page, undefined, "integration-connections")).toBe("integrations");
    expect(selectedSettingsSection(page, undefined, "web-search")).toBe("web-search");
  });
});

describe("the short sections", () => {
  it("names the tabs in order, each with its own address and description", () => {
    const labels = (id: string) => pageOf(id).entries.map((entry) => entry.label);
    expect(labels("advanced")).toEqual(["Features", "Voice", "Server"]);
    expect(pageOf("general").entries.map((entry) => entry.tabLabel ?? entry.label)).toEqual([
      "Appearance",
      "Your work",
      "Personalities",
    ]);
    expect(labels("safety")).toEqual([
      "Approvals",
      "Errands and files",
      "Tool rules",
      "Permissions",
      "Trust & policy",
      "Hooks",
      "Budgets",
    ]);
    const split = pages.flatMap((page) => page.entries).filter((entry) => entry.subsection);
    expect(split).toHaveLength(7);
    for (const field of ["href", "label", "description", "searchTerms"] as const)
      expect(new Set(split.map((entry) => entry[field])).size, field).toBe(7);
    expect(Object.values(SETTINGS_SUBSECTIONS).flat()).toHaveLength(7);
  });

  // Every phrase these two sections were found by before they were split, and the tab that holds the control now.
  it.each([
    ["managed command path", "server"],
    ["alias enabled", "server"],
    ["auto start", "server"],
    ["daemon", "server"],
    ["install runtime", "server"],
    ["runtime configuration", "server"],
    ["gateway process", "server"],
    ["managed local runtime", "server"],
    ["voice transcription", "voice"],
    ["spoken replies", "voice"],
    ["speech speak aloud piper", "voice"],
    ["text to speech", "voice"],
    ["text-to-speech", "voice"],
    ["tts", "voice"],
    ["local voice", "voice"],
    ["features feature switch", "features"],
    ["memory administration", "features"],
    ["maintenance", "features"],
    ["skills in chat", "features"],
    ["connectors in chat", "features"],
    ["connector diagnostics", "features"],
    ["scheduler review", "features"],
    ["engineering learnings", "features"],
    ["provider fallback", "features"],
    ["subagents", "features"],
    ["utility model", "features"],
    ["background jobs", "features"],
    ["approval prompt mode", "approvals"],
    ["filesystem write root folder", "errands"],
    ["temp cleanup delete", "errands"],
    ["fs.write fs.delete fs.copy fs.move fs.patch", "errands"],
    ["computer use windows monitor", "errands"],
    ["allow deny scoped tool grant create revoke expiry", "tool-rules"],
    ["scoped allow", "tool-rules"],
    ["tool catalog", "tool-rules"],
    ["tools", "tool-rules"],
    ["job title", "your-work"],
    ["what you do", "your-work"],
    ["fields you know well", "your-work"],
    ["work passport", "your-work"],
  ])("finds %s on the %s tab", (term, tab) => {
    const holder = pages.flatMap((page) => page.entries).find((entry) => entry.subsection === tab)!;
    const found = rankSearch(term, buildSettingsSearchEntries(pages));
    expect(found.map((entry) => entry.href)).toContain(holder.href);
  });

  it("offers the errand links once, in place of the tab that holds both", () => {
    const found = rankSearch("errands", buildSettingsSearchEntries(pages)).filter((entry) =>
      entry.href.startsWith("/settings/safety"),
    );
    expect(found.map((entry) => entry.label)).toEqual(["Browser errands", "Desktop errands"]);
  });

  it("puts every switch in exactly one group", () => {
    const grouped = [...SHOWN_FEATURE_GROUPS.flatMap((group) => group.features), ...MORE_FEATURES];
    expect(grouped.map((entry) => entry.flag).sort()).toEqual(FEATURE_SWITCHES.map((entry) => entry.flag).sort());
    // About 100px a row, so more open rows than this take the page past the 3,000px it is kept under.
    expect(SHOWN_FEATURE_GROUPS.flatMap((group) => group.features).length).toBeLessThanOrEqual(24);
  });

  it("shows the sandbox Code Mode needs directly under Code Mode", () => {
    const chat = SHOWN_FEATURE_GROUPS.find((group) => group.id === "chat")!.features.map((entry) => entry.flag);
    expect(chat[chat.indexOf("codeModeV1Enabled") + 1]).toBe("codeModeHostSandboxEnabled");
    expect(MORE_FEATURES.map((entry) => entry.flag)).toContain("canvasHtmlWidgetsV1Enabled");
  });
});

describe("the rendered sections", () => {
  let root: Root, container: HTMLDivElement, client: QueryClient;
  beforeEach(() => {
    // No Gateway: each control still renders its own heading and anchor around its load state.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 503 })),
    );
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });
  afterEach(() => {
    act(() => root.unmount());
    client.clear();
    container.remove();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  });
  async function render(href: string) {
    window.history.replaceState(null, "", href.replace(/(#.*)?$/u, "?shell=cockpit$1"));
    await act(async () =>
      root.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(CockpitNavigationProvider, null, createElement(SettingsArea)),
        ),
      ),
    );
  }
  const shown = (id: string) => {
    const element = document.getElementById(id);
    return Boolean(element && !element.closest("[hidden]"));
  };

  const ANCHOR_LINKS = [
    ...Object.entries(TAB_OF_ANCHOR).map(([anchor, [page]]) => `/settings/${page}#${anchor}`),
    ...pages.flatMap((page) =>
      page.entries.filter((entry) => entry.discoverable && entry.href.includes("#")).map((entry) => entry.href),
    ),
  ];
  // Two tabs' own addresses name no element, and routing shows only while its feature is on; the table above covers them.
  const WITHOUT_ELEMENT = new Set([
    "/settings/general#appearance",
    "/settings/general#notification-routing",
    "/settings/models#providers",
  ]);
  it.each([...new Set(ANCHOR_LINKS)].filter((href) => !WITHOUT_ELEMENT.has(href)))(
    "shows the control %s names",
    async (href) => {
      await render(href);
      await vi.waitFor(() => expect(shown(href.split("#")[1]!), href).toBe(true), { timeout: 5_000 });
      expect(container.textContent).not.toContain("Settings destination unavailable");
    },
  );

  it("shows every feature switch on Features", async () => {
    await render("/settings/advanced");
    for (const entry of FEATURE_SWITCHES) expect(shown(entry.anchor), entry.anchor).toBe(true);
  });

  it.each([
    [
      "/settings/advanced",
      {
        "": ["feature-switches"],
        "#voice-runtime": ["voice-runtime", "spoken-reply-voice"],
        "#managed-runtime": ["managed-runtime", "gateway-daemon"],
      },
    ],
    [
      "/settings/safety",
      {
        "": ["approval-mode", "settings-approval-skip"],
        "#browser-errands": ["browser-errands", "desktop-errands", "filesystem-write-roots"],
        "#tool-grants": ["tool-grants"],
      },
    ],
  ] as [string, Record<string, string[]>][])("%s renders only one section's controls at a time", async (path, tabs) => {
    const all = Object.values(tabs).flat();
    for (const [hash, ids] of Object.entries(tabs)) {
      await render(`${path}${hash}`);
      await vi.waitFor(() => expect(all.filter(shown)).toEqual(ids), { timeout: 5_000 });
    }
  });
});
