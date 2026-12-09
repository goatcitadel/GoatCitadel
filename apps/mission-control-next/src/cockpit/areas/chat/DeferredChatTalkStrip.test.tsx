// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeferredChatTalkStrip } from "./DeferredChatTalkStrip";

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

describe("DeferredChatTalkStrip", () => {
  it("renders nothing while not talking", async () => {
    await act(async () => root.render(<DeferredChatTalkStrip state={null} onToggle={vi.fn()} />));
    expect(host.innerHTML).toBe("");
  });

  it("loads the strip once talking starts", async () => {
    await act(async () => root.render(<DeferredChatTalkStrip state="listening" onToggle={vi.fn()} />));
    await vi.waitFor(() => expect(host.textContent).toContain("Listening"));
    expect(host.querySelector('[aria-label="Stop talking"]')).not.toBeNull();
  });
});
