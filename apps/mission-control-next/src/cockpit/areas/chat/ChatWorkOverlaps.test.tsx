// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import type { ChatThreadTurnRecord, ChatWorkOverlap } from "@goatcitadel/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCockpitQueryClient } from "../../data/query-client";
import { ChatWorkOverlaps } from "./ChatWorkOverlaps";

vi.mock("../../ui/NativeOwnerLink", () => ({
  NativeOwnerLink: ({ scope: _scope, ...props }: { scope: unknown; href: string }) => <a {...props} />,
}));

const file = (label?: string, sessionId = "other"): ChatWorkOverlap => ({
  kind: "file",
  label,
  sessionId,
  title: "Release notes",
});
/** A running reply. A page that only follows it, because it was sent elsewhere, hears nothing of its tool runs. */
const turn = (sessionId = "chat 1", toolRuns: ChatThreadTurnRecord["toolRuns"] = []) =>
  ({ toolRuns, trace: { sessionId } }) as ChatThreadTurnRecord;

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
let answer: () => Response;
const read = vi.fn(async (_url: string) => answer());
const found = (...items: ChatWorkOverlap[]) => Response.json({ sessionId: "chat 1", items });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.stubGlobal("fetch", (url: URL | string) => read(String(url)));
  answer = () => found();
  client = createCockpitQueryClient();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  read.mockClear();
});

const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
async function show(record: ChatThreadTurnRecord | null) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>{record ? <ChatWorkOverlaps turn={record} /> : null}</QueryClientProvider>,
    ),
  );
}
const notes = () =>
  [...container.querySelectorAll('[role="note"]')].map((note) => note.querySelector("span")?.textContent);

describe("work that other chats do at the same time", () => {
  it("names the shared file and links to the other chat", async () => {
    answer = () => found(file("notes.md"));
    await show(turn());
    await tick(50);
    expect(read).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/\/api\/v1\/chat\/sessions\/chat%201\/work-coordination$/u),
    );
    expect(notes()).toEqual(["Another chat is editing the same file: notes.md"]);
    const link = container.querySelector("a")!;
    expect(link.textContent).toBe("Open chat");
    expect(link.getAttribute("aria-label")).toBe("Open chat: Release notes");
    expect(link.getAttribute("href")).toBe("/chat?shell=cockpit&sessionId=other");
  });

  it("says what is shared without naming what it can't", async () => {
    answer = () => found(file(), { kind: "topic", sessionId: "b" }, { kind: "search_wait", sessionId: "c" });
    await show(turn());
    await tick(50);
    expect(notes()).toEqual([
      "Another chat is editing the same file",
      "Another chat is looking up the same topic",
      "Waiting for the same search in another chat",
    ]);
    expect([...container.querySelectorAll("a")].map((link) => link.getAttribute("aria-label"))).toEqual([
      "Open chat: Release notes",
      null,
      null,
    ]);
  });

  it("uses one notice for all the files shared with one chat", async () => {
    answer = () =>
      found(
        file("a.md"),
        file("index.ts"),
        file("b.md", "third"),
        file("index.ts"),
        file("c.md"),
        file("d.md"),
        file(),
      );
    await show(turn());
    await tick(50);
    expect(notes()).toEqual([
      "Another chat is editing the same files: a.md, index.ts, c.md and more",
      "Another chat is editing the same file: b.md",
    ]);
  });

  it("keeps up while the reply is made, and asks nothing once it is done", async () => {
    await show(turn());
    await tick(50);
    expect(notes()).toEqual([]);
    answer = () => found(file("notes.md"));
    await tick(2_000);
    expect(notes()).toHaveLength(1);
    answer = () => found();
    await tick(2_000);
    expect(notes()).toEqual([]);

    await show(null);
    read.mockClear();
    await tick(10_000);
    expect(read).not.toHaveBeenCalled();
  });

  it("tells a screen reader about each new overlap once", async () => {
    await show(turn());
    await tick(50);
    const said = () => container.querySelector('[role="status"]')!.textContent;
    const region = container.querySelector('[role="status"]');
    expect(said()).toBe("");
    answer = () => found(file("notes.md"));
    await tick(2_000);
    expect(said()).toBe("Another chat is editing the same file: notes.md");
    // It is there before it has something to say. Otherwise a screen reader may miss it.
    expect(container.querySelector('[role="status"]')).toBe(region);

    // Neither one more file in the same chat nor a read that fails in between is news.
    answer = () => new Response("{}", { status: 503 });
    await tick(5_000);
    answer = () => found(file("notes.md"), file("plan.md"));
    await tick(5_000);
    expect(notes()).toEqual(["Another chat is editing the same files: notes.md, plan.md"]);
    expect(said()).toBe("Another chat is editing the same file: notes.md");

    answer = () => found(file("notes.md"), { kind: "topic", sessionId: "third" });
    await tick(2_000);
    expect(said()).toBe("Another chat is looking up the same topic");
    answer = () => found();
    await tick(2_000);
    expect(said()).toBe("");
  });

  it("shows nothing old when a read fails or another chat is opened", async () => {
    answer = () => found(file("notes.md"));
    await show(turn());
    await tick(50);
    expect(notes()).toHaveLength(1);
    answer = () => new Response("{}", { status: 503 });
    await tick(5_000);
    expect(notes()).toEqual([]);
    answer = () => found(file("notes.md"));
    await tick(5_000);
    expect(notes()).toHaveLength(1);

    answer = () => found();
    await show(turn("chat 2"));
    expect(notes()).toEqual([]);
    expect(container.querySelector('[role="status"]')!.textContent).toBe("");
  });
});
