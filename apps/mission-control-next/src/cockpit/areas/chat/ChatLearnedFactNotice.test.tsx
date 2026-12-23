// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ChatLearnedFact } from "@goatcitadel/contracts";
import { emitRefresh } from "@goatcitadel/mission-control-shared/state/refresh-bus";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatLearnedFactNotices } from "./ChatLearnedFactNotice";

const api = vi.hoisted(() => ({ fetchChatLearnedFacts: vi.fn(), changeChatLearnedFact: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/chat-learning", () => api);

const scope = { workspaceId: "default", sessionId: "chat-1" };
const saved: ChatLearnedFact = {
  candidateId: "c1",
  revision: "r1",
  messageId: "m2",
  text: "You prefer 24-hour times.",
  state: "saved",
  reason: "From what you said in this chat.",
};
const asks: ChatLearnedFact = {
  ...saved,
  text: "You are allergic to penicillin.",
  state: "asks",
  reason: "Health details are saved only when you say so.",
};
const AFTER = { undo: "undone", save: "saved", dismiss: "declined" } as const;

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
let items: ChatLearnedFact[];

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  items = [saved];
  api.fetchChatLearnedFacts.mockReset().mockImplementation(async () => ({ items: structuredClone(items) }));
  api.changeChatLearnedFact
    .mockReset()
    .mockImplementation(async (_scope, fact: ChatLearnedFact, action: keyof typeof AFTER) => {
      items = [{ ...fact, revision: "r2", state: AFTER[action], reason: undefined }];
      return { status: "done" };
    });
});

afterEach(() => {
  act(() => root.unmount());
  client.clear();
  container.remove();
});

const text = () => container.textContent ?? "";
const buttons = () => [...container.querySelectorAll("button")];
const title = () => container.querySelector('p[tabindex="-1"]');
async function show(messageIds = ["m2"], readOnly = false) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        {messageIds.map((messageId) => (
          <section key={messageId} id={messageId}>
            <ChatLearnedFactNotices {...scope} messageId={messageId} readOnly={readOnly} />
          </section>
        ))}
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(text()).toContain(items[0]!.text));
}

it("shows under the message that said it, with one read for the chat", async () => {
  await show(["m1", "m2", "m3"]);
  expect(container.querySelector("#m2")!.textContent).toContain("Saved to memory: You prefer 24-hour times.");
  expect(container.querySelector("#m1")!.textContent).toBe("");
  expect(container.querySelector("#m3")!.textContent).toBe("");
  expect(container.querySelector("a")!.getAttribute("href")).toBe("/library/memory?workspaceId=default");
  expect(api.fetchChatLearnedFacts).toHaveBeenCalledExactlyOnceWith("chat-1", "default");
});

it("undoes with one click, ignores a double click and moves focus to the result", async () => {
  await show();
  expect(buttons().map((item) => item.getAttribute("aria-label"))).toEqual(["Undo: You prefer 24-hour times."]);
  await act(async () => {
    buttons()[0]!.click();
    buttons()[0]!.click();
  });
  await vi.waitFor(() => expect(text()).toContain("Removed from memory: You prefer 24-hour times."));
  expect(api.changeChatLearnedFact).toHaveBeenCalledExactlyOnceWith(scope, saved, "undo");
  expect(buttons()).toEqual([]);
  expect(document.activeElement).toBe(title());
});

it.each([
  [0, "Save", "save", "Saved to memory:"],
  [1, "Don’t save", "dismiss", "Not saved to memory:"],
] as const)("asks about a personal detail and takes the answer (%i)", async (index, label, action, after) => {
  items = [asks];
  await show();
  expect(text()).toContain("Save to memory? You are allergic to penicillin.");
  expect(text()).toContain("Health details are saved only when you say so.");
  expect(container.querySelector("a")).toBeNull();
  expect(buttons()[index]!.textContent).toBe(label);
  await act(async () => buttons()[index]!.click());
  await vi.waitFor(() => expect(text()).toContain(after));
  expect(api.changeChatLearnedFact).toHaveBeenCalledExactlyOnceWith(scope, asks, action);
  expect(document.activeElement).toBe(title());
});

it("offers no Save for something it won't save", async () => {
  items = [{ ...asks, canSave: false }];
  await show();
  expect(buttons().map((item) => item.textContent)).toEqual(["Don’t save"]);
});

it("keeps the notice and its button when the change fails", async () => {
  api.changeChatLearnedFact.mockRejectedValueOnce(new Error("offline"));
  await show();
  await act(async () => buttons()[0]!.click());
  await vi.waitFor(() =>
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Could not confirm the change. Try again."),
  );
  expect(text()).toContain("Saved to memory:");
  expect(buttons()[0]!.disabled).toBe(false);
});

it("gives a read-only viewer no buttons", async () => {
  items = [asks];
  await show(["m2"], true);
  expect(buttons()).toEqual([]);
});

it("reads once when memory changes, however many turns are on screen", async () => {
  items = [asks];
  await show(["m1", "m2", "m3"]);
  items = [saved];
  await act(async () => emitRefresh("memory", { reason: "test" }));
  await vi.waitFor(() => expect(text()).toContain("Saved to memory:"));
  expect(api.fetchChatLearnedFacts).toHaveBeenCalledTimes(2);
});
