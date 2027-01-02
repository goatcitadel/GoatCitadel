// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UiPreferencesProvider } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { Popover, PopoverContent, PopoverTrigger } from "./Popover";
// Loaded up front so the first opening never waits on a cold module import.
import "./PopoverRuntime";

let host: HTMLDivElement, root: Root;
const trigger = () => host.querySelector<HTMLButtonElement>("#panel-trigger")!;
const panel = () => document.querySelector<HTMLElement>('[role="dialog"]');

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

async function escape() {
  await act(async () => {
    panel()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
}

it("keeps focus in a reopened panel when the previous close returns focus late", async () => {
  const changes = vi.fn();
  await act(async () =>
    root.render(
      <UiPreferencesProvider>
        <Popover onOpenChange={changes}>
          <PopoverTrigger id="panel-trigger">Options</PopoverTrigger>
          <PopoverContent aria-label="Options">
            <button type="button">Action</button>
          </PopoverContent>
        </Popover>
      </UiPreferencesProvider>,
    ),
  );
  await act(async () => trigger().click());
  await vi.waitFor(() => expect(panel()).not.toBeNull());
  // The SDK returns focus in a zero-delay timer after a panel unmounts. Hold that timer
  // so the next click always lands first, as it can when the page is busy.
  const late: (() => void)[] = [];
  const schedule = globalThis.setTimeout;
  const timers = vi
    .spyOn(globalThis, "setTimeout")
    .mockImplementation(((callback: () => void, delay?: number, ...args: unknown[]) =>
      delay === 0 ? late.push(callback) : schedule(callback, delay, ...args)) as unknown as typeof setTimeout);
  await escape();
  timers.mockRestore();
  expect(panel()).toBeNull();
  expect(late).not.toHaveLength(0);
  changes.mockClear();
  await act(async () => trigger().click());
  const reopened = panel()!;
  expect(reopened.contains(document.activeElement)).toBe(true);
  await act(async () => late.forEach((run) => run()));
  expect(panel()).toBe(reopened);
  expect(reopened.contains(document.activeElement)).toBe(true);
  expect(changes.mock.calls).toEqual([[true]]);
  await escape();
  expect(panel()).toBeNull();
  await vi.waitFor(() => expect(document.activeElement).toBe(trigger()));
});
