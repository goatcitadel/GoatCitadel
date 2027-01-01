// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import {
  AgentTestRunInputSchema,
  DEFAULT_AGENT_TEST_CRITERIA,
  type AgentTestResult,
  type AgentTestRun,
} from "@goatcitadel/contracts";
import * as agentsApi from "@goatcitadel/mission-control-shared/api/operators-agents-files";
import { getGatewayCallerScope, setGatewayCallerScope } from "@goatcitadel/mission-control-shared/api/access-scope";
import * as api from "@goatcitadel/mission-control-shared/api/agent-tests";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { __resetSessionDraftsForTests } from "../../../../features/native-routes/library/session-drafts";
import { __resetFormDirtyRegistryForTests } from "../../../../features/native-routes/library/use-form-dirty";
import { prepareReadyDialogFixture } from "../../../../test/ready-dialog-fixture";
import { CockpitNavigationProvider } from "../../../app/CockpitNavigationProvider";
import { AgentsArea } from "../AgentsArea";
import { EMPTY_SETUP, savedCandidate, withCandidate, withModel } from "./test-setup";
import { agentRecord } from "../agents.test-support";

prepareReadyDialogFixture();
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeWorkspaceId: "one", activeCitadelId: "personal", showTechnicalDetails: false }),
}));
vi.mock("@goatcitadel/mission-control-shared/api/operators-agents-files", () => ({
  fetchAgents: vi.fn(),
  fetchAgent: vi.fn(),
  fetchAgentRuntimePreview: vi.fn(),
  fetchAgentRevisions: vi.fn(),
  fetchAgentRevision: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/api/agent-tests", () => ({
  fetchAgentTests: vi.fn(),
  fetchAgentTest: vi.fn(),
  startAgentTest: vi.fn(),
  stopAgentTest: vi.fn(),
  deleteAgentTest: vi.fn(),
  reviewAgentTest: vi.fn(),
  askAgentTestOpinion: vi.fn(),
  estimateAgentTest: vi.fn(),
  fetchAgentTestCases: vi.fn(),
  saveAgentTestCase: vi.fn(),
  deleteAgentTestCase: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/hooks/useProviderModelCatalog", () => ({
  useProviderModelCatalog: () => ({
    providers: [{ providerId: "acme", label: "Acme", hasApiKey: true, defaultModel: "big", models: ["big"] }],
    loadModelsForProvider: async () => undefined,
  }),
}));
vi.mock("../../../data/use-model-label", () => ({
  useConfiguredProviders: () => [],
  useModelLabel: (_provider: string, model: string) => model,
  useProviderLabelLookup: () => () => undefined,
}));
vi.mock("../../../data/capability-skills-query", () => ({
  skillListQuery: () => ({ queryKey: ["skills"], queryFn: async () => ({ items: [] }) }),
}));
vi.mock("../../../data/capability-tools-query", () => ({
  toolListQuery: () => ({ queryKey: ["tools"], queryFn: async () => ({ groups: [] }) }),
}));
vi.mock("../../chat/use-chat-model-labels", () => ({ useChatModelLabels: () => (model: string) => model }));
vi.mock("./TestApproval", () => ({
  TestApproval: ({ approvalId, onDecided }: { approvalId: string; onDecided: () => void }) => (
    <button type="button" onClick={onDecided}>
      Decide {approvalId}
    </button>
  ),
}));

const answer = (label: string, change: Partial<AgentTestResult> = {}): AgentTestResult => ({
  resultId: `r-${label}`,
  label,
  status: "finished",
  answer: `Answer text ${label}`,
  toolCalls: [],
  ...change,
});
const testRun = (change: Partial<AgentTestRun> = {}): AgentTestRun => ({
  runId: "run-1",
  workspaceId: "one",
  assignment: "Find the risk.",
  criteria: [...DEFAULT_AGENT_TEST_CRITERIA],
  level: "answer_only",
  blind: true,
  namesHidden: true,
  status: "finished",
  results: [answer("A"), answer("B")],
  reviews: [],
  createdAt: "2026-12-31T10:00:00.000Z",
  finishedAt: "2026-12-31T10:01:00.000Z",
  ...change,
});
const shownRun = (change: Partial<AgentTestRun> = {}) =>
  testRun({
    namesHidden: false,
    results: [
      answer("A", {
        candidate: { kind: "agent", name: "Release reviewer", agentId: "release", revision: 6 },
        instructions: "Read the ledger first.",
        providerId: "acme",
        model: "big",
        latencyMs: 2_000,
        inputTokens: 1_200,
        outputTokens: 300,
        costUsd: 0.05,
        costIsListPrice: true,
        skills: [],
      }),
      answer("B", {
        candidate: { kind: "none", name: "Goatherder", model: { providerId: "acme", model: "big" }, modelChosen: true },
        instructions: null,
        skills: [],
        outdated: "model_changed",
      }),
    ],
    ...change,
  });

const mine = agentRecord({
  specialist: {
    whenToUse: "Always",
    approach: "Read",
    verification: "Cite",
    boundaries: "Report only",
    handoff: "Findings",
  },
});
let root: Root, host: HTMLDivElement, client: QueryClient;
beforeEach(() => {
  vi.resetAllMocks();
  __resetFormDirtyRegistryForTests();
  __resetSessionDraftsForTests();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.mocked(agentsApi.fetchAgents).mockResolvedValue({ items: [mine] });
  vi.mocked(agentsApi.fetchAgent).mockResolvedValue(mine);
  vi.mocked(agentsApi.fetchAgentRevisions).mockResolvedValue({ items: [] });
  vi.mocked(api.fetchAgentTests).mockResolvedValue({ items: [] });
  vi.mocked(api.fetchAgentTestCases).mockResolvedValue({ items: [] });
  vi.mocked(api.estimateAgentTest).mockResolvedValue({ costUsd: 0.08, unpriced: 0, basis: "typical" });
  vi.mocked(api.startAgentTest).mockResolvedValue(testRun());
  vi.mocked(api.fetchAgentTest).mockResolvedValue(testRun());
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
const visible = <T extends Element>(selector: string) =>
  [...document.querySelectorAll<T>(selector)].filter((node) => !node.closest('[aria-hidden="true"]'));
const nameOf = (node: Element) => (node.getAttribute("aria-label") ?? node.textContent ?? "").trim();
const button = (name: string) =>
  visible<HTMLButtonElement>("button,[role=switch]").find((item) => nameOf(item) === name);
async function click(name: string) {
  const found = await vi.waitFor(() => {
    const match = button(name);
    expect(match, `button "${name}"`).toBeTruthy();
    expect(match!.disabled, `"${name}" is off`).toBe(false);
    return match!;
  });
  await act(async () => found.click());
}
const see = (text: string) => vi.waitFor(() => expect(document.body.textContent).toContain(text), { timeout: 3_000 });
async function write(label: string, value: string) {
  const field = visible<HTMLTextAreaElement | HTMLInputElement>("textarea,input").find(
    (item) =>
      item.getAttribute("aria-label") === label ||
      document.querySelector(`label[for="${item.id}"]`)?.textContent?.startsWith(label),
  )!;
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function choose(label: string, value: string) {
  const select = visible<HTMLSelectElement>("select").find(
    (item) => document.querySelector(`label[for="${item.id}"]`)?.textContent === label,
  )!;
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
const article = (name: string) => document.querySelector(`article[aria-label="${name}"]`)!;
const score = async (label: string, value: number) =>
  act(async () =>
    document
      .querySelector(`[aria-label="${label}"]`)!
      .querySelector<HTMLButtonElement>(`[aria-label="${value} out of 4"]`)!
      .click(),
  );

it("compares an agent with no agent on another model, and sends a request the Gateway accepts", async () => {
  await open("/agents?view=testing");
  await see("No tests yet");
  expect(button("Run test")!.disabled).toBe(true);
  await write("Assignment", "Find the risk.");
  await click("Add an agent");
  await see("Add to this test");
  await vi.waitFor(() => expect(document.querySelector('option[value="release"]')).toBeTruthy());
  await choose("Agent", "release");
  await click("Add");
  await click("Add");
  await see("Add to this test");
  await choose("Provider", "acme");
  await act(async () =>
    visible<HTMLButtonElement>("[role=dialog] button")
      .find((item) => nameOf(item) === "Add")!
      .click(),
  );
  await see("no agent · big");
  await see("Estimated $0.08, from a typical answer");
  await click("Run test");
  const sent = vi.mocked(api.startAgentTest).mock.calls[0]![0];
  expect(AgentTestRunInputSchema.parse(sent)).toMatchObject({
    workspaceId: "one",
    level: "answer_only",
    blind: true,
    candidates: [
      { kind: "agent", agentId: "release" },
      { kind: "none", model: { providerId: "acme", model: "big" } },
    ],
  });
  await vi.waitFor(() => expect(window.location.search).toContain("testId=run-1"));
});

it("asks for a confirmation each time a test may use real tools", async () => {
  await open("/agents");
  await see("Release reviewer");
  const menu = document.querySelector<HTMLElement>('[data-agent-menu="release"]')!;
  menu.focus();
  await act(async () => menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  const item = await vi.waitFor(() => {
    const found = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (node) => nameOf(node) === "Test",
    );
    expect(found).toBeTruthy();
    return found!;
  });
  await act(async () => item.click());
  await vi.waitFor(() => expect(window.location.search).toContain("view=testing"));
  await write("Assignment", "Fix it.");
  await click("Real tools");
  await see("Changes they make are real");
  expect(button("Run test")!.disabled).toBe(true);
  const confirm = visible<HTMLInputElement>('input[type="checkbox"]')[0]!;
  await act(async () => confirm.click());
  await click("Run test");
  const sent = vi.mocked(api.startAgentTest).mock.calls[0]![0];
  // One agent has nobody to be mistaken for.
  expect(sent).toMatchObject({ confirmRealTools: true, blind: false, level: "real_tools" });
});

it("tests what is typed in the editor without saving it or asking about the draft", async () => {
  // A signed-in caller changes the key the draft is registered under.
  const caller = getGatewayCallerScope();
  setGatewayCallerScope("operator");
  onTestFinished(() => setGatewayCallerScope(caller));
  await open("/agents?agentId=release");
  await vi.waitFor(() => expect(button("Test")).toBeTruthy());
  await write("Title", "Half done");
  await click("Test draft");
  await vi.waitFor(() => expect(window.location.search).toContain("view=testing"));
  await see("unsaved draft");
  await write("Assignment", "Find the risk.");
  await click("Run test");
  const sent = AgentTestRunInputSchema.parse(vi.mocked(api.startAgentTest).mock.calls[0]![0]);
  expect(sent.candidates).toEqual([
    expect.objectContaining({
      kind: "draft",
      agentId: "release",
      config: expect.objectContaining({ title: "Half done" }),
    }),
  ]);
});

it("keeps names hidden until scores are saved, then shows who wrote what and what it cost", async () => {
  vi.mocked(api.reviewAgentTest).mockResolvedValue(
    shownRun({
      reviews: [
        {
          reviewId: "v1",
          kind: "person",
          scores: [{ resultId: "r-A", scores: { useful: 4 } }],
          createdAt: "2026-12-31T10:02:00.000Z",
        },
      ],
    }),
  );
  await open("/agents?view=testing&testId=run-1");
  await see("Names are hidden");
  expect(article("Answer A").textContent).toContain("Answer text A");
  expect(article("Answer A").textContent).not.toContain("Cost");
  expect(button("Run again")).toBeUndefined();
  expect(button("Ask a model")).toBeUndefined();
  expect(button("Save scores and show names")!.disabled).toBe(true);
  await score("Useful to me, Answer A", 4);
  await click("Save scores and show names");
  expect(api.reviewAgentTest).toHaveBeenCalledWith("run-1", { scores: [{ resultId: "r-A", scores: { useful: 4 } }] });
  await see("Goatherder");
  expect(article("Release reviewer, Version 6").textContent).toContain("$0.05 at list price");
  expect(article("Release reviewer, Version 6").textContent).toContain("1,200 in, 300 out");
  // Nothing recorded is said to be unknown, never zero.
  expect(article("Goatherder, No agent").textContent).toContain("CostUnknown");
  expect(article("Goatherder, No agent").textContent).toContain("Older version");
  expect(document.body.textContent).toContain("at least $0.05");
  expect(button("Save scores")!.disabled).toBe(true);
});

it("shows names without scoring, and runs the same test again on the model chosen for it", async () => {
  vi.mocked(api.reviewAgentTest).mockResolvedValue(shownRun());
  await open("/agents?view=testing&testId=run-1");
  await click("Show names without scoring");
  expect(api.reviewAgentTest).toHaveBeenCalledWith("run-1", { scores: [] });
  await click("Run again");
  expect(vi.mocked(api.startAgentTest).mock.calls[0]![0].candidates).toEqual([
    { kind: "agent", agentId: "release" },
    { kind: "none", model: { providerId: "acme", model: "big" } },
  ]);
});

it("lets someone decide an approval on the page and stop a test that is going on", async () => {
  const waiting = testRun({
    status: "running",
    level: "real_tools",
    finishedAt: undefined,
    results: [answer("A", { status: "needs_approval", answer: undefined, approvalId: "ok-1" }), answer("B")],
  });
  vi.mocked(api.fetchAgentTest).mockResolvedValue(waiting);
  vi.mocked(api.stopAgentTest).mockResolvedValue({ ...waiting, status: "stopped" });
  await open("/agents?view=testing&testId=run-1");
  await see("1 agent needs your approval.");
  expect(document.querySelector('[aria-label="1 out of 4"]')).toBeNull();
  const reads = vi.mocked(api.fetchAgentTest).mock.calls.length;
  await click("Decide ok-1");
  await vi.waitFor(() => expect(vi.mocked(api.fetchAgentTest).mock.calls.length).toBeGreaterThan(reads));
  await click("Stop test");
  expect(api.stopAgentTest).toHaveBeenCalledWith("run-1");
});

it("names the judge of an opinion, and says what failed without losing the page", async () => {
  vi.mocked(api.fetchAgentTest).mockResolvedValue(shownRun());
  vi.mocked(api.askAgentTestOpinion).mockRejectedValueOnce(
    new ApiRequestError("The model didn't return usable scores.", { status: 502 } as never),
  );
  vi.mocked(api.askAgentTestOpinion).mockResolvedValueOnce(
    shownRun({
      reviews: [
        {
          reviewId: "m1",
          kind: "model",
          judge: { providerId: "acme", model: "big" },
          scores: [{ resultId: "r-A", scores: { finished: 3 }, note: "Names the risk." }],
          createdAt: "2026-12-31T10:02:00.000Z",
        },
      ],
    }),
  );
  await open("/agents?view=testing&testId=run-1");
  await click("Ask a model");
  await choose("Provider", "acme");
  await click("Ask for its opinion");
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).toBeTruthy());
  await click("Ask for its opinion");
  await see("Opinion of big");
  await see("Finished the job: 3 of 4");
  expect(document.body.textContent).toContain("Names the risk.");
});

it("shows older saved tests when asked", async () => {
  const saved = (caseId: string) => ({
    ...{ caseId, workspaceId: "one", title: `Saved ${caseId}`, assignment: "Review it.", criteria: [] },
    ...{ createdAt: "", updatedAt: "" },
  });
  vi.mocked(api.fetchAgentTestCases).mockImplementation(async (_workspace, options) =>
    options?.after ? { items: [saved("old")] } : { items: [saved("new")], next: "page-2" },
  );
  await open("/agents?view=testing");
  await see("Saved new");
  await click("Show older saved tests");
  await see("Saved old");
  expect(api.fetchAgentTestCases).toHaveBeenLastCalledWith("one", expect.objectContaining({ after: "page-2" }));
  expect(button("Show older saved tests")).toBeUndefined();
});

it("keeps an agent's other models in the test when it is added again", () => {
  const agent = savedCandidate({ agentId: "release", name: "Release reviewer" });
  const other = withModel(agent, { providerId: "acme", model: "big" });
  const setup = [agent, other, agent].reduce((current, entry) => withCandidate(entry)(current), EMPTY_SETUP);
  expect(setup.candidates).toEqual([other, agent]);
});

it("keeps an assignment typed while the test before it is starting", async () => {
  let started = (_run: AgentTestRun) => {};
  vi.mocked(api.startAgentTest).mockImplementation(() => new Promise((resolve) => (started = resolve)));
  await open("/agents?view=testing");
  await write("Assignment", "First one.");
  await click("Add an agent");
  await click("Add");
  await click("Run test");
  await write("Assignment", "Second one.");
  await act(async () => started(testRun()));
  await click("New test");
  expect(visible<HTMLTextAreaElement>("textarea")[0]!.value).toBe("Second one.");
});

it("doesn't put Goatherder in the place of an agent that is gone", async () => {
  await open("/agents?view=testing");
  await click("Add an agent");
  await vi.waitFor(() => expect(visible("option").some((item) => item.textContent === mine.name)).toBe(true));
  await choose("Agent", mine.agentId);
  vi.mocked(agentsApi.fetchAgents).mockResolvedValue({ items: [] });
  await act(async () => client.invalidateQueries());
  await see("This agent isn't available anymore.");
  expect(button("Add")!.disabled).toBe(true);
  // The list shows that too, so "No agent" can still be chosen on purpose.
  expect(visible<HTMLSelectElement>("select")[0]!.selectedOptions[0]!.textContent).toBe("Not available");
  await choose("Agent", "");
  expect(button("Add")!.disabled).toBe(false);
});

it("says so when something else is pressed before the last request is done", async () => {
  vi.mocked(api.reviewAgentTest).mockImplementation(() => new Promise(() => undefined));
  await open("/agents?view=testing&testId=run-1");
  await click("Show names without scoring");
  await click("Delete this test");
  await click("Yes, delete it");
  await see("Wait until the last thing you pressed is done");
  expect(api.deleteAgentTest).not.toHaveBeenCalled();
});

it("shows a token count the provider left out as unknown", async () => {
  const [first] = shownRun().results;
  vi.mocked(api.fetchAgentTest).mockResolvedValue(shownRun({ results: [{ ...first!, outputTokens: undefined }] }));
  await open("/agents?view=testing&testId=run-1");
  await see("1,200 in, unknown out");
});

it("deletes a test only after asking", async () => {
  vi.mocked(api.deleteAgentTest).mockResolvedValue({ deleted: true });
  await open("/agents?view=testing&testId=run-1");
  await click("Delete this test");
  expect(api.deleteAgentTest).not.toHaveBeenCalled();
  await click("Yes, delete it");
  expect(api.deleteAgentTest).toHaveBeenCalledWith("run-1");
  await vi.waitFor(() => expect(window.location.search).not.toContain("testId"));
});

it("uses a saved test and says when earlier tests can't be read", async () => {
  vi.mocked(api.fetchAgentTests).mockRejectedValue(new Error("offline"));
  vi.mocked(api.fetchAgentTestCases).mockResolvedValue({
    items: [
      {
        caseId: "c1",
        workspaceId: "one",
        title: "Upgrade risk",
        assignment: "Review the upgrade.",
        criteria: [{ id: "x", label: "Found it" }],
        createdAt: "",
        updatedAt: "",
      },
    ],
  });
  await open("/agents?view=testing");
  await click("Use Upgrade risk");
  expect(visible<HTMLTextAreaElement>("textarea")[0]!.value).toBe("Review the upgrade.");
  await see("Scored on: Found it");
  await vi.waitFor(() => expect(button("Try again")).toBeTruthy());
  expect(document.body.textContent).not.toContain("No tests yet");
});
