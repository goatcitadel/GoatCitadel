import type { VoiceKokoroStatus, VoiceTtsStatus } from "@goatcitadel/contracts";
import { DEFAULT_MANAGED_TTS_VOICE_ID, getManagedTtsVoice } from "../voice-runtime/tts-catalog.js";
import { installManagedTtsRuntime } from "../voice-runtime/tts-installer.js";
import { getManagedTtsRuntimeStatus } from "../voice-runtime/tts-status.js";

let installing: Promise<unknown> | undefined;

/** The saved install error can name files on the computer running GoatCitadel, so the status carries a fixed message. */
const INSTALL_FAILED_MESSAGE = "The voice could not be installed. Try again.";

export async function readVoiceTtsStatus(kokoro: VoiceKokoroStatus): Promise<VoiceTtsStatus> {
  const status = await getManagedTtsRuntimeStatus();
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
    kokoro,
  };
}

/** Installs the starter voice. A second request joins the install already running, since both write the same files. */
export async function installVoiceTtsRuntime(): Promise<void> {
  installing ??= installManagedTtsRuntime().finally(() => {
    installing = undefined;
  });
  await installing;
}
