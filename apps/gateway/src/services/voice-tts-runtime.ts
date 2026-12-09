import type { VoiceTtsStatus } from "@goatcitadel/contracts";
import { DEFAULT_MANAGED_TTS_VOICE_ID, getManagedTtsVoice } from "../voice-runtime/tts-catalog.js";
import { installManagedTtsRuntime } from "../voice-runtime/tts-installer.js";
import { getManagedTtsRuntimeStatus, type TtsRuntimeStatus } from "../voice-runtime/tts-status.js";

let installing: Promise<VoiceTtsStatus> | undefined;

/** The saved install error can name files on the computer running GoatCitadel, so the status carries a fixed message. */
const INSTALL_FAILED_MESSAGE = "The voice could not be installed. Try again.";

export async function readVoiceTtsStatus(): Promise<VoiceTtsStatus> {
  return toVoiceTtsStatus(await getManagedTtsRuntimeStatus());
}

/** Installs the starter voice. A second request joins the install already running, since both write the same files. */
export function installVoiceTtsRuntime(): Promise<VoiceTtsStatus> {
  installing ??= installManagedTtsRuntime()
    .then(toVoiceTtsStatus)
    .finally(() => {
      installing = undefined;
    });
  return installing;
}

function toVoiceTtsStatus(status: TtsRuntimeStatus): VoiceTtsStatus {
  const starter = getManagedTtsVoice(DEFAULT_MANAGED_TTS_VOICE_ID);
  if (!starter) throw new Error("The starter voice is missing from the voice catalog.");
  const { id, label, approxSizeLabel, license } = starter;
  return {
    provider: status.provider,
    source: status.source,
    readiness: status.readiness,
    selectedVoiceId: status.selectedVoiceId,
    starterVoice: { id, label, approxSizeLabel, license },
    ...(status.lastError ? { lastError: INSTALL_FAILED_MESSAGE } : {}),
  };
}
