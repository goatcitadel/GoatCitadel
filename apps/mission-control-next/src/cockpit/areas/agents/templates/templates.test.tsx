// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  AGENT_FILE_LEFT_OUT,
  AGENT_TEMPLATES,
  MAX_AGENT_FILE_BYTES,
  type AgentFileReview,
} from "@goatcitadel/contracts";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import * as sharing from "@goatcitadel/mission-control-shared/api/agent-sharing";
import * as api from "@goatcitadel/mission-control-shared/api/operators-agents-files";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { __resetSessionDraftsForTests } from "../../../../features/native-routes/library/session-drafts";
import { __resetFormDirtyRegistryForTests } from "../../../../features/native-routes/library/use-form-dirty";
import { __resetSessionViewStateForTests } from "../../../../hooks/use-session-view-state";
import { prepareReadyDialogFixture } from "../../../../test/ready-dialog-fixture";
import { CockpitNavigationProvider } from "../../../app/CockpitNavigationProvider";
import { saveLibraryDownload } from "../../library/library-download";
import { AgentsArea } from "../AgentsArea";
import { agentRecord } from "../agents.test-support";

prepareReadyDialogFixture();
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeWorkspaceId: "one", activeCitadelId: "personal", showTechnicalDetails: false }),
}));
vi.mock("@goatcitadel/mission-control-shared/api/operators-agents-files", () => ({
  fetchAgents: vi.fn(),
  fetchAgent: vi.fn(),
  createAgentProfile: vi.fn(),
  fetchAgentRuntimePreview: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/api/agent-sharing", () => ({
  exportAgent: vi.fn(),
  reviewAgentFile: vi.fn(),
  draftAgent: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/hooks/useProviderModelCatalog", () => ({
  useProviderModelCatalog: () => ({ providers: [], loadModelsForProvider: async () => undefined }),
}));
vi.mock("../ImportedAgents", () => ({ ImportedAgents: () => null }));
vi.mock("../../library/library-download", () => ({ saveLibraryDownload: vi.fn() }));
vi.mock("../../../data/use-model-label", () => ({
  useConfiguredProviders: () => [],
  useModelLabel: (_provider: string, model: string) => (model === "small" ? "Small Model" : model),
  useProviderLabelLookup: () => () => undefined,
}));
vi.mock("../../../data/capability-skills-query", () => ({
  skillListQuery: () => ({ queryKey: ["skills"], queryFn: async () => ({ items: [] }) }),
}));
vi.mock("../../../data/capability-tools-query", () => ({
  toolListQuery: () => ({ queryKey: ["tools"], queryFn: async () => ({ groups: [] }) }),
}));

const { id: _id, appearance, ...writer } = AGENT_TEMPLATES[0]!;
const reviewed: AgentFileReview = {
  roleId: "release-reviewer",
  roleIdTaken: true,
  freeRoleId: "release-reviewer-2",
  config: {
    schemaVersion: 1,
    ...writer,
    name: "Borrowed",
    defaultTools: [],
    aliases: [],
    presetDefaults: null,
    appearance,
    access: { tools: { mode: "only", groups: [], names: ["fs.read"], deny: [], alwaysAsk: [] }, memory: "off" },
    limits: { costUsd: 2 },
  },
  missing: [{ kind: "skill", reason: 'The skill "x" isn\'t installed here.' }],
};
const suggestion = { ...writer, appearance, name: "Recipe Keeper", writer: { providerId: "local", model: "small" } };

let root: Root, host: HTMLDivElement, client: QueryClient;
beforeEach(() => {
  vi.resetAllMocks();
  __resetFormDirtyRegistryForTests();
  __resetSessionDraftsForTests();
  __resetSessionViewStateForTests();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.mocked(api.fetchAgents).mockResolvedValue({ items: [agentRecord()] });
  vi.mocked(api.fetchAgent).mockResolvedValue(agentRecord());
  vi.mocked(api.createAgentProfile).mockImplementation(async (input) =>
    agentRecord({ ...(input as object), agentId: "made", revision: 1 }),
  );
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
async function click(name: string) {
  const button = await vi.waitFor(() => {
    const found = visible<HTMLButtonElement>("button").find(
      (item) => (item.getAttribute("aria-label") ?? item.textContent ?? "").trim().startsWith(name) && !item.disabled,
    );
    expect(found, `button "${name}"`).toBeTruthy();
    return found!;
  });
  await act(async () => button.click());
}
const field = <T extends HTMLElement>(label: string) =>
  vi.waitFor(() => {
    const id = visible<HTMLLabelElement>("label").find((item) => item.textContent?.startsWith(label))?.htmlFor;
    expect(id, `field "${label}"`).toBeTruthy();
    return document.getElementById(id!) as T;
  });
async function type(label: string, value: string) {
  const input = await field<HTMLInputElement>(label);
  const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function choose(content: string, size = content.length) {
  const input = await field<HTMLInputElement>("Agent file");
  Object.defineProperty(input, "files", {
    configurable: true,
    value: [{ name: "agent.json", size, text: async () => content }],
  });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
}
const refusal = (status: number, error: string, code = "REFUSED") =>
  new ApiRequestError(error, {
    kind: "http",
    method: "POST",
    path: "/api/v1/agents",
    status,
    body: { error, code },
  });
const see = (text: string) => vi.waitFor(() => expect(document.body.textContent).toContain(text));
const sent = () => vi.mocked(api.createAgentProfile).mock.calls[0]![0];

it("lists sixteen templates and says the new ones are unproven", async () => {
  await open("/agents?view=templates");
  const names = visible("h3").map((heading) => heading.textContent);
  expect(names).toHaveLength(16);
  expect(names.join()).not.toContain("Goatherder");
  await see("not yet compared with Goatherder");
  expect(api.createAgentProfile).not.toHaveBeenCalled();
});

it("fills in the editor from a template, and saves only instructions", async () => {
  await open("/agents?view=templates");
  await click("Use Technical Writer");
  expect((await field<HTMLInputElement>("Name")).value).toBe("Technical Writer");
  expect(window.location.search).toContain("?view=create");
  expect(api.createAgentProfile).not.toHaveBeenCalled();
  await click("Review and create");
  await click("Create agent");
  await vi.waitFor(() => expect(window.location.search).toContain("agentId=made"));
  expect(sent()).toEqual({ ...writer, appearance, roleId: "technical-writer", aliases: [], defaultTools: [] });
});

it("asks before a template replaces an unfinished new agent", async () => {
  await open("/agents?view=create&start=scratch");
  await click("Continue");
  await type("Name", "Half done");
  await open("/agents?view=templates");
  await click("Use Technical Writer");
  await see("You haven't saved Half done yet.");
  await click("Keep it");
  await click("Use Technical Writer");
  await click("Replace it");
  expect((await field<HTMLInputElement>("Name")).value).toBe("Technical Writer");
});

it("offers the way back to an unfinished agent when another start is asked for", async () => {
  await open("/agents?view=create&start=scratch");
  await click("Continue");
  await type("Name", "Half done");
  await open("/agents");
  await click("Import");
  await see("You have an unfinished new agent.");
  await click("Go on with it");
  expect((await field<HTMLInputElement>("Name")).value).toBe("Half done");
});

it("shows what a file would become, then saves it under a free ID and marks it as imported", async () => {
  vi.mocked(sharing.reviewAgentFile).mockResolvedValue(reviewed);
  await open("/agents");
  await click("Import");
  await choose("{file}");
  await see("so this one gets release-reviewer-2");
  expect(sharing.reviewAgentFile).toHaveBeenCalledWith("{file}");
  await see('The skill "x" isn\'t installed here.');
  await see("fs.read");
  await see("nothing was added or switched on");
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Borrowed");
  await click("Choose another file");
  expect(document.activeElement).toBe(await field("Agent file"));
  await choose("{file}");
  await click("Continue with this agent");
  // Without this, Back from the next page would ask for the file again instead of opening the editor.
  await vi.waitFor(() => expect(window.location.search).not.toContain("start="));
  expect((await field<HTMLInputElement>("Name")).value).toBe("Borrowed");
  expect(api.createAgentProfile).not.toHaveBeenCalled();
  await click("Review and create");
  await click("Create agent");
  await vi.waitFor(() => expect(api.createAgentProfile).toHaveBeenCalled());
  const { schemaVersion: _version, presetDefaults: _preset, ...config } = reviewed.config;
  expect(sent()).toEqual({ ...config, roleId: "release-reviewer-2", imported: true });
});

it("says why a file is refused, and doesn't send one that is too large", async () => {
  vi.mocked(sharing.reviewAgentFile).mockRejectedValue(
    refusal(400, "This file was changed or damaged after it was exported."),
  );
  await open("/agents?view=create&start=import");
  await choose("{file}");
  await see("changed or damaged");
  const input = await field("Agent file");
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(document.getElementById(input.getAttribute("aria-describedby")!.split(" ")[0]!)?.textContent).toContain(
    "changed or damaged",
  );
  expect(document.body.textContent!.split("changed or damaged")).toHaveLength(2);
  await choose("x", MAX_AGENT_FILE_BYTES + 1);
  await see("at most 256 KB");
  expect(sharing.reviewAgentFile).toHaveBeenCalledOnce();
});

it("shows a model's draft with the model that wrote it, and saves nothing", async () => {
  const approach = "Write it down. ".repeat(100);
  vi.mocked(sharing.draftAgent).mockResolvedValue({
    ...suggestion,
    specialist: { ...suggestion.specialist, approach },
  });
  await open("/agents?view=create");
  await type("What should this agent do?", "Keep my recipes.");
  await click("Write a draft");
  await see("Written by Small Model. Its cost isn't known.");
  expect(vi.mocked(sharing.draftAgent).mock.calls[0]![0]).toEqual({
    workspaceId: "one",
    description: "Keep my recipes.",
  });
  await see("How it works: ");
  await click("Continue with this draft");
  expect((await field<HTMLInputElement>("Name")).value).toBe("Recipe Keeper");
  await click("Review and create");
  await see("Fix these first: Instructions.");
  expect(api.createAgentProfile).not.toHaveBeenCalled();
});

it("keeps the description and the draft when the unfinished agent is kept", async () => {
  vi.mocked(sharing.draftAgent).mockResolvedValue(suggestion);
  await open("/agents?view=create&start=scratch");
  await click("Continue");
  await type("Name", "Half done");
  await open("/agents?view=templates");
  await open("/agents?view=create&start=describe");
  await type("What should this agent do?", "Keep my recipes.");
  await click("Write a draft");
  await click("Start from scratch");
  await click("Describe it");
  await click("Continue with this draft");
  await click("Keep it");
  expect((await field<HTMLTextAreaElement>("What should this agent do?")).value).toBe("Keep my recipes.");
  await see("Written by Small Model.");
  expect(sharing.draftAgent).toHaveBeenCalledOnce();
});

it("keeps a draft that wasn't used when another starting point goes on", async () => {
  vi.mocked(sharing.draftAgent).mockResolvedValue(suggestion);
  await open("/agents?view=create&start=describe");
  await type("What should this agent do?", "Keep my recipes.");
  await click("Write a draft");
  await see("Written by Small Model.");
  await click("Start from scratch");
  await click("Continue");
  await field("Name");
  await open("/agents?view=templates");
  await open("/agents?view=create&start=describe");
  await see("Written by Small Model.");
  await click("Continue with this draft");
  await vi.waitFor(async () => expect((await field<HTMLInputElement>("Name")).value).toBe("Recipe Keeper"));
  await open("/agents?view=templates");
  await open("/agents?view=create&start=describe");
  expect((await field<HTMLTextAreaElement>("What should this agent do?")).value).toBe("");
});

it("links from the Git catalog to the file import", async () => {
  await open("/agents?view=catalog");
  const link = await vi.waitFor(() => {
    const found = visible<HTMLAnchorElement>("a").find((item) => item.textContent === "Import on My Agents");
    expect(found).toBeTruthy();
    return found!;
  });
  expect(link.getAttribute("href")).toContain("start=import");
});

it("says in the Gateway's words why there is no draft", async () => {
  await open("/agents?view=create");
  await type("What should this agent do?", "Keep my recipes.");
  for (const [status, reason] of [
    [403, "A Citadel Ward denies chat with this model provider."],
    [502, "The model didn't return a usable draft."],
    [429, "Your daily spending limit is reached."],
  ] as const) {
    vi.mocked(sharing.draftAgent).mockRejectedValueOnce(
      refusal(status, reason, status === 429 ? "BUDGET_EXCEEDED" : undefined),
    );
    await click("Write a draft");
    await see(reason);
  }
});

it("stops the model when asked, and keeps the description", async () => {
  vi.mocked(sharing.draftAgent).mockImplementation(
    (_input, options) =>
      new Promise((_resolve, reject) => options!.signal!.addEventListener("abort", () => reject(new Error("aborted")))),
  );
  await open("/agents?view=create");
  await type("What should this agent do?", "Keep my recipes.");
  await click("Write a draft");
  await click("Stop");
  await click("Write a draft");
  expect(document.body.textContent).not.toContain("aborted");
  expect((await field<HTMLTextAreaElement>("What should this agent do?")).value).toBe("Keep my recipes.");
});

it("names what an export leaves out before it saves the file, and says when changes aren't in it", async () => {
  vi.mocked(sharing.exportAgent).mockResolvedValue({ roleId: "release-reviewer" } as never);
  await open("/agents?agentId=release");
  await type("Title", "Changed");
  await click("Export");
  for (const part of AGENT_FILE_LEFT_OUT) await see(part);
  await see("Your unsaved changes aren't in it.");
  await click("Export file");
  await vi.waitFor(() => expect(saveLibraryDownload).toHaveBeenCalled());
  const [name, blob] = vi.mocked(saveLibraryDownload).mock.calls[0]!;
  expect(name).toBe("release-reviewer.agent.json");
  expect(JSON.parse(await blob.text())).toEqual({ roleId: "release-reviewer" });
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
});
