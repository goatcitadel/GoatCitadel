/**
 * Chat turn user-message & attachment content builders.
 *
 * Pure user-message prompt building and attachment-content helpers for the
 * chat runtime.
 */

import {
  CHAT_ATTACHMENT_PROMPT_PREVIEW_CHARS,
  type ChatAttachmentRecord,
  type ChatInputPart,
  type ChatMessageRecord,
} from "@goatcitadel/contracts";
import type { AsyncStorage as Storage } from "@goatcitadel/storage";
import { isImageMimeType } from "./chat-turn-helpers.js";

/** Starts the file list that follows a user's own words in the text sent to a model. */
export const ATTACHMENT_CONTEXT_HEADING = "Attached file context (from uploaded attachments):";

export interface ChatTurnUserMessageDependencies {
  readonly storage: Pick<Storage, "chatAttachments">;
  readChatAttachmentContent(attachmentId: string): Promise<{
    bytes: Buffer;
  }>;
}

export function buildUserMessagePrompt(message: ChatMessageRecord): string {
  const baseContent = message.content.trim();
  const textParts = Array.isArray(message.parts)
    ? message.parts
        .filter((part): part is Extract<ChatInputPart, { type: "text" }> => part.type === "text")
        .map((part) => part.text.trim())
        .filter(Boolean)
    : [];
  if (textParts.length === 0) {
    return baseContent;
  }
  if (!baseContent) {
    return textParts.join("\n\n");
  }
  if (textParts[0] === baseContent) {
    return textParts.join("\n\n");
  }
  return [baseContent, ...textParts].join("\n\n");
}

export async function resolveMessageAttachments(
  deps: ChatTurnUserMessageDependencies,
  message: ChatMessageRecord,
): Promise<ChatAttachmentRecord[]> {
  const attachmentIds = new Set<string>();
  if (Array.isArray(message.attachments)) {
    for (const attachment of message.attachments) {
      if (attachment?.attachmentId) {
        attachmentIds.add(attachment.attachmentId);
      }
    }
  }
  if (Array.isArray(message.parts)) {
    for (const part of message.parts) {
      if (part.type !== "text" && part.attachmentId) {
        attachmentIds.add(part.attachmentId);
      }
    }
  }
  if (attachmentIds.size === 0) {
    return [];
  }
  return (await deps.storage.chatAttachments.listByIds([...attachmentIds])).slice(0, 6);
}

/**
 * `codeModeRequestEligible` says whether this turn is offered `code_mode.request`. docs.extract_text runs only inside
 * a Code Mode script, so an unextracted attachment names it only then.
 */
export async function buildAttachmentPromptContext(
  deps: ChatTurnUserMessageDependencies,
  input: unknown,
  supportsVision = false,
  codeModeRequestEligible = false,
): Promise<string | undefined> {
  if (!Array.isArray(input) || input.length === 0) {
    return undefined;
  }

  const attachmentIds = input
    .map((item) => (item as Record<string, unknown>).attachmentId)
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  if (attachmentIds.length === 0) {
    return undefined;
  }

  const attachments = (await deps.storage.chatAttachments.listByIds(attachmentIds)).slice(0, 6);
  return formatAttachmentPromptContext(attachments, supportsVision, codeModeRequestEligible);
}

function formatAttachmentPromptContext(
  attachments: ChatAttachmentRecord[],
  sentToVision: boolean | ReadonlySet<string>,
  codeModeRequestEligible: boolean,
): string | undefined {
  if (attachments.length === 0) {
    return undefined;
  }

  const lines = attachments.map((attachment) => {
    const descriptor = `- ${attachment.fileName} (${attachment.mimeType}, ${attachment.sizeBytes} bytes)`;
    if (
      (sentToVision === true || (typeof sentToVision !== "boolean" && sentToVision.has(attachment.attachmentId))) &&
      isImageMimeType(attachment.mimeType)
    ) {
      return `${descriptor}\n  Preview: sent directly to a vision-capable model.`;
    }
    if (!attachment.extractPreview?.trim()) {
      const notExtracted = `${descriptor}\n  Preview: not extracted. attachmentId: ${attachment.attachmentId}.`;
      return codeModeRequestEligible
        ? `${notExtracted} Code Mode can read it with docs.extract_text({ attachmentId }).`
        : notExtracted;
    }
    const normalized = attachment.extractPreview.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n");
    const shown = normalized.slice(0, CHAT_ATTACHMENT_PROMPT_PREVIEW_CHARS);
    if (normalized.length <= CHAT_ATTACHMENT_PROMPT_PREVIEW_CHARS) {
      return `${descriptor}\n  Preview:\n${shown}`;
    }
    const cutNotice =
      `  Only the first ${CHAT_ATTACHMENT_PROMPT_PREVIEW_CHARS} characters of this file are included above; ` +
      `the file has ${attachment.sizeBytes} bytes. Tell the user that you read only its start.`;
    const fullRead = codeModeRequestEligible
      ? ` Code Mode can read all of it with docs.extract_text({ attachmentId: "${attachment.attachmentId}" }).`
      : "";
    return `${descriptor}\n  Preview:\n${shown}\n${cutNotice}${fullRead}`;
  });

  return [ATTACHMENT_CONTEXT_HEADING, ...lines].join("\n");
}

export async function buildAttachmentMessageParts(
  deps: ChatTurnUserMessageDependencies,
  input: unknown,
  prompt: string,
  supportsVision: boolean,
): Promise<Array<Record<string, unknown>> | undefined> {
  if (!supportsVision || !Array.isArray(input) || input.length === 0) {
    return undefined;
  }
  const attachmentIds = input
    .map((item) => (item as Record<string, unknown>).attachmentId)
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  if (attachmentIds.length === 0) {
    return undefined;
  }

  const attachments = (await deps.storage.chatAttachments.listByIds(attachmentIds)).slice(0, 4);
  const { parts } = await readImageMessageParts(deps, attachments);
  return parts.length > 0 ? [{ type: "text", text: prompt }, ...parts] : undefined;
}

async function readImageMessageParts(
  deps: ChatTurnUserMessageDependencies,
  attachments: ChatAttachmentRecord[],
): Promise<{ parts: Array<Record<string, unknown>>; sentIds: Set<string> }> {
  const parts: Array<Record<string, unknown>> = [];
  const sentIds = new Set<string>();
  for (const attachment of attachments.slice(0, 4)) {
    if (!isImageMimeType(attachment.mimeType)) {
      continue;
    }
    try {
      const content = await deps.readChatAttachmentContent(attachment.attachmentId);
      if (content.bytes.length > 5 * 1024 * 1024) {
        continue;
      }
      const dataUrl = `data:${attachment.mimeType};base64,${content.bytes.toString("base64")}`;
      parts.push({
        type: "image_url",
        image_url: {
          url: dataUrl,
        },
      });
      sentIds.add(attachment.attachmentId);
    } catch {
      // keep chat flowing even if one image cannot be loaded
    }
  }

  return { parts, sentIds };
}

export async function buildUserMessageContent(
  deps: ChatTurnUserMessageDependencies,
  message: ChatMessageRecord,
  supportsVision: boolean,
  codeModeRequestEligible: boolean,
): Promise<string | Array<Record<string, unknown>>> {
  const prompt = buildUserMessagePrompt(message);
  const attachments = await resolveMessageAttachments(deps, message);
  const images = supportsVision
    ? await readImageMessageParts(deps, attachments)
    : { parts: [], sentIds: new Set<string>() };
  // Every attachment retains its bounded context, even when one image loads.
  // Only successfully included image parts may claim direct vision delivery.
  const attachmentContext = formatAttachmentPromptContext(attachments, images.sentIds, codeModeRequestEligible);
  const text = attachmentContext ? `${prompt}\n\n${attachmentContext}` : prompt;
  return images.parts.length > 0 ? [{ type: "text", text }, ...images.parts] : text;
}
