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

  it.each(["1 299,00 €", "$24\n99\nAdd to cart", "$24⁹⁹", "1.299 €", "1.299,000 €", "$1.299.00"])(
    "does not guess the value of %s",
    (text) => {
      expect(read(text)).toEqual([[Number.NaN, expect.any(String)]]);
    },
  );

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
  const prices = (text: string, currency = "USD") => [...pageCosts(text, currency).prices];

  it.each([
    "Store A $24.99 List price: $39.99 You save $15.00 (38%)",
    "Store A Was $39.99 Now $24.99",
    "Original price was: $39.99. Current price is: $24.99.",
    "Regular price $39.99 Sale price $24.99",
    "$24.99 or 4 payments of $6.25",
    "$24.99 ($0.50/count)",
    "$24.99 Free shipping on orders over $50.00",
    "$24.99 + $4.99 shipping",
    "$24.99\nShipping: $4.99\nTotal: $29.98",
    "$24.99\nShipping calculated at checkout",
    "Current bid $5.00 Buy it now $24.99",
    "US $24.99 Approximately £19.50",
    "$24.99\n$2499",
  ])("finds the one current price in %s", (text) => {
    expect(prices(text)).toEqual([24.99]);
  });

  it("takes a lone regular price as the price, but never a lone reference price", () => {
    expect(prices("Regular price $24.99")).toEqual([24.99]);
    expect(prices("MSRP $39.99")).toEqual([]);
    expect(prices("From $24.99")).toEqual([]);
    expect(prices("$24.99 / month")).toEqual([]);
  });

  it("reports every rival price, so a planted amount never wins by standing first", () => {
    expect(prices("Store A $1.00 $24.99")).toEqual([1, 24.99]);
    expect(prices("$24.99 - $39.99")).toEqual([24.99, 39.99]);
    expect(prices("$24.99\n+ $4.99 shipping\n$1.00")).toEqual([24.99, 1]);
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
