import { createHash } from "node:crypto";
import type { ToolInvokeRequest } from "@goatcitadel/contracts";
import { describe, expect, it, vi } from "vitest";
import { assertChatImageBudget, runChatImageTool, selectChatImageProvider } from "./chat-image-tool.js";

const bytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aezkAAAAASUVORK5CYII=",
  "base64",
);
const sha256 = createHash("sha256").update(bytes).digest("hex");
const request: ToolInvokeRequest = {
  toolName: "image.generate",
  args: { prompt: "A goat", count: 2 },
  agentId: "agent",
  sessionId: "session",
  workspaceId: "workspace",
  turnId: "turn",
  toolRunId: "tool-run",
};

function fixture() {
  return {
    enabled: () => true,
    selectProvider: () => "openai",
    getTurnScope: async () => ({ sessionId: "session", workspaceId: "workspace" }),
    readAttachment: vi.fn(async () => ({
      record: { fileName: "reference.png", mimeType: "image/png", workspaceId: "workspace" },
      bytes,
    })),
    uploadAttachment: vi.fn(async (_input: unknown) => ({ attachmentId: "stored", sha256 })),
    generate: vi.fn(async () => ({
      operation: "generate" as const,
      data: [{ b64Json: bytes.toString("base64") }],
      modelUsageEventIds: ["usage"],
    })),
  };
}

describe("image.generate", () => {
  it("saves the result as a hashed attachment and returns only its durable reference", async () => {
    const deps = fixture();
    const result = await runChatImageTool(request, deps);
    expect(deps.uploadAttachment).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "session", bytes, mimeType: "image/png" }),
    );
    expect(result).toMatchObject({
      evidence: { persistedArtifact: { attachmentId: "stored", sha256 } },
      images: [{ attachmentId: "stored", sha256 }],
      modelUsageEventIds: ["usage"],
    });
    expect(JSON.stringify(result)).not.toContain(bytes.toString("base64"));
  });

  it.each(["../file.png", "C:\\private.png", "https://example.com/image.png"])(
    "refuses a reference path or URL %s before reading or dispatching",
    async (reference) => {
      const deps = fixture();
      await expect(
        runChatImageTool({ ...request, args: { prompt: "Edit", referenceAttachmentIds: [reference] } }, deps),
      ).rejects.toThrow(/attachment/i);
      expect(deps.readAttachment).not.toHaveBeenCalled();
      expect(deps.generate).not.toHaveBeenCalled();
    },
  );

  it("refuses an attachment from another workspace even if it was returned by the attachment reader", async () => {
    const deps = fixture();
    deps.readAttachment.mockResolvedValueOnce({
      record: { fileName: "reference.png", mimeType: "image/png", workspaceId: "foreign" },
      bytes,
    });
    await expect(
      runChatImageTool(
        { ...request, args: { prompt: "Edit", referenceAttachmentIds: ["5d2143a7-3b79-4a71-8808-8db557317e70"] } },
        deps,
      ),
    ).rejects.toThrow(/attachment/i);
    expect(deps.generate).not.toHaveBeenCalled();
  });

  it("selects a configured legacy provider only when the tool is enabled", () => {
    const auth = { hasApiKey: true, baseUrl: "https://api.openai.com/v1" };
    expect(selectChatImageProvider(true, [{ providerId: "openai", ...auth, hasApiKey: false }])).toBeUndefined();
    expect(selectChatImageProvider(true, [{ providerId: "openrouter", ...auth }])).toBeUndefined();
    expect(selectChatImageProvider(false, [{ providerId: "openai", ...auth }])).toBeUndefined();
    expect(selectChatImageProvider(true, [{ providerId: "openai", ...auth }])).toBe("openai");
  });

  it("checks the existing UTC daily ledger before a transport can dispatch", async () => {
    const summary = vi.fn(async () => [{ costUsd: 0.75 }, { costUsd: 0.25 }]);
    const now = new Date("2026-12-07T12:34:56.000Z");
    await expect(assertChatImageBudget({ summary }, 1, now)).rejects.toThrow(/daily installation model budget/);
    await expect(assertChatImageBudget({ summary }, 2, now)).resolves.toBeUndefined();
    expect(summary).toHaveBeenCalledWith("day", "2026-12-07T00:00:00.000Z", now.toISOString());
  });

  it("checks availability again before dispatching", async () => {
    const deps = fixture();
    await expect(runChatImageTool(request, { ...deps, selectProvider: () => undefined })).rejects.toThrow(/provider/i);
    expect(deps.generate).not.toHaveBeenCalled();
  });
});
