// @vitest-environment happy-dom
import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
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

/** The Gateway makes a change at once, and reports it from then on. */
const makes = (call: Mock, next: VoiceTtsStatus) =>
  call.mockImplementation(async () => {
    api.fetchVoiceTtsStatus.mockResolvedValue(next);
    return next;
  });
/** Holds a call back until the returned function settles it. The Gateway can know more by then than the answer says. */
const hold = (call: Mock) => {
  let settle!: (answer: VoiceTtsStatus | Promise<never>) => void;
  call.mockReturnValueOnce(new Promise<VoiceTtsStatus>((resolve) => (settle = resolve)));
  return (answer: VoiceTtsStatus | Error, now = answer) =>
    act(async () => {
      if (answer instanceof Error) return settle(Promise.reject(answer));
      api.fetchVoiceTtsStatus.mockResolvedValue(now);
      settle(answer);
    });
};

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
/** The chosen voice in the list, after every change to the page. */
let seen: Array<string | undefined>;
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
/** Picks a voice as in a browser, and gives every voice the list then showed as chosen. With act, steps would be missing. */
async function watchedPick(id: string, saved: string) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  radio(id)!.click();
  seen = [checked()];
  await vi.waitFor(() => expect(text()).toContain(saved));
  await new Promise((resolve) => setTimeout(resolve, 50));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return new Set(seen);
}
async function show(initial: VoiceTtsStatus) {
  api.fetchVoiceTtsStatus.mockResolvedValue(initial);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <Profiler id="voices" onRender={() => seen.push(checked())}>
          <SpokenReplyVoiceSettings />
        </Profiler>
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(radio("af_heart")).not.toBeNull());
}

beforeEach(() => {
  vi.resetAllMocks();
  FakeAudio.made = [];
  seen = [];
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
  makes(api.installKokoroVoice, downloading("bf_emma"));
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
  const answer = hold(api.cancelKokoroInstall);
  seen = [];
  await press("Cancel download");
  // Read again meanwhile, when no voice is to be used any more.
  await act(async () => client.setQueryData(["settings", "voice-tts"], status({ state: "downloading" })));
  await answer(status());
  await vi.waitFor(() => expect(button("Download and use Emma")).toBeDefined());
  expect(new Set(seen)).toEqual(new Set(["bf_emma"]));
});

it("keeps a voice picked while the download is cancelled for the next one", async () => {
  await show(downloading("bf_emma"));
  const answer = hold(api.cancelKokoroInstall);
  await press("Cancel download");
  await pick("am_michael");
  await answer(status());
  await vi.waitFor(() => expect(button("Download and use Michael")).toBeDefined());
  expect(api.chooseSpokenReplyVoice).not.toHaveBeenCalled();
});

it("shows that Kokoro is here but not in use when Cancel comes too late", async () => {
  await show(downloading("bf_emma"));
  makes(api.cancelKokoroInstall, status({ state: "installed", voiceId: "bf_emma" }));
  await press("Cancel download");
  await vi.waitFor(() => expect(text()).toContain("Kokoro is ready. Choose a voice to use it."));
  expect(checked()).toBeUndefined();
});

it("shows a download after which the basic voice stays", async () => {
  await show(status({ state: "downloading", progress: { doneBytes: 1, totalBytes: 363_000_000 } }));
  expect(text()).toContain("You can leave this page.");
  expect(checked()).toBeUndefined();
  expect(button("Cancel download")).toBeDefined();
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
  makes(api.installKokoroVoice, failed);
  await press("Download and use Emma");
  await vi.waitFor(() => expect(text()).toContain("Kokoro couldn't be downloaded. Check the connection"));
  expect(button("Download and use Emma")).toBeDefined();
});

it("saves a choice at once, and the last of several quick ones stays", async () => {
  await show(inUse("af_heart"));
  const emma = hold(api.chooseSpokenReplyVoice);
  const michael = hold(api.chooseSpokenReplyVoice);
  await pick("bf_emma");
  await pick("am_michael");
  await emma(inUse("bf_emma"));
  await vi.waitFor(() => expect(api.chooseSpokenReplyVoice).toHaveBeenCalledTimes(2));
  expect(checked()).toBe("am_michael");
  await michael(inUse("am_michael"));
  expect(api.chooseSpokenReplyVoice.mock.calls).toEqual([["bf_emma"], ["am_michael"]]);
  await vi.waitFor(() => expect(text()).toContain("Ready. Michael is your voice."));
});

it("shows a choice in the list at once, but calls it your voice only when it is saved", async () => {
  await show(inUse("af_heart"));
  const answer = hold(api.chooseSpokenReplyVoice);
  await pick("bf_emma");
  expect(checked()).toBe("bf_emma");
  expect(text()).toContain("Ready. Heart is your voice.");
  await answer(inUse("bf_emma"));
  await vi.waitFor(() => expect(text()).toContain("Ready. Emma is your voice."));
});

it("never goes back to the old voice while a choice is saved", async () => {
  await show(inUse("af_heart"));
  makes(api.chooseSpokenReplyVoice, inUse("bf_emma"));
  expect(await watchedPick("bf_emma", "Ready. Emma is your voice.")).toEqual(new Set(["bf_emma"]));
});

it("does not let an older answer undo a newer choice", async () => {
  await show(inUse("af_heart"));
  const answer = hold(api.installVoiceTts);
  await press("Install the basic voice (60 MB)");
  makes(api.chooseSpokenReplyVoice, inUse("bf_emma"));
  await pick("bf_emma");
  await vi.waitFor(() => expect(text()).toContain("Ready. Emma is your voice."));
  // Put together before Emma was saved.
  await answer({ ...inUse("af_heart"), readiness: "ready" }, { ...inUse("bf_emma"), readiness: "ready" });
  await vi.waitFor(() => expect(button("Use the basic voice")).toBeDefined());
  expect(text()).toContain("Ready. Emma is your voice.");
  expect(checked()).toBe("bf_emma");
});

it("goes back to the saved voice when a choice can't be saved, and shows the next try at once", async () => {
  await show(inUse("af_heart"));
  api.chooseSpokenReplyVoice.mockRejectedValueOnce(new Error("offline"));
  await pick("bf_emma");
  await vi.waitFor(() => expect(text()).toContain("The voice couldn't be changed. Try again."));
  expect(checked()).toBe("af_heart");
  // Settings can draw itself again in between.
  await show(inUse("af_heart"));
  makes(api.chooseSpokenReplyVoice, inUse("bf_emma"));
  expect(await watchedPick("bf_emma", "Ready. Emma is your voice.")).toEqual(new Set(["bf_emma"]));
  expect(text()).not.toContain("couldn't be changed");
});

it("saves every voice picked while the download is still starting", async () => {
  await show(status());
  const started = hold(api.installKokoroVoice);
  const emma = hold(api.chooseSpokenReplyVoice);
  const michael = hold(api.chooseSpokenReplyVoice);
  await press("Download and use Heart");
  await vi.waitFor(() => expect(button("Download and use Heart")!.getAttribute("aria-busy")).toBe("true"));
  await pick("bf_emma");
  await pick("am_michael");
  await started(downloading("af_heart"));
  await vi.waitFor(() => expect(api.chooseSpokenReplyVoice).toHaveBeenCalledWith("bf_emma"));
  await emma(downloading("bf_emma"));
  await vi.waitFor(() => expect(api.chooseSpokenReplyVoice).toHaveBeenCalledWith("am_michael"));
  await michael(downloading("am_michael"));
  await vi.waitFor(() => expect(text()).toContain("Michael is used once it is ready."));
  expect(checked()).toBe("am_michael");
});

it("shows what the Gateway did when only its answer got lost", async () => {
  await show(status());
  const started = hold(api.installKokoroVoice);
  await press("Download and use Heart");
  api.fetchVoiceTtsStatus.mockResolvedValue(downloading("af_heart"));
  await started(new Error("connection lost"));
  await vi.waitFor(() => expect(text()).toContain("Heart is used once it is ready."));
  expect(button("Cancel download")).toBeDefined();
});

it("keeps the last voice picked when the download then can't start", async () => {
  await show(status());
  const started = hold(api.installKokoroVoice);
  api.chooseSpokenReplyVoice.mockRejectedValue(new Error("Download Kokoro first."));
  await press("Download and use Heart");
  await pick("bf_emma");
  await started(new Error("offline"));
  await vi.waitFor(() => expect(text()).toContain("The voice couldn't be changed. Try again."));
  expect(button("Download and use Emma")).toBeDefined();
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
  makes(api.chooseSpokenReplyVoice, inUse("bf_lily"));
  await pick("bf_lily");
  await press("Show fewer voices");
  expect(checked()).toBe("bf_lily");
  await press("Show 1 more English voices");
});

it("brings the saved voice back into the short list when another can't be saved", async () => {
  await show(inUse("bf_lily"));
  const answer = hold(api.chooseSpokenReplyVoice);
  await pick("bf_emma");
  await press("Show fewer voices");
  expect(radio("bf_lily")).toBeNull();
  await answer(new Error("offline"));
  await vi.waitFor(() => expect(checked()).toBe("bf_lily"));
});

it("starts with every voice shown when the chosen one is not among the first", async () => {
  await show(inUse("bf_lily"));
  expect(checked()).toBe("bf_lily");
  expect(button("Show fewer voices")).toBeDefined();
});

it("goes back to the basic voice, and can play it", async () => {
  await show({ ...inUse("af_heart"), readiness: "ready", selectedVoiceId: "lj" });
  makes(
    api.chooseSpokenReplyVoice,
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
  await vi.waitFor(() =>
    expect(container.querySelectorAll("[role=status]")[1]?.textContent).toContain(
      "The basic voice couldn't be installed.",
    ),
  );
  makes(api.installVoiceTts, { ...inUse("af_heart"), readiness: "ready", selectedVoiceId: "lj" });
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
