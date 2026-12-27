/** An amount of money as a text writes it. */
export interface WrittenAmount {
  /** NaN when the digits leave the value open, as in "1 299" or a price with its cents on a line of their own. */
  value: number;
  /** The ISO code the text names. A symbol that several countries share, such as a bare "$", stays a symbol. */
  currency: string;
  start: number;
  end: number;
  /** Nobody's exact price: rounded ("$1.2k"), for some unit ("$5mo") or perhaps one end of a range ("20 - 30 €"). */
  vague: boolean;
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
// U+2063 stands between digits of two page elements. Such digits belong together, but nobody knows how.
const NUMBER =
  /(?<![\d\u2063]|\d[.,])(?:\d{1,3}(?:[.,'’ \u00a0\u202f]\d{3})+|\d+)(?:[.,]\d{1,2})?(?!\d|[.,]\d)(?:\u2063[\d.,]*\d)*(?:(?:[kKmMB]|bn)(?![\p{L}\d]))?/gu;
const SCALE: Record<string, string> = { k: "e3", m: "e6", b: "e9", bn: "e9" };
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
  const parts = /^(\d{1,3}(?:([.,])\d{3})+|\d+)(?:([.,])(\d{1,2}))?(\p{L}*)$/u.exec(digits);
  if (!parts) return Number.NaN;
  const [, whole, group, point, cents = "0", scale = ""] = parts;
  if (group && group === point) return Number.NaN;
  // "1.299" is a thousand in one country and a broken decimal in another.
  if (group === "." && !point && whole!.split(".").length === 2) return Number.NaN;
  if (group && new Set(whole!.replace(/\d/g, "")).size > 1) return Number.NaN;
  return Number(whole!.replace(/\D/g, "") + "." + cents + (SCALE[scale.toLowerCase()] ?? ""));
}

/** Every number a text contains, whether or not it is money. */
export function readNumbers(text: string): Set<number> {
  return new Set([...text.matchAll(NUMBER)].map(([digits]) => readNumber(digits)).filter(Number.isFinite));
}

interface WrittenNumber {
  raw: string;
  from: number;
  to: number;
  before?: RegExpExecArray;
  after?: RegExpExecArray;
}

/** "$20-30" and "12.50 to 15.80 €" have one sign for both ends. "$24 - 36 packs" only looks like such a range. */
function readRange(text: string, low: WrittenNumber, high: WrittenNumber): "range" | "unclear" | undefined {
  // Its one sign stands at the outer side.
  const oneSign = low.before
    ? !low.after && !high.after
    : high.after && !high.before && !/\p{L}/u.test(text.charAt(low.from - 1));
  const joint = text.slice(low.to, high.from);
  if (!oneSign || !/^\s*(?:[-–—]|to)\s*$/i.test(joint) || text[high.to] === "%") return;
  if (!(readNumber(low.raw) < readNumber(high.raw))) return;
  const cents = ({ raw }: WrittenNumber) => /[.,](\d{1,2})$/.exec(raw)?.[1]!.length ?? 0;
  const alike = cents(low) > 0 && cents(low) === cents(high);
  return alike || !/\s[-–—]|[-–—]\s/.test(joint) ? "range" : "unclear";
}

/** Digits set in small type arrive as raised figures or apart from the others: "$24" over "99", "$1" over "299". */
function hasLooseCents(text: string, { raw, from, to, before }: WrittenNumber): boolean {
  if (!before && /^\d{2}$/.test(raw) && /\d[\n \u00a0]$/.test(text.slice(Math.max(0, from - 2), from))) return true;
  if (/[.,]\d{1,2}$/.test(raw)) return false;
  // On a line of its own, "99 reviews" is a statement and no cents.
  return /^(?:\p{No}|(?:[ \u00a0]\d|\n(?!\d+[ \u00a0]?\p{L})\d{1,2})\d(?![\d.,\p{L}]))/u.test(text.slice(to, to + 6));
}

export function readAmounts(text: string): WrittenAmount[] {
  const numbers = [...text.matchAll(NUMBER)].map(({ 0: raw, index: from }): WrittenNumber => {
    const to = from + raw.length;
    const before = MARK_BEFORE.exec(text.slice(Math.max(0, from - 8), from)) ?? undefined;
    return { raw, from, to, before, after: MARK_AFTER.exec(text.slice(to, to + 18)) ?? undefined };
  });
  return numbers.flatMap((number, index) => {
    const { raw, from, to, before, after } = number;
    if (!before && !after) return [];
    const word = (after?.groups?.word ?? before?.groups?.word)?.toLowerCase().replace(/(?<=dollar|euro|cent)s$/, "");
    const symbol = before?.groups?.other ?? before?.groups?.symbol ?? after?.groups?.symbol;
    const currency =
      before?.groups?.code ??
      after?.groups?.code ??
      (before?.groups?.dollar && DOLLARS[before.groups.dollar]) ??
      (symbol && (SYMBOLS[symbol] ?? symbol)) ??
      WORDS[word!] ??
      word!;
    const other = numbers[before ? index + 1 : index - 1];
    const range = other && (before ? readRange(text, number, other) : readRange(text, other, number));
    // Short letters that touch the digits belong to the amount: "$24.99mo".
    const unit = after?.[0] ?? /^\p{Ll}{1,3}(?![\p{L}\d])/u.exec(text.slice(to, to + 4))?.[0] ?? "";
    const valueOf = (digits: string) => readNumber(digits) / (word === "cent" && !symbol ? 100 : 1);
    const amount: WrittenAmount = {
      value: hasLooseCents(text, number) ? Number.NaN : valueOf(raw),
      currency,
      start: before ? from - before[0].length : from,
      end: to + unit.length,
      vague: /\p{L}$/u.test(raw) || (!after && !!unit) || range === "unclear",
    };
    if (!other || range !== "range") return [amount];
    const end: WrittenAmount = {
      value: valueOf(other.raw),
      currency,
      start: other.from,
      end: other.to,
      vague: /\p{L}$/u.test(other.raw),
    };
    return before ? [amount, end] : [end, amount];
  });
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
/** Labels of other amounts that a shop shows beside the price of the same item. */
const REFERENCE =
  "was|were|list|msrp|rrp|srp|uvp|original|originally|before|compared? (?:at|to|with)|(?:you )?saved?|savings?|(?:sub)?total|tax(?:es)?";
const OTHER_BEFORE = `${REFERENCE}|discount|on|over|above|under|below|minimum|min|spend|at least|up to|from|starting(?: at)?|as low as|bid|deposit|earn|trade[- ]in|credit|coupon|value|worth|vat|orders? of|payments? of|instal?lments? of|\\d+ ?x`;
const labelBefore = (words: string, unless = "") =>
  new RegExp(`${unless}(?<![\\p{L}\\d])(?:${words})(?: price)?(?: (?:was|is|of))?\\s*[:=(+]*\\s*$`, "u");
const SHIPPING_BEFORE = labelBefore(SHIPPING, "(?<!free )");
const FEE_BEFORE = labelBefore(FEE);
const OTHER_LABEL_BEFORE = labelBefore(OTHER_BEFORE);
const LIMITED_BEFORE = labelBefore("members?(?:hip)?|\\d+(?:\\+| or more)");
const USUAL = "regular|reg\\.?|usual|normal";
const USUAL_BEFORE = labelBefore(USUAL);
const CURRENT = "sale|now|current|our|special|deal";
const CURRENT_BEFORE = labelBefore(CURRENT);
const SHIPPING_AFTER = new RegExp(
  `^\\s*(?:(?:flat[- ]rate|standard|economy|for|of) )?${SHIPPING}(?![\\p{L}\\d]|\\s*:)`,
  "u",
);
const FEE_AFTER = new RegExp(`^\\s*(?:\\p{L}+ )?${FEE}(?![\\p{L}\\d]|\\s*:)`, "u");
const OTHER_AFTER =
  /^(?:\+(?!\s*(?:\d|free))|\s*(?:\/|(?:off|discount|savings?|saved|back|credit|coupon|value|msrp|rrp|bid|deposit|tax|vat|(?:sub)?total|or more|and (?:up|over|above|more)|minimum|a month|monthly|weekly|each month|mo|x \d+)(?![\p{L}\d])(?!\s*:)|per ))/u;
const UNIT_LINE = /^(?:off|\/ ?\p{L}+|(?:per|a) \p{L}+|monthly)$/iu;
const LABEL_LINE = new RegExp(`^(?:price|${SHIPPING}|(?:\\p{L}+ )?${FEE}|tax|(?:sub)?total)$`, "iu");

const SPEED = "(?:standard|economy|express|ground|(?:\\d+|next|same|two)(?: ?[-–] ?\\d+)?[- ]day)";
/** The plain ways to say that shipping is free. "Contact-free delivery" and "free local delivery" are none of them. */
const FREE_RATE = new RegExp(
  `(?<![\\p{L}\\d-])(?:(?:(?:[+&]|and|plus|with) ?)?free (?:${SPEED} )*(?:shipping|delivery|postage)(?: (?:and|&) (?:handling|returns))*(?![\\p{L}\\d-])` +
    `|ships (?:for )?free(?![\\p{L}\\d-])` +
    `|(?:shipping|delivery|postage)[\\s:]+free(?=\\s*(?:$|[^\\s\\p{L}\\d-])|[^\\S\\n]*\\n))`,
  "giu",
);
/** When it arrives. */
const ARRIVAL =
  /^(?:,?\s*(?:(?:arrives|by|on|in)\s+)*(?:today|tomorrow|overnight|(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?|(?:jan|feb|mar|apr|may|june?|july?|aug|sept?|oct|nov|dec)\p{L}* \d{1,2}|\d{1,2}\+?(?: ?[-–] ?\d{1,2})? (?:business )?days?)(?![\p{L}\d]))+/u;

type Role = "price" | "usual" | "limited" | "shipping" | "fees" | "other";

/** The rest of an amount's line, and the words alone on the line under it. */
function linesAfter(text: string, amounts: readonly WrittenAmount[], index: number): [string, string] {
  const { end } = amounts[index]!;
  const next = amounts[index + 1]?.start;
  const [line = "", below, rest] = text.slice(end, next ?? end + LABEL_REACH).split("\n", 3);
  // A plus sign or a label on the same line as the next amount belongs to that one.
  if (below === undefined) return [next === undefined ? line : line.replace(/\+\s*$/, ""), ""];
  return [line, !line.trim() && (next === undefined || rest !== undefined) ? below.trim() : ""];
}

/** The words behind an amount that may name it. "Shipping" between two amounts mostly names the lower one. */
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
  if (LIMITED_BEFORE.test(before)) return "limited";
  return USUAL_BEFORE.test(before) ? "usual" : "price";
}

/** Words that make an amount depend on something, wherever they stand near it. */
const CONDITION =
  /(?<![\p{L}\d])(?:if|unless|eligible|qualif\p{L}*|minimum|over|spend|prime|members?\p{L}*|subscri\p{L}*|customers|coupons?|promo\p{L}*|estimate\p{L}*|starting|calculated|checkout|exclu(?:des?|sions?)|exceptions?|restrictions?|appl(?:y|ie[sd])|selected|conditional|expired|ended|(?<!(?:product|item|style|model) )codes?|orders?|(?:sign|log) ?in|only(?=\s*(?:\n|$)))(?![\p{L}\d])/u;
export const isConditional = (words: string) => CONDITION.test(words.toLowerCase());

/** Statements of their own. What follows one of them on its line is not about the amount before it. */
const STATEMENT =
  "(?:only )?\\d+ left|in[- ]stock|out of stock|sold[- ]out|pre-?order|add to (?:cart|bag|basket)|buy (?:it )?now|(?:(?:[+&]|and) )?free returns";
/** Harmless beside the amount itself. On another line, "Students only" limits it. */
const ONLY = "only(?= ?[\\p{Sc}\\d])|(?<=[\\p{Sc}\\d] ?)only";
// Shops in the EU have to write about tax and postage beside each price.
const TAX = "(?:\\d{1,2} ?% )?(?:(?:sales )?tax(?:es)?|vat|gst|mwst|btw|iva|tva)";
const POSTAGE = "(?:shipping|delivery|postage|versand(?:kosten)?)";
const WITHOUT = "excl?|ex|excluding|plus|zzgl";
/** "Plus shipping" says nothing about a price, but "plus shipping: $4.99" names the next amount. */
const NO_AMOUNT = "(?![\\p{L}\\d]|\\s*[:=(]?\\s*[\\p{Sc}\\d])";
// No list of conditions is complete, so these are the only words that may stand beside an amount without naming it.
const HARMLESS_WORDS = new RegExp(
  `(?<![\\p{L}\\d]|\\d[.,])(?:(?<statement>${STATEMENT})|${ONLY}|each|ea\\.?|per item|(?:brand )?new|on sale)(?![\\p{L}\\d])` +
    `|(?<![\\p{L}\\d])(?:(?:incl?|inkl|including|${WITHOUT})\\.? ${TAX}|(?:${WITHOUT})\\.? ${POSTAGE}|${TAX} inclu\\p{L}*|ttc)${NO_AMOUNT}` +
    `|\\+ ?(?:${TAX}|${POSTAGE})${NO_AMOUNT}|\\/ ?ea(?:ch)?(?![\\p{L}\\d])|[-–−]\\d+ ?%`,
  "giu",
);

/** A name as the page may write it: with other spaces, dashes or apostrophes, or its digits in two elements. */
const asWritten = (name: string) =>
  name
    .trim()
    .replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")
    .replace(/\s+/g, "\\s+")
    .replace(/[-–—]/g, "[-–—]")
    .replace(/['’]/g, "['’]")
    .replace(/\d(?=\d)/g, "$&\\u2063?");

/** Words that go on with the line above them, although "For teachers" may start with a capital letter. */
const GOES_ON =
  /^(?:to|with(?:in|out)?|when|while|in|on(?! sale)|at|for|per|until|after|or|and|not|only(?! ?[\p{Sc}\d]|\s*$)|outside|above|except|excluding)(?![\p{L}\d])/iu;
/** A line that is the answer to the label above it, as in "Free shipping" over "No". */
const DENIAL = /^(?:(?:no|none|never|false|n\/a|unavailable|limited)[^\p{L}\d]*$|[✗✘✕✖×❌])/iu;

/**
 * The page's text, each character at its place, but with one statement a line and dots for the words that say nothing.
 * A new line that goes on with the statement over it, by its first word, in small letters or in brackets, follows "\v".
 */
function crossOut(page: string, names: readonly string[]): string {
  const dots = (words: string) => words.replace(/[^\n]/g, "·");
  const text = page.replace(/\n\s*(?=(\S.*)|$)/g, (gap, line = "") =>
    GOES_ON.test(line) || DENIAL.test(line) || /^(?:[\p{Ll}/*†‡]|\((?!\d))/u.test(line)
      ? gap.replaceAll("\n", "\v")
      : gap,
  );
  const unnamed = names.reduce((rest, name) => {
    const written = `(?<![\\p{L}\\d])(?:(?:sold )?(?:at|by|from) )?${asWritten(name)}(?![\\p{L}\\d])`;
    return rest.replace(new RegExp(written, "giu"), dots);
  }, text);
  return unnamed.replace(HARMLESS_WORDS, (words, statement?: string) =>
    statement ? "\n" + "|".repeat(words.length - 1) : dots(words),
  );
}

const PRICE_LABEL = `(?:(?:the|item|${CURRENT}|${USUAL}) )?price(?: (?:is|was|of))?|${CURRENT}|${USUAL}|(?:now )?only`;
const RATE_LABEL = `(?:(?:standard|flat[- ]rate|economy) )?${SHIPPING}|(?:(?:service|handling|processing) )?${FEE}`;
const named = (labels: string) => new RegExp(`(?<![\\p{L}\\d])(?:${labels})[\\s·:=(!]*$`, "u");
const PRICE_NAMED = named(PRICE_LABEL);
const RATE_NAMED = named(RATE_LABEL);
const NEXT_NAMED = named(
  `${PRICE_LABEL}|${RATE_LABEL}|(?:${REFERENCE})(?: price)?(?: (?:was|is|of))?|approx(?:imately|\\.)?`,
);
const RATE_AFTER = new RegExp(`^\\s*(?:for |of )?(?:${RATE_LABEL})(?![\\p{L}\\d]|\\s*:)`, "u");
const UNIT_AFTER = /^\s*(?:\/|per |a )\s*\p{L}+/u;

const MARKS = "[\\s\\p{Cf}·•|,.;:!()[\\]\"“”'’®™©–—-]*";
const NOTHING = new RegExp(`^${MARKS}$`, "u");
const LINK = new RegExp(`^${MARKS}(?:(?:[+&]|and|plus)\\s*)?$`, "u");
const ALTERNATIVE = new RegExp(`^${MARKS}or (?!less|more)`, "u");
/** The end of a line that waits for the amount under it. */
const LEADS_ON = /(?<![\p{L}\d])(?:price(?![\p{L}\d]).*|for|at|of|to|pay|approx\.?)$|[:+~≈/]$/u;
const ON_DELIVERY = /shipping|delivery|postage|ships|shipped|returns/;

const isWritten = (line: string) => /[^\s·|]/.test(line);

/** The line above an amount, unless it goes with the amount over it. */
function lineAbove(page: string, amounts: readonly WrittenAmount[], index: number): string {
  const lines = page.slice(amounts[index - 1]?.end ?? 0, amounts[index]!.start).split("\n");
  const line = lines.slice(0, -1).filter(isWritten).at(-1)?.trim() ?? "";
  const words = index ? wordsAfter(page, amounts, index - 1) : "";
  // "Approx." on a line between two amounts may belong to either.
  const isTaken = !words.includes("\v") || roleAfter(words) || ALTERNATIVE.test(words);
  return isTaken && line.toLowerCase() === words.trim() ? "" : line;
}

/** Whether a line waits for the amount under it: a label, an open sign, "For teachers" or words in small letters. */
function leadsOn(line: string, isPrice: boolean): boolean {
  const words = line.slice(line.lastIndexOf("\v") + 1).trim();
  if (GOES_ON.test(words) || DENIAL.test(words)) return true;
  if (/\p{Ll}/u.test(words) && !/[\p{Lu}\d]/u.test(words)) return true;
  const label = line.toLowerCase();
  return LEADS_ON.test(label) || (!isPrice && (RATE_NAMED.test(label) || OTHER_LABEL_BEFORE.test(label)));
}

/** Whether the line above or below a price says that it depends on something. */
function hasConditionNearby(page: string, amounts: readonly WrittenAmount[], first: number, last: number): boolean {
  const next = amounts[last + 1];
  const lines = page.slice(amounts[last]!.end, next?.start).split("\n").slice(1);
  const below = (next ? lines.slice(0, -1) : lines).filter(isWritten);
  // "Members" between two amounts is the label of the lower one.
  const isTaken = next && below.length === 1 && /limited|other/.test(amountRole(page, amounts, last + 1));
  const under = (!isTaken && below[0]?.toLowerCase()) || "";
  return [lineAbove(page, amounts, first).toLowerCase(), under].some((line) => {
    if (NOTHING.test(line.replace(PRICE_NAMED, ""))) return false;
    return /(?<![\p{L}\d])price(?![\p{L}\d])/u.test(line) || (isConditional(line) && !ON_DELIVERY.test(line));
  });
}

/**
 * Whether the amounts from `first` to `last`, one or a range, share their line only with words that name them or their
 * neighbours. Any other word, in whatever language, may say that not everyone pays them.
 */
function standsAlone(
  page: string,
  amounts: readonly WrittenAmount[],
  [first, last]: readonly [number, number],
  isPrice: boolean,
): boolean {
  const next = amounts[last + 1];
  const gap = page.slice(amounts[first - 1]?.end ?? 0, amounts[first]!.start);
  let before = gap.slice(gap.lastIndexOf("\n") + 1).toLowerCase();
  if (first && before.length === gap.length) before = before.replace(RATE_AFTER, "").replace(UNIT_AFTER, "");
  const above = lineAbove(page, amounts, first);
  if (NOTHING.test(before) && leadsOn(above, isPrice)) before = above.toLowerCase();
  before = before.replace(isPrice ? PRICE_NAMED : RATE_NAMED, "");
  if (!(isPrice ? NOTHING : LINK).test(before) || /(?:^|\s)[-–−]$/.test(before)) return false;
  if (isPrice && hasConditionNearby(page, amounts, first, last)) return false;

  const [line = "", ...lines] = page.slice(amounts[last]!.end, next?.start).split("\n");
  const after = line.toLowerCase();
  if (isPrice && ALTERNATIVE.test(after)) return true;
  const words = isPrice ? after : after.replace(RATE_AFTER, "").replace(ARRIVAL, "");
  return next && !lines.some(isWritten) ? LINK.test(words.replace(NEXT_NAMED, "")) : NOTHING.test(words);
}

export interface PageCosts {
  /** Every amount that could be the price now, NaN for an unclear one. With several, the passage leaves it open. */
  prices: ReadonlySet<number>;
  shipping: ReadonlySet<number>;
  fees: ReadonlySet<number>;
  /** How the page marks the price: an ISO code where it names one, else its symbol. */
  currency: string;
}

interface PageAmount extends WrittenAmount {
  /** "Free shipping" counts as an amount of zero with its own label. */
  isFree?: boolean;
}

/** Where the second one ends when two amounts are the same digits with nothing in between. */
function endOfRepeat(text: string, first: WrittenAmount, second: WrittenAmount): number | undefined {
  if (!sameCurrency(first.currency, second.currency) || text.slice(first.end, second.start).trim()) return;
  const digits = text.slice(first.start, first.end).replace(/\D/g, "").split("");
  const again = new RegExp(`^\\D*${digits.join("[\\s.,\\u2063]*")}(?![.,\\u2063]?\\d)`, "u");
  const length = again.exec(text.slice(second.start))?.[0].length;
  return length && Math.max(second.end, second.start + length);
}

/**
 * The amounts of a page text. A bare "$" is the one dollar that the text names. Shops write a price twice, for the eye
 * and for screen readers, as "$24.99" beside "$2499" or "$24" over "99". That is one amount with one label.
 */
function pageAmounts(text: string): PageAmount[] {
  const codes = new Set(text.match(/(?<![\p{L}\d])[A-Z]{3}(?![\p{L}\d])/gu)?.filter((code) => DOLLAR_CODES.has(code)));
  const dollar = codes.size === 1 ? [...codes][0]! : "$";
  const amounts: PageAmount[] = [];
  let last: WrittenAmount | undefined;
  for (const written of readAmounts(text)) {
    const amount = written.currency === "$" ? { ...written, currency: dollar } : written;
    const end = last && endOfRepeat(text, last, amount);
    const first = end && amounts.pop();
    last = end ? { ...amount, end } : amount;
    if (!first) {
      amounts.push(amount);
      continue;
    }
    // Where its cents stand apart, the second one has no value of its own.
    const isExact = end === amount.end && (Number.isNaN(first.value) || amount.value < first.value);
    amounts.push({
      value: isExact ? amount.value : first.value,
      currency: first.currency.length === 3 ? first.currency : amount.currency,
      start: first.start,
      end,
      vague: first.vague || amount.vague,
    });
  }
  return amounts;
}

/**
 * Sorts the amounts of one page passage. Old prices, savings, instalments, thresholds and member prices are never the
 * price. `names` are the listing's own names, which say nothing about an amount beside them.
 */
export function pageCosts(text: string, claimed: string, names: readonly string[] = []): PageCosts {
  const page = crossOut(text, names);
  const free = [...page.matchAll(FREE_RATE)].map(
    ({ 0: words, index: start }): PageAmount => ({
      value: 0,
      currency: claimed,
      start,
      end: start + words.length,
      vague: false,
      isFree: true,
    }),
  );
  const amounts = [...pageAmounts(text), ...free].sort((a, b) => a.start - b.start);
  const sets = {
    price: new Set<number>(),
    usual: new Set<number>(),
    shipping: new Set<number>(),
    fees: new Set<number>(),
  };
  let currency = "";
  let current = false;
  let role: Role = "other";
  // "Shipping $5.00 to $9.00": the second end of a range means the same as the first.
  const joinsNext = (index: number) => {
    const [low, high] = [amounts[index], amounts[index + 1]];
    if (!low || !high || low.isFree || high.isFree) return false;
    return /^\s*(?:[-–—/]|to|or|and)\s*$/i.test(text.slice(low.end, high.start));
  };
  for (const [index, amount] of amounts.entries()) {
    if (amount.isFree) role = "shipping";
    else if (!joinsNext(index - 1)) role = amountRole(page, amounts, index);
    if (!sameCurrency(amount.currency, claimed)) continue;
    if (role === "other" || role === "limited") continue;
    const isPrice = role === "price" || role === "usual";
    let [first, last] = [index, index];
    while (joinsNext(first - 1)) first--;
    while (joinsNext(last)) last++;
    const isClear = !amount.vague && standsAlone(page, amounts, [first, last], isPrice);
    sets[role].add(isClear ? amount.value : Number.NaN);
    if (isPrice) currency = currency.length === 3 ? currency : amount.currency;
    current ||= role === "price" && CURRENT_BEFORE.test(page.slice(0, amount.start).toLowerCase().trimEnd());
  }
  return {
    // Without a "sale" or "now" beside it, the regular price may still be the one to pay.
    prices: current ? sets.price : new Set([...sets.price, ...sets.usual]),
    shipping: sets.shipping,
    fees: sets.fees,
    currency,
  };
}

/** Whether the page's main price is the one plain price in its lines. Nobody claims that it is the item price. */
export function isOnlyPrice(price: string, lines: string): boolean {
  const [amount] = readAmounts(price);
  if (!amount) return false;
  const { prices, currency } = pageCosts(lines, amount.currency);
  return prices.size === 1 && prices.has(amount.value) && currency === amount.currency;
}
