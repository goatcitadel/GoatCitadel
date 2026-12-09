// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceTalkStripState } from "@goatcitadel/threaded-surface-core";
import { ChatTalkStrip } from "./ChatTalkStrip";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function show(state: VoiceTalkStripState | null, onToggle = vi.fn()) {
  act(() => root.render(<ChatTalkStrip state={state} onToggle={onToggle} />));
  return onToggle;
}

const button = (name: string) =>
  [...host.querySelectorAll("button")].find((element) => element.textContent === name) ?? null;

describe("ChatTalkStrip", () => {
  it("renders nothing while talk mode is off", () => {
    show(null);
    expect(host.innerHTML).toBe("");
  });

  it.each([
    ["listening", "Listening", "Microphone on. Sends after 3 seconds of quiet."],
    ["transcribing", "Writing down what you said", "Microphone on. Done on the computer running GoatCitadel."],
    ["thinking", "Working on it", "Microphone on. Your words were sent as a message."],
    ["speaking", "Speaking", "Microphone on. Talk to interrupt."],
    ["waiting", "Waiting on you", "Microphone off. Talking continues after you decide above."],
  ] as const)("shows %s with the microphone state and a Stop button", (state, title, detail) => {
    const onToggle = show(state);
    expect(host.querySelector('[role="status"]')?.textContent).toBe(title);
    expect(host.textContent).toContain(detail);
    act(() => button("Stop")?.click());
    expect(onToggle).toHaveBeenCalledOnce();
    expect(button("Stop")?.getAttribute("aria-label")).toBe("Stop talking");
  });

  it("offers Try again when the microphone is blocked", () => {
    const onToggle = show("blocked");
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Microphone blocked");
    expect(host.textContent).toContain("Allow it for this site in your browser, then try again.");
    expect(button("Stop")).toBeNull();
    act(() => button("Try again")?.click());
    expect(onToggle).toHaveBeenCalledOnce();
  });
});
