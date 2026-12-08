import type {
  ChannelAttachmentInput,
  ChannelSendInput,
  ChatAttachmentRecord,
  IntegrationConnection,
} from "@goatcitadel/contracts";
import { describeChannelCapabilities } from "@goatcitadel/gateway-core";
import { MAX_INLINE_ATTACHMENT_BYTES, normalizeExplicitAttachments } from "./channel-attachment-payload.js";

export async function planCommsVideoDelivery(
  host: { getChatAttachment?(id: string): Promise<ChatAttachmentRecord> },
  input: ChannelSendInput,
  connection: IntegrationConnection,
) {
  const getAttachment = host.getChatAttachment?.bind(host);
  if (!getAttachment || (!input.attachmentIds?.length && !input.attachments?.some((item) => item.attachmentId))) {
    return { attachmentIds: input.attachmentIds, attachments: input.attachments, links: [] };
  }
  const inline = describeChannelCapabilities(connection.key, connection.config).supportedAttachmentSources.includes(
    "inline",
  );
  return planChannelVideoDelivery(
    {
      attachmentIds: input.attachmentIds,
      attachments: input.attachments,
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
      cockpitOrigin: process.env.MISSION_CONTROL_ORIGIN,
      inlineMaxBytes: inline ? MAX_INLINE_ATTACHMENT_BYTES : 0,
    },
    getAttachment,
  );
}

export async function planChannelVideoDelivery(
  input: {
    attachmentIds?: string[];
    attachments?: ChannelAttachmentInput[];
    sessionId?: string;
    workspaceId?: string;
    inlineMaxBytes: number;
    cockpitOrigin?: string;
  },
  getChatAttachment: (
    id: string,
  ) => Promise<Pick<ChatAttachmentRecord, "sessionId" | "workspaceId" | "mimeType" | "sizeBytes">>,
): Promise<{ attachmentIds?: string[]; attachments?: ChannelAttachmentInput[]; links: string[] }> {
  const retained = new Set((input.attachmentIds ?? []).map((id) => id.trim()).filter(Boolean));
  const attachments = normalizeExplicitAttachments(input.attachments);
  const hydrated = new Set(attachments.filter((item) => item.url || item.dataBase64).map((item) => item.attachmentId));
  const pending = new Set(retained);
  for (const item of attachments) {
    if (item.attachmentId && !hydrated.has(item.attachmentId)) pending.add(item.attachmentId);
  }
  const fallback = new Set<string>();
  for (const id of pending) {
    if (hydrated.has(id)) continue;
    const record = await getChatAttachment(id);
    if (!record.mimeType.toLowerCase().startsWith("video/")) continue;
    if (
      !input.sessionId ||
      record.sessionId !== input.sessionId ||
      (input.workspaceId !== undefined && (record.workspaceId ?? "default") !== input.workspaceId)
    ) {
      throw new Error("Video attachment is not part of this Chat session.");
    }
    if (record.sizeBytes > Math.min(MAX_INLINE_ATTACHMENT_BYTES, input.inlineMaxBytes)) fallback.add(id);
  }
  if (!fallback.size) {
    return { attachmentIds: input.attachmentIds, attachments: input.attachments, links: [] };
  }

  const origin = input.cockpitOrigin ? URL.parse(input.cockpitOrigin) : null;
  if (!origin || !["https:", "http:"].includes(origin.protocol) || origin.username || origin.password) {
    throw new Error("Configure MISSION_CONTROL_ORIGIN to deliver the video as a Cockpit link.");
  }
  origin.pathname = origin.pathname.replace(/\/?$/u, "/chat");
  origin.search = "";
  origin.hash = "";
  origin.searchParams.set("sessionId", input.sessionId!);
  return {
    attachmentIds: [...retained].filter((id) => !fallback.has(id)),
    attachments: input.attachments?.filter((item) => !item.attachmentId || !fallback.has(item.attachmentId.trim())),
    links: [origin.href],
  };
}
