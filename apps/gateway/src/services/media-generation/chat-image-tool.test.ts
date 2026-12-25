import { createHash } from "node:crypto";
import type { ToolInvokeRequest } from "@goatcitadel/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  createSerializedImageGenerator,
  runChatImageTool,
  selectChatImageProvider,
  runSerializedChatToolImage,
} from "./chat-image-tool.js";
import { DailySpendingLimitError } from "../daily-spending-limit.js";
import { LlmDispatchGuardRejectedError } from "../llm-dispatch-guard.js";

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

  it("propagates cancellation during persistence and skips the remaining images", async () => {
    const deps = fixture();
    const controller = new AbortController();
    const abortReason = new DOMException("Image generation cancelled", "AbortError");
    deps.generate.mockResolvedValueOnce({
      operation: "generate",
      data: [{ b64Json: bytes.toString("base64") }, { b64Json: bytes.toString("base64") }],
      modelUsageEventIds: ["usage"],
    });
    deps.uploadAttachment.mockImplementationOnce(async () => {
      controller.abort(abortReason);
      return { attachmentId: "stored", sha256 };
    });
    await expect(runChatImageTool({ ...request, signal: controller.signal }, deps)).rejects.toBe(abortReason);
    expect(deps.uploadAttachment).toHaveBeenCalledTimes(1);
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

  describe("direct image generation", () => {
    const input = { prompt: "A goat" };
    const attribution = { operationId: "http:llm:image:1", callKind: "image_generation" as const };

    it("reports the daily spending limit as a 429", async () => {
      const limit = new DailySpendingLimitError("Today's spending limit is reached.");
      const generateImage = createSerializedImageGenerator({
        costLedger: {},
        generate: async () => {
          throw new LlmDispatchGuardRejectedError(limit);
        },
      });
      const refusal = generateImage(input, attribution);
      await expect(refusal).rejects.toBe(limit);
      await expect(refusal).rejects.toMatchObject({ httpStatus: 429 });
    });

    it("waits for the Chat image tool, so its cost is recorded before the next image starts", async () => {
      const costLedger = {};
      const release = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const toolGeneration = runSerializedChatToolImage(costLedger, {
        async generate(guard) {
          await guard();
          started.resolve();
          await release.promise;
        },
      });
      await started.promise;
      const generate = vi.fn(async () => ({ created: 1, data: [] }));
      const directGeneration = createSerializedImageGenerator({ costLedger, generate })(input, attribution);
      try {
        await Promise.resolve();
        expect(generate).not.toHaveBeenCalled();
      } finally {
        release.resolve();
      }
      await toolGeneration;
      await expect(directGeneration).resolves.toEqual({ created: 1, data: [] });
      expect(generate).toHaveBeenCalledWith(input, attribution);
    });
  });

  it("checks availability again before dispatching", async () => {
    const deps = fixture();
    await expect(runChatImageTool(request, { ...deps, selectProvider: () => undefined })).rejects.toThrow(/provider/i);
    expect(deps.generate).not.toHaveBeenCalled();
  });
});
