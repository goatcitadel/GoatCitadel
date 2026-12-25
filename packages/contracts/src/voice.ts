export type VoiceRuntimeState = "stopped" | "running" | "error";
export type VoiceTalkMode = "push_to_talk" | "wake";
export type VoiceProvider = "whisper.cpp" | "faster-whisper" | "cloud-fallback" | "none";
export type VoiceModelLanguageScope = "english" | "multilingual";
export type VoiceRuntimeInstallSource = "managed" | "env_override" | "manual";
export type VoiceRuntimeReadiness = "ready" | "missing" | "broken";
export type RealtimeVoiceProvider = "openai-realtime" | "local-transcription";
export type OpenAIRealtimeVoiceSurface = "chat" | "google-meet";
/**
 * The one tool a Chat live voice session gets. Calling it sends the spoken request through Chat's own send path,
 * so it runs as an ordinary governed Chat turn, and the voice reads back that turn's answer.
 */
export const LIVE_VOICE_CONSULT_TOOL_NAME = "ask_goatcitadel";
export type OpenAIRealtimeVoiceState =
  | "disabled"
  | "missing_api_key"
  | "ready"
  | "connecting"
  | "connected"
  | "stopped"
  | "error";
export type GoogleMeetSessionState =
  | "blocked"
  | "ready"
  | "connecting"
  | "running"
  | "consulting"
  | "stopping"
  | "stopped"
  | "failed";
export type GoogleMeetPrerequisiteId =
  | "oauth_profile"
  | "provider_key"
  | "browser_transport"
  | "audio_transport"
  | "user_start";

export interface GoogleMeetPrerequisite {
  id: GoogleMeetPrerequisiteId;
  ready: boolean;
  message: string;
}

export interface GoogleMeetTranscriptChunk {
  chunkId: string;
  sessionId: string;
  timestamp: string;
  speaker?: string;
  text: string;
  final: boolean;
  provider: RealtimeVoiceProvider;
}

export interface GoogleMeetConsultHandoff {
  handoffId: string;
  sessionId: string;
  createdAt: string;
  target: "chat" | "cowork" | "code";
  prompt: string;
  transcriptChunkIds: string[];
}

export interface GoogleMeetCleanupResult {
  sessionId: string;
  cleanedAt: string;
  stoppedTransport: boolean;
  releasedAudio: boolean;
  error?: string;
}

export interface GoogleMeetSessionRecord {
  sessionId: string;
  meetingUrl: string;
  displayName?: string;
  accountRef?: string;
  state: GoogleMeetSessionState;
  provider: RealtimeVoiceProvider;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  stoppedAt?: string;
  failureReason?: string;
  prerequisites: GoogleMeetPrerequisite[];
  transcript: GoogleMeetTranscriptChunk[];
  consultHandoff?: GoogleMeetConsultHandoff;
  cleanup?: GoogleMeetCleanupResult;
}

export interface GoogleMeetSessionStartRequest {
  meetingUrl: string;
  displayName?: string;
  accountRef?: string;
  provider?: RealtimeVoiceProvider;
  userStartConfirmed?: boolean;
  browserTransportReady?: boolean;
  audioTransportReady?: boolean;
}

export interface GoogleMeetAuthProfilePrerequisite {
  accountRef?: string;
  available: boolean;
  source: "oauth_thread" | "manual_reference" | "missing";
}

export interface GoogleMeetPrerequisiteStatusRequest {
  meetingUrl?: string;
  displayName?: string;
  accountRef?: string;
  provider?: RealtimeVoiceProvider;
  userStartConfirmed?: boolean;
  browserTransportReady?: boolean;
  audioTransportReady?: boolean;
}

export interface GoogleMeetPrerequisiteStatusResponse {
  ready: boolean;
  state: "ready" | "blocked";
  provider: RealtimeVoiceProvider;
  checkedAt: string;
  failureReason?: string;
  authProfile: GoogleMeetAuthProfilePrerequisite;
  prerequisites: GoogleMeetPrerequisite[];
}

export interface VoiceTranscribeRequest {
  fileName?: string;
  mimeType?: string;
  bytesBase64: string;
  language?: string;
}

export interface VoiceTranscribeResponse {
  text: string;
  language?: string;
  durationMs?: number;
  provider: VoiceProvider;
}

/** The local voice that speaks replies. File paths stay on the Gateway. */
export interface VoiceTtsStatus {
  provider: "piper";
  source: VoiceRuntimeInstallSource;
  readiness: VoiceRuntimeReadiness;
  selectedVoiceId?: string;
  /** The voice Install downloads. */
  starterVoice: { id: string; label: string; approxSizeLabel: string; license: string };
  lastError?: string;
  /** The realistic voices. The fields above always describe the basic Piper voice. */
  kokoro: VoiceKokoroStatus;
}

export interface VoiceKokoroVoice {
  id: string;
  name: string;
  accent: "American" | "British";
  group: "women" | "men";
  /** Shown before "Show more". */
  featured?: true;
  /** One of the two voices Kokoro's own maker grades highest. */
  topRated?: true;
}

export interface VoiceKokoroStatus {
  /** False where this computer can't run it; the basic voice is then the only one offered. */
  supported: boolean;
  state: "not_installed" | "downloading" | "installed" | "broken";
  /** Whether replies are spoken with it. False while the basic voice, or one set by the environment, is in use. */
  inUse: boolean;
  /** The chosen voice. While downloading, the one used when it finishes; absent if the basic voice is to stay. */
  voiceId?: string;
  downloadBytes: number;
  progress?: { doneBytes: number; totalBytes: number };
  installFailed?: true;
  /** Its last attempt to speak failed, so another voice was used. */
  couldNotSpeak?: true;
  voices: VoiceKokoroVoice[];
}

export interface VoiceKokoroInstallRequest {
  voiceId: string;
}

/** Chooses a Kokoro voice, or null for the basic one. */
export interface VoiceSpokenReplyChoiceRequest {
  voiceId: string | null;
}

/** The most text one request speaks. */
export const VOICE_SYNTHESIZE_MAX_CHARS = 2_000;

export interface VoiceSynthesizeRequest {
  text: string;
}

export interface VoiceSynthesizeResponse {
  bytesBase64: string;
  mimeType: string;
}

/** What a hands-free conversation is doing. "idle" also covers a pause for an approval. */
export type VoiceTalkLoopState = "idle" | "listening" | "transcribing" | "thinking" | "speaking";

export interface VoiceTalkSessionRecord {
  talkSessionId: string;
  mode: VoiceTalkMode;
  state: VoiceRuntimeState;
  createdAt: string;
  startedAt?: string;
  stoppedAt?: string;
  lastTranscriptAt?: string;
  sessionId?: string;
  /** What the hands-free talk loop is doing; absent for status-only push-to-talk. */
  loopState?: VoiceTalkLoopState;
  /** When the talking page last recorded its state; a page that stops checking in has gone away. */
  loopUpdatedAt?: string;
}

/**
 * Stops a talk session. With `ifLoopUpdatedAt` the stop only goes ahead while the session's `loopUpdatedAt` still
 * equals that value (`null`: the session has still recorded no state); otherwise the Gateway refuses it with a 409 and
 * `code: "talk_session_heard_from"`. Without it, the stop is unconditional, as for the operator's own Stop.
 */
export interface VoiceTalkSessionStopRequest {
  ifLoopUpdatedAt?: string | null;
}

export interface OpenAIRealtimeVoiceStatus {
  provider: Extract<RealtimeVoiceProvider, "openai-realtime">;
  state: OpenAIRealtimeVoiceState;
  apiKeyReady: boolean;
  model: string;
  voice: string;
  updatedAt: string;
  activeVoiceSessionId?: string;
  lastError?: string;
}

export interface OpenAIRealtimeClientSecretRequest {
  surface: OpenAIRealtimeVoiceSurface;
  sessionId?: string;
  meetingSessionId?: string;
  model?: string;
  voice?: string;
  instructionsProfile?: string;
}

export interface OpenAIRealtimeClientSecretValue {
  value: string;
  expiresAt?: string;
}

export interface OpenAIRealtimeClientSecretResponse {
  provider: Extract<RealtimeVoiceProvider, "openai-realtime">;
  surface: OpenAIRealtimeVoiceSurface;
  voiceSessionId: string;
  sessionId?: string;
  meetingSessionId?: string;
  model: string;
  voice: string;
  status: OpenAIRealtimeVoiceState;
  createdAt: string;
  clientSecret: OpenAIRealtimeClientSecretValue;
  expiresAt?: string;
}

export interface OpenAIRealtimeVoiceEvent {
  voiceSessionId: string;
  surface: OpenAIRealtimeVoiceSurface;
  type: string;
  receivedAt: string;
  payload?: Record<string, unknown>;
}

export interface VoiceWakeStatus {
  enabled: boolean;
  state: VoiceRuntimeState;
  model: "openwakeword" | "none";
  updatedAt: string;
}

export interface VoiceStatus {
  stt: {
    state: VoiceRuntimeState;
    provider: VoiceProvider;
    modelId?: string;
    runtimeReady?: boolean;
    lastError?: string;
    updatedAt: string;
  };
  talk: {
    activeSessionId?: string;
    state: VoiceRuntimeState;
    mode?: VoiceTalkMode;
    updatedAt: string;
  };
  realtime?: OpenAIRealtimeVoiceStatus;
  wake: VoiceWakeStatus;
}

export interface VoiceModelCatalogEntry {
  id: string;
  label: string;
  languageScope: VoiceModelLanguageScope;
  approxSizeLabel: string;
  sizeBytes: number;
  recommended?: boolean;
  defaultInstall?: boolean;
}

export interface InstalledVoiceModelRecord {
  modelId: string;
  filePath: string;
  sizeBytes: number;
  installedAt?: string;
  active?: boolean;
}

export interface VoiceRuntimeStatus {
  provider: Extract<VoiceProvider, "whisper.cpp">;
  source: VoiceRuntimeInstallSource;
  readiness: VoiceRuntimeReadiness;
  binaryReady: boolean;
  binaryPath?: string;
  binaryVersion?: string;
  ffmpegReady: boolean;
  ffmpegPath?: string;
  manifestPath?: string;
  selectedModelId?: string;
  selectedModelPath?: string;
  installedModels: InstalledVoiceModelRecord[];
  catalog: VoiceModelCatalogEntry[];
  lastError?: string;
}

export interface VoiceRuntimeInstallRequest {
  modelId?: string;
  activate?: boolean;
  repair?: boolean;
}

export type VoiceRecoveryActionId =
  | "repair-runtime"
  | "install-starter-model"
  | "activate-installed-model"
  | "stop-talk-session"
  | "stop-wake-listener"
  | "refresh-runtime-state";

export interface VoiceRecoveryAction {
  id: VoiceRecoveryActionId;
  title: string;
  description: string;
  tone: "success" | "warning" | "critical";
  modelId?: string;
}

export interface VoiceOperatorGuidance {
  postureSummary: string;
  blockingIssues: string[];
  recoveryActions: VoiceRecoveryAction[];
  recommendedActions: string[];
}

export function buildVoiceRecoveryActions(
  voiceStatus?: VoiceStatus | null,
  voiceRuntime?: VoiceRuntimeStatus | null,
): VoiceRecoveryAction[] {
  const actions: VoiceRecoveryAction[] = [];
  const runtimeMissing = !voiceRuntime || voiceRuntime.readiness === "missing";
  const runtimeBroken =
    voiceRuntime?.readiness === "broken" ||
    Boolean(voiceRuntime && (!voiceRuntime.binaryReady || !voiceRuntime.ffmpegReady));

  if (runtimeMissing || runtimeBroken) {
    actions.push({
      id: "repair-runtime",
      title: runtimeMissing ? "Install or repair the managed runtime" : "Repair the managed runtime",
      description: runtimeMissing
        ? "The local voice runtime is not ready yet. Install or repair it before trying transcription, talk mode, or wake."
        : "The managed runtime is present but incomplete. Repair it so the binary, helper tools, and selected model return to a ready state.",
      tone: "critical",
    });
  }

  if (!runtimeMissing && !runtimeBroken && !voiceRuntime?.selectedModelId) {
    // `installedModels` is required by the VoiceRuntimeStatus contract, but a
    // partial gateway response can omit it even when the ready flags are true —
    // treat a missing list as "no installed models" (starter-model guidance).
    const firstInstalledModel = voiceRuntime.installedModels?.[0]?.modelId;
    if (firstInstalledModel) {
      actions.push({
        id: "activate-installed-model",
        title: "Activate an installed local model",
        description: `The runtime is ready but no active model is selected. Activate ${firstInstalledModel} before starting talk or transcription tests.`,
        tone: "warning",
        modelId: firstInstalledModel,
      });
    } else {
      actions.push({
        id: "install-starter-model",
        title: "Install and activate a starter model",
        description:
          "The runtime is ready but no local model is installed yet. Install the starter base.en model so voice flows have an active transcription target.",
        tone: "warning",
      });
    }
  }

  // `talk`/`wake`/`stt` are required by the VoiceStatus contract, but partial
  // gateway responses (e.g. a stub returning {}) can omit them at runtime —
  // treat a missing block as inactive instead of crashing recovery guidance.
  if (voiceStatus?.talk?.state === "running" && voiceStatus.talk.activeSessionId) {
    actions.push({
      id: "stop-talk-session",
      title: "Stop the current talk session",
      description: `Talk Mode is still running on ${voiceStatus.talk.activeSessionId}. Stop it before starting a clean proof pass or retrying a failed talk run.`,
      tone: "warning",
    });
  }

  if (voiceStatus?.wake?.enabled) {
    actions.push({
      id: "stop-wake-listener",
      title: "Disable the wake listener",
      description:
        "Wake is still enabled. Disable it so you can re-run a clean enable/disable cycle and verify operator control.",
      tone: "warning",
    });
  }

  if (actions.length === 0 && (voiceStatus?.stt?.lastError || voiceRuntime?.lastError)) {
    actions.push({
      id: "refresh-runtime-state",
      title: "Refresh runtime state after the last error",
      description:
        "Voice recorded a recent error, but no immediate cleanup action is active. Refresh the live status before retrying the proof lane so the operator sees current state instead of stale failure text.",
      tone: "warning",
    });
  }

  return actions;
}

export function buildVoiceOperatorGuidance(
  voiceStatus?: VoiceStatus | null,
  voiceRuntime?: VoiceRuntimeStatus | null,
): VoiceOperatorGuidance {
  const status = {
    stt: voiceStatus?.stt ?? {
      state: "stopped" as const,
      provider: "none" as const,
      runtimeReady: false,
      updatedAt: new Date().toISOString(),
    },
    talk: voiceStatus?.talk ?? {
      state: "stopped" as const,
      updatedAt: new Date().toISOString(),
    },
    wake: voiceStatus?.wake ?? {
      enabled: false,
      state: "stopped" as const,
      model: "none" as const,
      updatedAt: new Date().toISOString(),
    },
  };
  const runtime = voiceRuntime ?? {
    provider: "whisper.cpp" as const,
    source: "managed" as const,
    readiness: "missing" as const,
    binaryReady: false,
    ffmpegReady: false,
    installedModels: [],
    catalog: [],
  };
  const blockingIssues: string[] = [];
  const recommendedActions: string[] = [];
  const recoveryActions = buildVoiceRecoveryActions(status, runtime);
  const lastError = runtime.lastError ?? status.stt.lastError;

  if (runtime.readiness !== "ready") {
    blockingIssues.push(`Managed voice runtime readiness is ${runtime.readiness}.`);
    if (runtime.selectedModelId) {
      recommendedActions.push(
        `Run \`goatcitadel voice install --model ${runtime.selectedModelId}\` or re-select the active model from Settings.`,
      );
    } else {
      recommendedActions.push("Run `goatcitadel voice install` to provision the managed whisper.cpp runtime.");
    }
  }

  if (!runtime.selectedModelId) {
    blockingIssues.push("No managed voice model is currently selected.");
    recommendedActions.push(
      "Install or activate a local whisper model before testing Talk Mode or local transcription.",
    );
  }

  if (lastError?.trim()) {
    blockingIssues.push(`Last runtime error: ${lastError}`);
  }

  if (status.wake.enabled && runtime.readiness !== "ready") {
    blockingIssues.push("Wake mode is enabled while the managed runtime is not ready.");
    recommendedActions.push("Disable wake mode until the managed runtime reports ready.");
  }

  if (status.talk.state === "running") {
    recommendedActions.push("Stop the current talk session before changing models or repairing the runtime.");
  }

  recommendedActions.push(
    "Generate the voice proof-lane draft from System, then run the transcription, Talk and desktop app checks.",
  );

  let postureSummary = `Voice runtime is ${runtime.readiness}, talk is ${status.talk.state}, and wake is ${status.wake.enabled ? status.wake.state : "disabled"}.`;
  if (runtime.readiness === "ready" && runtime.selectedModelId) {
    postureSummary = `Voice runtime is ready on ${runtime.selectedModelId}, talk is ${status.talk.state}, and wake is ${status.wake.enabled ? status.wake.state : "disabled"}.`;
  } else if (runtime.readiness !== "ready" || !runtime.selectedModelId) {
    postureSummary = `Voice is still in recovery posture: runtime ${runtime.readiness}, model ${runtime.selectedModelId ?? "not selected"}, talk ${status.talk.state}, wake ${status.wake.enabled ? status.wake.state : "disabled"}.`;
  }

  return {
    postureSummary,
    blockingIssues,
    recoveryActions,
    recommendedActions: Array.from(new Set(recommendedActions)),
  };
}
