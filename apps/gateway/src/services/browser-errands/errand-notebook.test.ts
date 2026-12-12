import { describe, expect, it } from "vitest";
import { ResearchNotebook, supportsObservation } from "./errand-notebook.js";
import { ErrandStalls } from "./errand-stalls.js";
import { ErrandResearch, startingBudget } from "./errand-research.js";
const url = "https://store.example/box";
const box = {
  subject: "Night City Beta Box 36 packs",
  fact: "In stock",
  seller: "Store",
  price: 90,
  currency: "USD",
  stock: "available",
  shipping: 5,
} as const;
const passage = "Night City Beta Box 36 packs Store $90.00 In stock Shipping: $5.00";
describe("Browser research", () => {
  it("blocks a third identical attempt, detects cycles and resets on progress", () => {
    const stalls = new ErrandStalls();
    const act = (url: string) => stalls.check([{ type: "navigate", url }], "https://store.example");
    expect([act("a"), act("a"), act("a"), act("a")]).toEqual([undefined, "warn", "block", "end"]);
    stalls.reset();
    expect([act("a"), act("b"), act("a"), act("b"), act("a")]).toEqual([
      undefined,
      undefined,
      undefined,
      "warn",
      "block",
    ]);
    stalls.see(Buffer.from("new listing"));
    expect(act("a")).toBeUndefined();
  });
  it("requires page support and compares distinct sellers on one listing", async () => {
    const book = new ResearchNotebook();
    expect(supportsObservation(passage, box)).toBe(true);
    for (const o of [
      { ...box, price: 9 },
      { ...box, shipping: 0 },
      { ...box, subject: "Night City 12 packs" },
      { ...box, seller: "Elsewhere" },
    ])
      expect(supportsObservation(passage, o)).toBe(false);
    expect(await book.observe([box], url, 1, async () => false)).toBe(false);
    expect(await book.observe([box], url, 2, async () => true)).toBe(true);
    expect(await book.observe([box], url + "?ref=2", 3, async () => true)).toBe(false);
    await book.observe(
      [
        { ...box, seller: "Two", price: 60, shipping: undefined },
        { ...box, seller: "Three", price: 85, shipping: 0 },
        { ...box, seller: "Four", stock: "unavailable", price: 5 },
      ],
      url,
      60,
      async () => true,
    );
    expect(book.best?.subtotal).toBe(85);
    expect(book.summary()).toContain("shipping unknown");
    await book.observe([{ ...box, seller: "Three", price: 84 }], url, 61, async () => true);
    expect(book.best?.subtotal).toBe(95);
    expect(book.summary()).toContain("conflicting evidence");
  });
  it("keeps verified facts through rotation and rejects private observations", async () => {
    const book = new ResearchNotebook();
    await book.observe([box], url, 1, async () => true);
    for (let i = 2; i < 50; i++)
      await book.observe([{ subject: "Opening hours", fact: "Open at " + i }], url, i, async () => true);
    expect(book.findings).toHaveLength(20);
    expect(book.best?.subtotal).toBe(95);
    expect(await book.observe([{ ...box, fact: "name@example.com" }], url, 50, async () => true)).toBe(false);
    expect(await book.observe([box], "https://site.example/account", 50, async () => true)).toBe(false);
  });
  it("only renews on new evidence and never exceeds 150", () => {
    const r = new ErrandResearch("compare", true);
    for (let step = 60; step <= 150; step += 15) {
      r.evidence(step);
      expect(r.checkpoint(step)).toBe(step === 150 ? "stop" : "continue");
    }
    expect(
      ["look up hours", "find a product", "compare", "comprehensive", "exhaustive", "unknown"].map(startingBudget),
    ).toEqual([15, 30, 60, 90, 120, 60]);
  });
});
