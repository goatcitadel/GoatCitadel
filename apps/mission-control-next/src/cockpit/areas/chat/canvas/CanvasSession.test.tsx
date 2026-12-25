// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { request } from "@goatcitadel/mission-control-shared/api/client-core";
import { notifyGatewayAccessChanged } from "@goatcitadel/mission-control-shared/api/access-scope";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { CanvasPinnedPanel } from "./CanvasSession";
import { useSessionCanvas } from "./use-session-canvas";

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

  it("shows none of the earlier widgets after access changes, even if the next read fails", async () => {
    vi.mocked(request)
      .mockReset()
      .mockResolvedValueOnce({
        htmlEnabled: true,
        widgets: [{ widgetId: "pinned-a", turnId: "t1", pinned: true, title: "Launch report" }],
      })
      .mockRejectedValue(
        new ApiRequestError("Unavailable", {
          kind: "http",
          method: "GET",
          path: "/api/v1/canvas/widgets",
          status: 503,
        }),
      );
    const container = globalThis.document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(<Session />));
      expect(container.querySelector("summary")).not.toBeNull();
      await act(async () => notifyGatewayAccessChanged());
      expect(request).toHaveBeenCalledTimes(2);
      expect(container.querySelector("summary")).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each([
    [
      "keeps widgets through a dropped connection",
      new ApiRequestError("Offline", { kind: "network", method: "GET", path: "/api/v1/canvas/widgets" }),
      true,
    ],
    [
      "keeps widgets while the Gateway restarts",
      new ApiRequestError("Unavailable", { kind: "http", method: "GET", path: "/api/v1/canvas/widgets", status: 503 }),
      true,
    ],
    [
      "removes widgets once access is refused",
      new ApiRequestError("Forbidden", { kind: "http", method: "GET", path: "/api/v1/canvas/widgets", status: 403 }),
      false,
    ],
    [
      "removes widgets when the signed-in access changes",
      new ApiRequestError("Changed", { kind: "protocol", method: "GET", path: "/api/v1/canvas/widgets" }),
      false,
    ],
  ])("%s", async (_name, failure, kept) => {
    vi.useFakeTimers();
    vi.mocked(request)
      .mockReset()
      .mockResolvedValueOnce({
        htmlEnabled: true,
        widgets: [{ widgetId: "pinned-a", turnId: "t1", pinned: true, title: "Launch report" }],
      })
      .mockRejectedValue(failure);
    const container = globalThis.document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(<Session />));
      expect(container.querySelector("summary")).not.toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(4000));
      expect(request).toHaveBeenCalledTimes(2);
      expect(container.querySelector("summary") !== null).toBe(kept);
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
    }
  });
});
