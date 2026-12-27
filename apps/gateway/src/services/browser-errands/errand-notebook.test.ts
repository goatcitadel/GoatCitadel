import { describe, expect, it } from "vitest";
import {
  checkObservation,
  createPageVerifier,
  directListingMatches,
  ResearchNotebook,
  type PageObservation,
  type PageVerifier,
} from "./errand-notebook.js";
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
const check = (text: string, o: PageObservation, heading?: string, context = text, shownPrices: string[] = []) =>
  checkObservation({ text, heading, context, shownPrices }, o);
const supportsObservation = (...args: Parameters<typeof check>) => typeof check(...args) === "object";
describe("Browser research", () => {
  it.each(["navigation", "handoff"])("discards a price if %s interrupts page verification", async (change) => {
    const subject = "Night City Retail Booster Box";
    let active = true;
    let current = url;
    const verify = createPageVerifier(
      {
        currentUrl: () => current,
        async checkPublicPassage(_, matches) {
          const result = matches({
            text: subject,
            heading: subject,
            context: subject,
            displayPrice: "$99.99",
            shownPrices: [],
          });
          expect(result).toBe(true);
          if (change === "navigation") current += "/another";
          else active = false;
          return result;
        },
      },
      () => active,
    );
    const book = new ResearchNotebook();
    expect(await book.observe([{ subject, fact: "Booster Box" }], url, 1, verify!)).toBe(false);
    expect(book.findings).toHaveLength(0);
  });

  it("attaches a visible item price only to the full verified product identity and never ranks it alone", async () => {
    const book = new ResearchNotebook();
    const subject = "Night City Retail Booster Box";
    const identity = { subject, fact: "Booster Box" };
    const evidence = { heading: subject, displayPrice: "$99.99" };
    expect(await book.observe([identity], url, 1, async () => evidence)).toBe(true);
    expect(book.findings[0]).toMatchObject({ ...identity, price: 99.99, currency: "$" });
    expect(book.findings[0]?.seller).toBeUndefined();
    expect(book.findings[0]?.subtotal).toBeUndefined();
    expect(book.summary()).toContain("currency code unknown");
    expect(book.summary()).toContain("shipping unknown");
    expect(book.best).toBeUndefined();
    expect(await book.observe([identity], url, 2, async () => evidence)).toBe(false);
    expect(await book.observe([identity], url, 3, async () => ({ ...evidence, displayPrice: "$109.99" }))).toBe(true);
    expect(book.findings[0]).toMatchObject({ price: 109.99, conflict: true });
    expect(book.best).toBeUndefined();
  });

  it("adds a later displayed price without losing separately verified facts from the title", async () => {
    const book = new ResearchNotebook();
    const subject = "English Factory Sealed Retail Booster Box";
    const identity = { subject, fact: "Retail Booster Box" };
    expect(await book.observe([identity], url, 1, async () => true)).toBe(true);
    const verify = async () => ({ heading: subject, displayPrice: "$99.99" });
    expect(await book.observe([identity], url, 2, verify)).toBe(true);
    expect(
      await book.observe(
        [
          { subject, fact: "English" },
          { subject, fact: "Factory Sealed" },
        ],
        url,
        3,
        verify,
      ),
    ).toBe(true);
    expect(book.findings).toHaveLength(3);
    expect(book.findings.filter((item) => item.price !== undefined)).toHaveLength(1);
    expect(book.findings.map((item) => item.fact)).toEqual(
      expect.arrayContaining(["English", "Factory Sealed", "Retail Booster Box"]),
    );
    expect(book.best).toBeUndefined();
  });

  it("never attaches a loose amount, a previous price or another edition's price to a finding", async () => {
    const subject = "Night City Retail Booster Box";
    for (const [heading, displayPrice, fact] of [
      [subject + " Case", "$5.00", "Booster Box"],
      [subject, "Shipping $5.00", "Booster Box"],
      [subject, "$9.99 per month", "Booster Box"],
      [subject, "$90.00 $45.00", "Booster Box"],
      [subject, "$19.99", "In stock"],
      [subject, "$19.99", "factory sealed"],
      [subject, "$19.999", "Booster Box"],
      [subject, "$1.2k", "Booster Box"],
      [subject, "$20-30", "Booster Box"],
      [subject, "$19.99", "Booster Boxes"],
    ] as const) {
      const book = new ResearchNotebook();
      await book.observe([{ subject, fact }], url, 1, async () => ({ heading, displayPrice }));
      expect(book.findings).toHaveLength(1);
      expect(book.findings[0]?.price).toBeUndefined();
    }
  });

  it.each([
    ["24,99 €", 24.99, "EUR"],
    ["$24.99 USD", 24.99, "USD"],
    ["CA$1,299.00", 1299, "CAD"],
  ])("reads the displayed price %s with the currency the page names", async (displayPrice, price, currency) => {
    const book = new ResearchNotebook();
    const subject = "Example Lamp, Black";
    await book.observe([{ subject, fact: "Black" }], url, 1, async () => ({ heading: subject, displayPrice }));
    expect(book.findings[0]).toMatchObject({ price, currency });
  });

  const mainPrice = async (priceLines: string) => {
    const book = new ResearchNotebook();
    const subject = "Example Laptop 14";
    const passage = { text: subject, heading: subject, context: subject, displayPrice: "$999.00", shownPrices: [] };
    const verify: PageVerifier = async (_, o) => checkObservation({ ...passage, priceLines }, o) ?? false;
    expect(await book.observe([{ subject, fact: "Laptop 14" }], url, 1, verify)).toBe(true);
    return book.findings[0]?.price;
  };

  it.each([
    "Starting at $999.00",
    "Starting at\n$999.00",
    "As low as $999.00",
    "List price: $999.00",
    "Current bid: $999.00",
    "$999.00 a month for 24 months",
    "$999.00 and up",
    "$999.00+",
    "$999.00\nwhen you trade in a laptop",
    "$999.00 with trade-in",
    "$999.00 refundable",
    "Member price $999.00",
    "Student price\n$999.00",
    "Down payment $999.00",
    "About $999.00",
    "$999.00\nNow $899.00",
    "$999.00\n$899.00 with coupon",
    "Regular price $999.00\nSale price $899.00",
    "$999.00 - 1,299.00",
    "$999.00 Prime price",
    "$999.00 See price in cart",
    "Pay in 4:\n$999.00",
    "$999.00 CAD",
    "C$999.00",
  ])("does not take the page's main price for the item price in %j", async (lines) => {
    expect(await mainPrice(lines)).toBeUndefined();
  });

  it.each([
    "$999.00",
    "Free returns\n$999.00\nShipping calculated at checkout.",
    "Our price: $999.00 In stock",
    "Regular price\n$999.00",
    "Was $1,299.00\nNow $999.00\nSave $300.00",
    "$999.00 each\nor 4 interest-free payments of $249.75",
    "Price\t$999.00 (incl. tax)",
    "4.5 (120 reviews)\n$999.00\nFactory sealed",
  ])("takes the page's main price that stands alone in %j", async (lines) => {
    expect(await mainPrice(lines)).toBe(999);
  });

  it("keeps a bulleted checkout qualifier unconfirmed and never treats the bare badge as available", async () => {
    const book = new ResearchNotebook();
    const subject = "Night City Retail Booster Box";
    const fact = "In stock • Confirmed at checkout";
    const verify: PageVerifier = async (_, o) => supportsObservation(fact, o, subject, fact);
    expect(await book.observe([{ subject, fact, stock: "available" }], url, 1, verify)).toBe(true);
    expect(book.findings[0]?.fact).toBe(fact);
    expect(book.findings[0]?.stock).toBeUndefined();
    expect(await book.observe([{ subject, fact: "In stock" }], url, 2, verify)).toBe(false);
    expect(book.summary()).toContain("stock unconfirmed");
  });

  it("records explicit stock against the matching product heading without attaching another offer", async () => {
    const subject = "Night City – Retail Booster Box (24 Packs)";
    const book = new ResearchNotebook();
    const input = [{ subject, fact: "In stock" }];
    expect(
      await book.observe(input, url, 1, async (_, o) => supportsObservation("Availability: In stock", o, subject)),
    ).toBe(true);
    expect(book.findings[0]).toMatchObject({ subject, fact: "In stock", stock: "available" });
    expect(book.best).toBeUndefined();
    const status = { ...input[0]!, stock: "available" as const };
    expect(supportsObservation("In stock", status, subject + " Case")).toBe(false);
    expect(supportsObservation("In stock", status, subject, "Email me when back in stock")).toBe(false);
    expect(supportsObservation("In stock", status, subject, "In stock · Confirmed at checkout")).toBe(false);
    expect(supportsObservation("In stock", status, subject, "Our stock is on its way to us.")).toBe(false);
    expect(supportsObservation("In stock", status, subject, "Availability: In stock")).toBe(true);
    expect(supportsObservation("Sold out", { subject, fact: "Sold out", stock: "unavailable" }, subject)).toBe(true);
  });

  it("retains a qualified quote without promoting it to confirmed inventory", async () => {
    const book = new ResearchNotebook();
    const subject = "Retail Booster Box";
    const fact = "In stock · Confirmed at checkout";
    const batch = [{ subject, fact }];
    expect(await book.observe(batch, url, 1, async (_, o) => supportsObservation(fact, o, subject))).toBe(true);
    expect(book.findings[0]).toMatchObject({ subject, fact });
    expect(book.findings[0]?.stock).toBeUndefined();
    expect(book.summary()).toContain("stock unconfirmed");
    expect(book.best).toBeUndefined();
  });

  it.each(["In stock · Confirmed at checkout", "Our stock is on its way to us.", "ONLY 9 LEFT"])(
    "retains the exact qualification %s even when the model incorrectly claims availability",
    async (fact) => {
      const book = new ResearchNotebook();
      const batch = [{ subject: box.subject, fact, stock: "available" }];
      expect(await book.observe(batch, url, 1, async (_, o) => supportsObservation(fact, o, box.subject))).toBe(true);
      expect(book.findings[0]).toMatchObject({ subject: box.subject, fact });
      expect(book.findings[0]?.stock).toBeUndefined();
      expect(book.observationFeedback(true, batch).text).toContain("unconfirmed");
      expect(book.diagnostic()).toBeUndefined();
      expect(book.best).toBeUndefined();
      const priced = [{ ...box, fact }];
      const text = `${box.subject} Store $90.00 ${fact} Shipping: $5.00`;
      expect(await book.observe(priced, url, 2, async (_, o) => supportsObservation(text, o))).toBe(false);
    },
  );

  it("asks for the product title when the badge alone is offered as product identity", async () => {
    const book = new ResearchNotebook();
    const batch = [{ subject: "In stock", fact: "In stock" }];
    expect(await book.observe(batch, url, 1, async () => true)).toBe(false);
    expect(book.observationFeedback(false, batch).text).toContain("product heading");
    expect(book.findings).toEqual([]);
  });

  it("does not verify the wrong product from a matching substring or a negated description", () => {
    const subject = "Night City Booster Box";
    const observation = { subject, fact: "In stock", stock: "available" as const };
    const other = subject + " Case";
    expect(supportsObservation(other + " In stock", observation, other)).toBe(false);
    expect(supportsObservation(other, { subject, fact: "Booster Box" }, other)).toBe(false);
    expect(supportsObservation("sealed", { subject, fact: "sealed" }, subject, "not factory sealed")).toBe(false);
    expect(supportsObservation("English", { subject, fact: "English" }, subject, "non-English")).toBe(false);
    expect(supportsObservation("In stock", observation, subject, "In stock when released")).toBe(false);
    expect(supportsObservation("In stock", observation, subject, "Will be in stock next week")).toBe(false);
    expect(supportsObservation("In stock", observation, subject, "No longer in stock")).toBe(false);
    expect(supportsObservation("In stock", observation, subject, "Only 10 in stock")).toBe(true);
  });

  it("keeps a price comparison scoped to the seller and edition that were verified", async () => {
    const book = new ResearchNotebook();
    await book.observe(
      [
        box,
        { ...box, seller: "Another", stock: "unavailable", fact: "Sold out" },
        { subject: box.subject + " Case", stock: "unavailable", fact: "Sold out" },
      ],
      url,
      1,
      async () => true,
    );
    expect(book.best?.subtotal).toBe(95);
    expect(book.findings.some((f) => f.conflict)).toBe(false);
  });

  it.each([true, false])(
    "keeps incompatible stock evidence scoped to the listing in either order (%s)",
    async (positiveFirst) => {
      const book = new ResearchNotebook();
      const subject = "Retail Booster Box";
      const badge = { subject, fact: "In stock", stock: "available" };
      const incoming = { subject, fact: "Our stock is on its way to us." };
      const second = url + "?variant=other";
      const verify = async () => true;
      await book.observe([badge], second, 1, verify);
      await book.observe(positiveFirst ? [badge, incoming] : [incoming, badge], url, 2, verify);
      expect(book.findings.filter((f) => f.conflict)).toHaveLength(2);
      expect(book.findings.filter((f) => !f.conflict)).toEqual([
        expect.objectContaining({ step: 1, stock: "available" }),
      ]);
      expect(book.summary()).toContain("conflicting evidence");
      expect(JSON.stringify(book.findings)).not.toContain("variant=other");
    },
  );

  it("reports the loss of the last available variant even when its sold-out notice is already known", async () => {
    const book = new ResearchNotebook();
    const verify = async () => true;
    const other = url + "?variant=other";
    const notice = [{ subject: box.subject, fact: "Sold out" }];
    await book.observe([box], url, 1, verify);
    await book.observe([box], other, 2, verify);
    await book.observe(notice, url, 3, verify);
    expect(book.best?.subtotal).toBe(95);
    expect(await book.observe(notice, other, 4, verify)).toBe(true);
    expect(book.best).toBeUndefined();
    expect(book.findings).toHaveLength(2);
    expect(book.findings.every((f) => f.conflict && f.subtotal === undefined)).toBe(true);
    expect(await book.observe(notice, other, 5, verify)).toBe(false);
  });

  it("withdraws the best offer when a separate stock observation contradicts it", async () => {
    const book = new ResearchNotebook();
    await book.observe([box], url, 1, async () => true);
    expect(book.best?.subtotal).toBe(95);
    await book.observe([{ subject: box.subject, fact: "Sold out", stock: "unavailable" }], url, 2, async () => true);
    expect(book.best).toBeUndefined();
    expect(book.findings.every((f) => f.conflict)).toBe(true);
  });

  it("accepts a public preorder slug but never an order record or a different listing", () => {
    const listing = "https://store.example/night-city-booster-box-preorder";
    expect(directListingMatches(listing, "Night City Booster Box", listing)).toBe(true);
    for (const path of [
      "/orders/products/box",
      "/order/products/box",
      "/preorders/products/box",
      "/cart/products/box-preorder",
      "/products/box-preorder?token=private",
      "/other-box-preorder",
    ]) {
      const other = "https://store.example" + path;
      expect(directListingMatches(other, "Night City Booster Box", other)).toBe(false);
    }
  });

  it("lets a clean product address gain the shop's own filter and nothing else", () => {
    const clean = "https://store.example/products/desk-lamp";
    for (const filter of ["?variant=44123456789012", "?color=black&size=large", "?Language=English"])
      expect(directListingMatches(clean + filter, "Desk Lamp", clean), filter).toBe(true);
    for (const filter of [
      "?token=abc",
      "?variant=1&token=abc",
      "?variant=",
      "?variant=" + "a".repeat(25),
      "?variant=1&",
      "?color=black#reviews",
    ])
      expect(directListingMatches(clean + filter, "Desk Lamp", clean), filter).toBe(false);
    expect(directListingMatches(clean + "?variant=2", "Desk Lamp", clean + "?variant=1")).toBe(false);
  });

  it("binds description facts only to the exact product heading, never a separate offer", () => {
    const subject = "Night City - Booster Box";
    const o = { subject, fact: "factory sealed" };
    expect(supportsObservation("Brand new & factory sealed.", o, "Night City – Booster Box")).toBe(true);
    expect(supportsObservation("Brand new & factory sealed.", o, subject + " Case")).toBe(false);
    expect(supportsObservation("In stock", { subject, fact: "In stock" }, subject)).toBe(false);
    expect(supportsObservation("In stock Store $90.00 Shipping: $5.00", box, box.subject)).toBe(false);
  });

  it("accepts a plain description of any product under its own heading and refuses one that is denied nearby", () => {
    const subject = "Example Desk Lamp, Brass";
    for (const fact of ["Solid brass base", "Warm white, 2700 K", "Works with E27 bulbs", "Hardcover"]) {
      expect(supportsObservation(fact, { subject, fact }, subject), fact).toBe(true);
      expect(supportsObservation(fact, { subject, fact }, "Example Desk Lamp, Brass, Shade Only"), fact).toBe(false);
    }
    for (const fact of ["Free delivery", "Price $24.99", "Shipping fees apply", "Available now"])
      expect(supportsObservation(fact, { subject, fact }, subject), fact).toBe(false);
    const claim = { subject, fact: "Dimmable" };
    expect(supportsObservation("Dimmable", claim, subject, "This model is not fully dimmable.")).toBe(false);
    expect(supportsObservation("Dimmable", claim, subject, "Bulb not included. Dimmable.")).toBe(true);
    const denial = { subject, fact: "Not dimmable" };
    expect(supportsObservation("Not dimmable", denial, subject)).toBe(true);
  });

  it("verifies a self-contained edition quote when the page heading is no longer visible", async () => {
    const book = new ResearchNotebook();
    const subject = "Factory-sealed Night City Booster Box";
    const fact = "English, first retail edition";
    const text = `${subject}, ${fact}. ${"More product information. ".repeat(5)}`;
    const verify: PageVerifier = async (_, observation) => supportsObservation(text, observation);
    expect(await book.observe([{ subject, fact }], url, 1, verify)).toBe(true);
    expect(await book.observe([{ subject: box.subject, fact }], url, 2, verify)).toBe(false);
    expect(book.findings).toEqual([expect.objectContaining({ subject, fact })]);
  });

  it("checks the quantity in a stock notice even when the quoted badge omits it", () => {
    const subject = "Retail box";
    const status = { subject, fact: "In stock", stock: "available" as const };
    const positive = "Hurry up, only 10 items left in stock.";
    expect(supportsObservation(positive, { ...status, fact: positive }, subject)).toBe(true);
    expect(supportsObservation("In stock", status, subject, "Shipping $5.00 In stock")).toBe(true);
    for (const fact of [
      "Only 0 items left in stock.",
      "0 left in stock",
      "0 units in stock",
      "Zero spare lamps in stock",
    ]) {
      expect(supportsObservation(fact, { ...status, fact }, subject), fact).toBe(false);
      expect(supportsObservation("In stock", status, subject, fact), fact).toBe(false);
      expect(supportsObservation(fact, { subject, fact, stock: "unavailable" }, subject), fact).toBe(true);
    }
  });

  it("checks explicit stock independently of price and rejects misleading substrings", () => {
    const subject = "Retail box";
    const status = { subject, fact: "In stock", stock: "available" as const };
    expect(supportsObservation("Retail box 12 in stock", status)).toBe(true);
    expect(
      supportsObservation("Retail box not in stock", { subject, fact: "not in stock", stock: "unavailable" }),
    ).toBe(true);
    for (const detail of [
      "Not in stock",
      "0 in stock",
      "Preorder: in stock soon",
      "In stock, incoming stock",
      "Back in stock notification",
      "In stock but sold out",
    ]) {
      expect(supportsObservation(subject + " " + detail, status)).toBe(false);
      expect(supportsObservation(subject + " " + detail, { subject, fact: "In stock" })).toBe(false);
    }
    expect(supportsObservation("Retail box Add to Cart", { ...status, fact: "Add to Cart" })).toBe(false);
    expect(supportsObservation("Retail box unsealed", { subject, fact: "sealed" })).toBe(false);
    expect(supportsObservation("Retail box non-English", { subject, fact: "English" })).toBe(false);
    expect(supportsObservation("Retail box $149.97", { subject, fact: "$14" })).toBe(false);
  });

  it("does not turn restock alerts or conditional checkout text into confirmed inventory", () => {
    const subject = "to be notified when this item is back in stock.";
    expect(supportsObservation(subject, { subject, fact: "back in stock" })).toBe(false);
    const status = { subject: "Retail box", fact: "In stock", stock: "available" as const };
    expect(supportsObservation("Retail box Email me when in stock", status)).toBe(false);
    expect(supportsObservation("Retail box In stock alerts", status)).toBe(false);
    expect(supportsObservation("Retail box In stock · Confirmed at checkout", status)).toBe(false);
    expect(supportsObservation("Retail box is back in stock today", status)).toBe(true);
    expect(
      supportsObservation("In stock · Confirmed at checkout", { subject: "In stock", fact: "Confirmed at checkout" }),
    ).toBe(true);
  });

  it("acknowledges duplicates without rejection or progress and reports mixed batches by position", async () => {
    const book = new ResearchNotebook();
    const one = { subject: "Night City Box", fact: "City Box" };
    const bad = { ...one, fact: "private@example.org" };
    const batch = [one, bad];
    expect(await book.observe(batch, url, 1, async () => true)).toBe(true);
    const message = book.observationFeedback(true, batch).text;
    expect(message).toContain("Verified finding");
    expect(message).toContain("2");
    expect(message).toContain("fact format");
    expect(message).not.toContain("private@example.org");
    const before = book.diagnostic();
    expect(before).toBe("1 detail could not be confirmed on the page.");
    expect(await book.observe([one], url, 2, async () => true)).toBe(false);
    expect(book.observationFeedback(false, [one]).text).toContain("already recorded");
    expect(book.diagnostic()).toBe(before);
    expect(book.findings).toHaveLength(1);
  });
  it("counts the details that are still open, not every refused attempt", async () => {
    const book = new ResearchNotebook();
    const send = async (findings: unknown[], page: string, answer: boolean) =>
      book.observationFeedback(await book.observe(findings, page, 1, async () => answer), findings);
    const count = (details: string) => `${details} could not be confirmed on the page.`;
    const stock = { subject: "Night City Box", fact: "In stock" };
    const offer = { ...box, shipping: undefined };
    await send([stock, offer, { subject: "Night City Box", fact: "36 packs" }], url, false);
    expect(book.diagnostic()).toBe(count("3 details"));
    // The same details again, in other words.
    await send(
      [
        { ...stock, fact: "In stock today" },
        { ...offer, fact: "$90.00", price: 90.5 },
      ],
      url,
      false,
    );
    expect(book.diagnostic()).toBe(count("3 details"));
    // Another shop says nothing about this page.
    await send([stock], "https://rival.example/products/box", true);
    expect(book.diagnostic()).toBe(count("3 details"));
    await send([{ subject: "Night City Box, English", fact: "In stock today" }], url, true);
    expect(book.diagnostic()).toBe(count("2 details"));
    await send([offer], url, true);
    expect(book.diagnostic()).toBe(count("1 detail"));
  });
  it("counts every detail of a batch that is refused for one reason", async () => {
    const book = new ResearchNotebook();
    const batch = ["36 packs", "English"].map((fact) => ({ subject: "Night City Box", fact }));
    book.observationFeedback(false, batch, "Take a fresh screenshot of the current page.");
    expect(book.diagnostic()).toBe("2 details could not be confirmed on the page.");
    book.observationFeedback(await book.observe(batch, url, 1, async () => true), batch);
    expect(book.diagnostic()).toBeUndefined();
    const account = "https://store.example/account/products/box";
    book.observationFeedback(await book.observe(batch, account, 1, async () => true), batch);
    expect(book.diagnostic()).toBe("2 details could not be confirmed on the page.");
  });
  it("normalizes line wraps and distinguishes duplicate and unverifiable evidence", async () => {
    const book = new ResearchNotebook();
    const observed = { subject: "Night City\nBooster Box", fact: "In stock" };
    expect(
      await book.observe([observed], url, 1, async (_, o) => supportsObservation("Night City Booster Box In stock", o)),
    ).toBe(true);
    expect(book.findings[0]?.subject).toBe("Night City Booster Box");
    expect(await book.observe([observed], url, 2, async () => true)).toBe(false);
    expect(book.observationFeedback(false, [observed]).text).toContain("already recorded");
    expect(await book.observe([box], url, 3, async () => false)).toBe(false);
    expect(book.observationFeedback(false, [box]).text).toContain("visible passage");
    const secret = { ...observed, fact: "token 123456789" };
    expect(await book.observe([secret], url, 4, async () => true)).toBe(false);
    expect(book.observationFeedback(false, [secret]).text).toContain("fact format");
    expect(book.diagnostic()).not.toContain("123456789");
    book.observationFeedback(false, [observed], "The page changed.");
    book.observationFeedback(true, [observed]);
    expect(book.diagnostic("Progress.")).toBe("Progress. 3 details could not be confirmed on the page.");
  });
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

  it.each([
    ["Free shipping on orders over $100", 0],
    ["Free shipping for members", 0],
    ["Not eligible for free shipping", 0],
    ["Free shipping to Canada only", 0],
    ["Shipping: $5.00 or $12.00", 5],
    ["Shipping: $5.00–$9.00", 5],
    ["Shipping: $5.00 per pack", 5],
    ["Estimated shipping: $5.00", 5],
    ["Shipping: $5.00 with coupon", 5],
    ["Shipping: $5.00. Shipping: $7.00", 5],
    ["Free shipping. Shipping: $5.00", 0],
    ["incl. $5.00 shipping", 5],
    ["Including delivery $5.00", 5],
    ["(includes $5.00 shipping)", 5],
    ["$5.00 shipping included", 5],
    ["Free shipping (US only)", 0],
    ["Free shipping within the US", 0],
    ["Free Shipping Within The US", 0],
    ["Free shipping throughout Canada", 0],
    ["Shipping: $5.00 within the US", 5],
    ["US shipping: $5.00", 5],
    ["Free local delivery", 0],
    ["Free shipping*", 0],
    ["Ships free with membership", 0],
    ["Ships Free To Canada", 0],
    ["Shipping: Free returns", 0],
    ["Contact-free delivery", 0],
    ["FREE delivery Tue, Dec 29 on $35 of items shipped by Example", 0],
    ["Free shipping in 3 days within the US", 0],
    ["Free shipping, US only", 0],
    ["FREE SHIPPING TO CANADA", 0],
    ["Free shipping\nto Canada", 0],
    ["Free shipping\nTo Canada", 0],
    ["Free shipping\nWith Prime", 0],
    ["Free shipping\nIn-store pickup", 0],
    ["Free shipping\nNot available in Alaska", 0],
    ["$5.00 shipping\nWhen you buy 2", 5],
    ["Free shipping\nUS only", 0],
    ["Free shipping\nOnly in Texas", 0],
    ["Free shipping\nTerms apply", 0],
    ["Free shipping\nExcluding Alaska", 0],
    ["Free shipping\nExcept Hawaii", 0],
    ["Free shipping\nSome exclusions", 0],
    ["Free shipping\nPrime", 0],
    ["Free shipping\nNo", 0],
    ["\nNo\nFree shipping", 0],
    ["Free shipping\nN/A", 0],
    ["Free shipping\n✗", 0],
    ["Free shipping\nNone", 0],
    ["\nLimited\nFree shipping", 0],
    ["Free shipping\nUse code FREESHIP", 0],
    ["Free shipping\nExpired", 0],
    ["Shipping: $5.00 (US)", 5],
    ["Return shipping $5.00", 5],
    ["Returns: $5.00 shipping fee", 5],
    ["International shipping $5.00", 5],
    ["Was $5.00 shipping", 5],
    ["\nExpress shipping\n$5.00", 5],
    ["\nReturn shipping:\n$5.00", 5],
    ["\nShipping was\n$5.00", 5],
    ["Free Shipping Members", 0],
    ["Unlock free shipping", 0],
  ] as const)("does not apply a conditional or conflicting rate from %s", (rate, shipping) => {
    const text = "Night City Beta Box 36 packs Store $90.00 In stock " + rate;
    expect(supportsObservation(text, { ...box, shipping })).toBe(false);
    expect(supportsObservation(text, { ...box, shipping: undefined })).toBe(true);
  });

  // No list of warning words is complete, so every word that is not known to be harmless makes the amount unclear.
  it.each([
    "$90.00 Prime price",
    "Prime members pay $90.00",
    "Clubcard $90.00",
    "Log in to see $90.00",
    "$90.00 Member exclusive",
    "$90.00 New customers",
    "$90.00 Subscribe & Save",
    "Subscription\u00a0$90.00",
    "Pay in 4: $90.00",
    "Pay in 4:\n$90.00",
    "2/$90.00",
    "Gift card $90.00",
    "Protection plan $90.00",
    "Installation +$90.00",
    "+$90.00",
    "-$90.00",
    "~$90.00",
    "Approx. $90.00",
    "Last sold for $90.00",
    "Rival Store $90.00",
    "Store members $90.00",
    "$90.00 Store members",
    "$90.00 See price in cart",
    "$90.00 until Sunday",
    "$90.00\nuntil Sunday",
    "$90.00 a piece",
    "$90.00 pickup only",
    "$90.00 or less",
    "$90.00*",
    "$110.00 Economy shipping $4.99 Express $90.00",
    "ab 90,00 €",
    "à partir de 90,00 €",
    "statt 110,00 € 90,00 €",
    "90,00 € pro Monat",
    "Prime members pay\n$90.00",
    "New customers\n$90.00",
    "$90.00\nNew customers",
    "$90.00\nMembers only",
    "$90.00\nFirst order only",
    "$90.00\nStudents only",
    "Students only\n$90.00",
    "$90.00\nSubscribe & Save",
    "$90.00\nPrime price",
    "$90.00\nSee price in cart",
    "$90.00\nWith trade-in",
    "$90.00\nWithout trade-in",
    "Prime Day deal\n$90.00",
    "$90.00\nUse code SAVE10",
    "Expired\n$90.00",
    "$90.00\nDeal ended",
    "$90.00\nFor teachers",
    "For teachers\n$90.00",
    "Black\nWith Prime\n$90.00",
    "$90.00\neach when you buy 2",
    "$90.00\n/ 100 g",
    "Price per unit\n$90.00",
    "Buy 2 for\n$90.00",
    "Installation +\n$90.00",
    "ab\n90,00 €",
    "Black\nà partir de\n90,00 €",
    "Approx.\n$90.00",
    "$90.00 with $5.00 coupon",
    "$90.00 (coupon included)",
    "$90.00 left",
    "£80.00\n(approx.\n$90.00\n)",
    "£80.00\napprox.\n$90.00",
    "$90.00 Add to cart to see price",
    "$90.00 In stock for members only",
    "$90.00 plus shipping insurance",
    "Gift card $90.00 / £70.00",
    "Gift card $90.00 and free shipping",
  ])("does not take the amount in %j for what everyone pays", (line) => {
    const currency = line.includes("€") ? "EUR" : "USD";
    const text = `Night City Beta Box 36 packs\nStore\n${line}\nIn stock`;
    expect(supportsObservation(text, { ...box, currency, shipping: undefined })).toBe(false);
  });

  it.each([
    "$90.00",
    "Night City Beta Box 36 packs, Store: $90.00",
    "Sold by Store $90.00 In stock",
    "Price at Store: $90.00",
    "Night City Beta Box 36 packs price: $90.00",
    "Now only $90.00 each",
    "-20% $90.00",
    "$90.00/ea",
    "$90.00 + tax",
    "$90.00 (excl. VAT)",
    "$90.00\nor Best Offer",
    "$90.00 at Store",
    "In stock $90.00 Add to cart",
    "Free shipping $90.00 Was $110.00",
    "4.5 (120 reviews)\n$90.00\nFree shipping on orders over $35.00",
    "$90.00\nin stock",
    "$90.00\n+ Free Shipping\nDimmable",
    "Black\nOnly $90.00",
    "Now only\n$90.00",
    "$90.00 only",
    "$90.00\nOnly 3 left",
    "$90.00\nNo reviews yet\nDimmable",
    "$90.00\nProduct code: 12345",
    "Black\nOn Sale: $90.00",
    "Black\nIn Stock\n$90.00",
    "Color: Black\n$90.00\nTax included. Shipping calculated at checkout.",
    "by WizCo\n$90.00",
    "$90.00 & Free Returns",
    "$90.00 and free shipping",
    "$90.00\nplus shipping",
    "$90.00\nExcluding tax",
    "90,00 €\ninkl. 19 % MwSt., zzgl. Versandkosten",
    "90,00 € TTC",
    "$90.00\nMembers\n$80.00",
    "$90.00\nSpend\n$120.00\nfor free shipping",
  ])("takes the amount in %j for the item's price", (line) => {
    const currency = line.includes("€") ? "EUR" : "USD";
    const text = `Night City Beta Box 36 packs\nStore\n${line}\nIn stock`;
    expect(supportsObservation(text, { ...box, currency, shipping: undefined })).toBe(true);
  });

  it("uses surrounding qualifications only to veto charges and never as evidence for a charge", () => {
    const text = "Night City Beta Box 36 packs Store $90.00 In stock";
    expect(supportsObservation(text, box, undefined, passage)).toBe(false);
    expect(supportsObservation(passage, box, undefined, passage + " only in Texas")).toBe(false);
    expect(supportsObservation(passage, box, undefined, passage + "\nShipping: $9.00")).toBe(false);
    expect(supportsObservation(passage, box, undefined, passage + "\nShipping: $5.00")).toBe(true);
    expect(
      supportsObservation(
        text + " Free shipping",
        { ...box, shipping: 0 },
        undefined,
        text + " Free shipping over $120",
      ),
    ).toBe(false);
    expect(supportsObservation(text + " Free shipping over $120", { ...box, price: 120, shipping: undefined })).toBe(
      false,
    );
  });

  it.each(["Used", "Refurbished", "Renewed", "Open box", "Second-hand", "For parts"])(
    "saves the price of goods marked %s only with that condition, and only where the page shows it",
    (condition) => {
      const offer = { ...box, shipping: undefined };
      const marked = passage.replace("Store", condition + " Store");
      expect(supportsObservation(marked, offer)).toBe(false);
      expect(supportsObservation(marked, { ...offer, condition })).toBe(true);
      expect(supportsObservation(passage, { ...offer, condition })).toBe(false);
    },
  );

  it("renders the verified shipping charge separately from fees, tax and the delivered total", async () => {
    const book = new ResearchNotebook();
    await book.observe([box], url, 1, async () => supportsObservation(passage, box));
    expect(book.summary()).toContain("shipping 5.00");
    expect(book.summary()).toContain("fees unknown");
    expect(book.summary()).toContain("subtotal 95.00");
    expect(book.summary()).toContain("tax and delivered total unknown");
  });

  it("saves a price in the currency the page marks, not the one the model assumed", async () => {
    const book = new ResearchNotebook();
    const verify: PageVerifier = async (_, o) => check(passage, o) ?? false;
    expect(await book.observe([box], url, 1, verify)).toBe(true);
    expect(book.findings[0]).toMatchObject({ price: 90, currency: "$", subtotal: 95 });
    expect(await book.observe([box], url, 2, verify)).toBe(false);
    const named = { ...box, seller: "Rival" };
    const text = passage.replace("Store $90.00", "Rival US $90.00").replace("$5.00", "US $5.00");
    await book.observe([named], url, 3, async (_, o) => check(text, o) ?? false);
    expect(book.findings[0]).toMatchObject({ seller: "Rival", currency: "USD" });
    // The two shops mark their prices differently, so neither is called the lowest.
    expect(book.best).toBeUndefined();
  });

  it("does not compare a bare dollar sign across countries", async () => {
    const book = new ResearchNotebook();
    const offer = { ...box, currency: "CAD" as const };
    const verify = async () => ({ currency: "$" });
    await book.observe([offer], "https://store.example.com/box", 1, verify);
    expect(book.best?.subtotal).toBe(95);
    await book.observe([{ ...offer, price: 80 }], "https://store.example.ca/box", 2, verify);
    expect(book.findings).toHaveLength(2);
    expect(book.best).toBeUndefined();
  });

  it("refuses a price when the same passage, the same listing nearby or the page's own price disagrees", async () => {
    const offer = { ...box, shipping: undefined };
    const honest = "Night City Beta Box 36 packs Store $90.00 In stock";
    const planted = "Night City Beta Box 36 packs Store $1.00 In stock";
    const forged = { ...offer, price: 1 };
    expect(check(planted, forged)).toMatchObject({ currency: "$" });
    expect(check("$90.00 " + planted, forged)).toBe("prices");
    expect(check("$90.00 " + planted, { ...offer, price: 90 })).toBe("prices");
    expect(check(planted, forged, undefined, honest + "\n" + planted)).toBe("prices");
    expect(check(planted, forged, undefined, planted, ["$90.00"])).toBe("prices");
    expect(check(honest, offer, undefined, honest, ["$90.00", "$12.00"])).toMatchObject({ currency: "$" });
    // Another seller's price beside it is a comparison, not a contradiction.
    expect(check(honest, offer, undefined, honest + "\nNight City Beta Box 36 packs Rival $85.00")).toBeTypeOf(
      "object",
    );
    expect(check("Was $120.00 " + honest, offer)).toBeTypeOf("object");
    expect(check("Was $120.00 " + honest, { ...offer, price: 120 })).toBeUndefined();

    const book = new ResearchNotebook();
    const verify: PageVerifier = async (_, o) => check("$90.00 " + planted, o) ?? false;
    expect(await book.observe([forged], url, 1, verify)).toBe(false);
    expect(book.observationFeedback(false, [forged]).text).toContain("more than one price");
    expect(book.findings).toEqual([]);
  });

  // The page's text has U+2063 between digits of two elements, such as a price and its raised cents.
  it("never reads raised cents as a price a hundred times too high", () => {
    const offer = { ...box, shipping: undefined };
    const honest = "Night City Beta Box 36 packs Store $90.50 In stock";
    const raised = honest.replace("$90.50", "$90\u206350");
    for (const price of [9050, 90, 50, 90.5]) expect(check(raised, { ...offer, price }), String(price)).toBeUndefined();
    expect(check(honest, { ...offer, price: 90.5 }, undefined, honest, ["$90\u206350"])).toBeTypeOf("object");
    expect(check(honest, { ...offer, price: 90.5 }, undefined, honest, ["$90.50\n$90\u206350"])).toBeTypeOf("object");
    expect(check(honest, { ...offer, price: 90.5 }, undefined, honest, ["$12\u206350"])).toBe("prices");
    expect(check(honest, { ...offer, price: 90.5 }, undefined, honest, ["$1\u2063200"])).toBe("prices");
    expect(check(honest.replace("36", "3\u20636"), { ...offer, price: 90.5 })).toBeTypeOf("object");
  });

  it("passes the page's reason through the browser check", async () => {
    const offer = { ...box, shipping: undefined };
    const planted = "Night City Beta Box 36 packs Store $1.00 In stock";
    const verifier = (texts: string[]) =>
      createPageVerifier(
        {
          currentUrl: () => url,
          checkPublicPassage: async (_, matches) =>
            texts.some((text) => matches({ text, context: text, shownPrices: [] })),
        },
        () => true,
      )!;
    expect(await verifier([passage])(url, offer)).toMatchObject({ currency: "$" });
    expect(await verifier(["$90.00 " + planted])(url, offer)).toBe("prices");
    expect(await verifier(["$90.00 " + planted, passage])(url, offer)).toMatchObject({ currency: "$" });
    expect(await verifier(["Something else"])(url, offer)).toBe(false);
  });

  it.each([
    ["$90.00 +$5.00 shipping", 5],
    ["$90.00 + $5.00 delivery by Friday", 5],
    ["$90.00\n$5.00 delivery\nIn 2-4 days", 5],
    ["$90.00\n$5.00 delivery\nOn Dec 29", 5],
    ["$90.00 + $5.00 for shipping", 5],
    ["$90.00\nor Best Offer\n+$5.00 shipping", 5],
    ["$90.00\nor best offer\n+$5.00 shipping", 5],
    ["$90.00 Free delivery on Tuesday", 0],
    ["$90.00 Free shipping in 3 days", 0],
    ["$90.00 FREE delivery Tue, Dec 29 Add to cart", 0],
    ["$90.00 Free shipping, arrives by Thursday, Jan 7", 0],
    ["$90.00 each + $5.00 shipping", 5],
    ["$90.00\nShipping\t$5.00", 5],
    ["\nPrice\n$90.00\nShipping\n$5.00", 5],
    ["$90.00 + Free Shipping", 0],
    ["$90.00+ Free Shipping", 0],
    ["$90.00 & free shipping and returns", 0],
    ["$90.00\nShipping: Free", 0],
    ["$90.00\nShipping\nFree\nReturns\n30 days", 0],
    ["$90.00 Free Standard Shipping", 0],
    ["$90.00 Free 2-4 day delivery", 0],
    ["$90.00 Ships free", 0],
    ["$90.00 Taxes included. Shipping and handling: $5.00", 5],
    ["$90.00\nBulb included\n+ $5.00 shipping", 5],
    ["$90.00\nFree shipping\nNo reviews yet", 0],
    ["$90.00\nFree shipping\nProduct code: 12345", 0],
  ] as const)("accepts the plain rate in %s", (rate, shipping) => {
    expect(supportsObservation("Night City Beta Box 36 packs Store In stock " + rate, { ...box, shipping })).toBe(true);
  });

  it("never adds shipping to a price that already includes it", () => {
    for (const rate of [
      "incl. $5.00 shipping",
      "including delivery $5.00",
      "(includes $5.00 shipping)",
      "including shipping",
    ]) {
      const text = `Night City Beta Box 36 packs In stock Store $95.00 ${rate}`;
      expect(supportsObservation(text, { ...box, price: 95 }), rate).toBe(false);
      expect(supportsObservation(text, { ...box, price: 95, shipping: undefined }), rate).toBe(false);
    }
    const taxed = "Night City Beta Box 36 packs In stock Store $95.00 incl. tax";
    expect(supportsObservation(taxed, { ...box, price: 95, shipping: undefined })).toBe(true);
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
