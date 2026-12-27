import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { VOICE_SYNTHESIZE_MAX_CHARS } from "@goatcitadel/contracts";
import { z } from "zod";
import { VoiceTalkStopRefusedError } from "../services/media-voice-talk-errors.js";
import { VoiceTtsNotReadyError } from "../services/media-voice-tts.js";
import { OpenAIRealtimeVoiceError } from "../services/openai-realtime-voice-service.js";
import { KokoroVoiceError } from "../voice-runtime/kokoro-runtime.js";

const transcribeSchema = z.object({
  bytesBase64: z.string().min(1),
  mimeType: z.string().optional(),
  language: z.string().optional(),
});

const synthesizeSchema = z.object({
  text: z.string().trim().min(1).max(VOICE_SYNTHESIZE_MAX_CHARS),
});

const kokoroVoiceId = z.string().min(1).max(64);
const kokoroInstallSchema = z.object({ voiceId: kokoroVoiceId });
const spokenReplyChoiceSchema = z.object({ voiceId: kokoroVoiceId.nullable() });

const runtimeInstallSchema = z.object({
  modelId: z.string().min(1).optional(),
  activate: z.boolean().optional(),
  repair: z.boolean().optional(),
});

const talkCreateSchema = z.object({
  mode: z.enum(["push_to_talk", "wake"]).optional(),
  sessionId: z.string().optional(),
});

const realtimeClientSecretSchema = z.object({
  surface: z.enum(["chat", "google-meet"]),
  sessionId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  meetingSessionId: z.string().min(1).optional(),
  model: z.string().trim().min(1).max(128).optional(),
  voice: z.string().trim().min(1).max(64).optional(),
  instructionsProfile: z.string().trim().min(1).max(128).optional(),
});

const realtimeSessionParamsSchema = z.object({
  id: z.string().min(1),
});

const talkParamsSchema = z.object({
  id: z.string().min(1),
});

const talkStopSchema = z
  .object({
    ifLoopUpdatedAt: z.string().min(1).nullable().optional(),
  })
  .strict();

const talkStateSchema = z.object({
  loopState: z.enum(["idle", "listening", "transcribing", "thinking", "speaking"]),
});

const talkListQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(100).default(20),
});

const meetListQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(100).default(20),
});

const meetStartSchema = z.object({
  meetingUrl: z.string().url(),
  displayName: z.string().optional(),
  accountRef: z.string().optional(),
  provider: z.enum(["openai-realtime", "local-transcription"]).optional(),
  userStartConfirmed: z.boolean().optional(),
  browserTransportReady: z.boolean().optional(),
  audioTransportReady: z.boolean().optional(),
});

const meetPrerequisitesSchema = z.object({
  meetingUrl: z.string().url().optional(),
  displayName: z.string().optional(),
  accountRef: z.string().optional(),
  provider: z.enum(["openai-realtime", "local-transcription"]).optional(),
  userStartConfirmed: z.boolean().optional(),
  browserTransportReady: z.boolean().optional(),
  audioTransportReady: z.boolean().optional(),
});

const meetParamsSchema = z.object({
  sessionId: z.string().min(1),
});

const meetTranscriptSchema = z.object({
  text: z.string().min(1),
  speaker: z.string().optional(),
  final: z.boolean().default(false),
  provider: z.enum(["openai-realtime", "local-transcription"]),
});

const meetConsultSchema = z.object({
  target: z
    .enum(["chat", "cowork", "code"])
    .transform(() => "chat" as const)
    .optional(),
  prompt: z.string().optional(),
});

const modelParamsSchema = z.object({
  modelId: z.string().min(1),
});

/** A spoken turn lasts up to a minute, which is about 2.6 MB as base64 WAV. The server default is 1 MB. */
const TRANSCRIBE_BODY_LIMIT = 8 * 1_024 * 1_024;

/** Aborts when the browser goes away before its answer, for example because Talk was interrupted. */
function requestAbandoned(reply: FastifyReply): AbortSignal {
  const abandoned = new AbortController();
  const closed = () => {
    if (!reply.raw.writableEnded) abandoned.abort();
  };
  // It can already have gone while the request waited its turn, and "close" doesn't come again.
  if (reply.raw.destroyed) closed();
  else reply.raw.once("close", closed);
  return abandoned.signal;
}

/** Answers with a voice change's outcome; a failure the operator can't act on is logged, as it may name files. */
async function sendVoiceChange(request: FastifyRequest, reply: FastifyReply, change: () => Promise<unknown>) {
  try {
    return await reply.send(await change());
  } catch (error) {
    if (error instanceof KokoroVoiceError) return reply.code(error.statusCode).send({ error: error.message });
    request.log.warn({ err: error }, "changing the spoken-reply voice failed");
    return reply.code(500).send({ error: "The voice couldn't be changed. Try again." });
  }
}

export const voiceRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post("/api/v1/voice/transcribe", { bodyLimit: TRANSCRIBE_BODY_LIMIT }, async (request, reply) => {
    const parsed = transcribeSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      return reply.send(await fastify.services.voice.transcribeVoice(parsed.data));
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/voice/synthesize", async (request, reply) => {
    const parsed = synthesizeSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const abandoned = requestAbandoned(reply);
    try {
      abandoned.throwIfAborted();
      return reply.send(await fastify.services.voice.synthesizeVoice(parsed.data, abandoned));
    } catch (error) {
      if (abandoned.aborted) return reply.code(499).send();
      if (error instanceof VoiceTtsNotReadyError) return reply.code(409).send({ error: error.message });
      // A subprocess error names the Gateway's own files.
      request.log.warn({ err: error }, "voice synthesis failed");
      return reply.code(502).send({ error: "The reply couldn't be spoken. Try again." });
    }
  });

  fastify.get("/api/v1/voice/tts", async (request, reply) => {
    try {
      return reply.send(await fastify.services.voice.getVoiceTtsStatus());
    } catch (error) {
      request.log.warn({ err: error }, "reading the spoken-reply voice failed");
      return reply.code(503).send({ error: "The voice's status couldn't be read. Try again." });
    }
  });

  fastify.post("/api/v1/voice/tts/install", async (_request, reply) => {
    try {
      return reply.send(await fastify.services.voice.installVoiceTts());
    } catch (error) {
      return reply.code(502).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/voice/tts/kokoro/install", async (request, reply) => {
    const parsed = kokoroInstallSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    return await sendVoiceChange(request, reply, () => fastify.services.voice.installKokoroVoice(parsed.data));
  });

  fastify.post("/api/v1/voice/tts/kokoro/cancel", async (request, reply) => {
    return await sendVoiceChange(request, reply, () => fastify.services.voice.cancelKokoroInstall());
  });

  fastify.post("/api/v1/voice/tts/kokoro/voice", async (request, reply) => {
    const parsed = spokenReplyChoiceSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    return await sendVoiceChange(request, reply, () => fastify.services.voice.chooseSpokenReplyVoice(parsed.data));
  });

  fastify.post("/api/v1/voice/talk/sessions", async (request, reply) => {
    const parsed = talkCreateSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      return reply.code(201).send(await fastify.services.voice.startTalkSession(parsed.data));
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/voice/realtime/client-secret", async (request, reply) => {
    const parsed = realtimeClientSecretSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      return reply.code(201).send(await fastify.services.voice.createRealtimeVoiceClientSecret(parsed.data));
    } catch (error) {
      const statusCode = error instanceof OpenAIRealtimeVoiceError ? error.statusCode : 502;
      return reply.code(statusCode).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/voice/realtime/sessions/:id/stop", async (request, reply) => {
    const params = realtimeSessionParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(await fastify.services.voice.stopRealtimeVoiceSession(params.data.id));
    } catch (error) {
      const statusCode = error instanceof OpenAIRealtimeVoiceError ? error.statusCode : 400;
      return reply.code(statusCode).send({ error: (error as Error).message });
    }
  });

  fastify.get("/api/v1/voice/talk/sessions", async (request, reply) => {
    const parsed = talkListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    return reply.send({
      items: await fastify.services.voice.listVoiceTalkSessions(parsed.data.limit),
    });
  });

  fastify.post("/api/v1/voice/talk/sessions/:id/stop", async (request, reply) => {
    const params = talkParamsSchema.safeParse(request.params);
    const body = talkStopSchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({ error: (params.success ? body.error : params.error)?.flatten() });
    }
    try {
      return reply.send(await fastify.services.voice.stopTalkSession(params.data.id, body.data));
    } catch (error) {
      if (error instanceof VoiceTalkStopRefusedError) {
        return reply.code(409).send({ error: error.message, code: error.code });
      }
      return reply.code(404).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/voice/talk/sessions/:id/state", async (request, reply) => {
    const params = talkParamsSchema.safeParse(request.params);
    const body = talkStateSchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return reply.code(400).send({ error: (params.success ? body.error : params.error)?.flatten() });
    }
    try {
      return reply.send(await fastify.services.voice.updateTalkSessionLoopState(params.data.id, body.data.loopState));
    } catch (error) {
      return reply.code(409).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/voice/wake/start", async (_request, reply) => {
    try {
      return reply.send(await fastify.services.voice.startVoiceWake());
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/voice/wake/stop", async (_request, reply) => {
    return reply.send(await fastify.services.voice.stopVoiceWake());
  });

  fastify.get("/api/v1/voice/google-meet/sessions", async (request, reply) => {
    const parsed = meetListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    return reply.send({
      items: await fastify.services.voice.listGoogleMeetSessions(parsed.data.limit),
    });
  });

  fastify.post("/api/v1/voice/google-meet/prerequisites", async (request, reply) => {
    const parsed = meetPrerequisitesSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    return reply.send(fastify.services.voice.getGoogleMeetPrerequisiteStatus(parsed.data));
  });

  fastify.post("/api/v1/voice/google-meet/sessions", async (request, reply) => {
    const parsed = meetStartSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      return reply.code(201).send(await fastify.services.voice.startGoogleMeetSession(parsed.data));
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/voice/google-meet/sessions/:sessionId/transcript", async (request, reply) => {
    const params = meetParamsSchema.safeParse(request.params);
    const body = meetTranscriptSchema.safeParse(request.body);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    if (!body.success) {
      return reply.code(400).send({ error: body.error.flatten() });
    }
    try {
      return reply.send(await fastify.services.voice.appendGoogleMeetTranscriptChunk(params.data.sessionId, body.data));
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/voice/google-meet/sessions/:sessionId/consult", async (request, reply) => {
    const params = meetParamsSchema.safeParse(request.params);
    const body = meetConsultSchema.safeParse(request.body);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    if (!body.success) {
      return reply.code(400).send({ error: body.error.flatten() });
    }
    try {
      return reply.send(await fastify.services.voice.createGoogleMeetConsultHandoff(params.data.sessionId, body.data));
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/voice/google-meet/sessions/:sessionId/stop", async (request, reply) => {
    const params = meetParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(await fastify.services.voice.stopGoogleMeetSession(params.data.sessionId));
    } catch (error) {
      return reply.code(404).send({ error: (error as Error).message });
    }
  });

  fastify.get("/api/v1/voice/status", async (_request, reply) => {
    return reply.send(await fastify.services.voice.getVoiceStatus());
  });

  fastify.get("/api/v1/voice/runtime", async (_request, reply) => {
    return reply.send(await fastify.services.voice.getVoiceRuntimeStatus());
  });

  fastify.post("/api/v1/voice/runtime/install", async (request, reply) => {
    const parsed = runtimeInstallSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      return reply.send(await fastify.services.voice.installVoiceRuntime(parsed.data));
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.post("/api/v1/voice/runtime/models/:modelId/select", async (request, reply) => {
    const params = modelParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(await fastify.services.voice.selectVoiceRuntimeModel(params.data.modelId));
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  fastify.delete("/api/v1/voice/runtime/models/:modelId", async (request, reply) => {
    const params = modelParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: params.error.flatten() });
    }
    try {
      return reply.send(await fastify.services.voice.removeVoiceRuntimeModel(params.data.modelId));
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });
};
