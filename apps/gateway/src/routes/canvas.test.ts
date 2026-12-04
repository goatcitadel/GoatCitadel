import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerCanvasRoutes } from "./canvas.js";
import { CanvasWidgetError } from "../services/canvas-widget-service.js";

describe("Canvas document route", () => {
  it("serves documents under the widget CSP and no-store policy", async () => {
    const app = Fastify();
    const document = vi.fn(async () => "<p>Ready</p>");
    registerCanvasRoutes(app, { document });
    try {
      const response = await app.inject(
        "/api/v1/canvas/widgets/widget/document?workspaceId=workspace&sessionId=session",
      );
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-security-policy"]).toContain("default-src 'none'");
      expect(response.headers["content-security-policy"]).toContain("connect-src 'none'");
      expect(response.headers["content-security-policy"]).toContain("sandbox allow-scripts");
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers["content-disposition"]).toBe("attachment");
      expect(document).toHaveBeenCalledWith("widget", { workspaceId: "workspace", sessionId: "session" });
    } finally {
      await app.close();
    }
  });

  it("preserves integrity conflicts and rejects missing document scope", async () => {
    const app = Fastify();
    const document = vi.fn(async () => {
      throw new CanvasWidgetError(409, "Canvas widget integrity check failed.");
    });
    registerCanvasRoutes(app, { document });
    try {
      const base = "/api/v1/canvas/widgets/widget/document";
      expect((await app.inject(base)).statusCode).toBe(400);
      expect(document).not.toHaveBeenCalled();
      const response = await app.inject(base + "?workspaceId=workspace&sessionId=session");
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ error: "Canvas widget integrity check failed." });
    } finally {
      await app.close();
    }
  });
});
