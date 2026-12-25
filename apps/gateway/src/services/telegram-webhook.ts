import {
  asRecord,
  asString,
  hashRawBodyDigest,
  timingSafeStringEqual,
  type JsonRecord,
} from "./webhook-json-helpers.js";

const TELEGRAM_WEBHOOK_PATH = /^\/api\/v1\/integrations\/connections\/[^/]+\/telegram\/webhook$/i;

/**
 * Structured reference to an inbound Telegram voice note / audio message.
 * Only a reference is emitted — never media bytes. Download + transcription
 * happen later in the dispatch flow, after the sender trust gate.
 */
export type TelegramVoiceMediaRef = {
  kind: "voice" | "audio";
  fileId: string;
  mimeType?: string;
  durationSeconds?: number;
};

/** A photo or file on a Telegram message: a reference only, never bytes. */
export type TelegramFileMediaRef = { fileId: string; fileName?: string; mimeType?: string };

export type TelegramWebhookNormalization =
  | {
      kind: "message";
      eventType: "message" | "channel_post";
      eventId: string;
      account: string;
      actorId: string;
      actorType: "user" | "system";
      content: string;
      room?: string;
      peer?: string;
      threadId?: string;
      deliveryReplyToMessageId: string;
      metadata: Record<string, unknown>;
      /** Present only when channelVoiceInboundV1Enabled and the update carries voice/audio. */
      voiceMedia?: TelegramVoiceMediaRef;
      /** The photo, document or video on the message. Telegram puts one on each; an album is several messages. */
      fileMedia?: TelegramFileMediaRef;
    }
  | {
      kind: "callback";
      eventType: "callback_query";
      eventId: string;
      callbackQueryId: string;
      account: string;
      actorId: string;
      actorType: "user";
      content: string;
      room?: string;
      peer?: string;
      threadId?: string;
      deliveryReplyToMessageId?: string;
      metadata: Record<string, unknown>;
    }
  | {
      kind: "ignore";
      eventType?: string;
      reason: string;
    };

export function isTelegramWebhookPath(url: string): boolean {
  const pathname = url.split("?", 1)[0] ?? url;
  return TELEGRAM_WEBHOOK_PATH.test(pathname);
}

export function verifyTelegramWebhookSecretToken(providedToken: string | undefined, expectedToken: string): boolean {
  const provided = providedToken?.trim();
  const expected = expectedToken.trim();
  if (!provided || !expected) {
    return false;
  }
  return timingSafeStringEqual(provided, expected);
}

export function deriveTelegramWebhookIdempotencyKey(connectionId: string, payload: unknown, rawBody: Buffer): string {
  const root = asRecord(payload);
  const updateId = valueToIdString(root.update_id);
  if (updateId) {
    return `telegram:${connectionId}:${updateId}`;
  }
  return `telegram:${connectionId}:${hashRawBodyDigest(rawBody)}`;
}

export function normalizeTelegramWebhookPayload(input: {
  connectionId: string;
  payload: unknown;
  /**
   * channelVoiceInboundV1Enabled gate. Callers pass the resolved flag (on by default). Absent/false ⇒ voice/audio
   * updates keep today's behavior: no content, so they are silently ignored.
   */
  voiceInboundEnabled?: boolean;
}): TelegramWebhookNormalization {
  const root = asRecord(input.payload);
  const callbackQuery = asRecord(root.callback_query);
  if (Object.keys(callbackQuery).length > 0) {
    return normalizeTelegramCallbackQuery(input.connectionId, root, callbackQuery);
  }

  const message = asRecord(root.message);
  const channelPost = asRecord(root.channel_post);
  const effectiveMessage =
    Object.keys(message).length > 0 ? message : Object.keys(channelPost).length > 0 ? channelPost : undefined;
  const eventType =
    effectiveMessage === message
      ? "message"
      : effectiveMessage === channelPost
        ? "channel_post"
        : detectUnsupportedTelegramEventType(root);

  if (!effectiveMessage) {
    return {
      kind: "ignore",
      eventType,
      reason: `Unsupported Telegram webhook envelope: ${eventType ?? "unknown"}`,
    };
  }

  const from = asRecord(effectiveMessage.from);
  if (from.is_bot === true) {
    return {
      kind: "ignore",
      eventType,
      reason: "Ignoring bot-authored Telegram event",
    };
  }

  const senderChat = asRecord(effectiveMessage.sender_chat);
  const chat = asRecord(effectiveMessage.chat);
  const chatId = valueToIdString(chat.id);
  const messageId = valueToIdString(effectiveMessage.message_id);
  const voiceMedia = input.voiceInboundEnabled === true ? readTelegramVoiceMedia(effectiveMessage) : undefined;
  const file = readTelegramFileMedia(effectiveMessage, messageId);
  const content =
    asString(effectiveMessage.text) ??
    asString(effectiveMessage.caption) ??
    (voiceMedia ? `[telegram ${voiceMedia.kind} message]` : file ? `[telegram ${file.kind}]` : undefined);
  const actorId = valueToIdString(from.id) ?? valueToIdString(senderChat.id);
  const actorType: "user" | "system" = valueToIdString(from.id) ? "user" : "system";

  if (!chatId || !messageId || !content || !actorId) {
    return {
      kind: "ignore",
      eventType,
      reason: "Missing Telegram chat, message id, content, or actor id",
    };
  }

  const chatType = asString(chat.type);
  const isPrivate = chatType === "private";
  const threadId = !isPrivate ? valueToIdString(effectiveMessage.message_thread_id) : undefined;
  const replyToMessageId = valueToIdString(asRecord(effectiveMessage.reply_to_message).message_id);

  return {
    kind: "message",
    eventType: eventType === "channel_post" ? "channel_post" : "message",
    eventId: messageId,
    account: input.connectionId,
    actorId,
    actorType,
    content,
    ...(voiceMedia ? { voiceMedia } : {}),
    ...(file ? { fileMedia: file.media } : {}),
    room: isPrivate ? undefined : chatId,
    peer: isPrivate ? chatId : undefined,
    threadId,
    deliveryReplyToMessageId: messageId,
    metadata: compactRecord({
      updateId: valueToIdString(root.update_id),
      chatId,
      chatType,
      chatTitle: asString(chat.title),
      chatUsername: asString(chat.username),
      messageId,
      threadId,
      replyToMessageId,
      actorUsername: asString(from.username),
      actorDisplayName: renderTelegramDisplayName(from),
      senderChatTitle: asString(senderChat.title),
    }),
  };
}

function normalizeTelegramCallbackQuery(
  connectionId: string,
  root: JsonRecord,
  callbackQuery: JsonRecord,
): TelegramWebhookNormalization {
  const callbackQueryId = valueToIdString(callbackQuery.id);
  const from = asRecord(callbackQuery.from);
  const message = asRecord(callbackQuery.message);
  const chat = asRecord(message.chat);
  const chatId = valueToIdString(chat.id);
  const messageId = valueToIdString(message.message_id);
  const data = asString(callbackQuery.data);
  const actorId = valueToIdString(from.id);
  if (!callbackQueryId || !chatId || !data || !actorId) {
    return {
      kind: "ignore",
      eventType: "callback_query",
      reason: "Missing Telegram callback query id, chat, data, or actor id",
    };
  }

  const chatType = asString(chat.type);
  const isPrivate = chatType === "private";
  const threadId = !isPrivate ? valueToIdString(message.message_thread_id) : undefined;

  return {
    kind: "callback",
    eventType: "callback_query",
    eventId: callbackQueryId,
    callbackQueryId,
    account: connectionId,
    actorId,
    actorType: "user",
    content: data,
    room: isPrivate ? undefined : chatId,
    peer: isPrivate ? chatId : undefined,
    threadId,
    deliveryReplyToMessageId: messageId,
    metadata: compactRecord({
      updateId: valueToIdString(root.update_id),
      chatId,
      chatType,
      chatTitle: asString(chat.title),
      chatUsername: asString(chat.username),
      messageId,
      threadId,
      callbackQueryId,
      callbackData: data,
      actorUsername: asString(from.username),
      actorDisplayName: renderTelegramDisplayName(from),
    }),
  };
}

function readTelegramVoiceMedia(message: JsonRecord): TelegramVoiceMediaRef | undefined {
  for (const kind of ["voice", "audio"] as const) {
    const media = asRecord(message[kind]);
    const fileId = asString(media.file_id);
    if (!fileId) {
      continue;
    }
    const duration = media.duration;
    return {
      kind,
      fileId,
      ...(asString(media.mime_type) ? { mimeType: asString(media.mime_type) } : {}),
      ...(typeof duration === "number" && Number.isFinite(duration) && duration >= 0
        ? { durationSeconds: duration }
        : {}),
    };
  }
  return undefined;
}

/** Largest photo a vision model is sent; Telegram offers each photo in several sizes, smallest first. */
const MAX_VISION_PHOTO_BYTES = 5 * 1024 * 1024;

function readTelegramFileMedia(
  message: JsonRecord,
  messageId: string | undefined,
): { kind: "photo" | "document" | "video"; media: TelegramFileMediaRef } | undefined {
  const sizes = (Array.isArray(message.photo) ? message.photo : [])
    .map((entry) => asRecord(entry))
    .filter((size) => asString(size.file_id));
  const usable = sizes.filter((size) => typeof size.file_size !== "number" || size.file_size <= MAX_VISION_PHOTO_BYTES);
  const photoId = asString((usable.at(-1) ?? sizes[0])?.file_id);
  if (photoId) {
    // Telegram always re-encodes a photo as JPEG and gives it no name.
    return {
      kind: "photo",
      media: { fileId: photoId, fileName: `photo-${messageId ?? "telegram"}.jpg`, mimeType: "image/jpeg" },
    };
  }
  for (const [key, kind] of [
    ["document", "document"],
    ["video", "video"],
    ["video_note", "video"],
  ] as const) {
    const media = asRecord(message[key]);
    const fileId = asString(media.file_id);
    if (!fileId) {
      continue;
    }
    const mimeType = asString(media.mime_type) ?? (kind === "video" ? "video/mp4" : undefined);
    const fileName =
      asString(media.file_name) ?? (kind === "video" ? `video-${messageId ?? "telegram"}.mp4` : undefined);
    return { kind, media: { fileId, ...(fileName ? { fileName } : {}), ...(mimeType ? { mimeType } : {}) } };
  }
  return undefined;
}

function detectUnsupportedTelegramEventType(root: JsonRecord): string | undefined {
  const knownEventTypes = [
    "edited_message",
    "edited_channel_post",
    "inline_query",
    "chosen_inline_result",
    "my_chat_member",
    "chat_member",
    "chat_join_request",
  ];
  return knownEventTypes.find((key) => Object.keys(asRecord(root[key])).length > 0);
}

function renderTelegramDisplayName(from: JsonRecord): string | undefined {
  const firstName = asString(from.first_name);
  const lastName = asString(from.last_name);
  const fullName = [firstName, lastName].filter(Boolean).join(" ").trim();
  return fullName || asString(from.username);
}

function compactRecord(record: JsonRecord): JsonRecord {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
}

function valueToIdString(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim();
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  return undefined;
}
