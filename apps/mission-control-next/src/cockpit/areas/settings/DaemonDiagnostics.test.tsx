// @vitest-environment happy-dom
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DaemonDiagnostics } from "./DaemonDiagnostics";
const api = vi.hoisted(() => ({ fetchDaemonStatus: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => api);
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({ useUiPreferences: () => ({}) }));
let renderer: ReactTestRenderer, client: QueryClient;
beforeEach(() => {
  vi.resetAllMocks();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(async () => {
  await act(async () => renderer.unmount());
  client.clear();
});
async function mount() {
  await act(async () => {
    renderer = create(
      <QueryClientProvider client={client}>
        <DaemonDiagnostics />
      </QueryClientProvider>,
    );
  });
}
it("says whether the server runs and leaves its details to System › Diagnostics", async () => {
  api.fetchDaemonStatus.mockResolvedValue({
    running: true,
    state: "running",
    uptimeSeconds: 3600,
    pid: 123,
    host: "fixture-host",
    diagnostics: [{ id: "ownership", title: "Current process", severity: "pass", detail: "Reported by the Gateway" }],
  });
  await mount();
  await vi.waitFor(() => expect(JSON.stringify(renderer.toJSON())).toContain("Running"));
  const text = JSON.stringify(renderer.toJSON());
  expect(text).not.toContain("Current process");
  expect(text).not.toContain("fixture-host");
  expect(renderer.root.findByType("h3").children.join("")).toBe("GoatCitadel process");
  expect(renderer.root.findAllByType("button").map((item) => item.children.join(""))).toEqual([
    "Refresh process status",
  ]);
  const link = renderer.root.findAllByType("a").find((item) => item.children.includes("System › Diagnostics"))!;
  const target = new URL(link.props.href, "http://cockpit.invalid");
  expect(target.pathname + target.hash).toBe("/system/diagnostics#runtime-server");
});
it("shows unavailable evidence when the canonical read fails", async () => {
  api.fetchDaemonStatus.mockRejectedValue(Error("offline"));
  await mount();
  await vi.waitFor(() => expect(renderer.root.findAllByProps({ role: "alert" })).toHaveLength(1));
  expect(JSON.stringify(renderer.toJSON())).not.toContain("fixture-host");
});
