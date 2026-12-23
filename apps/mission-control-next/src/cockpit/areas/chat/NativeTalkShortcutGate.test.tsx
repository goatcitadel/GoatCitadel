// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NativeTalkShortcutGate } from "./NativeStartupDraftGate";

type Active = NonNullable<ComponentProps<typeof NativeTalkShortcutGate>["active"]>;

const TALK = "goatcitadel.host.talk";
const onToggleVoiceTalk = vi.fn();
const onStopVoiceTalk = vi.fn();
const postMessage = vi.fn();
let listeners: Set<(event: MessageEvent) => void>;
let container: HTMLDivElement;
let root: Root;

const conversation = (changes: Partial<Active> = {}) =>
  ({
    selectedSessionId: "first",
    historicalReadOnly: false,
    sending: false,
    voiceTalkLoopEnabled: true,
    voiceInputAvailable: true,
    onToggleVoiceTalk,
    onStopVoiceTalk,
    ...changes,
  }) as Active;
const press = () =>
  act(() =>
    listeners.forEach((listener) =>
      listener(new MessageEvent("message", { data: { type: TALK, version: 1, action: "toggle" } })),
    ),
  );
async function show(props: ComponentProps<typeof NativeTalkShortcutGate>) {
  await act(async () => root.render(<NativeTalkShortcutGate {...props} />));
  await act(async () => void (await import("./ChatTalkShortcut")));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  listeners = new Set();
  vi.stubGlobal("chrome", {
    webview: {
      postMessage,
      addEventListener: (_type: string, listener: (event: MessageEvent) => void) => void listeners.add(listener),
      removeEventListener: (_type: string, listener: (event: MessageEvent) => void) => void listeners.delete(listener),
    },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("NativeTalkShortcutGate", () => {
  it("starts Talk from the desktop app", async () => {
    await show({ active: conversation() });
    press();
    expect(onToggleVoiceTalk).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["Chat shows no Talk button", { active: conversation(), blocked: true }],
    ["older messages are shown", { active: conversation({ historicalReadOnly: true }) }],
    ["a message is being sent", { active: conversation({ sending: true }) }],
    ["another client controls the conversation", { active: conversation({ sessionControlBanner: {} as never }) }],
  ])("does not start Talk while %s, and still stops it", async (_name, props) => {
    await show(props);
    press();
    expect(onToggleVoiceTalk).not.toHaveBeenCalled();
    press();
    await show({ ...props, active: { ...props.active, voiceTalkActive: true } });
    press();
    expect(onStopVoiceTalk).toHaveBeenCalledTimes(1);
  });

  it("listens for nothing in a browser or without a conversation", async () => {
    await show({ active: null });
    expect(listeners.size).toBe(0);
    vi.stubGlobal("chrome", undefined);
    await show({ active: conversation() });
    expect(postMessage).not.toHaveBeenCalled();
  });
});
