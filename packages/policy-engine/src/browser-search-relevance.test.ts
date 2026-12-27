import { describe, expect, it } from "vitest";
import { rankBrowserSearchHits } from "./browser-search-relevance.js";

const hit = (title: string, url = "https://example.com/page", snippet = "") => ({ title, url, snippet });
const titles = (ranked: ReturnType<typeof rankBrowserSearchHits>) => ranked.results.map(({ title }) => title);

describe("rankBrowserSearchHits", () => {
  it.each([
    [
      "a recipe",
      "sourdough bread recipe without yeast",
      [hit("Kitchen gifts under $20"), hit("Sourdough bread, the simple way")],
    ],
    ["a laptop", "buy Aurora 14 laptop 32GB in stock", [hit("Aurora borealis tours"), hit("Aurora 14 Laptop (32GB)")]],
    [
      "a card game",
      "Example Quest booster box English",
      [hit("Trading card news"), hit("Example Quest Booster Box, English")],
    ],
    [
      "a German question",
      "günstige Flüge von Berlin nach Rom",
      [hit("Reisewetter heute"), hit("Flüge Berlin nach Rom")],
    ],
  ])("puts clear matches first and keeps the rest for %s", (_, query, hits) => {
    const ranked = rankBrowserSearchHits(query, hits);

    expect(ranked).toEqual({ results: [hits[1], hits[0]], matches: 1 });
  });

  it("keeps the engine's own order inside both groups", () => {
    const hits = [
      hit("Unrelated A"),
      hit("Desk lamp, brass"),
      hit("Unrelated B"),
      hit("Brass desk lamp with a longer and closer title for a desk lamp"),
    ];

    expect(titles(rankBrowserSearchHits("brass desk lamp", hits))).toEqual([
      "Desk lamp, brass",
      "Brass desk lamp with a longer and closer title for a desk lamp",
      "Unrelated A",
      "Unrelated B",
    ]);
  });

  it("never drops a hit, and says so when none of them clearly matches", () => {
    const hits = [hit("Portal"), hit("Popular today")];

    expect(rankBrowserSearchHits("vintage brass desk lamp", hits)).toEqual({
      results: hits,
      matches: 0,
      note: "None of these results clearly matches the search words. They are the closest ones found and may be off topic.",
    });
    expect(rankBrowserSearchHits("vintage brass desk lamp", [])).toEqual({ results: [], matches: 0 });
  });

  it("finds the words in the title, address and snippet, in singular or plural", () => {
    const ranked = (candidate: ReturnType<typeof hit>) =>
      rankBrowserSearchHits("opening hours city libraries", [candidate]).matches;

    expect(ranked(hit("City library: opening hour changes"))).toBe(1);
    expect(ranked(hit("Visit us", "https://example.org/city-libraries/opening-hours"))).toBe(1);
    expect(ranked(hit("Visit us", "https://example.org/a", "Opening hours of every city library"))).toBe(1);
    expect(ranked(hit("Visit us", "https://citylibraries.example/"))).toBe(1);
    expect(ranked(hit("Visit us", "https://example.org/?q=opening+hours+city+libraries"))).toBe(0);
  });

  it.each([
    ["a plural for its singular", "lamps", hit("Brass lamp"), 1],
    ["a short word as it is", "bus", hit("Butter and cream"), 0],
    ["no single letters", "vitamin c", hit("Cat care"), 0],
    ["an encoded address", "café", hit("Visit us", "https://example.org/caf%C3%A9"), 1],
    ["no short word inside a host name", "art", hit("Visit us", "https://cartoons.example/"), 0],
    [
      "four words of a long question",
      "which insulated winter jacket keeps warm below freezing during long mountain hikes",
      hit("Insulated winter jacket, very warm"),
      1,
    ],
  ])("compares %s", (_, query, candidate, matches) => {
    expect(rankBrowserSearchHits(query, [candidate]).matches).toBe(matches);
  });

  it("does not count an address that a snippet merely repeats", () => {
    const url = "https://portal.example/?q=brass+desk+lamp";

    expect(rankBrowserSearchHits("brass desk lamp", [hit(url, url, `${url} Popular today`)]).matches).toBe(0);
  });

  it("holds a site: search to that site and its subdomains, whatever the listing claims", () => {
    const own = hit("Contact", "https://shop.example.com/contact");
    const sub = hit("Help", "https://help.shop.example.com/");
    const lookalike = hit("shop.example.com returns", "https://notshop.example.com/returns", "shop.example.com");
    const query = "returns policy site:shop.example.com";

    expect(rankBrowserSearchHits(query, [lookalike, own, sub])).toEqual({
      results: [own, sub, lookalike],
      matches: 2,
    });
    expect(rankBrowserSearchHits(query, [lookalike])).toEqual({
      results: [lookalike],
      matches: 0,
      note: "None of these results is on shop.example.com. They are the closest ones found and may be off topic.",
    });
    expect(rankBrowserSearchHits("site:a.example/docs OR site:.b.example", [own]).note).toContain(
      "None of these results is on a.example or b.example.",
    );
  });

  it("ignores words the query excludes", () => {
    const query = 'jaguar speed -car -site:cars.example -"land rover"';

    expect(rankBrowserSearchHits(query, [hit("How fast can a jaguar run?")]).matches).toBe(1);
    expect(rankBrowserSearchHits(query, [hit("Land Rover car dealers")]).matches).toBe(0);
  });

  it("makes no claim about queries it cannot read word by word", () => {
    const hits = [hit("無関係なページ"), hit("Portal")];

    for (const query of ["東京 天気 週末", "กรุงเทพ อากาศ", "what is it?", "+-*/"]) {
      expect(rankBrowserSearchHits(query, hits)).toEqual({ results: hits, matches: 2 });
    }
  });
});
