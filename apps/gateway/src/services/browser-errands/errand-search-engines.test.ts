import { describe, expect, it } from "vitest";
import { isGoogleSearchUrl, nextSearchEngine, searchEngineOf, searchQueryOf } from "./errand-search-engines.js";

describe("errand search engines", () => {
  it("recognizes search and bot-check pages", () => {
    expect(searchEngineOf("https://www.google.com/search?q=x")).toBe("google");
    expect(searchEngineOf("https://www.google.co.uk/search?q=x")).toBe("google");
    expect(searchEngineOf("https://www.google.com/sorry/index?continue=x")).toBe("google");
    expect(searchEngineOf("https://html.duckduckgo.com/html/?q=x")).toBe("duckduckgo");
    expect(searchEngineOf("https://www.bing.com/search?q=x")).toBe("bing");
    expect(searchEngineOf("https://bing.com/search/?q=x")).toBe("bing");
  });

  it("leaves other pages alone", () => {
    expect(searchEngineOf("https://www.google.com/maps")).toBeUndefined();
    expect(searchEngineOf("https://www.googleapis.com/search")).toBeUndefined();
    expect(searchEngineOf("https://shop.example/search?q=x")).toBeUndefined();
    expect(searchEngineOf("not a url")).toBeUndefined();
    expect(searchEngineOf("https://duckduckgo.com/about")).toBeUndefined();
    expect(searchEngineOf("https://duckduckgo.com/")).toBeUndefined();
    expect(searchEngineOf("https://duckduckgo.com/?q=x")).toBe("duckduckgo");
    expect(searchEngineOf("https://lite.duckduckgo.com/lite/?q=x")).toBe("duckduckgo");
    expect(searchEngineOf("https://duckduckgo.com/literature?q=x")).toBeUndefined();
    expect(searchEngineOf("https://duckduckgo.com/htmlfoo?q=x")).toBeUndefined();
    expect(searchEngineOf("https://www.bing.com/searchfoo?q=x")).toBeUndefined();
    expect(isGoogleSearchUrl("https://mail.google.com/search")).toBe(false);
  });

  it("reads the search words, including through Google's bot-check continue address", () => {
    expect(searchQueryOf("https://www.bing.com/search?q=booster+box")).toBe("booster box");
    expect(
      searchQueryOf("https://www.google.com/sorry/index?continue=https://www.google.com/search%3Fq%3Dbooster%2Bbox"),
    ).toBe("booster box");
    expect(searchQueryOf("https://example.com/")).toBe("");
  });

  it("offers DuckDuckGo, then Bing, then nothing", () => {
    expect(nextSearchEngine(new Set(["google"]), "a b")).toEqual({
      engine: "duckduckgo",
      label: "DuckDuckGo",
      url: "https://html.duckduckgo.com/html/?q=a%20b",
    });
    expect(nextSearchEngine(new Set(["duckduckgo"]), "a")?.url).toBe("https://www.bing.com/search?q=a");
    expect(nextSearchEngine(new Set(["duckduckgo", "bing"]), "a")).toBeUndefined();
  });
});
