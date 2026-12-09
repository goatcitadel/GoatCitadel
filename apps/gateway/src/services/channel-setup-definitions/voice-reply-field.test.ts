import { describe, expect, it } from "vitest";
import type { ChannelSetupDraft, IntegrationConnection } from "@goatcitadel/contracts";
import { requireChannelSetupDefinition } from "../channel-setup-definitions.js";
import { VOICE_REPLY_SUPPORTED_CHANNELS } from "../channel-voice-reply-service.js";
import { normalizedVoiceReplyMode } from "./voice-reply-field.js";

const AUDIO_CHANNELS = [...VOICE_REPLY_SUPPORTED_CHANNELS];

function connection(key: string, config: Record<string, unknown>): IntegrationConnection {
  return {
    connectionId: "11111111-1111-1111-1111-111111111111",
    catalogId: `channel.${key}`,
    kind: "channel",
    key,
    label: key,
    enabled: true,
    status: "connected",
    config,
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
  };
}

function draft(key: string, values: Record<string, unknown>): ChannelSetupDraft {
  return {
    draftId: "22222222-2222-2222-2222-222222222222",
    catalogId: `channel.${key}`,
    lifecycleMode: "edit",
    enabled: true,
    draft: values,
    contentVersion: "content.v1",
    adapterVersion: "adapter.v1",
    validationVersion: "validation.v1",
    testVersion: "test.v1",
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
  };
}

function voiceField(key: string) {
  const fields = requireChannelSetupDefinition(`channel.${key}`).definition.wizard.steps.flatMap(
    (step) => step.fields ?? [],
  );
  return fields.find((field) => field.key === "voiceReplyMode");
}

describe("spoken replies setting", () => {
  it("saves the mode validation accepted, even with spaces around it", () => {
    expect(normalizedVoiceReplyMode({ voiceReplyMode: " off " })).toBe("off");
    expect(normalizedVoiceReplyMode({ voiceReplyMode: " tagged" })).toBe("tagged");
    expect(normalizedVoiceReplyMode({})).toBeUndefined();
  });

  it.each(AUDIO_CHANNELS)("%s offers the four modes with inbound as the default", (key) => {
    const field = voiceField(key);
    expect(field).toMatchObject({ type: "select", required: false, defaultValue: "inbound", canChangeLater: true });
    expect(field?.options?.map((option) => option.value)).toEqual(["inbound", "always", "tagged", "off"]);
  });

  it.each(AUDIO_CHANNELS)("%s shows a saved legacy voice_on_voice as inbound", (key) => {
    const runtime = requireChannelSetupDefinition(`channel.${key}`);
    expect(runtime.hydrate(connection(key, { voiceReplyMode: "voice_on_voice" })).draft.voiceReplyMode).toBe("inbound");
    expect(runtime.hydrate(connection(key, {})).draft.voiceReplyMode).toBe("inbound");
  });

  it.each(AUDIO_CHANNELS)("%s saves the chosen mode and rejects an unknown one", (key) => {
    const runtime = requireChannelSetupDefinition(`channel.${key}`);
    expect(runtime.normalize(draft(key, { voiceReplyMode: "tagged" })).voiceReplyMode).toBe("tagged");
    expect(runtime.validate(draft(key, { voiceReplyMode: "sometimes" }))).toEqual(
      expect.arrayContaining([expect.objectContaining({ fieldKey: "voiceReplyMode" })]),
    );
  });

  it("is not offered on channels that cannot send audio", () => {
    for (const key of ["matrix", "line", "ntfy", "teams", "google-chat"]) {
      expect(voiceField(key), key).toBeUndefined();
    }
  });
});
