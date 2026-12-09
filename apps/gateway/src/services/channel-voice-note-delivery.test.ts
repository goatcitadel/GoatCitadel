import { describe, expect, it, vi } from "vitest";
import { sendChannelVoiceNote } from "./channel-voice-note-delivery.js";

const voice = {
  text: "Dinner is at seven.",
  channelKey: "telegram",
  connectionConfig: { voiceReplyMode: "always" },
  connectionId: "conn-1",
};
const textReply = {
  connectionId: "conn-1",
  target: "chat-1",
  message: "Dinner is at seven.",
  idempotencyKey: "reply-1",
};

describe("sendChannelVoiceNote", () => {
  it("never throws when the voice fails and its diagnostic throws too", async () => {
    const send = vi.fn();
    await expect(
      sendChannelVoiceNote(voice, textReply, {
        synthesizeSpeech: vi.fn().mockRejectedValue(new Error("voice missing")),
        recordDevDiagnostic: () => {
          throw new Error("diagnostics down");
        },
        send,
      }),
    ).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it("queues the voice note to follow its text reply", async () => {
    const send = vi.fn();
    await sendChannelVoiceNote(voice, textReply, {
      synthesizeSpeech: vi.fn().mockResolvedValue({ audioBase64: "T2dnUw==", mimeType: "audio/ogg" }),
      recordDevDiagnostic: vi.fn(),
      send,
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ message: "", idempotencyKey: "reply-1:voice" }),
      "reply-1",
    );
  });

  it("records a refused voice note without throwing", async () => {
    const recordDevDiagnostic = vi.fn();
    await sendChannelVoiceNote(voice, textReply, {
      synthesizeSpeech: vi.fn().mockResolvedValue({ audioBase64: "T2dnUw==", mimeType: "audio/ogg" }),
      recordDevDiagnostic,
      send: vi.fn().mockRejectedValue(new Error("blocked voice messages")),
    });
    expect(recordDevDiagnostic).toHaveBeenCalledWith(expect.objectContaining({ event: "voice.reply.send_failed" }));
  });
});
