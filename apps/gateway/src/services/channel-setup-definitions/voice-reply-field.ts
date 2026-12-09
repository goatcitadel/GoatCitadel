import type { ChannelSetupDraft, ChannelSetupFieldDefinition, ChannelSetupIssue } from "@goatcitadel/contracts";
import {
  DEFAULT_CHANNEL_VOICE_REPLY_MODE,
  readChannelVoiceReplyMode,
  type ChannelVoiceReplyMode,
} from "../channel-voice-reply-service.js";
import { malformedFieldIssue, readString } from "./common.js";

/** Saved values a connection may hold; "voice_on_voice" is the earlier name of "inbound". */
const ACCEPTED_VALUES: ReadonlySet<string> = new Set(["off", "always", "inbound", "tagged", "voice_on_voice"]);

/** The "Spoken replies" choice, shared by every channel that can send an audio file. */
export function voiceReplyModeField(): ChannelSetupFieldDefinition {
  return {
    key: "voiceReplyMode",
    label: "Spoken replies",
    type: "select",
    required: false,
    defaultValue: DEFAULT_CHANNEL_VOICE_REPLY_MODE,
    explanation: "When to send the reply as a voice note as well. The text reply is always sent.",
    whyNeeded:
      "Lets people who talk to the assistant hear the answer. It uses the computer's own voice, which Settings can install.",
    options: [
      { value: "inbound", label: "When they sent a voice message" },
      { value: "always", label: "Every reply" },
      { value: "tagged", label: "Only replies the assistant marks to be read aloud" },
      { value: "off", label: "Off (text only)" },
    ],
    canChangeLater: true,
  };
}

/** The mode a saved connection or a draft holds, with the default for an unset one. */
export function readVoiceReplyModeSetting(values: Record<string, unknown>): ChannelVoiceReplyMode {
  return readChannelVoiceReplyMode(values);
}

/** The mode a draft saves, or undefined when it names none, so the saved connection keeps its own value. */
export function normalizedVoiceReplyMode(values: Record<string, unknown>): ChannelVoiceReplyMode | undefined {
  // Read the trimmed value validation accepted, so " off " saves "off" rather than the default.
  const value = readString(values, "voiceReplyMode");
  return value ? readChannelVoiceReplyMode({ voiceReplyMode: value }) : undefined;
}

export function voiceReplyModeIssues(draft: ChannelSetupDraft): ChannelSetupIssue[] {
  const value = readString(draft.draft, "voiceReplyMode");
  return value && !ACCEPTED_VALUES.has(value)
    ? [
        malformedFieldIssue(
          "voiceReplyMode",
          "Choose when replies are spoken: when they sent a voice message, every reply, marked replies, or off.",
        ),
      ]
    : [];
}
