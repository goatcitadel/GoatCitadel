import { describe, expect, it } from "vitest";
import { CanvasReportSchema, CanvasShowInputSchema } from "./canvas.js";

describe("canvas contracts", () => {
  it("accepts all structured report blocks", () => {
    expect(
      CanvasReportSchema.safeParse({
        blocks: [
          { kind: "text", text: "Traffic is steady." },
          { kind: "metrics", items: [{ label: "Visits", value: "1,024" }] },
          { kind: "table", columns: ["Page", "Visits"], rows: [["Home", "1,024"]] },
          { kind: "chart", points: [{ label: "Home", value: 1024 }] },
          { kind: "links", items: [{ label: "Help", url: "https://example.com/help" }] },
        ],
      }).success,
    ).toBe(true);
  });

  it("rejects HTML and unknown report keys", () => {
    expect(CanvasReportSchema.safeParse({ blocks: [{ kind: "text", text: "<b>Traffic</b>" }] }).success).toBe(false);
    expect(
      CanvasReportSchema.safeParse({ blocks: [{ kind: "text", text: "5 < 6", html: "<b>Traffic</b>" }] }).success,
    ).toBe(false);
    expect(CanvasReportSchema.safeParse({ blocks: [{ kind: "text", text: "5 < 6" }] }).success).toBe(true);
  });

  it("rejects links outside HTTP and HTTPS", () => {
    for (const url of ["javascript:void(0)", "/help", "data:text/plain,hello"]) {
      expect(
        CanvasReportSchema.safeParse({ blocks: [{ kind: "links", items: [{ label: "Help", url }] }] }).success,
      ).toBe(false);
    }
  });

  it("enforces the 8192-byte UTF-8 limit", () => {
    const report = { blocks: [{ kind: "text", text: "é" }] };
    const remaining = 8192 - new TextEncoder().encode(JSON.stringify(report)).length;
    report.blocks[0]!.text += "x".repeat(remaining);
    expect(CanvasReportSchema.safeParse(report).success).toBe(true);
    report.blocks[0]!.text += "x";
    expect(CanvasReportSchema.safeParse(report).success).toBe(false);
  });

  it("rejects origin and policy overrides in HTML widget input", () => {
    const input = { kind: "html_sandboxed", title: "Chart", html: "<p>Ready</p>" };
    expect(CanvasShowInputSchema.safeParse(input).success).toBe(true);
    expect(CanvasShowInputSchema.safeParse({ ...input, origin: "https://example.com" }).success).toBe(false);
    expect(CanvasShowInputSchema.safeParse({ ...input, policyVersion: 99 }).success).toBe(false);
  });
});
