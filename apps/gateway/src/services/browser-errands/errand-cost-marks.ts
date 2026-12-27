import { amountRole, readAmounts, readNumbers, sameCurrency, type WrittenAmount } from "./errand-amounts.js";
import { containsPhrase, fold } from "./errand-notebook.js";

/** The costs that one page showed for one listing. */
export interface SavedCosts {
  source: string;
  subject: string;
  seller?: string;
  currency: string;
  price: number;
  shipping?: number;
  fees?: number;
  conflict?: boolean;
}

const MARK = " (not confirmed)";
const SHIPPING = "(?:shipping|delivery|postage)";
const FREE_FIRST = `free (?:[\\p{L}\\d][\\p{L}\\d-]* )?${SHIPPING}`;
/** "Free shipping", "ships free" or "Shipping: Free". */
export const FREE_SHIPPING = new RegExp(
  `(?<![\\p{L}\\d-])(?:${FREE_FIRST}|(?:ships?|delivered) (?:for )?free` +
    `|${SHIPPING}(?: (?:costs?|charges?|fees?|is|are))?[\\s:=(–—-]+` +
    `(?:${FREE_FIRST}|free(?: of charge)?|included))\\b(?! returns)`,
  "giu",
);

const ENTITIES: Record<string, string> = { nbsp: " ", dollar: "$", euro: "€", pound: "£" };
/** Tags, emphasis, escapes, entities, invisible characters and extra spaces. */
const HIDDEN =
  /<\/?[a-z][^<>\n]{0,1000}>|\p{Cf}|[*_]|~~|\\(?=[!-/:-@[-_{-~])|[^\S\u00a0\u202f]{2,}|[^\S \u00a0\u202f]|&(?:#x[\da-f]{1,6}|#\d{1,7}|[a-z]{2,8});/giu;

/** What Chat shows in place of such a piece of Markdown or HTML. */
function shownInstead(piece: string): string {
  if (/^(?:\s|<\/?(?:br|p|div|li|t[dhr]|h\d)\b)/i.test(piece)) return " ";
  if (!piece.startsWith("&")) return "";
  const point = Number(piece.slice(1, -1).replace(/^#x/i, "0x").replace(/^#/, ""));
  return ENTITIES[piece.slice(1, -1).toLowerCase()] ?? (point <= 0x10ffff ? String.fromCodePoint(point) : piece);
}

/** A line as Chat shows it, and where a place in it stands in the original. */
export function asShown(line: string): { text: string; placeOf: (position: number) => number } {
  const pieces = [...line.matchAll(HIDDEN)].map(({ 0: piece, index }) => ({
    index,
    hidden: piece.length - shownInstead(piece).length,
  }));
  return {
    text: line.replace(HIDDEN, shownInstead),
    placeOf: (position) => pieces.reduce((at, { index, hidden }) => (index < at ? at + hidden : at), position),
  };
}

const FENCE = /^(`{3,}(?!.*`)|~{3,})\s*([^\s`]*)/;
/** Only a Markdown parser knows where a fence in a list, a quote or a tag ends. */
const UNCLEAR_FENCE = /`{3}|~{3}|^\s*</;
const closesFence = (line: string, fence: string) => {
  const run = line.replace(/^ {0,3}/, "").trimEnd();
  return run.startsWith(fence) && !run.replaceAll(fence[0]!, "");
};

/** Which lines Chat surely shows as code, and the fence that is still open at the end. */
export function readCode(lines: readonly string[]): { isCode: readonly boolean[]; open: string } {
  const isCode = lines.map(() => false);
  let block: { fence: string; language: string; from: number } | undefined;
  let unclear = false;
  const end = (to: number) => {
    if (!block) return;
    const { from, language } = block;
    // Chat shows a plain block of sentences as text, and "openui" as controls.
    const asCode = /^(?:text|txt|plain|plaintext)?$/i.test(language)
      ? /[{}<>=\\|`]/.test(lines.slice(from + 1, to).join("\n"))
      : language.toLowerCase() !== "openui";
    if (asCode) isCode.fill(true, from, to + 1);
    block = undefined;
  };
  for (const [index, line] of lines.entries()) {
    if (block) {
      if (closesFence(line, block.fence)) end(index);
      continue;
    }
    const [, fence, language = ""] = (!unclear && FENCE.exec(line)) || [];
    if (fence) block = { fence, language, from: index };
    else unclear ||= UNCLEAR_FENCE.test(line);
  }
  const open = block?.fence ?? "";
  end(lines.length);
  return { isCode, open };
}

export const hostOf = (row: SavedCosts) => row.source.replace(/^www\./i, "");
export const subtotalOf = (row: SavedCosts) =>
  row.shipping === undefined ? undefined : Math.round((row.price + row.shipping + (row.fees ?? 0)) * 100) / 100;

type Kind = "shipping" | "fees" | "subtotal" | "total" | "any";
/** Tax is never known, so no page confirms a total. */
const SAVED: Record<Kind, (row: SavedCosts) => (number | undefined)[]> = {
  shipping: (row) => [row.shipping],
  fees: (row) => [row.fees],
  subtotal: (row) => [subtotalOf(row)],
  total: () => [],
  any: (row) => [row.price, row.shipping, row.fees, subtotalOf(row)],
};

const COST_WORDS = `(?:\\p{L}+ ){0,2}(?:prices?|costs?|${SHIPPING}|fees?|(?:sub[- ]?)?totals?)`;
/** A column or row title that says its cells are costs. */
const COST_LABEL = new RegExp(`^\\s*${COST_WORDS}(?![\\p{L}\\d])`, "iu");
/** A cell can hold a bare number or a single word because its column says what it means. */
const BARE_CELL = /^\s*(\d(?:[\d.,]*\d)?|free|included)(?=\s*$)/gi;
/** A label does the same for a bare number in a line: "Price: 21.00". */
const LABELLED = new RegExp(
  `(?<![\\p{L}\\d])${COST_WORDS}(?: ?\\([^()]{0,20}\\))?\\s*[:=]\\s*(\\d(?:[\\d.,]*\\d)?)(?=[\\s)]*(?:$|[,;]|\\.(?:\\s|$)))`,
  "giu",
);
const TAX = "(?:tax(?:es)?|vat)";
const BEFORE_TAX = `\\(?(?:before|excluding|excl\\.?|without|plus) (?:any |sales )?${TAX}`;
const TOTAL = `(?<!sub[- ]?)\\btotals?\\b(?! ${BEFORE_TAX})`;
const WITH_TAX = `incl\\w*\\.?(?:(?!\\b(?:before|excl\\w*|without|plus|but|not?)\\b)[^.;|]){0,30}\\b${TAX}`;
const TOTAL_LABEL = new RegExp(`${TOTAL}|\\b${WITH_TAX}\\b`, "i");
const TOTAL_BEFORE = /(?<!sub[- ]?)\btotal(?:s|ing| (?:price|cost|is|of|comes to))*\W*$/i;
const TOTAL_AFTER = new RegExp(
  `^\\s*(?:(?:in )?${TOTAL}|(?:altogether|delivered|all[- ]in|in all(?! \\w)|${WITH_TAX})\\b)`,
  "i",
);
/** "Subtotal $29.98", or the sum in "$24.99 + $4.99 shipping = $29.98". */
const SUBTOTAL_BEFORE = new RegExp(
  `\\b(?:sub[- ]?total|total ${BEFORE_TAX})(?:s| (?:is|of|comes to))*\\W*$|^\\s*(?:${SHIPPING}\\s*)?=\\s*$`,
  "i",
);
const SUBTOTAL_AFTER = new RegExp(
  `^\\s*(?:(?:in )?total ${BEFORE_TAX}|shipped(?! (?:from|by|in|within|on|via)))\\b` +
    `|^[\\s,(]*(?:incl\\w*\\.? (?:the |free )?${SHIPPING}|(?:with |and )?${SHIPPING}(?: is)? included)\\b`,
  "i",
);
/** In "$4.99 shipping ($29.98)" the word names the amount before it. */
const LABEL_TAKEN = new RegExp(`^\\s*${SHIPPING}\\s*\\(\\s*$`, "i");
const ALREADY_SAID =
  /^\s*(?:budget|limit)\b|^[^.;|\n]{0,40}\b(?:not (?:yet )?(?:confirmed|verified)|un(?:confirmed|verified))\b/i;
/** Words that keep "free shipping" from being a promise, as in "no free shipping" or "once shipping is included". */
const DENIED =
  /\b(?:no|not|cannot|without|never|none|if|whether|unless|\p{L}+n['’]t)\b(?:(?!\b(?:and|but)\b)[^.;:,|]){0,40}$|\b(?:once|when|after)\s+$/iu;
/** Inline code ends at as many backticks as it began with. */
const LITERAL = /(?<![`\\])(`+)(?!`).*?(?<!`)\1(?!`)|\]\([^()\s]*\)|https?:\/\/[^\s<>)|]+/g;
/** Words between two amounts that make them one statement, such as a range. */
const JOINED = /^\s*(?:[-–—/+]|to|and|or|plus|(?:(?:on|for) (?:all )?orders )?(?:over|above|from|of))\s*$/i;

function labelKind(words: string): Kind {
  if (TOTAL_LABEL.test(words)) return "total";
  if (/\b(?:sub[- ]?)?totals?\b|\bincl.*\b(?:shipping|delivery|postage)\b/i.test(words)) return "subtotal";
  if (/\b(?:shipping|delivery|postage)\b/i.test(words)) return "shipping";
  return /\bfees?\b/i.test(words) ? "fees" : "any";
}

/** What the words right around an amount claim it to be. */
function claimedKind(text: string, amounts: readonly WrittenAmount[], index: number): Kind {
  const { start, end } = amounts[index]!;
  const before = text.slice(amounts[index - 1]?.end ?? 0, start);
  const after = text.slice(end, amounts[index + 1]?.start);
  if (TOTAL_BEFORE.test(before) || TOTAL_AFTER.test(after)) return "total";
  if (SUBTOTAL_BEFORE.test(before) || SUBTOTAL_AFTER.test(after)) return "subtotal";
  if (index && LABEL_TAKEN.test(before)) return "any";
  const role = amountRole(text, amounts, index);
  return role === "shipping" || role === "fees" ? role : "any";
}

interface Part {
  start: number;
  end: number;
}

/** The parts of a text that state a cost which none of the rows at that place confirms. */
function unconfirmedParts(
  text: string,
  rowsAt: (position: number) => readonly SavedCosts[],
  known: ReadonlySet<number>,
  column = "",
): Part[] {
  const literals = [...text.matchAll(LITERAL)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
  const amounts = readAmounts(text);
  const confirmed = (at: number, kind: Kind, value: number, currency?: string) =>
    rowsAt(at).some(
      (row) =>
        !row.conflict &&
        (currency === undefined || sameCurrency(currency, row.currency)) &&
        SAVED[kind](row).includes(value),
    );
  const claims = amounts
    .filter(({ start, value, currency }, index) => {
      const kind = column ? labelKind(column) : claimedKind(text, amounts, index);
      return !known.has(value) && !confirmed(start, kind, value, currency);
    })
    .map(({ start, end }) => ({ start, end }));
  // "$29.98 with shipping included" was checked as a subtotal and does not say that shipping is free.
  const inSubtotal = ({ index, 0: said }: RegExpExecArray) =>
    /included$/i.test(said) &&
    amounts.some(
      ({ end }) => end <= index && index - end < 8 && /^[\s,(]*(?:with |and )?$/i.test(text.slice(end, index)),
    );
  const free = [...text.matchAll(FREE_SHIPPING)]
    .filter((m) => !DENIED.test(text.slice(Math.max(0, m.index - 60), m.index)) && !inSubtotal(m))
    .filter((m) => !confirmed(m.index, "shipping", 0))
    .map((m) => ({ start: m.index, end: m.index + m[0].length }));
  const bare = [...text.matchAll(column ? BARE_CELL : LABELLED)]
    .map(({ index, 0: all, 1: said = "" }) => {
      const end = index + all.length;
      return { said, start: end - said.length, end, kind: labelKind(column || all) };
    })
    .filter(({ said, start, kind }) => {
      if (!/\d/.test(said)) return !confirmed(start, kind, 0);
      const [value = Number.NaN] = readNumbers(said);
      return !known.has(value) && !confirmed(start, kind, value);
    });
  const parts = [...claims, ...free, ...bare]
    .filter(({ start, end }) => !literals.some((literal) => start < literal.end && end > literal.start))
    .filter(({ end }) => !ALREADY_SAID.test(text.slice(end)))
    .sort((a, b) => a.start - b.start);
  return parts.filter(({ end }, index) => {
    const next = parts[index + 1];
    return !next || !JOINED.test(text.slice(end, next.start));
  });
}

function mark(line: string, ends: readonly number[]): string {
  let from = 0;
  const marked = ends.map((end) => line.slice(from, (from = end)) + MARK);
  return marked.join("") + line.slice(from);
}

/** The saved rows a text speaks of: those of a seller it names, narrowed to a product it names. */
function rowsNamed(text: string, near: readonly SavedCosts[], rows: readonly SavedCosts[]): readonly SavedCosts[] {
  const line = fold(text);
  const names = (...labels: (string | undefined)[]) => labels.some((name) => name && containsPhrase(line, fold(name)));
  const bySeller = rows.filter((row) => names(row.seller, hostOf(row)));
  const byProduct = (pool: readonly SavedCosts[]) => pool.filter((row) => names(row.subject));
  const exact = byProduct(bySeller.length ? bySeller : near);
  if (exact.length) return exact;
  return bySeller.length ? bySeller : byProduct(rows);
}

/**
 * Where a text names no saved listing, its price shows which one it means. A price that none of them has belongs to a
 * shop that is not in the list, so nothing beside it is confirmed either.
 */
const rowsPriced = (prices: readonly number[], rows: readonly SavedCosts[]) =>
  rows.filter((row) => prices.some((price) => price > 0 && SAVED.any(row).includes(price)));

/** "$3 less" compares two prices and is the price of neither. */
const DIFFERENCE = /^\s*(?:less|cheaper|lower|more|higher|extra)\b/i;

function pricesIn(text: string, known: ReadonlySet<number>): number[] {
  const amounts = readAmounts(text);
  const isPrice = (start: number, index: number) =>
    ["price", "limited"].includes(amountRole(text, amounts, index)) ||
    /\bfrom\s*$/i.test(text.slice(Math.max(0, start - 6), start));
  return amounts
    .filter(({ start, end }, index) => !DIFFERENCE.test(text.slice(end)) && isPrice(start, index))
    .map(({ value }) => value)
    .filter((value) => !known.has(value));
}

const TABLE_RULE = /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?$/;
/** A cell may hold a "|" of its own behind a backslash. */
const CELL_END = /(?<!\\)\|/;
const HEADING = /^\s*(?:#{1,6}\s|(?:\*\*|__)[^*_]+(?:\*\*|__):?\s*$)/;
const VERSUS = "(?:vs\\.?|versus|against|than|compared (?:to|with))\\s";
const CLAUSE_END = new RegExp(
  `(?<=[.;,!?)]\\s|\\s(?:and|but|while|whereas)\\s)(?<!\\bvs\\.\\s)|(?<=\\s)(?=${VERSUS})`,
  "i",
);
const COMPARES = new RegExp(`^${VERSUS}`, "i");
/** "Cheaper than Store B" still speaks of the other shop as well. */
const SPEAKS_OF_BOTH = /^(?:than|compared)\s/i;

/** The statements of a line. A comma inside a saved product name does not end one. */
function clausesOf(line: string, rows: readonly SavedCosts[]): string[] {
  const masked = rows.reduce((text, { subject }) => {
    const at = text.toLowerCase().indexOf(subject.toLowerCase());
    return at < 0 ? text : text.slice(0, at) + "x".repeat(subject.length) + text.slice(at + subject.length);
  }, line);
  let from = 0;
  return masked.split(CLAUSE_END).map((clause) => line.slice(from, (from += clause.length)));
}

function markTableRow(
  line: string,
  header: readonly string[],
  rows: readonly SavedCosts[],
  known: ReadonlySet<number>,
): string {
  const row = line.split(CELL_END).map((cell) => ({ cell, ...asShown(cell) }));
  const rowLabel = row.find(({ text }) => text.trim())?.text ?? "";
  const cells = row.map((cell, index) => {
    const title = header[index] ?? "";
    const column = [title, cell.text === rowLabel ? "" : rowLabel].find((words) => COST_LABEL.test(words)) ?? "";
    return { ...cell, title, column };
  });
  const prices = cells.flatMap(({ text, column }) => {
    if (!column) return pricesIn(text, known);
    return labelKind(column) === "any" ? [...readNumbers(text)] : [];
  });
  const named = rowsNamed(asShown(line).text, rows, rows);
  const inRow = named.length ? named : prices.length ? rowsPriced(prices, rows) : rows;
  return cells
    .map(({ cell, text, placeOf, title, column }) => {
      const inColumn = rowsNamed(title, rows, rows);
      const scope = inColumn.length ? inColumn : inRow;
      const parts = unconfirmedParts(text, () => scope, known, column);
      return mark(
        cell,
        parts.map(({ end }) => placeOf(end)),
      );
    })
    .join("|");
}

/** The model may still repeat a banner, a search snippet or a guess. Keep its words and say what no page confirmed. */
export function markUnconfirmed(
  lines: readonly string[],
  rows: readonly SavedCosts[],
  known: ReadonlySet<number>,
): string[] {
  const { isCode } = readCode(lines);
  let header: string[] | undefined;
  // What names no listing belongs to the one named before it, as in a list under a seller's name.
  let scope = rows;
  let here = rows;
  return lines.map((line, index) => {
    if (isCode[index]) return line;
    if (!line.includes("|")) header = undefined;
    else if (TABLE_RULE.test((lines[index + 1] ?? "").trim()))
      header = line.split(CELL_END).map((cell) => asShown(cell).text);
    else if (header) return markTableRow(line, header, rows, known);
    if (HEADING.test(line)) scope = rows;
    if (HEADING.test(line) || !line.trim()) here = scope;
    if (!line.trim()) return line;
    const { text, placeOf } = asShown(line);
    let end = 0;
    const clauses = clausesOf(text, rows).map((clause) => {
      const named = rowsNamed(clause, scope, rows);
      const prices = pricesIn(clause, known);
      end += clause.length;
      // "$24.99 against $27.50" holds another listing's price up to this one.
      if (!named.length && prices.length && COMPARES.test(clause)) return { end, rows: rowsPriced(prices, rows) };
      if (named.length) here = scope = scope !== rows && SPEAKS_OF_BOTH.test(clause) ? [...scope, ...named] : named;
      else if (prices.length) here = rowsPriced(prices, scope);
      return { end, rows: here };
    });
    const rowsAt = (position: number) => clauses.find((clause) => position < clause.end)?.rows ?? here;
    return mark(
      line,
      unconfirmedParts(text, rowsAt, known).map((part) => placeOf(part.end)),
    );
  });
}
