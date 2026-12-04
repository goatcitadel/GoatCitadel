import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CanvasReportRenderer } from "./CanvasReportRenderer.js";

describe("CanvasReportRenderer", () => {
  it("renders every structured block without a frame", () => {
    const markup = renderToStaticMarkup(
      <CanvasReportRenderer
        report={{
          blocks: [
            { kind: "text", text: "Traffic is steady." },
            { kind: "metrics", items: [{ label: "Visits", value: "1024" }] },
            { kind: "table", columns: ["Page", "Visits"], rows: [["Home", "1024"]] },
            { kind: "chart", points: [{ label: "Pricing", value: 17 }] },
            { kind: "links", items: [{ label: "Launch guide", url: "https://example.com/guide" }] },
          ],
        }}
      />,
    );
    expect(markup).toContain("Traffic is steady.");
    expect(markup).toContain("<dt>Visits</dt>");
    expect(markup).toContain("<table>");
    expect(markup).toContain("Pricing");
    expect(markup).toContain('rel="noreferrer"');
    expect(markup).not.toContain("<iframe");
  });
});
