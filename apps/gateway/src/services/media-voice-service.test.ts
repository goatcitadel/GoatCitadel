import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { VoiceTalkSessionRecord } from "@goatcitadel/contracts";
import { MediaVoiceService, __mediaVoiceServiceInternals, type MediaVoiceDeps } from "./media-voice-service.js";

describe("MediaVoiceService", () => {
  it("normalizes media helper inputs and maps durable media job rows", async () => {
    const row = {
      job_id: "job-1",
      session_id: "session-1",
      attachment_id: "attachment-1",
      job_type: "audio_transcribe",
      status: "ready",
      input_json: '{"language":"en"}',
      output_json: "{not-json",
      error: null,
      created_at: "2026-05-14T20:00:00.000Z",
      updated_at: "2026-05-14T20:01:00.000Z",
      completed_at: "2026-05-14T20:01:00.000Z",
    };

    expect(__mediaVoiceServiceInternals.isRecord(row)).toBe(true);
    expect(__mediaVoiceServiceInternals.isRecord([])).toBe(false);
    expect(__mediaVoiceServiceInternals.isMediaJobRow(row)).toBe(true);
    expect(__mediaVoiceServiceInternals.isMediaJobRow({ ...row, job_id: 1 })).toBe(false);
    expect(__mediaVoiceServiceInternals.toMediaJobRows([row, { bad: true }])).toEqual([row]);
    expect(__mediaVoiceServiceInternals.toMediaJobRows({ not: "rows" })).toEqual([]);
    expect(__mediaVoiceServiceInternals.mapMediaJobRow(row)).toMatchObject({
      jobId: "job-1",
      sessionId: "session-1",
      attachmentId: "attachment-1",
      type: "audio_transcribe",
      status: "ready",
      inputJson: { language: "en" },
      outputJson: {},
      completedAt: "2026-05-14T20:01:00.000Z",
    });
    expect(__mediaVoiceServiceInternals.safeJsonParse("{bad", { fallback: true })).toEqual({ fallback: true });
    expect(__mediaVoiceServiceInternals.parseVoiceCliArgs("  --threads 4   --no-gpu  ")).toEqual([
      "--threads",
      "4",
      "--no-gpu",
    ]);
    expect(__mediaVoiceServiceInternals.parseVoiceCliArgs("   ")).toEqual([]);
    expect(() => __mediaVoiceServiceInternals.decodeStrictBase64("not valid base64!")).toThrow(
      "outside the base64 alphabet",
    );
    expect(__mediaVoiceServiceInternals.validateVoiceTranscriptionPayload(wavBytes(), "audio/wav")).toBeUndefined();
    expect(() =>
      __mediaVoiceServiceInternals.validateVoiceTranscriptionPayload(Buffer.from("not-audio"), "audio/wav"),
    ).toThrow("sniffed text");
    expect(__mediaVoiceServiceInternals.extFromMimeType("audio/wav")).toBe(".wav");
    expect(__mediaVoiceServiceInternals.extFromMimeType("audio/mpeg")).toBe(".mp3");
    expect(__mediaVoiceServiceInternals.extFromMimeType("audio/ogg")).toBe(".ogg");
    expect(__mediaVoiceServiceInternals.extFromMimeType("video/mp4")).toBe(".mp4");
    expect(__mediaVoiceServiceInternals.extFromMimeType("video/webm")).toBe(".webm");
    expect(__mediaVoiceServiceInternals.extFromMimeType("application/octet-stream")).toBe(".bin");
    await expect(
      __mediaVoiceServiceInternals.normalizeAudioForWhisper({
        inputPath: "recording.wav",
        outputPath: "recording-normalized.wav",
        mimeType: "audio/wav",
      }),
    ).resolves.toBe("recording.wav");
    await expect(
      __mediaVoiceServiceInternals.normalizeAudioForWhisper({
        inputPath: "recording.mp3",
        outputPath: "recording-normalized.wav",
        mimeType: "audio/mpeg",
      }),
    ).rejects.toThrow("Audio normalization helper is not configured");
  });

  it("creates previews and reports missing media jobs without starting background work when closing", async () => {
    const getChatAttachment = vi.fn(() => ({
      attachmentId: "attachment-1",
      fileName: "capture.bin",
      mimeType: "application/json",
      analysisStatus: "pending",
      extractPreview: '{"ok":true}',
    }));
    const service = new MediaVoiceService(
      createDeps({
        getChatAttachment,
        gatewaySql: {
          prepare: vi.fn(() => ({
            get: vi.fn(() => undefined),
            run: vi.fn(),
          })),
        } as never,
        isClosing: () => true,
      }),
    );

    await expect(service.getChatAttachmentPreview("attachment-1")).resolves.toMatchObject({
      attachmentId: "attachment-1",
      mediaType: "text",
      analysisStatus: "queued",
    });
    await expect(service.getMediaJob("missing")).rejects.toThrow("Unknown media job: missing");
  });

  it("lists media jobs without binding unused parameters when no session filter is provided", async () => {
    const all = vi.fn(() => []);
    const prepare = vi.fn((_sql: string) => ({
      all,
    }));

    const service = new MediaVoiceService({
      gatewaySql: { prepare } as never,
      storage: {
        systemSettings: {} as never,
        chatAttachments: {
          get: vi.fn(),
        },
      },
      backgroundTasks: new Set(),
      isClosing: () => false,
      publishRealtime: vi.fn(),
      recordDevDiagnostic: vi.fn(),
      readChatAttachmentContent: vi.fn(),
      getChatAttachment: vi.fn(),
    });

    await expect(service.listMediaJobs()).resolves.toEqual([]);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare.mock.calls[0]?.[0]).toContain("FROM media_jobs");
    expect(prepare.mock.calls[0]?.[0]).not.toContain("@sessionId");
    expect(all).toHaveBeenCalledWith();
  });

  it("lists talk sessions without relying on SQLite-only rowid ordering", async () => {
    const expected: VoiceTalkSessionRecord = {
      talkSessionId: "talk-1",
      mode: "push_to_talk",
      state: "stopped",
      createdAt: "2026-04-22T13:00:00.000Z",
      startedAt: "2026-04-22T13:00:00.000Z",
      stoppedAt: "2026-04-22T13:01:00.000Z",
    };
    const all = vi.fn(() => [{ payload_json: JSON.stringify(expected) }]);
    const prepare = vi.fn((_sql: string) => ({
      all,
    }));

    const service = new MediaVoiceService({
      gatewaySql: { prepare } as never,
      storage: {
        systemSettings: {} as never,
        chatAttachments: {
          get: vi.fn(),
        },
      },
      backgroundTasks: new Set(),
      isClosing: () => false,
      publishRealtime: vi.fn(),
      recordDevDiagnostic: vi.fn(),
      readChatAttachmentContent: vi.fn(),
      getChatAttachment: vi.fn(),
    });

    await expect(service.listVoiceTalkSessions(8)).resolves.toEqual([expected]);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare.mock.calls[0]?.[0]).toContain("voice_session_id DESC");
    expect(prepare.mock.calls[0]?.[0]).not.toContain("rowid");
    expect(all).toHaveBeenCalledWith(8);
  });

  it("creates queued media jobs and completes no-attachment jobs in the background queue", async () => {
    const jobs = new Map<string, Record<string, unknown>>();
    const run = vi.fn((params: Record<string, unknown>) => {
      if ("jobType" in params) {
        jobs.set(String(params.jobId), {
          job_id: params.jobId,
          session_id: params.sessionId,
          attachment_id: params.attachmentId,
          job_type: params.jobType,
          status: params.status,
          input_json: params.inputJson,
          output_json: null,
          error: null,
          created_at: params.createdAt,
          updated_at: params.updatedAt,
          completed_at: null,
        });
        return;
      }
      const row = jobs.get(String(params.jobId));
      if (!row) {
        return;
      }
      if (String(params.outputJson ?? "").includes("No attachment supplied")) {
        row.status = "ready";
        row.output_json = params.outputJson;
        row.updated_at = params.updatedAt;
        row.completed_at = params.completedAt;
        return;
      }
      if ("updatedAt" in params) {
        row.status = "running";
        row.updated_at = params.updatedAt;
      }
    });
    const get = vi.fn((jobId: string) => jobs.get(jobId));
    const backgroundTasks = new Set<Promise<unknown>>();
    const service = new MediaVoiceService(
      createDeps({
        backgroundTasks,
        gatewaySql: {
          prepare: vi.fn(() => ({
            get,
            run,
          })),
        } as never,
      }),
    );

    const created = await service.createMediaJob({
      type: "ocr",
      input: { reason: "coverage" },
    });
    expect(created).toMatchObject({
      type: "ocr",
      status: "queued",
      inputJson: { reason: "coverage" },
    });

    await Promise.allSettled([...backgroundTasks]);
    await expect(service.getMediaJob(created.jobId)).resolves.toMatchObject({
      status: "ready",
      outputJson: { message: "No attachment supplied." },
    });
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ status: "queued" }));
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ outputJson: expect.stringContaining("No attachment") }));
  });

  it("keeps admission-denied media work queued and resumes it after restart", async () => {
    const jobs = new Map<string, Record<string, unknown>>();
    const run = vi.fn((params: Record<string, unknown>) => {
      if ("jobType" in params) {
        jobs.set(String(params.jobId), {
          job_id: params.jobId,
          session_id: params.sessionId,
          attachment_id: params.attachmentId,
          job_type: params.jobType,
          status: params.status,
          input_json: params.inputJson,
          output_json: null,
          error: null,
          created_at: params.createdAt,
          updated_at: params.updatedAt,
          completed_at: null,
        });
        return;
      }
      const row = jobs.get(String(params.jobId));
      if (!row) return;
      if (String(params.outputJson ?? "").includes("No attachment supplied")) {
        row.status = "ready";
        row.output_json = params.outputJson;
        row.updated_at = params.updatedAt;
        row.completed_at = params.completedAt;
      } else if ("updatedAt" in params) {
        row.status = "running";
        row.updated_at = params.updatedAt;
      }
    });
    const gatewaySql = {
      prepare: vi.fn((sql: string) => ({
        get: (jobId: string) => jobs.get(jobId),
        all: () =>
          sql.includes("SELECT job_id")
            ? [...jobs.values()].filter((row) => row.status === "queued" || row.status === "running")
            : [],
        run,
      })),
    } as never;
    const deniedTasks = new Set<Promise<unknown>>();
    const deniedRunner = vi.fn(async () => undefined);
    const first = new MediaVoiceService(
      createDeps({
        gatewaySql,
        backgroundTasks: deniedTasks,
        runBackgroundWork: deniedRunner,
      }),
    );

    const created = await first.createMediaJob({ type: "ocr" });
    await Promise.allSettled([...deniedTasks]);
    expect((await first.getMediaJob(created.jobId)).status).toBe("queued");

    const resumedTasks = new Set<Promise<unknown>>();
    const second = new MediaVoiceService(
      createDeps({
        gatewaySql,
        backgroundTasks: resumedTasks,
        runBackgroundWork: async (_label, work) => work(new AbortController().signal),
      }),
    );
    await expect(second.resumeInterruptedMediaJobs()).resolves.toBe(1);
    await Promise.allSettled([...resumedTasks]);
    await expect(second.getMediaJob(created.jobId)).resolves.toMatchObject({
      status: "ready",
      outputJson: { message: "No attachment supplied." },
    });
  });

  it("starts and stops voice talk and wake sessions when the managed runtime is ready", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gc-media-voice-"));
    const runtimeBin = path.join(tempDir, "whisper.exe");
    const modelPath = path.join(tempDir, "model.bin");
    await fs.writeFile(runtimeBin, "bin", "utf8");
    await fs.writeFile(modelPath, "model", "utf8");
    const env = {
      GOATCITADEL_WHISPER_CPP_BIN: process.env.GOATCITADEL_WHISPER_CPP_BIN,
      GOATCITADEL_WHISPER_CPP_MODEL_PATH: process.env.GOATCITADEL_WHISPER_CPP_MODEL_PATH,
    };
    process.env.GOATCITADEL_WHISPER_CPP_BIN = runtimeBin;
    process.env.GOATCITADEL_WHISPER_CPP_MODEL_PATH = modelPath;
    try {
      const voiceRows = new Map<string, { payload_json: string }>();
      const run = vi.fn((params: Record<string, unknown>) => {
        if ("payloadJson" in params && "voiceSessionId" in params) {
          voiceRows.set(String(params.talkSessionId), { payload_json: String(params.payloadJson) });
          return;
        }
        if ("payloadJson" in params && "talkSessionId" in params) {
          voiceRows.set(String(params.talkSessionId), { payload_json: String(params.payloadJson) });
        }
      });
      const get = vi.fn((talkSessionId: string) => voiceRows.get(talkSessionId));
      const all = vi.fn(() => [...voiceRows.values()]);
      const publishRealtime = vi.fn();
      const service = new MediaVoiceService(
        createDeps({
          publishRealtime,
          gatewaySql: {
            prepare: vi.fn((sql: string) => ({
              all,
              get,
              run: sql.includes("UPDATE voice_sessions") || sql.includes("INSERT INTO voice_sessions") ? run : vi.fn(),
            })),
          } as never,
        }),
      );

      const talk = await service.startTalkSession({ mode: "wake", sessionId: "session-1" });
      expect(talk).toMatchObject({
        mode: "wake",
        state: "running",
        sessionId: "session-1",
      });
      await expect(service.listVoiceTalkSessions(5)).resolves.toHaveLength(1);
      await expect(service.stopTalkSession(talk.talkSessionId)).resolves.toMatchObject({
        talkSessionId: talk.talkSessionId,
        state: "stopped",
      });

      await expect(service.startVoiceWake()).rejects.toThrow("GoatCitadel has no wake word");
      await expect(service.getVoiceStatus()).resolves.toMatchObject({
        wake: { enabled: false, state: "stopped", model: "none" },
      });
      await expect(service.stopVoiceWake()).resolves.toMatchObject({
        enabled: false,
        state: "stopped",
      });
      expect(publishRealtime).toHaveBeenCalledWith(
        "system",
        "voice",
        expect.objectContaining({ type: "voice_talk_started" }),
      );
    } finally {
      process.env.GOATCITADEL_WHISPER_CPP_BIN = env.GOATCITADEL_WHISPER_CPP_BIN;
      process.env.GOATCITADEL_WHISPER_CPP_MODEL_PATH = env.GOATCITADEL_WHISPER_CPP_MODEL_PATH;
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("records voice transcription diagnostics and rejects empty or unconfigured audio", async () => {
    const recordDevDiagnostic = vi.fn();
    const systemSettings = createSystemSettings();
    const service = new MediaVoiceService(createDeps({ recordDevDiagnostic, systemSettings }));
    const env = {
      GOATCITADEL_WHISPER_CPP_BIN: process.env.GOATCITADEL_WHISPER_CPP_BIN,
    };
    process.env.GOATCITADEL_WHISPER_CPP_BIN = process.execPath;

    try {
      await expect(service.transcribeVoice({ bytesBase64: "" })).rejects.toThrow("Base64 payload is empty");
      await expect(service.transcribeVoice({ bytesBase64: "AAAA", mimeType: "text/plain" })).rejects.toThrow(
        "requires audio or video",
      );
      await expect(
        service.transcribeVoice({
          bytesBase64: wavBytes().toString("base64"),
          mimeType: "audio/wav",
          language: " en ",
        }),
      ).rejects.toThrow("Local STT failed");
    } finally {
      process.env.GOATCITADEL_WHISPER_CPP_BIN = env.GOATCITADEL_WHISPER_CPP_BIN;
    }

    expect(recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        category: "voice",
        event: "voice.transcribe.start",
      }),
    );
    // Async execFile rejects when the (here: non-whisper) binary exits non-zero;
    // the service records an error status. We assert the stable state rather than
    // the platform-dependent underlying message (previously coupled to the
    // execFileSync "Command failed" string).
    expect(systemSettings.set).toHaveBeenCalledWith(
      "voice_status_v1",
      expect.objectContaining({
        state: "error",
        lastError: expect.any(String),
      }),
    );
  });

  it("keeps Google Meet voice sessions blocked until auth and transport prerequisites are ready", async () => {
    const systemSettings = createSystemSettings();
    const publishRealtime = vi.fn();
    const recordDevDiagnostic = vi.fn();
    const service = new MediaVoiceService(createDeps({ systemSettings, publishRealtime, recordDevDiagnostic }));

    const session = await service.startGoogleMeetSession({
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      displayName: "Ops Review",
      userStartConfirmed: true,
    });

    expect(session.state).toBe("blocked");
    expect(session.failureReason).toMatch(/OAuth profile/i);
    expect(session.prerequisites.find((item) => item.id === "oauth_profile")?.ready).toBe(false);
    expect(recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        category: "meet",
        event: "meet.session",
        level: "warn",
        runtimeKind: "meet.session",
        runtimeStatus: "blocked",
        meetingSessionId: session.sessionId,
      }),
    );
    expect(publishRealtime).toHaveBeenCalledWith(
      "system",
      "voice",
      expect.objectContaining({
        type: "google_meet_session_started",
        state: "blocked",
      }),
    );
  });

  it("streams Google Meet transcript chunks, consult handoff, and cleanup state", async () => {
    const systemSettings = createSystemSettings();
    const publishRealtime = vi.fn();
    const service = new MediaVoiceService(createDeps({ systemSettings, publishRealtime }));
    const env = {
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    };
    process.env.OPENAI_API_KEY = "test-key";
    try {
      const session = await service.startGoogleMeetSession({
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        accountRef: "google:operator",
        userStartConfirmed: true,
        browserTransportReady: true,
        audioTransportReady: true,
      });
      expect(session.state).toBe("running");
      expect(session.prerequisites.find((item) => item.id === "browser_transport")?.message).toMatch(/WebRTC/i);
      expect(session.prerequisites.find((item) => item.id === "audio_transport")?.message).toMatch(/available/i);

      const withTranscript = await service.appendGoogleMeetTranscriptChunk(session.sessionId, {
        text: "We should review the dashboard plugin states.",
        final: true,
        provider: "openai-realtime",
      });
      expect(withTranscript.transcript).toHaveLength(1);

      const withHandoff = await service.createGoogleMeetConsultHandoff(session.sessionId, { target: "cowork" });
      expect(withHandoff.state).toBe("consulting");
      expect(withHandoff.consultHandoff?.target).toBe("chat");
      expect(withHandoff.consultHandoff?.transcriptChunkIds).toHaveLength(1);

      const stopped = await service.stopGoogleMeetSession(session.sessionId);
      expect(stopped.state).toBe("stopped");
      expect(stopped.cleanup).toMatchObject({
        stoppedTransport: true,
        releasedAudio: true,
      });
      expect(publishRealtime).toHaveBeenCalledWith(
        "system",
        "voice",
        expect.objectContaining({
          type: "google_meet_session_stopped",
          sessionId: session.sessionId,
        }),
      );
    } finally {
      process.env.OPENAI_API_KEY = env.OPENAI_API_KEY;
    }
  });

  it("creates OpenAI Realtime client secrets without exposing the standard API key", async () => {
    const systemSettings = createSystemSettings();
    const publishRealtime = vi.fn();
    const recordDevDiagnostic = vi.fn();
    const service = new MediaVoiceService(createDeps({ systemSettings, publishRealtime, recordDevDiagnostic }));
    const env = {
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      GOATCITADEL_OPENAI_REALTIME_MODEL: process.env.GOATCITADEL_OPENAI_REALTIME_MODEL,
      GOATCITADEL_OPENAI_REALTIME_VOICE: process.env.GOATCITADEL_OPENAI_REALTIME_VOICE,
    };
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ value: "ek_test", expires_at: 1_783_468_800 })));
    process.env.OPENAI_API_KEY = "sk-test-secret";
    delete process.env.GOATCITADEL_OPENAI_REALTIME_MODEL;
    delete process.env.GOATCITADEL_OPENAI_REALTIME_VOICE;
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    try {
      const response = await service.createRealtimeVoiceClientSecret({
        surface: "chat",
        sessionId: "session-1",
      });

      expect(response).toMatchObject({
        provider: "openai-realtime",
        surface: "chat",
        sessionId: "session-1",
        model: "gpt-realtime-2.1",
        voice: "marin",
        status: "ready",
        clientSecret: {
          value: "ek_test",
          expiresAt: "2026-07-08T00:00:00.000Z",
        },
      });
      expect(JSON.stringify(response)).not.toContain("sk-test-secret");
      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.openai.com/v1/realtime/client_secrets",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            Authorization: "Bearer sk-test-secret",
            "OpenAI-Safety-Identifier": expect.stringMatching(/^gc_[a-f0-9]{64}$/),
          }),
        }),
      );
      const requestBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
      expect(requestBody.session).toMatchObject({
        type: "realtime",
        model: "gpt-realtime-2.1",
        audio: {
          output: {
            voice: "marin",
          },
        },
      });
      expect(systemSettings.set).toHaveBeenCalledWith(
        "voice_realtime_status_v1",
        expect.objectContaining({
          state: "ready",
          apiKeyReady: true,
          activeVoiceSessionId: response.voiceSessionId,
        }),
      );
      expect(publishRealtime).toHaveBeenCalledWith(
        "system",
        "voice",
        expect.objectContaining({
          type: "openai_realtime_client_secret_created",
          voiceSessionId: response.voiceSessionId,
        }),
      );
      expect(recordDevDiagnostic).toHaveBeenCalledWith(
        expect.objectContaining({
          category: "voice",
          event: "voice.realtime.client_secret.created",
        }),
      );
      const stopped = await service.stopRealtimeVoiceSession(response.voiceSessionId);
      expect(stopped).toMatchObject({
        provider: "openai-realtime",
        state: "stopped",
        apiKeyReady: true,
        model: "gpt-realtime-2.1",
        voice: "marin",
      });
      expect(stopped.activeVoiceSessionId).toBeUndefined();
      const lastStatusWrite = systemSettings.set.mock.calls.at(-1)?.[1] as
        | { activeVoiceSessionId?: string; state?: string }
        | undefined;
      expect(lastStatusWrite).toMatchObject({ state: "stopped" });
      expect(lastStatusWrite?.activeVoiceSessionId).toBeUndefined();
      expect(publishRealtime).toHaveBeenCalledWith(
        "system",
        "voice",
        expect.objectContaining({
          type: "openai_realtime_voice_stopped",
          voiceSessionId: response.voiceSessionId,
        }),
      );
    } finally {
      restoreEnvValue("OPENAI_API_KEY", env.OPENAI_API_KEY);
      restoreEnvValue("GOATCITADEL_OPENAI_REALTIME_MODEL", env.GOATCITADEL_OPENAI_REALTIME_MODEL);
      restoreEnvValue("GOATCITADEL_OPENAI_REALTIME_VOICE", env.GOATCITADEL_OPENAI_REALTIME_VOICE);
      globalThis.fetch = originalFetch;
    }
  });

  it("blocks OpenAI Realtime client-secret minting when OPENAI_API_KEY is missing", async () => {
    const systemSettings = createSystemSettings();
    const service = new MediaVoiceService(createDeps({ systemSettings }));
    const env = {
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    };
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn();
    delete process.env.OPENAI_API_KEY;
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    try {
      await expect(service.createRealtimeVoiceClientSecret({ surface: "chat" })).rejects.toThrow(
        "No OpenAI API key: add one under Settings › Providers › OpenAI, or set OPENAI_API_KEY.",
      );
      expect(fetchMock).not.toHaveBeenCalled();
      expect(systemSettings.set).toHaveBeenCalledWith(
        "voice_realtime_status_v1",
        expect.objectContaining({
          state: "missing_api_key",
          apiKeyReady: false,
        }),
      );
    } finally {
      restoreEnvValue("OPENAI_API_KEY", env.OPENAI_API_KEY);
      globalThis.fetch = originalFetch;
    }
  });

  it("uses the OpenAI key saved in Settings › Providers when OPENAI_API_KEY is unset", async () => {
    const systemSettings = createSystemSettings();
    const resolveOpenAIApiKey = vi.fn(() => " sk-from-keychain ");
    const service = new MediaVoiceService({ ...createDeps({ systemSettings }), resolveOpenAIApiKey });
    const env = {
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    };
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ value: "ek_test", expires_at: 1_783_468_800 })));
    delete process.env.OPENAI_API_KEY;
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    try {
      await expect(service.getVoiceStatus()).resolves.toMatchObject({
        realtime: { state: expect.not.stringMatching(/^missing_api_key$/), apiKeyReady: true },
      });
      await service.createRealtimeVoiceClientSecret({ surface: "chat" });
      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.openai.com/v1/realtime/client_secrets",
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: "Bearer sk-from-keychain" }),
        }),
      );
      expect(
        service
          .getGoogleMeetPrerequisiteStatus({ provider: "openai-realtime", userStartConfirmed: false })
          .prerequisites.find((item) => item.id === "provider_key")?.ready,
      ).toBe(true);
    } finally {
      restoreEnvValue("OPENAI_API_KEY", env.OPENAI_API_KEY);
      globalThis.fetch = originalFetch;
    }
  });

  it("starts no new live voice session once the daily spending limit is reached", async () => {
    const service = new MediaVoiceService({
      ...createDeps(),
      resolveOpenAIApiKey: () => "test-key",
      readDailySpendingStop: async () => "Today's spending limit is reached.",
    });
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    try {
      await expect(service.createRealtimeVoiceClientSecret({ surface: "chat" })).rejects.toMatchObject({
        message: "Today's spending limit is reached.",
        statusCode: 429,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it.each([
    ["deny", "A Citadel Ward denies chat with OpenAI, so live voice can't start."],
    [
      "route_local",
      "A Citadel Ward requires chats to stay on a local model, so live voice can't start. It sends audio to OpenAI.",
    ],
  ] as const)("starts no live voice session for a chat whose Citadel has a %s rule", async (effect, message) => {
    const deps = createDeps();
    const service = new MediaVoiceService({
      ...deps,
      storage: { ...deps.storage, ...createWardStorage(effect) } as never,
      resolveOpenAIApiKey: () => "test-key",
    });
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ value: "ek_test", expires_at: 1_783_468_800 })));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    try {
      for (const scope of [
        { sessionId: "session-ops" },
        // A new chat has no session yet, so the request names its workspace.
        { workspaceId: "workspace-ops" },
        // The session's own workspace wins over the one the caller names.
        { sessionId: "session-ops", workspaceId: "workspace-other" },
      ]) {
        await expect(service.createRealtimeVoiceClientSecret({ surface: "chat", ...scope })).rejects.toMatchObject({
          message,
          statusCode: 400,
        });
      }
      expect(fetchMock).not.toHaveBeenCalled();
      await expect(
        service.createRealtimeVoiceClientSecret({ surface: "chat", workspaceId: "workspace-other" }),
      ).resolves.toMatchObject({ status: "ready" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("starts live voice when the chat's Citadel only has rules for other providers", async () => {
    const deps = createDeps();
    const service = new MediaVoiceService({
      ...deps,
      storage: { ...deps.storage, ...createWardStorage("deny", "model.chat.moonshot") } as never,
      resolveOpenAIApiKey: () => "test-key",
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify({ value: "ek_test", expires_at: 1_783_468_800 })),
    ) as unknown as typeof fetch;
    try {
      await expect(
        service.createRealtimeVoiceClientSecret({ surface: "chat", sessionId: "session-ops" }),
      ).resolves.toMatchObject({ status: "ready" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("reports missing_api_key when neither Providers nor OPENAI_API_KEY has a key", async () => {
    const service = new MediaVoiceService({ ...createDeps(), resolveOpenAIApiKey: () => undefined });
    const env = {
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    };
    delete process.env.OPENAI_API_KEY;
    try {
      await expect(service.getVoiceStatus()).resolves.toMatchObject({
        realtime: {
          state: "missing_api_key",
          apiKeyReady: false,
          lastError: "No OpenAI API key: add one under Settings › Providers › OpenAI, or set OPENAI_API_KEY.",
        },
      });
    } finally {
      restoreEnvValue("OPENAI_API_KEY", env.OPENAI_API_KEY);
    }
  });

  it("falls back to OPENAI_API_KEY when the config has no OpenAI provider", async () => {
    const service = new MediaVoiceService({ ...createDeps(), resolveOpenAIApiKey: () => undefined });
    const env = {
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    };
    process.env.OPENAI_API_KEY = "sk-env-only";
    try {
      await expect(service.getVoiceStatus()).resolves.toMatchObject({
        realtime: { apiKeyReady: true },
      });
      expect(
        service
          .getGoogleMeetPrerequisiteStatus({ provider: "openai-realtime", userStartConfirmed: false })
          .prerequisites.find((item) => item.id === "provider_key")?.ready,
      ).toBe(true);
    } finally {
      restoreEnvValue("OPENAI_API_KEY", env.OPENAI_API_KEY);
    }
  });

  it("reports Google Meet prerequisite status for Mission Control before start", () => {
    const service = new MediaVoiceService(createDeps());
    const env = {
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    };
    process.env.OPENAI_API_KEY = "test-key";
    try {
      const blocked = service.getGoogleMeetPrerequisiteStatus({
        provider: "openai-realtime",
        userStartConfirmed: false,
      });
      expect(blocked.state).toBe("blocked");
      expect(blocked.authProfile.source).toBe("missing");
      expect(blocked.prerequisites.find((item) => item.id === "oauth_profile")?.ready).toBe(false);

      const ready = service.getGoogleMeetPrerequisiteStatus({
        accountRef: "google:operator",
        provider: "openai-realtime",
        userStartConfirmed: true,
        browserTransportReady: true,
        audioTransportReady: true,
      });
      expect(ready.ready).toBe(true);
      expect(ready.authProfile).toMatchObject({
        available: true,
        source: "oauth_thread",
      });
    } finally {
      process.env.OPENAI_API_KEY = env.OPENAI_API_KEY;
    }
  });
});

function createDeps(
  overrides: {
    systemSettings?: ReturnType<typeof createSystemSettings>;
    publishRealtime?: ReturnType<typeof vi.fn>;
    recordDevDiagnostic?: ReturnType<typeof vi.fn>;
    getChatAttachment?: ReturnType<typeof vi.fn>;
    backgroundTasks?: Set<Promise<unknown>>;
    gatewaySql?: never;
    isClosing?: () => boolean;
    runBackgroundWork?: MediaVoiceDeps["runBackgroundWork"];
  } = {},
) {
  return {
    gatewaySql: overrides.gatewaySql ?? ({ prepare: vi.fn() } as never),
    storage: {
      systemSettings: overrides.systemSettings ?? createSystemSettings(),
      chatAttachments: {
        get: vi.fn(),
      },
    },
    backgroundTasks: overrides.backgroundTasks ?? new Set(),
    isClosing: overrides.isClosing ?? (() => false),
    ...(overrides.runBackgroundWork ? { runBackgroundWork: overrides.runBackgroundWork } : {}),
    publishRealtime: overrides.publishRealtime ?? vi.fn(),
    recordDevDiagnostic: overrides.recordDevDiagnostic ?? vi.fn(),
    readChatAttachmentContent: vi.fn(),
    getChatAttachment: overrides.getChatAttachment ?? vi.fn(),
  };
}

/** "session-ops" is a chat in "workspace-ops", whose Citadel has this one rule. Other workspaces have none. */
function createWardStorage(effect: "deny" | "route_local", actionPattern = "model.chat.*") {
  return {
    workspaces: {
      find: vi.fn(async (workspaceId: string) =>
        workspaceId === "workspace-ops" ? { citadelId: "citadel-ops" } : undefined,
      ),
    },
    citadels: {
      listWards: vi.fn(async (citadelId: string) =>
        citadelId === "citadel-ops" ? [{ name: "Rule", actionPattern, effect }] : [],
      ),
    },
    chatSessionMeta: {
      get: vi.fn(async (sessionId: string) =>
        sessionId === "session-ops" ? { workspaceId: "workspace-ops" } : undefined,
      ),
    },
  };
}

function wavBytes() {
  return Buffer.from("524946462400000057415645666d7420", "hex");
}

function createSystemSettings() {
  const values = new Map<string, unknown>();
  return {
    get: vi.fn((key: string) => {
      if (!values.has(key)) {
        return undefined;
      }
      return { value: values.get(key) };
    }),
    set: vi.fn((key: string, value: unknown) => {
      values.set(key, value);
    }),
  };
}

function restoreEnvValue(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = value;
}
