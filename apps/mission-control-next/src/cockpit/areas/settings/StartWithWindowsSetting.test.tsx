// @vitest-environment happy-dom
import { createRoot } from "react-dom/client";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StartWithWindowsSetting } from "./StartWithWindowsSetting";

interface Sent {
  type: string;
  requestId: string;
  action: string;
}

const LABEL = "Start GoatCitadel when I sign in to Windows";
let view: ReactTestRenderer | undefined;
let sent: Sent[];
let listeners: Set<(event: MessageEvent) => void>;

const last = () => sent.at(-1)!;
const words = () => JSON.stringify(view?.toJSON() ?? null);
const toggle = () => view!.root.findByProps({ role: "switch" });
const press = () =>
  act(() =>
    toggle().props.onClick({
      currentTarget: null,
      nativeEvent: null,
      isPropagationStopped: () => false,
      stopPropagation: () => undefined,
    }),
  );
const answer = (reply: Record<string, unknown>, requestId = last().requestId) =>
  act(() =>
    listeners.forEach((listener) =>
      listener({ data: { type: "goatcitadel.startup.status", requestId, ...reply } } as MessageEvent),
    ),
  );
const mount = () =>
  act(() => {
    view = create(<StartWithWindowsSetting />);
  });

beforeEach(() => {
  vi.useFakeTimers();
  sent = [];
  listeners = new Set();
  Object.assign(window, {
    chrome: {
      webview: {
        postMessage: (message: Sent) => sent.push(message),
        addEventListener: (_type: string, listener: (event: MessageEvent) => void) => listeners.add(listener),
        removeEventListener: (_type: string, listener: (event: MessageEvent) => void) => listeners.delete(listener),
      },
    },
  });
});
afterEach(() => {
  act(() => view?.unmount());
  view = undefined;
  Reflect.deleteProperty(window, "chrome");
  vi.useRealTimers();
});

describe("StartWithWindowsSetting", () => {
  it("shows nothing in a browser, or where the app doesn't answer", () => {
    mount();
    expect(last().action).toBe("status");
    expect(view!.toJSON()).toBeNull();
    act(() => view!.unmount());
    expect(listeners.size).toBe(0);
    Reflect.deleteProperty(window, "chrome");
    mount();
    expect(view!.toJSON()).toBeNull();
  });

  it("says so when the setting can't be read, and offers no switch until it can", async () => {
    const page = document.body.appendChild(document.createElement("div"));
    const root = createRoot(page);
    await act(async () => root.render(<StartWithWindowsSetting />));
    await act(async () => answer({ state: null, error: "Windows didn't let GoatCitadel read this setting." }));
    expect(page.querySelector("[role=alert]")?.textContent).toContain("read this setting");
    expect(page.querySelector("[role=switch]")).toBeNull();
    const again = page.querySelector("button")!;
    expect(again.textContent).toBe("Try again");
    again.focus();
    await act(async () => again.click());
    expect(last().action).toBe("status");
    await act(async () => answer({ state: "off" }));
    expect(page.querySelector("[role=alert]")).toBeNull();
    expect(document.activeElement?.getAttribute("role")).toBe("switch");
    await act(async () => root.unmount());
    page.remove();
  });

  it("turns on once Windows has it", () => {
    mount();
    answer({ state: "off" });
    expect(toggle().props["aria-checked"]).toBe(false);
    expect(toggle().props["aria-label"]).toBe(LABEL);
    press();
    expect(last().action).toBe("on");
    expect(toggle().props["aria-busy"]).toBe(true);
    expect(toggle().props["aria-checked"]).toBe(false);
    answer({ state: "on" }, "another-request");
    expect(toggle().props["aria-checked"]).toBe(false);
    answer({ state: "on" });
    expect(toggle().props["aria-checked"]).toBe(true);
    expect(toggle().props["aria-busy"]).toBeUndefined();
  });

  it("points to Startup apps when Windows has it off, and looks again on return", () => {
    mount();
    answer({ state: "blocked" });
    expect(words()).toContain("Turned off in Windows.");
    act(() => view!.root.findByType("button").props.onClick());
    expect(last().action).toBe("open-windows-settings");
    answer({ state: "blocked" });
    act(() => void window.dispatchEvent(new Event("focus")));
    expect(last().action).toBe("status");
    answer({ state: "on" });
    expect(toggle().props["aria-checked"]).toBe(true);
  });

  it("keeps keyboard focus when the switch and the button swap", async () => {
    const page = document.body.appendChild(document.createElement("div"));
    const root = createRoot(page);
    await act(async () => root.render(<StartWithWindowsSetting />));
    const reply = (state: string) => act(async () => answer({ state }));
    await reply("off");
    const control = page.querySelector("button")!;
    control.focus();
    await act(async () => control.click());
    await reply("blocked");
    expect(document.activeElement?.textContent).toBe("Open Startup apps");
    await act(async () => page.querySelector("button")!.click());
    await reply("on");
    expect(document.activeElement?.getAttribute("role")).toBe("switch");
    await act(async () => root.unmount());
    page.remove();
  });

  it("says what went wrong and keeps the switch where it was", () => {
    mount();
    answer({ state: "off" });
    press();
    answer({ state: null, error: "Windows didn't allow this change." });
    expect(words()).toContain("Windows didn't allow this change.");
    expect(toggle().props["aria-checked"]).toBe(false);
    press();
    act(() => void window.dispatchEvent(new Event("focus")));
    expect(last().action).toBe("on");
    act(() => void vi.advanceTimersByTime(10_000));
    expect(words()).toContain("didn't answer");
    act(() => void window.dispatchEvent(new Event("focus")));
    answer({ state: "on" });
    expect(words()).not.toContain("didn't answer");
    expect(toggle().props["aria-busy"]).toBeUndefined();
  });
});
