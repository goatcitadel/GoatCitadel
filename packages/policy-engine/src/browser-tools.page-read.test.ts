import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolPolicyConfig } from "@goatcitadel/contracts";

const mocked = vi.hoisted(() => ({ launch: vi.fn() }));
vi.mock("playwright", () => ({ chromium: { launch: mocked.launch } }));

import { executeBrowserTool } from "./browser-tools.js";

type BrowserToolName = Parameters<typeof executeBrowserTool>[0];

const config: ToolPolicyConfig = {
  profiles: { minimal: ["browser.*"] },
  tools: { profile: "minimal", allow: [], deny: [] },
  agents: {},
  sandbox: {
    writeJailRoots: [],
    readOnlyRoots: [],
    networkAllowlist: ["example.com"],
    riskyShellPatterns: [],
    requireApprovalForRiskyShell: true,
  },
};

function openPage(
  url: string,
  title: string,
  innerText: (selector: string) => Promise<string>,
  waits: { waitForLoadState?: () => Promise<void>; waitForTimeout?: (ms: number) => Promise<void> } = {},
): string[] {
  const selectors: string[] = [];
  const page = {
    goto: async () => ({ status: () => 200 }),
    waitForLoadState: async () => undefined,
    waitForTimeout: async () => undefined,
    ...waits,
    title: async () => title,
    url: () => url,
    locator: (selector: string) => {
      selectors.push(selector);
      return { first: () => ({ innerText: () => innerText(selector) }) };
    },
  };
  mocked.launch.mockResolvedValueOnce({
    newContext: async () => ({ newPage: async () => page }),
    close: async () => undefined,
  });
  return selectors;
}

afterEach(() => vi.clearAllMocks());

describe("reading a page in the native browser", () => {
  it.each<[BrowserToolName, Record<string, unknown>, string, string]>([
    ["browser.navigate", {}, "body", "textSnippet"],
    ["browser.extract", { selector: "main" }, "main", "text"],
  ])("%s reads an ordinary page without weather probes or a weather label", async (tool, args, selector, field) => {
    const url = "https://example.com/notes";
    const text = "A clear summary. Rotate the part 90° before use.";
    const selectors = openPage(url, "Release notes", async () => text);

    const result = await executeBrowserTool(tool, { url, backend: "native", ...args }, config);

    expect(result).toMatchObject({ extractionMode: "text", fallbackUsed: false, [field]: text });
    expect(result.weather).toBeUndefined();
    expect(selectors).toEqual([selector]);
  });

  it.each<[BrowserToolName, Record<string, unknown>, string]>([
    ["browser.extract", { selector: "#missing" }, "text"],
    ["browser.interact", { finalSelector: "#missing", steps: [{ action: "wait" }] }, "textSnippet"],
  ])("%s says so when the selector found nothing and the whole page was read", async (tool, args, field) => {
    const url = "https://example.com/notes";
    openPage(url, "Release notes", async (selector) => {
      if (selector !== "body") throw new Error("Timeout 5000ms exceeded.");
      return "Whole page";
    });

    const result = await executeBrowserTool(tool, { url, backend: "native", ...args }, config);

    expect(result).toMatchObject({
      [field]: "Whole page",
      wholePageText: true,
      selectorNote: "Nothing could be read with this selector, so the text is from the whole page.",
    });
  });

  it.each<[BrowserToolName, string, string, string]>([
    ["browser.navigate", "https://example.com/item", "Forecast for sales", "textSnippet"],
    ["browser.navigate", "https://example.com/forecast", "Quarterly outlook", "textSnippet"],
    ["browser.extract", "https://example.com/item", "Forecast for sales", "text"],
    ["browser.extract", "https://example.com/forecast", "Quarterly outlook", "text"],
  ])("%s looks for no weather in a forecast of something else: %s, %s", async (tool, url, title, field) => {
    const selectors = openPage(url, title, async (selector) => {
      if (selector !== "body" && selector !== "main") throw new Error("missing");
      return "The outlook is clear";
    });

    const result = await executeBrowserTool(tool, { url, selector: "main", backend: "native" }, config);

    expect(result).toMatchObject({ [field]: "The outlook is clear" });
    expect(result.weather).toBeUndefined();
    expect(selectors.filter((selector) => selector !== "body" && selector !== "main")).toEqual([]);
  });

  it.each(["Weatherproof jacket", "Weathering steel", "Sales forecast"])(
    "does not take %s for a weather page",
    async (title) => {
      const url = "https://example.com/item";
      openPage(url, title, async () => "Keeps out rain at 40°F");

      const result = await executeBrowserTool("browser.navigate", { url, backend: "native" }, config);

      expect(result.weather).toBeUndefined();
    },
  );

  it.each([
    ["https://example.com/austin", "Austin Weather"],
    ["https://example.com/city", "Austin - OpenWeatherMap"],
    ["https://example.com/austin", "Seattle 10-Day Forecast"],
    ["https://example.com/weather/austin", "Austin"],
    ["https://example.com/city", "Forecast for Austin | Example"],
    ["https://example.com/forecast/austin", "Austin"],
  ])("probes the weather selectors of %s (%s) together, so missing ones cost one wait", async (url, title) => {
    let waiting = 0;
    let mostWaiting = 0;
    openPage(url, title, async (selector) => {
      if (selector === "body") return "68°F Cloudy";
      waiting += 1;
      mostWaiting = Math.max(mostWaiting, waiting);
      await new Promise((resolve) => setTimeout(resolve, 5));
      waiting -= 1;
      if (selector === "h1") return "Austin, TX";
      throw new Error("Timeout");
    });

    const result = await executeBrowserTool("browser.navigate", { url, backend: "native" }, config);

    expect(mostWaiting).toBe(16);
    expect(result.weather).toMatchObject({ location: "Austin, TX", temperature: "68°F", condition: "Cloudy" });
  });

  it.each<[BrowserToolName, Record<string, unknown>]>([
    ["browser.navigate", {}],
    ["browser.extract", { selector: "main" }],
  ])("%s finds the weather of a forecast page whose temperature comes late in the text", async (tool, args) => {
    const url = "https://example.com/forecast/austin";
    openPage(url, "Forecast for Austin | Example", async (selector) => {
      if (selector === "body" || selector === "main") return `${"Menu ".repeat(2_600)}68°F Cloudy`;
      if (selector === "h1") return "Austin, TX";
      if (selector === "[data-testid='TemperatureValue']") return "68°F";
      throw new Error("Timeout");
    });

    const result = await executeBrowserTool(tool, { url, backend: "native", ...args }, config);

    expect(result.weather).toMatchObject({ location: "Austin, TX", temperature: "68°F" });
  });

  it("lets a page built by scripts settle before reading it", async () => {
    const url = "https://example.com/app";
    let text = "Loading";
    openPage(url, "App", async () => text, {
      waitForLoadState: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        text = "Loaded content";
      },
      waitForTimeout: (ms) => new Promise((resolve) => setTimeout(resolve, ms / 100)),
    });

    const result = await executeBrowserTool("browser.navigate", { url, backend: "native" }, config);

    expect(result.textSnippet).toBe("Loaded content");
  });

  it("reads a page that never goes quiet after the wait limit", async () => {
    const url = "https://example.com/live";
    const waited: number[] = [];
    openPage(url, "Live scores", async () => "2 : 1", {
      waitForLoadState: () => new Promise(() => undefined),
      waitForTimeout: async (ms) => void waited.push(ms),
    });

    const result = await executeBrowserTool("browser.navigate", { url, backend: "native" }, config);

    expect(result.textSnippet).toBe("2 : 1");
    expect(waited[0]).toBe(3000);
  });

  it("prefers the first matching selector, whichever answers first", async () => {
    const url = "https://example.com/weather";
    openPage(url, "Weather", async (selector) => {
      if (selector === "[data-testid='PresentationName']") {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return "Austin, TX";
      }
      if (selector === "h1") return "Site name";
      if (selector === "body") return "68°F Cloudy";
      throw new Error("Timeout");
    });

    const result = await executeBrowserTool("browser.navigate", { url, backend: "native" }, config);

    expect(result.weather).toMatchObject({ location: "Austin, TX" });
  });
});
