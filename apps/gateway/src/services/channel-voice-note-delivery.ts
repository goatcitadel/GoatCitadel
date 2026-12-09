import type { ChannelSendInput } from "@goatcitadel/contracts";
import {
  buildChannelVoiceReplyAttachment,
  type ChannelVoiceReplyDeps,
  type ChannelVoiceReplyInput,
} from "./channel-voice-reply-service.js";

type ChannelReplySend = ChannelSendInput & { idempotencyKey?: string };

/** How the voice note is made and sent: the computer's voice, the channel send, and the developer diagnostics. */
export interface VoiceNoteDelivery {
  synthesizeSpeech: ChannelVoiceReplyDeps["synthesizeSpeech"];
  recordDevDiagnostic: NonNullable<ChannelVoiceReplyDeps["recordDevDiagnostic"]>;
  /** Sends one channel message; rejects when the channel did not take it. */
  send: (input: ChannelReplySend) => Promise<void>;
}

/**
 * Sends the spoken reply after its text reply went out, as a message of its own. Making or sending the voice note can
 * fail (a recipient who blocks voice messages, a slow or missing voice), and the text reply has already arrived, so
 * a failure is only recorded. Never throws.
 */
export async function sendChannelVoiceNote(
  voice: ChannelVoiceReplyInput,
  textReply: ChannelReplySend,
  { synthesizeSpeech, recordDevDiagnostic, send }: VoiceNoteDelivery,
): Promise<void> {
  const attachment = await buildChannelVoiceReplyAttachment(voice, {
    isChannelVoiceReplyEnabled: () => true,
    synthesizeSpeech,
    recordDevDiagnostic,
  });
  if (!attachment) return;
  const { idempotencyKey, ...reply } = textReply;
  try {
    await send({
      ...reply,
      message: "",
      attachments: [attachment],
      ...(idempotencyKey ? { idempotencyKey: `${idempotencyKey}:voice` } : {}),
    });
  } catch (error) {
    try {
      recordDevDiagnostic({
        level: "warn",
        category: "voice",
        event: "voice.reply.send_failed",
        message: "The voice reply could not be sent; the text reply was delivered.",
        context: {
          channelKey: voice.channelKey,
          connectionId: voice.connectionId,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    } catch {
      // Diagnostics must never fail the reply either.
    }
  }
}
