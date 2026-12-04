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
