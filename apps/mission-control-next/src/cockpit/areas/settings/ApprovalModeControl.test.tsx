// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolApprovalMode } from "@goatcitadel/contracts";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { __resetSettingsChangesForTests } from "../../../features/native-routes/settings/use-settings-change";
import { __resetApprovalModeUncertaintyForTests } from "./approval-mode-state";
import { ApprovalModeControl, ApprovalModeEditor } from "./ApprovalModeControl";
import { useApprovalModeControl } from "./use-approval-mode-control";
import { SHELL_HISTORY_POSITION } from "../../../app/shell-transition";
import { resetSettingsAttempt } from "./settings-attempt.test-support";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import {
  awaitingLlamaApproval,
  llamaPlanFixture,
} from "../../../features/native-routes/settings/llama-setup.test-support";

const api = vi.hoisted(() => ({
  fetchSettings: vi.fn(),
  patchSettings: vi.fn(),
  fetchChangePlan: vi.fn(),
  fetchChangePlans: vi.fn(),
}));
const switchShellMock = vi.hoisted(() => vi.fn<typeof import("../../../shell-preference").switchShell>());
vi.mock("../../../shell-preference", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../shell-preference")>()),
  switchShell: switchShellMock,
}));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({
  ...api,
  isApiRequestError: (value: unknown) => Boolean(value && typeof value === "object" && "status" in value),
}));
vi.mock("../../ui/Dialog", () => ({
  Dialog: (props: { open: boolean; title: string; description?: string; children: ReactNode }) =>
    props.open ? (
      <section role="dialog" aria-label={props.title}>
        <p>{props.description}</p>
        {props.children}
      </section>
    ) : null,
}));
vi.mock("./SettingsApprovalDialog", () => ({
  SettingsApprovalDialog: (props: {
    approvalId: string;
    summary?: string;
    dangerReview?: boolean;
    installationSetting?: boolean;
  }) => (
    <section
      data-in-place-approval={props.approvalId}
      data-danger-review={String(props.dangerReview === true)}
      data-installation-setting={String(props.installationSetting === true)}
    >
      {props.summary}
    </section>
  ),
  reopenSettingsApproval: vi.fn(),
}));
const dialog = () => container.querySelector<HTMLElement>('[role="dialog"]');
let owner: { revision: number; toolApprovalMode: ToolApprovalMode; deploymentProfile?: string };
let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
const button = (label: string) => [...container.querySelectorAll("button")].find((item) => item.textContent === label)!;
async function render() {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <CockpitNavigationProvider>
          <ApprovalModeControl />
        </CockpitNavigationProvider>
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(container.textContent).not.toContain("Loading approval settings"));
}
function SafeOnly() {
  const control = useApprovalModeControl({ scope: "first-run", safeOnly: true });
  return <ApprovalModeEditor control={control} safeOnly />;
}
async function renderSafeOnly() {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <CockpitNavigationProvider>
          <SafeOnly />
        </CockpitNavigationProvider>
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(container.textContent).not.toContain("Loading approval settings"));
}
async function choose(mode: string) {
  await act(async () => {
    const select = container.querySelector("select")!;
    select.value = mode;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
async function click(label: string) {
  await act(async () => button(label).click());
}
function pending(mode: ToolApprovalMode) {
  const base = awaitingLlamaApproval(llamaPlanFixture());
  const canonical = {
    ...base,
    planId: "approval-plan",
    revision: 2,
    summary: "Approval required",
    origin: { workspaceId: "default", surface: "settings" as const },
    request: { kind: "runtime_configuration" as const, change: { operation: "tool_approval_mode" as const, mode } },
    target: { ownerId: "runtime_settings", resourceId: "tool_approval_mode", expectedRevision: 2 },
  };
  api.patchSettings.mockResolvedValue({ ...owner, changePlanReceipt: canonical });
  api.fetchChangePlan.mockResolvedValue(canonical);
  return canonical;
}
vi.mock("@goatcitadel/mission-control-shared/api/client-core", async (importOriginal) =>
  (await import("./settings-attempt.test-support")).withTrackedSettingsSave(
    await importOriginal<typeof import("@goatcitadel/mission-control-shared/api/client-core")>(),
  ),
);
vi.mock("@goatcitadel/mission-control-shared/api/mutation-attempts", async (importOriginal) =>
  (await import("./settings-attempt.test-support")).withSettingsAttemptRead(
    await importOriginal<typeof import("@goatcitadel/mission-control-shared/api/mutation-attempts")>(),
  ),
);
beforeEach(() => {
  vi.resetAllMocks();
  resetSettingsAttempt();
  switchShellMock.mockResolvedValue("cancelled");
  window.history.replaceState(
    { retained: true },
    "",
    "/settings/safety?source=tools&runId=run%2Fone&sessionId=session%3Aone&shell=cockpit#approval-mode",
  );
  owner = { revision: 2, toolApprovalMode: "approve_all", deploymentProfile: "trusted_local" };
  api.fetchSettings.mockImplementation(async () => ({ ...owner }));
  api.patchSettings.mockImplementation(async (input: { toolApprovalMode: ToolApprovalMode }) => {
    owner = { ...owner, revision: owner.revision + 1, toolApprovalMode: input.toolApprovalMode };
    return { ...owner };
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  act(() => root.unmount());
  client.clear();
  container.remove();
  __resetSettingsChangesForTests();
  __resetSessionDraftsForTests();
  __resetApprovalModeUncertaintyForTests();
});

describe("cockpit tool approval rule", () => {
  it("submits only the reviewed mode and current revision and requires canonical acknowledgement", async () => {
    await render();
    await choose("approve_risky");
    await click("Save approval rule");
    expect(api.patchSettings).toHaveBeenCalledExactlyOnceWith({
      expectedRevision: 2,
      toolApprovalMode: "approve_risky",
    });
    await vi.waitFor(() => expect(container.textContent).toContain("Tool approval rule saved and confirmed"));
    expect(container.textContent).not.toContain("Unsaved approval rule draft");
    expect(container.textContent).toContain(
      "Tool grants, deny rules, and required high-risk approvals remain authoritative",
    );
    expect(container.textContent).toContain("Deployment: Trusted local");
    expect(container.textContent).not.toContain("trusted_local");
    expect(container.textContent).not.toContain("settings revision");
  });

  it("retains a pending owner approval and exposes its exact approval link without claiming saved", async () => {
    pending("approve_risky");
    await render();
    await choose("approve_risky");
    await click("Save approval rule");
    await vi.waitFor(() =>
      expect(api.fetchChangePlan).toHaveBeenCalledWith("approval-plan", { workspaceId: "default" }),
    );
    expect(container.textContent).toContain("draft remains unsaved");
    expect(container.textContent).not.toContain("Tool approval rule saved");
    expect(button("Save approval rule").disabled).toBe(true);
    let link!: HTMLAnchorElement;
    await vi.waitFor(() => {
      link = container.querySelector<HTMLAnchorElement>('a[href^="/inbox?"]')!;
      expect(link).not.toBeNull();
    });
    const target = new URL(link.href);
    expect(target.searchParams.getAll("approvalId")).toEqual(["approval-1"]);
    expect(target.searchParams.get("workspaceId")).toBe("default");
    expect(target.searchParams.get("source")).toBe("tools");
    expect(target.searchParams.get("runId")).toBe("run/one");
    expect(target.searchParams.get("sessionId")).toBe("session:one");
    expect(target.hash).toBe("#approval-mode");
    expect(target.searchParams.get("shell")).toBe("cockpit");
    expect(target.searchParams.has("shellScope")).toBe(false);
    const originalDocument = window.document;
    const originalHistoryState = window.history.state;
    const originalHistoryStateSnapshot = { ...originalHistoryState };
    const originalHistoryPosition = originalHistoryState[SHELL_HISTORY_POSITION];
    const push = vi.spyOn(window.history, "pushState");
    await act(async () => {
      link.click();
    });
    expect(switchShellMock).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    const findAction = (label: string) =>
      [...document.querySelectorAll("button")].find((item) => item.textContent === label)!;
    await vi.waitFor(() => expect(findAction("Cancel")).toBeDefined());
    await act(async () => findAction("Cancel").click());
    expect(container.querySelector("select")!.value).toBe("approve_risky");
    expect(window.location.pathname).toBe("/settings/safety");
    expect(push).not.toHaveBeenCalled();
    await act(async () => link.click());
    await vi.waitFor(() => expect(findAction("Keep draft and close")).toBeDefined());
    await act(async () => findAction("Keep draft and close").click());
    await vi.waitFor(() => expect(window.location.pathname).toBe("/inbox"));
    expect(push).toHaveBeenCalledOnce();
    expect(switchShellMock).not.toHaveBeenCalled();
    expect(window.document).toBe(originalDocument);
    expect(originalHistoryState.retained).toBe(true);
    expect(originalHistoryState).toEqual(originalHistoryStateSnapshot);
    expect(window.history.state[SHELL_HISTORY_POSITION]).toBe(originalHistoryPosition + 1);
    expect(container.querySelector("select")!.value).toBe("approve_risky");
    push.mockRestore();
    expect(api.patchSettings).toHaveBeenCalledTimes(1);
    expect(button("Save approval rule").disabled).toBe(true);
  });

  it("opens the approval rule's approval in place, with the Inbox one link away and no Continue step", async () => {
    pending("approve_risky");
    await render();
    await choose("approve_risky");
    await click("Save approval rule");
    await vi.waitFor(() => expect(container.querySelector('[data-in-place-approval="approval-1"]')).not.toBeNull());
    expect(container.textContent).toContain("Change the approval rule to");
    // The rule can be danger (skipping prompts), so its dialog keeps the two-step review.
    expect(container.querySelector("[data-in-place-approval]")?.getAttribute("data-danger-review")).toBe("true");
    // A runtime-settings plan made under the default workspace, so it can be decided from any selected workspace.
    expect(container.querySelector("[data-in-place-approval]")?.getAttribute("data-installation-setting")).toBe("true");
    expect(container.querySelector('a[href^="/inbox?"]')?.textContent).toBe("Open in Inbox");
    expect(
      [...container.querySelectorAll("button")].some((item) => item.textContent === "Continue approved change"),
    ).toBe(false);
    // Nothing applied by the page itself: the save went out once and the draft stays unsaved until confirmed.
    expect(api.patchSettings).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("draft remains unsaved");
  });

  it("rejects a change plan for a different approval mode", async () => {
    pending("bypass");
    await render();
    await choose("approve_risky");
    await click("Save approval rule");
    await vi.waitFor(() =>
      expect(container.textContent).toContain("Change evidence does not match this Settings save"),
    );
    expect(button("Save approval rule").disabled).toBe(true);
    expect(container.textContent).toContain("Unsaved approval rule draft");
  });

  it("removes submitted and approval-action hints only after canonical settings settlement", async () => {
    const canonical = pending("approve_risky");
    await render();
    await choose("approve_risky");
    await click("Save approval rule");
    await vi.waitFor(() => expect(container.textContent).toContain("Change submitted."));
    owner = { ...owner, revision: 3, toolApprovalMode: "approve_risky" };
    api.fetchChangePlan.mockResolvedValue({
      ...canonical,
      status: "completed",
      revision: 4,
      requiredAction: undefined,
    });
    await click("Refresh approval change");
    await vi.waitFor(() => expect(container.textContent).toContain("Change saved and confirmed."));
    expect(container.textContent).not.toContain("Change submitted.");
    expect(container.textContent).not.toContain("Continue approved change");
    expect(container.textContent).not.toContain("Review required approval");
  });

  it("re-reads the revision before mutation and preserves a stale draft", async () => {
    await render();
    await choose("approve_risky");
    owner = { ...owner, revision: 3 };
    await click("Save approval rule");
    expect(api.patchSettings).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(container.textContent).toContain("Approval settings changed"));
    expect(container.querySelector("select")!.value).toBe("approve_risky");
    expect(button("Save approval rule").disabled).toBe(true);
    await click("Apply draft to latest version");
    await click("Save approval rule");
    expect(api.patchSettings).toHaveBeenCalledExactlyOnceWith({
      expectedRevision: 3,
      toolApprovalMode: "approve_risky",
    });
  });

  it("requires a dangerous, revision-bound confirmation before requesting bypass", async () => {
    pending("bypass");
    await render();
    await choose("bypass");
    await click("Review prompt skipping");
    expect(api.patchSettings).not.toHaveBeenCalled();
    const actions = [...dialog()!.querySelectorAll("button")];
    expect(actions.map((item) => item.textContent)).toEqual(["Skip normal prompts", "Keep current rule"]);
    // Reversible but risky: the primary action carries a shield, not red (DESIGN › Decisions and danger).
    expect(actions[0]!.className).toContain("bg-accent");
    expect(actions[0]!.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(actions[0]!.disabled).toBe(false);
    expect(dialog()!.textContent).not.toContain("revision");
    expect(dialog()!.textContent).toContain("Deny rules, Nuclear risk and risky-shell approvals");
    await click("Skip normal prompts");
    expect(api.patchSettings).toHaveBeenCalledExactlyOnceWith({ expectedRevision: 2, toolApprovalMode: "bypass" });
    expect(container.textContent).toContain("draft remains unsaved");
  });

  it("does not mutate when bypass review is cancelled", async () => {
    await render();
    await choose("bypass");
    await click("Review prompt skipping");
    await click("Keep current rule");
    expect(api.patchSettings).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it("invalidates bypass confirmation when the canonical revision changes", async () => {
    await render();
    await choose("bypass");
    await click("Review prompt skipping");
    owner = { ...owner, revision: 3, deploymentProfile: "remote_hardened" };
    await act(async () => {
      client.setQueryData(["system", "settings-governed"], { ...owner });
    });
    await vi.waitFor(() => expect(button("Skip normal prompts").disabled).toBe(true));
    await click("Skip normal prompts");
    expect(api.patchSettings).not.toHaveBeenCalled();
  });

  it("keeps bypass unavailable for Remote Hardened even if a select event is forced", async () => {
    owner.deploymentProfile = "remote_hardened";
    await render();
    expect(container.querySelector<HTMLOptionElement>('option[value="bypass"]')!.disabled).toBe(true);
    await choose("bypass");
    expect(button("Review prompt skipping").disabled).toBe(true);
    await click("Review prompt skipping");
    expect(api.patchSettings).not.toHaveBeenCalled();
  });

  it("ties the reason Skip normal prompts is unavailable to the approval rule select", async () => {
    owner.deploymentProfile = "remote_hardened";
    await render();
    const select = container.querySelector("select")!;
    const described = select
      .getAttribute("aria-describedby")!
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent)
      .join(" ");
    expect(described).toContain(
      "Skip normal prompts is unavailable here. Remote Hardened keeps normal prompt skipping unavailable.",
    );
  });

  it("explains Skip normal prompts on first run instead of only saying it is unavailable", async () => {
    await renderSafeOnly();
    expect(container.textContent).toContain(
      "Skip normal prompts lets allowed tools run without normal prompts. Setup keeps it off, so normal prompts stay on. You can turn it on later in Settings › Safety.",
    );
    expect(container.textContent).not.toContain("Guided setup requires an approval rule");
  });

  it("does not say normal prompts stay on when the saved rule already skips them", async () => {
    owner.toolApprovalMode = "bypass";
    await renderSafeOnly();
    expect(container.textContent).toContain(
      "Skip normal prompts lets allowed tools run without normal prompts. It is already the saved rule, and setup cannot choose it. Change it in Settings › Safety.",
    );
    expect(container.textContent).not.toContain("normal prompts stay on");
  });

  it("does not promise a later switch on first run under Remote Hardened", async () => {
    owner.deploymentProfile = "remote_hardened";
    await renderSafeOnly();
    expect(container.textContent).toContain(
      "Setup keeps it off, so normal prompts stay on. Remote Hardened keeps normal prompt skipping unavailable.",
    );
    expect(container.textContent).not.toContain("You can turn it on later");
  });

  it("fails closed when the owner profile is missing", async () => {
    delete owner.deploymentProfile;
    await render();
    expect(container.textContent).toContain("The approval mode, deployment profile, or saved version could not load");
    expect(container.querySelector("select")).toBeNull();
    expect(api.patchSettings).not.toHaveBeenCalled();
  });

  it("retains the unknown-write lock across navigation and refresh", async () => {
    api.patchSettings.mockRejectedValue(new Error("Network error"));
    await render();
    await choose("approve_risky");
    await click("Save approval rule");
    await vi.waitFor(() => expect(container.textContent).toContain("this save isn't confirmed yet"));
    expect(container.textContent).not.toContain("was not saved");
    await act(async () => root.render(null));
    await render();
    await click("Refresh approval settings");
    expect(container.textContent).toContain("this save isn't confirmed yet");
    expect(button("Save approval rule").disabled).toBe(true);
    expect(api.patchSettings).toHaveBeenCalledTimes(1);
    const recovery = [...container.querySelectorAll("a")].find(
      (link) => link.textContent === "Inspect tool settings activity",
    )!;
    const href = new URL(recovery.href);
    expect(href.pathname).toBe("/settings/safety");
    expect(href.hash).toBe("#approval-mode");
    expect(href.searchParams.get("source")).toBe("tools");
    expect(href.searchParams.get("shell")).toBe("cockpit");
    expect(container.querySelector('a[href*="shell=classic"]')).toBeNull();
  });

  it("unlocks from Check saved rule once the saved rule and open changes can be read", async () => {
    api.patchSettings.mockRejectedValue(new Error("Network error"));
    api.fetchChangePlans.mockRejectedValue(new Error("Network error"));
    await render();
    await choose("approve_risky");
    await click("Save approval rule");
    await vi.waitFor(() => expect(button("Check saved rule")).toBeDefined());
    expect(button("Save approval rule").disabled).toBe(true);
    // The Gateway answers: the rule was never saved, so the draft stays and saving works again.
    api.fetchChangePlans.mockResolvedValue({ items: [] });
    await click("Check saved rule");
    await vi.waitFor(() =>
      expect(container.textContent).toContain(
        "Your approval rule was not saved. Your draft is kept, so you can save it again.",
      ),
    );
    expect(button("Check saved rule")).toBeUndefined();
    // The notice comes first; saving unlocks once the settings have been read again.
    await vi.waitFor(() => expect(button("Save approval rule").disabled).toBe(false));
    expect(api.patchSettings).toHaveBeenCalledTimes(1);
  });

  it("leads to an earlier change that is still waiting instead of saying settings changed", async () => {
    api.patchSettings.mockRejectedValue({
      status: 409,
      body: { code: "WRITE_CONFLICT", details: { resourceKind: "change_plan", resourceId: "plan-waiting" } },
    });
    api.fetchChangePlan.mockRejectedValue(new Error("offline"));
    await render();
    await choose("approve_risky");
    await click("Save approval rule");
    await vi.waitFor(() => expect(container.textContent).toContain("One change to this rule is already waiting."));
    expect(container.textContent).toContain("Open Inbox to approve it.");
    expect(container.textContent).not.toContain("changed since your draft started");
    expect(button("Save approval rule").disabled).toBe(true);
    expect(container.textContent).toContain("Unsaved approval rule draft");
    expect(api.patchSettings).toHaveBeenCalledTimes(1);
  });

  it("opens an earlier waiting change's approval once, never twice", async () => {
    pending("approve_risky");
    api.patchSettings.mockRejectedValue({
      status: 409,
      body: { code: "WRITE_CONFLICT", details: { resourceKind: "change_plan", resourceId: "approval-plan" } },
    });
    await render();
    await choose("approve_risky");
    await click("Save approval rule");
    await vi.waitFor(() => expect(container.querySelector("[data-in-place-approval]")).not.toBeNull());
    expect(container.querySelectorAll("[data-in-place-approval]")).toHaveLength(1);
    // A waiting change to the rule needs the same review step, and works from any workspace, as the save's own dialog.
    const owner = container.querySelector("[data-in-place-approval]")!;
    expect(owner.getAttribute("data-danger-review")).toBe("true");
    expect(owner.getAttribute("data-installation-setting")).toBe("true");
  });

  it("locks mismatched completed settings instead of claiming success", async () => {
    api.patchSettings.mockResolvedValue({ ...owner, revision: 3 });
    await render();
    await choose("approve_risky");
    await click("Save approval rule");
    await vi.waitFor(() => expect(container.textContent).toContain("this save isn't confirmed yet"));
    expect(container.textContent).not.toContain("Tool approval rule saved");
  });

  it("allows explicit rebase only for an owner-authored revision rejection", async () => {
    api.patchSettings.mockImplementationOnce(async () => {
      owner = { ...owner, revision: 3 };
      throw { status: 409, body: { code: "STATE_CONFLICT", details: { expectedRevision: 2, currentRevision: 3 } } };
    });
    await render();
    await choose("approve_risky");
    await click("Save approval rule");
    expect(container.textContent).toContain("Not saved: the settings changed since your draft started");
    expect(container.textContent).not.toContain("Save outcome is uncertain");
    await click("Apply draft to latest version");
    await click("Save approval rule");
    expect(api.patchSettings).toHaveBeenLastCalledWith({ expectedRevision: 3, toolApprovalMode: "approve_risky" });
  });
});
