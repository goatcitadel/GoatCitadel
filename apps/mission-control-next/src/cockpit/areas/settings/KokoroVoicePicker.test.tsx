// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { VoiceKokoroStatus, VoiceKokoroVoice, VoiceTtsStatus } from "@goatcitadel/contracts";
import { SpokenReplyVoiceSettings } from "./SpokenReplyVoiceSettings";
import { voiceSampleUrl } from "./voice-samples";

const api = vi.hoisted(() => ({
  fetchVoiceTtsStatus: vi.fn(),
  installVoiceTts: vi.fn(),
  installKokoroVoice: vi.fn(),
  cancelKokoroInstall: vi.fn(),
  chooseSpokenReplyVoice: vi.fn(),
  synthesizeVoice: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/api/voice", () => api);

const voices: VoiceKokoroVoice[] = [
  { id: "af_heart", name: "Heart", accent: "American", group: "women", featured: true, topRated: true },
  { id: "bf_emma", name: "Emma", accent: "British", group: "women", featured: true },
  { id: "am_michael", name: "Michael", accent: "American", group: "men", featured: true },
  { id: "bf_lily", name: "Lily", accent: "British", group: "women" },
];
const status = (kokoro: Partial<VoiceKokoroStatus> = {}, basic: Partial<VoiceTtsStatus> = {}): VoiceTtsStatus => ({
  provider: "piper",
  source: "managed",
  readiness: "missing",
  starterVoice: { id: "lj", label: "LJ Speech, English (US)", approxSizeLabel: "60 MB", license: "Public domain" },
  ...basic,
  kokoro: { supported: true, state: "not_installed", inUse: false, downloadBytes: 363_000_000, voices, ...kokoro },
});
const inUse = (voiceId: string) => status({ state: "installed", inUse: true, voiceId });
const downloading = (voiceId: string, doneBytes = 100_000_000) =>
  status({ state: "downloading", voiceId, progress: { doneBytes, totalBytes: 363_000_000 } });

class FakeAudio {
  static made: FakeAudio[] = [];
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  play = vi.fn(async () => undefined);
  pause = vi.fn();
  constructor(readonly src: string) {
    FakeAudio.made.push(this);
  }
}

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
const text = () => container.textContent ?? "";
const button = (name: string) =>
  [...container.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === name);
const radio = (id: string) => container.querySelector<HTMLInputElement>(`input[value="${id}"]`);
const checked = () => container.querySelector<HTMLInputElement>("input:checked")?.value;
const press = async (name: string) => {
  await vi.waitFor(() => expect(button(name)).toBeDefined());
  await act(async () => button(name)!.click());
};
const pick = (id: string) => act(async () => radio(id)!.click());
async function show(initial: VoiceTtsStatus) {
  api.fetchVoiceTtsStatus.mockResolvedValue(initial);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <SpokenReplyVoiceSettings />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(radio("af_heart")).not.toBeNull());
}

beforeEach(() => {
  vi.resetAllMocks();
  FakeAudio.made = [];
  vi.stubGlobal("Audio", FakeAudio);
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
  vi.useRealTimers();
});

it("offers the voices to hear, then downloads Kokoro with the chosen one", async () => {
  await show(status());
  expect(text()).toContain("Kokoro is free, takes about 363 MB");
  expect(checked()).toBe("af_heart");
  await pick("bf_emma");
  expect(api.chooseSpokenReplyVoice).not.toHaveBeenCalled();
  api.installKokoroVoice.mockResolvedValue(downloading("bf_emma"));
  api.fetchVoiceTtsStatus.mockResolvedValue(downloading("bf_emma"));
  await press("Download and use Emma");
  expect(api.installKokoroVoice).toHaveBeenCalledWith("bf_emma");
  await vi.waitFor(() => expect(text()).toContain("100 MB of 363 MB"));
  expect(container.querySelector("progress")!.value).toBe(100_000_000);
  expect(checked()).toBe("bf_emma");
  expect(button("Cancel download")).toBeDefined();
});

it("follows the download until the voice is ready", async () => {
  await show(downloading("bf_emma"));
  api.fetchVoiceTtsStatus.mockResolvedValue(inUse("bf_emma"));
  await vi.waitFor(() => expect(text()).toContain("Ready. Emma is your voice."), 3_000);
  expect(container.querySelector("progress")).toBeNull();
  const reads = api.fetchVoiceTtsStatus.mock.calls.length;
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  expect(api.fetchVoiceTtsStatus).toHaveBeenCalledTimes(reads);
});

it("cancels the download and keeps the choice", async () => {
  await show(downloading("bf_emma"));
  api.cancelKokoroInstall.mockResolvedValue(status());
  api.fetchVoiceTtsStatus.mockResolvedValue(status());
  await press("Cancel download");
  await vi.waitFor(() => expect(button("Download and use Emma")).toBeDefined());
});

it("keeps the choice when the download can't start, and shows one that failed later", async () => {
  await show(status());
  await pick("bf_emma");
  api.installKokoroVoice.mockRejectedValueOnce(new Error("C:/private"));
  await press("Download and use Emma");
  await vi.waitFor(() => expect(text()).toContain("Try again."));
  expect(text()).not.toContain("private");
  expect(button("Download and use Emma")).toBeDefined();

  const failed = status({ installFailed: true, voiceId: "bf_emma" });
  api.installKokoroVoice.mockResolvedValue(failed);
  await press("Download and use Emma");
  await vi.waitFor(() => expect(text()).toContain("Kokoro couldn't be downloaded. Check the connection"));
  expect(button("Download and use Emma")).toBeDefined();
});

it("saves a choice at once, and the last of several quick ones stays", async () => {
  await show(inUse("af_heart"));
  const finish: Array<() => void> = [];
  api.chooseSpokenReplyVoice.mockImplementation(
    (id: string) => new Promise((resolve) => finish.push(() => resolve(inUse(id)))),
  );
  await pick("bf_emma");
  await pick("am_michael");
  expect(checked()).toBe("am_michael");
  await act(async () => finish[0]!());
  expect(checked()).toBe("am_michael");
  await vi.waitFor(() => expect(finish).toHaveLength(2));
  await act(async () => finish[1]!());
  expect(api.chooseSpokenReplyVoice.mock.calls).toEqual([["bf_emma"], ["am_michael"]]);
  await vi.waitFor(() => expect(text()).toContain("Ready. Michael is your voice."));
});

it("never shows the old voice again while a choice is saved", async () => {
  await show(inUse("af_heart"));
  const names: string[] = [];
  const watcher = new MutationObserver(() => names.push(/Ready\. (\w+) is/.exec(text())?.[1] ?? ""));
  watcher.observe(container, { characterData: true, childList: true, subtree: true });
  api.chooseSpokenReplyVoice.mockResolvedValue(inUse("bf_emma"));
  radio("bf_emma")!.click();
  await vi.waitFor(() => expect(client.getQueryData(["settings", "voice-tts"])).toEqual(inUse("bf_emma")));
  await new Promise((resolve) => setTimeout(resolve, 50));
  watcher.disconnect();
  expect(new Set(names)).toEqual(new Set(["Emma"]));
});

it("goes back to the saved voice when a choice can't be saved", async () => {
  await show(inUse("af_heart"));
  api.chooseSpokenReplyVoice.mockRejectedValue(new Error("offline"));
  await pick("bf_emma");
  await vi.waitFor(() => expect(text()).toContain("The voice couldn't be changed. Try again."));
  expect(checked()).toBe("af_heart");
});

it("changes the voice of a download that is still starting", async () => {
  await show(status());
  let started!: (next: VoiceTtsStatus) => void;
  api.installKokoroVoice.mockReturnValue(new Promise((resolve) => (started = resolve)));
  api.chooseSpokenReplyVoice.mockResolvedValue(downloading("bf_emma"));
  await press("Download and use Heart");
  await vi.waitFor(() => expect(button("Download and use Heart")!.getAttribute("aria-busy")).toBe("true"));
  await pick("bf_emma");
  await act(async () => started(downloading("af_heart")));
  await vi.waitFor(() => expect(api.chooseSpokenReplyVoice).toHaveBeenCalledWith("bf_emma"));
  await vi.waitFor(() => expect(checked()).toBe("bf_emma"));
});

it("plays one sample at a time, from this app's own files", async () => {
  await show(status());
  await press("Play Heart");
  expect(FakeAudio.made[0]!.src).toBe(voiceSampleUrl("af_heart"));
  await press("Play Emma");
  expect(FakeAudio.made[0]!.pause).toHaveBeenCalled();
  expect(button("Play Heart")).toBeDefined();
  await press("Stop Emma");
  expect(FakeAudio.made[1]!.pause).toHaveBeenCalled();
  await press("Play Emma");
  await act(async () => FakeAudio.made[2]!.onended?.());
  expect(button("Play Emma")).toBeDefined();
  expect(api.synthesizeVoice).not.toHaveBeenCalled();
});

it("shows the other voices on request, and never hides the chosen one", async () => {
  await show(inUse("af_heart"));
  expect(radio("bf_lily")).toBeNull();
  await press("Show 1 more English voices");
  api.chooseSpokenReplyVoice.mockResolvedValue(inUse("bf_lily"));
  await pick("bf_lily");
  await press("Show fewer voices");
  expect(checked()).toBe("bf_lily");
  await press("Show 1 more English voices");
});

it("starts with every voice shown when the chosen one is not among the first", async () => {
  await show(inUse("bf_lily"));
  expect(checked()).toBe("bf_lily");
  expect(button("Show fewer voices")).toBeDefined();
});

it("goes back to the basic voice, and can play it", async () => {
  await show({ ...inUse("af_heart"), readiness: "ready", selectedVoiceId: "lj" });
  api.chooseSpokenReplyVoice.mockResolvedValue(
    status({ state: "installed", voiceId: "af_heart" }, { readiness: "ready", selectedVoiceId: "lj" }),
  );
  await press("Use the basic voice");
  expect(api.chooseSpokenReplyVoice).toHaveBeenCalledWith(null);
  await vi.waitFor(() => expect(text()).toContain("The basic voice is in use."));
  expect(checked()).toBeUndefined();
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:basic");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockReturnValue(undefined);
  api.synthesizeVoice.mockResolvedValue({ bytesBase64: btoa("wav"), mimeType: "audio/wav" });
  await press("Play the basic voice");
  await press("Stop the basic voice");
  expect(revoke).toHaveBeenCalledWith("blob:basic");
});

it("installs the basic voice as the one to fall back on", async () => {
  await show(inUse("af_heart"));
  api.installVoiceTts.mockRejectedValueOnce(new Error("offline"));
  await press("Install the basic voice (60 MB)");
  await vi.waitFor(() => expect(text()).toContain("The basic voice couldn't be installed."));
  api.installVoiceTts.mockResolvedValue({ ...inUse("af_heart"), readiness: "ready", selectedVoiceId: "lj" });
  await press("Install the basic voice (60 MB)");
  await vi.waitFor(() => expect(button("Use the basic voice")).toBeDefined());
  expect(text()).toContain("Ready. Heart is your voice.");
});

it("says when Kokoro's files are damaged, or it couldn't speak", async () => {
  await show(status({ state: "broken", voiceId: "bf_emma" }));
  expect(text()).toContain("Some of Kokoro's files are missing or damaged.");
  expect(button("Download again and use Emma")).toBeDefined();
  client.setQueryData(["settings", "voice-tts"], status({ ...inUse("bf_emma").kokoro, couldNotSpeak: true }));
  await vi.waitFor(() => expect(text()).toContain("Kokoro couldn't speak the last reply"));
});

it("leaves a voice set by the environment to its owner", async () => {
  api.fetchVoiceTtsStatus.mockResolvedValue(status({}, { source: "env_override", readiness: "ready" }));
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <SpokenReplyVoiceSettings />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(text()).toContain("set by environment variables"));
  expect(radio("af_heart")).toBeNull();
});

it("keeps the keyboard in this section when a used button goes away", async () => {
  await show(downloading("bf_emma"));
  button("Cancel download")!.focus();
  api.fetchVoiceTtsStatus.mockResolvedValue(inUse("bf_emma"));
  await act(async () => client.setQueryData(["settings", "voice-tts"], inUse("bf_emma")));
  await vi.waitFor(() => expect(document.activeElement?.id).toBe("spoken-reply-voice-title"));
});
