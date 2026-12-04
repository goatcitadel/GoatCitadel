import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CanvasWidgetFrame } from "./CanvasWidgetFrame.js";

describe("CanvasWidgetFrame", () => {
  const props = {
    document: "<p>Ready</p>",
    title: "Traffic",
    allowPrompt: true,
    onPrompt: () => {},
  };

  it("only enables script sandboxing for enabled widgets", () => {
    const enabled = renderToStaticMarkup(<CanvasWidgetFrame {...props} enabled />);
    expect(enabled).toContain('sandbox="allow-scripts"');
    expect(enabled).not.toContain("allow-same-origin");
    expect(enabled).not.toContain(props.document);
    const blocked = renderToStaticMarkup(<CanvasWidgetFrame {...props} enabled={false} />);
    expect(blocked).toContain('sandbox=""');
    expect(blocked).not.toContain("canvas-widget-frame.html");
  });
});
