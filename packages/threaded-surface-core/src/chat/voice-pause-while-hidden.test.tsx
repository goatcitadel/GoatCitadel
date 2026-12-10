import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HOST_VISIBILITY_MESSAGE, subscribeHostHidden, useVoicePauseWhileHidden } from "./voice-pause-while-hidden.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Listener = (event: MessageEvent) => void;

function installHost() {
  const listeners = new Set<Listener>();
  const webview = {
    addEventListener: vi.fn((_type: "message", listener: Listener) => listeners.add(listener)),
    removeEventListener: vi.fn((_type: "message", listener: Listener) => listeners.delete(listener)),
  };
  vi.stubGlobal("window", { chrome: { webview } });
  const post = (data: unknown) => listeners.forEach((listener) => listener({ data } as MessageEvent));
  return { listeners, post };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("subscribeHostHidden", () => {
  it("reports when the desktop app hides its window", () => {
    const host = installHost();
    const onHidden = vi.fn();
    subscribeHostHidden(onHidden);
    host.post({ type: HOST_VISIBILITY_MESSAGE, hidden: true });
    expect(onHidden).toHaveBeenCalledTimes(1);
  });

  it("ignores the window coming back and unrelated host messages", () => {
    const host = installHost();
    const onHidden = vi.fn();
    subscribeHostHidden(onHidden);
    host.post({ type: HOST_VISIBILITY_MESSAGE, hidden: false });
    host.post({ type: "goatcitadel.updates.status", hidden: true });
    host.post({ type: HOST_VISIBILITY_MESSAGE, hidden: "true" });
    host.post(null);
    expect(onHidden).not.toHaveBeenCalled();
  });

  it("stops listening once unsubscribed", () => {
    const host = installHost();
    const onHidden = vi.fn();
    const unsubscribe = subscribeHostHidden(onHidden);
    unsubscribe();
    host.post({ type: HOST_VISIBILITY_MESSAGE, hidden: true });
    expect(onHidden).not.toHaveBeenCalled();
    expect(host.listeners.size).toBe(0);
  });

  it("does nothing in an ordinary browser", () => {
    vi.stubGlobal("window", {});
    expect(() => subscribeHostHidden(vi.fn())()).not.toThrow();
  });
});

function Probe(props: { active: boolean; onHidden: () => void }) {
  useVoicePauseWhileHidden(props.active, props.onHidden);
  return null;
}

describe("useVoicePauseWhileHidden", () => {
  it("pauses voice that is running when the window hides, and only then", () => {
    const host = installHost();
    const onHidden = vi.fn();
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(<Probe active={false} onHidden={onHidden} />);
    });
    expect(host.listeners.size).toBe(0);
    act(() => renderer.update(<Probe active onHidden={onHidden} />));
    act(() => host.post({ type: HOST_VISIBILITY_MESSAGE, hidden: true }));
    expect(onHidden).toHaveBeenCalledTimes(1);
    act(() => renderer.update(<Probe active={false} onHidden={onHidden} />));
    expect(host.listeners.size).toBe(0);
    act(() => renderer.unmount());
  });

  it("uses the latest pause callback without resubscribing", () => {
    const host = installHost();
    const first = vi.fn();
    const second = vi.fn();
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(<Probe active onHidden={first} />);
    });
    act(() => renderer.update(<Probe active onHidden={second} />));
    act(() => host.post({ type: HOST_VISIBILITY_MESSAGE, hidden: true }));
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    expect(host.listeners.size).toBe(1);
    act(() => renderer.unmount());
    expect(host.listeners.size).toBe(0);
  });
});
