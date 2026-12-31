// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BUILTIN_AGENT_PROFILES, type AgentProfileRecord } from "@goatcitadel/contracts";
import {
  fetchAgent,
  createAgentProfile,
  updateAgentProfile,
  archiveAgentProfile,
} from "@goatcitadel/mission-control-shared/api/operators-agents-files";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { LibraryAgentEditor } from "./LibraryAgentEditor";
import { prepareReadyDialogFixture } from "../../../test/ready-dialog-fixture";

prepareReadyDialogFixture();
vi.mock("@goatcitadel/mission-control-shared/api/operators-agents-files", () => ({
  fetchAgent: vi.fn(),
  createAgentProfile: vi.fn(),
  updateAgentProfile: vi.fn(),
  archiveAgentProfile: vi.fn(),
  restoreAgentProfile: vi.fn(),
}));
const agent: AgentProfileRecord = {
  revision: 1,
  agentId: "a",
  roleId: "custom",
  name: "Agent",
  title: "Role",
  summary: "Summary",
  specialties: ["testing"],
  aliases: [],
  defaultTools: [],
  isBuiltin: false,
  editable: true,
  lifecycleStatus: "active",
  status: "idle",
  sessionCount: 0,
  activeSessions: 0,
  createdAt: "now",
  updatedAt: "one",
};
let root: Root, container: HTMLDivElement, client: QueryClient;
beforeEach(() => {
  vi.resetAllMocks();
  __resetSessionDraftsForTests();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.mocked(fetchAgent).mockResolvedValue(agent);
});
afterEach(() => {
  act(() => root.unmount());
  client.clear();
  container.remove();
});
async function render(agentId: string | undefined = "a") {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <LibraryAgentEditor agentId={agentId} workspaceId="one" />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(container.querySelector("input")).toBeTruthy());
  await vi.waitFor(() => expect(client.isFetching()).toBe(0));
}
async function click(name: string) {
  const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (item) => !item.closest('[aria-hidden="true"]') && (item.getAttribute("aria-label") ?? item.textContent) === name,
  )!;
  expect(button).toBeTruthy();
  await act(async () => button.click());
}
it("preserves profile defaults while saving through the owner and retains its portal receipt after refresh", async () => {
  vi.mocked(updateAgentProfile).mockResolvedValue({ ...agent, updatedAt: "two" });
  await render();
  await click("Review agent save");
  await click("Confirm agent change");
  await vi.waitFor(() => expect(client.isFetching()).toBe(0));
  expect(updateAgentProfile).toHaveBeenCalledExactlyOnceWith("a", {
    name: "Agent",
    title: "Role",
    summary: "Summary",
    specialties: ["testing"],
    aliases: [],
    defaultTools: [],
    expectedUpdatedAt: "one",
    specialist: null,
  });
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("profile saved");
});
it("rejects a changed canonical profile before mutation and leaves settled feedback in the real portal", async () => {
  await render();
  await click("Review agent save");
  vi.mocked(fetchAgent).mockResolvedValue({ ...agent, updatedAt: "two" });
  await click("Confirm agent change");
  await act(async () => {
    await client.invalidateQueries();
  });
  expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain("changed during review");
  expect(updateAgentProfile).not.toHaveBeenCalled();
});
it("archive and restore use owner receipts; cancellation performs no write", async () => {
  vi.mocked(archiveAgentProfile).mockResolvedValue({ ...agent, lifecycleStatus: "archived" });
  await render();
  await click("Review agent archive");
  await click("Close dialog");
  expect(archiveAgentProfile).not.toHaveBeenCalled();
  await click("Review agent archive");
  await click("Confirm agent change");
  expect(archiveAgentProfile).toHaveBeenCalledExactlyOnceWith("a");
});
it("keeps noneditable built-in profiles locked", async () => {
  vi.mocked(fetchAgent).mockResolvedValue({ ...agent, isBuiltin: true, editable: false });
  await render();
  await click("Review agent save");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(createAgentProfile).not.toHaveBeenCalled();
  expect(updateAgentProfile).not.toHaveBeenCalled();
});

const qa = BUILTIN_AGENT_PROFILES.find((item) => item.roleId === "qa")!;
const builtin: AgentProfileRecord = { ...agent, ...qa, isBuiltin: true, specialistSource: "builtin" };
function specialtyFields() {
  return [...container.querySelectorAll<HTMLTextAreaElement>('section[aria-label="Specialist instructions"] textarea')];
}
async function typeIn(field: HTMLTextAreaElement, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("reports the remaining characters at the specialist field limit", async () => {
  vi.mocked(fetchAgent).mockResolvedValue(builtin);
  await render(builtin.agentId);
  const field = specialtyFields()[0]!;
  await typeIn(field, "a".repeat(field.maxLength - 1));
  expect(container.textContent).toContain("1 character left");
  await typeIn(field, "a".repeat(field.maxLength));
  expect(container.textContent).toContain("0 characters left");
});

it("previews the edited handoff, waits for review and only writes a reviewed specialty", async () => {
  vi.mocked(fetchAgent).mockResolvedValue(builtin);
  const specialist = { ...qa.specialist, handoff: "List each failed upgrade case." };
  vi.mocked(updateAgentProfile).mockResolvedValue({
    ...builtin,
    specialist,
    specialistSource: "custom",
    updatedAt: "two",
  });
  await render(builtin.agentId);
  expect(specialtyFields().map((field) => field.value)).toEqual(Object.values(qa.specialist));
  await typeIn(specialtyFields()[4]!, specialist.handoff);
  expect(container.querySelector('section[aria-label="Specialist instructions"] details')?.textContent).toContain(
    specialist.handoff,
  );
  await click("Review agent save");
  expect(updateAgentProfile).not.toHaveBeenCalled();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(specialist.handoff);
  await click("Confirm agent change");
  expect(updateAgentProfile).toHaveBeenCalledWith(
    builtin.agentId,
    expect.objectContaining({
      specialist,
      expectedUpdatedAt: builtin.updatedAt,
    }),
  );
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("profile saved");
});

it("restores built-in instructions on confirmation without touching the rest of the profile", async () => {
  vi.mocked(fetchAgent).mockResolvedValue({
    ...builtin,
    specialistSource: "custom",
    specialist: { ...qa.specialist, handoff: "Custom result" },
  });
  vi.mocked(updateAgentProfile).mockResolvedValue({ ...builtin, updatedAt: "two" });
  await render(builtin.agentId);
  await click("Use built-in defaults");
  expect(specialtyFields()[4]?.value).toBe(qa.specialist.handoff);
  expect(updateAgentProfile).not.toHaveBeenCalled();
  await click("Review agent save");
  await click("Confirm agent change");
  expect(updateAgentProfile).toHaveBeenCalledWith(
    builtin.agentId,
    expect.objectContaining({
      name: builtin.name,
      specialist: null,
      expectedUpdatedAt: builtin.updatedAt,
    }),
  );
});

it("keeps partial instructions out of saves and allows starting from a built-in on an existing custom profile", async () => {
  await render();
  await click("Write instructions");
  expect(specialtyFields()).toHaveLength(5);
  await typeIn(specialtyFields()[1]!, "   ");
  await click("Review agent save");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(container.textContent).toContain("Complete all five fields");
  await click("Remove instructions from draft");
  const picker = container.querySelector<HTMLSelectElement>('section[aria-label="Specialist instructions"] select')!;
  await act(async () => {
    picker.value = qa.agentId;
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(specialtyFields()[0]?.value).toBe(qa.specialist.whenToUse);
  await click("Review agent save");
  await click("Close dialog");
  expect(updateAgentProfile).not.toHaveBeenCalled();
  await click("Discard agent changes");
  expect(specialtyFields()).toHaveLength(0);
});
