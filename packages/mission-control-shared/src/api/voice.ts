import type {
  OpenAIRealtimeClientSecretRequest,
  OpenAIRealtimeClientSecretResponse,
  OpenAIRealtimeVoiceStatus,
  VoiceRuntimeStatus,
  VoiceStatus,
  VoiceTalkSessionRecord,
  VoiceTalkSessionStopRequest,
  VoiceTranscribeResponse,
} from "@goatcitadel/contracts";
import { request } from "./client-core.js";

export async function transcribeVoice(input: {
  bytesBase64: string;
  mimeType?: string;
  language?: string;
}): Promise<VoiceTranscribeResponse> {
  return request<VoiceTranscribeResponse>("/api/v1/voice/transcribe", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function fetchVoiceStatus(): Promise<VoiceStatus> {
  return request<VoiceStatus>("/api/v1/voice/status");
}

export async function fetchVoiceRuntimeStatus(): Promise<VoiceRuntimeStatus> {
  return request<VoiceRuntimeStatus>("/api/v1/voice/runtime");
}

export async function createRealtimeVoiceClientSecret(
  input: OpenAIRealtimeClientSecretRequest,
): Promise<OpenAIRealtimeClientSecretResponse> {
  return request<OpenAIRealtimeClientSecretResponse>("/api/v1/voice/realtime/client-secret", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function stopRealtimeVoiceSession(voiceSessionId: string): Promise<OpenAIRealtimeVoiceStatus> {
  return request<OpenAIRealtimeVoiceStatus>(
    `/api/v1/voice/realtime/sessions/${encodeURIComponent(voiceSessionId)}/stop`,
    {
      method: "POST",
      body: JSON.stringify({}),
    },
  );
}

export async function startVoiceTalkSession(input?: {
  mode?: "push_to_talk" | "wake";
  sessionId?: string;
}): Promise<VoiceTalkSessionRecord> {
  return request<VoiceTalkSessionRecord>("/api/v1/voice/talk/sessions", {
    method: "POST",
    body: JSON.stringify(input ?? {}),
  });
}

/**
 * `keepalive` lets the stop finish while the page is being closed or reloaded. `ifLoopUpdatedAt` makes the stop
 * conditional on the heartbeat the caller saw (`null`: none yet); the Gateway refuses it with a 409 otherwise.
 */
export async function stopVoiceTalkSession(
  talkSessionId: string,
  options: { keepalive?: boolean } & VoiceTalkSessionStopRequest = {},
): Promise<VoiceTalkSessionRecord> {
  const body: VoiceTalkSessionStopRequest =
    options.ifLoopUpdatedAt === undefined ? {} : { ifLoopUpdatedAt: options.ifLoopUpdatedAt };
  return request<VoiceTalkSessionRecord>(`/api/v1/voice/talk/sessions/${encodeURIComponent(talkSessionId)}/stop`, {
    method: "POST",
    body: JSON.stringify(body),
    ...(options.keepalive ? { keepalive: true } : {}),
  });
}

// Optional destination operations retain their public bindings and shared request owner.
export {
  fetchVoiceTalkSessions,
  synthesizeVoice,
  updateVoiceTalkSessionState,
  fetchGoogleMeetPrerequisiteStatus,
  fetchGoogleMeetSessions,
  startGoogleMeetSession,
  appendGoogleMeetTranscriptChunk,
  createGoogleMeetConsultHandoff,
  stopGoogleMeetSession,
  installVoiceRuntime,
  fetchVoiceTtsStatus,
  installVoiceTts,
  installKokoroVoice,
  cancelKokoroInstall,
  chooseSpokenReplyVoice,
  selectVoiceRuntimeModel,
  removeVoiceRuntimeModel,
  startVoiceWake,
  stopVoiceWake,
} from "./voice-operations.js";
