// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  publishEventStreamStatus,
  resetEventStreamStatus,
} from "@goatcitadel/mission-control-shared/state/event-stream-status-store";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PageRefresh } from "./PageRefresh";

let root: Root;
let host: HTMLDivElement;
const onRefresh = vi.fn();
const button = () => host.querySelector("button");
const show = (live: boolean, busy = false) =>
  act(async () => root.render(<PageRefresh live={live} busy={busy} onRefresh={onRefresh} />));
const stream = (state: "connecting" | "open" | "retrying" | "error" | "closed", reconnectAttempts = 0) =>
  act(async () => publishEventStreamStatus({ state, reconnectAttempts }));

beforeEach(() => {
  vi.useFakeTimers();
  onRefresh.mockClear();
  resetEventStreamStatus();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  resetEventStreamStatus();
  vi.useRealTimers();
});

it("is hidden on a live page while live updates are on", async () => {
  await stream("open");
  await show(true);
  expect(button()).toBeNull();
});

it("shows on a live page once live updates are lost, and goes when they return", async () => {
  await stream("open");
  await show(true);
  await stream("error");
  expect(button()?.textContent?.trim()).toBe("Refresh");
  await act(async () => button()!.click());
  expect(onRefresh).toHaveBeenCalledOnce();
  // A reconnect attempt is not a connection: the button must not blink on every try.
  await stream("connecting", 2);
  expect(button()).not.toBeNull();
  await stream("open");
  expect(button()).toBeNull();
});

it("always shows on a page that does not update itself", async () => {
  await stream("open");
  await show(false);
  expect(button()?.textContent?.trim()).toBe("Refresh");
});

it("waits for the first connection before saying updates are missing", async () => {
  await show(true);
  await stream("connecting");
  expect(button()).toBeNull();
  await act(async () => vi.advanceTimersByTime(5_000));
  expect(button()).not.toBeNull();
});

it("stays while it has keyboard focus, so reconnecting never drops the operator's place", async () => {
  await stream("error");
  await show(true);
  await act(async () => button()!.focus());
  await stream("open");
  expect(document.activeElement).toBe(button());
  await act(async () => button()!.blur());
  expect(button()).toBeNull();
});

it("says it is busy and ignores another press while refreshing", async () => {
  await stream("open");
  await show(false, true);
  expect(button()?.getAttribute("aria-busy")).toBe("true");
  await act(async () => button()!.click());
  expect(onRefresh).not.toHaveBeenCalled();
});
