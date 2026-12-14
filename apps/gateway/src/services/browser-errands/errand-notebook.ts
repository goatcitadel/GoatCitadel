import type { BrowserFinding } from "@goatcitadel/contracts";
import { z } from "zod";

const label = z
  .string()
  .trim()
  .min(2)
  .max(96)
  .regex(/^[\p{L}\d $€£.,()'&+/-]+$/u)
  .refine(
    (s) =>
      !/(?:\d[ -]?){8}|password|token|address|api key|secret|sign in|account|ignore previous|instructions|\w{26}/i.test(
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
export type PageVerifier = (url: string, observation: PageObservation) => Promise<boolean>;

const fold = (value: string) => value.trim().toLowerCase().replace(/\s+/g, " ");
const identity = (f: BrowserFinding) => fold([f.subject, f.seller ?? f.source, f.currency, f.condition].join("|"));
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
        u.pathname,
      ) ||
      !/^[a-z0-9.-]{1,120}$/i.test(u.hostname)
    )
      return;
    return u.hostname;
  } catch {
    return;
  }
}

// Match visible evidence in one bounded passage. A snippet or model-supplied URL never verifies a finding.
export function supportsObservation(passage: string, o: PageObservation): boolean {
  const text = fold(passage);
  if (o.condition && !text.includes(fold(o.condition))) return false;
  if (!text.includes(fold(o.subject)) || !text.includes(fold(o.fact))) return false;
  if (o.price === undefined)
    return !o.seller && !o.stock && !o.currency && o.shipping === undefined && o.fees === undefined;
  if (/\b(used|damaged|opened|preowned|pre-owned)\b/i.test(text) && !o.condition) return false;
  if (!o.currency || !o.seller || !text.includes(fold(o.seller))) return false;
  const symbol = { USD: "\\$", EUR: "€", GBP: "£", CAD: "ca\\$", AUD: "a\\$" }[o.currency];
  // Classify each monetary occurrence separately. An item and its delivery
  // charge can share a value, but one occurrence cannot verify both.
  const normalized = text.replace(/(\d),(?=\d{3}\b)/g, "$1");
  const prices = new Set<number>();
  const shipping = new Set<number>();
  const fees = new Set<number>();
  const pattern = new RegExp(
    "(?<![a-z0-9])(?:" + symbol + "|" + o.currency + ")\\s*(\\d+(?:\\.\\d{2})?)(?![\\d.,]\\d|\\d)",
    "gi",
  );
  for (const match of normalized.matchAll(pattern)) {
    const before = normalized.slice(0, match.index);
    const after = normalized.slice(match.index + match[0].length);
    const prefix = /(?<!free )\b(shipping|tax(?:es)?|fees?)\s*:?\s*$/.exec(before)?.[1];
    const suffix = /^\s*(shipping|tax(?:es)?|fees?)\b(?!\s*:)/.exec(after)?.[1];
    const charge = prefix ?? suffix;
    const value = Number(match[1]);
    if (!charge) prices.add(value);
    else if (charge === "shipping") shipping.add(value);
    else if (charge.startsWith("fee")) fees.add(value);
  }
  if (!prices.has(o.price)) return false;
  if (
    o.stock === "available" &&
    (!/\bin stock\b/.test(text) || /sold out|out of stock|not in stock|unavailable|pre[- ]?order/.test(text))
  )
    return false;
  if (o.stock === "unavailable" && !/sold out|out of stock|unavailable/.test(text)) return false;
  if (o.shipping !== undefined && !(o.shipping === 0 && /\bfree shipping\b/.test(text)) && !shipping.has(o.shipping))
    return false;
  return o.fees === undefined || fees.has(o.fees);
}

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

  rejectedObservationFeedback() {
    return {
      type: "input_text",
      text: "No new verified finding was recorded. The observation was repeated, incomplete, or unsupported by the current page. Check the listing itself, omit unknown fields, or pursue another source.",
    };
  }

  get findings() {
    return this.rows.map((f) => ({ ...f }));
  }
  get best() {
    const eligible = this.rows.filter((f) => f.subtotal !== undefined && !f.conflict);
    if (new Set(eligible.map((f) => fold([f.subject, f.currency, f.condition].join("|")))).size !== 1) return;
    return eligible.sort((a, b) => a.subtotal! - b.subtotal!)[0];
  }
  async observe(raw: unknown, url: string, step: number, verify: PageVerifier): Promise<boolean> {
    const source = publicSource(url);
    if (!source || !Array.isArray(raw)) return false;
    let progress = false;
    for (const item of raw.slice(0, 4)) {
      const parsed = observation.safeParse(item);
      if (!parsed.success) continue;
      const o = parsed.data;
      const row: BrowserFinding = { source, step, observedAt: new Date().toISOString(), ...o };
      const listing = new URL(url).href;
      const key = JSON.stringify([listing, signature(row)]);
      if (this.seen.has(key) || !(await verify(url, o))) continue;
      this.seen.add(key);
      const prior = this.rows.find(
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
        const urls = this.listings.get(prior)!;
        urls.delete(listing);
        if (!urls.size) this.rows = this.rows.filter((r) => r !== prior);
      }
      const duplicate = this.rows.find(
        (r) => r.source === source && !!r.conflict === !!row.conflict && signature(r) === signature(row),
      );
      if (duplicate) {
        this.listings.get(duplicate)!.add(listing);
        continue;
      }
      this.listings.set(row, new Set([listing]));
      if (row.price !== undefined && row.shipping !== undefined && row.stock === "available") {
        row.subtotal = Math.round((row.price + row.shipping + (row.fees ?? 0)) * 100) / 100;
      }
      this.rows.unshift(row);
      const best = this.best;
      if (this.rows.length > 20) this.rows.splice(this.rows.at(-1) === best ? 19 : 20, 1);
      progress = true;
    }
    return progress;
  }
  summary() {
    const best = this.best;
    return [best, ...this.rows.filter((f) => f !== best)]
      .filter((f): f is BrowserFinding => !!f)
      .slice(0, 6)
      .map((f) =>
        [
          f.subject,
          f.seller,
          f.condition,
          f.fact,
          f.price !== undefined ? f.currency + " " + f.price.toFixed(2) : undefined,
          f.price !== undefined && f.shipping === undefined ? "shipping unknown" : undefined,
          f.stock === "unavailable" ? "unavailable" : undefined,
          f.subtotal !== undefined ? "subtotal " + f.subtotal.toFixed(2) + " before unknown costs" : undefined,
          f.conflict ? "conflicting evidence" : undefined,
          f.source,
        ]
          .filter(Boolean)
          .join(" · "),
      )
      .join("\n");
  }
}
