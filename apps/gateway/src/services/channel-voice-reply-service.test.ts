import { describe, expect, it, vi } from "vitest";
import {
  channelUploadsVoiceAudio,
  buildChannelVoiceReplyAttachment,
  channelVoiceReplyInstruction,
  readChannelVoiceReplyMode,
  shouldSynthesizeVoiceReply,
  VOICE_REPLY_ATTACHMENT_TITLE,
  type ChannelVoiceReplyDeps,
} from "./channel-voice-reply-service.js";

function createDeps(overrides: Partial<ChannelVoiceReplyDeps> = {}) {
  const synthesizeSpeech = vi.fn(async () => ({
    bytesBase64: Buffer.from("OggSvoice").toString("base64"),
    mimeType: "audio/ogg",
  }));
  const recordDevDiagnostic = vi.fn();
  const deps: ChannelVoiceReplyDeps = {
    isChannelVoiceReplyEnabled: () => true,
    synthesizeSpeech,
    recordDevDiagnostic,
    ...overrides,
  };
  return { deps, synthesizeSpeech, recordDevDiagnostic };
}

describe("readChannelVoiceReplyMode", () => {
  it("defaults an unset mode to inbound", () => {
    expect(readChannelVoiceReplyMode({})).toBe("inbound");
    expect(readChannelVoiceReplyMode({ voiceReplyMode: "nonsense" })).toBe("inbound");
    expect(readChannelVoiceReplyMode({ voiceReplyMode: 42 })).toBe("inbound");
  });

  it("reads every saved mode", () => {
    expect(readChannelVoiceReplyMode({ voiceReplyMode: "off" })).toBe("off");
    expect(readChannelVoiceReplyMode({ voiceReplyMode: "always" })).toBe("always");
    expect(readChannelVoiceReplyMode({ voiceReplyMode: "inbound" })).toBe("inbound");
    expect(readChannelVoiceReplyMode({ voiceReplyMode: "tagged" })).toBe("tagged");
  });

  it("reads legacy voice_on_voice as inbound", () => {
    expect(readChannelVoiceReplyMode({ voiceReplyMode: "voice_on_voice" })).toBe("inbound");
  });
});

describe("shouldSynthesizeVoiceReply", () => {
  it("covers the mode matrix", () => {
    expect(shouldSynthesizeVoiceReply({ mode: "off" })).toBe(false);
    expect(shouldSynthesizeVoiceReply({ mode: "always" })).toBe(true);
    // inbound is strict: an unreported marker (undefined) degrades to
    // text-only rather than synthesizing.
    expect(shouldSynthesizeVoiceReply({ mode: "inbound" })).toBe(false);
    expect(shouldSynthesizeVoiceReply({ mode: "inbound", wasVoiceInbound: true })).toBe(true);
    expect(shouldSynthesizeVoiceReply({ mode: "inbound", wasVoiceInbound: false })).toBe(false);
    expect(shouldSynthesizeVoiceReply({ mode: "tagged", tagged: false, wasVoiceInbound: true })).toBe(false);
    expect(shouldSynthesizeVoiceReply({ mode: "tagged", tagged: true })).toBe(true);
  });
});

describe("buildChannelVoiceReplyAttachment", () => {
  it("never synthesizes when the feature flag is off", async () => {
    const { deps, synthesizeSpeech } = createDeps({ isChannelVoiceReplyEnabled: () => false });
    const attachment = await buildChannelVoiceReplyAttachment(
      { text: "hello", channelKey: "telegram", connectionConfig: { voiceReplyMode: "always" } },
      deps,
    );
    expect(attachment).toBeUndefined();
    expect(synthesizeSpeech).not.toHaveBeenCalled();
  });

  it("returns no audio when the connection mode is off", async () => {
    const { deps, synthesizeSpeech } = createDeps();
    const attachment = await buildChannelVoiceReplyAttachment(
      { text: "hello", channelKey: "telegram", connectionConfig: { voiceReplyMode: "off" } },
      deps,
    );
    expect(attachment).toBeUndefined();
    expect(synthesizeSpeech).not.toHaveBeenCalled();
  });

  it("attaches inline ogg audio when mode is always on a supported channel", async () => {
    const { deps, synthesizeSpeech } = createDeps();
    const attachment = await buildChannelVoiceReplyAttachment(
      { text: "hello", channelKey: "telegram", connectionConfig: { voiceReplyMode: "always" } },
      deps,
    );
    expect(synthesizeSpeech).toHaveBeenCalledWith({ text: "hello", signal: expect.any(AbortSignal) });
    expect(attachment).toEqual({
      title: VOICE_REPLY_ATTACHMENT_TITLE,
      mimeType: "audio/ogg",
      dataBase64: Buffer.from("OggSvoice").toString("base64"),
    });
  });

  it("honors voice_on_voice: no audio for a text inbound, audio for a voice inbound (3.6)", async () => {
    const textInbound = createDeps();
    expect(
      await buildChannelVoiceReplyAttachment(
        {
          text: "hello",
          channelKey: "telegram",
          connectionConfig: { voiceReplyMode: "voice_on_voice" },
          wasVoiceInbound: false,
        },
        textInbound.deps,
      ),
    ).toBeUndefined();
    expect(textInbound.synthesizeSpeech).not.toHaveBeenCalled();

    const voiceInbound = createDeps();
    const attachment = await buildChannelVoiceReplyAttachment(
      {
        text: "hello",
        channelKey: "telegram",
        connectionConfig: { voiceReplyMode: "voice_on_voice" },
        wasVoiceInbound: true,
      },
      voiceInbound.deps,
    );
    expect(voiceInbound.synthesizeSpeech).toHaveBeenCalledWith({ text: "hello", signal: expect.any(AbortSignal) });
    expect(attachment).toMatchObject({ mimeType: "audio/ogg" });
  });

  it("voice reply sent on every audio-capable channel", async () => {
    for (const channelKey of ["telegram", "whatsapp", "slack", "discord", "mattermost"]) {
      const { deps, synthesizeSpeech } = createDeps();
      const attachment = await buildChannelVoiceReplyAttachment(
        { text: "hello", channelKey, connectionConfig: { voiceReplyMode: "always", botToken: "configured" } },
        deps,
      );
      expect(attachment, channelKey).toMatchObject({ mimeType: "audio/ogg", title: VOICE_REPLY_ATTACHMENT_TITLE });
      expect(synthesizeSpeech, channelKey).toHaveBeenCalledTimes(1);
    }
  });

  it("skips channels that cannot upload audio without synthesizing and records a diagnostic", async () => {
    const { deps, synthesizeSpeech, recordDevDiagnostic } = createDeps();
    const cases: Array<[string, Record<string, unknown>]> = [
      ["matrix", {}],
      ["line", {}],
      ["teams", {}],
      ["ntfy", {}],
      ["google-chat", {}],
      ["slack", { webhookUrl: "configured" }],
      ["slack", { webhookUrlEnv: "SLACK_WEBHOOK" }],
    ];
    for (const [channelKey, config] of cases) {
      const attachment = await buildChannelVoiceReplyAttachment(
        { text: "hello", channelKey, connectionConfig: { voiceReplyMode: "always", ...config } },
        deps,
      );
      expect(attachment, channelKey).toBeUndefined();
    }
    expect(synthesizeSpeech).not.toHaveBeenCalled();
    expect(recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({ event: "voice.reply.skipped_channel", level: "debug" }),
    );
  });

  it("degrades to text-only with a warn diagnostic when synthesis fails", async () => {
    const { deps, recordDevDiagnostic } = createDeps({
      synthesizeSpeech: vi.fn(async () => {
        throw new Error("piper exploded");
      }),
    });
    const attachment = await buildChannelVoiceReplyAttachment(
      { text: "hello", channelKey: "telegram", connectionConfig: { voiceReplyMode: "always" } },
      deps,
    );
    expect(attachment).toBeUndefined();
    expect(recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "voice.reply.synthesis_failed",
        level: "warn",
        context: expect.objectContaining({ error: "piper exploded" }),
      }),
    );
  });

  it("degrades to text-only when synthesis exceeds the reply-path budget", async () => {
    vi.useFakeTimers();
    let abandoned: AbortSignal | undefined;
    try {
      const { deps, recordDevDiagnostic } = createDeps({
        synthesizeSpeech: vi.fn(({ signal }: { signal?: AbortSignal }) => {
          abandoned = signal;
          return new Promise<never>(() => {});
        }),
      });
      const pending = buildChannelVoiceReplyAttachment(
        { text: "hello", channelKey: "telegram", connectionConfig: { voiceReplyMode: "always" } },
        deps,
      );
      await vi.advanceTimersByTimeAsync(14_000);
      expect(abandoned?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1_001);
      const attachment = await pending;
      expect(attachment).toBeUndefined();
      expect(abandoned?.aborted).toBe(true);
      expect(recordDevDiagnostic).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "voice.reply.synthesis_failed",
          context: expect.objectContaining({ error: expect.stringContaining("reply-path budget") }),
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns no audio for empty reply text", async () => {
    const { deps, synthesizeSpeech } = createDeps();
    const attachment = await buildChannelVoiceReplyAttachment(
      { text: "   ", channelKey: "telegram", connectionConfig: { voiceReplyMode: "always" } },
      deps,
    );
    expect(attachment).toBeUndefined();
    expect(synthesizeSpeech).not.toHaveBeenCalled();
  });

  it("skips voice_on_voice replies when the inbound message is explicitly non-voice", async () => {
    const { deps, synthesizeSpeech } = createDeps();
    const attachment = await buildChannelVoiceReplyAttachment(
      {
        text: "hello",
        channelKey: "telegram",
        connectionConfig: { voiceReplyMode: "voice_on_voice" },
        wasVoiceInbound: false,
      },
      deps,
    );
    expect(attachment).toBeUndefined();
    expect(synthesizeSpeech).not.toHaveBeenCalled();
  });

  it("attaches voice_on_voice replies when the inbound message is marked as voice", async () => {
    const { deps, synthesizeSpeech } = createDeps();
    const attachment = await buildChannelVoiceReplyAttachment(
      {
        text: "hello",
        channelKey: "telegram",
        connectionConfig: { voiceReplyMode: "voice_on_voice" },
        wasVoiceInbound: true,
      },
      deps,
    );
    expect(synthesizeSpeech).toHaveBeenCalledWith({ text: "hello", signal: expect.any(AbortSignal) });
    expect(attachment).toEqual({
      title: VOICE_REPLY_ATTACHMENT_TITLE,
      mimeType: "audio/ogg",
      dataBase64: Buffer.from("OggSvoice").toString("base64"),
    });
  });
});

describe("channelVoiceReplyInstruction", () => {
  it("tells the model about tags only on a tagged connection", () => {
    expect(channelVoiceReplyInstruction({ voiceReplyMode: "tagged" })).toContain("[[tts]]");
    for (const voiceReplyMode of ["off", "always", "inbound", "voice_on_voice", undefined]) {
      expect(channelVoiceReplyInstruction({ voiceReplyMode }), String(voiceReplyMode)).toBeUndefined();
    }
  });
});

describe("tagged mode", () => {
  it("tagged mode speaks only tagged replies", async () => {
    const plain = createDeps();
    await expect(
      buildChannelVoiceReplyAttachment(
        {
          text: "hello",
          channelKey: "telegram",
          connectionConfig: { voiceReplyMode: "tagged" },
          wasVoiceInbound: true,
        },
        plain.deps,
      ),
    ).resolves.toBeUndefined();
    expect(plain.synthesizeSpeech).not.toHaveBeenCalled();

    const tagged = createDeps();
    await expect(
      buildChannelVoiceReplyAttachment(
        { text: "hello", channelKey: "telegram", connectionConfig: { voiceReplyMode: "tagged" }, tagged: true },
        tagged.deps,
      ),
    ).resolves.toMatchObject({ mimeType: "audio/ogg" });
    expect(tagged.synthesizeSpeech).toHaveBeenCalledWith({ text: "hello", signal: expect.any(AbortSignal) });
  });
});

describe("channelUploadsVoiceAudio", () => {
  it("treats a Slack connection as a webhook when either webhook setting is filled in", () => {
    expect(channelUploadsVoiceAudio("slack", { webhookUrl: "", webhookUrlEnv: "SLACK_HOOK" })).toBe(false);
    expect(channelUploadsVoiceAudio("slack", { webhookUrl: "  ", botToken: "configured" })).toBe(true);
  });
});
