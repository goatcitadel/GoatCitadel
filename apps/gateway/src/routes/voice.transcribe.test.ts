import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { voiceRoutes } from "./voice.js";

describe("voice transcription route", () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => await app?.close());

  it("accepts the longest spoken turn", async () => {
    const transcribeVoice = vi.fn(async () => ({ text: "hello", provider: "whisper.cpp" }));
    app = Fastify();
    app.decorate("services", { voice: { transcribeVoice } } as never);
    await app.register(voiceRoutes);
    const sixtySecondsOfWav = Buffer.alloc(44 + 60 * 16_000 * 2);
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/voice/transcribe",
      payload: { bytesBase64: sixtySecondsOfWav.toString("base64"), mimeType: "audio/wav" },
    });
    expect(response.statusCode).toBe(200);
    expect(transcribeVoice).toHaveBeenCalledOnce();
  });
});
