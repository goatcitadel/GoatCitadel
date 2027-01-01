// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as api from "@goatcitadel/mission-control-shared/api/operators-agents-files";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { __resetFormDirtyRegistryForTests } from "../../../features/native-routes/library/use-form-dirty";
import { prepareReadyDialogFixture } from "../../../test/ready-dialog-fixture";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import { AgentsArea } from "./AgentsArea";
import { agentRecord } from "./agents.test-support";

prepareReadyDialogFixture();
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeWorkspaceId: "one", activeCitadelId: "personal", showTechnicalDetails: false }),
}));
vi.mock("@goatcitadel/mission-control-shared/api/operators-agents-files", () => ({
  fetchAgents: vi.fn(),
  fetchAgent: vi.fn(),
  createAgentProfile: vi.fn(),
  updateAgentProfile: vi.fn(),
  archiveAgentProfile: vi.fn(),
  restoreAgentProfile: vi.fn(),
  duplicateAgentProfile: vi.fn(),
  fetchAgentRuntimePreview: vi.fn(),
  fetchAgentRevisions: vi.fn(),
  fetchAgentRevision: vi.fn(),
  restoreAgentRevision: vi.fn(),
}));
vi.mock("../../data/use-model-label", () => ({
  useConfiguredProviders: () => [],
  useModelLabel: (_provider: string, model: string) => model,
  useProviderLabelLookup: () => () => undefined,
}));
vi.mock("../../data/capability-skills-query", () => ({
  skillListQuery: () => ({ queryKey: ["skills"], queryFn: async () => ({ items: [] }) }),
}));
vi.mock("../../data/capability-tools-query", () => ({
  toolListQuery: () => ({ queryKey: ["tools"], queryFn: async () => ({ groups: [] }) }),
}));

const mine = agentRecord();
const builtin = agentRecord({ agentId: "qa", roleId: "qa", name: "QA Goat", isBuiltin: true, runCount: 2 });
let root: Root, host: HTMLDivElement, client: QueryClient;
beforeEach(() => {
  vi.resetAllMocks();
  __resetFormDirtyRegistryForTests();
  __resetSessionDraftsForTests();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.mocked(api.fetchAgents).mockResolvedValue({ items: [mine, builtin] });
  vi.mocked(api.fetchAgent).mockImplementation(async (id) => (id === "qa" ? builtin : mine));
  vi.mocked(api.fetchAgentRuntimePreview).mockResolvedValue({
    agent: { name: "", title: "", summary: "", instructions: null, limits: { source: "agent", memory: "off" } },
    chatInstructions: "",
    unused: [{ setting: "model", reason: "The saved model can't be used." }],
  } as never);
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
async function click(name: string) {
  const button = await vi.waitFor(() => {
    const found = visible<HTMLButtonElement>("button").find((item) => nameOf(item).startsWith(name) && !item.disabled);
    expect(found, `button "${name}"`).toBeTruthy();
    return found!;
  });
  await act(async () => button.click());
}
async function type(label: string, value: string) {
  const field = await vi.waitFor(() => {
    const id = visible<HTMLLabelElement>("label").find((item) => item.textContent?.startsWith(label))?.htmlFor;
    const found = id ? document.getElementById(id) : document.querySelector(`[aria-label="${label}"]`);
    expect(found, `field "${label}"`).toBeTruthy();
    return found as HTMLInputElement;
  });
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const see = (text: string) => vi.waitFor(() => expect(document.body.textContent).toContain(text));
const dialog = () => document.querySelector('[role="dialog"]');

it("lists agents with real use, finds one and recovers from no match", async () => {
  await open("/agents");
  await see("QA Goat");
  expect(host.textContent).toContain("2 runs");
  expect(host.textContent).toContain("Not used yet");
  await type("Search agents", "zzz");
  await see("No agents match.");
  await click("Clear search");
  await see("Release reviewer");
});

it("tells a failed read apart from having no custom agents", async () => {
  vi.mocked(api.fetchAgents).mockRejectedValueOnce(new Error("down"));
  await open("/agents");
  await see("Your agents couldn't be loaded.");
  expect(host.textContent).not.toContain("No custom agents yet");
  vi.mocked(api.fetchAgents).mockResolvedValue({ items: [builtin] });
  await click("Try again");
  await see("QA Goat");
  expect(host.textContent).not.toContain("couldn't be loaded");
});

it("gives the keyboard back to the agent's menu button when a copy is cancelled", async () => {
  await open("/agents");
  await see("Release reviewer");
  const menu = visible<HTMLButtonElement>('[data-agent-menu="release"]')[0]!;
  menu.focus();
  await act(async () => menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  const copy = await vi.waitFor(() => {
    const found = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent === "Duplicate",
    );
    expect(found).toBeTruthy();
    return found!;
  });
  await act(async () => copy.click());
  await see("Copy Release reviewer");
  await vi.waitFor(() => expect(visible("button").map(nameOf)).toContain("Close dialog"));
  await click("Close dialog");
  await vi.waitFor(() => expect(document.activeElement?.getAttribute("data-agent-menu")).toBe("release"));
});

it("saves only what was reviewed and changed", async () => {
  const saved = { ...mine, revision: 7, summary: "New words", updatedAt: "2026-12-31T00:00:00.000Z" };
  vi.mocked(api.updateAgentProfile).mockResolvedValue(saved);
  await open("/agents?agentId=release");
  await type("Short description", "New words");
  await click("Review and save");
  await see("Saves as version 7.");
  expect(dialog()?.textContent).toContain("Checks a release before it goes out.");
  expect(api.updateAgentProfile).not.toHaveBeenCalled();
  await click("Save version 7");
  await see("Saved as version 7.");
  expect(api.updateAgentProfile).toHaveBeenCalledExactlyOnceWith("release", {
    summary: "New words",
    expectedUpdatedAt: mine.updatedAt,
  });
});

it("saves nothing when the agent changed during the review", async () => {
  await open("/agents?agentId=release");
  await type("Short description", "New words");
  await click("Review and save");
  vi.mocked(api.fetchAgent).mockResolvedValue({ ...mine, title: "Elsewhere", updatedAt: "2026-12-31T00:00:00.000Z" });
  await click("Save version 7");
  await see("changed somewhere else, so nothing was saved");
  expect(api.updateAgentProfile).not.toHaveBeenCalled();
  // Once the newer version is known, a second press must not write the old text over it.
  await vi.waitFor(() => expect(dialog()?.textContent).not.toContain("Save version"));
  await click("Keep editing");
  await click("Keep my changes");
  await click("Review and save");
  expect(dialog()?.textContent).toContain("New words");
  expect(dialog()?.textContent).not.toContain("Identity · Title");
});

it("shows what the Gateway says is in effect, with settings it can't use", async () => {
  await open("/agents?agentId=release");
  await see("The saved model can't be used.");
  expect(document.querySelector('[aria-label="In effect"]')?.textContent).toContain("What you've saved in memoryOff");
});

it("says why an agent with settings it can't read has nothing in effect", async () => {
  vi.mocked(api.fetchAgent).mockResolvedValue({ ...mine, access: "unreadable" as never });
  await open("/agents?agentId=release");
  await see("Some saved settings can't be read by this release: skills, tools and memory.");
  await see("can't be used until its unreadable settings are saved again");
  expect(api.fetchAgentRuntimePreview).not.toHaveBeenCalled();
});

it("creates an agent from a role without giving it tools, then opens it", async () => {
  vi.mocked(api.createAgentProfile).mockImplementation(async (input) =>
    agentRecord({ ...(input as object), agentId: "made", revision: 1 }),
  );
  await open("/agents?view=create");
  await click("Start from a built-in role");
  await click("Continue");
  await type("Name", "My Architect");
  await click("Review and create");
  await click("Create agent");
  await vi.waitFor(() => expect(window.location.search).toContain("agentId=made"));
  const input = vi.mocked(api.createAgentProfile).mock.calls[0]![0];
  expect(input).toMatchObject({ roleId: "my-architect", name: "My Architect", defaultTools: [] });
  expect(input).not.toHaveProperty("access");
});

it("asks for the missing basics instead of opening the review", async () => {
  await open("/agents?view=create");
  await click("Continue");
  await click("Review and create");
  await see("Give the agent a name.");
  expect(dialog()).toBeNull();
});

it("keeps a limit that isn't a number in its field and says what to enter", async () => {
  await open("/agents?agentId=release");
  await click("Limits");
  await type("Cost in US dollars", "abc");
  await click("Review and save");
  await see("Enter an amount above 0, such as 2.50.");
  expect(visible<HTMLInputElement>("input").some((input) => input.value === "abc")).toBe(true);
  expect(dialog()).toBeNull();
});

it("compares two versions and restores an old one as a new version", async () => {
  const entry = {
    agentId: "release",
    source: "edited",
    changedFields: ["summary"],
    sha256: "x",
    createdAt: mine.createdAt,
  };
  vi.mocked(api.fetchAgentRevisions).mockResolvedValue({
    items: [
      { ...entry, revision: 6 },
      { ...entry, revision: 5, source: "created", changedFields: [] },
    ],
  } as never);
  const { name, title, specialties, aliases, defaultTools } = mine;
  vi.mocked(api.fetchAgentRevision).mockImplementation(
    async (_id, revision) =>
      ({
        ...entry,
        revision,
        config: { schemaVersion: 1, name, title, specialties, aliases, defaultTools, summary: `Text ${revision}` },
      }) as never,
  );
  vi.mocked(api.restoreAgentRevision).mockResolvedValue({ ...mine, revision: 7 });
  await open("/agents?agentId=release&view=history");
  await see("Version 5 to version 6");
  await vi.waitFor(() => expect(host.textContent).toContain("Text 5"));
  expect(visible("button").some((button) => nameOf(button).startsWith("Restore version 6"))).toBe(false);
  await click("Version 5");
  await click("Restore version 5");
  // The review compares with the version in use, not with the one before the chosen one.
  await see("This is what changes from version 6");
  expect(dialog()?.textContent).toContain("Checks a release before it goes out.");
  expect(api.restoreAgentRevision).not.toHaveBeenCalled();
  await act(async () =>
    [...dialog()!.querySelectorAll("button")].find((button) => button.textContent === "Restore")!.click(),
  );
  expect(api.restoreAgentRevision).toHaveBeenCalledExactlyOnceWith("release", 5, mine.updatedAt);
  await vi.waitFor(() => expect(document.activeElement?.getAttribute("aria-current")).toBe("true"));
});

it.each([403, 404])("keeps an agent that can't be read (%s) explicit, with its address intact", async (status) => {
  vi.mocked(api.fetchAgent).mockRejectedValue(
    new ApiRequestError("No", { kind: "http", method: "GET", path: "/api/v1/agents/gone", status }),
  );
  await open("/agents?agentId=gone&keep=yes#citadel-council");
  await see("This agent couldn't be opened");
  expect(window.location.search).toBe("?agentId=gone&keep=yes");
  expect(window.location.hash).toBe("#citadel-council");
  expect(api.createAgentProfile).not.toHaveBeenCalled();
});

it("keeps a built-in agent locked when the Gateway says it can't be edited", async () => {
  vi.mocked(api.fetchAgent).mockResolvedValue({ ...builtin, editable: false });
  await open("/agents?agentId=qa");
  await see("can't be edited");
  expect(visible("button").some((button) => nameOf(button).startsWith("Review"))).toBe(false);
  expect(visible<HTMLInputElement>("input").every((input) => input.disabled)).toBe(true);
});

it("holds an unsaved draft when leaving, and keeps it on request", async () => {
  await open("/agents?agentId=release");
  await type("Title", "Half done");
  await click("History");
  await click("Keep draft and close");
  await vi.waitFor(() => expect(window.location.search).toContain("view=history"));
  await open("/agents?agentId=release");
  await vi.waitFor(() =>
    expect(visible<HTMLInputElement>("input").some((input) => input.value === "Half done")).toBe(true),
  );
});
