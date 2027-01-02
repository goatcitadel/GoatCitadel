// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentNoteListItem } from "@goatcitadel/contracts";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { deleteAgentNote, fetchAgentNotes } from "@goatcitadel/mission-control-shared/api/operators-agents-files";
import { AgentNotes } from "./AgentNotes";

vi.mock("@goatcitadel/mission-control-shared/api/operators-agents-files", () => ({
  fetchAgentNotes: vi.fn(),
  deleteAgentNote: vi.fn(),
}));

const page = (items: never[], nextBefore?: string) => ({ items, nextBefore }) as never;
const note = (noteId: string, more: Partial<AgentNoteListItem> = {}) =>
  ({ noteId, title: `Note ${noteId}`, content: "Tea", updatedAt: "2027-01-02T00:00:00.000Z", ...more }) as never;
let root: Root, host: HTMLDivElement, client: QueryClient;
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(deleteAgentNote).mockResolvedValue(undefined);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
});
const show = (expected = true) =>
  act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <AgentNotes agentId="ada" workspaceId="one" expected={expected} />
      </QueryClientProvider>,
    ),
  );
const see = (text: string) => vi.waitFor(() => expect(host.textContent).toContain(text));
const press = (name: string) =>
  act(async () =>
    [...host.querySelectorAll("button")]
      .find((button) => (button.getAttribute("aria-label") ?? button.textContent) === name)!
      .click(),
  );

it("says where each note came from and deletes one after asking", async () => {
  vi.mocked(fetchAgentNotes).mockResolvedValueOnce(
    page([
      note("1", { projectId: "p", projectName: "Birds", sourceChatTitle: "Field trip" }),
      note("2", { projectId: "gone" }),
      note("3"),
    ]),
  );
  await show();
  await see("Project Birds · From “Field trip”");
  expect(host.textContent).toContain("Project that was deleted");
  expect(host.textContent).toContain("Outside projects · From a deleted chat");

  await press("Delete Note 1");
  expect(deleteAgentNote).not.toHaveBeenCalled();
  await press("Keep");
  expect(document.activeElement?.textContent).toBe("Its notes in this workspace");
  await press("Delete Note 1");
  vi.mocked(fetchAgentNotes).mockResolvedValue(page([note("3")]));
  await press("Delete note");
  expect(deleteAgentNote).toHaveBeenCalledExactlyOnceWith("ada", "one", "1");
  await vi.waitFor(() => expect(host.textContent).not.toContain("Note 1"));
});

it("reads older notes when asked", async () => {
  vi.mocked(fetchAgentNotes)
    .mockResolvedValueOnce(page([note("2")], "older"))
    .mockResolvedValueOnce(page([note("1")]));
  await show();
  await see("Show older notes");
  await press("Show older notes");
  await see("Note 1");
  expect(host.textContent).toContain("Note 2");
  expect(host.textContent).not.toContain("Show older notes");
  expect(fetchAgentNotes).toHaveBeenLastCalledWith("ada", "one", expect.objectContaining({ before: "older" }));
});

it("keeps the focus after the last note goes, also when someone else deleted it first", async () => {
  vi.mocked(fetchAgentNotes)
    .mockResolvedValueOnce(page([note("1")]))
    .mockResolvedValue(page([]));
  vi.mocked(deleteAgentNote).mockRejectedValue(
    new ApiRequestError("This note was already deleted.", {
      kind: "http",
      method: "DELETE",
      path: "/notes/1",
      status: 404,
    }),
  );
  await show(false);
  await see("Note 1");
  await press("Delete Note 1");
  await press("Delete note");
  await see("No notes left.");
  expect(host.textContent).not.toContain("already deleted");
  expect(document.activeElement?.textContent).toBe("Its notes in this workspace");
});

it("keeps the notes on screen when reading them again fails", async () => {
  vi.mocked(fetchAgentNotes).mockResolvedValueOnce(page([note("1")]));
  await show();
  await see("Note 1");
  vi.mocked(fetchAgentNotes).mockRejectedValue(new Error("offline"));
  await act(async () => void client.invalidateQueries());
  await see("This list may be out of date.");
  expect(host.textContent).toContain("Note 1");
});

it("shows nothing for an agent that never kept notes, and explains ones it can no longer read", async () => {
  vi.mocked(fetchAgentNotes).mockResolvedValueOnce(page([]));
  await show(false);
  await vi.waitFor(() => expect(fetchAgentNotes).toHaveBeenCalled());
  await vi.waitFor(() => expect(host.textContent).toBe(""));
  vi.mocked(fetchAgentNotes).mockResolvedValue(page([note("1")]));
  await act(async () => void client.invalidateQueries());
  await see("can't read these with the setting above");
});
