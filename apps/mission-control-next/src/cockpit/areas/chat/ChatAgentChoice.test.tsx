// @vitest-environment happy-dom
import { act, createRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentProfileRecord } from "@goatcitadel/contracts";
import { prepareReadyDialogFixture } from "../../../test/ready-dialog-fixture";
import { agentRecord } from "../agents/agents.test-support";
import { ChatAgentChip, ChatAgentDialog } from "./ChatAgentChoice";
import type { ComposerProps } from "./ChatTextComposer.types";

prepareReadyDialogFixture();
const api = vi.hoisted(() => ({ fetchAgents: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/operators-agents-files", async (original) => ({
  ...(await original<object>()),
  ...api,
}));

vi.mock("../../data/use-model-label", async (original) => ({
  ...(await original<object>()),
  useConfiguredProviders: () => [{ providerId: "openai" }],
}));

let root: Root, host: HTMLDivElement;
const composerRef = createRef<HTMLTextAreaElement>();
const onSetAgent = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const release = agentRecord();
const writer = agentRecord({ agentId: "writer", name: "Writer", summary: "Writes the notes." });

function Composer({ agentId, preferred }: { agentId?: string; preferred?: string[] }) {
  const [open, setOpen] = useState(false);
  const props = {
    composerRef,
    currentAgentId: agentId,
    onSetAgent,
    onChooseAgent: () => setOpen(true),
    projectSwitchContext: {
      workspaceId: "ws-1",
      session: { sessionId: "chat-1", projectId: "site" },
      projects: [{ projectId: "site", name: "Site", preferredAgentIds: preferred }],
    },
  } as unknown as ComposerProps;
  return (
    <>
      <textarea ref={composerRef} />
      <button type="button" onClick={() => setOpen(true)}>
        Menu
      </button>
      {agentId ? <ChatAgentChip props={props} agentId={agentId} /> : null}
      {open ? <ChatAgentDialog props={props} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 10))));
async function render(element: React.ReactNode, agents: AgentProfileRecord[] | Error = [release, writer]) {
  if (agents instanceof Error) api.fetchAgents.mockRejectedValue(agents);
  else api.fetchAgents.mockResolvedValue({ items: agents });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(<QueryClientProvider client={client}>{element}</QueryClientProvider>));
  await settle();
}
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const button = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (entry) => entry.getAttribute("aria-label") === text || entry.textContent?.startsWith(text),
  )!;
async function press(text: string) {
  const target = button(text);
  target.focus();
  await act(async () => target.click());
  await settle();
}

it("lists the project's agents first, and uses the chosen one for the next message", async () => {
  await render(<Composer preferred={["writer", "gone"]} />);
  await press("Menu");
  expect([...dialog()!.querySelectorAll("h3")].map((heading) => heading.textContent)).toEqual([
    "Preferred in Site",
    "Other agents",
  ]);
  expect(button("No agent").getAttribute("aria-pressed")).toBe("true");
  // Two agents need no search box.
  expect(dialog()!.querySelector("input")).toBeNull();
  await press("Writer");
  expect(onSetAgent).toHaveBeenCalledExactlyOnceWith("writer");
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(button("Menu"));
});

it("shows the agent in use, goes back to none, and saves nothing when the choice stays the same", async () => {
  await render(<Composer agentId="release" />);
  await press("Agent: Release reviewer");
  expect(dialog()!.querySelector('[aria-pressed="true"]')!.textContent).toContain("Release reviewer");
  const same = dialog()!.querySelector<HTMLButtonElement>('[aria-pressed="true"]')!;
  await act(async () => same.click());
  expect(onSetAgent).not.toHaveBeenCalled();
  await press("Agent: Release reviewer");
  await press("No agent");
  expect(onSetAgent).toHaveBeenCalledExactlyOnceWith(null);
});

it("says when the chat's agent can't be used any more", async () => {
  await render(<Composer agentId="release" />, [agentRecord({ lifecycleStatus: "archived" })]);
  expect(button("Agent: Release reviewer can't be used")).toBeTruthy();
  await render(<Composer agentId="gone" />);
  expect(button("Agent: Deleted agent can't be used")).toBeTruthy();
});

it("says why an agent can't be used, and doesn't let you choose it", async () => {
  await render(<Composer />, [agentRecord({ model: { providerId: "gone", model: "old" } }), writer]);
  await press("Menu");
  expect(button("Release reviewer").disabled).toBe(true);
  expect(button("Release reviewer").textContent).toContain("Can't be used. ");
  expect(button("Writer").disabled).toBe(false);
});

it("searches a long list, and offers another try when the list can't load", async () => {
  const many = Array.from({ length: 9 }, (_, index) => agentRecord({ agentId: `a${index}`, name: `Helper ${index}` }));
  await render(<Composer />, many);
  await press("Menu");
  const search = dialog()!.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "helper 7");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect([...dialog()!.querySelectorAll("[aria-pressed]")].map((entry) => entry.textContent)).toEqual([
    expect.stringContaining("Helper 7"),
  ]);

  await act(async () => root.unmount());
  root = createRoot(host);
  await render(<Composer />, new Error("offline"));
  await press("Menu");
  expect(dialog()!.textContent).toContain("Your agents couldn't load.");
  api.fetchAgents.mockResolvedValue({ items: [writer] });
  await press("Retry");
  expect(button("Writer")).toBeTruthy();
});
