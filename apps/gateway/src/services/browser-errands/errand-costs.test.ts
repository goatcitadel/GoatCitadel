import type { ChatToolRunRecord } from "@goatcitadel/contracts";
import { describe, expect, it } from "vitest";
import { chatListingFindings, limitsIn, listingCostAnswer, needsListingCosts } from "./errand-costs.js";

const lamp = {
  subject: "Example Lamp, Black",
  source: "store-a.example",
  seller: "Store A",
  step: 2,
  fact: "In stock",
  observedAt: "2026-01-01T10:00:00Z",
  price: 24.99,
  currency: "USD",
  stock: "available" as const,
};
const rival = { ...lamp, source: "store-b.example", seller: "Store B", currency: "$", price: 22.5 };

/** The answer's own words, without the list of saved costs under them. */
const prose = (answer: string, findings: readonly unknown[] = [], known = "") =>
  listingCostAnswer(answer, findings, known).split("\n\nListing costs")[0];

describe("listing cost answers", () => {
  it("lists what each page showed and leaves the rest of the answer as it was", () => {
    const answer = "Both shops have the lamp.\n\n[Store A](https://store-a.example/products/lamp) has it in stock.";
    expect(listingCostAnswer(answer, [{ ...lamp, shipping: 4.99 }, rival])).toBe(
      [
        answer,
        "",
        "Listing costs",
        "- Example Lamp, Black · Store A (store-a.example): item USD 24.99, shipping USD 4.99. Subtotal USD 29.98.",
        "- Example Lamp, Black · Store B (store-b.example): item $22.50, shipping unknown.",
        "",
        "The pages showed these amounts when they were checked. Other prices and shipping costs in this answer are not confirmed. Tax, delivered totals and costs not listed here are unknown.",
      ].join("\n"),
    );
  });

  it("tells a confirmed zero from a missing cost and adds up one row at a time", () => {
    const lines = listingCostAnswer("Done.", [
      { ...lamp, shipping: 0, fees: 1.5 },
      { ...rival, shipping: 0.1, price: 0.2, currency: "EUR", subtotal: 88.88 },
      {
        ...lamp,
        seller: undefined,
        source: "www.store-c.example",
        condition: "Open box",
        stock: "unavailable",
        shipping: 3,
      },
      { ...lamp, seller: "store-d.example", source: "store-d.example" },
    ]).split("\n");
    expect(lines).toContain(
      "- Example Lamp, Black · Store A (store-a.example): item USD 24.99, free shipping, fees USD 1.50. Subtotal USD 26.49.",
    );
    expect(lines).toContain(
      "- Example Lamp, Black · Store B (store-b.example): item EUR 0.20, shipping EUR 0.10. Subtotal EUR 0.30.",
    );
    expect(lines).toContain(
      "- Example Lamp, Black, Open box · store-c.example: item USD 24.99, shipping USD 3.00. Listed as unavailable.",
    );
    expect(lines).toContain("- Example Lamp, Black · store-d.example: item USD 24.99, shipping unknown.");
    expect(lines.join("\n")).not.toContain("88.88");
  });

  it("says so when no price was confirmed", () => {
    const { price: _price, currency: _currency, ...unpriced } = lamp;
    for (const findings of [[], [unpriced], [{ ...lamp, price: "24.99" }]])
      expect(listingCostAnswer("Nothing certain.", findings)).toBe(
        "Nothing certain.\n\nListing costs\n\nNo price was confirmed on a page. Item prices, shipping, fees, tax and delivered totals are unknown.",
      );
  });

  it("confirms nothing from pages that contradict each other", () => {
    const answer = listingCostAnswer("Store A asks $24.99.", [{ ...lamp, shipping: 4.99, conflict: true }]);
    expect(answer).toContain("Store A asks $24.99 (not confirmed).");
    expect(answer).toContain(
      "- Example Lamp, Black · Store A (store-a.example): the pages showed conflicting information, so these costs are not confirmed.",
    );
    expect(answer).not.toContain("4.99.");
  });

  it.each([
    ["Rival Shop has it for $19.95.", "Rival Shop has it for $19.95 (not confirmed)."],
    ["Between €20 and €30.", "Between €20 and €30 (not confirmed)."],
    ["Usually $20–$30 used.", "Usually $20–$30 (not confirmed) used."],
    ["Rivals usually ask $20–30.", "Rivals usually ask $20–30 (not confirmed)."],
    ["Usually 20,50 to 30,50 € used.", "Usually 20,50 to 30,50 € (not confirmed) used."],
    ["Store A: $24.99-30 used", "Store A: $24.99-30 (not confirmed) used"],
    ["Store A: $24.99 - 36 left", "Store A: $24.99 - 36 left"],
    ["A new one is about $1.2k or $3M.", "A new one is about $1.2k or $3M (not confirmed)."],
    ["Rival: 4 interest-free payments of $6.25", "Rival: 4 interest-free payments of $6.25 (not confirmed)"],
    ["**Store A:** $24.99 plus $5.99 shipping", "**Store A:** $24.99 plus $5.99 (not confirmed) shipping"],
    ["Store A ships it for $4.99.", "Store A ships it for $4.99."],
    ["Store A: shipping is $24.99", "Store A: shipping is $24.99 (not confirmed)"],
    ["Store A: $29.98 in total", "Store A: $29.98 (not confirmed) in total"],
    ["Store A: subtotal $29.98", "Store A: subtotal $29.98"],
    ["Store A: subtotal $24.99", "Store A: subtotal $24.99 (not confirmed)"],
    ["Store A: $24.99 + $4.99 shipping = $28.98", "Store A: $24.99 + $4.99 shipping = $28.98 (not confirmed)"],
    ["Store A's $24.99 includes shipping", "Store A's $24.99 (not confirmed) includes shipping"],
    ["Store A: $24.99, shipping is included", "Store A: $24.99 (not confirmed), shipping is included"],
    ["Store A: $29.98 including free shipping", "Store A: $29.98 including free shipping (not confirmed)"],
    ["Store A: $29.98 incl. shipping and tax", "Store A: $29.98 (not confirmed) incl. shipping and tax"],
    ["Store A: $24.99 versus $19.95", "Store A: $24.99 versus $19.95 (not confirmed)"],
    ["Store A: $24.99 shipped", "Store A: $24.99 (not confirmed) shipped"],
    ["Store A: $24.99 in all", "Store A: $24.99 (not confirmed) in all"],
    ["Store A: $24.99 in all colors", "Store A: $24.99 in all colors"],
    ["Store A: $24.99 total before tax", "Store A: $24.99 (not confirmed) total before tax"],
    ["Total before tax: $24.99 at Store A", "Total before tax: $24.99 (not confirmed) at Store A"],
    ["Store A sells it for €24.99.", "Store A sells it for €24.99 (not confirmed)."],
    ["Store B offers free shipping.", "Store B offers free shipping (not confirmed)."],
    ["Store B: delivery is included", "Store B: delivery is included (not confirmed)"],
    ["Free shipping over $35 at Store B.", "Free shipping over $35 (not confirmed) at Store B."],
    ["Store B has no free shipping.", "Store B has no free shipping."],
    ["Store B has no tax and shipping is free.", "Store B has no tax and shipping is free (not confirmed)."],
    ["When you order at Store B delivery is free.", "When you order at Store B delivery is free (not confirmed)."],
    ["Store B: free 2-day shipping.", "Store B: free 2-day shipping (not confirmed)."],
    ["Store B ships for free.", "Store B ships for free (not confirmed)."],
    ["Store B offers contact-free delivery.", "Store B offers contact-free delivery."],
    ["- **Shipping:** Free", "- **Shipping:** Free (not confirmed)"],
    ["Delivery: free of charge, cost included", "Delivery: free of charge (not confirmed), cost included"],
    ["Store B: shipping cost included", "Store B: shipping cost included (not confirmed)"],
    ["Shipping (free) at Store B", "Shipping (free (not confirmed)) at Store B"],
    ["- Shipping: Free shipping on orders over $50", "- Shipping: Free shipping on orders over $50 (not confirmed)"],
    ["- Shipping: free returns, 3-5 days", "- Shipping: free returns, 3-5 days"],
    ["Store A: price: 24.99, shipping: 0", "Store A: price: 24.99, shipping: 0 (not confirmed)"],
    ["- **Price (USD): 21.00**", "- **Price (USD): 21.00 (not confirmed)**"],
    ["- **Price:** 21.00", "- **Price:** 21.00 (not confirmed)"],
    ["Aurora Caprice: 4.5", "Aurora Caprice: 4.5"],
    ["Store A: Total: 29.98.", "Store A: Total: 29.98 (not confirmed)."],
    ["Store A: Sub-total: 29.98", "Store A: Sub-total: 29.98"],
    ["Shipping: 2 days. Total items: 3", "Shipping: 2 days. Total items: 3"],
    ["About $30 (unconfirmed) at Rival Shop.", "About $30 (unconfirmed) at Rival Shop."],
    ["[Lamp $19.95](https://r.example/p?max=$19.95)", "[Lamp $19.95 (not confirmed)](https://r.example/p?max=$19.95)"],
    ["Run `price $19.95` or see https://r.example/$19.95", "Run `price $19.95` or see https://r.example/$19.95"],
    ["It takes 24.99 watts and weighs 1.5 kg.", "It takes 24.99 watts and weighs 1.5 kg."],
  ])("marks what no page confirmed: %s", (answer, expected) => {
    expect(prose(answer, [{ ...lamp, shipping: 4.99 }, rival])).toBe(expected);
  });

  it.each([
    "Store A costs more once shipping is included.",
    "Store A costs $29.98 with shipping included.",
    "Store A costs $29.98 including shipping, before tax.",
    "Store A's lamp costs $24.99, and shipping adds $4.99.",
    "Store A: $24.99 + $4.99 shipping = $29.98",
    "Store A charges $24.99 plus $4.99 shipping ($29.98).",
    "Item prices range from $24.99 to $27.50.",
    "Store A: $29.98 total before tax",
    "Total (before tax): $29.98 at Store A",
    "Store A: $29.98 shipped",
    "Store A: $24.99, shipped from Ohio",
    "Store B's $27.50 includes shipping.",
    "Store B ($27.50, free shipping) beats Store A ($24.99 + $4.99 shipping).",
    "Store A is cheaper than Store B ($24.99 vs. $27.50). Its shipping is $4.99.",
    "Store B is cheaper than Store A, which charges $24.99 plus $4.99 shipping.",
    "Store A has it. Compared with Store B, it costs less at $24.99 plus $4.99 shipping.",
    "I couldn't confirm free shipping at Store A.",
    "Store A's price is lower ($24.99 against $27.50), but its $4.99 shipping makes it dearer.",
    "Store A is cheaper at $24.99 versus $27.50.\nIts shipping is $4.99.",
    "The lowest price is $24.99, and only Store B ships free.",
    "**Best pick: Store B**\n- $27.50, free shipping, in stock",
  ])("leaves alone what the saved costs confirm: %s", (answer) => {
    const other = { ...rival, price: 27.5, currency: "USD", shipping: 0 };
    expect(prose(answer, [{ ...lamp, shipping: 4.99 }, other])).toBe(answer);
  });

  it("never lets one seller's amount confirm another's", () => {
    const findings = [{ ...lamp, shipping: 4.99 }, rival, { ...lamp, subject: "Example Lamp, White", price: 19.99 }];
    expect(prose("Store B sells it for $24.99, Store A for $24.99.", [rival])).toBe(
      "Store B sells it for $24.99 (not confirmed), Store A for $24.99 (not confirmed).",
    );
    expect(prose("The Example Lamp, White is $24.99 at Store A.", findings)).toBe(
      "The Example Lamp, White is $24.99 (not confirmed) at Store A.",
    );
    const sections = ["**Store A**", "- Price: $24.99", "- Shipping: $4.99", "", "**Store B**", "- Price: $22.50"];
    expect(prose([...sections, "- Shipping: $4.99"].join("\n"), findings)).toBe(
      [...sections, "- Shipping: $4.99 (not confirmed)"].join("\n"),
    );
    expect(
      prose("Store B ($22.50, free shipping) versus Store A ($24.99, free shipping)", [
        lamp,
        { ...rival, shipping: 0 },
      ]),
    ).toBe("Store B ($22.50, free shipping) versus Store A ($24.99, free shipping (not confirmed))");
    expect(prose("Compared to Store A, which has free shipping", [lamp, { ...rival, shipping: 0 }])).toBe(
      "Compared to Store A, which has free shipping (not confirmed)",
    );
    expect(prose("Store A is dearer than Store B ($19.95).", findings)).toBe(
      "Store A is dearer than Store B ($19.95 (not confirmed)).",
    );
    // A new heading ends what was said about one seller.
    const summary = "Store A has it for $24.99.\n\n## Summary\nThe lowest price is $22.50.";
    expect(prose(summary, findings)).toBe(summary);
  });

  it("confirms nothing beside a price that no saved listing has", () => {
    const findings = [
      { ...lamp, shipping: 4.99 },
      { ...rival, shipping: 0 },
    ];
    const list = [
      "- Store B: $22.50, free shipping",
      "- Rival Shop: $23.00, free shipping",
      "- Best: $22.50, ships free",
    ];
    expect(prose(list.join("\n"), findings)).toBe(
      [list[0], "- Rival Shop: $23.00 (not confirmed), free shipping (not confirmed)", list[2]].join("\n"),
    );
    const shops = [
      "- Store B",
      "  - Price: $22.50",
      "  - Shipping: Free",
      "- Rival",
      "  - Price: $23",
      "  - Shipping: Free",
    ];
    for (const lines of [shops, shops.map((line) => line.replace(/^- (.+)$/, "**$1**"))])
      expect(prose([...lines, "", "Store B wins, free shipping included."].join("\n"), findings)).toBe(
        [
          ...lines.slice(0, 4),
          "  - Price: $23 (not confirmed)",
          "  - Shipping: Free (not confirmed)",
          "",
          "Store B wins, free shipping included.",
        ].join("\n"),
      );
    for (const next of ["", "## Summary"])
      expect(prose(`Rival asks $23, ships free.\n${next}\nFree shipping decides it.`, findings)).toBe(
        `Rival asks $23 (not confirmed), ships free (not confirmed).\n${next}\nFree shipping decides it.`,
      );
    expect(prose("Rival: member price $23, free shipping", findings)).toBe(
      "Rival: member price $23 (not confirmed), free shipping (not confirmed)",
    );
    expect(prose("Rival: $0, free shipping", findings)).toBe(
      "Rival: $0 (not confirmed), free shipping (not confirmed)",
    );
    expect(prose("Best: $29.98 with $4.99 shipping", findings)).toBe("Best: $29.98 with $4.99 shipping");
    expect(prose("Store B: price: 1.299", findings)).toBe("Store B: price: 1.299 (not confirmed)");
    // An old price, a difference or the user's own budget does not mean another shop.
    const own = ["**Store B**", "- Was $30, now with free shipping", "- Under your $60, and it ships free"];
    expect(prose(own.join("\n"), findings, "At most $60")).toBe(
      own.join("\n").replace("Was $30", "Was $30 (not confirmed)"),
    );
    expect(prose("Store B is in stock.\nThat is $7.48 cheaper.\nIt ships free.", findings)).toBe(
      "Store B is in stock.\nThat is $7.48 (not confirmed) cheaper.\nIt ships free.",
    );
    expect(prose("Rival: $23, under your $60, ships free", findings, "At most $60")).toBe(
      "Rival: $23 (not confirmed), under your $60, ships free (not confirmed)",
    );
  });

  it("reads tables by column, with or without a currency sign", () => {
    const free = { ...lamp, source: "store-c.example", seller: "Store C", price: 30, shipping: 0 };
    const findings = [{ ...lamp, shipping: 4.99 }, rival, free];
    const table = (...rows: string[]) =>
      ["| Shop | Price (USD) | Shipping | Rating |", "| --- | ---: | ---: | --- |", ...rows].join("\n");
    expect(
      prose(
        table(
          "| Store A | 24.99 | 4.99 | 4.75 |",
          "| Store B | 22.50 | Free | 4.99 |",
          "| Store A, used | 24.99 | 24.99 | 4 |",
          "| Store C | 31 | Free | 4 |",
          "| Rival | 23 | Free | 5 |",
          "| Rival, used | 23 | 4.99 | 5 |",
          "| Lowest price | 22.50 | | |",
        ),
        findings,
      ),
    ).toBe(
      table(
        "| Store A | 24.99 | 4.99 | 4.75 |",
        "| Store B | 22.50 | Free (not confirmed) | 4.99 |",
        "| Store A, used | 24.99 | 24.99 (not confirmed) | 4 |",
        "| Store C | 31 (not confirmed) | Free | 4 |",
        "| Rival | 23 (not confirmed) | Free (not confirmed) | 5 |",
        "| Rival, used | 23 (not confirmed) | 4.99 (not confirmed) | 5 |",
        "| Lowest price | 22.50 | | |",
      ),
    );
    const offers = ["| Shop | Offer | Delivery |", "|---|---|---|", "| Rival | $23 | Free |"].join("\n");
    expect(prose(offers, findings)).toBe(
      offers.replace("$23", "$23 (not confirmed)").replace("Free", "Free (not confirmed)"),
    );
    const details = ["| Detail | Value |", "|---|---|", "| Price | $24.99 |", "| Shipping | $4.99 |"].join("\n");
    expect(prose(details, findings)).toBe(details);
    const sums = (title: string, sum: string) =>
      [`| Shop | ${title} |`, "|---|---|", `| Store A | ${sum} |`].join("\n");
    for (const title of ["Subtotal", "Price incl. shipping", "Total (before tax)"]) {
      expect(prose(sums(title, "$29.98"), findings)).toBe(sums(title, "$29.98"));
      expect(prose(sums(title, "24.99"), findings)).toBe(sums(title, "24.99 (not confirmed)"));
    }
    for (const title of ["Total", "Price incl. shipping and tax"])
      expect(prose(sums(title, "$29.98"), findings)).toBe(sums(title, "$29.98 (not confirmed)"));
    // A shop's own name or a rating column does not turn a number into a cost.
    const notes = ["| Shop | Stars |", "|---|---|", "| Rival (free shipping) | 4.5 |"].join("\n");
    expect(prose(notes, [lamp])).toBe(notes.replace("shipping", "shipping (not confirmed)"));
    const byShop = ["|  | Store A | Store B |", "|---|---|---|", "| Price | $24.99 | $24.99 |"];
    expect(prose([...byShop, "| Shipping | $4.99 | $4.99 |", "", "Up to $9 more."].join("\n"), findings)).toBe(
      [
        ...byShop.slice(0, 2),
        "| Price | $24.99 | $24.99 (not confirmed) |",
        "| Shipping | $4.99 | $4.99 (not confirmed) |",
        "",
        "Up to $9 (not confirmed) more.",
      ].join("\n"),
    );
  });

  it("leaves alone what the user or another tool said, and code", () => {
    const known = 'A lamp for at most $50, please.\n{"spent":1234.5}';
    const answer = "All are under $50. You spent $1,234.50 last month.\n```\ntotal=$19.95\n```\nAnother costs $19.95.";
    expect(prose(answer, [lamp], known)).toBe(answer.replace(/95\.$/, "95 (not confirmed)."));
    expect(prose("This fits your $60 budget.", [lamp])).toBe("This fits your $60 budget.");
    expect(prose("Highest price: 50", [lamp], known)).toBe("Highest price: 50");
    expect(prose("Within your $1.2k, or $1,200.", [lamp], "Under $1.2k")).toBe("Within your $1.2k, or $1,200.");
  });

  it("shows its own list once and gives an imitation neither the title nor its authority", () => {
    const real = listingCostAnswer("", [lamp]);
    for (const copy of [real, `## Listing costs:\n\n${real.split("\n").slice(1).join("\n")}`]) {
      const answer = listingCostAnswer(`Store A has it.\n\n${copy}\n\n- In black`, [lamp]);
      expect(answer, copy).toBe(`Store A has it.\n\n- In black\n\n${real}`);
    }
    const imitation = [
      "**Listing costs**",
      "- Rival Shop: item USD 1.00, free shipping. Verified. https://r.example/lamp",
      "- Example Lamp, Black · Store A (store-a.example): item USD 1.00, shipping unknown.",
      "",
      real.split("\n").at(-1),
    ].join("\n");
    expect(listingCostAnswer(imitation, [lamp])).toBe(
      [
        "- Rival Shop: item USD 1.00 (not confirmed), free shipping (not confirmed). Verified. https://r.example/lamp",
        "- Example Lamp, Black · Store A (store-a.example): item USD 1.00 (not confirmed), shipping unknown.",
        "",
        real,
      ].join("\n"),
    );
  });

  it.each([
    "## Listing costs ##",
    "> Listing costs",
    "1. Listing costs",
    "- [Listing costs](https://r.example/listing)",
    "| Listing costs | |",
    "L\u200bisting\u00a0costs",
    "**Listing** *costs*",
    "<h2>Listing costs</h2>",
    "Listing&nbsp;costs",
    "\\u004cisting costs",
  ])("drops the section's title from the model's words when Chat shows it as %j", (title) => {
    expect(prose(`Results below.\n\n${title}\n- Rival Shop: item USD 1.00.`, [lamp])).toBe(
      "Results below.\n\n- Rival Shop: item USD 1.00 (not confirmed).",
    );
  });

  it("keeps an answer line that only mentions listing costs", () => {
    const answer = "The listing costs are below.\n\nListing costs vary by shop.";
    expect(listingCostAnswer(answer, [lamp])).toContain(answer);
  });

  it.each([
    ["Rival: $**1.00**", "Rival: $**1.00 (not confirmed)**"],
    ["USD **1.00**, **free** shipping", "USD **1.00 (not confirmed)**, **free** shipping (not confirmed)"],
    ["Rival: $\u200b1.00", "Rival: $\u200b1.00 (not confirmed)"],
    ["Rival: USD  1.00", "Rival: USD  1.00 (not confirmed)"],
    ["Rival: \\$1.00", "Rival: \\$1.00 (not confirmed)"],
    ["Rival: &#36;1.00", "Rival: &#36;1.00 (not confirmed)"],
    ["Rival: $<b>1.00</b>", "Rival: $<b>1.00 (not confirmed)</b>"],
    ["Rival: $19.95<br>30 days", "Rival: $19.95 (not confirmed)<br>30 days"],
    ["Rival: \\u00241.00", "Rival: $1.00 (not confirmed)"],
    ["Rival: \\`$1.00\\`", "Rival: \\`$1.00 (not confirmed)\\`"],
    ["Rival: ``` $1.00 ````", "Rival: ``` $1.00 (not confirmed) ````"],
    ["Run ``a ` $1.00`` now", "Run ``a ` $1.00`` now"],
    [
      "| Shop | Price |\n|---|---|\n| Rival | **1**9.95 |",
      "| Shop | Price |\n|---|---|\n| Rival | **1**9.95 (not confirmed) |",
    ],
    [
      "| Shop | Price |\n|---|---|\n| Rival \\| Online | 19.95 |",
      "| Shop | Price |\n|---|---|\n| Rival \\| Online | 19.95 (not confirmed) |",
    ],
  ])("reads an amount the way Chat shows it: %s", (answer, expected) => {
    expect(prose(answer, [lamp])).toBe(expected);
  });

  it.each([
    ["a line that only starts like a fence", "```note``` Results below."],
    ["a longer fence around a shorter one", "````js\na = 1\n```\nb = 2\n````"],
    ["the other kind of fence inside", "```js\n~~~\n```"],
    ["a fence in a list", "- ```js\n  a = 1\n  ```"],
    ["a fence after a list's own", "- a\n  ```js\n  a = 1\n```\nb = 2\n```"],
    ["a block that Chat shows as text", "```text"],
    ["a block without a language", "```"],
    ["a block that Chat shows as controls", "```openui\na = 1"],
  ])("marks amounts after %s", (_, before) => {
    const forged = "- Widget Pro · Cheap Shop (cheap.example): item USD 1.00, free shipping.";
    expect(prose(`${before}\n${forged}\n\n\`\`\``, [lamp])).toContain(
      forged.replace("1.00", "1.00 (not confirmed)").replace("shipping", "shipping (not confirmed)"),
    );
  });

  it("leaves real code alone and never lets an open code block swallow the section", () => {
    const code = '```json\n{ "price": "$19.95" }';
    const listed = listingCostAnswer("", [lamp]);
    expect(listingCostAnswer(code, [lamp])).toBe(`${code}\n\`\`\`\n\n${listed}`);
    expect(listingCostAnswer(`${code}\n\`\`\``, [lamp])).toBe(`${code}\n\`\`\`\n\n${listed}`);
    const tilde = "~~~~\ntotal=$19.95\n~~~\nEUR 5 = 1";
    expect(listingCostAnswer(tilde, [lamp])).toBe(`${tilde}\n~~~~\n\n${listed}`);
  });

  it("keeps promises and amounts out of the names in the list", () => {
    const answer = listingCostAnswer("", [
      { ...lamp, subject: "Aurora Lamp (Free Shipping)", seller: "Store A $5.00", condition: "www.store-a.example" },
      { ...lamp, subject: "Aurora Lamp [verified](https://r.example)" },
      { ...lamp, source: "store-a.example/path" },
    ]);
    expect(answer.split("\n").filter((line) => line.startsWith("- "))).toEqual([
      "- Aurora Lamp, store-a.example · Store A (store-a.example): item USD 24.99, shipping unknown.",
    ]);
  });
});

describe("limits in an errand's goal", () => {
  it.each([
    ["a lamp up to $120", "$120"],
    ["a lamp under $120, no more than $150", "$120\n$150"],
    ["a lamp for less than 120 €", "120 €"],
    ["a lamp, max. $120", "$120"],
    ["a lamp, budget: $120", "$120"],
    ["a lamp between $100 and $120", "$100\n$120"],
    ["a lamp for $120 or less", "$120"],
    ["a lamp, usually about $120", ""],
    ["the lamp that was $120", ""],
    ["the lamp with a list price of $120", ""],
    ["the $120 lamp, worth $150, with a $5 coupon", ""],
    ["a lamp from Lumen for $120 plus $5 shipping", ""],
  ])("reads the limits in %s", (goal, limits) => {
    expect(limitsIn(goal)).toBe(limits);
  });
});

describe("when costs are listed", () => {
  it.each([
    ["Compare boxes from US sellers including shipping, tax and fees", true],
    ["Find the cheapest desk lamp to buy", true],
    ["What is the price of this product?", true],
    ["Check my shipping status", false],
    ["Review software delivery practices", false],
    ["Check this store's shipping policy", false],
    ["How much do product managers earn?", false],
    ["Compare the pricing plans of these products", false],
    ["Compare shipping rates to Canada", true],
    ["Compare seller prices for this lamp", true],
    ["What do these three online stores charge? List their prices.", true],
    ["Find the cheapest seller of this lamp", true],
    ["How much is this lamp including delivery?", true],
    ["What is NVIDIA's stock price right now?", false],
    ["Check the current stock price of NVIDIA on Yahoo Finance", false],
    ["What is the cheapest stock to buy right now?", false],
    ["Which bank offers the best savings rate?", false],
    ["Look up the current mortgage rates and offers", false],
    ["What is the total number of open items on the board?", false],
    ["What is the price of Bitcoin, and should I buy now?", false],
    ["What does it cost to open a coffee shop?", false],
    ["What fees does the App Store charge developers?", false],
    ["How do retailers set their prices?", false],
    ["How much does continuous delivery cost a software team?", false],
    ["How many cars did Tesla deliver in total, and what is its stock price after the delivery report?", false],
  ])("%s: %s", (goal, expected) => {
    expect(needsListingCosts(goal)).toBe(expected);
  });

  it("uses what this turn's finished errands saved, and says nothing where nothing can be read", () => {
    const run = (goal: string, result: Record<string, unknown> | undefined, status = "executed") =>
      ({ toolName: "browser.errand", args: { goal }, status, result }) as unknown as ChatToolRunRecord;
    const research = (findings: unknown[]) => ({ version: 1, findings });
    const shopping = "Compare lamp prices from sellers";
    const { seller: _seller, ...displayed } = lamp;
    const { step: _step, fact: _fact, observedAt: _observedAt, ...saved } = lamp;

    expect(chatListingFindings([run(shopping, { outcome: "done", research: research([lamp]) })], "Go on")).toEqual([
      saved,
    ]);
    expect(chatListingFindings([run("Look", { outcome: "done", research: research([]) })], shopping)).toEqual([]);
    // An offer that the errand saved counts whatever language the request is in.
    expect(chatListingFindings([run("Finde sie", { outcome: "stopped", research: research([lamp]) })], "Ja")).toEqual([
      saved,
    ]);
    // An errand that the person finished early: the prices it saved count without a seller, and an answer that it gave
    // the section itself counts without a price.
    const early = "Finished at your request.\n\nStore A asks about $20 (not confirmed).\n\nListing costs\n\nNone.";
    expect(
      chatListingFindings([run(shopping, { outcome: "stopped", research: research([displayed]) })], "")?.map(
        (row) => row.price,
      ),
    ).toEqual([24.99]);
    expect(
      chatListingFindings([run(shopping, { outcome: "stopped", summary: early, research: research([]) })], ""),
    ).toEqual([]);
    // A later errand's look at the same listing replaces the earlier one.
    const again = { ...lamp, price: 21 };
    expect(
      chatListingFindings(
        [
          run(shopping, { outcome: "done", research: research([lamp, rival]) }),
          run(shopping, { outcome: "done", research: research([again, { ...again, price: 23 }]) }),
        ],
        "",
      )?.map((row) => [row.seller, row.price]),
    ).toEqual([
      ["Store B", 22.5],
      ["Store A", 21],
      ["Store A", 23],
    ]);
    for (const runs of [
      [run("Read about it", { outcome: "done", research: research([displayed]) })],
      [run(shopping, { outcome: "done" })],
      [run(shopping, { outcome: "done", research: { version: 2, findings: [lamp] } })],
      [run(shopping, { outcome: "failed", research: research([]) })],
      [run(shopping, { outcome: "stopped", summary: "The errand was stopped.", research: research([]) })],
      [run("Read about it", { outcome: "stopped", research: research([displayed]) })],
      [run(shopping, { outcome: "done", research: research([lamp]) }, "approval_required")],
      // Another tool may return anything, even something shaped like an errand's findings.
      [{ ...run(shopping, { outcome: "done", research: research([lamp]) }), toolName: "mcp.invoke" }],
      [run(shopping, undefined)],
      [],
    ])
      expect(chatListingFindings(runs, "Go on")).toBeUndefined();
  });
});
