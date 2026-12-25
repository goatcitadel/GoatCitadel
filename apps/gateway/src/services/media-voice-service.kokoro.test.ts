import { afterEach, beforeEach, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({
  report: undefined as undefined | ((event: string, message: string, error: unknown) => void),
  status: vi.fn(async () => ({ state: "installed" })),
  speak: vi.fn(async () => Buffer.from("RIFFkokoro")),
  install: vi.fn(async () => undefined),
  cancelInstall: vi.fn(async () => undefined),
  chooseVoice: vi.fn(async () => undefined),
  warm: vi.fn(async () => undefined),
  close: vi.fn(async () => undefined),
}));
vi.mock("../voice-runtime/kokoro-runtime.js", () => ({
  KokoroRuntime: class {
    public constructor(deps: { report: typeof runtime.report }) {
      runtime.report = deps.report;
      Object.assign(this, runtime);
    }
  },
}));

import { MediaVoiceService, type MediaVoiceDeps } from "./media-voice-service.js";

const recordDevDiagnostic = vi.fn();
let service: MediaVoiceService;

beforeEach(() => {
  service = new MediaVoiceService({ recordDevDiagnostic } as unknown as MediaVoiceDeps);
});
afterEach(() => vi.clearAllMocks());

it("speaks for the browser with the chosen voice, and can be stopped", async () => {
  const { signal } = new AbortController();
  const audio = await service.synthesizeVoice({ text: "Hello." }, signal);
  expect(Buffer.from(audio.bytesBase64, "base64").toString()).toBe("RIFFkokoro");
  expect(runtime.speak).toHaveBeenCalledWith("Hello.", signal);
});

it("passes on each change and answers with the new status", async () => {
  expect((await service.installKokoroVoice({ voiceId: "af_heart" })).kokoro.state).toBe("installed");
  expect(runtime.install).toHaveBeenCalledWith("af_heart");
  await service.chooseSpokenReplyVoice({ voiceId: null });
  expect(runtime.chooseVoice).toHaveBeenCalledWith(null);
  await service.cancelKokoroInstall();
  expect(runtime.cancelInstall).toHaveBeenCalled();
});

it("ends the helper when the Gateway closes", async () => {
  await service.close();
  expect(runtime.close).toHaveBeenCalled();
});

it("records a problem without failing when the diagnostic can't be saved", async () => {
  recordDevDiagnostic.mockRejectedValueOnce(new Error("closed"));
  runtime.report?.("voice.kokoro.speak_failed", "Kokoro could not speak.", new Error("crashed"));
  await vi.waitFor(() =>
    expect(recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warn", event: "voice.kokoro.speak_failed", context: { error: "crashed" } }),
    ),
  );
});
