// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { deferSheet } from "./DeferredSheet";
import { useSheetTrigger } from "./use-sheet-trigger";
import type { SheetProps } from "./sheet-owner-types";

const history = vi.hoisted(() => ({ register: vi.fn(), cleanup: vi.fn() }));
vi.mock("../app/cockpit-back-guard", () => ({
  registerCockpitSheetBack: (close: () => void) => {
    history.register(close);
    return history.cleanup;
  },
}));
afterEach(() => vi.clearAllMocks());

function Loaded({ open, onOpenChange }: Pick<SheetProps, "open" | "onOpenChange">) {
  const { trigger } = useSheetTrigger(open, onOpenChange, undefined);
  return <p>{open ? `Opened by ${trigger.current?.textContent}` : "Exiting"}</p>;
}

async function render(load: () => Promise<typeof Loaded>) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const Sheet = deferSheet(load);
  function App() {
    const [open, change] = useState(false);
    return (
      <>
        <button type="button" onClick={() => change(true)}>
          Open
        </button>
        <Sheet title="Conversations" navigation open={open} onOpenChange={change} />
      </>
    );
  }
  await act(async () => root.render(<App />));
  const opener = host.querySelector("button")!;
  opener.focus();
  return {
    host,
    opener,
    open: () => act(async () => opener.click()),
    close: () => document.querySelector<HTMLButtonElement>('button[aria-label="Close sheet"]')!,
    dispose() {
      act(() => root.unmount());
      host.remove();
    },
  };
}

it("keeps one Back entry and the original opener through loading, then retains the exiting sheet", async () => {
  let ready!: (component: typeof Loaded) => void;
  const load = vi.fn(() => new Promise<typeof Loaded>((resolve) => (ready = resolve)));
  const view = await render(load);
  try {
    expect(load).not.toHaveBeenCalled();
    await view.open();
    expect(view.close()).toBeTruthy();
    await act(async () => ready(Loaded));
    expect(view.host.textContent).toContain("Opened by Open");
    expect(history.register).toHaveBeenCalledOnce();
    await act(async () => history.register.mock.calls[0]![0]());
    expect(view.host.textContent).toContain("Exiting");
    expect(history.cleanup).toHaveBeenCalledOnce();
  } finally {
    view.dispose();
  }
});

it("honors a pending Close press across module arrival and can retry a load failure", async () => {
  let ready!: (component: typeof Loaded) => void;
  const load = vi.fn(() => new Promise<typeof Loaded>((resolve) => (ready = resolve)));
  load.mockRejectedValueOnce(new Error("Offline"));
  const view = await render(load);
  try {
    await view.open();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("could not load");
    await act(async () => view.close().click());
    await view.open();
    const button = view.close();
    button.focus();
    await act(async () => {
      button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    await act(async () => ready(Loaded));
    expect(view.close()).toBe(button);
    await act(async () => {
      button.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
      button.click();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(view.host.textContent).not.toContain("Opened by");
    expect(document.activeElement).toBe(view.opener);
    expect(history.cleanup).toHaveBeenCalledTimes(2);
  } finally {
    view.dispose();
  }
});
