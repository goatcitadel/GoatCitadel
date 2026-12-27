import type { ToolPolicyConfig } from "@goatcitadel/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocked = vi.hoisted(() => ({ launch: vi.fn() }));
// No test here may start a real browser: each one stubs the results page it needs.
vi.mock("playwright", () => ({ chromium: { launch: mocked.launch } }));

import { executeBrowserTool, type BrowserExecutionContext } from "./browser-tools.js";
import { resetFirecrawlReachabilityForTests } from "./firecrawl-reachability.js";

const config: ToolPolicyConfig = {
  profiles: { minimal: ["browser.*"] },
  tools: { profile: "minimal", allow: [], deny: [] },
  agents: {},
  sandbox: {
    writeJailRoots: [],
    readOnlyRoots: [],
    networkAllowlist: ["*"],
    riskyShellPatterns: [],
    requireApprovalForRiskyShell: true,
  },
};
const NOTE =
  "None of these results clearly matches the search words. They are the closest ones found and may be off topic.";
const QUERY = "brass desk lamp";
const lamp = { href: "https://shop.example/lamps/brass", title: "Brass Desk Lamp", snippet: "In stock" };
const news = { href: "https://portal.example/news", title: "Popular today", snippet: "Weather and sport" };
const games = { href: "https://portal.example/games", title: "Free games", snippet: "Play now" };
const asHit = ({ href, ...hit }: typeof lamp) => ({ ...hit, url: href });

type Hit = typeof lamp;
const engineOf = (url: string) => (new URL(url).hostname === "www.bing.com" ? "bing" : "duckduckgo");
const visits: string[] = [];

/** The results page of each built-in engine, as the browser would read it. */
function pageResults(byEngine: Partial<Record<"bing" | "duckduckgo", Hit[]>>) {
  mocked.launch.mockImplementation(async () => {
    let current = "";
    const page = {
      goto: async (url: string) => {
        current = url;
        visits.push(engineOf(url));
        return { status: () => 200 };
      },
      waitForLoadState: async () => undefined,
      waitForTimeout: async () => undefined,
      title: async () => "Search results",
      url: () => current,
      evaluate: async () => byEngine[engineOf(current)] ?? [],
    };
    return { newContext: async () => ({ newPage: async () => page }), close: async () => undefined };
  });
}

/** Firecrawl answers `/v2/search` with `web`; every other request is an engine's plain results page. */
function network(web: unknown[] | undefined, html: string | ((engine: string) => string) = "<html></html>") {
  const fetchMock = vi.fn(async (input: unknown) =>
    String(input).endsWith("/v2/search")
      ? Response.json({ success: true, data: web === undefined ? {} : { web } })
      : new Response(typeof html === "string" ? html : html(engineOf(String(input))), {
          headers: { "content-type": "text/html" },
        }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return {
    firecrawl: () => fetchMock.mock.calls.filter(([input]) => String(input).endsWith("/v2/search")).length,
    html: () => fetchMock.mock.calls.filter(([input]) => !String(input).endsWith("/v2/search")).length,
  };
}

const search = (args: Record<string, unknown>, context?: BrowserExecutionContext, policy = config) =>
  executeBrowserTool(
    "browser.search",
    { query: QUERY, searchEngineOrder: ["duckduckgo", "bing"], ...args },
    policy,
    context,
  );
const firecrawl = { backend: "firecrawl", firecrawlBaseUrl: "http://127.0.0.1:3002" };

beforeEach(() => {
  visits.length = 0;
  mocked.launch.mockReset();
});
afterEach(() => {
  resetFirecrawlReachabilityForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("built-in search engines", () => {
  it("tries the next engine when no result clearly matches, and lists clear matches before the cut", async () => {
    network([]);
    pageResults({ duckduckgo: [news, games], bing: [news, games, lamp] });

    const result = await search({ limit: 2 });

    expect(result).toMatchObject({ engine: "bing", attemptedEngines: ["duckduckgo", "bing"], fallbackUsed: false });
    expect(result.results).toEqual([asHit(lamp), asHit(news)]);
    expect(result).not.toHaveProperty("message");
  });

  it("returns the closest results with a note when no engine has a clear match", async () => {
    const requests = network([]);
    pageResults({ duckduckgo: [news, games], bing: [games] });

    const result = await search({ limit: 5 });

    expect(result).toMatchObject({ engine: "duckduckgo", attemptedEngines: ["duckduckgo", "bing"], message: NOTE });
    expect(result.results).toEqual([asHit(news), asHit(games)]);
    // An engine that listed results is not asked for its plain page as well.
    expect(requests.html()).toBe(0);
  });

  it("does the same on plain results pages", async () => {
    const link = ({ href, title, snippet }: Hit) => `<li><a href="${href}">${title}</a> ${snippet}</li>`;
    mocked.launch.mockRejectedValue(new Error("no browser"));

    network([], (engine) => (engine === "bing" ? link(lamp) : link(news)));
    expect(await search({})).toMatchObject({
      engine: "bing",
      attemptedEngines: ["duckduckgo", "bing"],
      results: [{ title: lamp.title, url: lamp.href }],
    });

    network([], (engine) => link(engine === "bing" ? games : news));
    expect(await search({})).toMatchObject({
      engine: "duckduckgo",
      attemptedEngines: ["duckduckgo", "bing"],
      results: [{ title: news.title, url: news.href }],
      message: NOTE,
    });
  });

  it("holds a site: search to that site and never leaves the configured engine order", async () => {
    const requests = network([]);
    const lookalike = {
      href: "https://notshop.example.com/returns",
      title: "shop.example.com returns",
      snippet: "shop.example.com",
    };
    pageResults({ bing: [lookalike] });

    const result = await search({ query: "returns site:shop.example.com", searchEngineOrder: ["bing"] });

    expect(result).toMatchObject({
      attemptedEngines: ["bing"],
      results: [asHit(lookalike)],
      message: "None of these results is on shop.example.com. They are the closest ones found and may be off topic.",
    });
    expect(visits).toEqual(["bing"]);
    expect(requests.html()).toBe(0);
  });

  it("reads each result's snippet from its own entry on a plain results page", async () => {
    network(
      [],
      '<li><a href="https://portal.example/news">Popular today</a> Weather</li>' +
        '<li><a href="https://shop.example/lamps/brass">shop.example https://shop.example › lamps</a>' +
        '<a href="https://shop.example/lamps/brass">Brass Desk Lamp</a> In stock</li>' +
        '<a href="https://portal.example/games">Free games</a> Play now' +
        '<a href="https://shop.example/lamps/oak">Oak desk lamp</a>',
    );
    mocked.launch.mockRejectedValue(new Error("no browser"));

    const result = await search({ limit: 4, searchEngineOrder: ["bing"] });

    expect(result.fallbackUsed).toBe(true);
    expect(result.results).toEqual([
      { title: "Brass Desk Lamp", url: "https://shop.example/lamps/brass", snippet: "Brass Desk Lamp In stock" },
      { title: "Oak desk lamp", url: "https://shop.example/lamps/oak", snippet: "Oak desk lamp" },
      { title: "Popular today", url: "https://portal.example/news", snippet: "Popular today Weather" },
      { title: "Free games", url: "https://portal.example/games", snippet: "Free games Play now" },
    ]);
  });

  it("uses a listing's headline when its breadcrumb links to the same address first", async () => {
    network([]);
    pageResults({
      duckduckgo: [{ ...lamp, title: "shop.examplehttps://shop.example › lamps", snippet: "shop.example" }, lamp],
    });

    expect((await search({})).results).toEqual([asHit(lamp)]);
  });

  it("starts no further engine once the search is cancelled", async () => {
    network([]);
    const abort = new AbortController();
    pageResults({});
    mocked.launch.mockImplementationOnce(async () => {
      abort.abort(new Error("cancelled search"));
      throw new Error("browser closed");
    });

    await expect(search({}, { signal: abort.signal })).rejects.toThrow("cancelled search");
    expect(visits).toEqual([]);
  });
});

describe("Firecrawl search with the built-in engines as backup", () => {
  const sessionId = "chat-1";

  it.each([[[]], [undefined]])("searches with the built-in engines when Firecrawl finds nothing (%j)", async (web) => {
    network(web);
    pageResults({ duckduckgo: [lamp] });

    expect(await search(firecrawl)).toMatchObject({
      backend: "native",
      requestedBackend: "firecrawl",
      fallbackUsed: true,
      fallbackCause: "no_results",
      results: [asHit(lamp)],
    });
  });

  it("keeps Firecrawl's empty answer when the backup is switched off or cannot run", async () => {
    network([]);
    pageResults({ duckduckgo: [lamp] });
    const empty = { backend: "firecrawl", fallbackUsed: false, attemptedEngines: ["firecrawl"], results: [] };

    expect(await search({ ...firecrawl, firecrawlFallbackToNative: false })).toMatchObject(empty);
    expect(visits).toEqual([]);

    const enginesBlocked = { ...config, sandbox: { ...config.sandbox, networkAllowlist: ["127.0.0.1:3002"] } };
    expect(await search(firecrawl, undefined, enginesBlocked)).toMatchObject(empty);
  });

  it("does not search again when policy hid every Firecrawl result", async () => {
    network([{ title: "Brass Desk Lamp", url: "https://other.example/lamp" }]);
    pageResults({ duckduckgo: [lamp] });

    expect(await search(firecrawl, { matchedGrantAllowedHosts: ["allowed.example"] })).toMatchObject({
      backend: "firecrawl",
      fallbackUsed: false,
      results: [],
    });
    expect(visits).toEqual([]);
  });

  it("lists clear Firecrawl matches first and marks weak ones without a second search", async () => {
    network([asHit(news), asHit(lamp)]);
    expect((await search(firecrawl)).results).toEqual([asHit(lamp), asHit(news)]);

    network([asHit(news)]);
    expect(await search(firecrawl)).toMatchObject({ backend: "firecrawl", results: [asHit(news)], message: NOTE });
    expect(visits).toEqual([]);
  });

  it("skips Firecrawl in one chat for two minutes after it twice missed what the engines found", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 0 });
    const requests = network([]);
    pageResults({ duckduckgo: [lamp] });

    await search(firecrawl, { sessionId });
    await search(firecrawl, { sessionId });
    expect(requests.firecrawl()).toBe(2);

    const paused = await search(firecrawl, { sessionId });
    expect(requests.firecrawl()).toBe(2);
    expect(paused).toMatchObject({
      backend: "native",
      results: [asHit(lamp)],
      fallbackCause: "paused",
      fallbackReason:
        "Firecrawl twice found nothing where the built-in search engines did, so searches in this chat skip it for up to 2 minutes.",
    });

    // Another chat, and a search that may only use Firecrawl, still ask it.
    await search(firecrawl, { sessionId: "chat-2" });
    await search({ ...firecrawl, firecrawlFallbackToNative: false }, { sessionId });
    expect(requests.firecrawl()).toBe(4);

    vi.setSystemTime(120_001);
    await search(firecrawl, { sessionId });
    expect(requests.firecrawl()).toBe(5);
  });

  const pauseFirecrawl = async () => {
    network([]);
    pageResults({ duckduckgo: [lamp] });
    await search(firecrawl, { sessionId });
    await search(firecrawl, { sessionId });
    pageResults({});
  };

  it.each([false, true])(
    "asks a paused Firecrawl once when the built-in engines find nothing (an empty answer allowed: %s)",
    async (allowEmptyResults) => {
      await pauseFirecrawl();
      const requests = network([asHit(lamp)]);

      const result = await search({ ...firecrawl, allowEmptyResults }, { sessionId });
      expect(result).toMatchObject({ backend: "firecrawl", fallbackUsed: false, results: [asHit(lamp)] });
      expect(requests.firecrawl()).toBe(1);

      // Having found something, it is asked first again.
      visits.length = 0;
      expect(await search(firecrawl, { sessionId })).toMatchObject({ backend: "firecrawl" });
      expect(visits).toEqual([]);
    },
  );

  it("reports the engines' failure when a paused Firecrawl cannot answer either, and stays cancelled", async () => {
    await pauseFirecrawl();
    const down = vi.fn(async (_input: unknown) => new Response("down", { status: 503, statusText: "Unavailable" }));
    vi.stubGlobal("fetch", down);
    await expect(search(firecrawl, { sessionId })).rejects.toThrow("browser.search failed: duckduckgo: ");
    expect(down.mock.calls.filter(([input]) => String(input).endsWith("/v2/search"))).toHaveLength(1);

    const abort = new AbortController();
    down.mockImplementation(async (input) => {
      if (String(input).endsWith("/v2/search")) abort.abort(new Error("cancelled search"));
      return new Response("down", { status: 503 });
    });
    await expect(search(firecrawl, { sessionId, signal: abort.signal })).rejects.toThrow("cancelled search");
  });

  it("does not blame Firecrawl when the built-in engines find nothing on topic either", async () => {
    const requests = network([]);
    pageResults({ duckduckgo: [news], bing: [games] });

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const result = await search(firecrawl, { sessionId });
      expect(result).toMatchObject({ backend: "native", results: [asHit(news)], message: NOTE });
      expect(requests.firecrawl()).toBe(attempt);
    }
  });

  it.each([false, true])(
    "does not blame Firecrawl for a search nobody can answer (an empty answer allowed: %s)",
    async (allowEmptyResults) => {
      const requests = network([]);
      pageResults({});

      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const result = await search({ ...firecrawl, allowEmptyResults }, { sessionId });
        expect(result).toMatchObject({ backend: "firecrawl", results: [] });
        expect(requests.firecrawl()).toBe(attempt);
      }
    },
  );

  it("counts only misses in a row, in one chat, that Firecrawl answered itself", async () => {
    pageResults({ duckduckgo: [lamp] });
    const missed = network([]);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await search(firecrawl, {});
      expect(missed.firecrawl()).toBe(attempt);
    }

    await search(firecrawl, { sessionId });
    network([asHit(lamp)]);
    await search(firecrawl, { sessionId });
    const again = network([]);
    await search(firecrawl, { sessionId });
    await search(firecrawl, { sessionId });
    expect(again.firecrawl()).toBe(2);

    const down = vi.fn(async () => new Response("down", { status: 503, statusText: "Unavailable" }));
    vi.stubGlobal("fetch", down);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await search(firecrawl, { sessionId: "chat-2" });
      expect(down).toHaveBeenCalledTimes(attempt);
    }
  });

  it("names an unreachable Firecrawl as unavailable, and starts nothing after a cancellation", async () => {
    pageResults({ duckduckgo: [lamp] });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("down", { status: 503, statusText: "Unavailable" })),
    );
    expect(await search(firecrawl)).toMatchObject({ backend: "native", fallbackCause: "unavailable" });
    // An address that isn't the operator's is refused before any request, and the backup still answers.
    const resolveFirecrawlEndpoint = () => ({ baseUrl: "http://127.0.0.1:3003", apiKeyEnv: "FIRECRAWL_API_KEY" });
    expect(await search(firecrawl, { sessionId, resolveFirecrawlEndpoint })).toMatchObject({
      backend: "native",
      fallbackCause: "unavailable",
      fallbackReason: expect.stringContaining("operator's Firecrawl settings"),
    });
    visits.length = 0;

    const abort = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        abort.abort(new Error("cancelled search"));
        return Response.json({ success: true, data: { web: [] } });
      }),
    );
    await expect(search(firecrawl, { signal: abort.signal })).rejects.toThrow("cancelled search");
    expect(visits).toEqual([]);
  });

  it("ends as cancelled, not as an empty answer, when the backup search is cancelled", async () => {
    network([]);
    const abort = new AbortController();
    mocked.launch.mockImplementation(async () => {
      abort.abort(new Error("cancelled search"));
      throw new Error("browser closed");
    });

    await expect(search(firecrawl, { signal: abort.signal })).rejects.toThrow("cancelled search");
  });
});
