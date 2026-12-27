import { describe, expect, it } from "vitest";
import { pageCosts, readAmounts, sameCurrency } from "./errand-amounts.js";

const read = (text: string) => readAmounts(text).map(({ value, currency }) => [value, currency]);

describe("amounts in a text", () => {
  it.each([
    ["$24.99", 24.99, "$"],
    ["US $24.99", 24.99, "USD"],
    ["US$ 24.99", 24.99, "USD"],
    ["USD 24.99", 24.99, "USD"],
    ["USD24.99", 24.99, "USD"],
    ["$24.99 USD", 24.99, "USD"],
    ["$24.99 CAD", 24.99, "CAD"],
    ["CA$24.99", 24.99, "CAD"],
    ["C $24.99", 24.99, "CAD"],
    ["AU $24.99", 24.99, "AUD"],
    ["A$24.99", 24.99, "AUD"],
    ["RD$24.99", 24.99, "RD$"],
    ["€24.99", 24.99, "EUR"],
    ["24,99 €", 24.99, "EUR"],
    ["24,99\u00a0EUR", 24.99, "EUR"],
    ["£1,299", 1299, "GBP"],
    ["$1,299.00", 1299, "$"],
    ["1.299,00 €", 1299, "EUR"],
    ["1\u00a0299,00 €", 1299, "EUR"],
    ["CHF 1'299.00", 1299, "CHF"],
    ["Price$24.99", 24.99, "$"],
    ["20 dollars", 20, "$"],
    ["35 euros", 35, "EUR"],
    ["99 cents", 0.99, "$"],
    ["129,50 kr", 129.5, "kr"],
    ["kr. 129,50", 129.5, "kr"],
    ["Rs 500", 500, "rs"],
  ])("reads %s", (text, value, currency) => {
    expect(read(text)).toEqual([[value, currency]]);
  });

  it("keeps the article A and a product name ending in C apart from a foreign dollar", () => {
    expect(read("A $24.99 game")).toEqual([[24.99, "$"]]);
    expect(read("Cable, USB-C\n$9.99")).toEqual([[9.99, "$"]]);
  });

  it.each([
    "1 299,00 €",
    "$24\n99\nAdd to cart",
    "$1\n299\nAdd to cart",
    "$24 99 In stock",
    "24 99 €",
    "$24⁹⁹",
    "1.299 €",
    "1.299,000 €",
    "$1.299.00",
    // The page's text has U+2063 between digits of two elements, such as a price and its raised cents.
    "$24\u206399",
    "24\u206399 €",
    "US $1,2\u206399.50",
  ])("does not guess the value of %j", (text) => {
    expect(read(text)).toEqual([[Number.NaN, expect.any(String)]]);
    const [{ start, end }] = readAmounts(text) as [{ start: number; end: number }];
    if (text.includes("\u2063")) expect(text.slice(start, end)).toBe(text);
  });

  it.each([
    ["$12.50-15.80", [12.5, 15.8], "$"],
    ["$20–30", [20, 30], "$"],
    ["$20 to 30", [20, 30], "$"],
    ["US $12.50 - 15.80", [12.5, 15.8], "USD"],
    ["12.50-15.80 USD", [12.5, 15.8], "USD"],
    ["12,50 – 15,80 €", [12.5, 15.8], "EUR"],
  ])("reads both ends of the range %s, although only one has the sign", (text, values, currency) => {
    expect(read(text)).toEqual(values.map((value) => [value, currency]));
  });

  it.each([
    ["$24.99 - 3 left", 24.99],
    ["$24 - 3 left", 24],
    ["$24.99-20% today", 24.99],
    ["Pack of 2 - 24.99 USD", 24.99],
    ["Phone 15 - 799 €", 799],
    ["Phone S24-799 €", 799],
    ["Phone 15 - $799", 799],
  ])("does not take the number beside the price in %s for the end of a range", (text, value) => {
    expect(read(text)).toEqual([[value, expect.any(String)]]);
  });

  it.each([
    ["$1.2k", 1200, "$1.2k"],
    ["about $3M a year", 3_000_000, "$3M"],
    ["€2bn", 2_000_000_000, "€2bn"],
    ["$24.99 Medium", 24.99, "$24.99"],
    ["129kr", 129, "129kr"],
  ])("reads the letter that scales the amount in %s", (text, value, written) => {
    const [amount] = readAmounts(text);
    expect([amount?.value, text.slice(amount?.start, amount?.end)]).toEqual([value, written]);
  });

  it.each(["36 packs", "PS5", "4.5 out of 5", "weighs 5 pounds", "version 1.25", "PHP 8.2", "call 555 0100"])(
    "sees no money in %s",
    (text) => {
      expect(read(text)).toEqual([]);
    },
  );

  it("reads neighbouring amounts one by one and reports where each stands", () => {
    const text = "Item $24.99 $5.00 shipping, 36 $1.00";
    expect(readAmounts(text).map(({ start, end }) => text.slice(start, end))).toEqual(["$24.99", "$5.00", "$1.00"]);
  });

  it("lets a bare dollar sign stand for any dollar, never one named dollar for another", () => {
    expect(sameCurrency("$", "CAD")).toBe(true);
    expect(sameCurrency("USD", "$")).toBe(true);
    expect(sameCurrency("USD", "CAD")).toBe(false);
    expect(sameCurrency("$", "EUR")).toBe(false);
  });
});

describe("costs a page shows for one listing", () => {
  const names = ["Example Lamp 15", "Store A"];
  const prices = (text: string, currency = "USD") => [...pageCosts(text, currency, names).prices];

  it.each([
    "Store A $24.99 List price: $39.99 You save $15.00 (38%)",
    "Store A Was $39.99 Now $24.99",
    "Original price was: $39.99. Current price is: $24.99.",
    "Regular price $39.99 Sale price $24.99",
    "$24.99 or 4 payments of $6.25",
    "$24.99 or 4 interest-free payments of $6.25 with Klarna",
    "Regular price $24.99\nor 4 interest-free payments of $6.25",
    "Regular price $24.99\nBuy 3 or more: $22.49 each",
    "Regular price $24.99\nMember price $19.99",
    "Regular price $24.99\nMembers\n$19.99",
    "$24.99\n3+ $22.49 each",
    "$24.99\nSubscribe & Save: $22.49",
    "$24.99 with free shipping",
    "Our price is $24.99",
    "Example Lamp, Black\nPrice\n$24.99\nDimmable",
    "Example Lamp 15 - $24.99 - 3 left",
    "$24.99 ($0.50/count)",
    "$24.99 Free shipping on orders over $50.00",
    "$24.99 + $4.99 shipping",
    "$24.99\nShipping: $4.99\nTotal: $29.98",
    "$24.99\nShipping calculated at checkout",
    "Current bid $5.00 Buy it now $24.99",
    "US $24.99 Approximately £19.50",
    "$24.99\n$2499",
    "$24.99\n$24\u206399",
    "$24\u206399\n$24.99",
    "$24.99\n$24\u206399 each",
    "$24.99\n\n$24.99\nIn stock",
    "$24.99\n$24 99",
    "$24.99\n$24\n.\n99\nFREE Returns",
    "Was $29.99\n$29.99\n$24.99\n$24.99",
  ])("finds the one current price in %s", (text) => {
    expect(prices(text)).toEqual([24.99]);
  });

  it("takes the currency of a price that is written twice from the one that names it", () => {
    expect(prices("US $24.99\n$24.99", "USD")).toEqual([24.99]);
    expect(prices("US $24.99\n$24.99", "CAD")).toEqual([]);
    expect(prices("$24.99\nUS $24.99", "CAD")).toEqual([]);
  });

  it("takes a lone regular price as the price, but never a lone reference price", () => {
    expect(prices("Regular price $24.99")).toEqual([24.99]);
    expect(prices("MSRP $39.99")).toEqual([]);
    expect(prices("Member price: $19.99")).toEqual([]);
    expect(prices("Buy 3 or more: $22.49 each")).toEqual([]);
    expect(prices("From $24.99")).toEqual([]);
    expect(prices("$24.99 / month")).toEqual([]);
  });

  it("reports every rival price, so a planted amount never wins by standing first", () => {
    expect(prices("Store A $1.00 $24.99")).toEqual([1, 24.99]);
    expect(prices("$24.99 - $39.99")).toEqual([24.99, 39.99]);
    expect(prices("$24.99\n+ $4.99 shipping\n$1.00")).toEqual([24.99, 1]);
    expect(prices("$0.25\n$25")).toEqual([0.25, 25]);
  });

  it.each([
    "Regular price $24.99\nGift wrap $5.00",
    "Regular price $24.99\nLoyalty price $19.99",
    "$12.50-15.80\nMin. order: 10 pieces",
    "12.50-15.80 USD",
    "$20 - 30 each",
    "20 - 30 €",
    "20 - 29.99 €",
    "$1.2k",
    "$3M",
    "$24\u206399",
    "$24.99mo",
    "$19.99 for members",
    "$24.99\n$19.99 with coupon",
    "$24.99\n$22.49\nwhen you buy 3",
    "$19.99 (with Prime)",
    "$19.99 in cart",
    "2 for $45.00",
    "If you subscribe: $22.49",
    "Loyalty price\n$19.99",
    "Market Price: $19.99",
    "Lowest price in 30 days: $22.00",
    "Price with coupon: $19.99",
    "Price for 2\n$45.00",
    "$25 mo",
    "From\n$24.99\n$24.99",
    "Subtotal $24.99\n\n$24\u206399",
    "Members $24\u206399\n$24.99",
    "$24.99\n$24.99/month",
    "$24.99\n$24\u206399 with coupon",
    "$24.99\n$2499\nfor members",
    "$24.99\n$24\n99\nMembers only",
  ])("does not say which amount is the price in %j", (page) => {
    for (const currency of ["USD", "EUR"]) {
      const found = prices(page, currency);
      expect(found.length !== 1 || Number.isNaN(found[0]), String(found)).toBe(true);
    }
  });

  it("gives both ends of a range the same meaning", () => {
    const costs = pageCosts("$24.99 Shipping: $5.00 to $9.00. Was $30.00–$35.00", "USD");
    expect([...costs.prices]).toEqual([24.99]);
    expect([...costs.shipping]).toEqual([5, 9]);
  });

  it("separates shipping and fees from the price and from each other", () => {
    const costs = pageCosts("$24.99 + $4.99 delivery\nService fee: $2.00\nFree delivery", "USD");
    expect([...costs.prices]).toEqual([24.99]);
    expect([...costs.shipping].sort()).toEqual([0, 4.99]);
    expect([...costs.fees]).toEqual([2]);
  });

  it.each([
    "$24.99\nShipping $4.99\nFees $2.00",
    "$24.99\nShipping $4.99\nFees $2.00\nTotal\nSee your cart",
    "$24.99\nShipping\n$4.99\nFees\n$2.00\nTotal\n$31.98",
    "Price\t$24.99\nShipping\t$4.99\nFees\t$2.00\nTotal\t$31.98",
    "$24.99\nPrice\n$4.99\nShipping\n$2.00\nFees",
    "$2.00\nFees\n$4.99\nShipping\n$24.99\nPrice",
    "$15\nOFF\n$24.99\n$4.99 shipping, $2.00 fees\n$6.25\nper month",
  ])("tells whether a label names the amount above or below it in %j", (page) => {
    const costs = pageCosts(page, "USD");
    expect([[...costs.prices], [...costs.shipping], [...costs.fees]]).toEqual([[24.99], [4.99], [2]]);
  });

  it.each(["Shipping", "Delivery fee", "Shipping & handling", "Tax", "Service fee"])(
    "never takes the amount over a lone %s for the price",
    (label) => {
      expect(prices("$4.99\n" + label)).toEqual([]);
      expect(prices("$24.99\n$4.99\n" + label)).toEqual([24.99]);
    },
  );

  it("reports the currency as the page shows it and ignores amounts in another one", () => {
    expect(pageCosts("$24.99", "USD").currency).toBe("$");
    expect(pageCosts("US $24.99", "USD").currency).toBe("USD");
    expect(pageCosts("$24.99", "CAD").currency).toBe("$");
    expect(prices("CA$24.99", "USD")).toEqual([]);
    expect(prices("$24.99. All prices in CAD.", "USD")).toEqual([]);
    expect(pageCosts("$24.99. All prices in CAD.", "CAD").currency).toBe("CAD");
    expect(prices("24,99 €", "EUR")).toEqual([24.99]);
  });
});
