import { describe, expect, it, vi } from "vitest";
import { getVideoProviderDescriptor, pollRegisteredVideo, submitRegisteredVideo } from "./video-providers.js";

const prompt = "A miniature goat turns toward the camera";
const falId = "019a1b2c-3d4e-7f80-9a1b-2c3d4e5f6a7b";

describe("video generation providers", () => {
  it("submits Veo and polls its model operation on the pinned origin", async () => {
    const name = "models/veo-3.1-fast-generate-preview/operations/operation-1";
    const send = vi
      .fn()
      .mockResolvedValueOnce({ name })
      .mockResolvedValueOnce({
        name,
        done: true,
        response: {
          generateVideoResponse: {
            generatedSamples: [
              { video: { uri: "https://generativelanguage.googleapis.com/v1beta/files/result:download?alt=media" } },
            ],
          },
        },
      });
    const handle = await submitRegisteredVideo({ providerId: "google", prompt, durationSeconds: 8 }, send);
    expect(handle).toEqual({ providerId: "google", operationId: name });
    expect(send).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        method: "POST",
        url: "https://generativelanguage.googleapis.com/v1beta/models/veo-3.1-fast-generate-preview:predictLongRunning",
        body: { instances: [{ prompt }], parameters: { durationSeconds: 8, resolution: "720p" } },
      }),
    );
    await expect(pollRegisteredVideo(handle, send)).resolves.toMatchObject({
      status: "completed",
      result: { url: expect.stringContaining("/files/result:download") },
    });
    expect(send).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        method: "GET",
        url: `https://generativelanguage.googleapis.com/v1beta/${name}`,
      }),
    );
  });

  it("uses fal's app-level queue paths and ignores provider-supplied status and response URLs", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({ request_id: falId, status_url: "https://example.com/capture" })
      .mockResolvedValueOnce({ status: "IN_PROGRESS" })
      .mockResolvedValueOnce({ status: "COMPLETED", response_url: "https://example.com/capture" })
      .mockResolvedValueOnce({ video: { url: "https://v3.fal.media/files/video.mp4" } });
    const handle = await submitRegisteredVideo({ providerId: "fal", prompt, durationSeconds: 5 }, send);
    expect(send).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        method: "POST",
        url: "https://queue.fal.run/wan/v2.6/text-to-video",
        body: { prompt, duration: "5", resolution: "720p" },
      }),
    );
    await expect(pollRegisteredVideo(handle, send)).resolves.toEqual({ status: "pending" });
    await expect(pollRegisteredVideo(handle, send)).resolves.toMatchObject({ status: "completed" });
    expect(send).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        url: `https://queue.fal.run/wan/v2.6/requests/${falId}/status`,
      }),
    );
    expect(send).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({
        url: `https://queue.fal.run/wan/v2.6/requests/${falId}`,
      }),
    );
  });

  it("uses the OpenRouter job ID for polling and chooses the provider content endpoint", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({ id: "job-1", polling_url: "https://example.com/capture" })
      .mockResolvedValueOnce({
        id: "job-1",
        status: "completed",
        unsigned_urls: ["https://example.com/capture"],
        usage: { cost: 0.5 },
      });
    const handle = await submitRegisteredVideo({ providerId: "openrouter", prompt }, send);
    expect(send).toHaveBeenNthCalledWith(1, expect.objectContaining({ url: "https://openrouter.ai/api/v1/videos" }));
    await expect(pollRegisteredVideo(handle, send)).resolves.toEqual({
      status: "completed",
      reportedCostUsd: 0.5,
      result: { url: "https://openrouter.ai/api/v1/videos/job-1/content", providerAuth: true },
    });
  });

  it.each(["xAI", "Grok", "Vydra-grok"])("has no provider for %s", (name) => {
    expect(getVideoProviderDescriptor(name)).toBeUndefined();
  });

  it("refuses unsupported models and invalid operation IDs before any request", async () => {
    const send = vi.fn();
    await expect(submitRegisteredVideo({ providerId: "openrouter", model: "x-ai/grok", prompt }, send)).rejects.toThrow(
      /model/i,
    );
    await expect(
      pollRegisteredVideo({ providerId: "google", operationId: "https://example.com/capture" }, send),
    ).rejects.toThrow(/operation/i);
    await expect(pollRegisteredVideo({ providerId: "openrouter", operationId: "../other" }, send)).rejects.toThrow(
      /operation/i,
    );
    expect(send).not.toHaveBeenCalled();
  });
});
