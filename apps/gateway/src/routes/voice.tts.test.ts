import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VoiceTtsNotReadyError } from "../services/media-voice-tts.js";
import { voiceRoutes } from "./voice.js";

describe("spoken-reply voice routes", () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => await app?.close());

  async function start(voice: Record<string, unknown>) {
    app = Fastify();
    app.decorate("services", { voice } as never);
    await app.register(voiceRoutes);
    return app;
  }

  it("reports the voice and runs the managed installer", async () => {
    const status = { readiness: "ready", voice: { id: "en_US-ljspeech-medium" } };
    const getVoiceTtsStatus = vi.fn(async () => ({ readiness: "missing" }));
    const installVoiceTts = vi.fn(async () => status);
    const server = await start({ getVoiceTtsStatus, installVoiceTts });

    expect((await server.inject({ method: "GET", url: "/api/v1/voice/tts" })).json()).toEqual({ readiness: "missing" });
    const installed = await server.inject({ method: "POST", url: "/api/v1/voice/tts/install", payload: {} });
    expect(installed.statusCode).toBe(200);
    expect(installed.json()).toEqual(status);
    expect(installVoiceTts).toHaveBeenCalledOnce();
  });

  it("says why an install failed", async () => {
    const server = await start({ installVoiceTts: vi.fn(async () => Promise.reject(new Error("checksum mismatch"))) });
    const response = await server.inject({ method: "POST", url: "/api/v1/voice/tts/install", payload: {} });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error: "checksum mismatch" });
  });

  it("returns audio when ready and a clear error when not", async () => {
    const audio = { bytesBase64: "UklGRg==", mimeType: "audio/wav" };
    const synthesizeVoice = vi.fn(async () => audio);
    const server = await start({ synthesizeVoice });
    const url = "/api/v1/voice/synthesize";

    expect((await server.inject({ method: "POST", url, payload: { text: "Hello" } })).json()).toEqual(audio);
    expect(synthesizeVoice).toHaveBeenCalledWith({ text: "Hello" });

    synthesizeVoice.mockRejectedValueOnce(new VoiceTtsNotReadyError());
    const missing = await server.inject({ method: "POST", url, payload: { text: "Hello" } });
    expect(missing.statusCode).toBe(409);
    expect(missing.json().error).toContain("Settings › Advanced");

    synthesizeVoice.mockRejectedValueOnce(new Error("spawn C:/private/piper.exe failed"));
    const failed = await server.inject({ method: "POST", url, payload: { text: "Hello" } });
    expect(failed.statusCode).toBe(502);
    expect(failed.body).not.toContain("private");
  });

  it.each([{}, { text: "   " }, { text: "a".repeat(2_001) }])("rejects text it cannot speak whole", async (payload) => {
    const synthesizeVoice = vi.fn();
    const server = await start({ synthesizeVoice });
    expect((await server.inject({ method: "POST", url: "/api/v1/voice/synthesize", payload })).statusCode).toBe(400);
    expect(synthesizeVoice).not.toHaveBeenCalled();
  });
});
