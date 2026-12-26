import type { VoiceRuntimeStatus, VoiceStatus } from "@goatcitadel/contracts";

export interface VoiceControlStartFailure {
  message: string;
  stt: VoiceStatus["stt"];
  talk: VoiceStatus["talk"];
}

interface BuildVoiceControlStartFailureInput {
  now: string;
  runtime: VoiceRuntimeStatus;
  status: VoiceStatus;
}

export function buildVoiceControlStartFailure(
  input: BuildVoiceControlStartFailureInput,
): VoiceControlStartFailure | undefined {
  const message = resolveVoiceControlStartFailureMessage(input);
  if (!message) {
    return undefined;
  }
  const stt: VoiceStatus["stt"] = {
    ...input.status.stt,
    state: "error",
    provider: input.runtime.provider,
    modelId: input.runtime.selectedModelId,
    runtimeReady: input.runtime.readiness === "ready",
    lastError: message,
    updatedAt: input.now,
  };
  return {
    message,
    stt,
    talk: {
      activeSessionId: input.status.talk.activeSessionId,
      state: input.status.talk.state === "running" ? "running" : "error",
      mode: input.status.talk.mode,
      updatedAt: input.now,
    },
  };
}

function resolveVoiceControlStartFailureMessage(input: BuildVoiceControlStartFailureInput): string | undefined {
  if (input.runtime.readiness !== "ready") {
    return `Cannot start Talk Mode while the managed voice runtime is ${input.runtime.readiness}.`;
  }
  if (!input.runtime.selectedModelId) {
    return "Cannot start Talk Mode until a managed voice model is selected.";
  }
  if (input.status.talk.state === "running") {
    return input.status.talk.activeSessionId
      ? `Talk Mode is already running on ${input.status.talk.activeSessionId}. Stop it before starting a new session.`
      : "Talk Mode is already running. Stop it before starting a new session.";
  }
  return undefined;
}
