// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SECRET_REDACTION_MARKER, type HookRecord, type HookUpdateInput } from "@goatcitadel/contracts";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { __resetIntegrationConnectionMutationsForTests } from "../../../features/native-routes/settings/integration-connection-mutation";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import { HooksSettings } from "./HooksSettings";
import { prepareReadyDialogFixture } from "../../../test/ready-dialog-fixture";

prepareReadyDialogFixture();

const api = vi.hoisted(() => ({
  createWorkspaceHook: vi.fn(),
  deleteWorkspaceHook: vi.fn(),
  fetchWorkspaceHookRuns: vi.fn(),
  fetchWorkspaceHooks: vi.fn(),
  redriveWorkspaceHookRun: vi.fn(),
  testWorkspaceHook: vi.fn(),
  updateWorkspaceHook: vi.fn(),
}));
vi.mock("../../../features/native-routes/settings/sections/hooks-api", () => api);
vi.mock("../../data/use-workspace-name", () => ({ useActiveWorkspaceLabel: () => "Research" }));

let root: Root;
let container: HTMLDivElement;
let hooks: HookRecord[];
let broughtIntoView: string[];
Element.prototype.scrollIntoView = function () {
  broughtIntoView.push(this.textContent ?? "");
};
const hook: HookRecord = {
  hookId: "hook",
  workspaceId: "fixture",
  label: "Observer",
  trigger: "tool.call.after",
  phase: "after",
  mode: "observe",
  enabled: true,
  priority: 100,
  timeoutMs: 5000,
  failPolicy: "open",
  dataScope: "metadata",
  action: { type: "webhook", webhook: { url: SECRET_REDACTION_MARKER, secretRef: "keychain:goatcitadel:hook:1" } },
  createdAt: "2026-09-30T12:00:00Z",
  updatedAt: "2026-09-30T12:00:00Z",
};

/** The name a screen reader hears: the label when there is one, otherwise the text. */
const nameOf = (node: Element) =>
  (node.getAttribute("aria-label") ?? node.textContent ?? "").replace(/\s+/g, " ").trim();
const buttons = () => [...document.body.querySelectorAll<HTMLButtonElement>("button")];
const findButton = (name: string) => buttons().find((item) => nameOf(item) === name);
const button = (name: string) => {
  const found = findButton(name);
  if (!found) throw new Error(`Missing ${name}. Found: ${buttons().map(nameOf).join(" | ")}`);
  return found;
};
const field = <T extends HTMLElement = HTMLInputElement>(label: string): T => {
  const found = [...container.querySelectorAll("label")].find(
    (item) => item.textContent?.replaceAll("*", "") === label,
  );
  const control = found && document.getElementById(found.htmlFor);
  if (!control) throw new Error(`Missing the field ${label}`);
  return control as T;
};
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
const press = async (name: string) => {
  const target = button(name);
  target.focus();
  await act(async () => target.click());
  await settle();
};
const type = (label: string, value: string) =>
  act(async () => {
    const input = field(label);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
const announcements = () =>
  [...container.querySelectorAll('[role="status"], [role="alert"]')].map((item) => item.textContent ?? "");

beforeEach(() => {
  vi.resetAllMocks();
  __resetSessionDraftsForTests();
  __resetIntegrationConnectionMutationsForTests();
  hooks = [hook];
  broughtIntoView = [];
  api.fetchWorkspaceHooks.mockImplementation(async () => ({ items: structuredClone(hooks) }));
  api.fetchWorkspaceHookRuns.mockResolvedValue({ items: [] });
  api.updateWorkspaceHook.mockImplementation(async (_workspaceId, hookId, { action, ...fields }: HookUpdateInput) => {
    const secretRef = action?.type === "webhook" && action.webhook.secret ? "keychain:goatcitadel:hook:2" : undefined;
    hooks = hooks.map((item) =>
      item.hookId === hookId
        ? {
            ...item,
            ...fields,
            ...(secretRef
              ? { action: { type: "webhook", webhook: { url: SECRET_REDACTION_MARKER, secretRef } } as const }
              : {}),
          }
        : item,
    );
    return structuredClone(hooks.find((item) => item.hookId === hookId)!);
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function open(row = "Observer · After a tool call · Enabled") {
  await act(async () => {
    root.render(
      <CockpitNavigationProvider>
        <HooksSettings workspaceId="fixture" />
      </CockpitNavigationProvider>,
    );
  });
  await settle();
  await press(row);
}

it("turns a hook off and on from its panel at once, says so once and keeps the keyboard's place", async () => {
  await open();
  await press("Turn off Observer");

  expect(api.updateWorkspaceHook).toHaveBeenCalledExactlyOnceWith("fixture", "hook", { enabled: false });
  expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  expect(announcements().filter((text) => text.includes("Observer is turned off"))).toHaveLength(1);
  expect(document.activeElement).toBe(button("Turn on Observer"));
  expect(button("Turn on Observer").textContent).toBe("Turn on");
  expect(findButton("Observer · After a tool call · Disabled")).toBeDefined();

  // A hook that is off can't be tested, and the page says so where the test would be.
  expect(button("Review real test delivery").disabled).toBe(true);
  expect(container.textContent).toContain("it gets no events and can't be tested");

  await press("Turn on Observer");
  expect(api.updateWorkspaceHook).toHaveBeenLastCalledWith("fixture", "hook", { enabled: true });
  expect(document.activeElement).toBe(button("Turn off Observer"));
  expect(button("Review real test delivery").disabled).toBe(false);
  expect(container.textContent).not.toContain("can't be tested");
});

it("brings the answer into view, since it appears below the buttons, and marks a refusal", async () => {
  await open();
  await press("Turn off Observer");
  expect(broughtIntoView).toEqual(["Observer is turned off."]);

  const missing = "This hook's signing secret is missing, so it can't be turned on. Give it a new one first.";
  api.updateWorkspaceHook.mockRejectedValueOnce(
    new ApiRequestError(missing, {
      kind: "http",
      method: "PATCH",
      path: "/api/v1/workspaces/fixture/hooks/hook",
      status: 400,
      body: { error: missing },
    }),
  );
  await press("Turn on Observer");
  expect(broughtIntoView).toEqual(["Observer is turned off.", missing]);
  const answer = [...container.querySelectorAll('[role="status"]')].find((item) => item.textContent === missing);
  expect(answer?.classList.contains("text-status-failed")).toBe(true);
  expect(button("Turn on Observer").disabled).toBe(false);
});

it.each([
  ["the key store didn't take the secret, which comes before the save", 503, "SECRET_STORE_UNAVAILABLE", false],
  ["the Gateway failed, maybe after the save", 500, undefined, true],
])("knows what is left in doubt when %s", async (_case, status, code, inDoubt) => {
  await open();
  api.updateWorkspaceHook.mockRejectedValueOnce(
    new ApiRequestError("API error", {
      kind: "http",
      method: "PATCH",
      path: "/api/v1/workspaces/fixture/hooks/hook",
      status,
      body: { error: "Not saved.", code },
    }),
  );
  await press("Edit Observer");
  await type("New signing secret", "rotated-secret");
  await press("Review changes");
  await press("Save changes");

  expect(container.textContent?.includes("The hook action outcome is uncertain.")).toBe(inDoubt);
  expect(button("Review changes").disabled).toBe(inDoubt);
});

it("offers a plugin's hook only the switch, and says why with a link to the plugin", async () => {
  hooks = [{ ...hook, fromPlugin: { pluginId: "meeting-tools", name: "Meeting tools" } }];
  await open("Observer · After a tool call · Enabled · From Meeting tools");

  expect(findButton("Edit Observer")).toBeUndefined();
  expect(findButton("Review hook deletion")).toBeUndefined();
  expect(container.textContent).toContain("It came with Meeting tools");
  const link = [...container.querySelectorAll("a")].find((anchor) => anchor.textContent === "Open in Plugins");
  expect(link?.getAttribute("href")).toContain("/capabilities/plugins?item=plugin%3Ameeting-tools");
  // Colour alone doesn't tell a link from the sentence before it.
  expect(link?.classList.contains("underline")).toBe(true);
  expect(findButton("Review real test delivery")).toBeDefined();

  await press("Turn off Observer");
  expect(api.updateWorkspaceHook).toHaveBeenCalledExactlyOnceWith("fixture", "hook", { enabled: false });
  expect(findButton("Turn on Observer")).toBeDefined();
});

it("edits a hook without showing its endpoint or secret, and keeps its event and mode fixed", async () => {
  await open();
  await press("Edit Observer");

  const editor = container.querySelector('section[aria-label="Edit hook"]')!;
  expect(document.activeElement?.textContent).toBe("Edit Observer");
  expect(editor.contains(document.activeElement)).toBe(true);
  expect(field("Hook label").value).toBe("Observer");
  expect(field("Priority").value).toBe("100");
  expect(field("Timeout (seconds)").value).toBe("5");
  for (const label of ["New HTTPS endpoint", "New signing secret"]) expect(field(label).value).toBe("");
  expect(field("New signing secret").type).toBe("password");
  expect(editor.textContent).toContain("After a tool call");
  expect(editor.textContent).toContain("Observe only");
  expect(editor.textContent).toContain("Metadata only");
  expect(editor.textContent).not.toContain(SECRET_REDACTION_MARKER);
  expect(editor.textContent).not.toContain("keychain:");
  // An observe-only hook never stops anything, so this choice would do nothing.
  expect(field<HTMLSelectElement>("Failure policy").disabled).toBe(true);
  expect([...editor.querySelectorAll("select")]).toHaveLength(1);

  await type("Priority", "1.5");
  await type("Timeout (seconds)", "0");
  await type("Hook label", "Renamed");
  await press("Review changes");
  expect(document.activeElement).toBe(field("Priority"));
  expect(field("Priority").getAttribute("aria-invalid")).toBe("true");
  expect(editor.textContent).toContain("Enter a whole number from -10,000 to 10,000.");
  expect(editor.textContent?.match(/0\.25 to 60 seconds/g)).toEqual(["0.25 to 60 seconds"]);
  expect(document.body.querySelector('[role="dialog"]')).toBeNull();

  await type("Priority", "5");
  await type("Timeout (seconds)", "5");
  expect(field("Priority").getAttribute("aria-invalid")).toBeNull();
  await type("New signing secret", "rotated-secret");
  await press("Review changes");
  const dialog = document.body.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Save changes to Observer?");
  expect(dialog.textContent).toContain("The priority goes from 100 to 5.");
  expect(dialog.textContent).not.toContain("rotated-secret");
  expect(api.updateWorkspaceHook).not.toHaveBeenCalled();
  await press("Save changes");

  expect(api.updateWorkspaceHook).toHaveBeenCalledExactlyOnceWith("fixture", "hook", {
    label: "Renamed",
    priority: 5,
    action: { type: "webhook", webhook: { url: SECRET_REDACTION_MARKER, secret: "rotated-secret" } },
  });
  expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  expect(container.querySelector('section[aria-label="Edit hook"]')).toBeNull();
  expect(announcements().filter((text) => text.includes("Changes to Renamed saved."))).toHaveLength(1);
  expect(document.activeElement).toBe(button("Edit Renamed"));
});

it("lets a hook that can block choose what happens when it fails", async () => {
  hooks = [{ ...hook, mode: "intercept", trigger: "tool.call.before", phase: "before" }];
  await open("Observer · Before a tool call · Enabled");
  await press("Edit Observer");
  const policy = field<HTMLSelectElement>("Failure policy");
  expect(policy.disabled).toBe(false);
  await act(async () => {
    policy.value = "closed";
    policy.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await press("Review changes");
  expect(document.body.querySelector('[role="dialog"]')!.textContent).toContain("If the hook fails, the event stops.");
  await press("Save changes");
  expect(api.updateWorkspaceHook).toHaveBeenCalledExactlyOnceWith("fixture", "hook", { failPolicy: "closed" });
});

it("asks before typed changes are dropped, then hands the keyboard back to Edit", async () => {
  await open();
  await press("Edit Observer");
  await press("Close editor");
  expect(document.activeElement).toBe(button("Edit Observer"));

  await press("Edit Observer");
  await type("New signing secret", "typed");
  await press("Close editor");
  expect(document.body.querySelector('[role="dialog"]')!.textContent).toContain(
    "You have unsaved changes in Observer.",
  );
  await press("Discard changes");
  expect(container.querySelector('section[aria-label="Edit hook"]')).toBeNull();
  expect(document.activeElement).toBe(button("Edit Observer"));
  await press("Edit Observer");
  expect(field("New signing secret").value).toBe("");
  expect(api.updateWorkspaceHook).not.toHaveBeenCalled();
});
