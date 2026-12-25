import type { ChannelAttachmentInput } from "@goatcitadel/contracts";
import { VOICE_REPLY_TAGGED_HINT } from "@goatcitadel/contracts/voice-reply-tags";

/**
 * Channel voice replies (Competitive-gap program phase B2b).
 *
 * Given an assistant reply that is about to be delivered to a channel, decide
 * whether to additionally synthesize a TTS voice note and return it as an
 * inline audio attachment for the existing outbound attachment lane. The
 * voice note is sent as its own `channel.send` after the text reply was
 * delivered (`channel-voice-note-delivery.ts`), so a voice note the channel
 * refuses never costs the text.
 *
 * Invariants:
 * - The text reply is ALWAYS sent regardless of what happens here — audio is
 *   additive (accessibility + evidence). This module never throws; every
 *   failure path resolves to `undefined` plus a dev diagnostic.
 * - Gated behind the shipped-on `channelVoiceReplyV1Enabled` feature flag
 *   AND a per-connection `voiceReplyMode` preference. An unset mode is
 *   "inbound": a voice message gets a voice reply, a typed one gets text.
 *
 * Governance posture: TTS renders only the already-policy-gated assistant
 * reply. The text passed here has already cleared the outbound sanitizer and
 * tool-policy gates, so no additional content scanning is performed — adding
 * one would create a second, divergent policy surface.
 */

/** When a connection speaks its replies; the same modes as `VoiceTtsAutoMode`. */
export type ChannelVoiceReplyMode = "off" | "always" | "inbound" | "tagged";

export const DEFAULT_CHANNEL_VOICE_REPLY_MODE: ChannelVoiceReplyMode = "inbound";

/**
 * Channels whose sender uploads an inline audio file with the reply. The others
 * (Matrix, QQBot, WeCom, Nextcloud Talk, Teams, Google Chat, LINE, ntfy, Zalo)
 * either refuse inline attachments or render them as a text line.
 */
export const VOICE_REPLY_SUPPORTED_CHANNELS: ReadonlySet<string> = new Set([
  "telegram",
  "whatsapp",
  "slack",
  "discord",
  "mattermost",
]);

/**
 * Hard ceiling on how long the reply path waits for synthesis. The reply
 * delivery is sequential (synthesize first, then send text+audio together),
 * so a hung synthesis must never delay the text reply beyond this bound.
 */
export const VOICE_REPLY_SYNTH_TIMEOUT_MS = 15_000;

export const VOICE_REPLY_ATTACHMENT_TITLE = "voice-reply.ogg";

interface VoiceReplyDiagnosticInput {
  level: "debug" | "info" | "warn" | "error";
  category: string;
  event: string;
  message: string;
  context?: Record<string, unknown>;
}

export interface ChannelVoiceReplyDeps {
  isChannelVoiceReplyEnabled: () => boolean;
  /** The signal aborts when the time for a voice note has run out. */
  synthesizeSpeech: (input: {
    text: string;
    signal?: AbortSignal;
  }) => Promise<{ bytesBase64: string; mimeType: string }>;
  recordDevDiagnostic?: (input: VoiceReplyDiagnosticInput) => void;
}

export interface ChannelVoiceReplyInput {
  /** Already-policy-gated assistant reply text about to be delivered. */
  text: string;
  /** Normalized channel key, e.g. "telegram". */
  channelKey: string;
  /** Connection config carrying the per-connection `voiceReplyMode` field. */
  connectionConfig: Record<string, unknown>;
  connectionId?: string;
  /** Whether the reply carried a spoken-reply tag (see `voice-reply-tags.ts`). */
  tagged?: boolean;
  /**
   * Whether the inbound message that triggered this reply was a voice message.
   * Threaded from the gateway reply path, which derives it from the persisted
   * voice-transcript content prefix — see `shouldSynthesizeVoiceReply`.
   */
  wasVoiceInbound?: boolean;
}

/** Reads a connection's mode. The legacy value "voice_on_voice" is "inbound"; anything unset or unknown is the default. */
export function readChannelVoiceReplyMode(config: Record<string, unknown>): ChannelVoiceReplyMode {
  const raw = config.voiceReplyMode;
  if (raw === "off" || raw === "always" || raw === "inbound" || raw === "tagged") {
    return raw;
  }
  return DEFAULT_CHANNEL_VOICE_REPLY_MODE;
}

/** The model's instruction for this connection's spoken replies: only a tagged connection needs one. */
export function channelVoiceReplyInstruction(config: Record<string, unknown>): string | undefined {
  return readChannelVoiceReplyMode(config) === "tagged" ? VOICE_REPLY_TAGGED_HINT : undefined;
}

export function shouldSynthesizeVoiceReply(input: {
  mode: ChannelVoiceReplyMode;
  wasVoiceInbound?: boolean;
  tagged?: boolean;
}): boolean {
  if (input.mode === "off") {
    return false;
  }
  if (input.mode === "always") {
    return true;
  }
  if (input.mode === "tagged") {
    return input.tagged === true;
  }
  // mode === "inbound": synthesize only when the inbound message that
  // triggered this reply was itself voice. The reply path (gateway-service
  // `respondToExistingChatMessage`) threads `wasVoiceInbound`, derived
  // from the `[voice transcript — untrusted, auto-transcribed]` content framing.
  // Strict on purpose: an `undefined` marker (a caller that does not report
  // inbound modality) degrades to text-only rather than synthesizing.
  return input.wasVoiceInbound === true;
}

/** Whether this connection's sender uploads the voice reply. A Slack webhook refuses inline files and would fail the text too. */
export function channelUploadsVoiceAudio(channelKey: string, config: Record<string, unknown>): boolean {
  const normalizedKey = channelKey.toLowerCase();
  if (!VOICE_REPLY_SUPPORTED_CHANNELS.has(normalizedKey)) {
    return false;
  }
  if (normalizedKey === "slack") {
    // The Slack sender uses the webhook when either setting holds one, so either one means no file uploads.
    return ![config.webhookUrl, config.webhookUrlEnv].some((value) => typeof value === "string" && value.trim());
  }
  return true;
}

async function synthesizeWithHardTimeout(
  deps: ChannelVoiceReplyDeps,
  text: string,
): Promise<{ bytesBase64: string; mimeType: string }> {
  let timer: NodeJS.Timeout | undefined;
  const outOfTime = new AbortController();
  try {
    return await Promise.race([
      deps.synthesizeSpeech({ text, signal: outOfTime.signal }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Voice reply synthesis exceeded the ${VOICE_REPLY_SYNTH_TIMEOUT_MS}ms reply-path budget.`));
          // Speech nobody will send would only hold up the next reply.
          outOfTime.abort();
        }, VOICE_REPLY_SYNTH_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Returns an inline audio `ChannelAttachmentInput` when a voice reply should
 * accompany the text reply, or `undefined` when voice is disabled, the
 * channel cannot deliver native inline audio, or synthesis fails. Never
 * throws.
 */
export async function buildChannelVoiceReplyAttachment(
  input: ChannelVoiceReplyInput,
  deps: ChannelVoiceReplyDeps,
): Promise<ChannelAttachmentInput | undefined> {
  try {
    if (!deps.isChannelVoiceReplyEnabled()) {
      return undefined;
    }
    const text = input.text?.trim();
    if (!text) {
      return undefined;
    }
    const mode = readChannelVoiceReplyMode(input.connectionConfig ?? {});
    if (!shouldSynthesizeVoiceReply({ mode, wasVoiceInbound: input.wasVoiceInbound, tagged: input.tagged })) {
      return undefined;
    }
    if (!channelUploadsVoiceAudio(input.channelKey, input.connectionConfig ?? {})) {
      deps.recordDevDiagnostic?.({
        level: "debug",
        category: "voice",
        event: "voice.reply.skipped_channel",
        message: "Voice reply skipped: this connection cannot send an audio file.",
        context: { channelKey: input.channelKey, connectionId: input.connectionId },
      });
      return undefined;
    }

    const synthesized = await synthesizeWithHardTimeout(deps, text);
    return {
      title: VOICE_REPLY_ATTACHMENT_TITLE,
      mimeType: synthesized.mimeType,
      dataBase64: synthesized.bytesBase64,
    };
  } catch (error) {
    deps.recordDevDiagnostic?.({
      level: "warn",
      category: "voice",
      event: "voice.reply.synthesis_failed",
      message: "Voice reply synthesis failed; delivering text-only reply.",
      context: {
        channelKey: input.channelKey,
        connectionId: input.connectionId,
        error: error instanceof Error ? error.message : String(error),
      },
    });
    return undefined;
  }
}
