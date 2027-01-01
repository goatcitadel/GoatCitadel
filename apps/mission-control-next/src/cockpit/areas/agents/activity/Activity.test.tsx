// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentActivityPage, AgentActivityTotals, AgentRun, AgentRunDetail } from "@goatcitadel/contracts";
import * as api from "@goatcitadel/mission-control-shared/api/agent-activity";
import * as agentsApi from "@goatcitadel/mission-control-shared/api/operators-agents-files";
import * as chatApi from "@goatcitadel/mission-control-shared/api/chat";
import { prepareReadyDialogFixture } from "../../../../test/ready-dialog-fixture";
import { CockpitNavigationProvider } from "../../../app/CockpitNavigationProvider";
import { AgentsArea } from "../AgentsArea";
import { agentRecord } from "../agents.test-support";
import { activityHref, readActivityView, toFilters } from "./activity-filters";
import { describeTotals, describeToolCall, runCost, runTokens, totalCost } from "./activity-words";

prepareReadyDialogFixture();
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeWorkspaceId: "one", activeCitadelId: "personal", showTechnicalDetails: false }),
}));
vi.mock("@goatcitadel/mission-control-shared/api/agent-activity", () => ({
  fetchAgentActivity: vi.fn(),
  fetchAgentRun: vi.fn(),
  rateAgentRun: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/api/operators-agents-files", () => ({ fetchAgents: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/chat", async (original) => ({
  ...(await original<object>()),
  fetchChatProjects: vi.fn(),
}));
vi.mock("../testing/TestApproval", () => ({
  TestApproval: ({ approvalId, onDecided }: { approvalId: string; onDecided: () => void }) => (
    <button type="button" onClick={onDecided}>
      Decide {approvalId}
    </button>
  ),
}));
vi.mock("../../../data/use-model-label", () => ({
  useConfiguredProviders: () => [],
  useModelLabel: (_provider: string, model: string) => model,
  useProviderLabelLookup: () => () => undefined,
}));

const run = (change: Partial<AgentRun> = {}): AgentRun => ({
  executionId: "turn:one",
  agentId: "release",
  agentName: "Release reviewer",
  roleId: "release-reviewer",
  revision: 3,
  origin: "chat",
  assignment: "Check\n\nbuild B",
  status: "finished",
  sessionId: "chat-1",
  model: "big",
  createdAt: "2026-12-31T10:00:00.000Z",
  startedAt: "2026-12-31T10:00:00.000Z",
  finishedAt: "2026-12-31T10:00:07.000Z",
  durationMs: 7_000,
  costUsd: 0.25,
  costMissing: false,
  inputTokens: 1_200,
  outputTokens: 80,
  tokensMissing: false,
  toolCalls: 1,
  approvals: 1,
  ...change,
});
const detail = (change: Partial<AgentRunDetail> = {}): AgentRunDetail => ({
  ...run(),
  request: "Check build B, and say what is missing.",
  skills: ["workspace:release-notes"],
  tools: [{ toolName: "files.read", status: "called", approval: "approved" }],
  ...change,
});
const totals = (change: Partial<AgentActivityTotals> = {}): AgentActivityTotals => ({
  runs: 1,
  byStatus: { finished: 1 },
  costUsd: 0.25,
  costMissingRuns: 0,
  unbilledRuns: 0,
  inputTokens: 1_200,
  outputTokens: 80,
  tokensMissingRuns: 0,
  toolCalls: 1,
  approvals: 1,
  helpful: 0,
  notHelpful: 0,
  ...change,
});
const page = (items: AgentRun[], change: Partial<AgentActivityPage> = {}): AgentActivityPage => ({
  items,
  totals: totals({ runs: items.length, byStatus: items.length ? { finished: items.length } : {} }),
  options: { agents: [{ agentId: "release", name: "Release reviewer" }], models: ["big"] },
  ...change,
});

let root: Root, host: HTMLDivElement, client: QueryClient;
beforeEach(() => {
  vi.resetAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.mocked(api.fetchAgentActivity).mockResolvedValue(page([run()]));
  vi.mocked(api.fetchAgentRun).mockResolvedValue(detail());
  vi.mocked(agentsApi.fetchAgents).mockResolvedValue({ items: [agentRecord()] });
  vi.mocked(chatApi.fetchChatProjects).mockResolvedValue({
    items: [{ projectId: "p1", name: "Launch", workspaceId: "one", lifecycleStatus: "active" }],
  } as Awaited<ReturnType<typeof chatApi.fetchChatProjects>>);
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
});

async function open(href: string) {
  window.history.replaceState(null, "", href);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <CockpitNavigationProvider>
          <AgentsArea />
        </CockpitNavigationProvider>
      </QueryClientProvider>,
    ),
  );
}
const see = (text: string) => vi.waitFor(() => expect(document.body.textContent).toContain(text), { timeout: 3_000 });
const control = <T extends Element>(selector: string, name: string) =>
  vi.waitFor(() => {
    const found = [...document.querySelectorAll<T>(selector)].find(
      (node) => (node.getAttribute("aria-label") ?? node.textContent ?? "").trim() === name,
    );
    expect(found, name).toBeTruthy();
    return found!;
  });
const press = async (name: string) => {
  const found = await control<HTMLElement>("button,[role=switch],a", name);
  await act(async () => found.click());
};
async function choose(label: string, value: string) {
  const field = document.querySelector<HTMLSelectElement>(
    `#${CSS.escape((await control<HTMLLabelElement>("label", label)).htmlFor)}`,
  )!;
  const proto = field instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}
const lastFilters = () => vi.mocked(api.fetchAgentActivity).mock.calls.at(-1)![1];

it("lists runs with what they used, and never calls one a success", async () => {
  await open("/agents?view=activity");
  await see("Check build B");
  for (const text of [
    "1 run: 1 finished.",
    "$0.25",
    "1,200 in, 80 out",
    "Release reviewer · Asked in a chat",
    "7 s",
    "It doesn't mean the answer was right.",
  ])
    expect(document.body.textContent).toContain(text);
  expect(document.body.textContent).not.toMatch(/succe/iu);
  const { from, to, tests } = lastFilters();
  expect(Date.now() - Date.parse(from!)).toBeGreaterThan(6.9 * 86_400_000);
  expect(to).toBeUndefined();
  expect(tests).toBe(false);
});

it("keeps every filter in the address, and a run opened from there leads back to it", async () => {
  await open("/agents?view=activity");
  await see("Check build B");
  await choose("Agent", "release");
  await choose("Project", "p1");
  await choose("Status", "needs_you");
  await choose("Model", "big");
  await choose("When", "dates");
  await choose("From", "2026-12-30");
  await choose("To", "2026-12-31");
  await press("Include tests");
  const filters = {
    agentId: "release",
    projectId: "p1",
    status: "needs_you",
    model: "big",
    tests: true,
    from: new Date(2026, 11, 30).toISOString(),
    // The last day is included, to its end.
    to: new Date(2027, 0, 1).toISOString(),
  };
  await vi.waitFor(() => expect(lastFilters()).toEqual(filters));
  const list = window.location.search;
  await press("Check build B");
  await see("What it did");
  expect(window.location.search).toContain("run=turn%3Aone");
  await press("Back to Activity");
  await vi.waitFor(() => expect(window.location.search).toBe(list));
});

it("loads older runs, and keeps the totals of all of them", async () => {
  vi.mocked(api.fetchAgentActivity).mockImplementation(async (_workspace, _filters, options) =>
    options?.after
      ? { items: [run({ executionId: "turn:old", assignment: "The oldest" })] }
      : page([run()], { next: "cursor", totals: totals({ runs: 2, byStatus: { finished: 2 } }) }),
  );
  await open("/agents?view=activity");
  await see("2 runs: 2 finished.");
  await press("Show older runs");
  await see("The oldest");
  expect(document.body.textContent).toContain("2 runs: 2 finished.");
  expect(document.querySelectorAll("[aria-label=Runs] > li")).toHaveLength(2);
});

it("says when nothing matches, and shows everything again", async () => {
  vi.mocked(api.fetchAgentActivity).mockResolvedValue(page([]));
  await open("/agents?view=activity&status=failed");
  await see("No runs match these filters.");
  await press("Show everything");
  await vi.waitFor(() => expect(window.location.search).toBe("?view=activity&when=all&shell=cockpit"));
  expect(lastFilters().status).toBeUndefined();
});

it("offers another try when the list can't be read", async () => {
  vi.mocked(api.fetchAgentActivity).mockRejectedValueOnce(new Error("down"));
  await open("/agents?view=activity");
  await press("Try again");
  await see("Check build B");
});

it("opens an agent's activity from its menu, over all time", async () => {
  await open("/agents");
  const menu = await control<HTMLElement>("button", "More actions for Release reviewer");
  menu.focus();
  await act(async () => menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  const item = await control<HTMLElement>("[role=menuitem]", "Activity");
  await act(async () => item.click());
  await vi.waitFor(() => expect(window.location.search).toBe("?view=activity&agent=release&when=all&shell=cockpit"));
});

it("shows one run's evidence, and takes and removes a rating", async () => {
  await open(activityHref({}, "turn:one"));
  await see("Check build B, and say what is missing.");
  for (const text of ["Done, asked first, approved", "Release reviewer, version 3", "release-notes", "$0.25"])
    expect(document.body.textContent).toContain(text);
  expect((await control<HTMLAnchorElement>("a", "Open conversation")).getAttribute("href")).toContain(
    "sessionId=chat-1",
  );
  const rating = { rating: "not_helpful", note: "Too long", ratedAt: "2027-01-01T10:00:00.000Z" } as const;
  vi.mocked(api.rateAgentRun).mockResolvedValueOnce(detail({ rating }));
  await press("Not helpful");
  expect(api.rateAgentRun).toHaveBeenLastCalledWith("one", "turn:one", { rating: "not_helpful" });
  await vi.waitFor(async () =>
    expect((await control("button", "Not helpful")).getAttribute("aria-pressed")).toBe("true"),
  );
  await see("Save note");
  vi.mocked(api.rateAgentRun).mockResolvedValueOnce(detail());
  await press("Not helpful");
  expect(api.rateAgentRun).toHaveBeenLastCalledWith("one", "turn:one", { rating: null });
  await vi.waitFor(() => expect(document.body.textContent).not.toContain("Save note"));
  // The old note went with the old rating.
  await press("Helpful");
  expect(api.rateAgentRun).toHaveBeenLastCalledWith("one", "turn:one", { rating: "helpful" });
});

it("takes an approval in place, then reads the run again", async () => {
  vi.mocked(api.fetchAgentRun).mockResolvedValueOnce(
    detail({
      status: "needs_you",
      tools: [{ toolName: "files.write", status: "waiting", approval: "pending", approvalId: "a1" }],
    }),
  );
  await open(activityHref({}, "turn:one"));
  await see("Decide a1");
  expect(document.body.textContent).not.toContain("Open the conversation to answer.");
  await press("Decide a1");
  await see("Done, asked first, approved");
  expect(document.body.textContent).not.toContain("Decide a1");
});

it("asks for a rating only once a run has ended, and never for a test", async () => {
  vi.mocked(api.fetchAgentRun).mockResolvedValue(
    detail({
      status: "needs_you",
      durationMs: undefined,
      tools: [{ toolName: "files.write", status: "waiting", approval: "pending" }],
    }),
  );
  await open(activityHref({}, "turn:one"));
  await see("It is waiting for you.");
  await see("Waiting for you");
  expect(document.body.textContent).not.toContain("Was this helpful?");
  vi.mocked(api.fetchAgentRun).mockResolvedValue(detail({ origin: "test", testId: "t1", sessionId: undefined }));
  await act(async () => client.invalidateQueries());
  expect((await control<HTMLAnchorElement>("a", "Open the test")).getAttribute("href")).toContain("testId=t1");
  expect(document.body.textContent).not.toContain("Was this helpful?");
});

it("says when a run can't be opened, with the way back", async () => {
  vi.mocked(api.fetchAgentRun).mockRejectedValue(new Error("gone"));
  await open(activityHref({ agent: "release" }, "turn:gone"));
  await see("This run couldn't be opened");
  await press("Back to Activity");
  await vi.waitFor(() => expect(window.location.search).toBe("?view=activity&agent=release&shell=cockpit"));
});

it("ignores an address it can't read, and covers a day when the clocks change", () => {
  const view = readActivityView(new URLSearchParams("status=succeeded&when=9&from=yesterday&tests=yes"));
  expect(view).toMatchObject({ status: undefined, period: "7", from: undefined, tests: false });
  const filters = toFilters({ period: "dates", tests: false, from: "2026-11-01", to: "2026-11-01" });
  expect(new Date(filters.to!).getDate()).toBe(2);
  expect(new Date(filters.to!).getHours()).toBe(0);
});

it("words costs by what is known", () => {
  const cost = (change: Partial<AgentRun>) => runCost(run({ costUsd: undefined, ...change }));
  expect(runTokens(run())).toBe("1,200 in, 80 out");
  expect(runTokens(run({ tokensMissing: true }))).toBe("At least 1,200 in, 80 out");
  expect(cost({ costMissing: true })).toBe("Cost unknown");
  expect(cost({ costMissing: true, costUsd: 0.1 })).toBe("At least $0.10");
  expect(cost({ unbilled: "local" })).toBe("Ran on this computer");
  expect(cost({ unbilled: "subscription" })).toBe("Covered by a subscription");
  expect(cost({ status: "failed" })).toBe("No model was used");
  expect(cost({ status: "running" })).toBeUndefined();
  expect(totalCost(totals({ runs: 3, costMissingRuns: 1, unbilledRuns: 1 }))).toEqual({
    value: "At least $0.25",
    hint: "Unknown for 1 run. 1 run on a subscription or this computer",
  });
  expect(totalCost(totals({ costUsd: undefined, costMissingRuns: 1 }))).toEqual({ value: "Unknown" });
  expect(totalCost(totals({ costUsd: undefined, unbilledRuns: 1 })).value).toBe("None");
  expect(describeTotals(totals({ runs: 4, byStatus: { failed: 1, finished: 3 } }))).toBe(
    "4 runs: 3 finished, 1 failed.",
  );
  expect(describeToolCall({ toolName: "x", status: "refused", approval: "rejected", reason: "Not now." })).toBe(
    "Refused, asked first, rejected. Not now.",
  );
});
