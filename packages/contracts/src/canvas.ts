import { z } from "zod";

export type CanvasWidgetKind = "report" | "html_sandboxed";

export interface CanvasWidgetRecord {
  widgetId: string;
  sessionId: string;
  turnId: string;
  version: number;
  contentHash: string;
  policyVersion: number;
  kind: CanvasWidgetKind;
  title: string;
  capabilities: { prompt?: boolean };
  approvalState: "not_required" | "blocked";
  pinned: boolean;
}

export const CANVAS_REPORT_MAX_BYTES = 8192;
export const CANVAS_HTML_MAX_BYTES = 65536;
export const CANVAS_SESSION_WIDGET_LIMIT = 32;

const bytes = (value: string) => new TextEncoder().encode(value).length;
const plainText = z
  .string()
  .trim()
  .min(1)
  .refine(
    (value) => !/<\s*(?:\/?[a-z][\w:-]*(?=[\s/>])[^>]*|![^>]*)>/iu.test(value),
    "Report text cannot contain HTML.",
  );
const label = plainText.pipe(z.string().max(120));
const cell = plainText.pipe(z.string().max(800));
const link = z.url({ protocol: /^https?$/u }).refine((value) => {
  const parsed = URL.parse(value);
  return Boolean(parsed && !parsed.username && !parsed.password);
}, "Credentials are not allowed in report links.");

const reportBlock = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("text"), text: plainText }),
  z.strictObject({
    kind: z.literal("metrics"),
    items: z
      .array(z.strictObject({ label, value: cell }))
      .min(1)
      .max(16),
  }),
  z
    .strictObject({
      kind: z.literal("table"),
      columns: z.array(label).min(1).max(12),
      rows: z.array(z.array(cell).min(1).max(12)).max(40),
    })
    .refine(
      (table) => table.rows.every((row) => row.length === table.columns.length),
      "Each row must match the columns.",
    ),
  z.strictObject({
    kind: z.literal("chart"),
    points: z
      .array(z.strictObject({ label, value: z.number() }))
      .min(1)
      .max(30),
  }),
  z.strictObject({
    kind: z.literal("links"),
    items: z
      .array(z.strictObject({ label, url: link }))
      .min(1)
      .max(16),
  }),
]);

export const CanvasReportSchema = z
  .strictObject({
    blocks: z.array(reportBlock).min(1).max(16),
  })
  .refine((report) => bytes(JSON.stringify(report)) <= CANVAS_REPORT_MAX_BYTES, "Reports are limited to 8192 bytes.");
export type CanvasReport = z.infer<typeof CanvasReportSchema>;

export const CanvasShowInputSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("report"),
    title: label,
    report: CanvasReportSchema,
  }),
  z.strictObject({
    kind: z.literal("html_sandboxed"),
    title: label,
    html: z
      .string()
      .trim()
      .min(1)
      .max(CANVAS_HTML_MAX_BYTES)
      .refine((value) => bytes(value) <= CANVAS_HTML_MAX_BYTES, "HTML widgets are limited to 65536 bytes."),
    capabilities: z.strictObject({ prompt: z.boolean().optional() }).optional(),
  }),
]);
export type CanvasShowInput = z.infer<typeof CanvasShowInputSchema>;
