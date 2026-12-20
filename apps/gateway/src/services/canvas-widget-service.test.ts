import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { ChatGeneratedArtifactRecord, ToolInvokeRequest } from "@goatcitadel/contracts";
import { CanvasWidgetService } from "./canvas-widget-service.js";

const request: ToolInvokeRequest = {
  toolName: "canvas.show",
  sessionId: "session",
  turnId: "turn",
  toolRunId: "run",
  agentId: "agent",
  workspaceId: "workspace",
  args: { kind: "report", title: "Report", report: { blocks: [{ kind: "text", text: "Ready" }] } },
};

function fixture(options: { enabled?: boolean; htmlEnabled?: boolean } = {}) {
  let stored: ChatGeneratedArtifactRecord;
  const create = vi.fn(async (record: ChatGeneratedArtifactRecord) => (stored = record));
  const read = vi.fn(async () => stored);
  const service = new CanvasWidgetService({
    create,
    read,
    getTurnScope: async () => ({ sessionId: "session", workspaceId: "workspace" }),
    enabled: async (flag) =>
      flag === "canvasWidgetsV1Enabled" ? (options.enabled ?? true) : (options.htmlEnabled ?? true),
  });
  return {
    service,
    create,
    read,
    tamper: () => {
      stored.content += " ";
    },
  };
}

describe("CanvasWidgetService", () => {
  it("checks the primary flag for execution", async () => {
    const { service, create } = fixture({ enabled: false });
    await expect(service.show(request)).rejects.toThrow(/turned off/i);
    expect(create).not.toHaveBeenCalled();
  });

  it("accepts a report with script widgets off", async () => {
    const { service } = fixture({ htmlEnabled: false });
    await expect(service.show(request)).resolves.toMatchObject({ kind: "report", sessionId: "session" });
    await expect(
      service.show({
        ...request,
        args: { kind: "html_sandboxed", title: "Widget", html: "<p>Ready</p>" },
      }),
    ).rejects.toThrow(/HTML widgets are turned off/i);
  });

  it("refuses a foreign scope or a missing turn binding", async () => {
    const { service, create } = fixture();
    await expect(service.show({ ...request, workspaceId: "foreign" })).rejects.toThrow(/unavailable/i);
    await expect(service.show({ ...request, turnId: undefined })).rejects.toThrow(/active chat turn/i);
    expect(create).not.toHaveBeenCalled();
  });

  it("checks inline script syntax before storing the widget", async () => {
    const { service, create } = fixture();
    await expect(
      service.show({
        ...request,
        args: { kind: "html_sandboxed", title: "Invalid", html: "<script>const =</script>" },
      }),
    ).rejects.toThrow(/invalid JavaScript/i);
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    "<script>const =</script\t\n bar>",
    "<script>const ready = true;</ScRiPt/>",
    "<script>const ready = true;",
    "<script type='module'>const ready = true;</script>",
    "<script>const a = 1;</script><script>const b = 2;</script extra>",
    "<template><script>const ready = true;</script extra></template>",
    "<svg><script><script>window.inner = 1;</script>window.outer = 1;</script></svg>",
    "<svg><script><g><script>const =</script></g>window.ready = true;</script></svg>",
  ])("refuses malformed or unsupported script tags before storage: %s", async (html) => {
    const { service, create } = fixture();
    await expect(
      service.show({ ...request, args: { kind: "html_sandboxed", title: "Widget", html } }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(create).not.toHaveBeenCalled();
  });

  it("checks script syntax inside nested templates before storage", async () => {
    const { service, create } = fixture();
    const html = "<template><template><script>const =</script></template></template>";
    await expect(service.show({ ...request, args: { kind: "html_sandboxed", title: "Widget", html } })).rejects.toThrow(
      /invalid JavaScript/i,
    );
    expect(create).not.toHaveBeenCalled();
  });

  it("checks script tags again before serving an intact widget saved by an older version", async () => {
    const { service, read } = fixture();
    const args = { kind: "html_sandboxed", title: "Widget", html: "<p>Ready</p>" };
    const widget = await service.show({ ...request, args });
    const source = JSON.stringify({ ...args, html: "<script>const ready = true;</script\t\n bar>" });
    read.mockResolvedValueOnce({
      ...(await read()),
      content: JSON.stringify({ source, pinned: false }),
      contentHash: createHash("sha256").update(source).digest("hex"),
    });
    await expect(
      service.document(widget.widgetId, { workspaceId: "workspace", sessionId: "session" }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("does not authorize script examples in comments or text areas", async () => {
    const { service } = fixture();
    const html = "<!-- <script>const example = 1;</script> --><textarea><script>const =</script></textarea>";
    const widget = await service.show({ ...request, args: { kind: "html_sandboxed", title: "Widget", html } });
    const document = await service.document(widget.widgetId, { workspaceId: "workspace", sessionId: "session" });
    expect(document).toContain("script-src 'none';");
  });

  it("hashes the exact normalized bodies of plain scripts with mixed case and HTML whitespace", async () => {
    const { service } = fixture();
    const bodies = ['const label = "</scripture>";\n', "const ready = true;"];
    const html = '<ScRiPt >const label = "</scripture>";\r\n</sCrIpT\t\n><script>const ready = true;</script>';
    const widget = await service.show({ ...request, args: { kind: "html_sandboxed", title: "Widget", html } });
    const document = await service.document(widget.widgetId, { workspaceId: "workspace", sessionId: "session" });
    const hashes = bodies.map((body) => `'sha256-${createHash("sha256").update(body).digest("base64")}'`);
    expect(document).toContain(`script-src ${hashes.join(" ")};`);
    expect(document).not.toContain("script-src 'unsafe-inline'");
  });

  it.each([
    ["<script>const label = '\0';</script>", "const label = '\uFFFD';"],
    ["<svg><script>if (1 &lt; 2) { window.ready = true; }</script></svg>", "if (1 < 2) { window.ready = true; }"],
  ])("validates and hashes the browser-parsed script body (%s)", async (html, parsedBody) => {
    const { service } = fixture();
    const widget = await service.show({ ...request, args: { kind: "html_sandboxed", title: "Widget", html } });
    const document = await service.document(widget.widgetId, { workspaceId: "workspace", sessionId: "session" });
    const hash = createHash("sha256").update(parsedBody).digest("base64");
    expect(document).toContain("script-src 'sha256-" + hash + "';");
  });

  it("verifies the stored widget digest before serving a document", async () => {
    const { service, tamper } = fixture();
    const widget = await service.show({
      ...request,
      args: { kind: "html_sandboxed", title: "Widget", html: "<p>Ready</p><script>const ready = true;</script>" },
    });
    const scope = { workspaceId: "workspace", sessionId: "session" };
    await expect(service.document(widget.widgetId, scope)).resolves.toContain("<p>Ready</p>");
    tamper();
    await expect(service.document(widget.widgetId, scope)).rejects.toMatchObject({ statusCode: 409 });
  });
});
