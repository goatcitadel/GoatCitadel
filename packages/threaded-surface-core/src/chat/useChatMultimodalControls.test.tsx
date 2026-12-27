import React, { useState } from "react";
import { act, create as createRenderer, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatAttachmentRecord } from "@goatcitadel/contracts";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiMocks = vi.hoisted(() => ({
  createRealtimeVoiceClientSecret: vi.fn(),
  downloadChatAttachment: vi.fn(),
  fetchVoiceRuntimeStatus: vi.fn(),
  fetchVoiceStatus: vi.fn(),
  fetchVoiceTalkSessions: vi.fn(),
  generateLlmImage: vi.fn(),
  startVoiceTalkSession: vi.fn(),
  stopRealtimeVoiceSession: vi.fn(),
  stopVoiceTalkSession: vi.fn(),
  synthesizeVoice: vi.fn(),
  transcribeVoice: vi.fn(),
  updateVoiceTalkSessionState: vi.fn(),
}));

const microphoneMocks = vi.hoisted(() => ({
  open: vi.fn(),
  close: vi.fn(),
  onFrame: undefined as ((frame: Float32Array) => void) | undefined,
}));

vi.mock("./voice-talk-microphone", () => ({
  isVoiceTalkMicrophoneBlocked: (error: unknown) => error instanceof Error && error.name === "NotAllowedError",
  openVoiceTalkMicrophone: microphoneMocks.open,
}));

const helperMocks = vi.hoisted(() => ({
  fileToBase64: vi.fn(),
}));

vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({
  createRealtimeVoiceClientSecret: apiMocks.createRealtimeVoiceClientSecret,
  downloadChatAttachment: apiMocks.downloadChatAttachment,
  fetchVoiceRuntimeStatus: apiMocks.fetchVoiceRuntimeStatus,
  fetchVoiceStatus: apiMocks.fetchVoiceStatus,
  generateLlmImage: apiMocks.generateLlmImage,
  stopRealtimeVoiceSession: apiMocks.stopRealtimeVoiceSession,
  transcribeVoice: apiMocks.transcribeVoice,
}));

vi.mock("@goatcitadel/mission-control-shared/api/voice", () => ({
  fetchVoiceTalkSessions: apiMocks.fetchVoiceTalkSessions,
  startVoiceTalkSession: apiMocks.startVoiceTalkSession,
  stopVoiceTalkSession: apiMocks.stopVoiceTalkSession,
  synthesizeVoice: apiMocks.synthesizeVoice,
  updateVoiceTalkSessionState: apiMocks.updateVoiceTalkSessionState,
}));

vi.mock("../settings-page-utils", () => ({
  fileToBase64: helperMocks.fileToBase64,
}));

import { useChatMultimodalControls } from "./useChatMultimodalControls";

const openaiProvider = {
  providerId: "openai",
  label: "OpenAI",
  defaultModel: "gpt-image-1",
  models: ["gpt-5.5"],
  capabilities: { imageGenerate: true, imageEdit: true, voiceInput: true, voiceOutput: true },
};

const googleProvider = {
  providerId: "google",
  label: "Google",
  models: ["gemini-3-pro-image-preview"],
  capabilities: { imageGenerate: true, voiceInput: true, voiceOutput: true },
};

interface HarnessApi {
  controls: ReturnType<typeof useChatMultimodalControls>;
  snapshot: () => {
    draft: string;
    uploadedFiles: File[][];
    errors: Array<{ value: string | null; source?: string }>;
    notices: Array<{ message: string; tone?: string }>;
  };
}

let latest: HarnessApi | null = null;
let localStorageState = new Map<string, string>();
const speechSynthesis = {
  cancel: vi.fn(),
  speak: vi.fn(),
};

class FakeFileReader {
  result: string | ArrayBuffer | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;

  readAsDataURL() {
    this.result = "data:image/png;base64,aW1hZ2U=";
    this.onload?.();
  }
}

class FakeDataChannel {
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  close = vi.fn();
}

class FakePeerConnection {
  ontrack: ((event: { streams: MediaStream[] }) => void) | null = null;
  addTrack = vi.fn();
  close = vi.fn();
  dataChannel = new FakeDataChannel();
  createDataChannel = vi.fn(() => this.dataChannel);
  createOffer = vi.fn(async () => ({ type: "offer", sdp: "offer-sdp" }));
  setLocalDescription = vi.fn(async () => undefined);
  setRemoteDescription = vi.fn(async () => undefined);
}

function installRealtimeBrowserMocks() {
  const audioTrack = {
    enabled: true,
    stop: vi.fn(),
  };
  const mediaStream = {
    getAudioTracks: vi.fn(() => [audioTrack]),
    getTracks: vi.fn(() => [audioTrack]),
  };
  const audioElement = {
    autoplay: false,
    remove: vi.fn(),
    setAttribute: vi.fn(),
    srcObject: null as MediaStream | null,
  };
  const peerConnection = new FakePeerConnection();
  const getUserMedia = vi.fn(async () => mediaStream);
  const fetchMock = vi.fn(async () => new Response("answer-sdp", { status: 200 }));
  Object.defineProperty(window, "RTCPeerConnection", {
    configurable: true,
    value: vi.fn(function RTCPeerConnection() {
      return peerConnection;
    }),
  });
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.stubGlobal("document", {
    body: { appendChild: vi.fn() },
    createElement: vi.fn(() => audioElement),
  });
  vi.stubGlobal("fetch", fetchMock);
  return {
    audioElement,
    audioTrack,
    fetchMock,
    getUserMedia,
    mediaStream,
    peerConnection,
  };
}

function installWindow() {
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => localStorageState.get(key) ?? null,
      setItem: (key: string, value: string) => {
        localStorageState.set(key, value);
      },
    },
    speechSynthesis,
    SpeechSynthesisUtterance: class {
      text: string;
      constructor(text: string) {
        this.text = text;
      }
    },
  });
  vi.stubGlobal("FileReader", FakeFileReader);
  vi.stubGlobal("atob", (value: string) => Buffer.from(value, "base64").toString("binary"));
}

function Harness(props: {
  deferVoiceReadiness?: boolean;
  workspaceId?: string;
  draft?: string;
  providerOptions?: (typeof openaiProvider)[];
  selectedProviderId?: string | null;
  routePreflight?: any;
  selectedSessionId?: string | null;
  activeThreadSessionId?: string | null;
  pendingAttachments?: ChatAttachmentRecord[];
  latestAssistantMessageId?: string;
  latestAssistantContent?: string;
  latestAssistantStatus?: "completed" | "running";
  preferredImageProviderId?: string;
  preferredImageModel?: string;
  voiceTalkLoopEnabled?: boolean;
  sendVoiceText?: (text: string) => Promise<void>;
  latestTurn?: { turnId: string; status: "running" | "completed"; userText?: string; replyText?: string } | null;
}) {
  const [draft, setDraft] = useState(props.draft ?? "draw a launch console");
  const uploadedFilesRef = React.useRef<File[][]>([]);
  const errorsRef = React.useRef<Array<{ value: string | null; source?: string }>>([]);
  const noticesRef = React.useRef<Array<{ message: string; tone?: string }>>([]);
  const controls = useChatMultimodalControls({
    workspaceId: props.workspaceId,
    deferVoiceReadiness: props.deferVoiceReadiness,
    providerOptions: (props.providerOptions ?? [openaiProvider, googleProvider]) as never,
    selectedProviderId: props.selectedProviderId === undefined ? "openai" : (props.selectedProviderId ?? undefined),
    preferredImageProviderId: props.preferredImageProviderId,
    preferredImageModel: props.preferredImageModel,
    routePreflight: props.routePreflight ?? null,
    selectedSessionId: props.selectedSessionId === undefined ? "session-1" : props.selectedSessionId,
    activeThreadSessionId: props.activeThreadSessionId === undefined ? "session-1" : props.activeThreadSessionId,
    pendingAttachments: props.pendingAttachments ?? [],
    draft,
    latestAssistantMessageId: props.latestAssistantMessageId ?? "assistant-1",
    latestAssistantContent: props.latestAssistantContent ?? "Ready",
    latestAssistantStatus: props.latestAssistantStatus ?? "completed",
    setDraft,
    setError: (value, source) => {
      errorsRef.current.push({ value, source });
    },
    pushLocalNotice: (message, tone) => {
      noticesRef.current.push({ message, tone });
    },
    uploadAttachments: async (files) => {
      uploadedFilesRef.current.push(files);
      return true;
    },
    voiceTalkLoopEnabled: props.voiceTalkLoopEnabled,
    sendVoiceText: props.sendVoiceText,
    latestTurn: props.latestTurn,
  });

  latest = {
    controls,
    snapshot: () => ({
      draft,
      uploadedFiles: uploadedFilesRef.current,
      errors: errorsRef.current,
      notices: noticesRef.current,
    }),
  };
  return null;
}

async function flushAsyncEffects(cycles = 4) {
  for (let index = 0; index < cycles; index += 1) {
    await Promise.resolve();
  }
}

const renderers = new Set<ReactTestRenderer>();

function create(element: React.ReactElement): ReactTestRenderer {
  const renderer = createRenderer(element);
  renderers.add(renderer);
  return renderer;
}

function unmount(renderer: ReactTestRenderer): void {
  renderers.delete(renderer);
  renderer.unmount();
}

describe("useChatMultimodalControls", () => {
  afterEach(async () => {
    try {
      await act(async () => {
        for (const renderer of renderers) unmount(renderer);
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
  // Spoken replies load the tag reader on demand; load it first so each reply is read inside act().
  beforeAll(async () => {
    // The first click on live voice loads these too, and on a busy computer that took longer than a test may.
    await Promise.all([
      import("@goatcitadel/contracts/voice-reply-tags"),
      import("./multimodal-realtime-voice.js"),
      import("./live-voice-consult.js"),
    ]);
  }, 60_000);

  beforeEach(() => {
    latest = null;
    localStorageState = new Map([["goatcitadel.chat.speak-replies.enabled", "true"]]);
    speechSynthesis.cancel.mockClear();
    speechSynthesis.speak.mockClear();
    Object.values(apiMocks).forEach((mock) => mock.mockReset());
    helperMocks.fileToBase64.mockReset();
    installWindow();
    apiMocks.fetchVoiceStatus.mockResolvedValue({ talk: { activeSessionId: null } });
    apiMocks.fetchVoiceRuntimeStatus.mockResolvedValue({ readiness: "ready", selectedModelId: "whisper-local" });
    apiMocks.createRealtimeVoiceClientSecret.mockResolvedValue({
      provider: "openai-realtime",
      surface: "chat",
      voiceSessionId: "voice-session-1",
      sessionId: "session-1",
      model: "gpt-realtime-2.1",
      voice: "marin",
      status: "ready",
      createdAt: "2026-07-08T00:00:00.000Z",
      clientSecret: {
        value: "ek_test",
      },
    });
    apiMocks.stopRealtimeVoiceSession.mockResolvedValue({
      provider: "openai-realtime",
      state: "stopped",
      apiKeyReady: true,
      model: "gpt-realtime-2.1",
      voice: "marin",
      updatedAt: "2026-07-08T00:01:00.000Z",
    });
    apiMocks.startVoiceTalkSession.mockResolvedValue({});
    apiMocks.stopVoiceTalkSession.mockResolvedValue({});
    helperMocks.fileToBase64.mockResolvedValue("audio-bytes");
    apiMocks.transcribeVoice.mockResolvedValue({ text: "transcribed audio" });
    apiMocks.generateLlmImage.mockResolvedValue({
      operation: "generate",
      data: [{ b64Json: "aW1hZ2U=" }],
    });
    apiMocks.downloadChatAttachment.mockResolvedValue({
      blob: new Blob(["image"], { type: "image/png" }),
      fileName: "input.png",
      mimeType: "image/png",
    });
  });

  it("defers voice reads until disclosure intent while retaining automatic speech and readiness gates", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<Harness deferVoiceReadiness />);
      await flushAsyncEffects();
    });
    expect(apiMocks.fetchVoiceStatus).not.toHaveBeenCalled();
    expect(apiMocks.fetchVoiceRuntimeStatus).not.toHaveBeenCalled();
    expect(latest!.controls.voiceInputAvailable).toBe(false);
    expect(latest!.controls.voiceStatusLabel).toBe("Voice readiness not confirmed");
    expect(latest!.controls.voiceUnavailableReason).toBe("Voice readiness has not been confirmed yet.");
    expect(latest!.controls.speakResponsesEnabled).toBe(true);
    await act(async () => {
      latest!.controls.onMediaControlsOpenChange(true);
      await flushAsyncEffects();
    });
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(apiMocks.fetchVoiceStatus).toHaveBeenCalledTimes(1);
    expect(apiMocks.fetchVoiceRuntimeStatus).toHaveBeenCalledTimes(1);
    expect(latest!.controls.voiceInputAvailable).toBe(true);
    await act(async () => {
      latest!.controls.onMediaControlsOpenChange(false);
      latest!.controls.onMediaControlsOpenChange(true);
      await flushAsyncEffects();
    });
    expect(apiMocks.fetchVoiceStatus).toHaveBeenCalledTimes(1);
    await act(async () => unmount(renderer));
  });

  it("hydrates voice state, stores speech preference, and speaks new completed assistant replies", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<Harness />);
      await flushAsyncEffects();
    });
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    expect(latest!.controls.voiceInputAvailable).toBe(true);
    expect(latest!.controls.voiceOutputAvailable).toBe(true);
    expect(latest!.controls.voiceStatusLabel).toBe("Voice ready · whisper-local");

    act(() => {
      latest!.controls.setSpeakResponsesEnabled(false);
    });
    expect(localStorageState.get("goatcitadel.chat.speak-replies.enabled")).toBe("false");

    act(() => {
      latest!.controls.setSpeakResponsesEnabled(true);
    });
    // The computer's voice is not installed here, so the browser's voice reads the reply.
    apiMocks.synthesizeVoice.mockRejectedValueOnce(new Error("voice not installed"));
    await act(async () => {
      renderer.update(
        <Harness
          latestAssistantMessageId="assistant-2"
          latestAssistantContent="The run is complete."
          latestAssistantStatus="completed"
        />,
      );
      await flushAsyncEffects();
    });
    expect(speechSynthesis.speak).toHaveBeenCalledTimes(1);
    await act(async () => unmount(renderer));
  });

  it("reads a reply with the computer's voice first, speaking only its spoken words", async () => {
    apiMocks.synthesizeVoice.mockRejectedValueOnce(new Error("voice not installed"));
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<Harness />);
      await flushAsyncEffects();
    });
    await act(async () => {
      renderer.update(
        <Harness
          latestAssistantMessageId="assistant-tagged"
          latestAssistantContent={"[[tts]] Pasta tonight.\n\n[[tts:text]]We're having **pasta**.[[/tts:text]]"}
          latestAssistantStatus="completed"
        />,
      );
      await flushAsyncEffects();
    });
    expect(apiMocks.synthesizeVoice).toHaveBeenCalledWith({ text: "We're having pasta." }, expect.any(AbortSignal));
    // The computer's voice was unavailable, so the browser's voice read the same words.
    expect(speechSynthesis.speak).toHaveBeenCalledTimes(1);
    expect(speechSynthesis.speak.mock.calls[0]?.[0]).toMatchObject({ text: "We're having pasta." });
    await act(async () => unmount(renderer));
  });

  it("starts and stops push-to-talk while refreshing voice status", async () => {
    const activeStatus = { talk: { activeSessionId: "talk-1" } };
    apiMocks.fetchVoiceStatus
      .mockResolvedValueOnce({ talk: { activeSessionId: null } })
      .mockResolvedValue(activeStatus);
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<Harness />);
      await flushAsyncEffects();
    });
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    await act(async () => {
      await latest!.controls.handleToggleVoiceTalk();
      await flushAsyncEffects();
    });
    expect(apiMocks.startVoiceTalkSession).toHaveBeenCalledWith({
      mode: "push_to_talk",
      sessionId: "session-1",
    });
    expect(latest!.snapshot().notices).toContainEqual({
      message: "Push-to-talk session started.",
      tone: "success",
    });

    await act(async () => {
      await latest!.controls.handleToggleVoiceTalk();
      await flushAsyncEffects();
    });
    expect(apiMocks.stopVoiceTalkSession).toHaveBeenCalledWith("talk-1");
    await act(async () => unmount(renderer));
  });

  describe("hands-free talk", () => {
    const frame = (amplitude: number) => new Float32Array(1_280).fill(amplitude);
    const hear = (amplitude: number, seconds: number) => {
      for (let index = 0; index < Math.ceil(seconds / 0.08); index += 1) microphoneMocks.onFrame?.(frame(amplitude));
    };
    beforeEach(() => {
      microphoneMocks.open.mockReset();
      microphoneMocks.close.mockReset();
      microphoneMocks.open.mockImplementation(async (onFrame: (frame: Float32Array) => void) => {
        microphoneMocks.onFrame = onFrame;
        return { sampleRate: 16_000, close: microphoneMocks.close };
      });
      apiMocks.fetchVoiceStatus.mockResolvedValue({ talk: { activeSessionId: null } });
      apiMocks.startVoiceTalkSession.mockResolvedValue({ talkSessionId: "talk-9" });
      apiMocks.stopVoiceTalkSession.mockResolvedValue({ talkSessionId: "talk-9", state: "stopped" });
      apiMocks.updateVoiceTalkSessionState.mockResolvedValue({});
      apiMocks.fetchVoiceTalkSessions.mockResolvedValue([]);
    });

    it("flag off keeps push-to-talk status-only", async () => {
      let renderer!: ReactTestRenderer;
      await act(async () => {
        renderer = create(<Harness voiceTalkLoopEnabled={false} sendVoiceText={vi.fn()} />);
        await flushAsyncEffects();
      });
      await act(async () => {
        await latest!.controls.handleToggleVoiceTalk();
        await flushAsyncEffects();
      });
      expect(apiMocks.startVoiceTalkSession).toHaveBeenCalledWith({ mode: "push_to_talk", sessionId: "session-1" });
      expect(microphoneMocks.open).not.toHaveBeenCalled();
      expect(latest!.controls.voiceTalkLoopEnabled).toBe(false);
      expect(latest!.controls.voiceTalkStrip).toBeNull();
      await act(async () => unmount(renderer));
    });

    it("listens hands-free and records the state on the talk session", async () => {
      let renderer!: ReactTestRenderer;
      await act(async () => {
        renderer = create(<Harness voiceTalkLoopEnabled sendVoiceText={vi.fn()} />);
        await flushAsyncEffects();
      });
      await act(async () => {
        await latest!.controls.handleToggleVoiceTalk();
        await flushAsyncEffects();
      });
      expect(microphoneMocks.open).toHaveBeenCalledOnce();
      expect(latest!.controls.voiceTalkStrip).toBe("listening");
      expect(latest!.controls.voiceTalkActive).toBe(true);
      expect(apiMocks.updateVoiceTalkSessionState).toHaveBeenCalledWith("talk-9", "listening");

      await act(async () => {
        await latest!.controls.handleToggleVoiceTalk();
        await flushAsyncEffects();
      });
      expect(microphoneMocks.close).toHaveBeenCalled();
      expect(apiMocks.stopVoiceTalkSession).toHaveBeenCalledWith("talk-9", { keepalive: true });
      expect(latest!.controls.voiceTalkStrip).toBeNull();
      await act(async () => unmount(renderer));
    });

    it("cancels a Talk that is still starting when the desktop window hides", async () => {
      const hostListeners = new Set<(event: MessageEvent) => void>();
      (window as Window & { chrome?: unknown }).chrome = {
        webview: {
          addEventListener: (_type: string, listener: (event: MessageEvent) => void) => hostListeners.add(listener),
          removeEventListener: (_type: string, listener: (event: MessageEvent) => void) =>
            hostListeners.delete(listener),
        },
      };
      let releaseStart!: (value: { talkSessionId: string }) => void;
      apiMocks.startVoiceTalkSession.mockReturnValueOnce(
        new Promise((resolve) => {
          releaseStart = resolve;
        }),
      );
      let renderer!: ReactTestRenderer;
      await act(async () => {
        renderer = create(<Harness voiceTalkLoopEnabled sendVoiceText={vi.fn()} />);
        await flushAsyncEffects();
      });
      let start!: Promise<void>;
      await act(async () => {
        start = latest!.controls.handleToggleVoiceTalk();
        await flushAsyncEffects();
      });
      expect(apiMocks.startVoiceTalkSession).toHaveBeenCalled();
      expect(latest!.controls.voiceTalkActive).toBe(false);
      await act(async () => {
        hostListeners.forEach((listener) =>
          listener({ data: { type: "goatcitadel.host.visibility", hidden: true } } as MessageEvent),
        );
        await flushAsyncEffects();
      });
      await act(async () => {
        releaseStart({ talkSessionId: "talk-9" });
        await start;
        await flushAsyncEffects();
      });
      expect(microphoneMocks.open).not.toHaveBeenCalled();
      expect(apiMocks.stopVoiceTalkSession).toHaveBeenCalledWith("talk-9", { keepalive: true });
      expect(latest!.controls.voiceTalkActive).toBe(false);
      expect(latest!.snapshot().notices).toContainEqual({
        message: "Voice paused while GoatCitadel is hidden. Start it again when you're back.",
        tone: "warning",
      });
      delete (window as Window & { chrome?: unknown }).chrome;
      await act(async () => unmount(renderer));
    });

    it("ends a talk session left running by a closed or reloaded page before starting", async () => {
      apiMocks.fetchVoiceStatus.mockResolvedValue({ talk: { state: "running", activeSessionId: "talk-left-over" } });
      const lastSeen = new Date(Date.now() - 5 * 60_000).toISOString();
      apiMocks.fetchVoiceTalkSessions.mockResolvedValue([
        { talkSessionId: "talk-left-over", state: "running", loopUpdatedAt: lastSeen },
      ]);
      let renderer!: ReactTestRenderer;
      await act(async () => {
        renderer = create(<Harness voiceTalkLoopEnabled sendVoiceText={vi.fn()} />);
        await flushAsyncEffects();
      });
      await act(async () => {
        await latest!.controls.handleToggleVoiceTalk();
        await flushAsyncEffects();
      });
      expect(apiMocks.stopVoiceTalkSession).toHaveBeenCalledWith("talk-left-over", { ifLoopUpdatedAt: lastSeen });
      const stopOrder = apiMocks.stopVoiceTalkSession.mock.invocationCallOrder[0]!;
      expect(stopOrder).toBeLessThan(apiMocks.startVoiceTalkSession.mock.invocationCallOrder[0]!);
      expect(latest!.controls.voiceTalkStrip).toBe("listening");
      expect(latest!.snapshot().errors.filter((entry) => entry.value)).toEqual([]);
      await act(async () => unmount(renderer));
    });

    it("leaves Talk that is live in another tab alone and says so", async () => {
      apiMocks.fetchVoiceStatus.mockResolvedValue({ talk: { state: "running", activeSessionId: "talk-elsewhere" } });
      apiMocks.fetchVoiceTalkSessions.mockResolvedValue([
        { talkSessionId: "talk-elsewhere", state: "running", loopUpdatedAt: new Date().toISOString() },
      ]);
      let renderer!: ReactTestRenderer;
      await act(async () => {
        renderer = create(<Harness voiceTalkLoopEnabled sendVoiceText={vi.fn()} />);
        await flushAsyncEffects();
      });
      await act(async () => {
        await latest!.controls.handleToggleVoiceTalk();
        await flushAsyncEffects();
      });
      expect(apiMocks.stopVoiceTalkSession).not.toHaveBeenCalled();
      expect(apiMocks.startVoiceTalkSession).not.toHaveBeenCalled();
      expect(microphoneMocks.open).not.toHaveBeenCalled();
      expect(latest!.controls.voiceTalkStrip).toBeNull();
      expect(latest!.snapshot().errors.at(-1)?.value).toMatch(/another tab or window/);
      await act(async () => unmount(renderer));
    });

    it("ends Talk here when its session was stopped from another window", async () => {
      apiMocks.updateVoiceTalkSessionState.mockRejectedValue(
        Object.assign(new Error("Talk session talk-9 is stopped."), { status: 409 }),
      );
      let renderer!: ReactTestRenderer;
      await act(async () => {
        renderer = create(<Harness voiceTalkLoopEnabled sendVoiceText={vi.fn()} />);
        await flushAsyncEffects();
      });
      await act(async () => {
        await latest!.controls.handleToggleVoiceTalk();
        await flushAsyncEffects(8);
      });
      expect(microphoneMocks.close).toHaveBeenCalled();
      expect(latest!.controls.voiceTalkStrip).toBeNull();
      expect(latest!.snapshot().errors.at(-1)?.value).toMatch(/ended in another tab or window/);
      expect(latest!.snapshot().errors.at(-1)?.source).toBe("talk");
      await act(async () => unmount(renderer));
    });

    it("keeps talking when its first message creates the conversation", async () => {
      apiMocks.transcribeVoice.mockResolvedValue({ text: "start a plan" });
      let renderer!: ReactTestRenderer;
      const sendVoiceText = vi.fn(async () => {
        // Sending from a new Chat creates the conversation and selects it.
        renderer.update(<Harness voiceTalkLoopEnabled sendVoiceText={sendVoiceText} selectedSessionId="session-new" />);
      });
      await act(async () => {
        renderer = create(<Harness voiceTalkLoopEnabled sendVoiceText={sendVoiceText} selectedSessionId={null} />);
        await flushAsyncEffects();
      });
      await act(async () => {
        await latest!.controls.handleToggleVoiceTalk();
        await flushAsyncEffects();
      });
      await act(async () => {
        hear(0.2, 0.5);
        hear(0, 3.1);
        await flushAsyncEffects(8);
      });
      expect(sendVoiceText).toHaveBeenCalledWith("start a plan");
      expect(microphoneMocks.close).not.toHaveBeenCalled();
      expect(latest!.controls.voiceTalkStrip).toBe("thinking");
      await act(async () => unmount(renderer));
    });

    it("ends Talk and clears the strip when the operator switches conversations", async () => {
      let renderer!: ReactTestRenderer;
      await act(async () => {
        renderer = create(<Harness voiceTalkLoopEnabled sendVoiceText={vi.fn()} />);
        await flushAsyncEffects();
      });
      await act(async () => {
        await latest!.controls.handleToggleVoiceTalk();
        await flushAsyncEffects();
      });
      expect(latest!.controls.voiceTalkStrip).toBe("listening");
      await act(async () => {
        renderer.update(<Harness voiceTalkLoopEnabled sendVoiceText={vi.fn()} selectedSessionId="session-2" />);
        await flushAsyncEffects();
      });
      expect(microphoneMocks.close).toHaveBeenCalled();
      expect(apiMocks.stopVoiceTalkSession).toHaveBeenCalledWith("talk-9", { keepalive: true });
      expect(latest!.controls.voiceTalkStrip).toBeNull();
      await act(async () => unmount(renderer));
    });

    it("shows the blocked strip when the browser refuses the microphone", async () => {
      microphoneMocks.open.mockRejectedValue(Object.assign(new Error("denied"), { name: "NotAllowedError" }));
      let renderer!: ReactTestRenderer;
      await act(async () => {
        renderer = create(<Harness voiceTalkLoopEnabled sendVoiceText={vi.fn()} />);
        await flushAsyncEffects();
      });
      await act(async () => {
        await latest!.controls.handleToggleVoiceTalk();
        await flushAsyncEffects(8);
      });
      expect(latest!.controls.voiceTalkStrip).toBe("blocked");
      expect(latest!.controls.voiceTalkActive).toBe(false);
      expect(apiMocks.stopVoiceTalkSession).toHaveBeenCalledWith("talk-9", { keepalive: true });
      expect(latest!.snapshot().errors.filter((entry) => entry.value)).toEqual([]);
      await act(async () => unmount(renderer));
    });

    it("does not let a failed earlier Talk clear the strip of a newer one", async () => {
      apiMocks.transcribeVoice.mockRejectedValueOnce(new Error("transcription failed"));
      let releaseFirstStop!: () => void;
      apiMocks.stopVoiceTalkSession.mockImplementationOnce(
        () => new Promise((resolve) => (releaseFirstStop = () => resolve({}))),
      );
      let renderer!: ReactTestRenderer;
      await act(async () => {
        renderer = create(<Harness voiceTalkLoopEnabled sendVoiceText={vi.fn()} />);
        await flushAsyncEffects();
      });
      await act(async () => {
        await latest!.controls.handleToggleVoiceTalk();
        await flushAsyncEffects();
      });
      await act(async () => {
        hear(0.2, 0.5);
        hear(0, 3.1);
        await flushAsyncEffects(8);
      });
      expect(latest!.controls.voiceTalkStrip).toBeNull();
      await act(async () => {
        await latest!.controls.handleToggleVoiceTalk();
        await flushAsyncEffects();
      });
      expect(latest!.controls.voiceTalkStrip).toBe("listening");
      await act(async () => {
        releaseFirstStop();
        await flushAsyncEffects(8);
      });
      expect(latest!.controls.voiceTalkStrip).toBe("listening");
      expect(latest!.snapshot().errors.at(-1)?.value ?? null).not.toBe("transcription failed");
      await act(async () => unmount(renderer));
    });

    it("does not show an earlier Talk's error after a newer Talk started and stopped", async () => {
      apiMocks.transcribeVoice.mockRejectedValueOnce(new Error("transcription failed"));
      let releaseFirstStop!: () => void;
      apiMocks.stopVoiceTalkSession.mockImplementationOnce(
        () => new Promise((resolve) => (releaseFirstStop = () => resolve({}))),
      );
      let renderer!: ReactTestRenderer;
      await act(async () => {
        renderer = create(<Harness voiceTalkLoopEnabled sendVoiceText={vi.fn()} />);
        await flushAsyncEffects();
      });
      await act(async () => {
        await latest!.controls.handleToggleVoiceTalk();
        await flushAsyncEffects();
      });
      await act(async () => {
        hear(0.2, 0.5);
        hear(0, 3.1);
        await flushAsyncEffects(8);
      });
      await act(async () => {
        await latest!.controls.handleToggleVoiceTalk();
        await flushAsyncEffects();
      });
      await act(async () => {
        await latest!.controls.handleToggleVoiceTalk();
        await flushAsyncEffects();
      });
      await act(async () => {
        releaseFirstStop();
        await flushAsyncEffects(8);
      });
      expect(latest!.controls.voiceTalkStrip).toBeNull();
      expect(latest!.snapshot().errors.map((entry) => entry.value)).not.toContain("transcription failed");
      await act(async () => unmount(renderer));
    });

    it("sends what was said as a Chat message", async () => {
      apiMocks.transcribeVoice.mockResolvedValue({ text: "what is on my calendar" });
      const sendVoiceText = vi.fn(async () => undefined);
      let renderer!: ReactTestRenderer;
      await act(async () => {
        renderer = create(<Harness voiceTalkLoopEnabled sendVoiceText={sendVoiceText} />);
        await flushAsyncEffects();
      });
      await act(async () => {
        await latest!.controls.handleToggleVoiceTalk();
        await flushAsyncEffects();
      });
      await act(async () => {
        hear(0.2, 0.5);
        hear(0, 3.1);
        await flushAsyncEffects(8);
      });
      expect(apiMocks.transcribeVoice).toHaveBeenCalledWith(expect.objectContaining({ mimeType: "audio/wav" }));
      expect(sendVoiceText).toHaveBeenCalledWith("what is on my calendar");
      expect(latest!.controls.voiceTalkStrip).toBe("thinking");
      await act(async () => unmount(renderer));
    });
  });

  it("starts, mutes, and stops OpenAI Realtime live voice with an ephemeral key", async () => {
    apiMocks.fetchVoiceStatus.mockResolvedValue({
      talk: { activeSessionId: null },
      realtime: {
        provider: "openai-realtime",
        state: "ready",
        apiKeyReady: true,
        model: "gpt-realtime-2.1",
        voice: "marin",
        updatedAt: "2026-07-08T00:00:00.000Z",
      },
    });
    const browser = installRealtimeBrowserMocks();
    await act(async () => {
      create(<Harness />);
      await flushAsyncEffects();
    });

    expect(latest!.controls.liveVoiceAvailable).toBe(true);
    expect(latest!.controls.liveVoiceStatusLabel).toBe("OpenAI Realtime ready · gpt-realtime-2.1");

    await act(async () => {
      await latest!.controls.handleToggleLiveVoice();
      browser.peerConnection.dataChannel.onopen?.();
      browser.peerConnection.dataChannel.onmessage?.({
        data: JSON.stringify({ type: "response.audio.delta" }),
      } as MessageEvent);
      await flushAsyncEffects();
    });

    expect(apiMocks.createRealtimeVoiceClientSecret).toHaveBeenCalledWith({
      surface: "chat",
      sessionId: "session-1",
    });
    expect(browser.getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(browser.fetchMock).toHaveBeenCalledWith(
      "https://api.openai.com/v1/realtime/calls",
      expect.objectContaining({
        method: "POST",
        body: "offer-sdp",
        headers: expect.objectContaining({
          Authorization: "Bearer ek_test",
          "Content-Type": "application/sdp",
        }),
      }),
    );
    expect(browser.peerConnection.setRemoteDescription).toHaveBeenCalledWith({
      type: "answer",
      sdp: "answer-sdp",
    });
    expect(latest!.controls.liveVoiceActive).toBe(true);
    expect(latest!.controls.liveVoiceState).toBe("speaking");

    act(() => {
      latest!.controls.handleToggleLiveVoiceMute();
    });
    expect(browser.audioTrack.enabled).toBe(false);
    expect(latest!.controls.liveVoiceMuted).toBe(true);

    await act(async () => {
      await latest!.controls.handleToggleLiveVoice();
    });
    expect(browser.peerConnection.close).toHaveBeenCalled();
    expect(browser.audioTrack.stop).toHaveBeenCalled();
    expect(browser.audioElement.remove).toHaveBeenCalled();
    expect(apiMocks.stopRealtimeVoiceSession).toHaveBeenCalledWith("voice-session-1");
    expect(latest!.controls.liveVoiceActive).toBe(false);
  });

  it("names the workspace of a new chat, and opens no microphone when live voice is refused there", async () => {
    const browser = installRealtimeBrowserMocks();
    apiMocks.createRealtimeVoiceClientSecret.mockRejectedValueOnce(
      new Error("A Citadel Ward denies chat with OpenAI."),
    );
    await act(async () => {
      create(<Harness workspaceId="workspace-ops" selectedSessionId={null} activeThreadSessionId={null} />);
      await flushAsyncEffects();
    });
    await act(async () => {
      await latest!.controls.handleToggleLiveVoice();
    });

    expect(apiMocks.createRealtimeVoiceClientSecret).toHaveBeenCalledWith({
      surface: "chat",
      workspaceId: "workspace-ops",
    });
    expect(latest!.snapshot().errors.at(-1)?.value).toBe("A Citadel Ward denies chat with OpenAI.");
    expect(browser.getUserMedia).not.toHaveBeenCalled();
    expect(latest!.controls.liveVoiceActive).toBe(false);
  });

  it("can stop after a readiness failure and never starts another session from a stale Stop", async () => {
    const browser = installRealtimeBrowserMocks();
    apiMocks.fetchVoiceStatus.mockResolvedValue({ talk: {}, realtime: { apiKeyReady: true } });
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<Harness />);
      await flushAsyncEffects();
    });
    expect(latest!.controls.liveVoiceAvailable).toBe(true);
    apiMocks.fetchVoiceStatus.mockRejectedValueOnce(new Error("Readiness unavailable"));
    await act(async () => {
      await latest!.controls.handleToggleLiveVoice();
    });
    expect(latest!.controls.liveVoiceAvailable).toBe(false);
    expect(latest!.controls.liveVoiceActive).toBe(true);
    await act(async () => {
      await latest!.controls.handleToggleLiveVoice("stop");
      await latest!.controls.handleToggleLiveVoice("stop");
      await latest!.controls.handleToggleVoiceTalk("stop");
    });
    expect(browser.audioTrack.stop).toHaveBeenCalled();
    expect(browser.getUserMedia).toHaveBeenCalledTimes(1);
    expect(apiMocks.startVoiceTalkSession).not.toHaveBeenCalled();
    expect(latest!.controls.liveVoiceActive).toBe(false);
    await act(async () => unmount(renderer));
  });

  it("cancels a pending OpenAI Realtime start without opening a second session", async () => {
    apiMocks.fetchVoiceStatus.mockResolvedValue({
      talk: { activeSessionId: null },
      realtime: {
        provider: "openai-realtime",
        state: "ready",
        apiKeyReady: true,
        model: "gpt-realtime-2.1",
        voice: "marin",
        updatedAt: "2026-07-08T00:00:00.000Z",
      },
    });
    let resolveToken!: (value: Awaited<ReturnType<typeof apiMocks.createRealtimeVoiceClientSecret>>) => void;
    apiMocks.createRealtimeVoiceClientSecret.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveToken = resolve;
      }),
    );
    const browser = installRealtimeBrowserMocks();
    await act(async () => {
      create(<Harness />);
      await flushAsyncEffects();
    });

    let startPromise!: Promise<void>;
    act(() => {
      startPromise = latest!.controls.handleToggleLiveVoice();
    });
    await flushAsyncEffects();
    expect(latest!.controls.liveVoiceState).toBe("connecting");

    // This scenario cancels after token dispatch. The first-use module may load
    // asynchronously; cancellation during its import has separate coverage.
    await vi.waitFor(() => expect(apiMocks.createRealtimeVoiceClientSecret).toHaveBeenCalledTimes(1));
    await act(async () => {
      await latest!.controls.handleToggleLiveVoice();
      await flushAsyncEffects();
    });
    expect(apiMocks.createRealtimeVoiceClientSecret).toHaveBeenCalledTimes(1);

    resolveToken({
      provider: "openai-realtime",
      surface: "chat",
      voiceSessionId: "voice-session-1",
      sessionId: "session-1",
      model: "gpt-realtime-2.1",
      voice: "marin",
      status: "ready",
      createdAt: "2026-07-08T00:00:00.000Z",
      clientSecret: {
        value: "ek_test",
      },
    });
    await act(async () => {
      await startPromise;
      await flushAsyncEffects();
    });

    expect(apiMocks.stopRealtimeVoiceSession).toHaveBeenCalledWith("voice-session-1");
    expect(browser.getUserMedia).not.toHaveBeenCalled();
    expect(browser.fetchMock).not.toHaveBeenCalled();
    expect(latest!.controls.liveVoiceActive).toBe(false);
    expect(latest!.controls.liveVoiceState).toBe("idle");
  });

  it("treats a partial voice status without talk as inactive instead of crashing", async () => {
    // Well-formed-but-partial gateway response: a stub gateway can return {}
    // for the voice status endpoint, so `talk` may be absent at runtime even
    // though the contract type declares it required.
    apiMocks.fetchVoiceStatus.mockResolvedValue({});
    await act(async () => {
      create(<Harness />);
      await flushAsyncEffects();
    });

    expect(latest!.controls.voiceTalkActive).toBe(false);
    expect(latest!.controls.voiceStatusLabel).toBe("Voice ready · whisper-local");
  });

  it("starts a fresh push-to-talk session when the partial voice status omits talk", async () => {
    apiMocks.fetchVoiceStatus.mockResolvedValue({});
    await act(async () => {
      create(<Harness />);
      await flushAsyncEffects();
    });

    await act(async () => {
      await latest!.controls.handleToggleVoiceTalk();
      await flushAsyncEffects();
    });

    expect(apiMocks.startVoiceTalkSession).toHaveBeenCalledWith({
      mode: "push_to_talk",
      sessionId: "session-1",
    });
    expect(apiMocks.stopVoiceTalkSession).not.toHaveBeenCalled();
  });

  it("transcribes selected audio files into the draft", async () => {
    await act(async () => {
      create(<Harness draft="Existing" />);
      await flushAsyncEffects();
    });

    const audioFile = new File(["audio"], "note.wav", { type: "audio/wav" });
    await act(async () => {
      await latest!.controls.handleAudioFileSelected({ item: () => audioFile } as unknown as FileList);
      await flushAsyncEffects();
    });

    expect(apiMocks.transcribeVoice).toHaveBeenCalledWith({
      bytesBase64: "audio-bytes",
      mimeType: "audio/wav",
    });
    expect(latest!.snapshot().draft).toBe("Existing\n\ntranscribed audio");
    expect(latest!.snapshot().notices).toContainEqual({
      message: "Inserted transcript from note.wav.",
      tone: "success",
    });
  });

  it("generates images with Google fallback, edits referenced images, and reports prompt errors", async () => {
    apiMocks.generateLlmImage
      .mockRejectedValueOnce(new Error("403 organization must be verified for gpt-image-2"))
      .mockResolvedValueOnce({ operation: "generate", data: [{ b64Json: "aW1hZ2U=" }] })
      .mockResolvedValueOnce({ operation: "edit", data: [{ b64Json: "aW1hZ2U=" }] });
    await act(async () => {
      create(
        <Harness
          draft="make this sharper"
          preferredImageProviderId="openai"
          preferredImageModel="gpt-image-2"
          pendingAttachments={[
            {
              attachmentId: "attachment-1",
              fileName: "source.png",
              mimeType: "image/png",
              mediaType: "image",
              sizeBytes: 10,
              createdAt: "2026-05-01T00:00:00.000Z",
            } as ChatAttachmentRecord,
          ]}
        />,
      );
      await flushAsyncEffects();
    });

    await act(async () => {
      await expect(
        latest!.controls.handleGenerateImage({ clearDraftOnSuccess: true, trigger: "auto_send" }),
      ).resolves.toBe(true);
      await flushAsyncEffects();
    });
    expect(apiMocks.generateLlmImage).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ providerId: "openai", model: "gpt-image-2", outputFormat: "png" }),
    );
    expect(apiMocks.generateLlmImage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ providerId: "google", responseFormat: "b64_json" }),
    );
    expect(latest!.snapshot().draft).toBe("");
    expect(latest!.snapshot().uploadedFiles[0]?.[0]).toBeInstanceOf(File);

    await act(async () => {
      create(
        <Harness
          draft="edit this image"
          preferredImageProviderId="openai"
          preferredImageModel="gpt-image-2"
          pendingAttachments={[
            {
              attachmentId: "attachment-1",
              fileName: "source.png",
              mimeType: "image/png",
              mediaType: "image",
              sizeBytes: 10,
              createdAt: "2026-05-01T00:00:00.000Z",
            } as ChatAttachmentRecord,
          ]}
        />,
      );
      await flushAsyncEffects();
    });
    await act(async () => {
      await expect(latest!.controls.handleEditImage()).resolves.toBe(true);
      await flushAsyncEffects();
    });
    expect(apiMocks.downloadChatAttachment).toHaveBeenCalledWith("attachment-1");
    expect(apiMocks.generateLlmImage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        providerId: "openai",
        referenceImages: [
          expect.objectContaining({
            bytesBase64: "aW1hZ2U=",
            fileName: "input.png",
            mimeType: "image/png",
          }),
        ],
      }),
    );

    await act(async () => {
      create(<Harness draft="   " />);
      await flushAsyncEffects();
    });
    await act(async () => {
      await expect(latest!.controls.handleGenerateImage()).resolves.toBe(false);
    });
    expect(latest!.snapshot().errors).toContainEqual({ value: "Add an image prompt first.", source: undefined });
  });

  it("handles no-window setup, unavailable image routes, and provider model edge cases", async () => {
    Reflect.deleteProperty(globalThis, "window");
    await act(async () => {
      create(
        <Harness
          providerOptions={
            [
              {
                providerId: "disabled",
                label: "Disabled",
                disabled: true,
                models: [],
                capabilities: { imageGenerate: true },
              },
              {
                providerId: "text-only",
                label: "Text only",
                defaultModel: "text-model",
                models: [],
                capabilities: { imageGenerate: true },
              },
              {
                providerId: "blocked",
                label: "Blocked",
                defaultModel: "blocked-image",
                models: [],
                capabilities: { imageGenerate: false },
              },
            ] as never
          }
          selectedProviderId="text-only"
        />,
      );
      await flushAsyncEffects();
    });
    expect(latest!.controls.speakResponsesEnabled).toBe(false);
    expect(latest!.controls.imageGenerationAvailable).toBe(false);
    await act(async () => {
      await expect(latest!.controls.handleGenerateImage()).resolves.toBe(false);
    });
    expect(latest!.snapshot().errors).toContainEqual({
      value: "Image generation is unavailable on the current routes.",
      source: "image_generate",
    });

    installWindow();
    await act(async () => {
      create(
        <Harness
          providerOptions={
            [
              {
                providerId: "openai-codex",
                label: "OpenAI Codex",
                defaultModel: "codex-text",
                models: [],
                capabilities: { imageGenerate: true, imageEdit: true },
              },
            ] as never
          }
          selectedProviderId="openai-codex"
          preferredImageProviderId="openai-codex"
          preferredImageModel="custom-image-model"
        />,
      );
      await flushAsyncEffects();
    });
    expect(latest!.controls.imageRouteLabel).toBe("OpenAI Codex / custom-image-model");

    await act(async () => {
      create(
        <Harness
          providerOptions={
            [
              {
                providerId: "custom",
                label: "Custom",
                defaultModel: "custom-image-model",
                models: [],
                capabilities: { imageGenerate: true },
              },
            ] as never
          }
          selectedProviderId="custom"
        />,
      );
      await flushAsyncEffects();
    });
    expect(latest!.controls.imageGenerationAvailable).toBe(false);
  });

  it("covers route fallback selection, non-image attachments, null session voice start, and plain base64 reads", async () => {
    class PlainBase64FileReader {
      result: string | ArrayBuffer | null = "plainbase64";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL() {
        this.onload?.();
      }
    }
    Object.defineProperty(globalThis, "FileReader", {
      configurable: true,
      value: PlainBase64FileReader,
    });

    await act(async () => {
      create(
        <Harness
          providerOptions={[openaiProvider] as never}
          selectedProviderId={null}
          selectedSessionId={null}
          activeThreadSessionId={null}
          routePreflight={{ effectiveProviderId: undefined }}
          pendingAttachments={[
            {
              attachmentId: "attachment-doc",
              fileName: "notes.txt",
              mimeType: "text/plain",
              mediaType: "document",
              sizeBytes: 10,
              createdAt: "2026-05-01T00:00:00.000Z",
            } as ChatAttachmentRecord,
            {
              attachmentId: "attachment-image",
              fileName: "source.bin",
              mimeType: "application/octet-stream",
              mediaType: "image",
              sizeBytes: 10,
              createdAt: "2026-05-01T00:00:00.000Z",
            } as ChatAttachmentRecord,
          ]}
        />,
      );
      await flushAsyncEffects();
    });

    expect(latest!.controls.imageEditAvailable).toBe(true);
    await act(async () => {
      await latest!.controls.handleToggleVoiceTalk();
    });
    expect(apiMocks.startVoiceTalkSession).toHaveBeenCalledWith({ mode: "push_to_talk", sessionId: undefined });

    await act(async () => {
      await expect(latest!.controls.handleEditImage()).resolves.toBe(true);
    });
    expect(apiMocks.generateLlmImage).toHaveBeenCalledWith(
      expect.objectContaining({
        referenceImages: [
          {
            bytesBase64: "plainbase64",
            fileName: "input.png",
            mimeType: "image/png",
          },
        ],
      }),
    );

    await act(async () => {
      create(
        <Harness
          pendingAttachments={[
            {
              attachmentId: "attachment-doc-only",
              fileName: "notes.txt",
              mimeType: "text/plain",
              mediaType: "document",
              sizeBytes: 10,
              createdAt: "2026-05-01T00:00:00.000Z",
            } as ChatAttachmentRecord,
          ]}
        />,
      );
      await flushAsyncEffects();
    });
    expect(latest!.controls.imageEditAvailable).toBe(false);
  });

  it("covers voice runtime failures, unavailable states, cleanup, audio guards, and voice errors", async () => {
    apiMocks.fetchVoiceRuntimeStatus.mockRejectedValueOnce(new Error("voice down"));
    await act(async () => {
      create(<Harness activeThreadSessionId="other-session" />);
      await flushAsyncEffects();
    });
    expect(latest!.controls.voiceInputAvailable).toBe(false);

    apiMocks.fetchVoiceRuntimeStatus.mockResolvedValueOnce({ readiness: "ready" });
    await act(async () => {
      create(<Harness />);
      await flushAsyncEffects();
    });
    expect(latest!.controls.voiceStatusLabel).toBe("Voice runtime ready");

    apiMocks.fetchVoiceRuntimeStatus.mockResolvedValueOnce({ readiness: "broken" });
    await act(async () => {
      create(<Harness />);
      await flushAsyncEffects();
    });
    expect(latest!.controls.voiceStatusLabel).toBe("Voice runtime needs repair");
    expect(latest!.controls.voiceUnavailableReason).toContain("incomplete");

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<Harness latestAssistantMessageId="assistant-cleanup-1" latestAssistantContent="First" />);
      await flushAsyncEffects();
    });
    await act(async () => {
      renderer.update(<Harness latestAssistantMessageId="assistant-cleanup-2" latestAssistantContent="Second" />);
      await flushAsyncEffects();
    });
    await act(async () => {
      unmount(renderer);
      await flushAsyncEffects();
    });
    expect(speechSynthesis.cancel).toHaveBeenCalled();

    apiMocks.startVoiceTalkSession.mockRejectedValueOnce(new Error("talk failed"));
    await act(async () => {
      create(<Harness />);
      await flushAsyncEffects();
    });
    await act(async () => {
      await latest!.controls.handleToggleVoiceTalk();
      await flushAsyncEffects();
    });
    expect(latest!.snapshot().errors).toContainEqual({ value: "talk failed", source: undefined });

    await act(async () => {
      await latest!.controls.handleAudioFileSelected(null);
    });
    latest!.controls.audioInputRef.current = { click: vi.fn(), value: "selected" } as never;
    latest!.controls.handleOpenAudioTranscribe();
    expect(latest!.controls.audioInputRef.current.click).toHaveBeenCalled();

    apiMocks.transcribeVoice.mockRejectedValueOnce(new Error("transcribe failed"));
    const audioFile = new File(["audio"], "broken.wav", { type: "" });
    await act(async () => {
      await latest!.controls.handleAudioFileSelected({ item: () => audioFile } as unknown as FileList);
      await flushAsyncEffects();
    });
    expect(latest!.snapshot().errors).toContainEqual({ value: "transcribe failed", source: undefined });
    expect(latest!.controls.audioInputRef.current?.value).toBe("");
  });

  it("covers image route success labels and generation failure variants", async () => {
    await act(async () => {
      create(<Harness preferredImageProviderId="google" preferredImageModel="gemini-3-pro-image-preview" />);
      await flushAsyncEffects();
    });
    expect(latest!.controls.imageRouteLabel).toBe("Google / gemini-3-pro-image-preview");
    await act(async () => {
      await expect(latest!.controls.handleGenerateImage()).resolves.toBe(true);
      await flushAsyncEffects();
    });
    expect(latest!.snapshot().notices.at(-1)).toEqual({
      message: "Generated image added to the draft attachments via Google / gemini-3-pro-image-preview.",
      tone: "success",
    });
    await act(async () => {
      await expect(latest!.controls.handleEditImage()).resolves.toBe(false);
    });
    expect(latest!.snapshot().errors).toContainEqual({
      value: "Image editing is unavailable on the current image route.",
      source: "image_edit",
    });

    await act(async () => {
      create(<Harness preferredImageProviderId="openai" preferredImageModel="gpt-image-1" />);
      await flushAsyncEffects();
    });
    await act(async () => {
      await expect(latest!.controls.handleGenerateImage()).resolves.toBe(true);
      await flushAsyncEffects();
    });
    expect(latest!.snapshot().notices.at(-1)).toEqual({
      message: "Generated image added to the draft attachments.",
      tone: "success",
    });

    apiMocks.generateLlmImage
      .mockRejectedValueOnce(new Error("verify organization before using gpt-image-2"))
      .mockResolvedValueOnce({
        operation: "generate",
        data: [{ b64Json: "aW1hZ2U=" }],
      });
    await act(async () => {
      create(<Harness preferredImageProviderId="openai" preferredImageModel="gpt-image-2" />);
      await flushAsyncEffects();
    });
    await act(async () => {
      await expect(latest!.controls.handleGenerateImage()).resolves.toBe(true);
      await flushAsyncEffects();
    });
    expect(latest!.snapshot().notices.some((notice) => notice.message.includes("Retrying via Google"))).toBe(true);

    apiMocks.generateLlmImage.mockRejectedValueOnce(new Error("provider offline"));
    await act(async () => {
      create(<Harness preferredImageProviderId="openai" preferredImageModel="gpt-image-2" />);
      await flushAsyncEffects();
    });
    await act(async () => {
      await expect(latest!.controls.handleGenerateImage()).resolves.toBe(false);
    });
    expect(latest!.snapshot().errors).toContainEqual({ value: "provider offline", source: "image_generate" });

    apiMocks.generateLlmImage.mockResolvedValueOnce({ operation: "generate", data: [] });
    await act(async () => {
      create(<Harness preferredImageProviderId="openai" preferredImageModel="gpt-image-2" />);
      await flushAsyncEffects();
    });
    await act(async () => {
      await expect(latest!.controls.handleGenerateImage()).resolves.toBe(false);
    });
    expect(latest!.snapshot().errors).toContainEqual({
      value: "Image generation returned no image payload.",
      source: "image_generate",
    });
  });

  it("reports binary read failures while preparing image edit references", async () => {
    class NonStringFileReader {
      result: string | ArrayBuffer | null = new ArrayBuffer(1);
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL() {
        this.onload?.();
      }
    }
    Object.defineProperty(globalThis, "FileReader", {
      configurable: true,
      value: NonStringFileReader,
    });
    await act(async () => {
      create(
        <Harness
          draft="edit failure"
          preferredImageProviderId="openai"
          preferredImageModel="gpt-image-2"
          pendingAttachments={[
            {
              attachmentId: "attachment-binary",
              fileName: "source.png",
              mimeType: "image/png",
              mediaType: "image",
              sizeBytes: 10,
              createdAt: "2026-05-01T00:00:00.000Z",
            } as ChatAttachmentRecord,
          ]}
        />,
      );
      await flushAsyncEffects();
    });
    await act(async () => {
      await expect(latest!.controls.handleEditImage()).resolves.toBe(false);
    });
    expect(latest!.snapshot().errors).toContainEqual({
      value: "Unable to read binary content.",
      source: "image_edit",
    });
  });

  it("reports FileReader errors while preparing image edit references", async () => {
    class ErrorFileReader {
      result: string | ArrayBuffer | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL() {
        this.onerror?.();
      }
    }
    Object.defineProperty(globalThis, "FileReader", {
      configurable: true,
      value: ErrorFileReader,
    });
    await act(async () => {
      create(
        <Harness
          draft="edit failure"
          preferredImageProviderId="openai"
          preferredImageModel="gpt-image-2"
          pendingAttachments={[
            {
              attachmentId: "attachment-reader-error",
              fileName: "source.png",
              mimeType: "image/png",
              mediaType: "image",
              sizeBytes: 10,
              createdAt: "2026-05-01T00:00:00.000Z",
            } as ChatAttachmentRecord,
          ]}
        />,
      );
      await flushAsyncEffects();
    });
    await act(async () => {
      await expect(latest!.controls.handleEditImage()).resolves.toBe(false);
    });
    expect(latest!.snapshot().errors).toContainEqual({
      value: "Unable to read binary content.",
      source: "image_edit",
    });
  });

  it("admits only one image action before React publishes busy", async () => {
    let renderer!: ReactTestRenderer;
    let release!: (value: unknown) => void;
    apiMocks.generateLlmImage.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    await act(async () => {
      renderer = create(<Harness />);
    });
    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    act(() => {
      first = latest!.controls.handleGenerateImage();
      second = latest!.controls.handleGenerateImage();
    });
    try {
      expect(latest!.controls.imageBusy).toBe(true);
      await flushAsyncEffects();
      expect(apiMocks.generateLlmImage).toHaveBeenCalledTimes(1);
    } finally {
      // Resolve every request even on the expected assertion RED.
      await act(async () => {
        release({ operation: "generate", data: [{ b64Json: "aW1hZ2U=" }] });
        await Promise.all([first, second]);
        unmount(renderer);
      });
      void first;
      void second;
    }
  });

  it("does not upload an old image result after selected-session ownership changes", async () => {
    let renderer!: ReactTestRenderer;
    let release!: (value: unknown) => void;
    apiMocks.generateLlmImage.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    await act(async () => {
      renderer = create(<Harness />);
    });
    let pending!: Promise<boolean>;
    act(() => {
      pending = latest!.controls.handleGenerateImage({ clearDraftOnSuccess: true, trigger: "auto_send" });
    });
    await act(async () => {
      renderer.update(<Harness selectedSessionId="session-2" activeThreadSessionId="session-2" />);
    });
    try {
      await act(async () => {
        release({ operation: "generate", data: [{ b64Json: "aW1hZ2U=" }] });
        await pending;
      });
      expect(latest!.snapshot().uploadedFiles).toEqual([]);
      expect(latest!.snapshot().draft).toBe("draw a launch console");
      await expect(pending).resolves.toBe(false);
    } finally {
      await act(async () => unmount(renderer));
    }
  });

  it("does not insert a transcript into a different selected session", async () => {
    let renderer!: ReactTestRenderer;
    let release!: (value: { text: string }) => void;
    apiMocks.transcribeVoice.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    await act(async () => {
      renderer = create(<Harness draft="Existing" />);
    });
    let pending!: Promise<void>;
    await act(async () => {
      pending = latest!.controls.handleAudioFileSelected({
        item: () => new File(["audio"], "note.wav", { type: "audio/wav" }),
      } as unknown as FileList);
      await flushAsyncEffects();
    });
    expect(latest!.controls.voiceBusy).toBe(true);
    await act(async () => {
      renderer.update(<Harness selectedSessionId="session-2" activeThreadSessionId="session-2" />);
    });
    try {
      await act(async () => {
        release({ text: "old transcript" });
        await pending;
      });
      expect(latest!.snapshot().draft).toBe("Existing");
      expect(latest!.snapshot().notices).not.toContainEqual({
        message: "Inserted transcript from note.wav.",
        tone: "success",
      });
    } finally {
      await act(async () => unmount(renderer));
    }
  });
});
