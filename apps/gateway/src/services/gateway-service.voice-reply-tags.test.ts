import { describe, expect, it, vi } from "vitest";
import { GatewayService } from "./gateway-service.js";
import { VOICE_REPLY_TAGGED_HINT } from "@goatcitadel/contracts/voice-reply-tags";

/** The channel reply path with the chat turn and the send faked, for a connection with the given voice mode. */
function createReplyHarness(voiceReplyMode: string, assistantContent: string) {
  const gateway = Object.create(GatewayService.prototype) as GatewayService & Record<string, any>;
  gateway.config = { assistant: { deploymentProfile: "local_dev", features: {} } };
  gateway.sessionControlRuntimeOwner = {
    admitSystemChatTurn: vi.fn(async (input: any) => ({
      identity: { admissionId: `admission-${input.turnId}`, sessionId: input.sessionId, turnId: input.turnId },
      admittedRequest: input.request,
      requestActor: { actorKind: "system", actorId: input.systemActorId },
      requestClaim: { runtimeOwnerId: "runtime-1", leaseRevision: 1 },
    })),
    renewRequestLease: vi.fn(async (admission: unknown) => admission),
    startRequestLeaseHeartbeat: vi.fn(() => ({ assertHealthy: vi.fn(), stop: vi.fn() })),
    closeTurnWrite: vi.fn(),
  };
  gateway.withChatTurnWriteLease = vi.fn(async (_s: string, _o: string, work: () => Promise<unknown>) => work());
  gateway.ensureChatMessageProjection = vi.fn(async () => undefined);
  gateway.prepareAgentChatTurn = vi.fn(async (_s: string, request: unknown, options: unknown) => ({
    request,
    options,
    turnId: "turn-1",
    userEventId: "event-1",
  }));
  gateway.consumePreparedAgentChatTurn = vi.fn(async () => ({
    turnId: "turn-1",
    assistantMessage: { content: assistantContent },
  }));
  gateway.ensureSessionInternalToolGrant = vi.fn();
  gateway.requireExecutedToolResult = vi.fn(() => ({}));
  gateway.commsSend = vi.fn(async (input: unknown) => ({ outcome: "executed", result: input }));
  gateway.isFeatureEnabled = vi.fn(async () => true);
  gateway.recordDevDiagnostic = vi.fn();
  const synthesizeSpeech = vi.fn(async () => ({ bytesBase64: "T2dnUw==", mimeType: "audio/ogg" }));
  gateway.mediaVoiceService = { synthesizeSpeech };
  gateway.storage = {
    chatMessages: {
      get: vi.fn(() => ({ messageId: "m-1", sessionId: "s-1", role: "user", content: "what's for dinner?" })),
    },
    chatSessionBindings: {
      get: vi.fn(() => ({ transport: "integration", connectionId: "tg-1", target: "chat-1", writable: true })),
    },
    integrationConnections: {
      get: vi.fn(async () => ({ key: "telegram", config: { voiceReplyMode } })),
    },
  };
  const reply = () => GatewayService.prototype.respondToExistingChatMessage.call(gateway, "s-1", "m-1", {});
  return { gateway, reply, synthesizeSpeech };
}

describe("channel replies with spoken-reply tags", () => {
  it("tells the model about tags on a tagged connection and sends the reply without them", async () => {
    const { gateway, reply, synthesizeSpeech } = createReplyHarness(
      "tagged",
      "[[tts]] Pasta tonight.[[tts:text]]We're having pasta.[[/tts:text]]",
    );
    await reply();
    expect(gateway.prepareAgentChatTurn).toHaveBeenCalledWith(
      "s-1",
      expect.anything(),
      expect.objectContaining({ extraSystemInstruction: VOICE_REPLY_TAGGED_HINT }),
    );
    expect(synthesizeSpeech).toHaveBeenCalledWith({ text: "We're having pasta.", signal: expect.any(AbortSignal) });
    // The text goes out on its own first; the voice note follows as its own delivery.
    expect(gateway.commsSend).toHaveBeenCalledTimes(2);
    expect(gateway.commsSend.mock.calls[0][0]).toMatchObject({ message: "Pasta tonight.", attachments: undefined });
    expect(gateway.commsSend.mock.calls[1][0]).toMatchObject({
      message: "",
      attachments: [expect.objectContaining({ mimeType: "audio/ogg" })],
    });
    // The voice note is queued to follow its text: it names the text delivery it waits for.
    const textKey = gateway.commsSend.mock.calls[1][2];
    expect(textKey).toEqual(expect.stringMatching(/^channel-delivery:session:s-1:event-1:/));
    expect(gateway.commsSend.mock.calls[1][0]).toMatchObject({ idempotencyKey: `${textKey}:voice` });
  });

  it("keeps the delivered text reply when the voice note fails to send", async () => {
    const { gateway, reply } = createReplyHarness("always", "Pasta tonight.");
    gateway.commsSend
      .mockImplementationOnce(async (input: unknown) => ({ outcome: "executed", result: input }))
      .mockRejectedValueOnce(new Error("VOICE_MESSAGES_FORBIDDEN"));
    await expect(reply()).resolves.toMatchObject({ transport: "integration" });
    expect(gateway.commsSend).toHaveBeenCalledTimes(2);
    expect(gateway.recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({ event: "voice.reply.send_failed" }),
    );
  });

  it("sends no voice note when spoken replies were switched off while the reply was written", async () => {
    const { gateway, reply, synthesizeSpeech } = createReplyHarness("always", "Pasta tonight.");
    gateway.storage.integrationConnections.get
      .mockResolvedValueOnce({ key: "telegram", config: { voiceReplyMode: "always" } })
      .mockResolvedValueOnce({ key: "telegram", config: { voiceReplyMode: "off" } });
    await reply();
    expect(synthesizeSpeech).not.toHaveBeenCalled();
    expect(gateway.commsSend).toHaveBeenCalledTimes(1);
  });

  it("sends no voice note when the feature was switched off while the reply was written", async () => {
    const { gateway, reply, synthesizeSpeech } = createReplyHarness("always", "Pasta tonight.");
    gateway.isFeatureEnabled.mockResolvedValueOnce(true).mockResolvedValue(false);
    await reply();
    expect(synthesizeSpeech).not.toHaveBeenCalled();
    expect(gateway.commsSend).toHaveBeenCalledTimes(1);
  });

  it("sends an untagged reply on a tagged connection as text only", async () => {
    const { gateway, reply, synthesizeSpeech } = createReplyHarness("tagged", "Pasta tonight.");
    await reply();
    expect(synthesizeSpeech).not.toHaveBeenCalled();
    expect(gateway.commsSend).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Pasta tonight.", attachments: undefined }),
      expect.anything(),
    );
  });

  it("gives no tag instruction on other connections", async () => {
    const { gateway, reply } = createReplyHarness("inbound", "Pasta tonight.");
    await reply();
    expect(gateway.prepareAgentChatTurn).toHaveBeenCalledWith(
      "s-1",
      expect.anything(),
      expect.objectContaining({ extraSystemInstruction: undefined }),
    );
  });
});
