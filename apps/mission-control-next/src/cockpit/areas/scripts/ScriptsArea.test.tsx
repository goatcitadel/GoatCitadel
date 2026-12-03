// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { fetchScripts } from "@goatcitadel/mission-control-shared/api/scripts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ScriptsArea } from "./ScriptsArea";

vi.mock("@goatcitadel/mission-control-shared/api/scripts", () => ({
  fetchScripts: vi.fn(),
  fetchScriptPreview: vi.fn(),
  updateScriptRetention: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeWorkspaceId: "one", activeCitadelId: "personal" }),
}));
vi.mock("../../../features/native-routes/projects/use-project-access", () => ({
  useProjectAccess: () => ({ current: () => true, identity: "access" }),
}));

let root: Root, host: HTMLDivElement, client: QueryClient;

beforeEach(() => {
  vi.mocked(fetchScripts).mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  act(() => root.unmount());
  client.clear();
  host.remove();
});

function render() {
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <ScriptsArea />
      </QueryClientProvider>,
    ),
  );
}

function apiError(status: number) {
  return new ApiRequestError(`API error ${status}`, { kind: "http", method: "GET", path: "/api/v1/scripts", status });
}

const findButton = (label: string) =>
  [...host.querySelectorAll("button")].find((button) => button.textContent === label);

it("links an initial permission error to Settings › Access without offering Refresh", async () => {
  vi.mocked(fetchScripts).mockRejectedValue(apiError(403));
  render();

  await vi.waitFor(() => expect(host.querySelector("h2")?.textContent).toBe("Scripts needs operator access"));
  const access = host.querySelector('a[href^="/settings/access"]');
  expect(access?.textContent).toBe("Open Settings › Access");
  expect(host.textContent).toContain("You don't have permission to do that.");
  expect(host.textContent).not.toContain("Refresh");
  expect(findButton("Try again")).toBeUndefined();
});

it("offers a working retry after an initial server error", async () => {
  vi.mocked(fetchScripts).mockRejectedValueOnce(apiError(500)).mockResolvedValue({ items: [], coverage: "" });
  render();

  await vi.waitFor(() => expect(host.querySelector("h2")?.textContent).toBe("Scripts unavailable"));
  expect(findButton("Try again")).toBeDefined();
  act(() => findButton("Try again")!.click());
  await vi.waitFor(() => expect(host.querySelector("h2")?.textContent).toBe("No scripts yet"));
});

it("keeps the loaded list and shows an inline note if Refresh fails", async () => {
  vi.mocked(fetchScripts)
    .mockResolvedValueOnce({
      items: [
        {
          id: "one",
          workspaceId: "one",
          title: "Example script",
          kind: "workspace",
          sourceId: "file",
          retention: "temporary",
          retentionVersion: 0,
          expiresAt: null,
        },
      ],
      coverage: "",
    })
    .mockRejectedValueOnce(apiError(500));
  render();

  await vi.waitFor(() => expect(host.textContent).toContain("Example script"));
  act(() => findButton("Refresh")!.click());
  await vi.waitFor(() =>
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Showing the last loaded list."),
  );
  expect(host.textContent).toContain("Example script");
  expect(host.textContent).not.toContain("Scripts unavailable");
});
