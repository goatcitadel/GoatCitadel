import { describe, expect, it } from "vitest";
import { RAIL_GROUPS, RAIL_ITEMS, getRouteReleaseScope, isPrimaryRailRoute } from "../../../app/route-model";
import { rankSearch } from "../../app/search-match";
import { buildConnectorSetupPage, buildSettingsIndex, type SettingsIndexPage } from "./settings-index";
import { buildSettingsSearchEntries, SETTINGS_SEARCH_ENTRIES } from "./settings-search";
import { buildConnectorSetupDestinations, buildSettingsDestinations } from "./settings-destinations";

const find = (query: string, pages: SettingsIndexPage[] = buildSettingsIndex()) =>
  rankSearch(query, buildSettingsSearchEntries(pages));

describe("cockpit settings index", () => {
  it("still finds every tab by any run of up to three of its search words", () => {
    const pages = buildSettingsIndex({ discovery: true });
    const missed = pages
      .flatMap((page) => page.entries)
      .flatMap((entry) => {
        const words = entry.searchTerms.split(/\s+/u).filter((word) => /[a-z0-9]/iu.test(word));
        const runs = words.flatMap((_, at) => [1, 2, 3].map((length) => words.slice(at, at + length).join(" ")));
        return [...new Set(runs)]
          .filter((run) => !find(run, pages).some((found) => found.href === entry.href))
          .map((run) => `${run} → ${entry.label}`);
      });
    expect(missed).toEqual([]);
  });

  it("names Citadel pages plain name first, with unchanged slugs", () => {
    const citadel = buildSettingsIndex().find((page) => page.id === "citadel")!;
    const labels = Object.fromEntries(citadel.entries.map((entry) => [entry.section, entry.label]));
    expect(labels).toMatchObject({
      "citadel-overview": "Citadel overview",
      citadel: "Guided setup · Mason",
      "citadel-wards": "Rules · Wards",
      "citadel-council": "Agents · Council",
      "citadel-vault": "Secrets · Vault",
      "citadel-blueprint": "Export/import · Blueprint",
    });
    expect(citadel.entries.find((entry) => entry.section === "citadel-wards")?.href).toBe(
      "/settings/citadel#citadel-wards",
    );
  });
  it("finds the spoken-reply voice by the words operators use for it", () => {
    for (const query of ["text to speech", "text-to-speech", "tts", "spoken replies"]) {
      const found = find(query);
      expect(
        found.map((entry) => entry.section),
        query,
      ).toContain("runtime");
      expect(
        found.map((entry) => entry.label),
        query,
      ).toContain("Voice");
    }
  });
  it("finds the model reasoning switch on Models by reasoning or thinking", () => {
    for (const query of ["reasoning", "thinking"]) {
      const found = find(query);
      expect(
        found.map((entry) => entry.section),
        query,
      ).toContain("providers");
    }
  });
  it("keeps six pages without Connections, and every setting still in Settings reachable", () => {
    const pages = buildSettingsIndex({ discovery: true });
    expect(pages.map((page) => page.label)).toEqual(["General", "Models", "Safety", "Citadel", "Access", "Advanced"]);
    expect(pages.every((page) => page.entries.length > 0)).toBe(true);
    // Every grouped section stays, except the four Connections sections that moved out of Settings.
    const moved = new Set(["channels", "integrations", "mcp", "web-search"]);
    // Safety's tools section and Advanced's runtime section are three short sections each; General's own is two.
    const extraTabs: Partial<Record<string, number>> = { tools: 2, runtime: 2, general: 1 };
    expect(pages.flatMap((page) => page.entries)).toHaveLength(
      (RAIL_GROUPS.settings ?? []).reduce(
        (total, group) =>
          total +
          group.sections.filter(
            (section) =>
              !moved.has(section) &&
              isPrimaryRailRoute(
                (RAIL_ITEMS.settings.find((item) => item.section === section) ??
                  RAIL_ITEMS.library.find((item) => item.section === section))!,
              ),
          ).length +
          group.sections.reduce((extra, section) => extra + (extraTabs[section] ?? 0), 0),
        0,
      ),
    );
    expect(pages.flatMap((page) => page.entries).some((entry) => moved.has(entry.section))).toBe(false);
    // Capability packs were retired; Advanced keeps only the runtime section, as three short ones.
    expect(
      buildSettingsIndex()
        .find((page) => page.id === "advanced")
        ?.entries.map((entry) => [entry.section, entry.subsection, entry.href, entry.discoverable]),
    ).toEqual([
      ["runtime", "features", "/settings/advanced#feature-switches", true],
      ["runtime", "voice", "/settings/advanced#voice-runtime", true],
      ["runtime", "server", "/settings/advanced#managed-runtime", true],
    ]);
    expect(pages.flatMap((page) => page.entries).find((entry) => entry.section === "providers")).toMatchObject({
      href: "/settings/models#providers",
      completeNative: true,
    });
    expect(pages.flatMap((page) => page.entries).some((entry) => entry.href === "/settings/first-run")).toBe(true);
    expect(
      pages.flatMap((page) => page.entries).some((entry) => entry.href === "/settings/safety#permission-profile"),
    ).toBe(true);
    expect(
      pages.flatMap((page) => page.entries).some((entry) => entry.href === "/settings/general#work-personality"),
    ).toBe(true);
    expect(pages.flatMap((page) => page.entries).some((entry) => entry.href === "/settings/access#device-access")).toBe(
      true,
    );
    expect(
      pages.flatMap((page) => page.entries).some((entry) => entry.href === "/settings/citadel#workspace-directory"),
    ).toBe(true);
    expect(pages.flatMap((page) => page.entries).find((entry) => entry.section === "citadel-blueprint")).toMatchObject({
      href: "/settings/citadel#citadel-blueprint",
      completeNative: true,
    });
    expect(
      pages.flatMap((page) => page.entries).some((entry) => entry.href === "/settings/advanced#managed-runtime"),
    ).toBe(true);
    expect(pages.flatMap((page) => page.entries).find((entry) => entry.section === "citadel-overview")).toMatchObject({
      href: "/settings/citadel#citadel-overview",
      completeNative: true,
    });
  });

  it("finds a setting by label or description across groups", () => {
    expect(find("provider")[0]).toMatchObject({ label: "Providers & models", href: "/settings/models#providers" });
    // ST-09: notification routing lives beside General › Attention, so search sends it there first.
    expect(find("notification routing")[0]).toMatchObject({ href: "/settings/general#notification-routing" });
    expect(find("routing").map((entry) => entry.section)).not.toContain("integrations");
    expect(find("scoped allow").map((entry) => entry.label)).toEqual(["Tool rules"]);
    // A phrase from a description still finds the setting it describes.
    expect(find("the voice that reads").map((entry) => entry.label)).toEqual(["Voice"]);
  });

  it("distinguishes the budget preference from the automatic background cap in search", () => {
    const pages = buildSettingsIndex({ discovery: true });
    const budgetLinks = (query: string) =>
      find(query, pages)
        .filter((entry) => entry.section === "budget")
        .map((entry) => entry.href);
    const preference = "/settings/safety#budget-mode";
    const daily = "/settings/safety#daily-spending-limit";
    const limit = "/settings/safety#automatic-background-budget";
    expect(budgetLinks("budget")).toEqual([preference, limit, daily]);
    expect(budgetLinks("budget preference")).toEqual([preference]);
    for (const query of ["daily limit", "spending limit"]) {
      expect(budgetLinks(query), query).toEqual([daily]);
    }
    for (const query of ["daily cap", "background budget"]) {
      expect(budgetLinks(query), query).toEqual([limit]);
    }
  });

  it.each(["automatic work", "pause", "stop goals", "autonomy", "undo recent changes", "revert"])(
    "finds the automatic work switch by %s",
    (term) => {
      const hrefs = find(term, buildSettingsIndex({ discovery: true })).map((entry) => entry.href);
      expect(hrefs).toContain("/settings/safety#automatic-work");
    },
  );

  it.each(["Claude Code CLI", "let it use GoatCitadel tools", "tool bridge"])(
    "finds the Claude Code CLI tools switch by %s on Models",
    (term) => {
      const entries = find(term);
      expect(entries.find((entry) => entry.section === "providers")?.href).toBe("/settings/models#providers");
    },
  );

  it.each([
    ["desktop system permission", "Appearance"],
    ["archive restore", "Workspaces"],
    // Integrations moved to Capabilities › Connectors › Advanced setup; Capability packs were retired.
    ["select activate chat", "Permissions"],
    ["signing", "Hooks"],
    ["basic password", "Access & devices"],
    ["voice transcription", "Voice"],
    ["write root", "Errands and files"],
    ["temp cleanup", "Errands and files"],
    ["fs.delete", "Errands and files"],
  ])("finds actual control terms %s on their native Cockpit owner", (term, label) => {
    const entries = find(term);
    expect(entries.find((entry) => entry.label === label)?.href).toMatch(/^\/settings\/[a-z-]+(#[a-z-]+)?$/u);
  });
});

it("keeps hidden destinations direct-only and labels discoverable experimental entries", () => {
  const direct = buildSettingsIndex();
  const entries = buildSettingsIndex({ discovery: true }).flatMap((page) => page.entries);
  expect(direct.flatMap((page) => page.entries).some((entry) => entry.section === "workspace-capabilities")).toBe(true);
  expect(
    entries.some((entry) => entry.section === "workspace-capabilities" || entry.section === "citadel-capabilities"),
  ).toBe(false);
  expect(entries.find((entry) => entry.section === "personalities")?.releaseStatus).toBe("experimental");
  expect(entries.find((entry) => entry.section === "citadel-vault")).toMatchObject({
    href: "/settings/citadel#citadel-vault",
    releaseStatus: "experimental",
  });
  expect(SETTINGS_SEARCH_ENTRIES.some((entry) => entry.section.endsWith("-capabilities"))).toBe(false);
  expect(find("workspace skills", buildSettingsIndex({ discovery: true }))).toEqual([]);
});

describe("cold Settings destination projection", () => {
  it.each([false, true])("matches every full index destination with discovery=%s", (discovery) => {
    const destinations = buildSettingsDestinations({ discovery });
    const fullPages = buildSettingsIndex({ discovery });
    expect(destinations.map((page) => page.label)).toEqual([
      "General",
      "Models",
      "Safety",
      "Citadel",
      "Access",
      "Advanced",
    ]);
    // Four sections moved out with Connections, and Capability packs were retired. General has its second tab, Your work.
    expect(destinations.flatMap((page) => page.entries)).toHaveLength(discovery ? 25 : 27);
    expect(
      fullPages.map((page) => ({
        ...page,
        entries: page.entries.map(
          ({ searchTerms: _searchTerms, releaseNote: _releaseNote, ...destination }) => destination,
        ),
      })),
    ).toStrictEqual(destinations);

    for (const page of fullPages) {
      for (const entry of page.entries) {
        const item =
          RAIL_ITEMS.settings.find((candidate) => candidate.section === entry.section) ??
          RAIL_ITEMS.library.find((candidate) => candidate.section === entry.section);
        expect(item, entry.section).toBeDefined();
        expect(entry.releaseNote, entry.section).toBe(getRouteReleaseScope(item!).note);
        expect(typeof entry.searchTerms, entry.section).toBe("string");
      }
    }
    for (const entry of destinations.flatMap((page) => page.entries)) {
      expect(entry).not.toHaveProperty("searchTerms");
      expect(entry).not.toHaveProperty("releaseNote");
    }
  });
});

describe("the retired Connections sections' new homes", () => {
  it("puts MCP servers, Integrations and Web & Search on Capabilities › Connectors › Advanced setup", () => {
    expect(buildConnectorSetupDestinations().map((entry) => [entry.section, entry.href, entry.completeNative])).toEqual(
      [
        ["mcp", "/capabilities/connectors/advanced#mcp-servers", true],
        ["integrations", "/capabilities/connectors/advanced#integration-connections", true],
        ["web-search", "/capabilities/connectors/advanced#web-search", true],
      ],
    );
    const page = buildConnectorSetupPage();
    expect(page.label).toBe("Advanced setup");
    expect(page.entries.every((entry) => entry.discoverable && entry.searchTerms.length > 0)).toBe(true);
  });
});

it("finds the Browser errands controls with a Settings-qualified query", () => {
  expect(find(" Settings  Browser errands ")).toEqual(find("browser errands"));
  expect(find("settings browser errands")).toContainEqual(expect.objectContaining({ label: "Browser errands" }));
});
