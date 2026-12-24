// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fetchChatSessions } from "@goatcitadel/mission-control-shared/api/chat";
import {
  fetchKnowledgeDocuments,
  fetchMemoryFiles,
  knowledgeDocsIngest,
  knowledgeEmbeddingsIndex,
} from "@goatcitadel/mission-control-shared/api/memory";
import { UiPreferencesProvider } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { __resetSessionViewStateForTests } from "../../../hooks/use-session-view-state";
import { prepareReadyDialogFixture } from "../../../test/ready-dialog-fixture";
import { __resetApprovalOperationAttemptsForTests } from "../inbox/approval-operation-attempts";
import { LibraryKnowledgeWorkspace } from "./LibraryKnowledgeWorkspace";

prepareReadyDialogFixture();
vi.mock("@goatcitadel/mission-control-shared/api/chat", () => ({ fetchChatSessions: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/memory", () => ({
  fetchMemoryFiles: vi.fn(),
  fetchKnowledgeDocuments: vi.fn(),
  knowledgeDocsIngest: vi.fn(),
  knowledgeEmbeddingsIndex: vi.fn(),
  knowledgeEmbeddingsQuery: vi.fn(),
  fetchKnowledgeApprovalResult: vi.fn(),
}));
vi.mock("./LibraryKnowledgeEvidence", () => ({ LibraryKnowledgeEvidence: () => <p>history body</p> }));
vi.mock("./LibraryExternalSources", () => ({ LibraryExternalSources: () => <p>external body</p> }));
vi.mock("./LibraryEngineeringLearnings", () => ({ LibraryEngineeringLearnings: () => <p>learnings body</p> }));

const DOCUMENT = {
  docId: "d1",
  namespace: "general",
  sourceType: "text" as const,
  title: "Launch notes",
  createdAt: "2026-10-01T00:00:00Z",
};
const TECHNICAL_DETAILS_KEY = "goatcitadel.ui.technical_details.v1";
let root: Root, container: HTMLDivElement, client: QueryClient;
beforeEach(() => {
  vi.resetAllMocks();
  __resetSessionDraftsForTests();
  __resetSessionViewStateForTests();
  __resetApprovalOperationAttemptsForTests();
  window.history.replaceState(null, "", "/library/knowledge");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.mocked(fetchMemoryFiles).mockResolvedValue({ items: [] } as unknown as Awaited<
    ReturnType<typeof fetchMemoryFiles>
  >);
  vi.mocked(fetchKnowledgeDocuments).mockResolvedValue({ items: [DOCUMENT], truncated: false });
  vi.mocked(fetchChatSessions).mockResolvedValue({
    items: [{ sessionId: "conversation-a", workspaceId: "ws_1", title: "Planning" }],
  } as Awaited<ReturnType<typeof fetchChatSessions>>);
});
afterEach(() => {
  act(() => root.unmount());
  client.clear();
  container.remove();
  window.localStorage.removeItem(TECHNICAL_DETAILS_KEY);
});
async function render() {
  await act(async () =>
    root.render(
      <UiPreferencesProvider>
        <QueryClientProvider client={client}>
          <LibraryKnowledgeWorkspace workspaceId="ws_1" />
        </QueryClientProvider>
      </UiPreferencesProvider>,
    ),
  );
  await vi.waitFor(() => expect(container.textContent).not.toContain("Reading"));
}
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (item) => (item.getAttribute("aria-label") ?? item.textContent!.trim()) === name,
  );
async function click(name: string) {
  expect(button(name), name).toBeTruthy();
  await act(async () => button(name)!.click());
}
const choice = (title: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")].find((item) =>
    item.textContent!.startsWith(title),
  )!;
const choose = (title: string) => act(async () => choice(title).click());
const field = (label: string) => {
  const found = [...container.querySelectorAll("label")].find((item) => item.textContent === label);
  return found ? (document.getElementById(found.htmlFor) as HTMLInputElement | HTMLTextAreaElement) : undefined;
};
async function type(label: string, value: string) {
  const input = field(label)!;
  const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function pickConversation() {
  const select = form()!.querySelector("select")!;
  await act(async () => {
    select.value = "conversation-a";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
const form = () => container.querySelector<HTMLElement>('section[aria-label="Add knowledge"]');
const fold = (title: string) =>
  [...container.querySelectorAll("details")].find((item) => item.querySelector("summary h2")?.textContent === title)!;

it("opens on what is saved and shows the form only after Add knowledge", async () => {
  await render();
  expect(container.textContent).toContain("Launch notes");
  expect(form()).toBeNull();
  await click("Add knowledge");
  expect(form()).not.toBeNull();
  expect(document.activeElement?.textContent).toBe("What do you want to add?");
  expect(button("Add knowledge")).toBeUndefined();
});

it("shows one empty state with the way to add when nothing is saved", async () => {
  vi.mocked(fetchKnowledgeDocuments).mockResolvedValue({ items: [], truncated: false });
  await render();
  expect(container.textContent).toContain("No knowledge yet");
  expect(
    [...container.querySelectorAll("button")].filter((item) => item.textContent!.trim() === "Add knowledge"),
  ).toHaveLength(1);
  expect(container.textContent).not.toContain("Memory files");
  await click("Add knowledge");
  expect(form()).not.toBeNull();
  expect(container.textContent).not.toContain("No knowledge yet");
});

it("does not call it empty when a read failed", async () => {
  vi.mocked(fetchKnowledgeDocuments).mockRejectedValue(new Error("Gateway down"));
  await render();
  await vi.waitFor(() => expect(container.textContent).toContain("Could not load"));
  expect(container.textContent).not.toContain("No knowledge yet");
});

it("shows only the chosen kind's field and keeps what was typed in the others", async () => {
  await render();
  await click("Add knowledge");
  for (const label of ["File path", "Web address", "Text"]) expect(field(label)).toBeUndefined();
  await choose("File");
  expect(field("File path")).toBeTruthy();
  expect(field("Web address")).toBeUndefined();
  await type("File path", "docs/guide.md");
  await choose("Web page");
  expect(choice("Web page").getAttribute("aria-pressed")).toBe("true");
  expect(field("File path")).toBeUndefined();
  expect(field("Web address")!.value).toBe("");
  await choose("File");
  expect(field("File path")!.value).toBe("docs/guide.md");
});

it("keeps the storage path inside Technical details", async () => {
  await render();
  await click("Add knowledge");
  await choose("Text");
  expect(container.innerHTML).not.toContain("workspace/ws_");
  await act(async () => root.unmount());
  window.localStorage.setItem(TECHNICAL_DETAILS_KEY, "true");
  root = createRoot(container);
  await render();
  const path = field("Stored under")!;
  expect(path.value).toBe("workspace/ws_1/knowledge");
  expect(path.closest("details")?.querySelector("summary")?.textContent).toBe("Technical details");
});

it("says what is missing instead of opening a review", async () => {
  await render();
  await click("Add knowledge");
  await choose("Web page");
  await click("Review and add");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(field("Web address")!.getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement).toBe(field("Web address"));
  expect(form()!.textContent).toContain("Choose a conversation first.");
});

it("reopens an unfinished form, and Discard closes it and returns focus", async () => {
  await render();
  await click("Add knowledge");
  await choose("Text");
  await type("Text", "Half a thought");
  await act(async () => root.unmount());
  root = createRoot(container);
  await render();
  expect(field("Text")!.value).toBe("Half a thought");
  await click("Discard");
  expect(form()).toBeNull();
  expect(document.activeElement).toBe(button("Add knowledge"));
  await click("Add knowledge");
  expect(field("Text")).toBeUndefined();
});

it("clears the finished draft once the saved document is confirmed and the review is closed", async () => {
  vi.mocked(knowledgeDocsIngest).mockResolvedValue({
    outcome: "executed",
    result: { document: { docId: "d2" } },
  } as unknown as Awaited<ReturnType<typeof knowledgeDocsIngest>>);
  await render();
  await click("Add knowledge");
  await choose("Web page");
  await type("Web address", "https://example.test/page");
  await pickConversation();
  await click("Review and add");
  await click("Confirm knowledge request");
  expect(knowledgeDocsIngest).toHaveBeenCalledExactlyOnceWith({
    namespace: "workspace/ws_1/knowledge",
    sessionId: "conversation-a",
    sourceType: "url",
    source: "https://example.test/page",
    title: undefined,
  });
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Document saved.");
  await click("Close dialog");
  expect(form()).toBeNull();
  await vi.waitFor(() => expect(document.activeElement).toBe(button("Add knowledge")));
  await click("Add knowledge");
  expect(field("Web address")).toBeUndefined();
});

it("keeps text typed for another kind after a document is saved", async () => {
  vi.mocked(knowledgeDocsIngest).mockResolvedValue({
    outcome: "executed",
    result: { document: { docId: "d2" } },
  } as unknown as Awaited<ReturnType<typeof knowledgeDocsIngest>>);
  await render();
  await click("Add knowledge");
  await choose("Text");
  await type("Text", "Not sent yet");
  await choose("Web page");
  await type("Web address", "https://example.test/page");
  await pickConversation();
  await click("Review and add");
  await click("Confirm knowledge request");
  await click("Close dialog");
  expect(field("Text")!.value).toBe("Not sent yet");
  await choose("Web page");
  expect(field("Web address")!.value).toBe("");
});

it("keeps the draft when the save was not confirmed", async () => {
  vi.mocked(knowledgeDocsIngest).mockResolvedValue({ outcome: "blocked", policyReason: "Not allowed" } as never);
  await render();
  await click("Add knowledge");
  await choose("Text");
  await type("Text", "Keep me");
  await pickConversation();
  await click("Review and add");
  await click("Confirm knowledge request");
  await click("Close dialog");
  expect(field("Text")!.value).toBe("Keep me");
});

it("folds the rarely used parts, and a link to one opens it", async () => {
  await render();
  const titles = ["Test a search", "Retrieval history", "External sources", "Engineering learnings"];
  expect(titles.map((title) => fold(title).open)).toEqual([false, false, false, false]);
  for (const [address, title] of [
    ["/library/knowledge#external-sources", "External sources"],
    ["/library/knowledge?sourceId=s", "External sources"],
    ["/library/knowledge?learningId=l", "Engineering learnings"],
  ] as const) {
    await act(async () => root.unmount());
    window.history.replaceState(null, "", address);
    root = createRoot(container);
    await render();
    expect(titles.filter((name) => fold(name).open)).toEqual([title]);
  }
});

it("rebuilds the index from Test a search without opening the add form", async () => {
  vi.mocked(knowledgeEmbeddingsIndex).mockResolvedValue({ outcome: "executed", result: {} } as never);
  await render();
  const search = fold("Test a search");
  const select = search.querySelector("select")!;
  await act(async () => {
    select.value = "conversation-a";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const opener = button("Review index rebuild")!;
  opener.focus();
  await click("Review index rebuild");
  await click("Confirm knowledge request");
  expect(knowledgeEmbeddingsIndex).toHaveBeenCalledExactlyOnceWith({
    namespace: "workspace/ws_1/knowledge",
    sessionId: "conversation-a",
  });
  expect(form()).toBeNull();
  await click("Close dialog");
  await vi.waitFor(() => expect(document.activeElement).toBe(opener));
});

it("says where a source is kept without showing a workspace id", async () => {
  vi.mocked(fetchKnowledgeDocuments).mockResolvedValue({
    items: ["workspace/ws_1/knowledge", "workspace/ws_2/knowledge", "shared/knowledge"].map((namespace, index) => ({
      ...DOCUMENT,
      docId: `d${index}`,
      namespace,
    })),
    truncated: false,
  });
  await render();
  for (const place of ["This workspace", "Another workspace", "Shared"])
    expect(container.textContent).toContain(`${place} · Pasted text`);
  expect(container.textContent).not.toMatch(/ws[_ ][12]/u);
});

it("calls the way out Cancel until there is something to discard", async () => {
  await render();
  await click("Add knowledge");
  expect(button("Discard")).toBeUndefined();
  await click("Cancel");
  expect(form()).toBeNull();
});
