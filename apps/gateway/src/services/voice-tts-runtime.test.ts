import type { VoiceKokoroStatus } from "@goatcitadel/contracts";
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ install: vi.fn(), status: vi.fn() }));
vi.mock("../voice-runtime/tts-installer.js", () => ({ installManagedTtsRuntime: mocks.install }));
vi.mock("../voice-runtime/tts-status.js", () => ({ getManagedTtsRuntimeStatus: mocks.status }));

import { installVoiceTtsRuntime, readVoiceTtsStatus } from "./voice-tts-runtime.js";

const kokoro: VoiceKokoroStatus = {
  supported: false,
  state: "not_installed",
  inUse: false,
  downloadBytes: 1,
  voices: [],
};

const ready = {
  provider: "piper",
  source: "managed",
  readiness: "ready",
  binaryReady: true,
  binaryPath: "/private/piper",
  manifestPath: "/private/manifest.json",
  selectedVoiceId: "en_US-ljspeech-medium",
};

afterEach(() => vi.resetAllMocks());

it("reports the voice without the Gateway's file paths", async () => {
  mocks.status.mockResolvedValue(ready);
  const status = await readVoiceTtsStatus(kokoro);
  expect(status).toMatchObject({
    readiness: "ready",
    selectedVoiceId: "en_US-ljspeech-medium",
    starterVoice: { id: "en_US-ljspeech-medium", license: "Public domain" },
    kokoro,
  });
  expect(JSON.stringify(status)).not.toContain("private");
});

it("runs one install at a time and can be tried again after a failure", async () => {
  mocks.install.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(ready);
  const both = await Promise.allSettled([installVoiceTtsRuntime(), installVoiceTtsRuntime()]);
  expect(both.map((result) => result.status)).toEqual(["rejected", "rejected"]);
  expect(mocks.install).toHaveBeenCalledOnce();

  await expect(installVoiceTtsRuntime()).resolves.toBeUndefined();
  expect(mocks.install).toHaveBeenCalledTimes(2);
});

it("reports a failed install without the Gateway's file paths", async () => {
  mocks.status.mockResolvedValue({
    ...ready,
    readiness: "error",
    lastError: "EISDIR: illegal operation on a directory, open 'C:/data/voices/en_US.onnx'",
  });
  const status = await readVoiceTtsStatus(kokoro);
  expect(status.lastError).toBe("The voice could not be installed. Try again.");
  expect(JSON.stringify(status)).not.toMatch(/EISDIR|C:|onnx/);
});

it("reports no error when the install has not failed", async () => {
  mocks.status.mockResolvedValue(ready);
  expect((await readVoiceTtsStatus(kokoro)).lastError).toBeUndefined();
});
