// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";
import { useKeyboardViewport } from "./use-keyboard-viewport";

function TestChat() {
  useKeyboardViewport();
  return <textarea aria-label="Draft" />;
}

it("responds to an obscured viewport only while editing at normal zoom and removes its listeners", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const viewport = Object.assign(new EventTarget(), { height: window.innerHeight - 260, offsetTop: 8, scale: 1 });
  vi.stubGlobal("visualViewport", viewport);
  const height = () => document.documentElement.style.getPropertyValue("--cockpit-visible-height");
  try {
    act(() => root.render(<TestChat />));
    expect(height()).toBe("");
    const draft = host.querySelector("textarea")!;
    draft.focus();
    expect(height()).toBe(viewport.height + "px");
    expect(document.documentElement.style.getPropertyValue("--cockpit-visible-top")).toBe("8px");
    viewport.scale = 2;
    viewport.dispatchEvent(new Event("resize"));
    expect(height()).toBe("");
    viewport.scale = 1;
    viewport.dispatchEvent(new Event("resize"));
    expect(height()).not.toBe("");
    draft.blur();
    expect(height()).toBe("");
    draft.focus();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
  expect(height()).toBe("");
  expect(document.documentElement.style.getPropertyValue("--cockpit-visible-top")).toBe("");
});
