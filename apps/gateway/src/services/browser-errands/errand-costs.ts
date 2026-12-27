import type { BrowserResearch, ChatCompletionMessage, ChatToolRunRecord } from "@goatcitadel/contracts";
import { z } from "zod";
import { formatAmount, readAmounts, readNumbers } from "./errand-amounts.js";
import { RESEARCH_CONTINUATION } from "./errand-constants.js";
import { asShown, FREE_SHIPPING, hostOf, markUnconfirmed, readCode, subtotalOf } from "./errand-cost-marks.js";
import { fold } from "./errand-notebook.js";

const TITLE = "Listing costs";
const CLOSING =
  "The pages showed these amounts when they were checked. Other prices and shipping costs in this answer are not confirmed. Tax, delivered totals and costs not listed here are unknown.";
const NOTHING_CONFIRMED =
  "No price was confirmed on a page. Item prices, shipping, fees, tax and delivered totals are unknown.";

export const LISTING_COST_INSTRUCTION =
  `GoatCitadel adds a section called ${TITLE} after your answer, with the item price, shipping and fees that were saved from each page. ` +
  "Do not write that section yourself and do not repeat those amounts. Mention an amount only when it was not saved, and call it not confirmed. " +
  "Do not add up costs, do not call a listing the cheapest unless the saved amounts show it, and never assume free shipping. " +
  "Still give product links, sellers, availability and anything else you found.";

const SHOP = "(?:sellers?|stores?|shops?|retailers?|listings?)";
/** Somewhere to buy: "at these two stores". "Open a coffee shop" and "how retailers set prices" name no such place. */
const WHERE_SOLD = new RegExp(
  `\\b(?:(?:from|at|on|across|between|which|this|these|cheapest) (?:\\S+ ){0,2}${SHOP}|(?:this|these) (?:\\S+ )?products?)\\b`,
  "i",
);

/**
 * Whether a request is about what listings cost. An offer that an errand saves is listed whatever the request says, so
 * in doubt the answer is no: stocks, bank offers, item counts and rates are asked for in the same words.
 */
export function needsListingCosts(request: string): boolean {
  const has = (words: RegExp) => words.test(request);
  const price = has(/\b(?:prices?|pricing|costs?|cheapest|how much (?:is|are|do|does|for))\b/i);
  if (has(/\b(?:shipping|postage|delivered (?:price|cost|total)s?|(?:including|incl\.?|plus) delivery)\b/i))
    return price || has(/\b(?:free|fees?|tax(?:es)?|totals?|rates?)\b/i);
  if (!price || has(/\b(?:plans?|subscriptions?|saas|per month|monthly)\b/i)) return false;
  if (has(/\bcheapest\b/i) && has(/\bbuy\b/i)) return !has(/\b(?:stocks?|shares?|crypto\w*)\b/i);
  return has(WHERE_SOLD) || (has(/\bcompare\b/i) && has(new RegExp(`\\b${SHOP}\\b`, "i")));
}

// Every cost comes from one saved row, never from the model's text.
const amount = z.number().nonnegative().max(1_000_000).multipleOf(0.01);
const label = z
  .string()
  .min(1)
  .max(96)
  .regex(/^[\p{L}\d $€£.,()'’&+/:–—™®·•-]+$/u);
const pricedFinding = z.object({
  source: z.string().regex(/^[a-z0-9.-]{1,120}$/i),
  subject: label,
  condition: label.optional(),
  seller: label.optional(),
  currency: z.enum(["USD", "EUR", "GBP", "CAD", "AUD", "$"]),
  price: amount,
  shipping: amount.optional(),
  fees: amount.optional(),
  stock: z.enum(["available", "unavailable"]).optional(),
  conflict: z.boolean().optional(),
});
type PricedRow = z.infer<typeof pricedFinding>;

/** A product heading may advertise a promotion. The list repeats the name, never the promise. */
function nameOnly(text: string): string {
  const withoutAmounts = readAmounts(text).reduceRight((rest, a) => rest.slice(0, a.start) + rest.slice(a.end), text);
  return withoutAmounts
    .replace(FREE_SHIPPING, "")
    .replace(/\(\s*\)/g, "")
    .replace(/\bwww\./gi, "")
    .replace(/\s+/g, " ")
    .replace(/^[\s,:·•+–—-]+|[\s,:·•+–—-]+$/g, "");
}

function costLine(row: PricedRow): string {
  const host = hostOf(row);
  const name = [row.subject, row.condition ?? ""].map(nameOnly).filter(Boolean).join(", ");
  const seller = nameOnly(row.seller ?? "");
  const where = seller && fold(seller) !== fold(host) ? `${seller} (${host})` : host;
  const start = `- ${[name, where].filter(Boolean).join(" · ")}: `;
  if (row.conflict) return start + "the pages showed conflicting information, so these costs are not confirmed.";
  const money = (value: number) => formatAmount(value, row.currency);
  const costs = [
    `item ${money(row.price)}`,
    row.shipping === undefined
      ? "shipping unknown"
      : row.shipping
        ? `shipping ${money(row.shipping)}`
        : "free shipping",
    ...(row.fees === undefined ? [] : [`fees ${money(row.fees)}`]),
  ];
  const subtotal = subtotalOf(row);
  const unavailable = row.stock === "unavailable";
  return [
    `${start}${costs.join(", ")}.`,
    ...(subtotal === undefined || unavailable ? [] : [`Subtotal ${money(subtotal)}.`]),
    ...(unavailable ? ["Listed as unavailable."] : []),
  ].join(" ");
}

const readRows = (findings: readonly unknown[]) =>
  findings.flatMap((finding) => {
    const row = pricedFinding.safeParse(finding);
    return row.success ? [row.data] : [];
  });

/** Whether Chat shows a line as the section's title: as a heading, a quote, a link or with invisible characters. */
const isTitle = (line: string) =>
  /^[^\p{L}]*listing\s+costs[^\p{L}]*$/iu.test(
    asShown(line)
      .text.normalize("NFKC")
      .replace(/\[([^[\]]*)\]\([^()]*\)/g, "$1"),
  );

/**
 * Adds what the pages showed to an answer about listings and marks every other cost in it. `known` is text whose
 * amounts need no page, such as the budget in the request.
 */
export function listingCostAnswer(answer: string, findings: readonly unknown[], known = ""): string {
  const rows = readRows(findings);
  const costs = [...new Set(rows.map(costLine))];
  const own = new Set([...costs, CLOSING, NOTHING_CONFIRMED]);
  // Only the Gateway writes this section. A copy of it, or a page's imitation, loses its title.
  const lines = answer
    .replace(/\\u([\da-f]{4})/gi, (_, code: string) => String.fromCharCode(Number.parseInt(code, 16)))
    .split(/\r\n|[\r\n]/)
    .filter((line) => !isTitle(line) && !own.has(line.trim()));
  const words = markUnconfirmed(lines, rows, readNumbers(known))
    // An open code block would swallow the section.
    .concat(readCode(lines).open)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const section = costs.length ? [TITLE, ...costs, "", CLOSING] : [TITLE, "", NOTHING_CONFIRMED];
  return [words, section.join("\n")].filter(Boolean).join("\n\n");
}

/** A price saved with its seller. The model records one only when it compares listings. */
export const hasSavedOffer = (findings: readonly unknown[]) => readRows(findings).some((row) => row.seller);

const listingKey = (row: PricedRow) => fold([row.source, row.subject, row.seller ?? "", row.condition ?? ""].join("|"));

/** What this turn's finished errands saved, for an answer that needs the costs listed. */
export function chatListingFindings(runs: readonly ChatToolRunRecord[], request: string): PricedRow[] | undefined {
  const found = runs.flatMap((run) => {
    if (run.toolName !== "browser.errand" || run.status !== "executed") return [];
    const research = run.result?.research as Partial<BrowserResearch> | undefined;
    if (research?.version !== 1 || !Array.isArray(research.findings)) return [];
    const goal = typeof run.args?.goal === "string" ? run.args.goal : "";
    const rows = readRows(research.findings);
    // One that was finished early counts too, if it saved a price or gave its own answer the section.
    const looked =
      rows.length > 0 ||
      ["done", "step_limit", "time_limit"].includes(String(run.result?.outcome)) ||
      String(run.result?.summary).split("\n").includes(TITLE);
    const listed = hasSavedOffer(research.findings) || (looked && [goal, request].some(needsListingCosts));
    return listed ? [rows] : [];
  });
  if (!found.length) return undefined;
  return found.flatMap((rows, index) => {
    const later = new Set(found.slice(index + 1).flatMap((newer) => newer.map(listingKey)));
    return rows.filter((row) => !later.has(listingKey(row)));
  });
}

/** Tools that read the user's own files, attached context and memory. Any other may repeat a page or the model itself. */
const OWN_DATA =
  /^(?:fs\.read|file\.(?:read_range|find)|project\.files\.read|context\.(?:grep|query|read_range)|memory\.(?:read|search))$/;
const OWN_WORDS = new Set(["content", "lineText", "snippet", "text"]);

/** What such a tool read, without the hashes and line numbers around it or a memory that came from outside. */
function wordsRead(result: unknown): string[] {
  if (!result || typeof result !== "object") return [];
  const { attribution } = result as { attribution?: { trustLevel?: string } };
  if (attribution?.trustLevel?.includes("untrusted")) return [];
  return Object.entries(result).flatMap(([field, value]) =>
    typeof value !== "string" ? wordsRead(value) : OWN_WORDS.has(field) ? [value] : [],
  );
}

const LIMIT_BEFORE =
  /(?<![\p{L}\d])(?:up to|under|below|over|above|(?:less|more|cheaper) than|at (?:most|least)|max(?:imum)?|min(?:imum)?|within|budget|between(?: \S+ and)?)[.:]?(?: (?:of|is))?\s*$/iu;
const LIMIT_AFTER = /^ (?:or (?:less|under|below)|max(?:imum)?|budget|limit)(?![\p{L}\d])/iu;

/** The limits in an errand's goal, such as "up to $120". The model wrote it, so its other numbers may be guesses. */
export function limitsIn(goal: string): string {
  return readAmounts(goal)
    .filter(({ start, end }) => LIMIT_BEFORE.test(goal.slice(0, start)) || LIMIT_AFTER.test(goal.slice(end)))
    .map(({ start, end }) => goal.slice(start, end))
    .join("\n");
}

const ASKED_BEFORE = "\n\nResume context from answered blocking prompts:\n";

/** Chat puts the model's questions beside the user's answers. Only the answers are the user's own words. */
function userWords(text: string): string {
  const [request = "", ...asked] = text.split(ASKED_BEFORE);
  const answers = asked.join("\n").match(/^Answer: .*$/gm) ?? [];
  const typed = request.startsWith(RESEARCH_CONTINUATION) ? "" : request;
  return [typed, ...answers].join("\n").replace(/"question":"(?:[^"\\]|\\.)*"/g, "");
}

/** Text whose amounts need no page: what the user wrote and what their own files and memory say. */
export function knownAmountText(
  messages: readonly ChatCompletionMessage[],
  runs: readonly ChatToolRunRecord[],
): string {
  const written = messages
    .filter((message) => message.role === "user")
    .flatMap(({ content }) => (Array.isArray(content) ? content.map((part) => part.text) : [content]))
    .flatMap((text) => (typeof text === "string" ? [userWords(text)] : []));
  const read = runs.filter((run) => OWN_DATA.test(run.toolName)).flatMap((run) => wordsRead(run.result));
  return [...written, ...read].join("\n");
}
