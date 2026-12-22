// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toPagePoint } from "./browser-errand-remote-input";
import { ChatBrowserErrandRemotePanel } from "./ChatBrowserErrandRemotePanel";

const api = vi.hoisted(() => ({
  fetchBrowserErrandRemoteScreen: vi.fn(),
  sendBrowserErrandPointer: vi.fn(),
  handBackBrowserErrand: vi.fn(),
  readBrowserErrandPointerRefusal: vi.fn(),
  describeBrowserErrandPointerRefusal: vi.fn(),
}));

/** A Gateway 409 refusal, as the shared client reads it. */
function refused(reason: "already_pressed" | "not_pressed" | "ended") {
  return Object.assign(new Error("Refused."), { refusal: reason });
}
vi.mock("@goatcitadel/mission-control-shared/api/browser-errand-remote", () => api);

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
  api.fetchBrowserErrandRemoteScreen.mockResolvedValue({
    image: new Blob(["png"], { type: "image/png" }),
    pause: "pause-1",
    page: 7,
  });
  api.sendBrowserErrandPointer.mockResolvedValue({ status: "accepted" });
  api.handBackBrowserErrand.mockResolvedValue({ accepted: true });
  api.readBrowserErrandPointerRefusal.mockImplementation((error: { refusal?: string }) => error?.refusal);
  api.describeBrowserErrandPointerRefusal.mockImplementation((error: { refusal?: string; said?: string }) =>
    error?.refusal ? error.said : undefined,
  );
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

function pointer(target: Element, type: string, clientX: number, clientY: number, pointerId = 1) {
  const event = new PointerEvent(type, { bubbles: true, cancelable: true, clientX, clientY, button: 0, pointerId });
  target.dispatchEvent(event);
}

type SentInput = { type: string; x: number; y: number; gesture: string; page?: number; pause?: string };
const sentWithIds = (): SentInput[] => api.sendBrowserErrandPointer.mock.calls.map(([, input]) => input as SentInput);
/** The steps sent, without their gesture ids and page revision (checked on their own below). */
const sent = () => sentWithIds().map(({ type, x, y }) => ({ type, x, y }));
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
    // One heartbeat each 800 ms, each sent once the one before it has reached the Gateway.
    for (let beat = 0; beat < 3; beat += 1) await act(async () => vi.advanceTimersByTimeAsync(800));
    expect(sent().filter((input) => input.type === "move").length).toBe(3);
    await act(async () => pointer(surface, "pointerup", 170, 120));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(sent().at(-1)?.type).toBe("up");
    vi.useRealTimers();
  });

  it("ignores a second finger, so it neither drags nor releases the held press", async () => {
    const surface = await mount();
    await act(async () => pointer(surface, "pointerdown", 170, 120, 1));
    await act(async () => pointer(surface, "pointerdown", 50, 50, 2));
    await act(async () => pointer(surface, "pointermove", 60, 60, 2));
    await act(async () => pointer(surface, "pointerup", 60, 60, 2));
    expect(container.textContent).toContain("Holding · ");
    expect(sent()).toEqual([{ type: "down", x: 640, y: 400 }]);
    await act(async () => pointer(surface, "pointerup", 170, 120, 1));
    await vi.waitFor(() => expect(sent().at(-1)).toEqual({ type: "up", x: 640, y: 400 }));
  });

  it("sends only the newest move on a slow connection and drops stale moves once released", async () => {
    const surface = await mount();
    const pending: Array<() => void> = [];
    api.sendBrowserErrandPointer.mockImplementation(
      () => new Promise((resolve) => pending.push(() => resolve({ status: "accepted" }))),
    );
    const now = vi.spyOn(Date, "now");
    let clock = 1_000;
    now.mockImplementation(() => clock);
    await act(async () => pointer(surface, "pointerdown", 20, 30));
    // The down is still in flight while the finger moves three times.
    for (const x of [60, 100, 140]) {
      clock += 200;
      await act(async () => pointer(surface, "pointermove", x, 30));
    }
    clock += 200;
    await act(async () => pointer(surface, "pointerup", 140, 30));
    // Settle each request in turn: the down, then the up. No move was worth sending after the release.
    while (pending.length > 0) await act(async () => pending.shift()!());
    await vi.waitFor(() => expect(sent().at(-1)?.type).toBe("up"));
    expect(sent().map((input) => input.type)).toEqual(["down", "up"]);
    now.mockRestore();
  });

  it("coalesces a backlog of moves into the newest one while held", async () => {
    const surface = await mount();
    const pending: Array<() => void> = [];
    api.sendBrowserErrandPointer.mockImplementation(
      () => new Promise((resolve) => pending.push(() => resolve({ status: "accepted" }))),
    );
    const now = vi.spyOn(Date, "now");
    let clock = 1_000;
    now.mockImplementation(() => clock);
    await act(async () => pointer(surface, "pointerdown", 20, 30));
    for (const x of [60, 100, 140]) {
      clock += 200;
      await act(async () => pointer(surface, "pointermove", x, 30));
    }
    await act(async () => pending.shift()!());
    await vi.waitFor(() => expect(sent()).toHaveLength(2));
    expect(sent()[1]).toEqual({ type: "move", x: 520, y: 40 });
    now.mockRestore();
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

  it("never sends a press still queued when the panel closes, but still sends its releases", async () => {
    const surface = await mount();
    let answerFirst: (() => void) | undefined;
    api.sendBrowserErrandPointer.mockImplementation(async (_id: string, input: { type: string }) => {
      if (input.type === "down" && !answerFirst) {
        return new Promise((resolve) => (answerFirst = () => resolve({ status: "accepted" })));
      }
      return { status: "accepted" };
    });
    await act(async () => pointer(surface, "pointerdown", 20, 30));
    await act(async () => pointer(surface, "pointerup", 20, 30));
    // A second press waits behind the slow first one, then the panel closes.
    await act(async () => pointer(surface, "pointerdown", 60, 30));
    await vi.waitFor(() => expect(answerFirst).toBeDefined());
    act(() => root.unmount());
    root = createRoot(container);
    await act(async () => answerFirst!());
    await vi.waitFor(() => expect(sent().map((input) => input.type)).toEqual(["down", "up", "up"]));
  });

  it("shows a failed read of the live page without announcing it, since that read repeats", async () => {
    api.fetchBrowserErrandRemoteScreen.mockReset().mockRejectedValue(new Error("The errand page could not be shown."));
    await act(async () =>
      root.render(<ChatBrowserErrandRemotePanel errandId="errand-1" onClose={onClose} onPauseEnded={onPauseEnded} />),
    );
    await vi.waitFor(() => expect(container.querySelector("p.text-status-failed:not([aria-live])")).not.toBeNull());
    expect(container.querySelector('[aria-live="polite"]')?.textContent).toBe("");
  });

  it("announces a refused press in a live region", async () => {
    const surface = await mount();
    api.sendBrowserErrandPointer.mockRejectedValueOnce(Object.assign(refused("ended"), { said: "The pause ended." }));
    await act(async () => pointer(surface, "pointerdown", 20, 30));
    await vi.waitFor(() =>
      expect(container.querySelector('[aria-live="polite"]')?.textContent).toBe("The pause ended."),
    );
  });

  it("hands the errand back and reports the pause ended", async () => {
    await mount();
    await act(async () => buttonNamed("Hand back").click());
    expect(api.handBackBrowserErrand).toHaveBeenCalledWith("errand-1", "pause-1");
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
    // Nothing was pressed on the errand's side, so nothing is held here either.
    expect(container.textContent).not.toContain("Holding");
    expect(buttonNamed("Hand back").disabled).toBe(false);
  });

  it("ends the press here when the errand's side has already let go, and never presses again on its own", async () => {
    const surface = await mount();
    api.sendBrowserErrandPointer.mockImplementation(async (_id: string, input: { type: string }) => {
      if (input.type === "move") throw refused("not_pressed");
      return { status: "accepted" };
    });
    const now = vi.spyOn(Date, "now");
    let clock = 1_000;
    now.mockImplementation(() => clock);
    await act(async () => pointer(surface, "pointerdown", 20, 30));
    clock += 200;
    await act(async () => pointer(surface, "pointermove", 60, 30));
    await vi.waitFor(() => expect(container.textContent).toContain("The errand let go of your press"));
    expect(container.textContent).not.toContain("Holding");
    expect(buttonNamed("Hand back").disabled).toBe(false);
    // The finger is still down here, but the press is over: lifting it sends nothing.
    await act(async () => pointer(surface, "pointerup", 60, 30));
    expect(sent().map((input) => input.type)).toEqual(["down", "move"]);
    now.mockRestore();
  });

  it("keeps a refused press's error when its quick release is refused too", async () => {
    const surface = await mount();
    api.sendBrowserErrandPointer.mockImplementation(async (_id: string, input: { type: string }) => {
      if (input.type === "down") throw new Error("The input could not be recorded in the audit log.");
      throw refused("not_pressed");
    });
    await act(async () => {
      pointer(surface, "pointerdown", 20, 30);
      pointer(surface, "pointerup", 20, 30);
    });
    // The press got no answer, so it is let go at once (release only), and the finger's own release follows.
    await vi.waitFor(() => expect(sent().map((input) => input.type)).toEqual(["down", "up", "up"]));
    await vi.waitFor(() => expect(container.textContent).toContain("could not be recorded in the audit log"));
    expect(container.textContent).not.toContain("You tapped the page");
  });

  it("never reads a failed release as a tap or a hold", async () => {
    const surface = await mount();
    api.sendBrowserErrandPointer.mockImplementation(async (_id: string, input: { type: string }) => {
      if (input.type === "up") throw new Error("The Gateway could not be reached.");
      return { status: "accepted" };
    });
    await act(async () => pointer(surface, "pointerdown", 20, 30));
    await act(async () => pointer(surface, "pointerup", 20, 30));
    await vi.waitFor(() => expect(container.textContent).toContain("could not be reached"));
    expect(container.textContent).not.toContain("You tapped the page");
    expect(container.textContent).not.toContain("You pressed and held");
  });

  it("never sends one press's queued move for the next press", async () => {
    const surface = await mount();
    const pending: Array<() => void> = [];
    api.sendBrowserErrandPointer.mockImplementation(
      () => new Promise((resolve) => pending.push(() => resolve({ status: "accepted" }))),
    );
    const now = vi.spyOn(Date, "now");
    let clock = 1_000;
    now.mockImplementation(() => clock);
    // Press A: its down is in flight and one move waits behind it.
    await act(async () => pointer(surface, "pointerdown", 20, 30));
    clock += 200;
    await act(async () => pointer(surface, "pointermove", 60, 30));
    await act(async () => pointer(surface, "pointerup", 60, 30));
    // Press B starts and moves before any of A's steps have gone out.
    clock += 200;
    await act(async () => pointer(surface, "pointerdown", 250, 30));
    clock += 200;
    await act(async () => pointer(surface, "pointermove", 290, 30));
    for (let i = 0; i < 10 && (pending.length > 0 || i < 2); i += 1) {
      if (pending.length > 0) await act(async () => pending.shift()!());
      else await act(async () => undefined);
    }
    await vi.waitFor(() => expect(sent()).toHaveLength(4));
    expect(sent()).toEqual([
      { type: "down", x: 40, y: 40 },
      { type: "up", x: 200, y: 40 },
      { type: "down", x: 960, y: 40 },
      { type: "move", x: 1120, y: 40 },
    ]);
    now.mockRestore();
  });

  it("closes from Close", async () => {
    await mount();
    await act(async () => buttonNamed("Close").click());
    expect(onClose).toHaveBeenCalled();
  });

  it("names each press by its own gesture and aims it at the page in the image", async () => {
    const page = await mount();
    pointer(page, "pointerdown", 90, 70);
    pointer(page, "pointerup", 90, 70);
    pointer(page, "pointerdown", 170, 120);
    pointer(page, "pointerup", 170, 120);
    await vi.waitFor(() => expect(sentWithIds()).toHaveLength(4));
    const [firstDown, firstUp, secondDown, secondUp] = sentWithIds();
    expect(firstDown).toMatchObject({ type: "down", page: 7, pause: "pause-1" });
    expect(firstDown!.gesture).toMatch(/^[0-9a-f]{24}$/);
    expect(firstUp!.gesture).toBe(firstDown!.gesture);
    expect(firstUp).not.toHaveProperty("page");
    expect(firstUp).not.toHaveProperty("pause");
    expect(secondDown!.gesture).not.toBe(firstDown!.gesture);
    expect(secondUp!.gesture).toBe(secondDown!.gesture);
  });

  it("shows the Gateway's own words for a refused press, and sends nothing more", async () => {
    const surface = await mount();
    api.sendBrowserErrandPointer.mockRejectedValue(
      Object.assign(new Error("This changed somewhere else. Refresh and try again."), {
        refusal: "page_changed",
        said: "The page changed. Look again, then press.",
      }),
    );
    await act(async () => pointer(surface, "pointerdown", 170, 120));
    await vi.waitFor(() => expect(container.textContent).toContain("The page changed. Look again, then press."));
    expect(container.textContent).not.toContain("Refresh and try again");
    expect(container.textContent).not.toContain("Holding");
    await act(async () => pointer(surface, "pointerup", 170, 120));
    expect(sent().map((input) => input.type)).toEqual(["down"]);
  });

  it("ends the press here when the page changed under it", async () => {
    api.sendBrowserErrandPointer.mockImplementation(async (_id: string, input: { type: string }) => {
      if (input.type !== "move") return { status: "accepted" };
      throw Object.assign(new Error("The page changed. Look again, then press."), { refusal: "page_changed" });
    });
    const page = await mount();
    pointer(page, "pointerdown", 90, 70);
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 60));
    pointer(page, "pointermove", 120, 90);
    await vi.waitFor(() => expect(container.textContent).toContain("The page changed. Look again, then press."));
    expect(container.textContent).not.toContain("Holding");
    pointer(page, "pointerup", 120, 90);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent().map((input) => input.type)).toEqual(["down", "move"]);
  });
  it("lets go at once, without pressing again, when a press gets no answer; a refused press sends nothing more", async () => {
    const surface = await mount();
    api.sendBrowserErrandPointer.mockImplementation(async (_id: string, input: { type: string }) => {
      if (input.type === "down") throw new Error("The Gateway could not be reached.");
      return { status: "accepted" };
    });
    await act(async () => pointer(surface, "pointerdown", 170, 120));
    await vi.waitFor(() => expect(sentWithIds().map((input) => input.type)).toEqual(["down", "up"]));
    const [down, up] = sentWithIds();
    expect(up).toEqual({ type: "up", x: 640, y: 400, gesture: down!.gesture });
    expect(container.textContent).toContain("could not be reached");
    expect(container.textContent).not.toContain("Holding");

    api.sendBrowserErrandPointer.mockReset();
    api.sendBrowserErrandPointer.mockRejectedValue(refused("already_pressed"));
    await act(async () => pointer(surface, "pointerup", 170, 120));
    await act(async () => pointer(surface, "pointerdown", 170, 120));
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent().map((input) => input.type)).toEqual(["down"]);
  });

  it("never lets an earlier press's late answer speak for the current one", async () => {
    const surface = await mount();
    const pending: Array<() => void> = [];
    api.sendBrowserErrandPointer.mockImplementation(async (_id: string, input: { type: string }) => {
      if (input.type === "up" && pending.length === 0) {
        // The first release is slow: it is answered only after the next press began.
        return new Promise((resolve) => pending.push(() => resolve({ status: "accepted", heldMs: 100 })));
      }
      return { status: "accepted" };
    });
    await act(async () => pointer(surface, "pointerdown", 20, 30));
    await act(async () => pointer(surface, "pointerup", 20, 30));
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => pointer(surface, "pointerdown", 60, 30));
    await act(async () => pending.shift()!());
    await vi.waitFor(() => expect(sent().map((input) => input.type)).toEqual(["down", "up", "down"]));
    expect(container.textContent).not.toContain("You tapped the page");
    expect(container.textContent).toContain("Holding");
    // Let go here, so this press's release does not reach the next test.
    await act(async () => pointer(surface, "pointerup", 60, 30));
    await vi.waitFor(() => expect(sent()).toHaveLength(4));
  });

  it("aims a press at the image on screen until its replacement has decoded", async () => {
    let finishDecode!: () => void;
    const decode = vi.spyOn(HTMLImageElement.prototype, "decode");
    const surface = await mount();
    decode.mockImplementation(() => new Promise<void>((resolve) => (finishDecode = resolve)));
    decode.mockClear();
    api.fetchBrowserErrandRemoteScreen.mockResolvedValue({
      image: new Blob(["png"], { type: "image/png" }),
      pause: "pause-1",
      page: 8,
    });
    // The next read (every 500 ms) brings page 8, which is still decoding.
    await vi.waitFor(() => expect(decode).toHaveBeenCalled(), { timeout: 2_000 });
    pointer(surface, "pointerdown", 90, 70);
    pointer(surface, "pointerup", 90, 70);
    await vi.waitFor(() => expect(sentWithIds()).toHaveLength(2));
    expect(sentWithIds()[0]).toMatchObject({ type: "down", page: 7 });
    await act(async () => finishDecode());
    pointer(surface, "pointerdown", 90, 70);
    await vi.waitFor(() => expect(sentWithIds()).toHaveLength(3));
    expect(sentWithIds()[2]).toMatchObject({ type: "down", page: 8 });
    pointer(surface, "pointerup", 90, 70);
    await vi.waitFor(() => expect(sentWithIds()).toHaveLength(4));
    decode.mockRestore();
  });

  it("works from the keyboard: arrow keys move the pointer and holding Space presses", async () => {
    const surface = await mount();
    expect(surface.getAttribute("role")).toBe("application");
    expect(surface.getAttribute("aria-label")).toContain("Arrow keys move the pointer");
    expect(surface.tabIndex).toBe(0);
    const key = (type: "keydown" | "keyup", keyName: string, init: KeyboardEventInit = {}) =>
      surface.dispatchEvent(new KeyboardEvent(type, { key: keyName, bubbles: true, cancelable: true, ...init }));
    await act(async () => {
      surface.focus();
      key("keydown", "ArrowRight");
      key("keydown", "ArrowDown", { shiftKey: true });
      key("keydown", " ");
    });
    expect(container.textContent).toContain("Holding");
    // A held key repeats; that is not a second press.
    await act(async () => key("keydown", " ", { repeat: true }));
    await act(async () => key("keyup", " "));
    await vi.waitFor(() => expect(sent()).toHaveLength(2));
    expect(sent()).toEqual([
      { type: "down", x: 650, y: 450 },
      { type: "up", x: 650, y: 450 },
    ]);
    expect(sentWithIds()[0]).toMatchObject({ page: 7, pause: "pause-1" });
  });
});
