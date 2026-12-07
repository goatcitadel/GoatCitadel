import { describe, expect, it } from "vitest";
import { NATIVE_GOOGLE_ACTIONS, type CapabilityCatalogEntry } from "@goatcitadel/contracts";
import { createDefaultToolRegistry } from "@goatcitadel/policy-engine";
import {
  CAPABILITY_DISCOVERY_FULL_HINT,
  CAPABILITY_DISCOVERY_LOAD_HINT,
  discoveredToolNamesFromResult,
  limitDiscoveryResultToTools,
  projectCapabilityDiscoveryResult,
  rankCallableCapabilities,
  searchCallableCapabilities,
} from "./callable-capability-discovery.js";

const entry = (id: string, overrides: Partial<CapabilityCatalogEntry> = {}): CapabilityCatalogEntry => ({
  capabilityId: id,
  kind: "tool",
  category: "built_in",
  callable: true,
  title: id,
  summary: "Read calendar events",
  toolName: id,
  ...overrides,
});

const ids = (result: Record<string, unknown>): string[] =>
  (result.capabilities as Array<{ capabilityId: string }>).map((item) => item.capabilityId);

describe("callable capability discovery", () => {
  it("returns bounded metadata only and never promotes inactive or proposal records", () => {
    const result = searchCallableCapabilities({
      queries: ["calendar"],
      callableCatalog: [
        entry("inactive", { callable: false }),
        entry("proposal", { kind: "proposal" }),
        ...Array.from({ length: 9 }, (_, index) =>
          entry(`calendar.${index}`, { sourceRef: "private/path", declaredTools: ["shell.exec"] }),
        ),
      ],
    });
    expect(ids(result)).toHaveLength(8);
    expect(discoveredToolNamesFromResult(result)).toEqual(ids(result));
    expect(JSON.stringify(result)).not.toMatch(/private|declaredTools|inactive|proposal/);
    expect(result.discoveryOnly).toBe(true);
  });

  it("abstains for no match, validates bounds, and treats discovery text as nominations only", () => {
    expect(
      searchCallableCapabilities({ queries: ["unmatched"], callableCatalog: [entry("time.now")] }).capabilities,
    ).toEqual([]);
    for (const input of [
      { queries: ["x"], limit: 25 },
      { queries: ["x"], limit: 0 },
      { queries: [] },
      { queries: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] },
      { queries: [" "] },
      { queries: ["x".repeat(513)] },
    ]) {
      expect(() => searchCallableCapabilities({ ...input, callableCatalog: [] }), JSON.stringify(input)).toThrow(
        /bounded/,
      );
    }
    expect(discoveredToolNamesFromResult({ capabilities: [{ kind: "tool", toolName: "shell.exec" }] })).toEqual([]);
    expect(
      discoveredToolNamesFromResult({ discoveryOnly: true, capabilities: [{ kind: "skill", toolName: "shell.exec" }] }),
    ).toEqual([]);
  });

  it("nominates the top sixteen tools even when skills rank above them", () => {
    const capabilities = [
      ...Array.from({ length: 5 }, (_, index) => ({ kind: "skill", skillId: `skill-${index}` })),
      ...Array.from({ length: 18 }, (_, index) => ({ kind: "tool", toolName: `tool.${index}` })),
    ];
    expect(discoveredToolNamesFromResult({ discoveryOnly: true, capabilities })).toEqual(
      Array.from({ length: 16 }, (_, index) => `tool.${index}`),
    );
  });

  it("marks exactly the nominated tools as loaded and tells the model how to load the rest", () => {
    const catalog = [
      entry("skill.top", { kind: "skill", toolName: undefined, skillId: "skill.top" }),
      ...Array.from({ length: 18 }, (_, index) => entry(`tool.${index}`)),
    ];
    const result = projectCapabilityDiscoveryResult(catalog);
    const nominated = new Set(discoveredToolNamesFromResult(result));
    const tools = (result.capabilities as Array<{ toolName?: string; loaded?: boolean }>).filter(
      (item) => item.toolName,
    );
    expect(tools.map((item) => item.loaded)).toEqual(tools.map((item) => nominated.has(item.toolName!)));
    expect(tools.filter((item) => item.loaded)).toHaveLength(16);
    expect(result.loadHint).toBe(CAPABILITY_DISCOVERY_LOAD_HINT);
    expect(projectCapabilityDiscoveryResult(catalog.slice(0, 4)).loadHint).toBeUndefined();
  });

  it("does not call a tool loaded when the turn has no room left for it", () => {
    const result = projectCapabilityDiscoveryResult([entry("mail.read"), entry("mail.send"), entry("shell.exec")]);
    const limited = limitDiscoveryResultToTools(
      result,
      new Set(["mail.read", "mail.send"]),
      new Set(["mail.read"]),
    ) as typeof result;
    expect(limited.capabilities).toMatchObject([
      { toolName: "mail.read", loaded: true },
      { toolName: "mail.send", loaded: false },
    ]);
    expect(limited.loadHint).toBe(CAPABILITY_DISCOVERY_FULL_HINT);
    const roomy = limitDiscoveryResultToTools(result, new Set(["mail.read"]), new Set(["mail.read"])) as typeof result;
    expect(roomy.loadHint).toBeUndefined();
  });

  it("bm25 ranks parameter-text matches", () => {
    const callableCatalog = [
      entry("time.now", { summary: "Read the current time" }),
      entry("weather.get", { summary: "Read the forecast" }),
      entry("timezone.convert", { summary: "Convert between zones" }),
    ];
    const toolCatalog = [
      {
        toolName: "time.now",
        argSchema: { type: "object", properties: { zone: { type: "string", description: "IANA timezone name" } } },
      },
      { toolName: "weather.get", argSchema: { type: "object", properties: { city: { type: "string" } } } },
      { toolName: "timezone.convert", argSchema: { type: "object", properties: {} } },
    ];
    const [ranked] = rankCallableCapabilities({ queries: ["timezone"], callableCatalog, toolCatalog });
    // The name match ranks first; the tool whose only mention is a parameter description is still found.
    expect(ranked?.map((item) => item.capabilityId)).toEqual(["timezone.convert", "time.now"]);
    // A parameter name counts too, and camelCase or dotted names split into words.
    expect(
      rankCallableCapabilities({
        queries: ["city"],
        callableCatalog,
        toolCatalog,
      })[0]?.map((item) => item.capabilityId),
    ).toEqual(["weather.get"]);
    expect(
      rankCallableCapabilities({
        queries: ["convert"],
        callableCatalog: [entry("files.convertImage", { summary: "Change formats" })],
      })[0]?.map((item) => item.capabilityId),
    ).toEqual(["files.convertImage"]);
  });

  it("batch queries merge without duplicates", () => {
    const callableCatalog = [
      entry("gmail.send", { summary: "Send an email" }),
      entry("calendar.list", { summary: "List calendar events" }),
      entry("time.now", { summary: "Read the current time" }),
    ];
    const result = searchCallableCapabilities({
      queries: ["send email", "calendar events", "email"],
      callableCatalog,
    });
    expect(ids(result).sort()).toEqual(["calendar.list", "gmail.send"]);
    expect(new Set(ids(result)).size).toBe(ids(result).length);
  });

  it("limit defaults to 8 and caps at 24", () => {
    const callableCatalog = Array.from({ length: 30 }, (_, index) =>
      entry(`calendar.${String(index).padStart(2, "0")}`),
    );
    expect(ids(searchCallableCapabilities({ queries: ["calendar"], callableCatalog }))).toHaveLength(8);
    expect(ids(searchCallableCapabilities({ queries: ["calendar"], limit: 24, callableCatalog }))).toHaveLength(24);
  });

  it("finds the calendar listing tool when the model searches to move an appointment", () => {
    const builtins = createDefaultToolRegistry()
      .list()
      .map((tool) => ({ name: tool.name, description: tool.description }));
    const callableCatalog = [...builtins, ...NATIVE_GOOGLE_ACTIONS]
      // Both sources define some Calendar tools; the live catalog lists each once.
      .filter(
        (tool, index, all) =>
          tool.name.startsWith("calendar.") && all.findIndex((other) => other.name === tool.name) === index,
      )
      .map((tool) => entry(tool.name, { summary: tool.description }));
    // The queries Claude Sonnet 5.5 sent for "Move my dentist appointment to next Tuesday at 10am."
    const result = searchCallableCapabilities({
      queries: ["reschedule calendar appointment", "calendar event update"],
      limit: 5,
      callableCatalog,
    });
    expect(ids(result)).toContain("calendar.list");
  });
});

describe("searches Claude Sonnet 5.5 wrote for multi-step Chat requests", () => {
  const toolCatalog = createDefaultToolRegistry().toCatalog();
  const callableCatalog = toolCatalog.map((tool) => entry(tool.toolName, { summary: tool.description }));

  it.each([
    [
      ["read unread email", "today's calendar events", "memory recall goals"],
      ["gmail.read", "calendar.list", "memory.search"],
    ],
    [
      ["calendar events this week", "unread email inbox", "search memory weekly goals"],
      ["gmail.read", "calendar.list"],
    ],
    [
      ["read calendar events this week", "list unread email", "search memory weekly goals"],
      ["gmail.read", "memory.search"],
    ],
    [
      [
        "read unread email",
        "calendar events today",
        "memory recall goals",
        "git status workspace",
        "list files in folder",
      ],
      ["gmail.read", "calendar.list", "memory.search", "git.status", "project.files.list"],
    ],
  ])("loads every step's tool for %j", (queries, needed) => {
    const result = searchCallableCapabilities({ queries, limit: 3 * queries.length, callableCatalog, toolCatalog });
    expect(discoveredToolNamesFromResult(result)).toEqual(expect.arrayContaining(needed));
  });
});

describe("projectCapabilityDiscoveryResult loaded markers", () => {
  it("marks loaded with the same rule as discoveredToolNamesFromResult", () => {
    const long = `fixture.${"x".repeat(300)}`;
    const projected = projectCapabilityDiscoveryResult([
      { kind: "tool", capabilityId: "tool:long", title: "Long", summary: "s", toolName: long },
      { kind: "tool", capabilityId: "tool:short", title: "Short", summary: "s", toolName: "fixture.short" },
    ] as never);
    const marked = (projected.capabilities as Array<{ toolName: string; loaded: boolean }>)
      .filter((entry) => entry.loaded)
      .map((entry) => entry.toolName);
    expect(marked).toEqual(discoveredToolNamesFromResult(projected));
    expect(marked).toEqual(["fixture.short"]);
  });
});
