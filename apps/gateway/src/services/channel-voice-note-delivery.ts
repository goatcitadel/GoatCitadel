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
  /** Queues one channel message to follow the delivery `afterIdempotencyKey` names; rejects when it is refused. */
  send: (input: ChannelReplySend, afterIdempotencyKey?: string) => Promise<void>;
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
  try {
    const attachment = await buildChannelVoiceReplyAttachment(voice, {
      isChannelVoiceReplyEnabled: () => true,
      synthesizeSpeech,
      recordDevDiagnostic,
    });
    if (!attachment) return;
    const { idempotencyKey, ...reply } = textReply;
    await send(
      {
        ...reply,
        message: "",
        attachments: [attachment],
        ...(idempotencyKey ? { idempotencyKey: `${idempotencyKey}:voice` } : {}),
      },
      idempotencyKey,
    );
  } catch (error) {
    recordSafely(recordDevDiagnostic, {
      level: "warn",
      category: "voice",
      event: "voice.reply.send_failed",
      message: "The voice reply could not be made or sent; the text reply was delivered.",
      context: {
        channelKey: voice.channelKey,
        connectionId: voice.connectionId,
        error: error instanceof Error ? error.message : String(error),
      },
    });
  }
}

/** Records a diagnostic; reports whether it was recorded. A failing diagnostic must never fail the reply either. */
function recordSafely(
  record: VoiceNoteDelivery["recordDevDiagnostic"],
  entry: Parameters<VoiceNoteDelivery["recordDevDiagnostic"]>[0],
): boolean {
  try {
    record(entry);
    return true;
  } catch {
    return false;
  }
}
