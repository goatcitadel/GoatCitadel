// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { NoteRecord } from "@goatcitadel/contracts";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { __resetFormDirtyRegistryForTests } from "../../../features/native-routes/library/use-form-dirty";
import { listNotes, listReminders, createNote } from "@goatcitadel/mission-control-shared/api/personal-ops";
import { LibraryNotesWorkspace } from "./LibraryNotesWorkspace";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeWorkspaceId: "one", activeCitadelId: "personal", showTechnicalDetails: false }),
}));
vi.mock("@goatcitadel/mission-control-shared/api/personal-ops", () => ({
  listNotes: vi.fn(),
  listReminders: vi.fn(),
  createNote: vi.fn(),
  listNoteRevisions: vi.fn(),
}));
const note: NoteRecord = {
  noteId: "a",
  workspaceId: "one",
  title: "Existing A",
  body: "Body",
  tags: [],
  sourceRefs: [],
  revision: 1,
  lifecycleStatus: "active",
  createdAt: "now",
  updatedAt: "now",
};
let root: Root, container: HTMLDivElement, client: QueryClient;
beforeEach(() => {
  vi.resetAllMocks();
  __resetFormDirtyRegistryForTests();
  __resetSessionDraftsForTests();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.mocked(listNotes).mockResolvedValue({ items: [note, { ...note, noteId: "b", title: "Existing B" }] });
  vi.mocked(listReminders).mockResolvedValue({ items: [] });
});
afterEach(() => {
  act(() => root.unmount());
  client.clear();
  container.remove();
  __resetFormDirtyRegistryForTests();
  __resetSessionDraftsForTests();
});
async function click(name: string) {
  const button = await vi.waitFor(() => {
    const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => !item.closest('[aria-hidden="true"]') && (item.getAttribute("aria-label") ?? item.textContent) === name,
    );
    expect(found, `button "${name}"`).toBeTruthy();
    return found!;
  });
  await act(async () => button.click());
}
async function input(label: string, value: string) {
  const id = [...container.querySelectorAll("label")].find((item) => item.textContent?.startsWith(label))?.htmlFor;
  const element = (
    id ? document.getElementById(id) : container.querySelector(`[aria-label="${label}"]`)
  ) as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function render(kind: "notes", directory = false) {
  const query = directory ? "" : "noteId=a&";
  window.history.replaceState(null, "", `/library/${kind}?${query}shell=cockpit`);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <CockpitNavigationProvider>
          <LibraryNotesWorkspace workspaceId="one" />
        </CockpitNavigationProvider>
      </QueryClientProvider>,
    ),
  );
  if (!directory)
    await vi.waitFor(() =>
      expect(container.querySelector('[aria-label$="editor"] h2')?.textContent).toBe("Existing A"),
    );
}
it("hides denied notes and linked reminders until a fresh read, keeping both drafts", async () => {
  await render("notes");
  await input("Note title", "Unsaved note");
  await input("Reminder title", "Unsaved reminder");
  vi.mocked(listNotes)
    .mockRejectedValueOnce(new ApiRequestError("Denied", { kind: "http", method: "GET", path: "/notes", status: 403 }))
    .mockRejectedValueOnce(new Error("Offline"));
  await click("Refresh notes");
  await vi.waitFor(() => expect(container.textContent).toContain("permission"));
  expect(container.querySelector('[aria-label="Note editor"]')).toBeNull();
  expect(container.textContent).not.toMatch(/Existing A|Existing B|Schedule reminder|No notes yet/);
  await click("Refresh notes");
  await vi.waitFor(() => expect(container.textContent).toContain("Offline"));
  expect(container.textContent).not.toContain("Existing A");
  await click("Refresh notes");
  await vi.waitFor(() => expect(container.textContent).toContain("Linked note: Existing A"));
  const values = [...container.querySelectorAll("input")].map((element) => element.value);
  expect(values).toContain("Unsaved note");
  expect(values).toContain("Unsaved reminder");
});
it("leaves notes visible and blocks saves after a temporary refresh failure", async () => {
  await render("notes");
  vi.mocked(listNotes).mockRejectedValueOnce(new Error("Offline"));
  await click("Refresh notes");
  await vi.waitFor(() => expect(container.textContent).toContain("Refresh notes to resume editing"));
  expect(container.textContent).toContain("Existing A");
  expect(container.querySelector('[aria-label="Note editor"]')).not.toBeNull();
  const save = [...container.querySelectorAll("button")].find((button) => button.textContent === "Review note save");
  expect(save?.disabled).toBe(true);
});
it("distinguishes failed and empty notes, with a single create action and no filters", async () => {
  vi.mocked(listNotes).mockRejectedValueOnce(new Error("Offline")).mockResolvedValue({ items: [] });
  await render("notes", true);
  await vi.waitFor(() => expect(container.textContent).toContain("Refresh notes to resume editing"));
  expect(container.textContent).not.toContain("No notes yet");
  await click("Refresh notes");
  await vi.waitFor(() => expect(container.textContent).toContain("No notes yet"));
  expect([...container.querySelectorAll("select")].map((select) => select.value)).toEqual(["notes"]);
  expect(container.textContent).not.toContain("Narrow your search");
  expect([...container.querySelectorAll("button")].filter((button) => button.textContent === "New note")).toHaveLength(
    1,
  );
  await click("New note");
  expect(container.textContent).not.toContain("No notes yet");
  expect(container.querySelector('[aria-label="Note editor"]')).not.toBeNull();
});
it("shows narrowing advice only above the cap and clears a failed search", async () => {
  vi.mocked(listNotes).mockResolvedValue({
    items: Array.from({ length: 101 }, (_, i) => ({ ...note, noteId: String(i), title: `Record ${i}` })),
  });
  await render("notes", true);
  await vi.waitFor(() => expect(container.textContent).toContain("Showing 100 of 101"));
  await input("Search notes", "Record 100");
  expect(container.textContent).toContain("Record 100");
  expect(container.textContent).not.toContain("Narrow your search");
  await input("Search notes", "absent");
  expect(container.textContent).toContain("No matching notes");
  await click("Show all notes");
  expect(document.activeElement).toBe(container.querySelector('input[type="search"]'));
  expect(container.textContent).toContain("Showing 100 of 101");
});
it.each(["notes"] as const)(
  "%s commits same-record and different-record selection after clean creation",
  async (kind) => {
    await render(kind);
    const create = "New note";
    for (const suffix of ["A", "B"]) {
      await click(create);
      await click(`Open Existing ${suffix}`);
      await vi.waitFor(() =>
        expect(container.querySelector('[aria-label$="editor"] h2')?.textContent).toBe(`Existing ${suffix}`),
      );
      expect(window.location.search).toContain(`Id=${suffix.toLowerCase()}`);
    }
  },
);
it.each(["notes"] as const)(
  "%s keeps dirty creation on Cancel, commits Keep without losing draft, and Discard clears only that draft",
  async (kind) => {
    await render(kind);
    const create = "New note",
      field = "Note title";
    await click(create);
    await input(field, "Retained creation");
    await click("Open Existing A");
    await click("Cancel");
    expect(container.querySelector('[aria-label$="editor"] h2')?.textContent).toBe(create);
    await click("Open Existing A");
    await click("Keep draft and close");
    await vi.waitFor(() =>
      expect(container.querySelector('[aria-label$="editor"] h2')?.textContent).toBe("Existing A"),
    );
    await click(create);
    expect([...container.querySelectorAll("input")].some((item) => item.value === "Retained creation")).toBe(true);
    await click("Open Existing B");
    await click("Discard changes");
    await vi.waitFor(() =>
      expect(container.querySelector('[aria-label$="editor"] h2')?.textContent).toBe("Existing B"),
    );
    await click(create);
    expect([...container.querySelectorAll("input")].some((item) => item.value === "Retained creation")).toBe(false);
  },
);
it("commits an existing note selection after a successful create receipt closes", async () => {
  await render("notes");
  await click("New note");
  await input("Note title", "Created");
  vi.mocked(createNote).mockResolvedValue({ ...note, noteId: "created", title: "Created" });
  await click("Review note save");
  await click("Confirm note save");
  await click("Close dialog");
  await click("Open Existing A");
  await vi.waitFor(() =>
    expect(container.querySelector('[aria-label="Note editor"] h2')?.textContent).toBe("Existing A"),
  );
  expect(createNote).toHaveBeenCalledOnce();
});
it.each(["notes"] as const)("%s follows mounted clean Back and Forward between record and creation", async (kind) => {
  await render(kind);
  const create = "New note";
  await click(create);
  await act(async () => {
    window.history.back();
  });
  await vi.waitFor(() => expect(container.querySelector('[aria-label$="editor"] h2')?.textContent).toBe("Existing A"));
  await act(async () => {
    window.history.forward();
  });
  await vi.waitFor(() => expect(container.querySelector('[aria-label$="editor"] h2')?.textContent).toBe(create));
});
it.each(["notes"] as const)(
  "%s holds dirty Back for Cancel and Keep, then restores retained creation on Forward",
  async (kind) => {
    await render(kind);
    const create = "New note",
      field = "Note title";
    await click(create);
    await input(field, "History draft");
    const creationUrl = window.location.href;
    await act(async () => {
      window.history.back();
    });
    await click("Cancel");
    expect(window.location.href).toBe(creationUrl);
    expect(container.querySelector('[aria-label$="editor"] h2')?.textContent).toBe(create);
    await act(async () => {
      window.history.back();
    });
    await click("Keep draft and close");
    await vi.waitFor(() =>
      expect(container.querySelector('[aria-label$="editor"] h2')?.textContent).toBe("Existing A"),
    );
    await act(async () => {
      window.history.forward();
    });
    await vi.waitFor(() => expect(container.querySelector('[aria-label$="editor"] h2')?.textContent).toBe(create));
    expect([...container.querySelectorAll("input")].some((item) => item.value === "History draft")).toBe(true);
    await act(async () => {
      window.history.back();
    });
    await click("Discard changes");
    await act(async () => {
      window.history.forward();
    });
    await vi.waitFor(() => expect(container.querySelector('[aria-label$="editor"] h2')?.textContent).toBe(create));
    expect([...container.querySelectorAll("input")].some((item) => item.value === "History draft")).toBe(false);
  },
);
