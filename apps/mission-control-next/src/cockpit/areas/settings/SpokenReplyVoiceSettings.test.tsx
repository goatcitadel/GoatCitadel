// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { VoiceTtsStatus } from "@goatcitadel/contracts";
import { SpokenReplyVoiceSettings } from "./SpokenReplyVoiceSettings";

const api = vi.hoisted(() => ({ fetchVoiceTtsStatus: vi.fn(), installVoiceTts: vi.fn(), synthesizeVoice: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/voice", () => api);

const missing: VoiceTtsStatus = {
  provider: "piper",
  source: "managed",
  readiness: "missing",
  starterVoice: { id: "lj", label: "LJ Speech, English (US)", approxSizeLabel: "60 MB", license: "Public domain" },
  // Where Kokoro isn't offered, only the basic voice is.
  kokoro: { supported: false, state: "not_installed", inUse: false, downloadBytes: 0, voices: [] },
};
const ready: VoiceTtsStatus = { ...missing, readiness: "ready", selectedVoiceId: "lj" };

class FakeAudio {
  static last: FakeAudio;
  static playResult: () => Promise<void> = async () => undefined;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  play = vi.fn(() => FakeAudio.playResult());
  pause = vi.fn();
  constructor(readonly src: string) {
    FakeAudio.last = this;
  }
}

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
const text = () => container.textContent ?? "";
const button = () => container.querySelector("button");
const click = () => act(async () => button()!.click());
const show = (on = true) =>
  act(async () =>
    root.render(<QueryClientProvider client={client}>{on ? <SpokenReplyVoiceSettings /> : null}</QueryClientProvider>),
  );

beforeEach(() => {
  vi.resetAllMocks();
  FakeAudio.playResult = async () => undefined;
  vi.stubGlobal("Audio", FakeAudio);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:sample");
  vi.spyOn(URL, "revokeObjectURL").mockReturnValue(undefined);
  api.fetchVoiceTtsStatus.mockResolvedValue(missing);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  client.clear();
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("says what Install downloads, and still shows the install after leaving and coming back", async () => {
  let finish!: (status: VoiceTtsStatus) => void;
  api.installVoiceTts.mockReturnValue(new Promise((resolve) => (finish = resolve)));
  await show();
  await vi.waitFor(() => expect(text()).toContain("Not installed."));
  expect(text()).toContain("LJ Speech, English (US). The voice is a 60 MB download, plus the Piper speech program.");
  expect(button()!.textContent).toBe("Install voice");
  await click();
  await vi.waitFor(() => expect(text()).toContain("Downloading and checking the voice…"));
  await show(false);
  await show();
  expect(button()!.textContent).toBe("Installing…");
  await click();
  expect(api.installVoiceTts).toHaveBeenCalledOnce();
  api.fetchVoiceTtsStatus.mockResolvedValue(ready);
  await act(async () => finish(ready));
  await vi.waitFor(() => expect(text()).toContain("Ready. LJ Speech, English (US)."));
  expect(button()!.textContent).toBe("Play a sample");
});

it("offers another try when the install fails", async () => {
  api.installVoiceTts.mockRejectedValueOnce(new Error("C:/private/path failed"));
  await show();
  await vi.waitFor(() => expect(button()).not.toBeNull());
  await click();
  await vi.waitFor(() =>
    expect(text()).toContain("The voice couldn't be installed. Check the connection and try again."),
  );
  expect(text()).not.toContain("private");
  expect(button()!.textContent).toBe("Try again");
  api.installVoiceTts.mockResolvedValueOnce(ready);
  api.fetchVoiceTtsStatus.mockResolvedValue(ready);
  await click();
  await vi.waitFor(() => expect(text()).toContain("Ready."));
  expect(text()).not.toContain("couldn't be installed");
});

it("plays a sample, then frees it", async () => {
  api.fetchVoiceTtsStatus.mockResolvedValue(ready);
  api.synthesizeVoice.mockResolvedValue({ bytesBase64: btoa("wav"), mimeType: "audio/wav" });
  await show();
  await vi.waitFor(() => expect(button()?.textContent).toBe("Play a sample"));
  await click();
  await vi.waitFor(() => expect(button()!.textContent).toBe("Playing…"));
  expect(api.synthesizeVoice).toHaveBeenCalledExactlyOnceWith(
    { text: "Hi, this is how spoken replies will sound." },
    expect.any(AbortSignal),
  );
  await act(async () => FakeAudio.last.onended?.());
  expect(button()!.textContent).toBe("Play a sample");
  expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:sample");
});

it("stops the sample when the page closes", async () => {
  api.fetchVoiceTtsStatus.mockResolvedValue(ready);
  api.synthesizeVoice.mockResolvedValue({ bytesBase64: btoa("wav"), mimeType: "audio/wav" });
  await show();
  await vi.waitFor(() => expect(button()).not.toBeNull());
  await click();
  await vi.waitFor(() => expect(button()!.textContent).toBe("Playing…"));
  await show(false);
  expect(FakeAudio.last.pause).toHaveBeenCalled();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:sample");
});

it("says when the sample can't play", async () => {
  FakeAudio.playResult = () => Promise.reject(new Error("blocked"));
  api.fetchVoiceTtsStatus.mockResolvedValue(ready);
  api.synthesizeVoice.mockResolvedValue({ bytesBase64: btoa("wav"), mimeType: "audio/wav" });
  await show();
  await vi.waitFor(() => expect(button()).not.toBeNull());
  await click();
  await vi.waitFor(() => expect(text()).toContain("The sample couldn't be played. Try again."));
  expect(button()!.textContent).toBe("Play a sample");
});

it("offers to repair damaged files", async () => {
  api.fetchVoiceTtsStatus.mockResolvedValue({ ...missing, readiness: "broken" });
  await show();
  await vi.waitFor(() => expect(text()).toContain("Some of its files are missing or damaged."));
  expect(button()!.textContent).toBe("Install again");
});

it("leaves a voice set by the environment to its owner", async () => {
  api.fetchVoiceTtsStatus.mockResolvedValue({ ...missing, source: "env_override" });
  await show();
  await vi.waitFor(() => expect(text()).toContain("set by environment variables"));
  expect(button()).toBeNull();
});

it("offers another read when the status can't be loaded", async () => {
  api.fetchVoiceTtsStatus.mockRejectedValueOnce(new Error("offline"));
  await show();
  await vi.waitFor(() => expect(text()).toContain("The voice's status couldn't be loaded."));
  expect(button()!.textContent).toBe("Try again");
  await click();
  await vi.waitFor(() => expect(text()).toContain("Not installed."));
});

it("keeps a failed install visible after leaving and coming back", async () => {
  let fail!: (error: Error) => void;
  api.installVoiceTts.mockReturnValue(new Promise((_resolve, reject) => (fail = reject)));
  await show();
  await vi.waitFor(() => expect(button()!.textContent).toBe("Install voice"));
  await click();
  await show(false);
  await show();
  await act(async () => fail(new Error("offline")));
  await vi.waitFor(() =>
    expect(text()).toContain("The voice couldn't be installed. Check the connection and try again."),
  );
  expect(button()!.textContent).toBe("Install voice");
});

it("does not let a status read that started before the install finished undo it", async () => {
  let finish!: (status: VoiceTtsStatus) => void;
  api.installVoiceTts.mockReturnValue(new Promise((resolve) => (finish = resolve)));
  await show();
  await vi.waitFor(() => expect(button()!.textContent).toBe("Install voice"));
  await click();
  let staleRead!: (status: VoiceTtsStatus) => void;
  api.fetchVoiceTtsStatus.mockReturnValueOnce(new Promise((resolve) => (staleRead = resolve)));
  await act(async () => void client.refetchQueries({ queryKey: ["settings", "voice-tts"], exact: true }));
  api.fetchVoiceTtsStatus.mockResolvedValue(ready);
  await act(async () => finish(ready));
  await act(async () => staleRead(missing));
  await vi.waitFor(() => expect(text()).toContain("Ready. LJ Speech, English (US)."));
  expect(text()).not.toContain("Not installed.");
});
