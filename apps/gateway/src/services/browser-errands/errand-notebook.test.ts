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
  it("retains identical partial evidence per listing without counting duplicates as progress", async () => {
    const book = new ResearchNotebook();
    const verify = async () => true;
    const partial = { ...box, shipping: undefined };
    const second = url + "?sku=two";
    expect(await book.observe([partial], url, 1, verify)).toBe(true);
    expect(await book.observe([partial], second, 2, verify)).toBe(false);
    expect(book.findings).toHaveLength(1);
    expect(book.summary().split("\n")).toHaveLength(1);
    expect(await book.observe([{ ...box, stock: undefined }], second, 3, verify)).toBe(true);
    expect(book.best).toMatchObject({ step: 3, stock: "available", shipping: 5, subtotal: 95 });
    expect(book.findings).toHaveLength(2);
    expect(JSON.stringify(book.findings)).not.toContain("sku=two");
    expect(await book.observe([partial], second, 4, verify)).toBe(false);
    await book.observe([{ ...box, stock: undefined, shipping: 2 }], url, 5, verify);
    expect(book.best).toMatchObject({ step: 5, subtotal: 92 });
  });

  it("never combines same-price listings from the same seller", async () => {
    const book = new ResearchNotebook();
    await book.observe([{ ...box, shipping: undefined }], url, 1, async () => true);
    for (const other of [url + "-2", "https://other.example/box"]) {
      await book.observe([{ ...box, stock: undefined, shipping: 0 }], other, 2, async () => true);
      expect(book.best).toBeUndefined();
    }
    expect(book.findings.length).toBeGreaterThan(1);
  });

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
  it("keeps verified charges across partial observations without inventing progress", async () => {
    const book = new ResearchNotebook();
    const verify = async () => true;
    const offer = { ...box, fees: 12 };
    const other = { ...box, seller: "Rival", price: 99, shipping: 0 };
    await book.observe([offer, other], url, 1, verify);
    expect(book.best?.subtotal).toBe(99);
    expect(await book.observe([box], url, 2, verify)).toBe(false);
    expect(book.findings.find((row) => row.seller === box.seller)).toMatchObject({ fees: 12, subtotal: 107, step: 1 });
    expect(book.best?.subtotal).toBe(99);
    await book.observe([{ ...box, fees: 0 }], url, 3, verify);
    expect(book.findings.find((row) => row.seller === box.seller)?.conflict).toBe(true);
    expect(book.best?.subtotal).toBe(99);
  });

  it("combines compatible partial evidence, including free shipping and zero fees", async () => {
    const book = new ResearchNotebook();
    const verify = async () => true;
    await book.observe([{ ...box, fees: 0, shipping: undefined }], url, 1, verify);
    await book.observe([{ ...box, shipping: 0 }], url, 2, verify);
    expect(book.best).toMatchObject({ shipping: 0, fees: 0, subtotal: 90 });
  });

  it.each(["Shipping: $5.00", "$5.00 shipping", "tax $5", "$5 fee", "fees: $5", "$5.00 tax"])(
    "does not accept %s as evidence for the item price",
    (charge) => {
      const text = "Night City Beta Box 36 packs Store $90.00 In stock + " + charge;
      const partial = { ...box, shipping: undefined };
      expect(supportsObservation(text, { ...partial, price: 5 })).toBe(false);
      expect(supportsObservation(text, partial)).toBe(true);
    },
  );

  it("accepts equal item and shipping amounts only when both are independently visible", () => {
    const text = "Night City Beta Box 36 packs Store €5.00 In stock + €5.00 shipping";
    const offer = { ...box, price: 5, currency: "EUR" as const };
    expect(supportsObservation(text, offer)).toBe(true);
    expect(supportsObservation(text.replace("€5.00 In stock", "In stock"), offer)).toBe(false);
    expect(supportsObservation(passage + " Fees: $0.00", { ...box, fees: 0 })).toBe(true);
    const ambiguous = "Night City Beta Box 36 packs Store In stock $5 shipping $12 fee";
    expect(supportsObservation(ambiguous, { ...box, price: 5, shipping: undefined })).toBe(false);
    const canadian = "Night City Beta Box 36 packs Store In stock Free shipping CA$90.00";
    expect(supportsObservation(canadian, { ...box, currency: "CAD", shipping: 0 })).toBe(true);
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
