// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatTalkShortcut, TALK_START_WAIT_MS, type ChatTalkShortcutProps } from "./ChatTalkShortcut";

vi.mock("../settings/FeatureOffLink", () => ({
  FeatureOffLink: ({ flag }: { flag: string }) => <a href={`#${flag}`}>Turn it on in Settings</a>,
}));

let container: HTMLDivElement;
let root: Root;
let listeners: Set<(event: MessageEvent) => void>;
let props: ChatTalkShortcutProps;

const TALK = "goatcitadel.host.talk";
const send = (data: unknown) =>
  act(() => listeners.forEach((listener) => listener(new MessageEvent("message", { data }))));
const press = (waitMs?: number) => send({ type: TALK, version: 1, action: "toggle", waitMs });
const render = (changes: Partial<ChatTalkShortcutProps> = {}) => {
  props = { ...props, ...changes };
  act(() => root.render(<ChatTalkShortcut {...props} />));
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  listeners = new Set();
  props = {
    host: {
      postMessage: vi.fn(),
      addEventListener: (_type, listener) => void listeners.add(listener),
      removeEventListener: (_type, listener) => void listeners.delete(listener),
    },
    allowed: true,
    voiceTalkLoopEnabled: true,
    voiceTalkActive: false,
    voiceInputAvailable: true,
    voiceBusy: false,
    liveVoiceActive: false,
    voiceUnavailableReason: null,
    sessionId: "first",
    onToggleVoiceTalk: vi.fn(),
    onStopVoiceTalk: vi.fn(),
    onMediaControlsOpenChange: vi.fn(),
  };
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("ChatTalkShortcut", () => {
  it("tells the desktop app when Chat can take the shortcut and when it no longer can", () => {
    render();
    expect(props.host.postMessage).toHaveBeenLastCalledWith({ type: TALK, version: 1, action: "ready" });
    act(() => root.render(null));
    expect(props.host.postMessage).toHaveBeenLastCalledWith({ type: TALK, version: 1, action: "gone" });
    expect(listeners.size).toBe(0);
  });

  it("starts Talk", () => {
    render();
    press();
    expect(props.onToggleVoiceTalk).toHaveBeenCalledTimes(1);
  });

  it("stops Talk even when Chat would not let it start", () => {
    render({ voiceTalkActive: true, allowed: false, voiceBusy: true });
    press();
    expect(props.onStopVoiceTalk).toHaveBeenCalledTimes(1);
    expect(props.onToggleVoiceTalk).not.toHaveBeenCalled();
  });

  it("checks that voice is ready first, then starts once", () => {
    render({ voiceInputAvailable: false, voiceUnavailableReason: "Voice readiness has not been confirmed yet." });
    press();
    expect(props.onMediaControlsOpenChange).toHaveBeenCalledWith(true);
    expect(props.onToggleVoiceTalk).not.toHaveBeenCalled();
    render({ voiceInputAvailable: true, voiceUnavailableReason: null });
    render({ voiceBusy: true });
    render({ voiceBusy: false });
    expect(props.onToggleVoiceTalk).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ voiceInputAvailable: false, voiceUnavailableReason: "Speech to text isn't installed." }, "isn't installed"],
    [{ voiceTalkLoopEnabled: false }, "Hands-free talk is off"],
    [{ allowed: false }, "in this conversation right now"],
  ])("says why Talk did not start, and never starts it later (%#)", (blocked, reason) => {
    render(blocked);
    press();
    act(() => vi.advanceTimersByTime(TALK_START_WAIT_MS));
    expect(container.querySelector('[role="status"]')?.textContent).toContain(reason);
    render({ allowed: true, voiceTalkLoopEnabled: true, voiceInputAvailable: true });
    expect(props.onToggleVoiceTalk).not.toHaveBeenCalled();
    press();
    expect(container.querySelector('[role="status"]')?.textContent ?? "").toBe("");
  });

  it("links to the switch when hands-free talk is off", () => {
    render({ voiceTalkLoopEnabled: false });
    press();
    act(() => vi.advanceTimersByTime(TALK_START_WAIT_MS));
    expect(container.querySelector('[role="status"] a')?.getAttribute("href")).toBe("#voiceTalkLoopV1Enabled");
  });

  it("waits only for what is left of a press that already waited in the desktop app", () => {
    render({ voiceInputAvailable: false });
    press(1_000);
    act(() => vi.advanceTimersByTime(1_000));
    expect(container.textContent).toContain("Talk didn't start.");
    render({ voiceInputAvailable: true });
    expect(props.onToggleVoiceTalk).not.toHaveBeenCalled();
  });

  it("starts at once however little of the wait is left", () => {
    render();
    press(0);
    act(() => vi.advanceTimersByTime(0));
    expect(props.onToggleVoiceTalk).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe("");
  });

  it.each([60_000, -1, Number.NaN, "1000"])("never waits longer than its own limit when told %s", (waitMs) => {
    render({ voiceInputAvailable: false });
    press(waitMs as number);
    act(() => vi.advanceTimersByTime(TALK_START_WAIT_MS));
    render({ voiceInputAvailable: true });
    expect(props.onToggleVoiceTalk).not.toHaveBeenCalled();
  });

  it("drops a waiting press when live voice takes the microphone first", () => {
    render({ voiceInputAvailable: false });
    press();
    render({ liveVoiceActive: true });
    render({ voiceInputAvailable: true });
    expect(props.onToggleVoiceTalk).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Live voice is using the microphone");
    render({ liveVoiceActive: false });
    expect(props.onToggleVoiceTalk).not.toHaveBeenCalled();
  });

  it("does not take the microphone from live voice", () => {
    render({ liveVoiceActive: true, voiceBusy: true });
    press();
    expect(container.textContent).toContain("Live voice is using the microphone");
    render({ liveVoiceActive: false, voiceBusy: false });
    expect(props.onToggleVoiceTalk).not.toHaveBeenCalled();
  });

  it("stops Talk that is still starting, and does not restart it", () => {
    render({ voiceBusy: true });
    press();
    expect(props.onStopVoiceTalk).toHaveBeenCalledTimes(1);
    render({ voiceBusy: false });
    expect(props.onToggleVoiceTalk).not.toHaveBeenCalled();
  });

  it("cancels a waiting press when pressed again", () => {
    render({ voiceInputAvailable: false });
    press();
    press();
    render({ voiceInputAvailable: true });
    expect(props.onToggleVoiceTalk).not.toHaveBeenCalled();
  });

  it("never starts Talk in a conversation opened after the press", () => {
    render({ voiceInputAvailable: false });
    press();
    render({ sessionId: "second" });
    render({ voiceInputAvailable: true });
    expect(props.onToggleVoiceTalk).not.toHaveBeenCalled();
  });

  it("never starts Talk in another conversation that opens with voice already ready", () => {
    render({ voiceInputAvailable: false });
    press();
    render({ sessionId: "second", voiceInputAvailable: true });
    render({ sessionId: "first" });
    expect(props.onToggleVoiceTalk).not.toHaveBeenCalled();
  });

  it("drops a waiting press when the operator moves to another program", () => {
    render({ voiceInputAvailable: false });
    press();
    send({ type: TALK, version: 1, action: "cancel" });
    expect(props.host.postMessage).toHaveBeenLastCalledWith({ type: TALK, version: 1, action: "dropped" });
    render({ voiceInputAvailable: true });
    expect(props.onToggleVoiceTalk).not.toHaveBeenCalled();
  });

  it("stops a start that is still connecting when the operator moves to another program", () => {
    render();
    press();
    render({ voiceBusy: true });
    send({ type: TALK, version: 1, action: "cancel" });
    expect(props.onStopVoiceTalk).toHaveBeenCalledTimes(1);
    expect(props.host.postMessage).toHaveBeenLastCalledWith({ type: TALK, version: 1, action: "dropped" });
    send({ type: TALK, version: 1, action: "cancel" });
    expect(props.onStopVoiceTalk).toHaveBeenCalledTimes(1);
  });

  it("starts again on a new press once a dropped start has wound down", () => {
    render();
    press();
    render({ voiceBusy: true });
    send({ type: TALK, version: 1, action: "cancel" });
    press();
    expect(props.onStopVoiceTalk).toHaveBeenCalledTimes(1);
    render({ voiceBusy: false });
    expect(props.onToggleVoiceTalk).toHaveBeenCalledTimes(2);
  });

  it.each<Partial<ChatTalkShortcutProps>>([{ voiceTalkActive: true }, { voiceBusy: false }])(
    "leaves voice alone when the operator moves away after the start has settled (%o)",
    (settled) => {
      render();
      press();
      render({ voiceBusy: true });
      render(settled);
      render({ voiceBusy: true, voiceTalkActive: false });
      send({ type: TALK, version: 1, action: "cancel" });
      expect(props.onStopVoiceTalk).not.toHaveBeenCalled();
    },
  );

  it("leaves other voice work alone when the operator moves to another program", () => {
    render({ voiceBusy: true });
    send({ type: TALK, version: 1, action: "cancel" });
    expect(props.onStopVoiceTalk).not.toHaveBeenCalled();
  });

  it("keeps Talk running when the operator moves to another program", () => {
    render();
    press();
    render({ voiceBusy: true });
    render({ voiceTalkActive: true });
    send({ type: TALK, version: 1, action: "cancel" });
    expect(props.onStopVoiceTalk).not.toHaveBeenCalled();
    expect(props.host.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ action: "dropped" }));
  });

  it("stops and never starts on the app's stop message", () => {
    render({ voiceInputAvailable: false });
    press();
    send({ type: TALK, version: 1, action: "stop" });
    expect(props.onStopVoiceTalk).toHaveBeenCalledTimes(1);
    render({ voiceInputAvailable: true });
    expect(props.onToggleVoiceTalk).not.toHaveBeenCalled();
  });

  it("drops a waiting press when the window hides", () => {
    render({ voiceInputAvailable: false });
    press();
    send({ type: "goatcitadel.host.visibility", hidden: true });
    render({ voiceInputAvailable: true });
    expect(props.onToggleVoiceTalk).not.toHaveBeenCalled();
  });

  it("ignores other messages", () => {
    render();
    send(null);
    send({ type: TALK, version: 2, action: "toggle" });
    send({ type: TALK, version: 1, action: "ready" });
    send({ type: "goatcitadel.chrome-share", version: 1, action: "toggle" });
    expect(props.onToggleVoiceTalk).not.toHaveBeenCalled();
  });
});
