// @vitest-environment happy-dom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SheetDrawerRuntime } from "./SheetDrawerRuntime";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.unmock("vaul");
let root: Root, host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  if (!window.matchMedia) {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      onchange: null,
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
  }
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

async function renderSheet({ side, title = "Filters" }: { side: boolean; title?: string }) {
  await act(async () => {
    root.render(
      <SheetDrawerRuntime
        open
        onOpenChange={() => undefined}
        onOpenAutoFocus={undefined}
        onCloseAutoFocus={undefined}
        sdkClose={createRef<HTMLButtonElement>()}
        closeLabel="Close"
        title={title}
        side={side}
      >
        <p>Body</p>
      </SheetDrawerRuntime>,
    );
  });
}

it("keeps the title and close button outside the scrolling body (U-GL-029)", async () => {
  await renderSheet({ side: false, title: "Filters" });
  const header = document.querySelector("[data-sheet-header]")!;
  expect(header.textContent).toContain("Filters");
  expect(header.querySelector('button[aria-label="Close"]')).not.toBeNull();
  expect(document.querySelector(".cockpit-sheet-scroll [data-sheet-header]")).toBeNull();
  expect(document.querySelector(".cockpit-sheet-scroll")?.textContent).toContain("Body");
});

it("keeps the header outside the scroller on a side sheet too", async () => {
  await renderSheet({ side: true, title: "Filters" });
  const header = document.querySelector("[data-sheet-header]")!;
  expect(header.textContent).toContain("Filters");
  expect(header.parentElement?.querySelector(":scope > .overflow-y-auto")?.textContent).toContain("Body");
});

it.each([true, false])("moves keyboard focus into the sheet on every open (side %s)", async (side) => {
  const trigger = document.createElement("button");
  document.body.append(trigger);
  for (let open = 0; open < 2; open++) {
    trigger.focus();
    await renderSheet({ side });
    expect(document.activeElement).toBe(document.querySelector('[data-sheet-header] button[aria-label="Close"]'));
    await act(async () => root.render(<></>));
  }
});

it("uses the drawer close path for the visible back button on full-screen details", async () => {
  const onOpenChange = vi.fn();
  const close = createRef<HTMLButtonElement>();
  await act(async () => {
    root.render(
      <SheetDrawerRuntime
        open
        backNavigation
        onOpenChange={onOpenChange}
        onOpenAutoFocus={undefined}
        onCloseAutoFocus={undefined}
        sdkClose={close}
        closeLabel="Back to chat"
        title="Current work"
        side={false}
      >
        <p>Progress</p>
      </SheetDrawerRuntime>,
    );
  });
  expect(document.querySelectorAll("[data-sheet-header] button")).toHaveLength(1);
  expect(close.current?.textContent).toBe("Back to chat");
  expect(document.activeElement).toBe(close.current);
  await act(async () => close.current!.click());
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

it("draws a drag handle on the bottom sheet only", async () => {
  await renderSheet({ side: false });
  expect(document.querySelector("[data-vaul-handle]")).not.toBeNull();
  await act(async () => root.render(<></>));
  await renderSheet({ side: true });
  expect(document.querySelector("[data-vaul-handle]")).toBeNull();
});

it("does not close the sheet when its drag handle is tapped", async () => {
  const onOpenChange = vi.fn();
  await act(async () => {
    root.render(
      <SheetDrawerRuntime
        open
        onOpenChange={onOpenChange}
        onOpenAutoFocus={undefined}
        onCloseAutoFocus={undefined}
        sdkClose={createRef<HTMLButtonElement>()}
        closeLabel="Close"
        title="Filters"
        side={false}
      >
        <p>Body</p>
      </SheetDrawerRuntime>,
    );
  });
  await act(async () => document.querySelector<HTMLElement>("[data-vaul-handle]")!.click());
  await act(async () => new Promise((done) => setTimeout(done, 400)));
  expect(onOpenChange).not.toHaveBeenCalled();
});

it("lets clicks through the backdrop and panel while they animate closed, so the next click after Escape lands", async () => {
  await renderSheet({ side: true });
  const overlay = document.querySelector(".bg-scrim") as HTMLElement;
  const panel = document.querySelector('[role="dialog"]') as HTMLElement;
  expect(overlay.className).toContain("data-[state=closed]:pointer-events-none!");
  expect(panel.className).toContain("data-[state=closed]:pointer-events-none!");
});
