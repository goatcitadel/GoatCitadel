import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { DEFAULT_MANAGED_TTS_VOICE_ID, getManagedTtsVoice } from "./tts-catalog.js";
import { resolveVoiceRuntimePaths } from "./paths.js";
import { renameWithRetry } from "./rename-with-retry.js";

/**
 * Managed Piper TTS status (Competitive-gap program phase B2b). Mirrors the
 * whisper lane's `status.ts`: a JSON manifest under the voice tools dir plus
 * env overrides (`GOATCITADEL_PIPER_BIN` / `GOATCITADEL_PIPER_VOICE_PATH`)
 * for operators who bring their own piper install.
 */

export type TtsRuntimeReadiness = "ready" | "broken" | "missing";

export interface ManagedTtsManifest {
  schemaVersion: 1;
  lastSuccessfulInstallAt?: string;
  lastError?: string;
  selectedVoiceId?: string;
  piper?: {
    version: string;
    platform: string;
    binaryPath: string;
    installedAt: string;
  };
  voices: Array<{
    voiceId: string;
    modelPath: string;
    configPath: string;
    sizeBytes: number;
    sha256: string;
    installedAt: string;
  }>;
  /** The realistic voices. An older GoatCitadel ignores this and reads the Piper fields above. */
  kokoro?: {
    bundle: string;
    installedAt: string;
    voiceId: string;
    /** False once the operator goes back to the basic voice. */
    inUse: boolean;
  };
}

export interface TtsRuntimeStatus {
  provider: "piper";
  source: "managed" | "env_override" | "manual";
  readiness: TtsRuntimeReadiness;
  binaryReady: boolean;
  binaryPath?: string;
  binaryVersion?: string;
  selectedVoiceId?: string;
  selectedVoiceModelPath?: string;
  selectedVoiceConfigPath?: string;
  manifestPath: string;
  lastError?: string;
}

/** An operator who sets either path keeps that voice, even when the path is wrong. */
export function isPiperSetByEnvironment(): boolean {
  return Boolean(process.env.GOATCITADEL_PIPER_BIN?.trim() || process.env.GOATCITADEL_PIPER_VOICE_PATH?.trim());
}

export async function readManagedTtsManifest(): Promise<ManagedTtsManifest | null> {
  return await loadManagedTtsManifest().catch(() => null);
}

/** Null when there is no usable file. Rejects when there may be one that can't be read now, such as a locked file. */
export async function loadManagedTtsManifest(): Promise<ManagedTtsManifest | null> {
  const { ttsManifestPath } = resolveVoiceRuntimePaths();
  try {
    return JSON.parse(await fs.readFile(ttsManifestPath, "utf8")) as ManagedTtsManifest;
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return null;
    // The file's own error names its folder, and some answers pass a message on to the browser.
    throw new Error("The voice settings can't be read right now. Try again.", { cause: error });
  }
}

export async function writeManagedTtsManifest(manifest: ManagedTtsManifest): Promise<void> {
  const { ttsManifestPath, voiceDir } = resolveVoiceRuntimePaths();
  await fs.mkdir(voiceDir, { recursive: true });
  // Replaced in one step, so a reader or a sudden stop never sees half a file.
  const incoming = `${ttsManifestPath}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(incoming, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await renameWithRetry(incoming, ttsManifestPath);
  } finally {
    await fs.rm(incoming, { force: true });
  }
}

let manifestWrites: Promise<unknown> = Promise.resolve();

/**
 * Changes the saved voices one change at a time, each starting from what is on disk now. A download that took minutes
 * therefore can't write back an old copy over a choice made meanwhile.
 */
export function updateManagedTtsManifest(
  change: (current: ManagedTtsManifest) => ManagedTtsManifest,
): Promise<ManagedTtsManifest> {
  const write = async () => {
    const saved = await loadManagedTtsManifest();
    const next = change({ ...saved, schemaVersion: 1, voices: saved?.voices ?? [] });
    await writeManagedTtsManifest(next);
    return next;
  };
  const result = manifestWrites.then(write, write);
  manifestWrites = result.catch(() => undefined);
  return result;
}

export async function getManagedTtsRuntimeStatus(): Promise<TtsRuntimeStatus> {
  const runtimePaths = resolveVoiceRuntimePaths();
  const manifest = await readManagedTtsManifest();
  const envBinaryPath = process.env.GOATCITADEL_PIPER_BIN?.trim();
  const envVoicePath = process.env.GOATCITADEL_PIPER_VOICE_PATH?.trim();
  const selectedVoiceId =
    manifest?.selectedVoiceId ??
    manifest?.voices.find((item) => item.voiceId === DEFAULT_MANAGED_TTS_VOICE_ID)?.voiceId ??
    manifest?.voices[0]?.voiceId;
  const selectedVoice = selectedVoiceId ? manifest?.voices.find((item) => item.voiceId === selectedVoiceId) : undefined;

  const binaryPath = envBinaryPath || manifest?.piper?.binaryPath;
  const voiceModelPath = envVoicePath || selectedVoice?.modelPath;
  const voiceConfigPath = envVoicePath ? `${envVoicePath}.json` : selectedVoice?.configPath;
  const isEnvOverride = isPiperSetByEnvironment();
  const binaryReady = await pathExists(binaryPath);
  const voiceReady = (await pathExists(voiceModelPath)) && (await pathExists(voiceConfigPath));
  const source = isEnvOverride
    ? "env_override"
    : binaryReady || (manifest?.voices.length ?? 0) > 0
      ? "managed"
      : "manual";
  const readiness: TtsRuntimeReadiness = binaryReady && voiceReady ? "ready" : binaryReady ? "broken" : "missing";
  const derivedSelectedVoiceId = envVoicePath
    ? (selectedVoiceId ?? path.basename(envVoicePath, ".onnx"))
    : selectedVoiceId;

  return {
    provider: "piper",
    source,
    readiness,
    binaryReady,
    binaryPath,
    binaryVersion: manifest?.piper?.version,
    selectedVoiceId: derivedSelectedVoiceId,
    selectedVoiceModelPath: voiceModelPath,
    selectedVoiceConfigPath: voiceConfigPath,
    manifestPath: runtimePaths.ttsManifestPath,
    lastError: manifest?.lastError,
  };
}

export function resolveManagedTtsVoicePaths(voiceId: string): { modelPath: string; configPath: string } {
  const voice = getManagedTtsVoice(voiceId);
  if (!voice) {
    throw new Error(`Unknown managed TTS voice: ${voiceId}`);
  }
  const { ttsVoicesDir } = resolveVoiceRuntimePaths();
  return {
    modelPath: path.join(ttsVoicesDir, voice.modelFileName),
    configPath: path.join(ttsVoicesDir, voice.configFileName),
  };
}

async function pathExists(targetPath?: string): Promise<boolean> {
  if (!targetPath) {
    return false;
  }
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}
