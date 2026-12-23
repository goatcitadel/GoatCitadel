import { randomUUID } from "node:crypto";
import type { ChatAttachmentRecord, ChatMessageRecord } from "@goatcitadel/contracts";
import type { ChannelSecretOwner } from "./channel-secret-resolution.js";
import type { ChannelMediaDownloadResult, ChannelVoiceInboundRequest } from "./channel-voice-inbound-service.js";

/**
 * Photos and files people send to a channel. A provider callback stores only a secret-free reference; the durable
 * inbound worker downloads the bytes after the sender gate and saves them as ordinary Chat attachments.
 */

/** A photo or file on an inbound message: where to download it, and what the sender's app called it. */
export type ChannelInboundMediaRequest = ChannelVoiceInboundRequest & { fileName?: string };

type WithoutConfig<T> = T extends unknown ? Omit<T, "connectionConfig"> : never;
type StoredMediaRequest = WithoutConfig<ChannelInboundMediaRequest>;

/** What one turn reads (chat-turn-user-message.ts), so no more than this is downloaded for a message. */
export const MAX_INBOUND_MEDIA_PER_MESSAGE = 6;
/** Bounds the stored envelope. The worker names how many files it left out, up to this many. */
export const MAX_INBOUND_MEDIA_REFERENCES = 20;

const MAX_NAME_CHARS = 120;
const UNKNOWN_MIME_TYPE = "application/octet-stream";

type InboundAttachments = NonNullable<ChatMessageRecord["attachments"]>;

export interface ChannelInboundMediaDeps {
  /** The recorded message, when an earlier attempt got that far. */
  readRecordedMessage: (messageId: string) => Promise<ChatMessageRecord | undefined>;
  downloadChannelMedia: (
    request: ChannelVoiceInboundRequest,
    owner: ChannelSecretOwner,
  ) => Promise<ChannelMediaDownloadResult>;
  uploadChatAttachment: (input: {
    sessionId: string;
    fileName: string;
    mimeType: string;
    bytes: Buffer;
    analysis?: "skip";
  }) => Promise<ChatAttachmentRecord>;
}

export interface ReceivedInboundMedia {
  content: string;
  attachments?: InboundAttachments;
}

/**
 * Saves a message's files and returns what to record. A file that can't be received never drops the message: the text
 * says which one and why. A message that is already recorded is returned as it was recorded, because a retry must
 * ingest exactly the same event and must not download anything again.
 */
export async function receiveInboundMedia(
  deps: ChannelInboundMediaDeps,
  input: {
    /** Stored references, without connection config. */
    requests: readonly StoredMediaRequest[] | undefined;
    /** The connection's current config, read when the worker runs. */
    connectionConfig: Record<string, unknown>;
    owner: ChannelSecretOwner;
    sessionId: string;
    messageId: string;
    content: string;
    onFailure: (reason: string, detail?: unknown) => void;
    assertCurrent: () => void;
  },
): Promise<ReceivedInboundMedia> {
  const requests = input.requests ?? [];
  if (requests.length === 0) {
    return { content: input.content };
  }
  const recorded = await deps.readRecordedMessage(input.messageId);
  if (recorded) {
    return { content: recorded.content, attachments: recorded.attachments };
  }
  const attachments: InboundAttachments = [];
  const notes: string[] = [];
  for (const request of requests.slice(0, MAX_INBOUND_MEDIA_PER_MESSAGE)) {
    const name = readableFileName(request.fileName);
    const failed = (reason: string, detail?: unknown) => {
      input.onFailure(reason, detail);
      notes.push(`[${name ? `The file "${name}"` : "A file"} could not be received: ${describeFailure(reason)}]`);
    };
    let media: ChannelMediaDownloadResult;
    try {
      media = await deps.downloadChannelMedia({ ...request, connectionConfig: input.connectionConfig }, input.owner);
    } catch (error) {
      failed("download_failed", error);
      continue;
    } finally {
      input.assertCurrent();
    }
    if (!media.ok) {
      failed(media.reason, media.detail);
      continue;
    }
    try {
      const mimeType = readMimeType(media.mimeType, media.bytes);
      const saved = await deps.uploadChatAttachment({
        sessionId: input.sessionId,
        fileName: name ?? `file-${randomUUID().slice(0, 8)}`,
        mimeType,
        bytes: media.bytes,
        // Local transcription is the voice setting's to allow, and the turn doesn't read a video's transcript.
        ...(/^(?:audio|video)\//.test(mimeType) ? { analysis: "skip" as const } : {}),
      });
      attachments.push({
        attachmentId: saved.attachmentId,
        fileName: saved.fileName,
        mimeType: saved.mimeType,
        sizeBytes: saved.sizeBytes,
      });
    } catch (error) {
      failed("save_failed", error);
    }
    input.assertCurrent();
  }
  const leftOut = requests.length - MAX_INBOUND_MEDIA_PER_MESSAGE;
  if (leftOut > 0) {
    notes.push(
      `[${leftOut} more ${leftOut === 1 ? "file was" : "files were"} left out: a message can bring at most ${MAX_INBOUND_MEDIA_PER_MESSAGE}.]`,
    );
  }
  return {
    content: [input.content, ...notes].join("\n"),
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

/**
 * The type to save a file under. The sender's app names it, so it must look like a type. An image keeps an image type
 * only when its bytes are a format vision models read: any other would be refused by the provider, and again on every
 * later turn that replays it.
 */
function readMimeType(declared: string, bytes: Buffer): string {
  const image = readVisionImageType(bytes);
  if (image) return image;
  const type = declared.split(";")[0]!.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,127}$/.test(type) && !type.startsWith("image/")
    ? type
    : UNKNOWN_MIME_TYPE;
}

function readVisionImageType(bytes: Buffer): string | undefined {
  const head = bytes.subarray(0, 12).toString("latin1");
  if (head.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (head.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (head.startsWith("GIF87a") || head.startsWith("GIF89a")) return "image/gif";
  if (head.startsWith("RIFF") && head.slice(8) === "WEBP") return "image/webp";
  return undefined;
}

/** A sender's file name on one line, without control or invisible characters or the quotes that frame it. */
function readableFileName(name: string | undefined): string | undefined {
  const readable = (name ?? "")
    .replace(/[\p{Cc}\p{Cf}"[\]]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (readable.length <= MAX_NAME_CHARS) return readable || undefined;
  // Keep the extension: it is how a text file is recognised.
  const extension = /\.[A-Za-z0-9]{1,10}$/.exec(readable)?.[0] ?? "";
  return `${readable.slice(0, MAX_NAME_CHARS - extension.length)}${extension}`;
}

function describeFailure(reason: string): string {
  switch (reason) {
    case "media_too_large":
      return "it is too large (20 MB at most).";
    case "url_not_allowlisted":
      return "its download address is not in the network allowlist.";
    case "missing_credentials":
      return "the channel connection has no key to download it with.";
    case "missing_permission":
      return "the Slack app needs the files:read permission.";
    case "save_failed":
      return "it could not be saved.";
    default:
      return "the download failed.";
  }
}
