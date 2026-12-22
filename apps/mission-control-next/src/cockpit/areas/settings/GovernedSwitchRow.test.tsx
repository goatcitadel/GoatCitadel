// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalRequest } from "@goatcitadel/contracts";
import { freshReadsActive } from "@goatcitadel/mission-control-shared/api/fresh-reads";
import {
  __resetSessionDraftsForTests,
  hasSessionDraft,
  useSessionDraft,
} from "../../../features/native-routes/library/session-drafts";
import { hasDirtySections, useBeforeUnloadGuard } from "../../../features/native-routes/library/use-form-dirty";
import { __resetSettingsChangesForTests } from "../../../features/native-routes/settings/use-settings-change";
import {
  awaitingLlamaApproval,
  llamaPlanFixture,
} from "../../../features/native-routes/settings/llama-setup.test-support";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import { ChatThinkingStreamControl } from "./ChatThinkingStreamControl";
import { ClaudeCliToolBridgeControl } from "./ClaudeCliToolBridgeControl";
import { __resetLeftFlipsForTests } from "./left-flips";
import { useGovernedSettingsQuery } from "./governed-settings-query";
import { __resetSettingsApprovalDialogsForTests } from "./SettingsApprovalDialog";
import { resetSettingsAttempt, settingsAttempt } from "./settings-attempt.test-support";
import { useGovernedRuntimeSetting } from "./use-governed-runtime-setting";

const api = vi.hoisted(() => ({
  fetchSettings: vi.fn(),
  patchSettings: vi.fn(),
  fetchChangePlan: vi.fn(),
  fetchChangePlans: vi.fn(),
  fetchApproval: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/api/approvals", () => ({ fetchApproval: api.fetchApproval }));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({
  fetchSettings: api.fetchSettings,
  patchSettings: api.patchSettings,
  fetchChangePlan: api.fetchChangePlan,
  fetchChangePlans: api.fetchChangePlans,
  isApiRequestError: (value: unknown) => Boolean(value && typeof value === "object" && "status" in value),
}));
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
vi.mock("../../../features/native-routes/projects/use-project-access", () => ({
  useProjectAccess: () => ({ identity: "access-1" }),
}));
vi.mock("../inbox/ApprovalReviewSummary", () => ({ ApprovalReviewSummary: () => <p>Evidence</p> }));
vi.mock("../inbox/ApprovalDecisionBar", () => ({
  ApprovalDecisionBar: ({ onResolved }: { onResolved: () => void }) => (
    <button type="button" onClick={() => onResolved()}>
      Decide
    </button>
  ),
}));

const FLAG = "chatThinkingStreamV1Enabled";
const DRAFT_KEY = "features:system:chat-thinking-stream";
type Features = Record<string, boolean>;

/** A Gateway with one saved state: writes apply at once, or wait for an approval that `decide` settles. */
const gateway = {
  revision: 4,
  features: {} as Features,
  needsApproval: false,
  plan: undefined as ReturnType<typeof waitingPlan> | undefined,
  approvalStatus: "pending" as ApprovalRequest["status"],
};
const snapshot = () => ({ revision: gateway.revision, features: { ...gateway.features } });
const waitingPlan = (enabled: boolean, expectedRevision: number) => ({
  ...awaitingLlamaApproval(llamaPlanFixture()),
  origin: { workspaceId: "default", surface: "settings" as const },
  request: {
    kind: "runtime_configuration" as const,
    change: { operation: "feature_flag" as const, flag: FLAG, enabled },
  },
  target: { ownerId: "runtime_settings", resourceId: `feature:${FLAG}`, expectedRevision },
});
function store(features: Features) {
  gateway.features = { ...gateway.features, ...features };
  gateway.revision += 1;
}
function decide(approved: boolean) {
  const plan = gateway.plan!;
  gateway.approvalStatus = approved ? "approved" : "rejected";
  if (approved) store({ [FLAG]: plan.request.change.enabled });
  gateway.plan = {
    ...plan,
    revision: plan.revision + 1,
    status: approved ? "completed" : "cancelled",
    requiredAction: undefined,
    ...(approved ? {} : { result: { summary: "Approval is denied.", failureCode: "approval_denied" } }),
  } as unknown as typeof plan;
}

async function settle() {
  for (let tick = 0; tick < 8; tick += 1)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
}

async function mount(controls: ReactNode = <ChatThinkingStreamControl />) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <CockpitNavigationProvider>{controls}</CockpitNavigationProvider>
      </QueryClientProvider>,
    ),
  );
  await settle();
  const unmount = () => {
    act(() => root.unmount());
    client.clear();
    container.remove();
  };
  return { container, client, unmount };
}

const toggle = () => document.querySelector<HTMLButtonElement>('[role="switch"]')!;
const position = () => toggle().getAttribute("aria-checked");
const buttons = (label: string) =>
  [...document.querySelectorAll("button")].filter((entry) => entry.textContent?.trim() === label);
const text = () => document.body.textContent ?? "";
async function click(element: HTMLElement) {
  await act(async () => {
    element.focus();
    element.click();
  });
  await settle();
}

/** The dialog loads its controls on first use. */
async function clickDecide() {
  await vi.waitFor(() => expect(buttons("Decide")).toHaveLength(1));
  await click(buttons("Decide")[0]!);
}

let mounted: Awaited<ReturnType<typeof mount>> | undefined;
beforeEach(() => {
  resetSettingsAttempt();
  Object.assign(gateway, {
    revision: 4,
    features: { [FLAG]: false },
    needsApproval: false,
    plan: undefined,
    approvalStatus: "pending",
  });
  api.fetchSettings.mockImplementation(async () => snapshot());
  api.patchSettings.mockImplementation(async (input: { expectedRevision: number; features: Features }) => {
    if (input.expectedRevision !== gateway.revision) throw { status: 409, kind: "http", body: {} };
    if (gateway.needsApproval) {
      gateway.approvalStatus = "pending";
      gateway.plan = waitingPlan(input.features[FLAG]!, input.expectedRevision);
      return { ...snapshot(), changePlanReceipt: gateway.plan };
    }
    store(input.features);
    return {
      ...snapshot(),
      changePlanReceipt: { planId: `plan-${gateway.revision}`, status: "completed", revision: 1, summary: "Done." },
    };
  });
  api.fetchChangePlan.mockImplementation(async () => gateway.plan);
  api.fetchChangePlans.mockResolvedValue({ items: [] });
  api.fetchApproval.mockImplementation(async (approvalId: string) => ({
    approvalId,
    kind: "change_plan_effect",
    riskLevel: "caution",
    status: gateway.approvalStatus,
    payload: {},
    preview: {},
    createdAt: "2026-12-21T00:00:00Z",
    explanationStatus: "not_requested",
  }));
});
afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  __resetSettingsChangesForTests();
  __resetLeftFlipsForTests();
  __resetSessionDraftsForTests();
  __resetSettingsApprovalDialogsForTests();
  vi.resetAllMocks();
});

describe("a switch that applies when flipped", () => {
  it("saves once when the switch is flipped, with no Save button", async () => {
    mounted = await mount();
    expect(buttons("Save setting")).toHaveLength(0);
    await click(toggle());
    expect(api.patchSettings).toHaveBeenCalledExactlyOnceWith({ expectedRevision: 4, features: { [FLAG]: true } });
    expect(position()).toBe("true");
    expect(text()).toContain("Turned on.");
    expect(text()).not.toMatch(/Unsaved draft|Current:|Setting saved/u);
  });

  it("sends one save when flipped twice before the first answer", async () => {
    let answer!: () => void;
    const write = api.patchSettings.getMockImplementation()!;
    api.patchSettings.mockImplementation(async (input) => {
      await new Promise<void>((resolve) => (answer = resolve));
      return write(input);
    });
    mounted = await mount();
    await act(async () => {
      toggle().click();
      toggle().click();
    });
    await settle();
    // Saving: the requested position shows, and the switch stays focusable instead of going native-disabled.
    expect(position()).toBe("true");
    expect(toggle().getAttribute("aria-busy")).toBe("true");
    expect(toggle().disabled).toBe(false);
    await click(toggle());
    await act(async () => answer());
    await settle();
    expect(api.patchSettings).toHaveBeenCalledTimes(1);
    expect(position()).toBe("true");
  });

  it("waits in place with one Review approval button, then turns on once approved", async () => {
    gateway.needsApproval = true;
    mounted = await mount();
    await click(toggle());
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(mounted.container.textContent).toContain("Waiting for your approval");
    expect(position()).toBe("true");
    expect(toggle().getAttribute("aria-disabled")).toBe("true");
    expect(buttons("Review approval")).toHaveLength(1);
    expect(buttons("Refresh change status")).toHaveLength(0);
    expect(text()).not.toContain("Open in Inbox");
    // The save was sent, so leaving the page is not leaving unsaved work.
    expect(hasDirtySections()).toBe(false);
    decide(true);
    await clickDecide();
    expect(position()).toBe("true");
    expect(text()).toContain("Turned on.");
    expect(buttons("Undo")).toHaveLength(1);
  });

  it("returns to the saved position and says 'Not changed. You denied it.' after a denial", async () => {
    gateway.needsApproval = true;
    mounted = await mount();
    await click(toggle());
    decide(false);
    await clickDecide();
    expect(position()).toBe("false");
    expect(text()).toContain("Not changed. You denied it.");
    expect(text()).not.toMatch(/draft/iu);
    expect(toggle().getAttribute("aria-disabled")).toBeNull();
    expect(buttons("Undo")).toHaveLength(0);
  });

  it("shows a denial at once, while the change itself is still being closed", async () => {
    gateway.needsApproval = true;
    mounted = await mount();
    await click(toggle());
    gateway.approvalStatus = "rejected";
    await clickDecide();
    expect(position()).toBe("false");
    expect(text()).toContain("Not changed. You denied it.");
    expect(toggle().getAttribute("aria-disabled")).toBe("true");
  });

  it("says an expired approval changed nothing", async () => {
    gateway.needsApproval = true;
    mounted = await mount();
    await click(toggle());
    decide(false);
    gateway.plan = {
      ...gateway.plan!,
      status: "failed",
      result: { summary: "Expired.", failureCode: "expired" },
    } as unknown as typeof gateway.plan;
    gateway.approvalStatus = "pending";
    await clickDecide();
    expect(position()).toBe("false");
    expect(text()).toContain("Not changed. The approval expired.");
  });

  it("keeps the switch locked while the outcome is unknown", async () => {
    api.patchSettings.mockRejectedValue(new Error("Failed to fetch"));
    settingsAttempt.read.mockResolvedValue({ status: "pending", claimExpired: false });
    mounted = await mount();
    await click(toggle());
    expect(position()).toBe("true");
    expect(toggle().getAttribute("aria-disabled")).toBe("true");
    expect(text()).toContain("isn't confirmed yet");
    expect(text()).toContain("Inspect Model reasoning in Chat setting activity");
    await click(toggle());
    expect(api.patchSettings).toHaveBeenCalledTimes(1);
    // It finished without saving: the switch goes back and says so.
    settingsAttempt.read.mockResolvedValue({ status: "completed", claimExpired: false });
    await click(buttons("Check again")[0]!);
    expect(position()).toBe("false");
    expect(text()).toContain("Not changed. GoatCitadel didn't save this.");
    expect(text()).not.toMatch(/draft/iu);
  });

  it("shows a change found after a lost answer as waiting, in the requested position", async () => {
    api.patchSettings.mockRejectedValue(new Error("Failed to fetch"));
    gateway.plan = waitingPlan(true, 4);
    api.fetchChangePlans.mockResolvedValue({ items: [gateway.plan] });
    mounted = await mount();
    await click(toggle());
    expect(position()).toBe("true");
    // It is this flip's own request, so it reads like any other change waiting here.
    expect(mounted.container.textContent).toContain("Waiting for your approval");
    expect(text()).not.toContain("already waiting");
    expect(buttons("Review approval")).toHaveLength(1);
    expect(buttons("Review the waiting change")).toHaveLength(0);
    expect(toggle().getAttribute("aria-disabled")).toBe("true");
    decide(true);
    await clickDecide();
    expect(position()).toBe("true");
    expect(text()).toContain("Turned on.");
  });

  it("offers Undo after a confirmed change and sends the previous value", async () => {
    mounted = await mount();
    await click(toggle());
    await click(buttons("Undo")[0]!);
    expect(api.patchSettings).toHaveBeenLastCalledWith({ expectedRevision: 5, features: { [FLAG]: false } });
    expect(position()).toBe("false");
    expect(text()).toContain("Turned off.");
    // Undo's own button may go away, so keyboard focus moves to the switch.
    expect(document.activeElement).toBe(toggle());
  });

  it("withdraws Undo once the value moves again", async () => {
    mounted = await mount();
    await click(toggle());
    expect(buttons("Undo")).toHaveLength(1);
    store({ [FLAG]: false });
    await act(async () => mounted!.client.refetchQueries());
    await settle();
    expect(position()).toBe("false");
    expect(buttons("Undo")).toHaveLength(0);
    expect(text()).not.toContain("Turned on.");
  });

  it("offers no Undo for a change confirmed on an earlier visit", async () => {
    mounted = await mount();
    await click(toggle());
    mounted.unmount();
    mounted = await mount();
    expect(position()).toBe("true");
    expect(buttons("Undo")).toHaveLength(0);
    expect(text()).not.toContain("Turned on.");
  });

  it("moves focus back to the switch after the approval closes", async () => {
    gateway.needsApproval = true;
    mounted = await mount();
    await click(toggle());
    expect(document.activeElement).not.toBe(toggle());
    decide(false);
    await clickDecide();
    await vi.waitFor(() => expect(document.activeElement).toBe(toggle()));
  });

  it("continues on the newer version when only another setting changed", async () => {
    mounted = await mount();
    store({ somethingElse: true });
    await click(toggle());
    expect(api.patchSettings).toHaveBeenCalledExactlyOnceWith({ expectedRevision: 5, features: { [FLAG]: true } });
    expect(text()).toContain("Turned on.");
  });

  it("follows an approval raised on the newer version to its end", async () => {
    gateway.needsApproval = true;
    mounted = await mount();
    store({ somethingElse: true });
    await click(toggle());
    decide(true);
    await clickDecide();
    expect(text()).toContain("Turned on.");
  });

  it("sends nothing when this setting itself changed elsewhere", async () => {
    mounted = await mount();
    store({ [FLAG]: true });
    await click(toggle());
    expect(api.patchSettings).not.toHaveBeenCalled();
    expect(position()).toBe("true");
    expect(text()).toContain("This setting changed elsewhere, so your change wasn't sent.");
    expect(buttons("Undo")).toHaveLength(0);
  });

  it.each([
    [
      "refused",
      () => api.patchSettings.mockRejectedValue({ status: 422, kind: "http", body: { error: "Managed." } }),
      "Not changed.",
    ],
    [
      "met by a conflict",
      () => api.patchSettings.mockRejectedValue({ status: 409, kind: "http", body: {} }),
      "Not changed. Settings changed elsewhere",
    ],
  ])("returns to the saved position when the save is %s", async (_name, arrange, sentence) => {
    arrange();
    mounted = await mount();
    await click(toggle());
    expect(position()).toBe("false");
    expect(text()).toContain(sentence);
    expect(text()).not.toMatch(/draft/iu);
    expect(hasDirtySections()).toBe(false);
    expect(toggle().getAttribute("aria-disabled")).toBeNull();
  });

  it("returns to the saved position when the settings can't be read before sending", async () => {
    mounted = await mount();
    api.fetchSettings.mockRejectedValueOnce(new Error("Failed to fetch"));
    await click(toggle());
    expect(api.patchSettings).not.toHaveBeenCalled();
    expect(position()).toBe("false");
    expect(text()).toContain("Not changed. The current settings couldn't be read.");
  });

  it("shows the waiting change again after leaving the page and coming back", async () => {
    gateway.needsApproval = true;
    mounted = await mount();
    await click(toggle());
    mounted.unmount();
    mounted = await mount();
    expect(position()).toBe("true");
    expect(mounted.container.textContent).toContain("Waiting for your approval");
    expect(buttons("Review approval")).toHaveLength(1);
    // Approved from the Inbox instead: the next look at the plan confirms it here.
    decide(true);
    mounted.unmount();
    mounted = await mount();
    expect(position()).toBe("true");
    expect(text()).toContain("Turned on.");
  });

  it("keeps no unsaved state when the save is refused after the operator left", async () => {
    let refuse!: () => void;
    api.patchSettings.mockImplementation(
      () => new Promise((_resolve, reject) => (refuse = () => reject({ status: 422, kind: "http", body: {} }))),
    );
    mounted = await mount();
    await click(toggle());
    mounted.unmount();
    await act(async () => refuse());
    await settle();
    expect(hasSessionDraft(DRAFT_KEY)).toBe(false);
    mounted = await mount();
    expect(position()).toBe("false");
    expect(toggle().getAttribute("aria-disabled")).toBeNull();
  });

  it("keeps Refresh change status and the Inbox link when the approval can't be read", async () => {
    gateway.needsApproval = true;
    api.fetchApproval.mockRejectedValue(new Error("offline"));
    mounted = await mount();
    await click(toggle());
    expect(text()).toContain("could not be loaded");
    expect(buttons("Refresh change status")).toHaveLength(1);
    expect(text()).toContain("Open in Inbox");
    expect(buttons("Review approval")).toHaveLength(0);
  });

  it("does not show an old unsaved draft as if it were saved", async () => {
    function OldDraft() {
      const draft = useSessionDraft(DRAFT_KEY, false, 4, { label: "Old" });
      return (
        <button type="button" onClick={() => draft.setValue(true)}>
          Leave a draft
        </button>
      );
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => root.render(<OldDraft />));
    await act(async () => container.querySelector("button")!.click());
    act(() => root.unmount());
    container.remove();
    mounted = await mount();
    expect(position()).toBe("false");
    expect(hasDirtySections()).toBe(false);
    await click(toggle());
    expect(api.patchSettings).toHaveBeenCalledExactlyOnceWith({ expectedRevision: 4, features: { [FLAG]: true } });
  });

  it("keeps the technical name and version in a More disclosure that is always there", async () => {
    mounted = await mount();
    const more = [...document.querySelectorAll("details")].find((entry) => entry.textContent?.startsWith("More"))!;
    expect(more.open).toBe(false);
    expect(more.textContent).toContain("Used in: Chat");
    expect(more.textContent).toContain(`features.${FLAG} · Settings version 4`);
    // What the operator needs before deciding stays outside it.
    expect(more.textContent).not.toContain("unreviewed text");
    expect(text()).toContain("unreviewed text");
  });
});

/** The Gateway refuses the save because an earlier change to this setting is still waiting. */
function meetAnEarlierChange() {
  gateway.plan = waitingPlan(true, 4);
  api.patchSettings.mockRejectedValue({
    status: 409,
    kind: "http",
    body: { code: "WRITE_CONFLICT", details: { resourceKind: "change_plan", resourceId: gateway.plan.planId } },
  });
}

describe("a followed change that has ended", () => {
  it("stays unconfirmed, locked and in the requested position when the settings can't be read", async () => {
    meetAnEarlierChange();
    mounted = await mount();
    await click(toggle());
    decide(true);
    api.fetchSettings.mockRejectedValue(new Error("Failed to fetch"));
    await clickDecide();
    expect(text()).toContain("isn't confirmed yet");
    expect(text()).not.toContain("Not changed");
    expect(position()).toBe("true");
    expect(toggle().getAttribute("aria-disabled")).toBe("true");
    expect(buttons("Check again")).toHaveLength(1);
    // Still unreadable: checking again keeps the switch on screen and locked.
    await click(buttons("Check again")[0]!);
    expect(position()).toBe("true");
    expect(text()).not.toContain("Not changed");
    api.fetchSettings.mockImplementation(async () => snapshot());
    await click(buttons("Check again")[0]!);
    expect(position()).toBe("true");
    expect(text()).toContain("Turned on.");
    expect(toggle().getAttribute("aria-disabled")).toBeNull();
  });

  it.each([
    ["applied", true, "true", "Turned on."],
    ["did not apply", false, "false", "Not changed. The change that was waiting has ended."],
  ])(
    "stays locked when the earlier change had already ended, then settles it: %s",
    async (_name, approved, settled, sentence) => {
      mounted = await mount();
      meetAnEarlierChange();
      const refusal = api.patchSettings.getMockImplementation()!;
      // The earlier change ends just before this save meets it, and the settings can't be read from then on.
      api.patchSettings.mockImplementation(async (input) => {
        decide(approved);
        api.fetchSettings.mockRejectedValue(new Error("Failed to fetch"));
        return refusal(input);
      });
      await click(toggle());
      expect(position()).toBe("true");
      expect(toggle().getAttribute("aria-disabled")).toBe("true");
      expect(text()).toContain("isn't confirmed yet");
      expect(text()).not.toContain("Not changed");
      // It has ended, so there is nothing left to approve in the Inbox.
      expect(text()).not.toContain("Open Inbox");
      expect(buttons("Check again")).toHaveLength(1);
      await click(toggle());
      expect(api.patchSettings).toHaveBeenCalledTimes(1);
      await click(buttons("Check again")[0]!);
      expect(position()).toBe("true");
      expect(toggle().getAttribute("aria-disabled")).toBe("true");
      expect(text()).toContain("isn't confirmed yet");
      api.fetchSettings.mockImplementation(async () => snapshot());
      await click(buttons("Check again")[0]!);
      expect(position()).toBe(settled);
      expect(text()).toContain(sentence);
      expect(toggle().getAttribute("aria-disabled")).toBeNull();
      expect(buttons("Check again")).toHaveLength(0);
    },
  );

  it("says a followed change applied when the setting was changed back after it", async () => {
    meetAnEarlierChange();
    mounted = await mount();
    await click(toggle());
    decide(true);
    store({ [FLAG]: false });
    await clickDecide();
    expect(position()).toBe("false");
    expect(text()).toContain("This change was applied, but the setting has changed again since.");
    expect(text()).not.toContain("Not changed");
  });

  it("offers no approval for a change that ended while it was waiting here", async () => {
    meetAnEarlierChange();
    mounted = await mount();
    await click(toggle());
    expect(buttons("Review the waiting change")).toHaveLength(1);
    // Approved elsewhere: this row still holds the approval it showed.
    decide(true);
    api.fetchSettings.mockRejectedValue(new Error("Failed to fetch"));
    await click(buttons("Check again")[0]!);
    expect(text()).toContain("isn't confirmed yet");
    expect(buttons("Review the waiting change")).toHaveLength(0);
    expect(buttons("Review approval")).toHaveLength(0);
    expect(buttons("Check again")).toHaveLength(1);
    expect(toggle().getAttribute("aria-disabled")).toBe("true");
  });

  it("does not compare a read that began before the change applied", async () => {
    meetAnEarlierChange();
    mounted = await mount();
    await click(toggle());
    const before = snapshot();
    decide(true);
    // A plain read joins the poll already on its way; only a fresh one sees the applied change.
    api.fetchSettings.mockImplementation(async () => (freshReadsActive() ? snapshot() : before));
    await clickDecide();
    expect(text()).not.toContain("Not changed");
    expect(text()).toContain("Turned on.");
    expect(position()).toBe("true");
  });

  it("says Not changed once a fresh read shows another value", async () => {
    meetAnEarlierChange();
    mounted = await mount();
    await click(toggle());
    decide(false);
    gateway.approvalStatus = "approved";
    await clickDecide();
    expect(text()).toContain("Not changed. The change that was waiting has ended.");
    expect(position()).toBe("false");
    expect(toggle().getAttribute("aria-disabled")).toBeNull();
  });
});

describe("a change the row can't confirm", () => {
  it("offers refresh and the Inbox while the change can't be checked", async () => {
    gateway.needsApproval = true;
    mounted = await mount();
    await click(toggle());
    api.fetchChangePlan.mockRejectedValue(new Error("offline"));
    gateway.approvalStatus = "approved";
    await clickDecide();
    expect(text()).toContain("couldn't confirm this change yet");
    expect(buttons("Refresh change status")).toHaveLength(1);
    expect(text().split("Open in Inbox")).toHaveLength(2);
    expect(position()).toBe("true");
  });

  it("ends a completed change whose value has moved on, and shows the saved value", async () => {
    gateway.needsApproval = true;
    mounted = await mount();
    await click(toggle());
    decide(true);
    store({ [FLAG]: false });
    await clickDecide();
    expect(position()).toBe("false");
    expect(toggle().getAttribute("aria-disabled")).toBeNull();
    expect(text()).toContain("This change was applied, but the setting has changed again since.");
    expect(buttons("Undo")).toHaveLength(0);
    gateway.needsApproval = false;
    await click(toggle());
    expect(text()).toContain("Turned on.");
  });

  it("keeps a completed change locked while its saved value can't be read", async () => {
    gateway.needsApproval = true;
    mounted = await mount();
    await click(toggle());
    decide(true);
    store({ [FLAG]: false });
    api.fetchSettings.mockRejectedValue(new Error("Failed to fetch"));
    await clickDecide();
    expect(position()).toBe("true");
    expect(toggle().getAttribute("aria-disabled")).toBe("true");
    api.fetchSettings.mockImplementation(async () => snapshot());
    await click(buttons("Refresh change status")[0]!);
    expect(position()).toBe("false");
    expect(text()).toContain("the setting has changed again since");
  });

  it("treats an edited approval as denied, never as approved", async () => {
    gateway.needsApproval = true;
    mounted = await mount();
    await click(toggle());
    gateway.approvalStatus = "edited";
    await clickDecide();
    expect(text()).not.toContain("Approved.");
    expect(text()).toContain("Not changed. You denied it.");
    expect(position()).toBe("false");
  });

  it("keeps the saved position after a denied Undo", async () => {
    mounted = await mount();
    await click(toggle());
    gateway.needsApproval = true;
    await click(buttons("Undo")[0]!);
    expect(position()).toBe("false");
    decide(false);
    await clickDecide();
    expect(position()).toBe("true");
    expect(text()).toContain("Not changed. You denied it.");
    expect(toggle().getAttribute("aria-disabled")).toBeNull();
  });

  it("says to try again when a second switch moved the settings first", async () => {
    const other = () => document.querySelectorAll<HTMLButtonElement>('[role="switch"]')[1]!;
    gateway.features = { [FLAG]: false, claudeCliToolBridgeEnabled: false };
    gateway.needsApproval = true;
    mounted = await mount(
      <>
        <ChatThinkingStreamControl />
        <ClaudeCliToolBridgeControl />
      </>,
    );
    await click(toggle());
    gateway.needsApproval = false;
    await click(other());
    expect(other().getAttribute("aria-checked")).toBe("true");
    expect(position()).toBe("true");
    // The Gateway checks the settings version when it applies the approved change, and refuses the older one.
    gateway.approvalStatus = "approved";
    gateway.plan = {
      ...gateway.plan!,
      revision: gateway.plan!.revision + 1,
      status: "manual_required",
      requiredAction: undefined,
      result: {
        summary: "Runtime settings changed after this Change Plan was prepared.",
        failureCode: "adapter_failed",
      },
    } as unknown as typeof gateway.plan;
    await clickDecide();
    expect(position()).toBe("false");
    expect(text()).toContain("Not changed. Another settings change was saved first. Try again if you still want this.");
    expect(toggle().getAttribute("aria-disabled")).toBeNull();
    expect(other().getAttribute("aria-checked")).toBe("true");
  });
});

describe("a lost answer whose request never reports back", () => {
  const RELOAD =
    "isn't confirmed yet. Saving stays paused until it can be checked. If this doesn't clear, reload the app.";
  // A Gateway that stopped mid-save leaves the attempt pending for good.
  async function loseAnswer() {
    settingsAttempt.read.mockResolvedValue({ status: "pending", claimExpired: false });
    api.patchSettings.mockRejectedValue(new Error("Failed to fetch"));
    mounted = await mount();
    await click(toggle());
  }

  it("settles once the saved value matches on a newer version", async () => {
    await loseAnswer();
    expect(toggle().getAttribute("aria-disabled")).toBe("true");
    store({ [FLAG]: true });
    await click(buttons("Check again")[0]!);
    expect(position()).toBe("true");
    expect(text()).toContain("Turned on.");
    expect(toggle().getAttribute("aria-disabled")).toBeNull();
    expect(api.patchSettings).toHaveBeenCalledTimes(1);
  });

  it("stays locked and says how to clear it while the saved value doesn't match", async () => {
    await loseAnswer();
    // A newer version with another value proves nothing about this request.
    store({ somethingElse: true });
    await click(buttons("Check again")[0]!);
    expect(position()).toBe("true");
    expect(toggle().getAttribute("aria-disabled")).toBe("true");
    expect(text()).toContain(RELOAD);
    expect(text()).not.toContain("Not changed");
    expect(buttons("Check again")).toHaveLength(1);
  });
});

describe("a flip whose answer arrives after the operator left and came back", () => {
  async function leaveMidSave() {
    let fail!: (error: unknown) => void;
    api.patchSettings.mockImplementation(() => new Promise((_resolve, reject) => (fail = reject)));
    mounted = await mount();
    await click(toggle());
    mounted.unmount();
    return async (error: unknown) => {
      await act(async () => fail(error));
      await settle();
    };
  }

  it("shows a refusal on the row now on screen", async () => {
    const answer = await leaveMidSave();
    mounted = await mount();
    expect(position()).toBe("true");
    await answer({ status: 422, kind: "http", body: { error: "Managed." } });
    expect(position()).toBe("false");
    expect(text()).toContain("Not changed.");
    expect(toggle().getAttribute("aria-disabled")).toBeNull();
    expect(hasSessionDraft(DRAFT_KEY)).toBe(false);
  });

  it("leads to the earlier change the save met", async () => {
    const answer = await leaveMidSave();
    mounted = await mount();
    gateway.plan = waitingPlan(true, 4);
    await answer({
      status: 409,
      kind: "http",
      body: { code: "WRITE_CONFLICT", details: { resourceKind: "change_plan", resourceId: gateway.plan.planId } },
    });
    expect(text()).toContain("already waiting for your approval");
    expect(toggle().getAttribute("aria-disabled")).toBe("true");
    decide(true);
    await clickDecide();
    expect(text()).toContain("Turned on.");
  });

  it.each(["before", "after"])("keeps a lost answer locked when it is lost %s the return", async (when) => {
    settingsAttempt.read.mockResolvedValue({ status: "pending", claimExpired: false });
    const answer = await leaveMidSave();
    if (when === "before") await answer(new Error("Failed to fetch"));
    mounted = await mount();
    if (when === "after") await answer(new Error("Failed to fetch"));
    expect(position()).toBe("true");
    expect(toggle().getAttribute("aria-disabled")).toBe("true");
    expect(text()).toContain("isn't confirmed yet");
    store({ [FLAG]: true });
    settingsAttempt.read.mockResolvedValue({ status: "completed", claimExpired: false });
    await click(buttons("Check again")[0]!);
    expect(position()).toBe("true");
    expect(text()).toContain("Turned on.");
  });

  it("keeps an unknown outcome when the operator leaves after the answer was lost", async () => {
    settingsAttempt.read.mockResolvedValue({ status: "pending", claimExpired: false });
    api.patchSettings.mockRejectedValue(new Error("Failed to fetch"));
    mounted = await mount();
    await click(toggle());
    mounted.unmount();
    mounted = await mount();
    expect(position()).toBe("true");
    expect(toggle().getAttribute("aria-disabled")).toBe("true");
    expect(text()).toContain("isn't confirmed yet");
  });
});

describe("a sent flip is not unsaved work", () => {
  function CloseGuard() {
    useBeforeUnloadGuard();
    return null;
  }
  const row = (
    <>
      <CloseGuard />
      <ChatThinkingStreamControl />
    </>
  );
  /** Neither leaving inside the app nor closing it asks about unsaved changes. */
  function expectNothingUnsaved() {
    expect(hasDirtySections()).toBe(false);
    const closing = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(closing);
    expect(closing.defaultPrevented).toBe(false);
  }
  async function leaveAndReturn() {
    mounted!.unmount();
    mounted = await mount(row);
  }

  it("while the save is on its way, and still shows it after a return", async () => {
    let answer!: () => void;
    const write = api.patchSettings.getMockImplementation()!;
    api.patchSettings.mockImplementation(async (input) => {
      await new Promise<void>((resolve) => (answer = resolve));
      return write(input);
    });
    mounted = await mount(row);
    await click(toggle());
    expectNothingUnsaved();
    expect(position()).toBe("true");
    await leaveAndReturn();
    expectNothingUnsaved();
    expect(position()).toBe("true");
    expect(toggle().getAttribute("aria-disabled")).toBe("true");
    expect(text()).toContain("Saving…");
    await act(async () => answer());
    await settle();
    await act(async () => mounted!.client.refetchQueries());
    await settle();
    expect(position()).toBe("true");
    expect(toggle().getAttribute("aria-disabled")).toBeNull();
    expect(api.patchSettings).toHaveBeenCalledTimes(1);
  });

  it("after a lost answer, and still shows it after a return", async () => {
    settingsAttempt.read.mockResolvedValue({ status: "pending", claimExpired: false });
    api.patchSettings.mockRejectedValue(new Error("Failed to fetch"));
    mounted = await mount(row);
    await click(toggle());
    expectNothingUnsaved();
    await leaveAndReturn();
    expectNothingUnsaved();
    expect(position()).toBe("true");
    expect(toggle().getAttribute("aria-disabled")).toBe("true");
    expect(text()).toContain("isn't confirmed yet");
  });

  it("while the change a lost answer turned out to be waits, and still shows it after a return", async () => {
    api.patchSettings.mockRejectedValue(new Error("Failed to fetch"));
    gateway.plan = waitingPlan(true, 4);
    api.fetchChangePlans.mockResolvedValue({ items: [gateway.plan] });
    mounted = await mount(row);
    await click(toggle());
    expectNothingUnsaved();
    await leaveAndReturn();
    expectNothingUnsaved();
    expect(position()).toBe("true");
    expect(toggle().getAttribute("aria-disabled")).toBe("true");
    expect(mounted.container.textContent).toContain("Waiting for your approval");
  });

  it("but a form setting that shares the save is", async () => {
    function FormSetting() {
      const governed = useGovernedRuntimeSetting<string>({
        settings: useGovernedSettingsQuery(),
        draftKey: "test:form-setting",
        draftLabel: "Form setting",
        recovery: { path: "/settings", anchor: "form" },
        read: () => "saved",
        fallback: "saved",
        patch: () => ({}),
        operation: "feature_flag",
        copy: { staleDraft: "Stale.", changedElsewhere: "Changed.", saved: "Saved." },
      });
      return (
        <button type="button" onClick={() => governed.draft.setValue("typed")}>
          Type
        </button>
      );
    }
    mounted = await mount(<FormSetting />);
    expect(hasDirtySections()).toBe(false);
    await click(buttons("Type")[0]!);
    expect(hasDirtySections()).toBe(true);
  });
});

describe("a switch whose settings can't be read", () => {
  it("shows no made-up position while a flip left behind waits to be told", async () => {
    api.patchSettings.mockRejectedValue({ status: 422, kind: "http", body: { error: "Managed." } });
    let refuse!: () => void;
    const refusal = api.patchSettings.getMockImplementation()!;
    api.patchSettings.mockImplementation(async (input) => {
      await new Promise<void>((resolve) => (refuse = resolve));
      return refusal(input);
    });
    gateway.features = { [FLAG]: true };
    mounted = await mount();
    await click(toggle());
    mounted.unmount();
    await act(async () => refuse());
    await settle();
    api.fetchSettings.mockRejectedValue(new Error("Failed to fetch"));
    mounted = await mount();
    expect(toggle()).toBeNull();
    api.fetchSettings.mockImplementation(async () => snapshot());
    await click(buttons("Try again")[0]!);
    expect(position()).toBe("true");
    expect(text()).toContain("Not changed.");
  });
});
