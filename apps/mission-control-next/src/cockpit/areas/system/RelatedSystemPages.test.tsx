// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LIST_LIMIT } from "./browser-sessions-model";
import { RelatedSystemPages } from "./RelatedSystemPages";
import type { SystemTab } from "./system-views";

const api = vi.hoisted(() => ({
  fetchRuntimeRepairs: vi.fn(),
  fetchOpsSavedBoards: vi.fn(),
  fetchSessions: vi.fn(),
  fetchBrowserSessions: vi.fn(),
  fetchOpsQualitySnapshot: vi.fn(),
  fetchRemoteWorkerRegistry: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/api/runtime-repairs", () => api);
vi.mock("@goatcitadel/mission-control-shared/api/ops-saved-boards", () => api);
vi.mock("@goatcitadel/mission-control-shared/api/sessions", () => api);
vi.mock("@goatcitadel/mission-control-shared/api/browser-sessions", () => api);
vi.mock("@goatcitadel/mission-control-shared/api/ops-quality", () => api);
vi.mock("@goatcitadel/mission-control-shared/api/remote-workers", () => api);
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({ useUiPreferences: () => ({}) }));

let host: HTMLDivElement, root: Root, client: QueryClient;
beforeEach(() => {
  vi.resetAllMocks();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  client.clear();
});
const render = (tab: SystemTab, states?: Record<string, string>) =>
  act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <RelatedSystemPages tab={tab} workspaceId="ws-1" states={states} />
      </QueryClientProvider>,
    ),
  );
const row = (name: string) => [...host.querySelectorAll("li")].find((item) => item.textContent?.startsWith(name))!;

it("lists Health's pages with a live state each", async () => {
  api.fetchRuntimeRepairs.mockResolvedValue({ ready: true, detectors: [], open: [], recentlyCleared: [] });
  api.fetchOpsSavedBoards.mockResolvedValue({ items: [{}, {}] });
  await render("health", { runtime: "Not set up" });
  expect(host.querySelector("h2")?.textContent).toBe("Related pages");
  expect([...host.querySelectorAll("li a")].map((link) => new URL((link as HTMLAnchorElement).href).pathname)).toEqual([
    "/system/runtime",
    "/system/repairs",
    "/system/dashboards",
  ]);
  expect(row("Runtime").textContent).toContain("Not set up");
  await vi.waitFor(() => expect(row("Dashboards").textContent).toContain("2 saved"));
  // Every check is missing from this answer, so it cannot say there is nothing to repair.
  expect(row("Repairs").textContent).toContain("Some checks incomplete");
});

it("reads an unanswered source as Unknown, never as none", async () => {
  api.fetchSessions.mockRejectedValue(new Error("offline"));
  api.fetchBrowserSessions.mockResolvedValue([]);
  await render("activity");
  await vi.waitFor(() => expect(row("Sessions").textContent).toContain("Unknown"));
  await vi.waitFor(() => expect(row("Browser sessions").textContent).toContain("None active"));
});

it("lists Diagnostics' pages", async () => {
  api.fetchOpsQualitySnapshot.mockResolvedValue({ metrics: { evalRunCount: 1 }, evalProof: { state: "available" } });
  api.fetchRemoteWorkerRegistry.mockResolvedValue({ items: [] });
  await render("diagnostics");
  await vi.waitFor(() => expect(row("Quality").textContent).toContain("1 saved result"));
  await vi.waitFor(() => expect(row("Workers").textContent).toContain("None yet"));
});

it("says a full answer is a lower bound", async () => {
  api.fetchOpsQualitySnapshot.mockResolvedValue({ metrics: { evalRunCount: 25 }, evalProof: { state: "available" } });
  api.fetchRemoteWorkerRegistry.mockResolvedValue({ items: [] });
  await render("diagnostics");
  await vi.waitFor(() => expect(row("Quality").textContent).toContain("At least 25 saved results"));
  api.fetchSessions.mockResolvedValue({ items: [] });
  api.fetchBrowserSessions.mockResolvedValue(Array.from({ length: LIST_LIMIT }, () => ({ workspaceId: "ws-1" })));
  await render("activity");
  await vi.waitFor(() => expect(row("Browser sessions").textContent).toContain(`At least ${LIST_LIMIT} active`));
});

it("does not read a failed results read as none", async () => {
  api.fetchOpsQualitySnapshot.mockResolvedValue({
    metrics: { evalRunCount: 0 },
    evalProof: { state: "unknown", error: "down" },
  });
  api.fetchRemoteWorkerRegistry.mockResolvedValue({ items: [] });
  await render("diagnostics");
  await vi.waitFor(() => expect(row("Quality").textContent).toContain("Unknown"));
});

it("reads the states again while the page stays open", async () => {
  vi.useFakeTimers();
  try {
    api.fetchRuntimeRepairs.mockResolvedValue({ ready: true, detectors: [], open: [], recentlyCleared: [] });
    api.fetchOpsSavedBoards.mockResolvedValueOnce({ items: [] }).mockResolvedValue({ items: [{}] });
    await render("health", { runtime: "Not set up" });
    await act(async () => vi.advanceTimersByTimeAsync(10));
    expect(row("Dashboards").textContent).toContain("None yet");
    await act(async () => vi.advanceTimersByTimeAsync(60_100));
    expect(row("Dashboards").textContent).toContain("1 saved");
  } finally {
    vi.useRealTimers();
  }
});

it("does not pass one page of workers off as all of them", async () => {
  api.fetchOpsQualitySnapshot.mockResolvedValue({ metrics: { evalRunCount: 0 } });
  api.fetchRemoteWorkerRegistry.mockResolvedValue({ items: [{}, {}], nextCursor: "more" });
  await render("diagnostics");
  await vi.waitFor(() => expect(row("Workers").textContent).toContain("At least 2 saved"));
});

it("renders nothing for a tab that owns no other page", async () => {
  await render("spend");
  expect(host.textContent).toBe("");
});
