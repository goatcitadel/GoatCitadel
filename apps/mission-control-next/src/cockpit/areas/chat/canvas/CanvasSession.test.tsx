// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { request } from "@goatcitadel/mission-control-shared/api/client-core";
import { CanvasPinnedPanel, useSessionCanvas } from "./CanvasSession";

vi.mock("@goatcitadel/mission-control-shared/api/client-core", () => ({
  request: vi.fn(),
  buildGatewayUrl: vi.fn(),
  readGatewayAuthHeaders: vi.fn(),
}));

function Session() {
  const canvas = useSessionCanvas("session-a", "workspace-a", true);
  return <CanvasPinnedPanel canvas={canvas} onDraft={() => false} />;
}

describe("Canvas session pins", () => {
  it("loads pins when the selected branch contains no Canvas turn", async () => {
    vi.mocked(request).mockResolvedValue({
      htmlEnabled: true,
      widgets: [{ widgetId: "pinned-a", turnId: "other-branch", pinned: true, title: "Launch report" }],
    });
    const container = globalThis.document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(<Session />));
      expect(request).toHaveBeenCalledWith("/api/v1/canvas/widgets?sessionId=session-a&workspaceId=workspace-a");
      expect(container.querySelector("summary")?.textContent).toBe("Pinned widgets");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
