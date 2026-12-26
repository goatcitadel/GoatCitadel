// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatGoalRunRecord, ChatSessionRecord } from "@goatcitadel/contracts";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/client";
import {
  changeChatGoalRun,
  fetchChatGoalRun,
  startChatGoalRun,
} from "@goatcitadel/mission-control-shared/api/chat-goal-runs";
import { emitRefresh, subscribeRefresh } from "@goatcitadel/mission-control-shared/state/refresh-bus";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import { ChatGoal } from "./ChatGoal";
import { ChatGoalSlot } from "./ChatGoalSlot";
import { parseGoalLimit } from "./chat-goal-text";
import { closeChatGoalForm, openChatGoalForm, useChatGoalUi } from "./chat-goal-ui";

vi.mock("@goatcitadel/mission-control-shared/api/chat-goal-runs", () => ({
  changeChatGoalRun: vi.fn(),
  fetchChatGoalRun: vi.fn(),
  startChatGoalRun: vi.fn(),
}));
const fetchRun = vi.mocked(fetchChatGoalRun);
const change = vi.mocked(changeChatGoalRun);
const startRun = vi.mocked(startChatGoalRun);

let root: Root;
let host: HTMLDivElement;
let client: QueryClient;

const goal = (overrides: Partial<ChatGoalRunRecord> = {}): ChatGoalRunRecord => ({
  goalId: "g1",
  sessionId: "s1",
  workspaceId: "default",
  goal: "Make the tests pass",
  checkCommand: "pnpm test",
  status: "running",
  costUsd: 0.42,
  sameFailureCount: 1,
  noProgressCount: 0,
  lastTurnId: "t4",
  revision: 5,
  createdAt: "2026-12-24T10:00:00.000Z",
  updatedAt: "2026-12-24T10:05:00.000Z",
  ...overrides,
});
const failed = { passed: false, exitCode: 1, output: "1 test failed", checkedAt: "2026-12-24T10:05:00.000Z" };

const LIMIT = "Use at most, in dollars (optional)";
const LIMITED = { budgetPerRunUsd: 3, costLimitUsd: 3 };

function RunningProbe() {
  return <output data-running>{useChatGoalUi().runningSessionId ?? "none"}</output>;
}

/** Lets queued work and what it queues in turn finish. Counts rounds, not time, so a slow machine changes nothing. */
async function settle() {
  for (let round = 0; round < 10; round += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function render(props: Partial<Parameters<typeof ChatGoal>[0]> = {}) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <CockpitNavigationProvider>
          <ChatGoal sessionId="s1" workspaceId="default" latestTurnId="t4" readOnly={false} {...props} />
          <RunningProbe />
          <textarea id="cockpit-chat-draft" />
        </CockpitNavigationProvider>
      </QueryClientProvider>,
    ),
  );
  await act(async () => {
    await import("./ChatGoalCard");
    await settle();
  });
}
const button = (label: string) =>
  [...host.querySelectorAll("button")].find((item) => item.textContent === label) as HTMLButtonElement;
const click = (label: string) =>
  act(async () => {
    button(label).click();
    await settle();
  });
async function type(label: string, value: string) {
  const id = [...host.querySelectorAll("label")].find((item) => item.textContent === label)?.htmlFor ?? "";
  const input = host.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(`[id="${id}"]`)!;
  const prototype = Object.getPrototypeOf(input) as object;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event(input.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  fetchRun.mockResolvedValue({ checksAvailable: true, goalRun: null });
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
    closeChatGoalForm();
  });
  client.clear();
  host.remove();
  vi.resetAllMocks();
});

it.each([null, goal({ status: "ended" })])("shows nothing without a goal in progress", async (goalRun) => {
  fetchRun.mockResolvedValue({ checksAvailable: true, goalRun });
  await render();
  expect(host.querySelector("section")).toBeNull();
});

it("offers another try when the first read fails, and says it is loading meanwhile", async () => {
  fetchRun.mockRejectedValueOnce(new Error("offline"));
  await render();
  await act(async () => openChatGoalForm("s1"));
  expect(host.textContent).toContain("Goals could not be loaded.");
  let answer!: (value: Awaited<ReturnType<typeof fetchChatGoalRun>>) => void;
  fetchRun.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  await click("Try again");
  expect(host.querySelector('[aria-busy="true"]')?.textContent).toBe("Loading goal…");
  expect(button("Try again")).toBeUndefined();
  await act(async () => {
    answer({ checksAvailable: true, goalRun: null });
    await settle();
  });
  expect(button("Start")).toBeDefined();
});

it("starts a goal with exactly what the form says", async () => {
  startRun.mockResolvedValue({ checksAvailable: true, goalRun: goal({ costUsd: 0 }) });
  await render();
  await act(async () => openChatGoalForm("s1"));
  expect(document.activeElement?.tagName).toBe("TEXTAREA");
  expect(button("Start").disabled).toBe(true);
  expect(host.textContent).toContain("Starting the goal allows it for this goal only.");
  await type("Goal", " Make the tests pass ");
  await type("Command that must pass (optional)", " pnpm test ");
  await type(LIMIT, "250");
  expect(host.textContent).toContain("runs exactly this command after each reply");
  expect(host.textContent).not.toContain("Stop after");
  await click("Start");
  expect(startRun).toHaveBeenCalledWith("s1", {
    goal: "Make the tests pass",
    checkCommand: "pnpm test",
    budgetUsd: 250,
  });
  expect(host.querySelector("form")).toBeNull();
  expect(host.querySelector("section")?.textContent).toContain("Goal: Make the tests pass");
  expect(host.querySelector("[role=status]")?.textContent).toBe("Goal started");
  expect(host.querySelector("[data-running]")?.textContent).toBe("s1");
});

it("does not offer a command while the shell setting is off, and still starts without one", async () => {
  fetchRun.mockResolvedValue({ checksAvailable: false, goalRun: null });
  startRun.mockResolvedValue({ checksAvailable: false, goalRun: goal({ checkCommand: undefined }) });
  await render();
  await act(async () => openChatGoalForm("s1"));
  expect(host.querySelector<HTMLInputElement>("input")?.disabled).toBe(true);
  expect(host.querySelector("a")?.getAttribute("href")).toContain("/settings/safety");
  await type("Goal", "Tidy the notes");
  await click("Start");
  expect(startRun).toHaveBeenCalledWith("s1", { goal: "Tidy the notes" });
});

it.each([
  ["", { ok: true }],
  [" 5 ", { ok: true, budgetUsd: 5 }],
  ["$2.50", { ok: true, budgetUsd: 2.5 }],
  ["0", { ok: false }],
  ["0.001", { ok: false }],
  ["-3", { ok: false }],
  ["2,50", { ok: false }],
  ["1e3", { ok: false }],
  ["ten", { ok: false }],
])("reads the limit %j", (text, expected) => expect(parseGoalLimit(text)).toEqual(expected));

it("does not start a goal when the limit is not an amount", async () => {
  startRun.mockResolvedValue({ checksAvailable: true, goalRun: goal() });
  await render();
  await act(async () => openChatGoalForm("s1"));
  await type("Goal", "Tidy the notes");
  await type(LIMIT, "ten");
  await click("Start");
  expect(startRun).not.toHaveBeenCalled();
  expect(host.querySelector("[role=alert]")?.textContent).toBe(
    "Enter an amount such as 5 or 2.50, or leave it empty for no limit.",
  );
  expect((document.activeElement as HTMLInputElement).value).toBe("ten");
  await type(LIMIT, "");
  expect(host.querySelector("[role=alert]")).toBeNull();
  await click("Start");
  expect(startRun).toHaveBeenCalledWith("s1", { goal: "Tidy the notes" });
});

it("keeps the form and says why when the Gateway refuses the goal", async () => {
  startRun.mockRejectedValue(
    new ApiRequestError("API error 409", {
      kind: "http",
      method: "POST",
      path: "/goal-runs",
      status: 409,
      body: { error: "Automatic work is paused, so a goal can't run. Turn it on in Settings › Safety." },
      bodyText: "",
    }),
  );
  await render();
  await act(async () => openChatGoalForm("s1"));
  await type("Goal", "Tidy the notes");
  await click("Start");
  expect(host.querySelector("[role=alert]")?.textContent).toBe(
    "Automatic work is paused, so a goal can't run. Turn it on in Settings › Safety.",
  );
  expect(host.querySelector("textarea")?.value).toBe("Tidy the notes");
});

it("closes the form on Cancel and Escape and goes back to the message box", async () => {
  await render();
  await act(async () => openChatGoalForm("s1"));
  await click("Cancel");
  expect(host.querySelector("form")).toBeNull();
  expect(document.activeElement?.id).toBe("cockpit-chat-draft");
  await act(async () => openChatGoalForm("s1"));
  await act(async () =>
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
  );
  expect(host.querySelector("form")).toBeNull();
});

it("shows progress and the last failed check, and pauses", async () => {
  fetchRun.mockResolvedValue({ checksAvailable: true, goalRun: goal({ lastCheck: failed }) });
  change.mockResolvedValue({ checksAvailable: true, goalRun: goal({ status: "paused", reason: "paused_by_you" }) });
  await render();
  expect(host.textContent).toContain("Working · $0.42 used · Last check failed");
  expect(host.querySelector("pre")?.textContent).toBe("pnpm test\n1 test failed");
  await click("Pause");
  expect(change).toHaveBeenCalledWith("s1", "g1", "pause");
  expect(host.querySelector("[role=status]")?.textContent).toBe("Goal paused");
  expect(document.activeElement?.textContent).toBe("Goal paused");
  expect(host.querySelector("[data-running]")?.textContent).toBe("none");
});

it("shows how much of a limit is used", async () => {
  fetchRun.mockResolvedValue({ checksAvailable: true, goalRun: goal({ ...LIMITED, lastCheck: failed }) });
  await render();
  expect(host.textContent).toContain("Working · $0.42 of $3 used · Last check failed");
  expect(host.querySelector("section")?.textContent).not.toMatch(/\bsteps?\b/iu);
});

it("only offers more money when that is what Keep going gives", async () => {
  for (const state of [
    { reason: "needs_you", detail: "Which database?" },
    // A reply that is still to be checked comes first, so its limit stays as it is.
    { reason: "check_blocked", detail: "Policy denies it.", costUsd: 3.1 },
  ] as const) {
    fetchRun.mockResolvedValue({ checksAvailable: true, goalRun: goal({ status: "paused", ...LIMITED, ...state }) });
    client.clear();
    await render({ sessionId: state.reason });
    expect(host.querySelector("section")?.textContent).toContain(state.detail);
    expect(host.querySelector("section")?.textContent).not.toContain("Keep going allows");
  }
});

it.each([
  [
    { reason: "same_failure", lastCheck: { ...failed, output: "FAIL add\nexpected 2 to be 3\n" } },
    "Goal paused: the check failed the same way 3 times",
    "expected 2 to be 3",
  ],
  [{ reason: "no_progress" }, "Goal paused: its last 3 replies brought nothing new", ""],
  [
    { reason: "budget_used", costUsd: 3.1, ...LIMITED },
    "Goal paused: $3.10 of $3 used",
    "Keep going allows another $3.",
  ],
  [
    { reason: "needs_you", detail: "Which database?", costUsd: 3.1, ...LIMITED },
    "Goal paused: it needs something from you",
    "Which database?\nKeep going allows another $3.",
  ],
  [{ reason: "needs_you", detail: "Which database?" }, "Goal paused: it needs something from you", "Which database?"],
  [{ reason: "step_stopped" }, "Goal paused: you stopped the reply", ""],
  [{ reason: "step_failed" }, "Goal paused: a reply did not finish", ""],
  [
    { reason: "check_blocked", detail: "Policy denies it." },
    "Goal paused: the check could not run",
    "Policy denies it.",
  ],
] as const)("says why it paused: %o", async (state, title, detail) => {
  fetchRun.mockResolvedValue({ checksAvailable: true, goalRun: goal({ status: "paused", ...state }) });
  change.mockResolvedValue({ checksAvailable: true, goalRun: goal() });
  await render();
  expect(host.querySelector("section")?.textContent).toContain(title);
  expect(host.querySelector("section")?.textContent).toContain(detail);
  expect(host.querySelector("section")?.textContent).not.toMatch(/\bsteps?\b/iu);
  await click("Keep going");
  expect(change).toHaveBeenCalledWith("s1", "g1", "keep_going");
});

it("ends a goal and returns to the message box", async () => {
  fetchRun.mockResolvedValue({ checksAvailable: true, goalRun: goal() });
  change.mockResolvedValue({ checksAvailable: true, goalRun: goal({ status: "ended" }) });
  await render();
  await click("End goal");
  expect(host.querySelector("section")).toBeNull();
  expect(document.activeElement?.id).toBe("cockpit-chat-draft");
});

it("shows a finished goal only until the chat moves on, and never calls an unchecked goal checked", async () => {
  const done = goal({ status: "done", reason: "check_passed", costUsd: 0.81 });
  fetchRun.mockResolvedValue({ checksAvailable: true, goalRun: done });
  await render();
  expect(host.querySelector("section")?.textContent).toContain("Goal done: the check passed");
  expect(host.querySelector("section")?.textContent).toContain("pnpm test · $0.81 used");
  expect(button("End goal")).toBeUndefined();
  await render({ latestTurnId: "t5" });
  expect(host.querySelector("section")).toBeNull();
  fetchRun.mockResolvedValue({
    checksAvailable: true,
    goalRun: { ...done, reason: "not_checked", checkCommand: undefined, lastTurnId: "t5" },
  });
  await act(async () => {
    emitRefresh("chat", { reason: "turn", sessionId: "s1" });
    await settle();
  });
  expect(host.querySelector("section")?.textContent).toContain("Goal finished, not checked");
  expect(host.querySelector("section")?.textContent).toContain("There was no command to confirm it.");
});

it("asks the chat to show a step the Gateway started, a few times at most", async () => {
  const signals = vi.fn();
  const stop = subscribeRefresh("chat", signals);
  fetchRun.mockResolvedValue({ checksAvailable: true, goalRun: goal({ lastTurnId: "t5" }) });
  await render();
  expect(signals).toHaveBeenCalledOnce();
  expect(signals.mock.calls[0]![0]).toMatchObject({ eventType: "chat_thread_updated", sessionId: "s1" });
  for (let read = 0; read < 5; read += 1) {
    await act(async () => {
      await client.refetchQueries({ queryKey: ["chat"] });
      await new Promise((resolve) => setTimeout(resolve, 2));
    });
  }
  expect(signals).toHaveBeenCalledTimes(3);
  await render({ latestTurnId: "t5" });
  expect(signals).toHaveBeenCalledTimes(3);
  stop();
});

it("reads no goal for an empty chat until its form is asked for, and none for a channel conversation", async () => {
  const draw = (session: object, latestTurnId?: string) =>
    act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CockpitNavigationProvider>
            <ChatGoalSlot
              hidden={false}
              session={session as ChatSessionRecord}
              activeWorkspaceId="default"
              latestTurnId={latestTurnId}
              composerProps={{ historicalReadOnly: false }}
            />
          </CockpitNavigationProvider>
        </QueryClientProvider>,
      );
      await settle();
    });
  await draw({ sessionId: "s1", scope: "external" }, "t1");
  await draw({ sessionId: "s1", scope: "mission" });
  expect(fetchRun).not.toHaveBeenCalled();
  await act(async () => openChatGoalForm("s1"));
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(host.querySelector("form")).not.toBeNull();
  });
  // Another chat never inherits the open form.
  await draw({ sessionId: "s2", scope: "mission" });
  expect(host.querySelector("form")).toBeNull();
  await draw({ sessionId: "s1", scope: "mission" });
  expect(host.querySelector("form")).toBeNull();
});

it("answers a request for a new goal with the one already open", async () => {
  fetchRun.mockResolvedValue({ checksAvailable: true, goalRun: goal() });
  await render();
  await act(async () => openChatGoalForm("s1"));
  expect(host.querySelector("form")).toBeNull();
  expect(document.activeElement?.textContent).toBe("Goal: Make the tests pass");
});

it("takes no actions while an older version of the chat is on screen", async () => {
  fetchRun.mockResolvedValue({ checksAvailable: true, goalRun: goal() });
  await render({ readOnly: true });
  expect(host.querySelectorAll("section button")).toHaveLength(0);
});
