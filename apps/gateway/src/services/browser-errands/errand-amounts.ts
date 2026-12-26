/** An amount of money as a text writes it. */
export interface WrittenAmount {
  /** NaN when the digits leave the value open, as in "1 299" or a price with its cents on a line of their own. */
  value: number;
  /** The ISO code the text names. A symbol that several countries share, such as a bare "$", stays a symbol. */
  currency: string;
  start: number;
  end: number;
}

// Codes that double as everyday words or product names (ALL, TOP, PHP) are left out.
const CODES =
  "USD|EUR|GBP|CAD|AUD|NZD|CHF|SEK|NOK|DKK|PLN|CZK|HUF|RON|TRY|ILS|AED|ZAR|INR|JPY|CNY|KRW|TWD|HKD|SGD|MYR|THB|MXN|BRL";
const DOLLARS: Record<string, string> = {
  US: "USD",
  CA: "CAD",
  C: "CAD",
  AU: "AUD",
  A: "AUD",
  NZ: "NZD",
  HK: "HKD",
  SG: "SGD",
  S: "SGD",
  MX: "MXN",
  NT: "TWD",
  R: "BRL",
};
const SYMBOLS: Record<string, string> = { "€": "EUR", "£": "GBP" };
const DOLLAR_CODES = new Set(Object.values(DOLLARS));

const GAP = "[ \\u00a0\\u202f]?";
const NUMBER = /(?<!\d|\d[.,])(?:\d{1,3}(?:[.,'’ \u00a0\u202f]\d{3})+|\d+)(?:[.,]\d{1,2})?(?!\d|[.,]\d)/gu;
// "A $5 coupon" starts with an article, so single letters other than C must touch the sign.
const MARK_BEFORE = new RegExp(
  `(?:(?<![\\p{L}\\d])(?<code>${CODES})${GAP}\\p{Sc}?` +
    `|(?<![\\p{L}\\d-])(?<dollar>(?:US|CA|AU|NZ|HK|SG|MX|NT|C)(?=${GAP}\\$)|[ASR](?=\\$))${GAP}\\$` +
    `|(?<![\\p{L}\\d])(?:(?<other>[A-Z]{1,3}\\$)|(?<word>[Kk]r|Rs)\\.?)|(?<symbol>\\p{Sc}))${GAP}$`,
  "u",
);
const MARK_AFTER = new RegExp(
  `^${GAP}(?:(?<code>${CODES})|(?<symbol>\\p{Sc})|(?<word>[Dd]ollars?|[Ee]uros?|pounds sterling|cents?|zł|Kč|kr))` +
    `(?![\\p{L}\\d]|${GAP}\\d)`,
  "u",
);
const WORDS: Record<string, string> = { dollar: "$", euro: "EUR", "pounds sterling": "GBP", cent: "$" };

function readNumber(raw: string): number {
  // A plain space may separate two numbers; only a no-break space surely groups thousands.
  const digits = raw.replace(/['’\u00a0\u202f]/g, "");
  const parts = /^(\d{1,3}(?:([.,])\d{3})+|\d+)(?:([.,])(\d{1,2}))?$/.exec(digits);
  if (!parts) return Number.NaN;
  const [, whole, group, point, cents] = parts;
  if (group && group === point) return Number.NaN;
  // "1.299" is a thousand in one country and a broken decimal in another.
  if (group === "." && !cents && whole!.split(".").length === 2) return Number.NaN;
  if (group && new Set(whole!.replace(/\d/g, "")).size > 1) return Number.NaN;
  return Number(whole!.replace(/\D/g, "") + "." + (cents ?? "0"));
}

/** Every number a text contains, whether or not it is money. */
export function readNumbers(text: string): Set<number> {
  return new Set([...text.matchAll(NUMBER)].map(([digits]) => readNumber(digits)).filter(Number.isFinite));
}

export function readAmounts(text: string): WrittenAmount[] {
  const found: WrittenAmount[] = [];
  for (const match of text.matchAll(NUMBER)) {
    const from = match.index;
    const to = from + match[0].length;
    const before = MARK_BEFORE.exec(text.slice(Math.max(0, from - 8), from));
    const after = MARK_AFTER.exec(text.slice(to, to + 18));
    if (!before && !after) continue;
    const rest = text.slice(to, to + 6);
    // Cents set in small type arrive as a separate pair of digits or as raised figures.
    const open = !/[.,]\d{1,2}$/.test(match[0]) && /^(?:\p{No}|[\n \u00a0]\d{2}(?![\d.,]|[ \u00a0]?\p{L}))/u.test(rest);
    const word = (after?.groups?.word ?? before?.groups?.word)?.toLowerCase().replace(/(?<=dollar|euro|cent)s$/, "");
    const symbol = before?.groups?.other ?? before?.groups?.symbol ?? after?.groups?.symbol;
    const currency =
      before?.groups?.code ??
      after?.groups?.code ??
      (before?.groups?.dollar && DOLLARS[before.groups.dollar]) ??
      (symbol && (SYMBOLS[symbol] ?? symbol)) ??
      WORDS[word!] ??
      word!;
    const value = open ? Number.NaN : readNumber(match[0]);
    found.push({
      value: word === "cent" && !symbol ? value / 100 : value,
      currency,
      start: before ? from - before[0].length : from,
      end: after ? to + after[0].length : to,
    });
  }
  return found;
}

/** "USD 24.99" for a named currency, "$24.99" where the page only shows a symbol. */
export function formatAmount(value: number, currency: string): string {
  return /^\p{L}{2,}$/u.test(currency) ? `${currency} ${value.toFixed(2)}` : currency + value.toFixed(2);
}

/** A bare "$" can be any dollar. Two named currencies never stand for each other. */
export function sameCurrency(a: string, b: string): boolean {
  return a === b || (a === "$" && DOLLAR_CODES.has(b)) || (b === "$" && DOLLAR_CODES.has(a));
}

const LABEL_REACH = 48;
const SHIPPING = "(?:shipping|delivery|postage|freight)(?: (?:and|&) handling)?(?: (?:costs?|charges?|fees?|rate))?";
const FEE = "(?:fees?|surcharge)";
const OTHER_BEFORE =
  "was|were|list|msrp|rrp|srp|uvp|original|originally|before|compared? (?:at|to|with)|saved?|savings?|discount|over|above|under|below|minimum|min|spend|at least|up to|from|starting(?: at)?|as low as|bid|deposit|earn|trade[- ]in|credit|coupon|value|worth|(?:sub)?total|tax(?:es)?|vat|orders? of|payments? of|instal?lments? of|\\d+ ?x";
const labelBefore = (words: string) =>
  new RegExp(`(?<!free )(?<![\\p{L}\\d])(?:${words})(?: price)?(?: (?:was|is|of))?\\s*[:=(+]*\\s*$`, "u");
const SHIPPING_BEFORE = labelBefore(SHIPPING);
const FEE_BEFORE = labelBefore(FEE);
const OTHER_LABEL_BEFORE = labelBefore(OTHER_BEFORE);
const USUAL_BEFORE = labelBefore("regular|reg\\.?|usual|normal");
const SHIPPING_AFTER = new RegExp(
  `^\\s*(?:(?:flat[- ]rate|standard|express|economy|for|of) )?${SHIPPING}(?![\\p{L}\\d]|\\s*:)`,
  "u",
);
const FEE_AFTER = new RegExp(`^\\s*(?:\\p{L}+ )?${FEE}(?![\\p{L}\\d]|\\s*:)`, "u");
const OTHER_AFTER =
  /^(?:\+(?!\s*[\p{Sc}\d])|\s*(?:\/(?! ?ea)|(?:off|discount|savings?|saved|back|credit|coupon|value|msrp|rrp|bid|deposit|tax|vat|(?:sub)?total|or more|and (?:up|over|above|more)|minimum|a month|monthly|weekly|each month|x \d+)(?![\p{L}\d])(?!\s*:)|per (?!item|unit)))/u;
const UNIT_LINE = /^(?:off|\/ ?\p{L}+|(?:per|a) \p{L}+|monthly)$/iu;
const LABEL_LINE = new RegExp(`^(?:price|${SHIPPING}|(?:\\p{L}+ )?${FEE}|tax|(?:sub)?total)$`, "iu");

type Role = "price" | "usual" | "shipping" | "fees" | "other";

/** The rest of an amount's line, and the words alone on the line under it. */
function linesAfter(text: string, amounts: readonly WrittenAmount[], index: number): [string, string] {
  const { end } = amounts[index]!;
  const next = amounts[index + 1]?.start;
  const [line = "", below = "", rest] = text.slice(end, next ?? end + LABEL_REACH).split("\n", 3);
  // A label on the same line as the next amount names that one.
  const alone = !line.trim() && (next === undefined || rest !== undefined);
  return [line, alone ? below.trim() : ""];
}

/** The words behind an amount that may name it. "Shipping" between two amounts names the lower one, as in most lists. */
function wordsAfter(text: string, amounts: readonly WrittenAmount[], index: number): string {
  const [line, below] = linesAfter(text, amounts, index);
  if (line.trim()) return line.toLowerCase();
  // Only a label under the last amount shows that this page puts them second.
  const labelsSecond = LABEL_LINE.test(linesAfter(text, amounts, amounts.length - 1)[1]);
  return UNIT_LINE.test(below) || (labelsSecond && LABEL_LINE.test(below)) ? below.toLowerCase() : "";
}

function roleAfter(words: string): Role | undefined {
  if (SHIPPING_AFTER.test(words)) return "shipping";
  if (FEE_AFTER.test(words)) return "fees";
  return OTHER_AFTER.test(words) ? "other" : undefined;
}

/** What the words around one amount say it is. */
export function amountRole(text: string, amounts: readonly WrittenAmount[], index: number): Role {
  const { start } = amounts[index]!;
  const gap = text.slice(Math.max(amounts[index - 1]?.end ?? 0, start - LABEL_REACH), start).toLowerCase();
  // On the next line, words that already name the amount above do not name this one as well.
  const above = index && gap.includes("\n") ? wordsAfter(text, amounts, index - 1) : "";
  const before = (roleAfter(above) ? gap.replace(above, "") : gap).replace(/\s+/g, " ");
  const after = roleAfter(wordsAfter(text, amounts, index));
  if (SHIPPING_BEFORE.test(before) || after === "shipping") return "shipping";
  if (FEE_BEFORE.test(before) || after === "fees") return "fees";
  if (OTHER_LABEL_BEFORE.test(before) || after === "other") return "other";
  return USUAL_BEFORE.test(before) ? "usual" : "price";
}

export interface PageCosts {
  /** Every amount that could be the current price. More than one means the passage does not say which. */
  prices: ReadonlySet<number>;
  shipping: ReadonlySet<number>;
  fees: ReadonlySet<number>;
  /** How the page marks the price: an ISO code where it names one, else its symbol. */
  currency: string;
}

/** Sorts the amounts of one page passage. Old prices, savings, instalments and thresholds are never the price. */
export function pageCosts(text: string, claimed: string): PageCosts {
  const named = new Set(text.match(/(?<![\p{L}\d])[A-Z]{3}(?![\p{L}\d])/gu)?.filter((code) => DOLLAR_CODES.has(code)));
  const dollar = named.size === 1 ? [...named][0]! : "$";
  const amounts = readAmounts(text).map((amount) => ({
    ...amount,
    currency: amount.currency === "$" ? dollar : amount.currency,
  }));
  const sets = {
    price: new Set<number>(),
    usual: new Set<number>(),
    shipping: new Set<number>(),
    fees: new Set<number>(),
  };
  let currency = "";
  let role: Role = "other";
  for (const [index, amount] of amounts.entries()) {
    const previous = amounts[index - 1];
    // "Shipping $5.00 to $9.00": the second end of a range means the same as the first.
    const joined = previous && /^\s*(?:[-–—/]|to|or|and)\s*$/i.test(text.slice(previous.end, amount.start));
    if (!joined) role = amountRole(text, amounts, index);
    if (!sameCurrency(amount.currency, claimed)) continue;
    // Raised cents repeat a price without its decimal point: "$24.99" and then "$2499".
    if (previous && amount.start - previous.end <= 1 && amount.value === Math.round(previous.value * 100)) continue;
    if (role === "other") continue;
    sets[role].add(amount.value);
    if (role === "price" || role === "usual") currency = currency.length === 3 ? currency : amount.currency;
  }
  if (/\bfree (?:shipping|delivery)\b/i.test(text)) sets.shipping.add(0);
  return {
    prices: sets.price.size ? sets.price : sets.usual,
    shipping: sets.shipping,
    fees: sets.fees,
    currency,
  };
}
