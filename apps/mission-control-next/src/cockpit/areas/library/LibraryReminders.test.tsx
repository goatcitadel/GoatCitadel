import { __resetApprovalOperationAttemptsForTests } from "../inbox/approval-operation-attempts";
import { __resetSessionViewStateForTests } from "../../../hooks/use-session-view-state";
// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { NoteRecord } from "@goatcitadel/contracts";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { completeReminder, createReminder, listReminders } from "@goatcitadel/mission-control-shared/api/personal-ops";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { LibraryReminders } from "./LibraryReminders";
vi.mock("@goatcitadel/mission-control-shared/api/personal-ops", () => ({
  completeReminder: vi.fn(),
  createReminder: vi.fn(),
  listReminders: vi.fn(),
}));
const note: NoteRecord = {
  noteId: "note-a",
  workspaceId: "one",
  title: "Linked note",
  body: "",
  tags: [],
  sourceRefs: [],
  revision: 1,
  lifecycleStatus: "active",
  createdAt: "now",
  updatedAt: "now",
};
const reminder = {
  reminderId: "r-a",
  workspaceId: "one",
  title: "Review note",
  dueAt: "2026-10-10T12:00:00Z",
  status: "scheduled" as const,
  createdAt: "now",
  updatedAt: "now",
};
let root: Root, container: HTMLDivElement, client: QueryClient;
beforeEach(() => {
  vi.resetAllMocks();
  __resetApprovalOperationAttemptsForTests();
  __resetSessionViewStateForTests();
  __resetSessionDraftsForTests();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.mocked(listReminders).mockResolvedValue({ items: [reminder] });
});
afterEach(() => {
  act(() => root.unmount());
  client.clear();
  container.remove();
});
async function render() {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <LibraryReminders workspaceId="one" note={note} />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(container.textContent).toContain("Complete Review note"));
}
async function click(name: string) {
  const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (item) => item.textContent === name,
  )!;
  await act(async () => button.click());
}
it("shows all reminders again from a status that has no matches", async () => {
  await render();
  const select = container.querySelector("select")!;
  await act(async () => {
    select.value = "completed";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(container.textContent).toContain("No matching reminders");
  await click("Show all reminders");
  expect(document.activeElement).toBe(select);
  expect(container.textContent).toContain("Complete Review note");
  expect(select.value).toBe("all");
  expect(listReminders).toHaveBeenCalledOnce();
});
it("withdraws denied reminders and restores the draft on a successful read", async () => {
  await render();
  const title = container.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(title, "Keep draft");
    title.dispatchEvent(new Event("input", { bubbles: true }));
  });
  vi.mocked(listReminders).mockRejectedValueOnce(
    new ApiRequestError("Denied", { kind: "http", method: "GET", path: "/reminders", status: 403 }),
  );
  await click("Refresh reminders");
  await vi.waitFor(() => expect(container.textContent).toContain("permission"));
  expect(container.textContent).not.toMatch(/Review note|No matching reminders/);
  await click("Refresh reminders");
  await vi.waitFor(() => expect(container.textContent).toContain("Complete Review note"));
  expect(container.querySelector("input")?.value).toBe("Keep draft");
});
it("lets Show all reminders reach later results without reloading", async () => {
  vi.mocked(listReminders).mockResolvedValue({
    items: Array.from({ length: 101 }, (_, index) => ({
      ...reminder,
      reminderId: String(index),
      title: "Review note " + (index + 1),
    })),
  });
  await render();
  const select = container.querySelector("select")!;
  await act(async () => {
    select.value = "completed";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click("Show all reminders");
  expect(container.textContent).toContain("Showing 100 of 101 reminders");
  expect(container.textContent).not.toContain("Review note 101");
  await click("Show more reminders");
  expect(container.textContent).toContain("Complete Review note 101");
  expect(container.textContent).not.toContain("Show more reminders");
  expect(listReminders).toHaveBeenCalledOnce();
});
it("creates a note-associated reminder with UTC conversion and recurrence preserved", async () => {
  vi.mocked(createReminder).mockResolvedValue(reminder);
  await render();
  const values = ["Review note", "2026-10-10T12:30", "FREQ=DAILY"];
  for (const [index, input] of [...container.querySelectorAll("input")].entries())
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, values[index]);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  await click("Schedule reminder");
  expect(createReminder).toHaveBeenCalledExactlyOnceWith({
    workspaceId: "one",
    title: "Review note",
    dueAt: new Date("2026-10-10T12:30").toISOString(),
    recurrenceRule: "FREQ=DAILY",
    sourceRef: "/library/notes?noteId=note-a&shell=cockpit",
  });
  expect(container.textContent).toContain("Reminder scheduled: Review note.");
  expect(container.textContent).toContain("Scheduled · Due ");
  expect(container.textContent).not.toContain("Review note: scheduled");
});
it("checks current scheduled state and rejects inconsistent completion receipts", async () => {
  vi.mocked(completeReminder).mockResolvedValue({ ...reminder, workspaceId: "other", status: "completed" });
  await render();
  await click("Complete Review note");
  expect(completeReminder).toHaveBeenCalledExactlyOnceWith("r-a");
  expect(container.textContent).toContain("Completion is not confirmed");
});
