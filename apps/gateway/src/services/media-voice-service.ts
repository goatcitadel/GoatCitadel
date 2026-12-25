/* eslint-disable max-lines -- Media, voice, and Meet session orchestration stay grouped until their shared state model is split. */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type {
  ChatAttachmentMediaType,
  ChatAttachmentPreviewResponse,
  ChatAttachmentRecord,
  GoogleMeetCleanupResult,
  GoogleMeetConsultHandoff,
  GoogleMeetPrerequisiteStatusRequest,
  GoogleMeetPrerequisiteStatusResponse,
  GoogleMeetSessionRecord,
  GoogleMeetSessionStartRequest,
  GoogleMeetTranscriptChunk,
  MediaCreateJobRequest,
  MediaJobRecord,
  OpenAIRealtimeClientSecretRequest,
  OpenAIRealtimeClientSecretResponse,
  OpenAIRealtimeVoiceStatus,
  VoiceKokoroInstallRequest,
  VoiceRuntimeInstallRequest,
  VoiceRuntimeStatus,
  VoiceSpokenReplyChoiceRequest,
  VoiceStatus,
  VoiceTalkLoopState,
  VoiceTalkSessionRecord,
  VoiceTalkSessionStopRequest,
  VoiceSynthesizeRequest,
  VoiceSynthesizeResponse,
  VoiceTranscribeResponse,
  VoiceTtsStatus,
} from "@goatcitadel/contracts";
import {
  installManagedVoiceRuntime,
  removeManagedVoiceModel,
  selectManagedVoiceModel,
} from "../voice-runtime/installer.js";
import { KokoroRuntime } from "../voice-runtime/kokoro-runtime.js";
import { getManagedVoiceRuntimeStatus } from "../voice-runtime/status.js";
import { synthesizeSpeech as synthesizeSpeechImpl, type SynthesizeSpeechInput } from "./media-voice-tts.js";
import { installVoiceTtsRuntime, readVoiceTtsStatus } from "./voice-tts-runtime.js";
import {
  OpenAIRealtimeVoiceError,
  OpenAIRealtimeVoiceService,
  normalizeRealtimeModel,
  normalizeRealtimeVoice,
} from "./openai-realtime-voice-service.js";
import { buildVoiceControlStartFailure } from "./voice-control-guard.js";
import { VoiceTalkStopRefusedError } from "./media-voice-talk-errors.js";
import { trackBackgroundTask } from "./background-scheduler.js";
import type { AsyncGatewaySqlRepository, AsyncStorage } from "@goatcitadel/storage";

export { VoiceTalkStopRefusedError };

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const VOICE_STATUS_SETTING_KEY = "voice_status_v1";
const VOICE_WAKE_STATUS_SETTING_KEY = "voice_wake_status_v1";
const VOICE_REALTIME_STATUS_SETTING_KEY = "voice_realtime_status_v1";
const OPENAI_REALTIME_MISSING_KEY_MESSAGE =
  "No OpenAI API key: add one under Settings › Providers › OpenAI, or set OPENAI_API_KEY.";
const GOOGLE_MEET_SESSIONS_SETTING_KEY = "google_meet_voice_sessions_v1";
const DEFAULT_VOICE_PROVIDER: VoiceTranscribeResponse["provider"] = "whisper.cpp";

/**
 * Bound external-process work so a hung tool cannot block the request path
 * forever. ffmpeg only re-muxes a short clip to 16kHz mono WAV, so a tight
 * bound is fine; whisper transcription can legitimately run for a while, so it
 * gets a generous-but-finite ceiling. On timeout `execFile` kills the child
 * and rejects, which we surface as a clean transcription error.
 */
const FFMPEG_CONVERT_TIMEOUT_MS = 30_000;
const WHISPER_TRANSCRIBE_TIMEOUT_MS = 120_000;
const EXTERNAL_PROCESS_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

interface MediaJobRow {
  job_id: string;
  session_id: string | null;
  attachment_id: string | null;
  job_type: MediaJobRecord["type"];
  status: MediaJobRecord["status"];
  input_json: string | null;
  output_json: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

interface DevDiagnosticInput {
  level: "debug" | "info" | "warn" | "error";
  category: string;
  event: string;
  message: string;
  context?: Record<string, unknown>;
  meetingSessionId?: string;
  durationMs?: number;
  runtimeKind?: string;
  runtimeStatus?: "started" | "running" | "completed" | "failed" | "cancelled" | "blocked" | "degraded";
  runtimeError?: {
    name?: string;
    message: string;
    code?: string;
    retryable?: boolean;
  };
}

// ---------------------------------------------------------------------------
// Dependencies injected by GatewayService
// ---------------------------------------------------------------------------

export interface MediaVoiceDeps {
  readonly gatewaySql: AsyncGatewaySqlRepository;
  readonly storage: Pick<AsyncStorage, "systemSettings" | "chatAttachments">;
  readonly backgroundTasks: Set<Promise<unknown>>;
  readonly runBackgroundWork?: <T>(label: string, work: (signal: AbortSignal) => Promise<T>) => Promise<T | undefined>;
  readonly isClosing: () => boolean;
  readonly publishRealtime: (eventType: string, source: string, payload: Record<string, unknown>) => Promise<unknown>;
  readonly recordDevDiagnostic: (input: DevDiagnosticInput) => void | Promise<void>;
  readonly readChatAttachmentContent: (attachmentId: string) => Promise<{
    record: ChatAttachmentRecord;
    fullPath: string;
    bytes: Buffer;
  }>;
  readonly getChatAttachment: (attachmentId: string) => Promise<ChatAttachmentRecord>;
  /** The OpenAI provider's key as chat resolves it (keychain, then its env var, then inline config). */
  readonly resolveOpenAIApiKey?: () => string | undefined;
  /** Why the operator's daily spending limit stops paid work now. Live voice cost is not recorded, so only its start can be held. */
  readonly readDailySpendingStop?: () => Promise<string | undefined>;
}

// ---------------------------------------------------------------------------
// Helpers (moved from gateway-service.ts module scope)
// ---------------------------------------------------------------------------

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function throwIfAborted(signal: AbortSignal | undefined, message: string): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new Error(message);
}

export const __mediaVoiceServiceInternals = {
  decodeStrictBase64,
  extFromMimeType,
  isMediaJobRow,
  isRecord,
  mapMediaJobRow,
  normalizeAudioForWhisper,
  parseVoiceCliArgs,
  validateVoiceTranscriptionPayload,
  safeJsonParse,
  toMediaJobRows,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function mapMediaJobRow(row: MediaJobRow): MediaJobRecord {
  return {
    jobId: row.job_id,
    sessionId: row.session_id ?? undefined,
    attachmentId: row.attachment_id ?? undefined,
    type: row.job_type,
    status: row.status,
    inputJson: row.input_json ? safeJsonParse<Record<string, unknown>>(row.input_json, {}) : undefined,
    outputJson: row.output_json ? safeJsonParse<Record<string, unknown>>(row.output_json, {}) : undefined,
    error: row.error ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at ?? undefined,
  };
}

function isMediaJobRow(value: unknown): value is MediaJobRow {
  return (
    isRecord(value) &&
    typeof value.job_id === "string" &&
    (typeof value.session_id === "string" || value.session_id === null) &&
    (typeof value.attachment_id === "string" || value.attachment_id === null) &&
    typeof value.job_type === "string" &&
    typeof value.status === "string" &&
    (typeof value.input_json === "string" || value.input_json === null) &&
    (typeof value.output_json === "string" || value.output_json === null) &&
    (typeof value.error === "string" || value.error === null) &&
    typeof value.created_at === "string" &&
    typeof value.updated_at === "string" &&
    (typeof value.completed_at === "string" || value.completed_at === null)
  );
}

function toMediaJobRows(value: unknown): MediaJobRow[] {
  return Array.isArray(value) ? value.filter(isMediaJobRow) : [];
}

export function detectAttachmentMediaType(mimeType: string): ChatAttachmentMediaType {
  const normalized = mimeType.toLowerCase();
  if (normalized.startsWith("image/")) {
    return "image";
  }
  if (normalized.startsWith("audio/")) {
    return "audio";
  }
  if (normalized.startsWith("video/")) {
    return "video";
  }
  if (
    normalized.startsWith("text/") ||
    normalized === "application/json" ||
    normalized === "application/xml" ||
    normalized === "application/javascript"
  ) {
    return "text";
  }
  return "binary";
}

export type SniffedMediaClass = "image" | "audio" | "video" | "archive" | "document" | "text" | "unknown";

/**
 * Magic-number sniff for attachment bytes. Distrust the declared filename and
 * MIME hint; sniff a small prefix and surface the actual content class. Used
 * to catch zip-as-png and other label-vs-bytes mismatches before staging.
 */
export function sniffAttachmentBytes(bytes: Buffer): SniffedMediaClass {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    return "unknown";
  }
  const head = bytes.subarray(0, Math.min(bytes.length, 32));

  // Image formats
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return "image"; // JPEG
  }
  if (
    head.length >= 8 &&
    head[0] === 0x89 &&
    head[1] === 0x50 &&
    head[2] === 0x4e &&
    head[3] === 0x47 &&
    head[4] === 0x0d &&
    head[5] === 0x0a &&
    head[6] === 0x1a &&
    head[7] === 0x0a
  ) {
    return "image"; // PNG
  }
  if (head.length >= 6 && head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x38) {
    return "image"; // GIF
  }
  if (head.length >= 2 && head[0] === 0x42 && head[1] === 0x4d) {
    return "image"; // BMP
  }
  if (
    head.length >= 4 &&
    ((head[0] === 0x49 && head[1] === 0x49 && head[2] === 0x2a && head[3] === 0x00) ||
      (head[0] === 0x4d && head[1] === 0x4d && head[2] === 0x00 && head[3] === 0x2a))
  ) {
    return "image"; // TIFF
  }
  // WebP: "RIFF" .... "WEBP"
  if (
    head.length >= 12 &&
    head[0] === 0x52 &&
    head[1] === 0x49 &&
    head[2] === 0x46 &&
    head[3] === 0x46 &&
    head[8] === 0x57 &&
    head[9] === 0x45 &&
    head[10] === 0x42 &&
    head[11] === 0x50
  ) {
    return "image"; // WebP
  }
  // HEIC: 00 00 00 ?? "ftyp" then "heic" / "heix" / "mif1" / "msf1"
  if (head.length >= 12 && head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70) {
    const brand = head.subarray(8, 12).toString("ascii");
    if (brand === "heic" || brand === "heix" || brand === "mif1" || brand === "msf1" || brand === "avif") {
      return "image";
    }
    if (
      brand === "qt  " ||
      brand === "mp41" ||
      brand === "mp42" ||
      brand === "isom" ||
      brand === "M4V " ||
      brand === "M4VP"
    ) {
      return "video";
    }
    if (brand === "M4A " || brand === "M4B ") {
      return "audio";
    }
    return "video"; // Default for unknown ftyp brands; still treats as media not zip
  }

  // Audio formats
  if (
    head.length >= 12 &&
    head[0] === 0x52 &&
    head[1] === 0x49 &&
    head[2] === 0x46 &&
    head[3] === 0x46 &&
    head[8] === 0x57 &&
    head[9] === 0x41 &&
    head[10] === 0x56 &&
    head[11] === 0x45
  ) {
    return "audio"; // WAV (RIFF...WAVE)
  }
  if (head.length >= 4 && head[0] === 0x4f && head[1] === 0x67 && head[2] === 0x67 && head[3] === 0x53) {
    return "audio"; // OGG
  }
  if (head.length >= 3 && head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) {
    return "audio"; // MP3 with ID3
  }
  if (
    head.length >= 2 &&
    head[0] === 0xff &&
    (head[1] === 0xfb || head[1] === 0xf3 || head[1] === 0xf2 || head[1] === 0xe3)
  ) {
    return "audio"; // MP3 framesync
  }
  if (head.length >= 4 && head[0] === 0x66 && head[1] === 0x4c && head[2] === 0x61 && head[3] === 0x43) {
    return "audio"; // FLAC
  }

  // Document formats
  if (head.length >= 4 && head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46) {
    return "document"; // PDF
  }

  // Archive (zip / docx / xlsx / pptx / odf — bytes look like zip)
  if (
    head.length >= 4 &&
    head[0] === 0x50 &&
    head[1] === 0x4b &&
    (head[2] === 0x03 || head[2] === 0x05 || head[2] === 0x07)
  ) {
    return "archive";
  }
  if (head.length >= 6 && head[0] === 0x37 && head[1] === 0x7a && head[2] === 0xbc && head[3] === 0xaf) {
    return "archive"; // 7z
  }
  if (head.length >= 4 && head[0] === 0x52 && head[1] === 0x61 && head[2] === 0x72 && head[3] === 0x21) {
    return "archive"; // RAR
  }
  if (head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b) {
    return "archive"; // gzip
  }

  // Text: pragmatic check on the prefix (UTF-8 BOM + printable / control whitespace)
  let printable = 0;
  for (const byte of head) {
    if (byte === 0) {
      return "unknown";
    }
    if (byte === 0x09 || byte === 0x0a || byte === 0x0d || (byte >= 0x20 && byte < 0x7f) || byte >= 0xa0) {
      printable += 1;
    }
  }
  if (printable === head.length && head.length >= 8) {
    return "text";
  }

  return "unknown";
}

/**
 * Reject malformed base64 BEFORE Buffer.from(..., 'base64') silently mangles
 * the input. Buffer.from with base64 input silently strips invalid bytes,
 * which means a malicious payload can smuggle bytes past validation.
 */
export function decodeStrictBase64(value: string): Buffer {
  const stripped = value.trim().replace(/\s+/g, "");
  if (stripped.length === 0) {
    throw new Error("Base64 payload is empty.");
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(stripped)) {
    throw new Error("Base64 payload contains characters outside the base64 alphabet.");
  }
  if (stripped.length % 4 !== 0) {
    throw new Error("Base64 payload length is not a multiple of 4.");
  }
  const decoded = Buffer.from(stripped, "base64");
  // Round-trip check: Buffer.from('base64') is lenient. Re-encode and confirm.
  const reEncoded = decoded.toString("base64");
  if (reEncoded.replace(/=+$/, "") !== stripped.replace(/=+$/, "")) {
    throw new Error("Base64 payload failed strict round-trip validation.");
  }
  return decoded;
}

/**
 * Compare a declared MIME hint against the sniffed media class. Throws when
 * the declared class is "image"/"audio"/"video" but the bytes look like zip,
 * a different media class, or unknown opaque bytes — the exact label-vs-bytes
 * mismatch that lets a "PNG" payload smuggle a zip into the workspace.
 *
 * Permissive when the bytes legitimately classify as text (e.g. an SVG image
 * declared as image/svg+xml correctly sniffs as text and is allowed through
 * the image class).
 */
export function assertAttachmentBytesMatchMimeHint(bytes: Buffer, declaredMimeType: string): void {
  const declared = detectAttachmentMediaType(declaredMimeType);
  if (declared !== "image" && declared !== "audio" && declared !== "video") {
    return;
  }
  const sniffed = sniffAttachmentBytes(bytes);
  if (sniffed === "unknown") {
    // Allow uncommon-but-legitimate formats not in our sniff table; the
    // bytes don't carry a known mismatch signal.
    return;
  }
  if (sniffed === declared) {
    return;
  }
  if (declared === "image" && sniffed === "text") {
    return; // SVG and friends
  }
  throw new Error(
    `Attachment bytes do not match the declared MIME hint (${declaredMimeType} → ${declared}, sniffed ${sniffed}).`,
  );
}

function validateVoiceTranscriptionPayload(bytes: Buffer, declaredMimeType?: string): void {
  const normalizedMime = declaredMimeType?.trim().toLowerCase();
  if (!normalizedMime) {
    throw new Error("Voice transcription requires an audio or video MIME type.");
  }
  const declared = detectAttachmentMediaType(normalizedMime);
  if (declared !== "audio" && declared !== "video") {
    throw new Error(`Voice transcription requires audio or video bytes, got ${declaredMimeType}.`);
  }

  const sniffed = sniffAttachmentBytes(bytes);
  if (sniffed === "unknown" || sniffed === "audio" || sniffed === "video") {
    return;
  }
  throw new Error(
    `Voice transcription bytes do not match the declared MIME hint (${declaredMimeType} -> ${declared}, sniffed ${sniffed}).`,
  );
}

function extFromMimeType(mimeType?: string): string {
  const normalized = mimeType?.toLowerCase() ?? "";
  if (normalized.includes("wav")) {
    return ".wav";
  }
  if (normalized.includes("mpeg")) {
    return ".mp3";
  }
  if (normalized.includes("ogg")) {
    return ".ogg";
  }
  if (normalized.includes("mp4")) {
    return ".mp4";
  }
  if (normalized.includes("webm")) {
    return ".webm";
  }
  return ".bin";
}

/**
 * Node's `execFile`/`promisify(execFile)` rejects with `killed === true` when
 * the `timeout` option fires (the child is sent the kill signal). Detect that
 * shape so callers can surface an explicit timeout message instead of a raw
 * "Command failed" / signal string.
 */
function isProcessTimeoutError(error: unknown): boolean {
  return (
    isRecord(error) &&
    (error as { killed?: unknown }).killed === true &&
    typeof (error as { signal?: unknown }).signal === "string"
  );
}

function parseVoiceCliArgs(rawValue?: string): string[] {
  if (!rawValue?.trim()) {
    return [];
  }
  return rawValue
    .split(/\s+/g)
    .map((item) => item.trim())
    .filter(Boolean);
}

async function normalizeAudioForWhisper(input: {
  inputPath: string;
  outputPath: string;
  mimeType?: string;
  ffmpegPath?: string;
}): Promise<string> {
  const normalized = input.mimeType?.toLowerCase() ?? "";
  if (normalized.includes("wav") || input.inputPath.toLowerCase().endsWith(".wav")) {
    return input.inputPath;
  }
  if (!input.ffmpegPath) {
    throw new Error("Audio normalization helper is not configured for non-WAV input.");
  }
  try {
    await execFileAsync(
      input.ffmpegPath,
      ["-y", "-i", input.inputPath, "-ac", "1", "-ar", "16000", "-f", "wav", input.outputPath],
      { timeout: FFMPEG_CONVERT_TIMEOUT_MS, windowsHide: true, maxBuffer: EXTERNAL_PROCESS_MAX_BUFFER_BYTES },
    );
  } catch (error) {
    if (isProcessTimeoutError(error)) {
      throw new Error(`Audio normalization timed out after ${FFMPEG_CONVERT_TIMEOUT_MS}ms and was terminated.`, {
        cause: error,
      });
    }
    throw error;
  }
  return input.outputPath;
}

// ---------------------------------------------------------------------------
// MediaVoiceService
// ---------------------------------------------------------------------------

export class MediaVoiceService {
  private readonly realtimeVoice = new OpenAIRealtimeVoiceService();

  private readonly kokoro: KokoroRuntime;

  public constructor(private readonly deps: MediaVoiceDeps) {
    this.kokoro = new KokoroRuntime({
      report: (event, message, error) =>
        void this.recordVoiceProblem(event, message, error instanceof Error ? error.message : String(error)),
    });
  }

  /** Ends the speech helper and any voice download. */
  public async close(): Promise<void> {
    await this.kokoro.close();
  }

  // ── Media jobs ──────────────────────────────────────────────────────────

  public async createMediaJob(input: MediaCreateJobRequest): Promise<MediaJobRecord> {
    const now = new Date().toISOString();
    const jobId = randomUUID();
    await this.deps.gatewaySql
      .prepare(
        `
      INSERT INTO media_jobs (
        job_id, session_id, attachment_id, job_type, status, input_json, output_json, error, created_at, updated_at, completed_at
      ) VALUES (
        @jobId, @sessionId, @attachmentId, @jobType, @status, @inputJson, NULL, NULL, @createdAt, @updatedAt, NULL
      )
    `,
      )
      .run({
        jobId,
        sessionId: input.sessionId ?? null,
        attachmentId: input.attachmentId ?? null,
        jobType: input.type,
        status: "queued",
        inputJson: input.input ? JSON.stringify(input.input) : null,
        createdAt: now,
        updatedAt: now,
      });
    const created = await this.getMediaJob(jobId);
    this.processMediaJob(jobId);
    return created;
  }

  /**
   * Re-enqueues media work left durable but unfinished by closed admission or
   * a previous process exit. Startup is the only caller, so a persisted
   * `running` row necessarily belongs to an interrupted process lifetime.
   */
  public async resumeInterruptedMediaJobs(limit = 100): Promise<number> {
    if (this.deps.isClosing()) return 0;
    const rows = (await this.deps.gatewaySql
      .prepare(
        `
      SELECT job_id
      FROM media_jobs
      WHERE status IN ('queued', 'running')
      ORDER BY created_at ASC
      LIMIT ?
    `,
      )
      .all(Math.max(1, Math.min(500, Math.trunc(limit))))) as Array<{ job_id?: unknown }>;
    const jobIds = rows
      .map((row) => (typeof row.job_id === "string" ? row.job_id.trim() : ""))
      .filter((jobId) => jobId.length > 0);
    jobIds.forEach((jobId) => this.processMediaJob(jobId));
    return jobIds.length;
  }

  public async getMediaJob(jobId: string): Promise<MediaJobRecord> {
    const row = (await this.deps.gatewaySql
      .prepare(
        `
      SELECT * FROM media_jobs
      WHERE job_id = ?
    `,
      )
      .get(jobId)) as MediaJobRow | undefined;
    if (!row) {
      throw new Error(`Unknown media job: ${jobId}`);
    }
    return mapMediaJobRow(row);
  }

  public async listMediaJobs(sessionId?: string): Promise<MediaJobRecord[]> {
    const rows = toMediaJobRows(
      sessionId
        ? await this.deps.gatewaySql
            .prepare(
              `
      SELECT * FROM media_jobs
      WHERE session_id = @sessionId
      ORDER BY created_at DESC
      LIMIT 500
    `,
            )
            .all({ sessionId })
        : await this.deps.gatewaySql
            .prepare(
              `
      SELECT * FROM media_jobs
      ORDER BY created_at DESC
      LIMIT 500
    `,
            )
            .all(),
    );
    return rows.map(mapMediaJobRow);
  }

  public async getChatAttachmentPreview(attachmentId: string): Promise<ChatAttachmentPreviewResponse> {
    const record = await this.deps.getChatAttachment(attachmentId);
    return {
      attachmentId: record.attachmentId,
      fileName: record.fileName,
      mimeType: record.mimeType,
      mediaType: record.mediaType ?? detectAttachmentMediaType(record.mimeType),
      thumbnailRelPath: record.thumbnailRelPath,
      extractPreview: record.extractPreview,
      ocrText: record.ocrText,
      transcriptText: record.transcriptText,
      analysisStatus:
        record.analysisStatus === "pending"
          ? "queued"
          : record.analysisStatus === "skipped"
            ? "unsupported"
            : (record.analysisStatus ?? "queued"),
    };
  }

  // ── Voice transcription ─────────────────────────────────────────────────

  public async transcribeVoice(input: {
    bytesBase64: string;
    mimeType?: string;
    language?: string;
  }): Promise<VoiceTranscribeResponse> {
    const bytes = decodeStrictBase64(input.bytesBase64);
    if (bytes.length === 0) {
      throw new Error("Audio payload is empty.");
    }
    validateVoiceTranscriptionPayload(bytes, input.mimeType);
    await this.recordVoiceInfo("voice.transcribe.start", "Starting voice transcription", {
      bytes: bytes.length,
      mimeType: input.mimeType,
      language: input.language,
    });
    return this.transcribeAudioBytes(bytes, input.mimeType, input.language);
  }

  // ── Voice synthesis (Competitive-gap program phase B2b) ─────────────────

  /**
   * Synthesize speech from already-policy-gated assistant reply text with the
   * chosen voice (ogg/opus output unless WAV is asked for). See
   * `media-voice-tts.ts` for the voices' order and the governance posture note.
   */
  public async synthesizeSpeech(input: SynthesizeSpeechInput): Promise<{
    bytesBase64: string;
    mimeType: string;
  }> {
    await this.recordVoiceInfo("voice.synthesize.start", "Starting TTS synthesis", {
      chars: input.text?.length ?? 0,
      voice: input.voice,
    });
    return synthesizeSpeechImpl(input, {}, (text, signal) => this.kokoro.speak(text, signal));
  }

  /** Speaks text for the operator's browser, which plays WAV without ffmpeg. */
  public async synthesizeVoice(input: VoiceSynthesizeRequest, signal?: AbortSignal): Promise<VoiceSynthesizeResponse> {
    return await this.synthesizeSpeech({ text: input.text, format: "wav", signal });
  }

  public async getVoiceTtsStatus(): Promise<VoiceTtsStatus> {
    return await readVoiceTtsStatus(await this.kokoro.status());
  }

  public async installVoiceTts(): Promise<VoiceTtsStatus> {
    await this.recordVoiceInfo("voice.tts.install.start", "Installing the voice for spoken replies");
    await installVoiceTtsRuntime();
    return await this.getVoiceTtsStatus();
  }

  /** Starts Kokoro's download, which carries on by itself; the status reports its progress. */
  public async installKokoroVoice(input: VoiceKokoroInstallRequest): Promise<VoiceTtsStatus> {
    await this.recordVoiceInfo("voice.kokoro.install.start", "Downloading Kokoro for spoken replies");
    await this.kokoro.install(input.voiceId);
    return await this.getVoiceTtsStatus();
  }

  public async cancelKokoroInstall(): Promise<VoiceTtsStatus> {
    await this.kokoro.cancelInstall();
    return await this.getVoiceTtsStatus();
  }

  /** Changes who speaks replies: a Kokoro voice, or null for the basic one. */
  public async chooseSpokenReplyVoice(input: VoiceSpokenReplyChoiceRequest): Promise<VoiceTtsStatus> {
    await this.kokoro.chooseVoice(input.voiceId);
    return await this.getVoiceTtsStatus();
  }

  private async recordVoiceProblem(event: string, message: string, error: string): Promise<void> {
    // A diagnostic that can't be saved must not stop the reply or the download.
    await Promise.resolve()
      .then(() =>
        this.deps.recordDevDiagnostic({ level: "warn", category: "voice", event, message, context: { error } }),
      )
      .catch(() => undefined);
  }

  private async recordVoiceInfo(
    event: string,
    message: string,
    context?: DevDiagnosticInput["context"],
  ): Promise<void> {
    await this.deps.recordDevDiagnostic({ level: "info", category: "voice", event, message, context });
  }

  // ── Voice status & runtime ──────────────────────────────────────────────

  public async getVoiceStatus(): Promise<VoiceStatus> {
    const now = new Date().toISOString();
    const runtime = await getManagedVoiceRuntimeStatus(this.deps.storage.systemSettings);
    const stt = (await this.deps.storage.systemSettings.get<VoiceStatus["stt"]>(VOICE_STATUS_SETTING_KEY))?.value ?? {
      state: "stopped",
      provider: DEFAULT_VOICE_PROVIDER,
      runtimeReady: runtime.readiness === "ready",
      modelId: runtime.selectedModelId,
      updatedAt: now,
    };
    const wake = (await this.deps.storage.systemSettings.get<VoiceStatus["wake"]>(VOICE_WAKE_STATUS_SETTING_KEY))
      ?.value ?? {
      enabled: false,
      state: "stopped",
      model: "openwakeword",
      updatedAt: now,
    };
    const talkRecord = (
      await this.deps.storage.systemSettings.get<{
        activeSessionId?: string;
        state: "stopped" | "running" | "error";
        mode?: "push_to_talk" | "wake";
        updatedAt: string;
      }>("voice_talk_status_v1")
    )?.value ?? {
      activeSessionId: undefined,
      state: "stopped",
      mode: undefined,
      updatedAt: now,
    };
    return {
      stt: {
        ...stt,
        runtimeReady: runtime.readiness === "ready",
        modelId: runtime.selectedModelId,
      },
      talk: talkRecord,
      realtime: await this.resolveOpenAIRealtimeStatus(now),
      wake,
    };
  }

  public async getVoiceRuntimeStatus(): Promise<VoiceRuntimeStatus> {
    return getManagedVoiceRuntimeStatus(this.deps.storage.systemSettings);
  }

  public async installVoiceRuntime(input: VoiceRuntimeInstallRequest = {}): Promise<VoiceRuntimeStatus> {
    await this.recordVoiceInfo("voice.runtime.install.start", "Installing managed voice runtime", {
      modelId: input.modelId,
      activate: input.activate,
      repair: input.repair,
    });
    const status = await installManagedVoiceRuntime(this.deps.storage.systemSettings, input);
    await this.deps.recordDevDiagnostic({
      level: status.readiness === "ready" ? "info" : "warn",
      category: "voice",
      event: "voice.runtime.install.complete",
      message: "Managed voice runtime install finished",
      context: {
        readiness: status.readiness,
        selectedModelId: status.selectedModelId,
        lastError: status.lastError,
      },
    });
    return await this.saveManagedModelStatus(status);
  }

  public async selectVoiceRuntimeModel(modelId: string): Promise<VoiceRuntimeStatus> {
    const status = await selectManagedVoiceModel(this.deps.storage.systemSettings, modelId);
    return await this.saveManagedModelStatus(status);
  }

  public async removeVoiceRuntimeModel(modelId: string): Promise<VoiceRuntimeStatus> {
    const status = await removeManagedVoiceModel(this.deps.storage.systemSettings, modelId);
    return await this.saveManagedModelStatus(status);
  }

  /** Shows a change of speech-recognition model in the voice status. */
  private async saveManagedModelStatus(status: VoiceRuntimeStatus): Promise<VoiceRuntimeStatus> {
    const { systemSettings } = this.deps.storage;
    await systemSettings.set(VOICE_STATUS_SETTING_KEY, {
      ...((await systemSettings.get<VoiceStatus["stt"]>(VOICE_STATUS_SETTING_KEY))?.value ?? {
        state: "stopped" as const,
        provider: DEFAULT_VOICE_PROVIDER,
        updatedAt: new Date().toISOString(),
      }),
      provider: DEFAULT_VOICE_PROVIDER,
      runtimeReady: status.readiness === "ready",
      modelId: status.selectedModelId,
      lastError: status.lastError,
      updatedAt: new Date().toISOString(),
    });
    return status;
  }

  // ── Talk sessions ───────────────────────────────────────────────────────

  /**
   * Talk start and stop each read the talk status and then write it. Running them one at a time keeps two tabs from
   * both starting Talk, and keeps a stop from clearing a session started while it ran.
   */
  private talkControl: Promise<unknown> = Promise.resolve();

  private serializeTalkControl<T>(work: () => Promise<T>): Promise<T> {
    const next = this.talkControl.then(work, work);
    this.talkControl = next.catch(() => undefined);
    return next;
  }

  public startTalkSession(input?: {
    mode?: "push_to_talk" | "wake";
    sessionId?: string;
  }): Promise<VoiceTalkSessionRecord> {
    return this.serializeTalkControl(() => this.startTalkSessionNow(input));
  }

  private async startTalkSessionNow(input?: {
    mode?: "push_to_talk" | "wake";
    sessionId?: string;
  }): Promise<VoiceTalkSessionRecord> {
    const now = new Date().toISOString();
    const [runtime, voiceStatus] = await Promise.all([
      getManagedVoiceRuntimeStatus(this.deps.storage.systemSettings),
      this.getVoiceStatus(),
    ]);
    const failure = buildVoiceControlStartFailure({
      action: "talk",
      now,
      runtime,
      status: voiceStatus,
    });
    if (failure) {
      await this.deps.storage.systemSettings.set(VOICE_STATUS_SETTING_KEY, failure.stt);
      if (failure.talk) {
        await this.deps.storage.systemSettings.set("voice_talk_status_v1", failure.talk);
      }
      throw new Error(failure.message);
    }
    // Loading takes a few seconds, so it starts now rather than at the first reply. Talk works without it.
    this.kokoro.warm().catch(() => undefined);
    const record: VoiceTalkSessionRecord = {
      talkSessionId: randomUUID(),
      mode: input?.mode ?? "push_to_talk",
      state: "running",
      createdAt: now,
      startedAt: now,
      sessionId: input?.sessionId,
    };
    await this.deps.gatewaySql
      .prepare(
        `
      INSERT INTO voice_sessions (
        voice_session_id, talk_session_id, mode, state, session_id, payload_json, created_at, updated_at
      ) VALUES (
        @voiceSessionId, @talkSessionId, @mode, @state, @sessionId, @payloadJson, @createdAt, @updatedAt
      )
    `,
      )
      .run({
        voiceSessionId: record.talkSessionId,
        talkSessionId: record.talkSessionId,
        mode: record.mode,
        state: record.state,
        sessionId: record.sessionId ?? null,
        payloadJson: JSON.stringify(record),
        createdAt: now,
        updatedAt: now,
      });
    await this.deps.storage.systemSettings.set("voice_talk_status_v1", {
      activeSessionId: record.talkSessionId,
      state: "running",
      mode: record.mode,
      updatedAt: now,
    });
    await this.deps.storage.systemSettings.set(VOICE_STATUS_SETTING_KEY, {
      ...voiceStatus.stt,
      state: "stopped",
      provider: runtime.provider,
      modelId: runtime.selectedModelId,
      runtimeReady: runtime.readiness === "ready",
      lastError: undefined,
      updatedAt: now,
    });
    await this.deps.publishRealtime("system", "voice", {
      type: "voice_talk_started",
      talkSessionId: record.talkSessionId,
      mode: record.mode,
    });
    return record;
  }

  public async listVoiceTalkSessions(limit = 20): Promise<VoiceTalkSessionRecord[]> {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit) || 20));
    const rows = (await this.deps.gatewaySql
      .prepare(
        `
      SELECT payload_json
      FROM voice_sessions
      ORDER BY COALESCE(updated_at, created_at) DESC, voice_session_id DESC
      LIMIT ?
    `,
      )
      .all(safeLimit)) as Array<{ payload_json: string }>;
    return rows.map((row) =>
      safeJsonParse<VoiceTalkSessionRecord>(row.payload_json, {
        talkSessionId: randomUUID(),
        mode: "push_to_talk",
        state: "stopped",
        createdAt: new Date().toISOString(),
      }),
    );
  }

  /**
   * With `ifLoopUpdatedAt`, another tab ending a session it judged left over: the stop only goes ahead while the
   * session's heartbeat is still the one that tab saw, and otherwise throws {@link VoiceTalkStopRefusedError}. Without
   * it the stop is unconditional (the operator's own Stop).
   */
  public stopTalkSession(
    talkSessionId: string,
    options: VoiceTalkSessionStopRequest = {},
  ): Promise<VoiceTalkSessionRecord> {
    return this.serializeTalkControl(() => this.stopTalkSessionNow(talkSessionId, options));
  }

  private async stopTalkSessionNow(
    talkSessionId: string,
    options: VoiceTalkSessionStopRequest,
  ): Promise<VoiceTalkSessionRecord> {
    const now = new Date().toISOString();
    const row = (await this.deps.gatewaySql
      .prepare(
        `
      SELECT payload_json FROM voice_sessions WHERE talk_session_id = ?
    `,
      )
      .get(talkSessionId)) as { payload_json: string } | undefined;
    if (!row) {
      throw new Error(`Unknown talk session: ${talkSessionId}`);
    }
    const payload = safeJsonParse<VoiceTalkSessionRecord>(row.payload_json, {
      talkSessionId,
      mode: "push_to_talk",
      state: "running",
      createdAt: now,
    });
    // A repeated stop is already done: it only finishes clearing a status that still names this session (an earlier
    // stop whose status write failed), never a newer session's, and announces nothing.
    if (payload.state === "stopped") {
      await this.clearTalkStatusFor(talkSessionId, payload.mode, now, { whenUnset: false });
      return payload;
    }
    const conditional = options.ifLoopUpdatedAt !== undefined;
    if (conditional && (payload.loopUpdatedAt ?? null) !== options.ifLoopUpdatedAt) {
      throw new VoiceTalkStopRefusedError(talkSessionId);
    }
    const stopped: VoiceTalkSessionRecord = {
      ...payload,
      state: "stopped",
      stoppedAt: now,
    };
    // Heartbeat writes don't queue behind talk control, so a conditional stop also requires the row to be unchanged
    // since it was read: a page that checks in between the read and this write keeps its session.
    const result = await this.deps.gatewaySql
      .prepare(
        `
      UPDATE voice_sessions
      SET state = 'stopped', payload_json = @payloadJson, updated_at = @updatedAt
      WHERE talk_session_id = @talkSessionId${conditional ? " AND state = 'running' AND payload_json = @expectedPayloadJson" : ""}
    `,
      )
      .run({
        payloadJson: JSON.stringify(stopped),
        updatedAt: now,
        talkSessionId,
        ...(conditional ? { expectedPayloadJson: row.payload_json } : {}),
      });
    if (conditional && result.changes === 0) {
      throw new VoiceTalkStopRefusedError(talkSessionId);
    }
    await this.clearTalkStatusFor(talkSessionId, stopped.mode, now, { whenUnset: true });
    await this.deps.publishRealtime("system", "voice", {
      type: "voice_talk_stopped",
      talkSessionId,
    });
    return stopped;
  }

  /** Clears the active talk status only when it names this session; another tab may have started a newer one. */
  private async clearTalkStatusFor(
    talkSessionId: string,
    mode: VoiceTalkSessionRecord["mode"],
    now: string,
    options: { whenUnset: boolean },
  ): Promise<void> {
    const settings = this.deps.storage.systemSettings;
    const active = (await settings.get<{ activeSessionId?: string }>("voice_talk_status_v1"))?.value?.activeSessionId;
    if (active ? active !== talkSessionId : !options.whenUnset) return;
    await settings.set("voice_talk_status_v1", { activeSessionId: undefined, state: "stopped", mode, updatedAt: now });
  }

  public async updateTalkSessionLoopState(
    talkSessionId: string,
    loopState: VoiceTalkLoopState,
  ): Promise<VoiceTalkSessionRecord> {
    const now = new Date().toISOString();
    const sql = this.deps.gatewaySql;
    const row = (await sql
      .prepare("SELECT payload_json FROM voice_sessions WHERE talk_session_id = ?")
      .get(talkSessionId)) as { payload_json: string } | undefined;
    if (!row) {
      throw new Error(`Unknown talk session: ${talkSessionId}`);
    }
    const stoppedError = new Error(`Talk session ${talkSessionId} is stopped.`);
    const payload = safeJsonParse<VoiceTalkSessionRecord | null>(row.payload_json, null);
    if (!payload || payload.state === "stopped") throw stoppedError;
    const updated: VoiceTalkSessionRecord = {
      ...payload,
      loopState,
      loopUpdatedAt: now,
      ...(loopState === "thinking" ? { lastTranscriptAt: now } : {}),
    };
    // A Stop that lands between the read and this write wins: the guard keeps the stopped record.
    const result = await sql
      .prepare(
        `
      UPDATE voice_sessions
      SET payload_json = @payloadJson, updated_at = @updatedAt
      WHERE talk_session_id = @talkSessionId AND state = 'running'
    `,
      )
      .run({ payloadJson: JSON.stringify(updated), updatedAt: now, talkSessionId });
    if (result.changes === 0) throw stoppedError;
    await this.deps.publishRealtime("system", "voice", { type: "voice_talk_state", talkSessionId, loopState });
    return updated;
  }

  // ── OpenAI Realtime live voice ─────────────────────────────────────────

  public async createRealtimeVoiceClientSecret(
    input: OpenAIRealtimeClientSecretRequest,
  ): Promise<OpenAIRealtimeClientSecretResponse> {
    const now = new Date().toISOString();
    const apiKey = this.resolveOpenAIApiKey();
    const model = normalizeRealtimeModel(input.model);
    const voice = normalizeRealtimeVoice(input.voice);
    const voiceSessionId = randomUUID();
    const systemSettings = this.deps.storage.systemSettings;

    if (!apiKey) {
      const status: OpenAIRealtimeVoiceStatus = {
        provider: "openai-realtime",
        state: "missing_api_key",
        apiKeyReady: false,
        model,
        voice,
        updatedAt: now,
        lastError: OPENAI_REALTIME_MISSING_KEY_MESSAGE,
      };
      await systemSettings.set(VOICE_REALTIME_STATUS_SETTING_KEY, status);
      throw new OpenAIRealtimeVoiceError(OPENAI_REALTIME_MISSING_KEY_MESSAGE, 400);
    }
    const spendingStop = await this.deps.readDailySpendingStop?.();
    if (spendingStop) throw new OpenAIRealtimeVoiceError(spendingStop, 429);

    if (input.surface === "google-meet" && input.meetingSessionId) {
      const meetSession = await this.requireGoogleMeetSession(input.meetingSessionId);
      if (meetSession.state === "blocked") {
        throw new OpenAIRealtimeVoiceError(
          `Google Meet voice session ${input.meetingSessionId} is blocked: ${meetSession.failureReason ?? "prerequisites are not ready"}.`,
          400,
        );
      }
    }

    await systemSettings.set(VOICE_REALTIME_STATUS_SETTING_KEY, {
      provider: "openai-realtime",
      state: "connecting",
      apiKeyReady: true,
      model,
      voice,
      updatedAt: now,
      activeVoiceSessionId: voiceSessionId,
    } satisfies OpenAIRealtimeVoiceStatus);

    try {
      const token = await this.realtimeVoice.createClientSecret({
        apiKey,
        safetyIdentifier: this.buildOpenAIRealtimeSafetyIdentifier(),
        surface: input.surface,
        model,
        voice,
        instructionsProfile: input.instructionsProfile,
      });
      const createdAt = new Date().toISOString();
      const status: OpenAIRealtimeVoiceStatus = {
        provider: "openai-realtime",
        state: "ready",
        apiKeyReady: true,
        model: token.model,
        voice: token.voice,
        updatedAt: createdAt,
        activeVoiceSessionId: voiceSessionId,
      };
      await systemSettings.set(VOICE_REALTIME_STATUS_SETTING_KEY, status);
      await this.markGoogleMeetRealtimeSessionStarted(input, createdAt);
      await this.deps.publishRealtime("system", "voice", {
        type: "openai_realtime_client_secret_created",
        voiceSessionId,
        surface: input.surface,
        sessionId: input.sessionId,
        meetingSessionId: input.meetingSessionId,
        model: token.model,
        voice: token.voice,
        expiresAt: token.expiresAt,
      });
      await this.recordVoiceInfo(
        "voice.realtime.client_secret.created",
        "Created OpenAI Realtime ephemeral client secret",
        {
          surface: input.surface,
          sessionId: input.sessionId,
          meetingSessionId: input.meetingSessionId,
          model: token.model,
          voice: token.voice,
          expiresAt: token.expiresAt,
        },
      );
      return {
        provider: "openai-realtime",
        surface: input.surface,
        voiceSessionId,
        sessionId: input.sessionId,
        meetingSessionId: input.meetingSessionId,
        model: token.model,
        voice: token.voice,
        status: "ready",
        createdAt,
        clientSecret: {
          value: token.value,
          expiresAt: token.expiresAt,
        },
        expiresAt: token.expiresAt,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "OpenAI Realtime voice failed.";
      await systemSettings.set(VOICE_REALTIME_STATUS_SETTING_KEY, {
        provider: "openai-realtime",
        state: "error",
        apiKeyReady: true,
        model,
        voice,
        updatedAt: new Date().toISOString(),
        activeVoiceSessionId: voiceSessionId,
        lastError: message,
      } satisfies OpenAIRealtimeVoiceStatus);
      throw error;
    }
  }

  public async stopRealtimeVoiceSession(voiceSessionId: string): Promise<OpenAIRealtimeVoiceStatus> {
    const trimmedVoiceSessionId = voiceSessionId.trim();
    if (!trimmedVoiceSessionId) {
      throw new OpenAIRealtimeVoiceError("OpenAI Realtime voice session id is required.", 400);
    }

    const now = new Date().toISOString();
    const existing = (
      await this.deps.storage.systemSettings.get<OpenAIRealtimeVoiceStatus>(VOICE_REALTIME_STATUS_SETTING_KEY)
    )?.value;
    const current = await this.resolveOpenAIRealtimeStatus(now);
    if (existing?.activeVoiceSessionId && existing.activeVoiceSessionId !== trimmedVoiceSessionId) {
      return current;
    }

    const status: OpenAIRealtimeVoiceStatus = {
      provider: "openai-realtime",
      state: "stopped",
      apiKeyReady: Boolean(this.resolveOpenAIApiKey()),
      model: current.model,
      voice: current.voice,
      updatedAt: now,
    };
    await this.deps.storage.systemSettings.set(VOICE_REALTIME_STATUS_SETTING_KEY, status);
    await this.deps.publishRealtime("system", "voice", {
      type: "openai_realtime_voice_stopped",
      voiceSessionId: trimmedVoiceSessionId,
    });
    await this.recordVoiceInfo("voice.realtime.stopped", "Stopped OpenAI Realtime voice session", {
      voiceSessionId: trimmedVoiceSessionId,
    });
    return status;
  }

  // ── Wake word ───────────────────────────────────────────────────────────

  public async startVoiceWake(): Promise<VoiceStatus["wake"]> {
    const now = new Date().toISOString();
    const [runtime, voiceStatus] = await Promise.all([
      getManagedVoiceRuntimeStatus(this.deps.storage.systemSettings),
      this.getVoiceStatus(),
    ]);
    const failure = buildVoiceControlStartFailure({
      action: "wake",
      now,
      runtime,
      status: voiceStatus,
    });
    if (failure) {
      await this.deps.storage.systemSettings.set(VOICE_STATUS_SETTING_KEY, failure.stt);
      if (failure.wake) {
        await this.deps.storage.systemSettings.set(VOICE_WAKE_STATUS_SETTING_KEY, failure.wake);
      }
      throw new Error(failure.message);
    }
    const status: VoiceStatus["wake"] = {
      enabled: true,
      state: "running",
      model: "openwakeword",
      updatedAt: now,
    };
    await this.deps.storage.systemSettings.set(VOICE_WAKE_STATUS_SETTING_KEY, status);
    await this.deps.storage.systemSettings.set(VOICE_STATUS_SETTING_KEY, {
      ...voiceStatus.stt,
      state: "stopped",
      provider: runtime.provider,
      modelId: runtime.selectedModelId,
      runtimeReady: runtime.readiness === "ready",
      lastError: undefined,
      updatedAt: now,
    });
    await this.deps.publishRealtime("system", "voice", {
      type: "voice_wake_started",
    });
    return status;
  }

  public async stopVoiceWake(): Promise<VoiceStatus["wake"]> {
    const status: VoiceStatus["wake"] = {
      enabled: false,
      state: "stopped",
      model: "openwakeword",
      updatedAt: new Date().toISOString(),
    };
    await this.deps.storage.systemSettings.set(VOICE_WAKE_STATUS_SETTING_KEY, status);
    await this.deps.publishRealtime("system", "voice", {
      type: "voice_wake_stopped",
    });
    return status;
  }

  // ── Google Meet realtime voice ──────────────────────────────────────────

  public async listGoogleMeetSessions(limit = 20): Promise<GoogleMeetSessionRecord[]> {
    return (await this.readGoogleMeetSessions())
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .slice(0, Math.max(1, Math.min(100, Math.trunc(limit) || 20)));
  }

  public getGoogleMeetPrerequisiteStatus(
    input: GoogleMeetPrerequisiteStatusRequest = {},
  ): GoogleMeetPrerequisiteStatusResponse {
    const provider = input.provider ?? "openai-realtime";
    const prerequisites = this.resolveGoogleMeetPrerequisites({
      meetingUrl: input.meetingUrl ?? "https://meet.google.com/placeholder",
      displayName: input.displayName,
      accountRef: input.accountRef,
      provider,
      userStartConfirmed: input.userStartConfirmed,
      browserTransportReady: input.browserTransportReady,
      audioTransportReady: input.audioTransportReady,
    });
    const blocked = prerequisites.find((item) => !item.ready);
    return {
      ready: !blocked,
      state: blocked ? "blocked" : "ready",
      provider,
      checkedAt: new Date().toISOString(),
      failureReason: blocked?.message,
      authProfile: {
        accountRef: input.accountRef?.trim() || undefined,
        available: Boolean(input.accountRef?.trim()),
        source: input.accountRef?.trim() ? "oauth_thread" : "missing",
      },
      prerequisites,
    };
  }

  public async startGoogleMeetSession(input: GoogleMeetSessionStartRequest): Promise<GoogleMeetSessionRecord> {
    const now = new Date().toISOString();
    const prerequisites = this.resolveGoogleMeetPrerequisites(input);
    const blocked = prerequisites.find((item) => !item.ready);
    const record: GoogleMeetSessionRecord = {
      sessionId: randomUUID(),
      meetingUrl: input.meetingUrl.trim(),
      displayName: input.displayName?.trim() || undefined,
      accountRef: input.accountRef?.trim() || undefined,
      state: blocked ? "blocked" : "running",
      provider: input.provider ?? "openai-realtime",
      createdAt: now,
      updatedAt: now,
      startedAt: blocked ? undefined : now,
      failureReason: blocked?.message,
      prerequisites,
      transcript: [],
    };
    await this.writeGoogleMeetSession(record);
    await this.recordGoogleMeetDiagnostic(record, blocked ? "blocked" : "started", blocked?.message);
    await this.deps.publishRealtime("system", "voice", {
      type: "google_meet_session_started",
      sessionId: record.sessionId,
      state: record.state,
      failureReason: record.failureReason,
    });
    return record;
  }

  public async appendGoogleMeetTranscriptChunk(
    sessionId: string,
    input: Pick<GoogleMeetTranscriptChunk, "text" | "speaker" | "final" | "provider">,
  ): Promise<GoogleMeetSessionRecord> {
    const record = await this.requireGoogleMeetSession(sessionId);
    if (record.state !== "running" && record.state !== "consulting") {
      throw new Error(`Google Meet session ${sessionId} is ${record.state} and cannot accept transcript chunks.`);
    }
    const chunk: GoogleMeetTranscriptChunk = {
      chunkId: randomUUID(),
      sessionId,
      timestamp: new Date().toISOString(),
      speaker: input.speaker,
      text: input.text,
      final: input.final,
      provider: input.provider,
    };
    const updated = await this.writeGoogleMeetSession({
      ...record,
      updatedAt: chunk.timestamp,
      transcript: [...record.transcript, chunk],
    });
    await this.deps.publishRealtime("system", "voice", {
      type: "google_meet_transcript_chunk",
      sessionId,
      chunk,
    });
    await this.recordGoogleMeetDiagnostic(updated, "running", "Google Meet transcript chunk appended");
    return updated;
  }

  public async createGoogleMeetConsultHandoff(
    sessionId: string,
    input: { target?: GoogleMeetConsultHandoff["target"]; prompt?: string },
  ): Promise<GoogleMeetSessionRecord> {
    const record = await this.requireGoogleMeetSession(sessionId);
    const now = new Date().toISOString();
    const target = input.target === "cowork" || input.target === "code" ? "chat" : (input.target ?? "chat");
    const handoff: GoogleMeetConsultHandoff = {
      handoffId: randomUUID(),
      sessionId,
      createdAt: now,
      target,
      prompt: input.prompt?.trim() || "Review this meeting transcript and suggest the next operator action.",
      transcriptChunkIds: record.transcript.map((chunk) => chunk.chunkId),
    };
    const updated = await this.writeGoogleMeetSession({
      ...record,
      state: "consulting",
      updatedAt: now,
      consultHandoff: handoff,
    });
    await this.deps.publishRealtime("system", "voice", {
      type: "google_meet_consult_handoff",
      sessionId,
      handoff,
    });
    await this.recordGoogleMeetDiagnostic(updated, "running", "Google Meet consult handoff created");
    return updated;
  }

  public async stopGoogleMeetSession(sessionId: string): Promise<GoogleMeetSessionRecord> {
    const record = await this.requireGoogleMeetSession(sessionId);
    const now = new Date().toISOString();
    const cleanup: GoogleMeetCleanupResult = {
      sessionId,
      cleanedAt: now,
      stoppedTransport: record.state === "running" || record.state === "consulting",
      releasedAudio: record.state === "running" || record.state === "consulting",
    };
    const updated = await this.writeGoogleMeetSession({
      ...record,
      state: "stopped",
      updatedAt: now,
      stoppedAt: now,
      cleanup,
    });
    await this.deps.publishRealtime("system", "voice", {
      type: "google_meet_session_stopped",
      sessionId,
      cleanup,
    });
    await this.recordGoogleMeetDiagnostic(updated, "completed", "Google Meet voice session stopped");
    return updated;
  }

  // ── Private helpers ─────────────────────────────────────────────────────

  private async resolveOpenAIRealtimeStatus(now: string): Promise<OpenAIRealtimeVoiceStatus> {
    const existing = (
      await this.deps.storage.systemSettings.get<OpenAIRealtimeVoiceStatus>(VOICE_REALTIME_STATUS_SETTING_KEY)
    )?.value;
    const apiKeyReady = Boolean(this.resolveOpenAIApiKey());
    const model = normalizeRealtimeModel(existing?.model);
    const voice = normalizeRealtimeVoice(existing?.voice);
    if (!apiKeyReady) {
      return {
        provider: "openai-realtime",
        state: "missing_api_key",
        apiKeyReady: false,
        model,
        voice,
        updatedAt: existing?.updatedAt ?? now,
        lastError: OPENAI_REALTIME_MISSING_KEY_MESSAGE,
      };
    }
    return {
      provider: "openai-realtime",
      state:
        existing?.state === "connecting" ||
        existing?.state === "connected" ||
        existing?.state === "stopped" ||
        existing?.state === "error"
          ? existing.state
          : "ready",
      apiKeyReady: true,
      model,
      voice,
      updatedAt: existing?.updatedAt ?? now,
      activeVoiceSessionId: existing?.activeVoiceSessionId,
      lastError: existing?.lastError,
    };
  }

  // The provider lookup misses when the config has no `openai` entry; OPENAI_API_KEY still works then.
  private resolveOpenAIApiKey(): string | undefined {
    return this.deps.resolveOpenAIApiKey?.()?.trim() || process.env.OPENAI_API_KEY?.trim() || undefined;
  }

  private buildOpenAIRealtimeSafetyIdentifier(): string {
    let userName = "unknown";
    try {
      userName = os.userInfo().username || userName;
    } catch {
      userName = "unknown";
    }
    return `gc_${createHash("sha256")
      .update(["goatcitadel-openai-realtime", os.hostname(), userName].join(":"))
      .digest("hex")}`;
  }

  private async markGoogleMeetRealtimeSessionStarted(
    input: OpenAIRealtimeClientSecretRequest,
    now: string,
  ): Promise<void> {
    if (input.surface !== "google-meet" || !input.meetingSessionId) {
      return;
    }
    const record = await this.requireGoogleMeetSession(input.meetingSessionId);
    if (record.state === "stopped" || record.state === "failed") {
      return;
    }
    await this.writeGoogleMeetSession({
      ...record,
      provider: "openai-realtime",
      state: record.state === "consulting" ? "consulting" : "running",
      startedAt: record.startedAt ?? now,
      updatedAt: now,
      failureReason: undefined,
    });
  }

  private resolveGoogleMeetPrerequisites(
    input: GoogleMeetSessionStartRequest,
  ): GoogleMeetSessionRecord["prerequisites"] {
    const provider = input.provider ?? "openai-realtime";
    const openAIKeyReady = provider === "local-transcription" || Boolean(this.resolveOpenAIApiKey());
    const browserTransportReady =
      input.browserTransportReady === true || process.env.GOATCITADEL_MEET_BROWSER_TRANSPORT === "ready";
    const audioTransportReady =
      input.audioTransportReady === true || process.env.GOATCITADEL_MEET_AUDIO_TRANSPORT === "ready";
    return [
      {
        id: "oauth_profile",
        ready: Boolean(input.accountRef?.trim()),
        message: input.accountRef?.trim()
          ? "OAuth profile reference is selected."
          : "Google Meet OAuth profile is required before joining.",
      },
      {
        id: "provider_key",
        ready: openAIKeyReady,
        message: openAIKeyReady
          ? "Realtime provider prerequisite is available."
          : `OpenAI Realtime needs a key before meeting voice can start. ${OPENAI_REALTIME_MISSING_KEY_MESSAGE}`,
      },
      {
        id: "browser_transport",
        ready: browserTransportReady,
        message: browserTransportReady
          ? "Browser WebRTC transport is available."
          : "Browser transport must report ready before Google Meet join is enabled.",
      },
      {
        id: "audio_transport",
        ready: audioTransportReady,
        message: audioTransportReady
          ? "Audio capture transport is available."
          : "Audio capture transport must report ready before Google Meet join is enabled.",
      },
      {
        id: "user_start",
        ready: input.userStartConfirmed === true,
        message: "The operator must explicitly start the meeting session.",
      },
    ];
  }

  private async readGoogleMeetSessions(): Promise<GoogleMeetSessionRecord[]> {
    return (
      (await this.deps.storage.systemSettings.get<GoogleMeetSessionRecord[]>(GOOGLE_MEET_SESSIONS_SETTING_KEY))
        ?.value ?? []
    );
  }

  private async writeGoogleMeetSession(record: GoogleMeetSessionRecord): Promise<GoogleMeetSessionRecord> {
    const sessions = await this.readGoogleMeetSessions();
    const next = [record, ...sessions.filter((item) => item.sessionId !== record.sessionId)].slice(0, 100);
    await this.deps.storage.systemSettings.set(GOOGLE_MEET_SESSIONS_SETTING_KEY, next);
    return record;
  }

  private async requireGoogleMeetSession(sessionId: string): Promise<GoogleMeetSessionRecord> {
    const record = (await this.readGoogleMeetSessions()).find((item) => item.sessionId === sessionId);
    if (!record) {
      throw new Error(`Unknown Google Meet session: ${sessionId}`);
    }
    return record;
  }

  private async recordGoogleMeetDiagnostic(
    record: GoogleMeetSessionRecord,
    status: "started" | "running" | "completed" | "blocked",
    message?: string,
  ): Promise<void> {
    await this.deps.recordDevDiagnostic({
      level: status === "blocked" ? "warn" : "info",
      category: "meet",
      event: "meet.session",
      message: message ?? "Google Meet voice session updated",
      meetingSessionId: record.sessionId,
      runtimeKind: "meet.session",
      runtimeStatus: status,
      context: {
        state: record.state,
        provider: record.provider,
        failureReason: record.failureReason,
      },
    });
  }

  private processMediaJob(jobId: string): void {
    if (typeof jobId !== "string" || !jobId.trim()) {
      return;
    }
    if (this.deps.isClosing()) {
      return;
    }
    let workSignal: AbortSignal | undefined;
    const task = (
      this.deps.runBackgroundWork
        ? this.deps.runBackgroundWork(`media-job:${jobId}`, (signal) => {
            workSignal = signal;
            return this.runMediaJob(jobId, signal);
          })
        : this.runMediaJob(jobId)
    ).catch(async (error) => {
      const now = new Date().toISOString();
      if (workSignal?.aborted) {
        await this.deps.gatewaySql
          .prepare(
            `
          UPDATE media_jobs
          SET status = 'queued', error = NULL, updated_at = @updatedAt, completed_at = NULL
          WHERE job_id = @jobId
        `,
          )
          .run({ updatedAt: now, jobId });
        return;
      }
      const errorMessage =
        error instanceof Error ? error.message : typeof error === "string" ? error : JSON.stringify(error);
      await this.deps.gatewaySql
        .prepare(
          `
          UPDATE media_jobs
          SET status = 'failed', error = @error, updated_at = @updatedAt, completed_at = @completedAt
          WHERE job_id = @jobId
        `,
        )
        .run({
          error: errorMessage,
          updatedAt: now,
          completedAt: now,
          jobId,
        });
    });
    trackBackgroundTask(this.deps.backgroundTasks, task);
  }

  private async runMediaJob(jobId: string, signal?: AbortSignal): Promise<void> {
    if (typeof jobId !== "string" || !jobId.trim()) {
      return;
    }
    throwIfAborted(signal, `Media job ${jobId} was interrupted before execution.`);
    const now = new Date().toISOString();
    await this.deps.gatewaySql
      .prepare(
        `
      UPDATE media_jobs
      SET status = 'running', updated_at = @updatedAt
      WHERE job_id = @jobId
    `,
      )
      .run({
        updatedAt: now,
        jobId,
      });
    const job = await this.getMediaJob(jobId);
    throwIfAborted(signal, `Media job ${jobId} was interrupted before dispatch.`);
    const attachmentId = job.attachmentId;
    if (!attachmentId) {
      await this.deps.gatewaySql
        .prepare(
          `
        UPDATE media_jobs
        SET status = 'ready', output_json = @outputJson, updated_at = @updatedAt, completed_at = @completedAt
        WHERE job_id = @jobId
      `,
        )
        .run({
          outputJson: JSON.stringify({ message: "No attachment supplied." }),
          updatedAt: now,
          completedAt: now,
          jobId,
        });
      return;
    }

    const attachment = await this.deps.storage.chatAttachments.get(attachmentId);
    if (job.type === "audio_transcribe" || job.type === "video_transcribe") {
      const content = await this.deps.readChatAttachmentContent(attachmentId);
      throwIfAborted(signal, `Media job ${jobId} was interrupted before transcription.`);
      const transcript = await this.transcribeAudioBytes(content.bytes, content.record.mimeType);
      throwIfAborted(signal, `Media job ${jobId} was interrupted after transcription.`);
      const completedAt = new Date().toISOString();
      await this.deps.gatewaySql
        .prepare(
          `
        UPDATE media_jobs
        SET status = 'ready', output_json = @outputJson, updated_at = @updatedAt, completed_at = @completedAt
        WHERE job_id = @jobId
      `,
        )
        .run({
          outputJson: JSON.stringify({ transcriptText: transcript.text, provider: transcript.provider }),
          updatedAt: completedAt,
          completedAt,
          jobId,
        });
      await this.deps.gatewaySql
        .prepare(
          `
        UPDATE chat_attachments
        SET transcript_text = @transcriptText, analysis_status = 'ready'
        WHERE attachment_id = @attachmentId
      `,
        )
        .run({
          transcriptText: transcript.text,
          attachmentId,
        });
      return;
    }

    if (job.type === "ocr" && attachment.mediaType === "image") {
      throwIfAborted(signal, `Media job ${jobId} was interrupted before OCR settlement.`);
      const completedAt = new Date().toISOString();
      await this.deps.gatewaySql
        .prepare(
          `
        UPDATE media_jobs
        SET status = 'unsupported', output_json = @outputJson, updated_at = @updatedAt, completed_at = @completedAt
        WHERE job_id = @jobId
      `,
        )
        .run({
          outputJson: JSON.stringify({
            message: "OCR worker is not installed. Configure sidecar OCR in a follow-up step.",
          }),
          updatedAt: completedAt,
          completedAt,
          jobId,
        });
      await this.deps.gatewaySql
        .prepare(
          `
        UPDATE chat_attachments
        SET analysis_status = 'unsupported'
        WHERE attachment_id = @attachmentId
      `,
        )
        .run({
          attachmentId,
        });
      return;
    }

    throwIfAborted(signal, `Media job ${jobId} was interrupted before settlement.`);
    const completedAt = new Date().toISOString();
    await this.deps.gatewaySql
      .prepare(
        `
      UPDATE media_jobs
      SET status = 'ready', output_json = @outputJson, updated_at = @updatedAt, completed_at = @completedAt
      WHERE job_id = @jobId
    `,
      )
      .run({
        outputJson: JSON.stringify({
          mediaType: attachment.mediaType ?? detectAttachmentMediaType(attachment.mimeType),
          extractPreview: attachment.extractPreview,
        }),
        updatedAt: completedAt,
        completedAt,
        jobId,
      });
    await this.deps.gatewaySql
      .prepare(
        `
      UPDATE chat_attachments
      SET ocr_text = COALESCE(ocr_text, @ocrText), analysis_status = 'ready'
      WHERE attachment_id = @attachmentId
    `,
      )
      .run({
        ocrText: attachment.extractPreview ?? null,
        attachmentId,
      });
  }

  private async transcribeAudioBytes(
    bytes: Buffer,
    mimeType?: string,
    language?: string,
  ): Promise<VoiceTranscribeResponse> {
    const started = Date.now();
    const runtime = await getManagedVoiceRuntimeStatus(this.deps.storage.systemSettings);
    const binPath = process.env.GOATCITADEL_WHISPER_CPP_BIN?.trim() || runtime.binaryPath;
    const modelPath = process.env.GOATCITADEL_WHISPER_CPP_MODEL_PATH?.trim() || runtime.selectedModelPath;
    const ffmpegPath = process.env.GOATCITADEL_FFMPEG_BIN?.trim() || runtime.ffmpegPath;
    const extraArgs = parseVoiceCliArgs(process.env.GOATCITADEL_WHISPER_CPP_ARGS);
    if (!binPath) {
      const now = new Date().toISOString();
      await this.deps.storage.systemSettings.set(VOICE_STATUS_SETTING_KEY, {
        state: "error",
        provider: DEFAULT_VOICE_PROVIDER,
        modelId: runtime.selectedModelId,
        runtimeReady: false,
        lastError: "No whisper.cpp runtime is configured.",
        updatedAt: now,
      });
      throw new Error(
        "Local STT is not configured. Install the managed voice runtime or set GOATCITADEL_WHISPER_CPP_BIN.",
      );
    }

    const tempBase = path.join(os.tmpdir(), `goatcitadel-whisper-${randomUUID()}`);
    const ext = extFromMimeType(mimeType);
    const inputPath = `${tempBase}${ext}`;
    const normalizedInputPath = `${tempBase}-normalized.wav`;
    const outputBase = `${tempBase}-out`;
    const outputPath = `${outputBase}.txt`;

    await this.deps.storage.systemSettings.set(VOICE_STATUS_SETTING_KEY, {
      state: "running",
      provider: DEFAULT_VOICE_PROVIDER,
      modelId: runtime.selectedModelId,
      runtimeReady: Boolean(binPath && (modelPath || process.env.GOATCITADEL_WHISPER_CPP_BIN?.trim())),
      updatedAt: new Date().toISOString(),
    });

    try {
      await fs.writeFile(inputPath, bytes);
      const whisperInputPath = await normalizeAudioForWhisper({
        inputPath,
        outputPath: normalizedInputPath,
        mimeType,
        ffmpegPath,
      });
      const args = [...extraArgs];
      if (modelPath) {
        args.push("-m", modelPath);
      }
      args.push("-f", whisperInputPath, "-otxt", "-of", outputBase);
      if (language?.trim()) {
        args.push("-l", language.trim());
      }
      await execFileAsync(binPath, args, {
        timeout: WHISPER_TRANSCRIBE_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: EXTERNAL_PROCESS_MAX_BUFFER_BYTES,
      });
      const text = (await fs.readFile(outputPath, "utf8")).trim();
      const now = new Date().toISOString();
      await this.deps.storage.systemSettings.set(VOICE_STATUS_SETTING_KEY, {
        state: "stopped",
        provider: DEFAULT_VOICE_PROVIDER,
        modelId: runtime.selectedModelId,
        runtimeReady: true,
        updatedAt: now,
      });
      return {
        text,
        language: language?.trim() || undefined,
        provider: DEFAULT_VOICE_PROVIDER,
        durationMs: Date.now() - started,
      };
    } catch (error) {
      const now = new Date().toISOString();
      const detail = isProcessTimeoutError(error)
        ? `Transcription timed out after ${WHISPER_TRANSCRIBE_TIMEOUT_MS}ms and was terminated.`
        : (error as Error).message;
      await this.deps.storage.systemSettings.set(VOICE_STATUS_SETTING_KEY, {
        state: "error",
        provider: DEFAULT_VOICE_PROVIDER,
        modelId: runtime.selectedModelId,
        runtimeReady: false,
        lastError: detail,
        updatedAt: now,
      });
      throw new Error(`Local STT failed: ${detail}`, { cause: error });
    } finally {
      await Promise.allSettled([
        fs.rm(inputPath, { force: true }),
        fs.rm(normalizedInputPath, { force: true }),
        fs.rm(outputPath, { force: true }),
      ]);
    }
  }
}
