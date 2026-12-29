// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatConversationFilters } from "./ChatConversationFilters";

let root: Root;
let container: HTMLDivElement;
const rail = () => ({
  availableFolders: [{ folderId: "folder-a", name: "Folder A", count: 2 }],
  selectedFolderId: "folder-a",
  onSelectFolderId: vi.fn(),
  selectedProjectId: "project-a",
  onSelectProjectId: vi.fn(),
  historyView: "active" as "active" | "archived",
  onHistoryViewChange: vi.fn(),
  search: "retained query",
  onSearchChange: vi.fn(),
});
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.reject(new Error("No network in filter tests"))),
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const filterButton = () => container.querySelector<HTMLButtonElement>('button[aria-label^="Filter"]')!;
const panel = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Filter conversations"]');
async function openFilter() {
  await act(async () => filterButton().click());
  await act(async () => vi.dynamicImportSettled());
  return vi.waitFor(() => {
    expect(panel()).not.toBeNull();
    return panel()!;
  });
}
const choice = (group: string, label: string) =>
  [...panel()!.querySelectorAll<HTMLButtonElement>(`[role="group"][aria-label="${group}"] button`)].find(
    (button) => button.querySelector("span")?.textContent === label,
  )!;

describe("shared cockpit conversation filters", () => {
  // The panel loads on first use; loading it here keeps a busy machine from timing out the first test.
  beforeAll(async () => void (await import("../../ui/PopoverRuntime")));

  it("focuses the first filter on open and restores its trigger on Escape", async () => {
    await act(async () => root.render(<ChatConversationFilters rail={rail()} />));
    filterButton().focus();
    await openFilter();
    await vi.waitFor(() => expect(document.activeElement).toBe(choice("Show", "Recent")));
    await act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    await vi.waitFor(() => expect(panel()).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(filterButton()));
  });

  it("uses the exact view, project and folder owner callbacks and keeps the panel open", async () => {
    const owner = rail();
    await act(async () =>
      root.render(
        <ChatConversationFilters
          rail={owner}
          projectOptions={[
            { value: "project-a", label: "Project A" },
            { value: "project-b", label: "Project B" },
          ]}
        />,
      ),
    );
    await openFilter();
    expect(choice("Project", "Project A").getAttribute("aria-pressed")).toBe("true");
    await act(async () => choice("Project", "Project B").click());
    expect(owner.onSelectProjectId).toHaveBeenCalledExactlyOnceWith("project-b");
    expect(owner.onSelectFolderId).not.toHaveBeenCalled();
    await act(async () => choice("Folder", "All folders").click());
    expect(owner.onSelectFolderId).toHaveBeenCalledExactlyOnceWith("all");
    await act(async () => choice("Show", "Archived").click());
    expect(owner.onHistoryViewChange).toHaveBeenCalledExactlyOnceWith("archived");
    expect(panel()).not.toBeNull();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("names what is filtering the list, and Clear resets only what is on", async () => {
    const owner = { ...rail(), selectedProjectId: "none", historyView: "archived" as const };
    await act(async () => root.render(<ChatConversationFilters rail={owner} />));
    expect(filterButton().getAttribute("aria-label")).toBe("Filter, on: No project, Folder A, Archived");
    expect(container.textContent).toContain("Showing No project, Folder A, Archived");
    const clear = container.querySelector<HTMLButtonElement>('button[aria-label="Clear filters"]')!;
    await act(async () => clear.click());
    expect(owner.onSelectProjectId).toHaveBeenCalledExactlyOnceWith("all");
    expect(owner.onSelectFolderId).toHaveBeenCalledExactlyOnceWith("all");
    expect(owner.onHistoryViewChange).toHaveBeenCalledExactlyOnceWith("active");
    expect(document.activeElement).toBe(filterButton());
    // The search is its own visible field, so clearing the filters leaves it.
    expect(owner.onSearchChange).not.toHaveBeenCalled();
    const unfiltered = { ...rail(), selectedProjectId: "all", selectedFolderId: "all" };
    await act(async () => root.render(<ChatConversationFilters rail={unfiltered} />));
    expect(filterButton().getAttribute("aria-label")).toBe("Filter");
    expect(container.textContent).not.toContain("Showing");
  });

  it("retains missing project/folder filters visibly until the operator clears them", async () => {
    const owner = { ...rail(), availableFolders: [] };
    await act(async () => root.render(<ChatConversationFilters rail={owner} />));
    expect(container.textContent).toContain("Current project · unavailable in this catalog");
    expect(container.querySelector("input")?.value).toBe("retained query");
    await openFilter();
    expect(choice("Project", "Current project · unavailable in this catalog").getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(panel()!.textContent).toContain("The selected folder has no conversations in these results");
    expect(owner.onSelectProjectId).not.toHaveBeenCalled();
    expect(owner.onSelectFolderId).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("leaves folders out when there are none", async () => {
    await act(async () =>
      root.render(<ChatConversationFilters rail={{ ...rail(), availableFolders: [], selectedFolderId: "all" }} />),
    );
    await openFilter();
    expect(panel()!.querySelector('[aria-label="Folder"]')).toBeNull();
  });

  it("opens Projects from the filter panel and closes the panel", async () => {
    const onOpenProjects = vi.fn();
    await act(async () => root.render(<ChatConversationFilters rail={rail()} onOpenProjects={onOpenProjects} />));
    await openFilter();
    const projects = [...panel()!.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Open Projects",
    )!;
    await act(async () => projects.click());
    expect(onOpenProjects).toHaveBeenCalledOnce();
    expect(panel()).toBeNull();
  });
});
