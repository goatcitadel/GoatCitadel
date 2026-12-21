// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatBrowserErrandRemotePanel, toPagePoint } from "./ChatBrowserErrandRemotePanel";

const api = vi.hoisted(() => ({
  fetchBrowserErrandRemoteScreen: vi.fn(),
  sendBrowserErrandPointer: vi.fn(),
  handBackBrowserErrand: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/api/browser-errands", () => api);

let root: Root;
let container: HTMLDivElement;
const onClose = vi.fn();
const onPauseEnded = vi.fn();

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  URL.createObjectURL = vi.fn(() => "blob:screen");
  URL.revokeObjectURL = vi.fn();
  api.fetchBrowserErrandRemoteScreen.mockResolvedValue(new Blob(["png"], { type: "image/png" }));
  api.sendBrowserErrandPointer.mockResolvedValue({ status: "accepted" });
  api.handBackBrowserErrand.mockResolvedValue({ resumed: true });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.resetAllMocks();
});

async function mount() {
  await act(async () =>
    root.render(<ChatBrowserErrandRemotePanel errandId="errand-1" onClose={onClose} onPauseEnded={onPauseEnded} />),
  );
  const image = await vi.waitFor(() => {
    const found = container.querySelector("img");
    expect(found).not.toBeNull();
    return found!;
  });
  // The page is 1280 x 800, shown at 320 x 200.
  Object.defineProperty(image, "naturalWidth", { value: 1280 });
  Object.defineProperty(image, "naturalHeight", { value: 800 });
  image.getBoundingClientRect = () => ({ left: 10, top: 20, width: 320, height: 200 }) as DOMRect;
  return image.parentElement as HTMLDivElement;
}

function pointer(target: Element, type: string, clientX: number, clientY: number) {
  const event = new PointerEvent(type, { bubbles: true, cancelable: true, clientX, clientY, button: 0, pointerId: 1 });
  target.dispatchEvent(event);
}

const sent = () => api.sendBrowserErrandPointer.mock.calls.map(([, input]) => input);
const buttonNamed = (name: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === name)!;

describe("toPagePoint", () => {
  it("maps a point on the scaled image to the page's own pixels and clamps it", () => {
    const box = { left: 10, top: 20, width: 320, height: 200 };
    const page = { width: 1280, height: 800 };
    expect(toPagePoint({ clientX: 170, clientY: 120 }, box, page)).toEqual({ x: 640, y: 400 });
    expect(toPagePoint({ clientX: 0, clientY: 0 }, box, page)).toEqual({ x: 0, y: 0 });
    expect(toPagePoint({ clientX: 999, clientY: 999 }, box, page)).toEqual({ x: 1279, y: 799 });
  });
});

describe("ChatBrowserErrandRemotePanel", () => {
  it("shows the live page and relays a press for as long as it is held", async () => {
    const surface = await mount();
    expect(container.querySelector("img")?.getAttribute("alt")).toBe("Live view of the errand's page");
    api.sendBrowserErrandPointer.mockImplementation(async (_id: string, input: { type: string }) =>
      input.type === "up" ? { status: "accepted", heldMs: 3_800 } : { status: "accepted" },
    );
    await act(async () => pointer(surface, "pointerdown", 170, 120));
    expect(container.textContent).toContain("Holding · ");
    expect(container.textContent).toContain("Lets go at 20 s");
    expect(buttonNamed("Hand back").disabled).toBe(true);
    await act(async () => pointer(surface, "pointerup", 170, 120));
    await vi.waitFor(() => expect(container.textContent).toContain("You pressed and held for 3.8 s"));
    expect(sent()).toEqual([
      { type: "down", x: 640, y: 400 },
      { type: "up", x: 640, y: 400 },
    ]);
    expect(buttonNamed("Hand back").disabled).toBe(false);
  });

  it("keeps the Gateway holding with a move while the finger stays down", async () => {
    const surface = await mount();
    vi.useFakeTimers();
    await act(async () => pointer(surface, "pointerdown", 170, 120));
    await act(async () => vi.advanceTimersByTime(2_500));
    expect(sent().filter((input) => input.type === "move").length).toBeGreaterThanOrEqual(3);
    vi.useRealTimers();
  });

  it("calls a short press a tap", async () => {
    const surface = await mount();
    api.sendBrowserErrandPointer.mockImplementation(async (_id: string, input: { type: string }) =>
      input.type === "up" ? { status: "accepted", heldMs: 90 } : { status: "accepted" },
    );
    await act(async () => pointer(surface, "pointerdown", 20, 30));
    await act(async () => pointer(surface, "pointerup", 20, 30));
    await vi.waitFor(() => expect(container.textContent).toContain("You tapped the page"));
  });

  it("lets go when the panel closes mid-press", async () => {
    const surface = await mount();
    await act(async () => pointer(surface, "pointerdown", 170, 120));
    act(() => root.unmount());
    root = createRoot(container);
    await vi.waitFor(() => expect(sent().at(-1)).toEqual({ type: "up", x: 640, y: 400 }));
  });

  it("hands the errand back and reports the pause ended", async () => {
    await mount();
    await act(async () => buttonNamed("Hand back").click());
    expect(api.handBackBrowserErrand).toHaveBeenCalledWith("errand-1");
    expect(onPauseEnded).toHaveBeenCalled();
  });

  it("reports the pause ended once the Gateway stops serving the page", async () => {
    api.fetchBrowserErrandRemoteScreen.mockResolvedValue(null);
    await act(async () =>
      root.render(<ChatBrowserErrandRemotePanel errandId="errand-1" onClose={onClose} onPauseEnded={onPauseEnded} />),
    );
    await vi.waitFor(() => expect(onPauseEnded).toHaveBeenCalled());
  });

  it("shows a refused press without dropping the panel", async () => {
    const surface = await mount();
    api.sendBrowserErrandPointer.mockRejectedValue(new Error("The errand isn't paused on a bot check."));
    await act(async () => pointer(surface, "pointerdown", 170, 120));
    await vi.waitFor(() => expect(container.textContent).toContain("isn't paused on a bot check"));
    expect(container.querySelector("img")).not.toBeNull();
  });

  it("closes from Close", async () => {
    await mount();
    await act(async () => buttonNamed("Close").click());
    expect(onClose).toHaveBeenCalled();
  });
});
