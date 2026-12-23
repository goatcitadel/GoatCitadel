// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { fetchScriptPreview, fetchScripts } from "@goatcitadel/mission-control-shared/api/scripts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ScriptsArea } from "./ScriptsArea";

vi.mock("@goatcitadel/mission-control-shared/api/scripts", () => ({
  fetchScripts: vi.fn(),
  fetchScriptPreview: vi.fn(),
  updateScriptRetention: vi.fn(),
}));
const settings = vi.hoisted(() => ({ fetchSettings: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => settings);
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeWorkspaceId: "one", activeCitadelId: "personal" }),
}));
vi.mock("../../../features/native-routes/projects/use-project-access", () => ({
  useProjectAccess: () => {
    const identity = accessIdentity;
    return { current: () => identity === accessIdentity, identity };
  },
}));

let root: Root, host: HTMLDivElement, client: QueryClient;
let accessIdentity: string;

beforeEach(() => {
  accessIdentity = "access";
  settings.fetchSettings.mockReset().mockResolvedValue({ auth: { mode: "token" } });
  vi.mocked(fetchScripts).mockReset();
  vi.mocked(fetchScriptPreview).mockReset();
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

it("discards an in-flight preview when operator access changes", async () => {
  vi.mocked(fetchScripts).mockResolvedValue({
    items: [
      {
        id: "one",
        workspaceId: "one",
        title: "Example script",
        kind: "workspace",
        sourceId: "file",
        path: "scripts/example.ts",
        retention: "temporary",
        retentionVersion: 0,
        expiresAt: null,
      },
    ],
    coverage: "",
  });
  let resolveOldPreview!: (value: { content: string }) => void;
  const oldPreview = new Promise<{ content: string }>((resolve) => {
    resolveOldPreview = resolve;
  });
  vi.mocked(fetchScriptPreview)
    .mockReturnValueOnce(oldPreview)
    .mockResolvedValueOnce({ content: "Current authorized preview" });
  render();
  await vi.waitFor(() => expect(findButton("Preview")).toBeDefined());
  act(() => findButton("Preview")!.click());
  await vi.waitFor(() => expect(fetchScriptPreview).toHaveBeenCalledOnce());

  accessIdentity = "new-access";
  await act(async () => resolveOldPreview({ content: "Previous access preview" }));
  await vi.waitFor(() => expect(document.body.textContent).toContain("Workspace access changed."));
  expect(document.body.textContent).not.toContain("Previous access preview");

  render();
  await vi.waitFor(() => expect(findButton("Preview")).toBeDefined());
  act(() => findButton("Preview")!.click());
  await vi.waitFor(() => expect(document.body.textContent).toContain("Current authorized preview"));
  expect(document.body.textContent).not.toContain("Previous access preview");
});

function denyInventoryRefresh(status: number) {
  vi.mocked(fetchScripts)
    .mockResolvedValueOnce({
      items: [
        {
          id: "one",
          workspaceId: "one",
          title: "Protected script",
          kind: "workspace",
          path: "scripts/private.ts",
          sourceId: "file",
          retention: "temporary",
          retentionVersion: 0,
          expiresAt: null,
        },
      ],
      coverage: "Protected coverage",
    })
    .mockRejectedValueOnce(apiError(status));
}

it("closes the preview and withdraws retention controls when inventory access is denied", async () => {
  denyInventoryRefresh(403);
  vi.mocked(fetchScriptPreview).mockResolvedValueOnce({ content: "Protected content" });
  render();
  await vi.waitFor(() => expect(findButton("Preview")).toBeDefined());
  act(() => findButton("Preview")!.click());
  await vi.waitFor(() => expect(document.body.textContent).toContain("Protected content"));
  await act(async () => client.invalidateQueries({ queryKey: ["scripts"] }));
  await vi.waitFor(() => expect(host.textContent).toContain("Scripts needs operator access"));
  expect(document.body.textContent).not.toContain("Protected");
  expect(findButton("Mark permanent")).toBeUndefined();
});

it("links an initial permission error to Settings › Access without offering Refresh", async () => {
  vi.mocked(fetchScripts).mockRejectedValue(apiError(403));
  render();

  await vi.waitFor(() => expect(host.querySelector("h2")?.textContent).toBe("Scripts needs operator access"));
  const access = host.querySelector('a[href^="/settings/access"]');
  expect(access?.textContent).toBe("Open Settings › Access");
  expect(host.textContent).toContain("Open GoatCitadel on the computer that runs it");
  expect(host.textContent).not.toContain("Refresh");
  expect(findButton("Try again")).toBeUndefined();
});

it("says to turn sign-in on when it is off, without the raw refusal", async () => {
  settings.fetchSettings.mockResolvedValue({ auth: { mode: "none" } });
  vi.mocked(fetchScripts).mockRejectedValue(apiError(403));
  render();
  await vi.waitFor(() => expect(host.querySelector("h2")?.textContent).toBe("Scripts needs sign-in"));
  expect(host.querySelector('a[href^="/settings/access"]')?.textContent).toBe("Open Settings › Access");
  expect(host.textContent).not.toMatch(/403|permission/);
  // The way back to the other kinds stays.
  expect(host.querySelector("select")?.value).toBe("scripts");
});

it("names neither reason when the sign-in settings cannot be read, and retries them", async () => {
  settings.fetchSettings.mockRejectedValueOnce(apiError(500)).mockResolvedValue({ auth: { mode: "none" } });
  vi.mocked(fetchScripts).mockRejectedValue(apiError(403));
  render();
  await vi.waitFor(() => expect(host.querySelector("h2")?.textContent).toBe("Scripts can't be shown"));
  act(() => findButton("Try again")!.click());
  await vi.waitFor(() => expect(host.querySelector("h2")?.textContent).toBe("Scripts needs sign-in"));
});

it("offers a working retry after an initial server error", async () => {
  vi.mocked(fetchScripts).mockRejectedValueOnce(apiError(500)).mockResolvedValue({ items: [], coverage: "" });
  render();

  await vi.waitFor(() => expect(host.querySelector("h2")?.textContent).toBe("Scripts unavailable"));
  expect(findButton("Try again")).toBeDefined();
  act(() => findButton("Try again")!.click());
  await vi.waitFor(() => expect(host.querySelector("h2")?.textContent).toBe("No scripts yet"));
  expect(host.querySelector('a[href^="/chat"]')?.textContent).toBe("Open Chat");
  expect(host.textContent).not.toContain("Temporary items");
  expect(host.querySelectorAll("select")).toHaveLength(1);
});

it("clears the script search and both filters without reloading", async () => {
  vi.mocked(fetchScripts).mockResolvedValue({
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
  });
  render();
  await vi.waitFor(() => expect(host.textContent).toContain("Example script"));
  const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
  const selects = [...host.querySelectorAll<HTMLSelectElement>("select[aria-label]")];
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "absent");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    for (const select of selects) {
      select.selectedIndex = 1;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }
  });
  expect(host.textContent).toContain("No matching scripts");
  act(() => findButton("Clear filters")!.click());
  expect(host.textContent).toContain("Example script");
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe("");
  expect(selects.map((select) => select.value)).toEqual(["all", "all"]);
  expect(fetchScripts).toHaveBeenCalledOnce();
});

it.each([401, 403])("withholds cached scripts and filters after Refresh returns HTTP %i", async (status) => {
  denyInventoryRefresh(status);
  render();
  await vi.waitFor(() => expect(host.textContent).toContain("Protected script"));
  const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "absent");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(findButton("Clear filters")).toBeDefined();
  act(() => findButton("Refresh")!.click());
  await vi.waitFor(() => expect(host.textContent).toMatch(/operator access|credentials/));
  expect(host.textContent).not.toMatch(/Showing the last loaded list|Protected|Clear filters|No matching scripts/);
  expect(host.querySelector('input[type="search"]')).toBeNull();
  if (status === 403) expect(host.querySelector('a[href^="/settings/access"]')).not.toBeNull();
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

it("offers preview for readable script references and keeps links to the original owners", async () => {
  const common = { workspaceId: "one", retention: "permanent", retentionVersion: 0, expiresAt: null } as const;
  vi.mocked(fetchScripts).mockResolvedValue({
    items: [
      {
        ...common,
        id: "unlinked",
        kind: "managed",
        sourceId: "unlinked",
        title: "Managed file without a conversation",
        path: "scripts/unlinked.ts",
        projectId: "project",
        revision: "current",
      },
      {
        ...common,
        id: "external",
        kind: "workspace",
        sourceId: "external",
        title: "File outside the preview root",
        sessionId: "source",
      },
      {
        ...common,
        id: "linked",
        kind: "managed",
        sourceId: "linked",
        title: "Managed file with a conversation",
        path: "scripts/linked.ts",
        projectId: "project",
        revision: "current",
        sessionId: "source",
      },
      {
        ...common,
        id: "generated",
        kind: "generated",
        sourceId: "generated",
        title: "Saved Chat script",
        sessionId: "source",
      },
    ],
    coverage: "",
  });
  render();
  await vi.waitFor(() => expect(host.textContent).toContain("Saved Chat script"));

  const row = (title: string) =>
    [...host.querySelectorAll("h2")].find((heading) => heading.textContent === title)?.closest("li");
  const preview = (title: string) =>
    [...(row(title)?.querySelectorAll("button") ?? [])].find((button) => button.textContent === "Preview");

  expect(row("Managed file without a conversation")?.querySelector("a")?.textContent).toBe("Open project");
  expect(row("File outside the preview root")?.querySelector("a")?.textContent).toBe("Open source conversation");
  expect(preview("Managed file without a conversation")).toBeUndefined();
  expect(preview("File outside the preview root")).toBeUndefined();
  expect(preview("Managed file with a conversation")).toBeDefined();
  expect(preview("Saved Chat script")).toBeDefined();
});
