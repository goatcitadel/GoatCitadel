// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ChatSessionRecord } from "@goatcitadel/contracts";
import type { MissionThreadedSessionRailData } from "@goatcitadel/threaded-surface-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationListPanel } from "./ConversationListPanel";
import { MAX_SEEN_CONVERSATIONS, markConversationSeen, useTrackSeenReplies } from "./unseen-replies";

vi.mock("../../ui/WindowedRecordList", () => ({
  WindowedRecordList: <T,>({
    items,
    itemKey,
    children,
  }: {
    items: readonly T[];
    itemKey: (item: T) => string;
    children: (item: T) => ReactNode;
  }) => (
    <ul>
      {items.map((item) => (
        <li key={itemKey(item)}>{children(item)}</li>
      ))}
    </ul>
  ),
}));

const KEY = "goatcitadel.chat.seen_replies.v1";
const idle = { queued: 0, running: 0, waiting_for_tool: 0, waiting_for_approval: 0, waiting_for_user_input: 0 };
const at = (time: string) => `2026-12-30T${time}:00.000Z`;

function chat(sessionId: string, finished: string | null, observed: string, status = "completed", running = 0) {
  return {
    sessionId,
    lifecycleStatus: "active",
    lastMessagePreview: `preview of ${sessionId}`,
    lastActivityAt: at("08:00"),
    activity: {
      observedAt: at(observed),
      latestTurn: finished
        ? { turnId: `${sessionId}-${finished}`, status, startedAt: at("07:00"), finishedAt: at(finished) }
        : null,
      turnCounts: { ...idle, running },
    },
  } as unknown as ChatSessionRecord;
}

function Harness({
  sessions,
  shown,
  covered,
}: {
  sessions: ChatSessionRecord[];
  shown: string | null;
  covered: boolean;
}) {
  const shownSessionId = covered ? null : shown;
  useTrackSeenReplies(sessions, shownSessionId);
  const rail = {
    missionSessions: sessions,
    availableFolders: [],
    selectedFolderId: "all",
    selectedProjectId: "all",
    selectedSessionId: shown,
    search: "",
    historyView: "active",
    onSelectSession: vi.fn(),
    renderSessionLabel: (id: string) => `Title ${id}`,
  } as unknown as MissionThreadedSessionRailData;
  return <ConversationListPanel rail={rail} shownSessionId={shownSessionId} />;
}

let root: Root;
let container: HTMLDivElement;
let visibility: DocumentVisibilityState;
const render = (sessions: ChatSessionRecord[], shown: string | null = null, covered = false) =>
  act(async () => root.render(<Harness sessions={sessions} shown={shown} covered={covered} />));
/** Real time passing: the device's clock and the page's timer move together. */
const passUntil = (time: string) => vi.advanceTimersByTime(Date.parse(at(time)) - Date.now());
const row = (id: string) => container.querySelector<HTMLElement>(`button[title="Title ${id}"]`)!;
const setVisibility = (next: DocumentVisibilityState) =>
  act(async () => {
    visibility = next;
    document.dispatchEvent(new Event("visibilitychange"));
  });

beforeEach(() => {
  window.localStorage.clear();
  vi.useFakeTimers({ toFake: ["Date", "performance"], now: new Date(at("08:00")) });
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("New reply in the conversation list", () => {
  it("does not call replies new that were there before the list started tracking", async () => {
    await render([chat("a", "07:30", "08:00")]);
    expect(row("a").textContent).toContain("preview of a");
    expect(row("a").textContent).not.toContain("New reply");
  });

  it("shows New reply in place of the preview, in the name too, until the conversation is opened", async () => {
    await render([chat("a", "07:30", "08:00"), chat("b", null, "08:00")], "b");
    await render([chat("a", "08:05", "08:06"), chat("b", null, "08:06")], "b");
    expect(row("a").textContent).toContain("New reply");
    expect(row("a").textContent).not.toContain("preview of a");
    expect(row("a").getAttribute("aria-label")).toMatch(/^Title a, New reply, /);
    expect(row("a").querySelector(".font-semibold")?.textContent).toBe("Title a");
    passUntil("08:07");
    await render([chat("a", "08:05", "08:07"), chat("b", null, "08:07")], "a");
    expect(row("a").textContent).not.toContain("New reply");
    await render([chat("a", "08:05", "08:08"), chat("b", null, "08:08")], "b");
    expect(row("a").textContent).toContain("preview of a");
  });

  it("does not mark a reply watched to its end when the list catches up after leaving", async () => {
    await render([chat("a", null, "08:00", "running", 1), chat("b", null, "08:00")], "a");
    passUntil("08:10");
    await render([chat("a", null, "08:00", "running", 1), chat("b", null, "08:00")], "b");
    await render([chat("a", "08:09", "08:11"), chat("b", null, "08:11")], "b");
    expect(row("a").textContent).not.toContain("New reply");
  });

  it("marks a reply that finished after leaving the conversation", async () => {
    await render([chat("a", null, "08:00", "running", 1), chat("b", null, "08:00")], "a");
    passUntil("08:10");
    await render([chat("a", null, "08:00", "running", 1), chat("b", null, "08:00")], "b");
    await render([chat("a", "08:12", "08:13"), chat("b", null, "08:13")], "b");
    expect(row("a").textContent).toContain("New reply");
  });

  it.each([
    ["ahead of", 60],
    ["behind", -60],
  ])("still tells before from after when this device's clock is %s the Gateway's", async (_label, minutes) => {
    const both = (a: ChatSessionRecord, observed: string) => [a, chat("b", null, observed)];
    vi.setSystemTime(Date.parse(at("08:00")) + minutes * 60_000);
    await render(both(chat("a", null, "08:00", "running", 1), "08:00"), "a");
    vi.advanceTimersByTime(10 * 60_000);
    await render(both(chat("a", null, "08:00", "running", 1), "08:00"), "b");
    await render(both(chat("a", "08:09", "08:11"), "08:11"), "b");
    expect(row("a").textContent).not.toContain("New reply");
    await render(both(chat("a", "08:12", "08:13"), "08:13"), "b");
    expect(row("a").textContent).toContain("New reply");
  });

  it("is not misled when the device's clock is corrected while Chat is open", async () => {
    vi.setSystemTime(new Date(at("07:00")));
    await render([chat("a", null, "08:00", "running", 1), chat("b", null, "08:00")], "a");
    vi.setSystemTime(new Date(at("08:00")));
    await render([chat("a", null, "08:01", "running", 1), chat("b", null, "08:01")], "a");
    await render([chat("a", null, "08:01", "running", 1), chat("b", null, "08:01")], "b");
    await render([chat("a", "08:12", "08:13"), chat("b", null, "08:13")], "b");
    expect(row("a").textContent).toContain("New reply");
  });

  it("records no visit before the Gateway's time is known", async () => {
    vi.setSystemTime(new Date(at("09:00")));
    await render([], "a");
    await setVisibility("hidden");
    expect(window.localStorage.getItem(KEY)).toBeNull();
    await render([chat("a", null, "08:00", "running", 1)], "a");
    await render([chat("a", "08:05", "08:06"), chat("b", null, "08:06")], "b");
    expect(row("a").textContent).toContain("New reply");
  });

  it("marks the selected conversation while something else covers it", async () => {
    await render([chat("a", null, "08:00", "running", 1)], "a");
    await render([chat("a", null, "08:00", "running", 1)], "a", true);
    await render([chat("a", "08:05", "08:06")], "a", true);
    expect(row("a").getAttribute("aria-label")).toMatch(/^Title a, New reply, /);
    await render([chat("a", "08:05", "08:06")], "a");
    expect(row("a").textContent).not.toContain("New reply");
  });

  it("does not count a reply that finished in the open conversation while the page was hidden as seen", async () => {
    await render([chat("a", "07:30", "08:00"), chat("b", null, "08:00")], "a");
    passUntil("08:01");
    await setVisibility("hidden");
    await render([chat("a", "08:05", "08:06"), chat("b", null, "08:06")], "a");
    expect(row("a").textContent).not.toContain("New reply");
    const stored = () => JSON.parse(window.localStorage.getItem(KEY)!).seen.a as number;
    expect(stored()).toBe(Date.parse(at("08:01")));
    await setVisibility("visible");
    expect(stored()).toBe(Date.parse(at("08:05")));
  });

  it("says nothing for a reply that failed, stopped early or is still being followed by more work", async () => {
    await render([chat("a", null, "08:00")]);
    await render([
      chat("failed", "08:05", "08:06", "failed"),
      chat("cancelled", "08:05", "08:06", "cancelled"),
      chat("busy", "08:05", "08:06", "completed", 1),
    ]);
    expect(container.textContent).not.toContain("New reply");
  });

  it("marks an incomplete reply too, and keeps saying that it is incomplete", async () => {
    await render([chat("a", null, "08:00")]);
    await render([chat("a", "08:05", "08:06", "partial")]);
    expect(row("a").getAttribute("aria-label")).toMatch(/^Title a, New reply, Last response incomplete/);
    expect(row("a").querySelector(".font-semibold")?.textContent).toBe("Title a");
    expect(row("a").textContent).toContain("Last response incomplete");
  });

  it("survives unreadable stored data", async () => {
    window.localStorage.setItem(KEY, "{broken");
    await render([chat("a", "07:30", "08:00")]);
    await render([chat("a", "08:05", "08:06")]);
    expect(row("a").textContent).toContain("New reply");
  });

  it("keeps the stored visits bounded without turning forgotten conversations new", async () => {
    await render([chat("a", null, "08:00")]);
    const base = Date.parse(at("08:00"));
    window.localStorage.setItem(
      KEY,
      JSON.stringify({
        since: base,
        seen: Object.fromEntries(Array.from({ length: MAX_SEEN_CONVERSATIONS }, (_, i) => [`s${i}`, base + i + 1])),
      }),
    );
    await act(async () => markConversationSeen("latest", base + 10_000));
    const stored = JSON.parse(window.localStorage.getItem(KEY)!);
    expect(Object.keys(stored.seen)).toHaveLength(MAX_SEEN_CONVERSATIONS);
    expect(stored.seen.s0).toBeUndefined();
    expect(stored.since).toBe(base + 1);
  });
});
