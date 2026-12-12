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
  const amount = (price: number) =>
    "(?:^|[^a-z0-9])(?:" +
    symbol +
    "|" +
    o.currency +
    ")\\s*" +
    (Number.isInteger(price) ? price + "(?:\\.00)?" : price.toFixed(2).replace(".", "\\.")) +
    "(?![\\d.,]\\d|\\d)";
  const normalized = text.replace(/(\d),(?=\d{3}\b)/g, "$1");
  // Exclude shipping, tax and fee amounts from possible item prices.
  const item = normalized.replace(/\b(?:shipping|tax|fees?)\s*:?\s*(?:[$€£]|[a-z]{3})\s*\d+(?:\.\d+)?/gi, "");
  if (!new RegExp(amount(o.price), "i").test(item)) return false;
  if (
    o.stock === "available" &&
    (!/\bin stock\b/.test(text) || /sold out|out of stock|not in stock|unavailable|pre[- ]?order/.test(text))
  )
    return false;
  if (o.stock === "unavailable" && !/sold out|out of stock|unavailable/.test(text)) return false;
  if (
    o.shipping !== undefined &&
    !(o.shipping === 0 && /\bfree shipping\b/.test(text)) &&
    !new RegExp("shipping:?" + amount(o.shipping), "i").test(normalized)
  )
    return false;
  return o.fees === undefined || new RegExp("fees?:" + amount(o.fees), "i").test(normalized);
}

export class ResearchNotebook {
  private rows: BrowserFinding[] = [];
  private seen = new Set<string>();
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
      if (o.price !== undefined && o.shipping !== undefined && o.stock === "available") {
        row.subtotal = Math.round((o.price + o.shipping + (o.fees ?? 0)) * 100) / 100;
      }
      const key = signature(row);
      if (this.seen.has(key) || !(await verify(url, o))) continue;
      this.seen.add(key);
      const prior = this.rows.find((r) => identity(r) === identity(row) && r.price !== undefined);
      if (prior) {
        row.conflict =
          prior.conflict ||
          prior.price !== row.price ||
          (prior.shipping !== undefined && row.shipping !== undefined && prior.shipping !== row.shipping) ||
          (prior.fees !== undefined && row.fees !== undefined && prior.fees !== row.fees) ||
          (prior.stock !== undefined && row.stock !== undefined && prior.stock !== row.stock);
        if (!row.conflict && row.subtotal === undefined && prior.subtotal !== undefined) continue;
        this.rows = this.rows.filter((r) => r !== prior);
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
