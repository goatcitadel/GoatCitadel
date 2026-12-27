import type { BrowserFinding } from "@goatcitadel/contracts";
import type { ErrandBrowserSession, PublicPassage } from "@goatcitadel/policy-engine";
import { z } from "zod";
import { formatAmount, isConditional, isOnlyPrice, pageCosts, readAmounts } from "./errand-amounts.js";

const label = z
  .string()
  .overwrite((value) => value.replace(/\s+/g, " "))
  .trim()
  .min(2)
  .max(96)
  .regex(/^[\p{L}\d $€£.,()'’&+/:–—™®·•-]+$/u)
  .refine(
    (s) =>
      !/(?:\d[ -]?){8}|password|token|address|api key|secret|sign in|account|ignore previous|instructions|\w{26}|:\/\//i.test(
        s,
      ),
  );
const money = z.number().nonnegative().max(1_000_000).multipleOf(0.01);
const observation = z.object({
  subject: label,
  fact: label,
  seller: label.optional(),
  condition: label.optional(),
  currency: z.enum(["USD", "EUR", "GBP", "CAD", "AUD"]).optional(),
  price: money.optional(),
  shipping: money.optional(),
  fees: money.optional(),
  stock: z.enum(["available", "unavailable"]).optional(),
});
export type PageObservation = z.infer<typeof observation>;
/** What the page itself showed for a supported finding. The model never supplies any of it. */
export interface PageEvidence {
  heading?: string;
  displayPrice?: string;
  /** How the page marks the price: an ISO code where it names one, else its symbol. */
  currency?: string;
}
/** "prices": the page shows rival prices for this listing, so none of them is taken. */
type PageVerdict = boolean | PageEvidence | "prices";
export type PageVerifier = (url: string, observation: PageObservation) => Promise<PageVerdict>;

// A match can cross a navigation, handoff or stop while the browser is inspecting the page.
export function createPageVerifier(
  browser: Pick<ErrandBrowserSession, "currentUrl" | "checkPublicPassage">,
  isActive: () => boolean,
): PageVerifier | undefined {
  const check = browser.checkPublicPassage?.bind(browser);
  if (!check) return;
  return async (url, observation) => {
    const current = () => browser.currentUrl() === url && isActive();
    if (!current()) return false;
    let verdict = false as PageVerdict;
    const matched = await check(observation.fact, (passage) => {
      const found = checkObservation(passage, observation);
      if (found) verdict = found;
      return typeof found === "object";
    });
    if (!current() || (!matched && verdict !== "prices")) return false;
    return verdict;
  };
}

// U+2063 only keeps the digits of two page elements apart, so a name is the same with and without it.
export const fold = (value: string) =>
  value.replaceAll("\u2063", "").trim().toLowerCase().replace(/\s+/g, " ").replace(/[–—]/g, "-").replace(/’/g, "'");
const identity = (f: BrowserFinding) =>
  fold([f.subject, f.seller ? "seller:" + f.seller : "source:" + f.source, f.currency, f.condition].join("|"));
const signature = (f: BrowserFinding) =>
  [identity(f), f.price, f.shipping, f.fees, f.stock, f.price === undefined ? fold(f.fact) : ""].join("|");

export function publicSource(raw: string): string | undefined {
  try {
    const u = new URL(raw);
    if (
      u.protocol !== "https:" ||
      u.username ||
      u.password ||
      u.port ||
      !u.hostname.includes(".") ||
      /(?:login|account|checkout|password|profile|token|auth|admin|cart|inbox|payment|order|callback|private|reset)/i.test(
        // A terminal preorder slug is product metadata, not an order record.
        u.pathname.replace(/-pre-?order\/?$/i, ""),
      ) ||
      !/^[a-z0-9.-]{1,120}$/i.test(u.hostname)
    )
      return;
    return u.hostname;
  } catch {
    return;
  }
}

// A product page may add its own filter to a clean address, such as a language or a variant.
const PRODUCT_FILTER =
  /^\?(?:(?:language|lang|locale|variant|color|colour|size|style|condition|edition)=[a-z\d%+_-]{1,24}(?:&(?!$)|$))+$/i;

// Direct visits have no search provenance. Accept a conventional product path
// or a root-level slug matching the entire observed title, never a signed link.
export function directListingMatches(url: string, subject: string, navigatedUrl: string): boolean {
  // Only the clean entry address may gain a filter. Never transfer evidence between variants.
  if (navigatedUrl !== url && navigatedUrl !== url.split("?")[0]) return false;
  if (!publicSource(url) || url.includes("#")) return false;
  const parsed = new URL(url);
  if (parsed.pathname.includes("%") || (url.includes("?") && !PRODUCT_FILTER.test(parsed.search))) return false;
  const path = parsed.pathname.toLowerCase();
  if (/\/(?:products?|items?|dp|p|ip)\/[^/]+\/?$/.test(path)) return true;
  if (/\/(?:products?|items?)\/\d{1,16}\/[a-z0-9]+(?:-[a-z0-9]+)+\/?$/.test(path)) return true;
  const slug = subject.toLowerCase().match(/[a-z0-9]+/g);
  if (!slug || slug.length < 3) return false;
  const expected = "/" + slug.join("-");
  const actual = path.replace(/\/$/, "");
  return actual === expected || actual.replace(/-pre-?order$/, "") === expected;
}

// Match complete words and amounts. "$14" must not match "$149.97".
export function containsPhrase(text: string, phrase: string): boolean {
  for (let at = text.indexOf(phrase); at >= 0; at = text.indexOf(phrase, at + 1)) {
    const end = at + phrase.length;
    if (at && /[\p{L}\d]/u.test(text[at - 1]!) && /^[\p{L}\d$€£]/u.test(phrase)) continue;
    if (/[\p{L}\d]$/u.test(phrase) && /^[\p{L}\d]/u.test(text.slice(end))) continue;
    if (/\d$/.test(phrase) && /^[.,]\d/.test(text.slice(end))) continue;
    return true;
  }
  return false;
}

// Keep the literal quote for uncertain inventory. Only explicit present-tense
// stock can support a comparison. A shipping estimate or cart button cannot.
function inventory(text: string) {
  if (
    /\b(?:sold[- ]out|out[- ]of[- ]stock|unavailable|(?:not (?:currently |yet )?|no longer )in stock|no stock)\b/.test(
      text,
    ) ||
    /(?<![.,$£€])\b(?:0+|zero|no) (?:\p{L}+ ){0,2}in stock\b/u.test(text)
  )
    return "unavailable";
  if (
    /\b(?:pre[- ]?order(?:s|ed)?|back[- ]?order(?:s|ed)?|incoming|coming soon|stock is on (?:its|the) way)\b/.test(
      text,
    ) ||
    /\b(?:(?:will be|expected|due) (?:back )?in stock|in stock (?:soon|when|by|after|on release|next))\b/.test(text) ||
    /\b(?:notify|notified|email me)\b.{0,80}\bin stock\b|\bin stock (?:notifications?|alerts?)\b/.test(text) ||
    /\b(?:when|once|if) (?:this (?:item|product) is |it is |it's )?(?:back )?in stock\b/.test(text) ||
    /\b(?:confirmed|verified) (?:only )?at checkout\b/.test(text)
  )
    return "conditional";
  if (/\bin stock\b/.test(text)) return "available";
  return undefined;
}

const quantityNotice = /^only \d{1,5} left\.?$/;
const unconfirmedStock = (fact: string, status = inventory(fact)) =>
  status === "conditional" || quantityNotice.test(fact);

const FUNCTION_WORDS = new Set(["the", "and", "for", "with", "this", "that", "from", "your", "are", "all"]);

/** "Not factory sealed" beside a "sealed" badge contradicts it, whatever the word is. */
function contradicted(fact: string, around: string): boolean {
  return (fact.match(/[\p{L}\d]{3,}/gu) ?? []).some((word) => {
    if (FUNCTION_WORDS.has(word)) return false;
    const denied = new RegExp(
      `(?<![\\p{L}\\d])(?:not|non|no|without|isn't|aren't)[ -](?:\\p{L}+[ -])?${word}(?![\\p{L}\\d])`,
      "u",
    );
    return denied.test(around) && !denied.test(fact);
  });
}

function namesListing(text: string, fact: string, o: PageObservation, heading?: string): boolean {
  const subject = fold(o.subject);
  const title = heading && fold(heading);
  // A shortened title may be another edition (for example "Lamp" vs "Lamp Shade").
  if (title && title !== subject && (o.stock || containsPhrase(title, subject))) return false;
  if (containsPhrase(text, subject)) return true;
  if (title !== subject || o.price !== undefined || o.condition) return false;
  // Stock and cost statements have fields and stricter rules of their own.
  const stockNotice = /\b(?:stock|available|availability|pre-?order|sold)\b/.test(fact);
  if (stockNotice && !o.stock && !unconfirmedStock(fact)) return false;
  return !readAmounts(o.fact).length && !/\b(?:prices?|shipping|delivery|fees?|tax)\b/.test(fact);
}

function supportsStock(text: string, around: string, fact: string, o: PageObservation): boolean {
  const quoted = inventory(fact);
  if (o.stock && o.price === undefined && quoted !== o.stock) return false;
  if (o.stock === "available" || quoted === "available") {
    if (inventory(text) !== "available") return false;
    const nearby = inventory(around);
    if (nearby === "conditional" || nearby === "unavailable") return false;
  }
  return o.stock !== "unavailable" || inventory(text) === "unavailable";
}

const mainPrice = ({ displayPrice, priceLines }: PublicPassage) =>
  displayPrice && (priceLines === undefined || isOnlyPrice(displayPrice, priceLines)) ? displayPrice : undefined;

// A unique visible heading may identify an unpriced status or description.
// The surrounding text can veto a claim, never supply a missing fact or cost.
export function checkObservation(passage: PublicPassage, o: PageObservation): PageEvidence | "prices" | undefined {
  const text = fold(passage.text);
  const around = fold(passage.context);
  const fact = fold(o.fact);
  if (!containsPhrase(text, fact) || contradicted(fact, around)) return;
  if (o.condition && !containsPhrase(text, fold(o.condition))) return;
  if (!namesListing(text, fact, o, passage.heading) || !supportsStock(text, around, fact, o)) return;
  if (o.price !== undefined) return checkCosts(passage, o);
  if (o.seller || o.currency || o.shipping !== undefined || o.fees !== undefined) return;
  return { heading: passage.heading, displayPrice: mainPrice(passage) };
}

const listingNames = (o: PageObservation) => [o.subject, o.seller, o.condition].filter((name) => name !== undefined);

function checkCosts(passage: PublicPassage, o: PageObservation): PageEvidence | "prices" | undefined {
  const text = fold(passage.text);
  const second = /\b(?:used|damaged|opened|open[- ]box|pre-?owned|refurbished|renewed|second[- ]hand|for parts)\b/;
  if (second.test(text) && !o.condition) return;
  if (!o.currency || !o.seller || !containsPhrase(text, fold(o.seller))) return;
  const names = listingNames(o);
  const costs = pageCosts(passage.text, o.currency, names);
  if (!costs.prices.has(o.price!)) return;
  if (costs.prices.size > 1 || hasRivalPrice(passage, o)) return "prices";
  if (o.shipping !== undefined || o.fees !== undefined) {
    // Qualifiers are often a sibling of a rate badge. A wider passage may
    // disqualify a charge, but can never supply a missing amount.
    if (isConditional(passage.text) || isConditional(passage.context)) return;
    const nearby = pageCosts(passage.context, o.currency, names);
    const supported = (["shipping", "fees"] as const).every((kind) => {
      const value = o[kind];
      if (value === undefined) return true;
      return costs[kind].size === 1 && costs[kind].has(value) && [...nearby[kind]].every((other) => other === value);
    });
    if (!supported) return;
  }
  return { heading: passage.heading, displayPrice: mainPrice(passage), currency: costs.currency };
}

/** The same listing appears nearby at another price, or the page's own price for its main product differs. */
function hasRivalPrice(passage: PublicPassage, o: PageObservation): boolean {
  const rest = passage.context.replace(passage.text, "\n");
  const names = listingNames(o);
  const again = names.every((name) => containsPhrase(fold(rest), fold(name)));
  if (again && [...pageCosts(rest, o.currency!, names).prices].some((price) => price !== o.price)) return true;
  // Two loose digits are most likely cents. That is enough to doubt another price, never to confirm this one.
  const shown = passage.shownPrices.flatMap((text) => [
    ...pageCosts(text.replace(/\u2063(?=\d\d(?!\d))/g, "."), o.currency!).prices,
  ]);
  return shown.length > 0 && !shown.includes(o.price!);
}

const duplicateNote = "This finding was already recorded. Do not repeat it. Check a different fact or source.";
const qualificationNote = "Saved the exact quote. Stock remains unconfirmed.";
const rivalPricesNote =
  "The page shows more than one price for this listing. Quote the seller and the current price from the listing's own card, or leave the price out and say it is unclear.";

// Display-only prices come from the browser, never from a model-supplied
// field. A currency symbol is not an ISO currency code or a seller identity.
function attachDisplayPrice(row: BrowserFinding, evidence: PageEvidence): void {
  const subject = fold(row.subject);
  if (
    !evidence.heading ||
    !evidence.displayPrice ||
    row.price !== undefined ||
    row.seller ||
    row.stock ||
    row.currency ||
    row.condition ||
    row.shipping !== undefined ||
    row.fees !== undefined ||
    fold(evidence.heading) !== subject ||
    !containsPhrase(subject, fold(row.fact))
  )
    return;
  const shown = evidence.displayPrice.trim();
  const [amount, ...others] = readAmounts(shown);
  if (!amount || amount.vague || others.length || amount.start > 0 || amount.end < shown.length) return;
  if (!(amount.value > 0 && amount.value <= 1_000_000)) return;
  row.price = amount.value;
  row.currency = amount.currency;
}

// A bare "$" on a Canadian shop and on an American one can be two currencies.
const currencyScope = (f: BrowserFinding) =>
  f.currency === "$" ? "$" + (/\.(?:ca|au|nz|sg|hk|mx)$/.exec(f.source)?.[0] ?? "") : f.currency;

type NotebookVerifier = (url: string, observation: PageObservation) => Promise<PageVerdict | "source" | "changed">;

const MAX_BATCH = 4;
const isRefusal = (note?: string) => !!note && note !== duplicateNote && note !== qualificationNote;

/** What a refused finding was about. `page` is empty when no page was read. */
interface OpenDetail {
  page: string;
  subject: string;
  topic: string;
}

function detailOf(finding: unknown, page: string): OpenDetail {
  const raw = Object(finding) as Record<string, unknown>;
  const words = (field: string) => fold(String(raw[field] ?? ""));
  const isStock = raw.stock != null || inventory(words("fact"));
  const topic = raw.price != null ? "price at " + words("seller") : isStock ? "stock" : words("fact");
  return { page, subject: words("subject"), topic };
}

/** A second attempt mostly has other words: the full heading for a short one, or a longer stock message. */
const isSameDetail = (a: OpenDetail, b: OpenDetail) =>
  (!a.page || !b.page || a.page === b.page) &&
  a.topic === b.topic &&
  (containsPhrase(a.subject, b.subject) || containsPhrase(b.subject, a.subject));

export class ResearchNotebook {
  private rows: BrowserFinding[] = [];
  // Identical findings share a display row. Keep each verified URL private and split it off on change.
  private readonly listings = new WeakMap<BrowserFinding, Set<string>>();
  private seen = new Set<string>();
  readFindings(toolArguments: string): unknown {
    try {
      return JSON.parse(toolArguments)?.findings;
    } catch {
      return undefined;
    }
  }

  private notes: string[] = [];
  private page = "";
  private open: OpenDetail[] = [];
  /** Progress as the errand card shows it. Why a detail was refused is for the model only. */
  diagnostic(progress?: string) {
    if (!this.open.length) return progress;
    const details = this.open.length === 1 ? "1 detail" : `${this.open.length} details`;
    return [progress, `${details} could not be confirmed on the page.`].filter(Boolean).join(" ");
  }
  observationFeedback(verified: boolean, findings: unknown, reason?: string) {
    const items = Array.isArray(findings) ? findings.slice(0, MAX_BATCH) : [];
    const checked = reason ? items.map(() => reason) : this.notes;
    const notes = Array.isArray(findings) ? checked : ["Supply an array of findings."];
    this.notes = [];
    for (const [index, item] of items.entries()) {
      if (notes[index] === undefined) continue;
      const detail = detailOf(item, reason ? "" : this.page);
      const others = this.open.filter((other) => !isSameDetail(other, detail));
      this.open = isRefusal(notes[index]) ? [...others, detail] : others;
    }
    const details = notes.map((note, index) => `Finding ${index + 1}: ${note || "added."}`);
    return {
      type: "input_text",
      text: [
        verified
          ? "Verified finding added to the current notebook. This does not confirm durable storage."
          : notes.some(isRefusal)
            ? "No new verified finding was recorded."
            : "No change to the notebook.",
        ...details,
      ].join(" "),
    };
  }

  get findings() {
    return this.rows.map((f) => ({ ...f }));
  }
  get best() {
    const eligible = this.rows.filter((f) => f.subtotal !== undefined && !f.conflict);
    if (new Set(eligible.map((f) => fold([f.subject, currencyScope(f), f.condition].join("|")))).size !== 1) return;
    return eligible.sort((a, b) => a.subtotal! - b.subtotal!)[0];
  }

  private detach(row: BrowserFinding, listing: string): boolean {
    const urls = this.listings.get(row)!;
    urls.delete(listing);
    if (urls.size) return false;
    this.rows = this.rows.filter((r) => r !== row);
    return true;
  }

  private store(row: BrowserFinding, listing: string): boolean {
    const duplicate = this.rows.find(
      (r) => r.source === row.source && !!r.conflict === !!row.conflict && signature(r) === signature(row),
    );
    if (duplicate) {
      this.listings.get(duplicate)!.add(listing);
      return false;
    }
    this.listings.set(row, new Set([listing]));
    this.rows.unshift(row);
    return true;
  }

  // A stock badge and a contradictory delivery notice often arrive on
  // separate screenshots. Never carry a conflict over to a different variant.
  private checkStock(row: BrowserFinding, listing: string) {
    const status = row.stock ?? inventory(fold(row.fact));
    if (!status) return false;
    let changed = false;
    for (const prior of [...this.rows]) {
      const urls = this.listings.get(prior);
      if (!urls?.has(listing) || fold(row.subject) !== fold(prior.subject)) continue;
      if (row.seller && prior.seller && fold(row.seller) !== fold(prior.seller)) continue;
      if (row.condition && prior.condition && fold(row.condition) !== fold(prior.condition)) continue;
      const previous = prior.stock ?? inventory(fold(prior.fact));
      if (!previous || (previous === "available") === (status === "available")) continue;
      row.conflict = true;
      if (prior.conflict) continue;
      if (this.detach(prior, listing)) changed = true;
      if (this.store({ ...prior, conflict: true, subtotal: undefined }, listing)) changed = true;
    }
    return changed;
  }

  async observe(raw: unknown, url: string, step: number, verify: NotebookVerifier): Promise<boolean> {
    const source = publicSource(url);
    const batch = Array.isArray(raw) ? raw.slice(0, MAX_BATCH) : [];
    this.notes = [];
    this.page = url;
    if (!source || !Array.isArray(raw)) {
      this.notes = batch.map(() => "Use a public HTTPS listing without private account details.");
      return false;
    }
    let progress = false;
    for (const [index, item] of batch.entries()) {
      // Strict tool schemas may encode omitted optional fields as null.
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        this.notes[index] = "Supply an object with subject and fact.";
        continue;
      }
      const parsed = observation.safeParse(
        Object.fromEntries(Object.entries(item).filter(([, value]) => value !== null)),
      );
      if (!parsed.success) {
        const field = parsed.error.issues[0]?.path[0];
        this.notes[index] =
          field === "subject" || field === "fact"
            ? `Check the ${field} format. Use 2–96 characters of public text with no private details.`
            : "Check the optional fields. Use valid amounts, currency and stock values or omit them.";
        continue;
      }
      const o = parsed.data;
      const fact = fold(o.fact);
      const quoted = inventory(fact);
      const qualified = o.price === undefined && unconfirmedStock(fact, quoted);
      if (o.price === undefined && (o.stock || quoted || qualified)) {
        const subject = fold(o.subject);
        if (
          inventory(subject) ||
          quantityNotice.test(subject) ||
          /^(?:stock|availability|inventory):?$/.test(subject)
        ) {
          this.notes[index] = "Use the product heading as the subject and the full stock message as the fact.";
          continue;
        }
        // Preserve the verified words even if the model inferred too much from them.
        if (qualified) delete o.stock;
        else if (!o.stock && quoted !== "conditional") o.stock = quoted;
      }
      const row: BrowserFinding = { source, step, observedAt: new Date().toISOString(), ...o };
      const listing = new URL(url).href;
      let key = JSON.stringify([listing, signature(row)]);
      this.notes[index] = duplicateNote;
      // An already seen heading can acquire a price after the page finishes loading.
      if (this.seen.has(key) && !containsPhrase(fold(o.subject), fact)) continue;
      const verdict = await verify(url, o);
      if (!verdict || typeof verdict === "string") {
        this.notes[index] =
          verdict === "changed"
            ? "The page changed. Take a fresh screenshot before recording findings."
            : verdict === "source"
              ? "Open a public product page or an exact search result. For a product title in the URL, copy the full heading."
              : verdict === "prices"
                ? rivalPricesNote
                : o.stock && o.price === undefined
                  ? "Check the product heading and the complete stock message together. Quote any conditions and omit stock if uncertain."
                  : "Could not verify one visible passage. Copy short exact phrases from the same heading or card. Omit unsupported fields.";
        continue;
      }
      if (typeof verdict === "object" && verdict.currency && verdict.currency !== row.currency) {
        // Keep the page's own mark. A bare "$" does not become the currency the model assumed.
        this.seen.add(key);
        row.currency = verdict.currency;
        key = JSON.stringify([listing, signature(row)]);
      }
      let changed = false;
      if (typeof verdict === "object" && row.price === undefined) {
        const original = signature(row);
        attachDisplayPrice(row, verdict);
        if (row.price !== undefined) {
          // One amount can accompany several distinct facts in a title. Keep
          // those quotes, but never duplicate the displayed offer.
          const samePrice = this.rows.find(
            (r) => this.listings.get(r)?.has(listing) && signature(r) === signature(row),
          );
          if (samePrice && fold(samePrice.fact) !== fact) {
            delete row.price;
            delete row.currency;
          } else {
            const unpriced = this.rows.find((r) => this.listings.get(r)?.has(listing) && signature(r) === original);
            if (unpriced) changed = this.detach(unpriced, listing);
            this.seen.add(key);
            key = JSON.stringify([listing, signature(row)]);
          }
        }
      }
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      const prior =
        row.price === undefined
          ? undefined
          : this.rows.find(
              (r) => this.listings.get(r)?.has(listing) && identity(r) === identity(row) && r.price !== undefined,
            );
      if (prior) {
        row.conflict =
          prior.conflict ||
          prior.price !== row.price ||
          (prior.shipping !== undefined && row.shipping !== undefined && prior.shipping !== row.shipping) ||
          (prior.fees !== undefined && row.fees !== undefined && prior.fees !== row.fees) ||
          (prior.stock !== undefined && row.stock !== undefined && prior.stock !== row.stock);
        if (!row.conflict) {
          row.fees ??= prior.fees;
          row.shipping ??= prior.shipping;
          row.stock ??= prior.stock;
          if (signature(row) === signature(prior)) continue;
          this.seen.add(JSON.stringify([listing, signature(row)]));
        }
        changed = this.detach(prior, listing);
      }
      if (this.checkStock(row, listing)) changed = true;
      if (!row.conflict && row.price !== undefined && row.shipping !== undefined && row.stock === "available") {
        row.subtotal = Math.round((row.price + row.shipping + (row.fees ?? 0)) * 100) / 100;
      }
      // Even a duplicate notice can withdraw the last eligible offer.
      if (!this.store(row, listing) && !changed) continue;
      this.notes[index] = qualified ? qualificationNote : "";
      const best = this.best;
      while (this.rows.length > 20)
        this.rows.splice(this.rows.at(-1) === best ? this.rows.length - 2 : this.rows.length - 1, 1);
      progress = true;
    }
    if (raw.length > MAX_BATCH)
      this.notes.push("Only the first four findings were checked. Send the remainder separately.");
    return progress;
  }
  /** One line per finding. `costs: false` leaves the amounts to the answer's own list of costs. */
  summary({ costs = true } = {}) {
    const best = this.best;
    const lines = [best, ...this.rows.filter((f) => f !== best)]
      .filter((f): f is BrowserFinding => !!f)
      .slice(0, 6)
      .map((f) => {
        const priced = costs && f.price !== undefined && f.currency !== undefined;
        return [
          f.subject,
          f.seller,
          f.condition,
          f.fact,
          priced ? formatAmount(f.price!, f.currency!) : undefined,
          priced && !f.seller ? "displayed item price only" : undefined,
          priced && f.currency === "$" ? "currency code unknown" : undefined,
          priced ? "shipping " + (f.shipping?.toFixed(2) ?? "unknown") : undefined,
          priced ? "fees " + (f.fees?.toFixed(2) ?? "unknown") : undefined,
          priced ? "tax and delivered total unknown" : undefined,
          f.stock === "unavailable" ? "unavailable" : undefined,
          !f.stock && unconfirmedStock(fold(f.fact)) ? "stock unconfirmed" : undefined,
          priced && f.subtotal !== undefined ? `subtotal ${f.subtotal.toFixed(2)} before unknown costs` : undefined,
          f.conflict ? "conflicting evidence" : undefined,
          f.source,
        ]
          .filter(Boolean)
          .join(" · ");
      });
    return [...new Set(lines)].join("\n");
  }
}
