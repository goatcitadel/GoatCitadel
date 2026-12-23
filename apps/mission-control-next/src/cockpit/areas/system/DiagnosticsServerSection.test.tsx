// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DiagnosticsServerSection } from "./DiagnosticsServerSection";
import { runtimeData } from "./runtime-page.test-data";

const fixture = vi.hoisted(() => ({ identity: "owner-a" }));
const snapshot = vi.hoisted(() => ({ value: null as unknown, reload: vi.fn(), runDaemonAction: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/hooks/use-current-access", () => ({
  useProjectAccess: () => ({ identity: fixture.identity }),
}));
vi.mock("@goatcitadel/mission-control-shared/hooks/useOpsRuntimeSnapshot", () => ({
  useOpsRuntimeSnapshot: () => snapshot.value,
}));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({ useUiPreferences: () => ({}) }));
vi.mock("../../ui/Dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null,
}));

let host: HTMLDivElement, root: Root;
const ready = (failed: Parameters<typeof runtimeData>[1] = []) => {
  snapshot.value = { ...snapshot, data: runtimeData({}, failed), error: null, notice: null, daemonBusy: null };
};
const render = (refreshes = 0) =>
  act(async () =>
    root.render(<DiagnosticsServerSection workspaceId="ws-1" citadelId="personal" refreshes={refreshes} />),
  );
beforeEach(() => {
  vi.clearAllMocks();
  fixture.identity = "owner-a";
  ready();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it("never reads a failed server as running", async () => {
  ready(["daemon", "health"]);
  await render();
  expect(host.textContent).toContain("Unknown");
  expect(host.textContent).not.toContain("Running");
  expect(host.textContent).toContain("Server process is unavailable: down");
  expect(host.textContent).toContain("Health summary is unavailable: down");
});

it("says when what it shows is old", async () => {
  await render();
  expect(host.textContent).not.toContain("Data stale");
  snapshot.value = { ...(snapshot.value as object), isStale: true, lastFetchedAt: Date.now() - 120_000 };
  await render();
  expect(host.textContent).toContain("Data stale");
  expect(host.textContent).toContain("Last read");
});

it("closes an open stop confirmation without stopping when access changes", async () => {
  await render();
  const stop = [...host.querySelectorAll("button")].find((node) => node.textContent === "Stop server")!;
  await act(async () => stop.click());
  expect(host.querySelector('[role="dialog"]')).not.toBeNull();
  fixture.identity = "owner-b";
  await render();
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(snapshot.runDaemonAction).not.toHaveBeenCalled();
});

it("reads the server again when the page is refreshed, not when it mounts", async () => {
  await render(3);
  expect(snapshot.reload).not.toHaveBeenCalled();
  await render(4);
  expect(snapshot.reload).toHaveBeenCalledOnce();
});

it("keeps the linked region in place while it loads", async () => {
  snapshot.value = { ...snapshot, data: null, error: null };
  await render();
  expect(host.querySelector("#runtime-server")?.textContent).toContain("Loading server details");
});
