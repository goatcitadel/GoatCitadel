import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VoiceTtsNotReadyError } from "../services/media-voice-tts.js";
import { KokoroVoiceError } from "../voice-runtime/kokoro-runtime.js";
import { voiceRoutes } from "./voice.js";

describe("spoken-reply voice routes", () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => await app?.close());

  async function start(voice: Record<string, unknown>, prepare?: (server: FastifyInstance) => void) {
    app = Fastify();
    app.decorate("services", { voice } as never);
    prepare?.(app);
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

  it("says when the voice's status can't be read, without naming the file", async () => {
    const getVoiceTtsStatus = vi.fn(async () => Promise.reject(new Error("EBUSY C:/private/tts-manifest.json")));
    const server = await start({ getVoiceTtsStatus });
    const response = await server.inject({ method: "GET", url: "/api/v1/voice/tts" });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: "The voice's status couldn't be read. Try again." });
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
    expect(synthesizeVoice).toHaveBeenCalledWith({ text: "Hello" }, expect.any(AbortSignal));

    synthesizeVoice.mockRejectedValueOnce(new VoiceTtsNotReadyError());
    const missing = await server.inject({ method: "POST", url, payload: { text: "Hello" } });
    expect(missing.statusCode).toBe(409);
    expect(missing.json().error).toContain("Settings › Advanced");

    synthesizeVoice.mockRejectedValueOnce(new Error("spawn C:/private/piper.exe failed"));
    const failed = await server.inject({ method: "POST", url, payload: { text: "Hello" } });
    expect(failed.statusCode).toBe(502);
    expect(failed.body).not.toContain("private");
  });

  it("stops speaking when the browser goes away", async () => {
    let signal: AbortSignal | undefined;
    const synthesizeVoice = vi.fn((_input: unknown, abandoned: AbortSignal) => {
      signal = abandoned;
      return new Promise((_resolve, reject) => abandoned.addEventListener("abort", () => reject(abandoned.reason)));
    });
    const server = await start({ synthesizeVoice });
    const origin = await server.listen({ port: 0, host: "127.0.0.1" });
    const leave = new AbortController();
    const request = fetch(`${origin}/api/v1/voice/synthesize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Hello" }),
      signal: leave.signal,
    });
    await vi.waitFor(() => expect(synthesizeVoice).toHaveBeenCalled());
    expect(signal?.aborted).toBe(false);
    leave.abort();
    await expect(request).rejects.toThrow();
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  });

  it("never starts speaking for a browser that left while its request waited", async () => {
    const synthesizeVoice = vi.fn();
    const leave = new AbortController();
    const answered = vi.fn();
    const server = await start({ synthesizeVoice }, (waiting) => {
      waiting.addHook("preHandler", async (_request, reply) => {
        const gone = new Promise((resolve) => reply.raw.once("close", resolve));
        leave.abort();
        await gone;
      });
      waiting.addHook("onSend", async (_request, reply) => answered(reply.statusCode));
    });
    const origin = await server.listen({ port: 0, host: "127.0.0.1" });
    const request = fetch(`${origin}/api/v1/voice/synthesize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Hello" }),
      signal: leave.signal,
    });
    await expect(request).rejects.toThrow();
    await vi.waitFor(() => expect(answered).toHaveBeenCalledWith(499));
    expect(synthesizeVoice).not.toHaveBeenCalled();
  });

  it("does not call an answered request abandoned", async () => {
    let signal: AbortSignal | undefined;
    const server = await start({
      synthesizeVoice: vi.fn(async (_input: unknown, abandoned: AbortSignal) => {
        signal = abandoned;
        return { bytesBase64: "", mimeType: "audio/wav" };
      }),
    });
    const origin = await server.listen({ port: 0, host: "127.0.0.1" });
    const response = await fetch(`${origin}/api/v1/voice/synthesize`, {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify({ text: "Hello" }),
    });
    await response.json();
    await server.close();
    expect(signal?.aborted).toBe(false);
  });

  it("downloads, cancels and chooses Kokoro voices", async () => {
    const status = { readiness: "missing", kokoro: { state: "downloading" } };
    const voice = {
      installKokoroVoice: vi.fn(async () => status),
      cancelKokoroInstall: vi.fn(async () => status),
      chooseSpokenReplyVoice: vi.fn(async () => status),
    };
    const server = await start(voice);
    const post = (action: string, payload: object = {}) =>
      server.inject({ method: "POST", url: `/api/v1/voice/tts/kokoro/${action}`, payload });

    expect((await post("install", { voiceId: "af_heart" })).json()).toEqual(status);
    expect(voice.installKokoroVoice).toHaveBeenCalledWith({ voiceId: "af_heart" });
    expect((await post("cancel")).json()).toEqual(status);
    expect((await post("voice", { voiceId: "bf_emma" })).json()).toEqual(status);
    expect((await post("voice", { voiceId: null })).json()).toEqual(status);
    expect(voice.chooseSpokenReplyVoice.mock.calls).toEqual([[{ voiceId: "bf_emma" }], [{ voiceId: null }]]);
    for (const [action, payload] of [
      ["install", {}],
      ["install", { voiceId: null }],
      ["voice", {}],
    ] as const) {
      expect((await post(action, payload)).statusCode).toBe(400);
    }
  });

  it("explains a choice it refuses, and hides what went wrong inside", async () => {
    const chooseSpokenReplyVoice = vi.fn(async () => Promise.reject(new KokoroVoiceError("Download it first.", 409)));
    const server = await start({ chooseSpokenReplyVoice });
    const post = () =>
      server.inject({ method: "POST", url: "/api/v1/voice/tts/kokoro/voice", payload: { voiceId: "af_heart" } });
    const refused = await post();
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toEqual({ error: "Download it first." });

    chooseSpokenReplyVoice.mockRejectedValueOnce(new Error("EPERM C:/private/tts-manifest.json"));
    const failed = await post();
    expect(failed.statusCode).toBe(500);
    expect(failed.body).not.toContain("private");
  });

  it.each([{}, { text: "   " }, { text: "a".repeat(2_001) }])("rejects text it cannot speak whole", async (payload) => {
    const synthesizeVoice = vi.fn();
    const server = await start({ synthesizeVoice });
    expect((await server.inject({ method: "POST", url: "/api/v1/voice/synthesize", payload })).statusCode).toBe(400);
    expect(synthesizeVoice).not.toHaveBeenCalled();
  });
});
