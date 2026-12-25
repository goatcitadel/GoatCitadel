// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ChatLearnedSkill } from "@goatcitadel/contracts";
import { emitRefresh } from "@goatcitadel/mission-control-shared/state/refresh-bus";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatLearnedSkillNotices } from "./ChatLearnedSkillNotice";

const api = vi.hoisted(() => ({ fetchChatLearnedSkills: vi.fn(), changeChatLearnedSkill: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/chat-learning", () => api);

const scope = { workspaceId: "default", sessionId: "chat-1" };
const learned: ChatLearnedSkill = {
  candidateId: "c1",
  versionId: "v1",
  revision: 2,
  turnId: "turn-2",
  name: "weekly-report",
  state: "switched_on_automatically",
  reason: "It came from this chat and passed the safety checks. It hasn't been tested on new tasks.",
  instructions: "Start with the numbers.",
};

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
let items: ChatLearnedSkill[];

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  items = [learned];
  api.fetchChatLearnedSkills.mockReset().mockImplementation(async () => ({ items: structuredClone(items) }));
  api.changeChatLearnedSkill.mockReset().mockImplementation(async (_scope, _skill, action: string) => {
    items = [{ ...learned, revision: 3, state: action === "undo" ? "undone" : "switched_on", reason: undefined }];
    return { status: "done" };
  });
});

afterEach(() => {
  act(() => root.unmount());
  client.clear();
  container.remove();
});

const text = () => container.textContent ?? "";
const button = () => container.querySelector("button");
async function show(turnIds = ["turn-2"], readOnly = false) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        {turnIds.map((turnId) => (
          <section key={turnId} id={turnId}>
            <ChatLearnedSkillNotices {...scope} turnId={turnId} readOnly={readOnly} />
          </section>
        ))}
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(text()).toContain("weekly-report"));
}

it("shows without opening anything, under the turn it came from, with one read for the chat", async () => {
  await show(["turn-1", "turn-2", "turn-3"]);
  expect(container.querySelector("#turn-2")!.textContent).toContain("Learned: weekly-report, switched on");
  expect(container.querySelector("#turn-2")!.textContent).toContain("It hasn't been tested on new tasks.");
  expect(container.querySelector("#turn-1")!.textContent).toBe("");
  expect(container.querySelector("#turn-3")!.textContent).toBe("");
  expect(api.fetchChatLearnedSkills).toHaveBeenCalledExactlyOnceWith("chat-1", "default");
});

it("undoes with one click, ignores a double click and moves focus to the result", async () => {
  await show();
  expect(button()!.getAttribute("aria-label")).toBe("Undo: weekly-report");
  button()!.focus();
  await act(async () => {
    button()!.click();
    button()!.click();
  });
  await vi.waitFor(() => expect(text()).toContain("Undone. weekly-report is off."));
  expect(text()).toContain("Chat won’t use it.");
  expect(api.changeChatLearnedSkill).toHaveBeenCalledExactlyOnceWith(scope, learned, "undo");
  expect(button()).toBeNull();
  expect(document.activeElement).toBe(container.querySelector('p[tabindex="-1"]'));
});

it.each([
  ["off", "Learned: weekly-report, off", "This chat used a web page, a file or other outside content."],
  ["archived", "Learned: weekly-report, archived", "It wasn't used for 30 days."],
] as const)("offers Switch on for a skill that is %s", async (state, title, reason) => {
  items = [{ ...learned, state, reason }];
  await show();
  expect(text()).toContain(title);
  expect(text()).toContain(reason);
  expect(button()!.textContent).toBe("Switch on");
  await act(async () => button()!.click());
  await vi.waitFor(() => expect(text()).toContain("Learned: weekly-report, switched on"));
  expect(api.changeChatLearnedSkill).toHaveBeenCalledExactlyOnceWith(
    scope,
    expect.objectContaining({ versionId: "v1", revision: 2 }),
    "switch-on",
  );
  expect(document.activeElement).toBe(container.querySelector('p[tabindex="-1"]'));
});

it("keeps the notice and its button when Undo fails", async () => {
  api.changeChatLearnedSkill.mockRejectedValueOnce(new Error("offline"));
  await show();
  await act(async () => button()!.click());
  await vi.waitFor(() =>
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Could not confirm the change. Try again."),
  );
  expect(text()).toContain("Learned: weekly-report, switched on");
  expect(button()!.disabled).toBe(false);
});

it("links to the approval when the install asks separately", async () => {
  api.changeChatLearnedSkill.mockResolvedValueOnce({ status: "waiting", approvalId: "approval/one?two" });
  await show();
  await act(async () => button()!.click());
  await vi.waitFor(() => expect(text()).toContain("This change needs a separate approval."));
  const link = [...container.querySelectorAll("a")].find((item) => item.textContent === "Review it");
  expect(link?.getAttribute("href")).toBe("/inbox?item=approval%3Aapproval%2Fone%3Ftwo&workspaceId=default");
  expect(text()).toContain("switched on");
  // Approved in the Inbox.
  items = [{ ...learned, revision: 3, state: "undone", reason: undefined }];
  await act(async () => emitRefresh("skills", { reason: "test" }));
  await vi.waitFor(() => expect(text()).toContain("Undone. weekly-report is off."));
  expect(text()).not.toContain("separate approval");
});

it("offers no button for a skill that can't be switched on", async () => {
  items = [{ ...learned, state: "off", canSwitchOn: false, reason: "The work it came from has changed." }];
  await show();
  expect(text()).toContain("The work it came from has changed.");
  expect(button()).toBeNull();
});

it("shows what it learned, and gives a read-only viewer no button", async () => {
  await show(["turn-2"], true);
  const details = container.querySelector("details")!;
  expect(details.querySelector("summary")!.textContent).toBe("What it learned");
  await act(async () => {
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
  await vi.waitFor(() => expect(details.textContent).toContain("Start with the numbers."), { timeout: 15_000 });
  expect(button()).toBeNull();
});

it("reads once when skills change, however many turns are on screen", async () => {
  items = [{ ...learned, state: "off" }];
  await show(["turn-1", "turn-2", "turn-3"]);
  items = [learned];
  await act(async () => emitRefresh("skills", { reason: "test" }));
  await vi.waitFor(() => expect(text()).toContain("switched on"));
  expect(api.fetchChatLearnedSkills).toHaveBeenCalledTimes(2);
});

const improvement = {
  changes: [{ section: "Steps", removed: ["Start with the numbers."], added: ["Start with the totals."] }],
};
const summaries = () => [...container.querySelectorAll("summary")].map((item) => item.textContent);

it("says what an improvement changed and why, and Undo puts the version before it back", async () => {
  items = [{ ...learned, reason: "You asked for totals first, so it now starts with them.", improvement }];
  api.changeChatLearnedSkill.mockImplementationOnce(async () => {
    items = [{ ...learned, revision: 3, state: "restored", reason: undefined, improvement }];
    return { status: "done" };
  });
  await show();
  expect(container.querySelector('p[tabindex="-1"]')!.textContent).toBe("Improved: weekly-report");
  expect(text()).toContain("You asked for totals first, so it now starts with them.");
  expect(summaries()).toEqual(["What changed", "Full instructions"]);
  const changed = container.querySelector("details")!;
  expect(changed.textContent).toContain("Steps");
  expect(changed.querySelector("del")!.textContent).toBe("Removed: Start with the numbers.");
  expect(changed.querySelector("ins")!.textContent).toBe("Added: Start with the totals.");
  expect(button()!.getAttribute("aria-label")).toBe("Undo: weekly-report");
  await act(async () => button()!.click());
  await vi.waitFor(() => expect(text()).toContain("Undone. weekly-report is back to the version before."));
  expect(text()).toContain("Later improvements to this skill will wait for you.");
  expect(button()).toBeNull();
  expect(summaries()).toEqual([]);
  expect(document.activeElement).toBe(container.querySelector('p[tabindex="-1"]'));
});

it("offers a waiting improvement with one click, and says when a safety check held it back", async () => {
  items = [{ ...learned, state: "off", reason: "A chat it came from used a web page.", improvement }];
  await show();
  expect(text()).toContain("Improvement ready: weekly-report");
  expect(text()).toContain("A chat it came from used a web page.");
  expect(text()).toContain("Chat keeps using the current version until you choose this one.");
  expect(summaries()).toEqual(["What changed", "Full instructions"]);
  expect(button()!.textContent).toBe("Use it");
  expect(button()!.getAttribute("aria-label")).toBe("Use it: weekly-report");
  await act(async () => button()!.click());
  expect(api.changeChatLearnedSkill).toHaveBeenCalledExactlyOnceWith(
    scope,
    expect.objectContaining({ versionId: "v1" }),
    "switch-on",
  );
});

it("doesn't call an improvement ready when it can't be used any more", async () => {
  items = [{ ...learned, state: "off", canSwitchOn: false, reason: "The work it came from has changed.", improvement }];
  await show();
  expect(text()).toContain("Improvement to weekly-report, off");
  expect(text()).toContain("The work it came from has changed.");
  expect(text()).not.toContain("until you choose this one");
  expect(button()).toBeNull();
});
