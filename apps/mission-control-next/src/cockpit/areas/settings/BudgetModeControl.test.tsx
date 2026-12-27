// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { getDirtySectionActions, getDirtySectionKeys } from "../../../features/native-routes/library/use-form-dirty";
import { __resetSettingsChangesForTests } from "../../../features/native-routes/settings/use-settings-change";
import { formatClockTime } from "@goatcitadel/mission-control-shared/content/format";
import { BudgetModeControl } from "./BudgetModeControl";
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
const calls = vi.hoisted(() => ({ open: 0, fail: false }));
vi.mock("@goatcitadel/mission-control-shared/api/model-call-checks", () => ({
  fetchUncheckedModelCallCount: async () => {
    if (calls.fail) throw new Error("offline");
    return calls.open;
  },
}));
// The in-place approval dialog reads its approval; these tests cover the save, so the read never settles.
vi.mock("@goatcitadel/mission-control-shared/api/approvals", () => ({
  fetchApproval: () => new Promise(() => undefined),
}));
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
beforeEach(resetSettingsAttempt);
beforeEach(() => Object.assign(calls, { open: 0, fail: false }));
afterEach(() => {
  __resetSettingsChangesForTests();
  __resetSessionDraftsForTests();
  vi.resetAllMocks();
});

describe("cockpit budget preference", () => {
  it("submits the current revision and keeps a change plan pending", async () => {
    api.fetchSettings.mockResolvedValue({ revision: 2, budgetMode: "balanced" });
    window.history.replaceState(
      { retained: true },
      "",
      "/settings/safety?source=budget&sessionId=retained&shell=cockpit#budget-mode",
    );
    const base = awaitingLlamaApproval(llamaPlanFixture());
    const canonical = {
      ...base,
      revision: 1,
      summary: "Approval required",
      origin: { workspaceId: "default", surface: "settings" as const },
      request: {
        kind: "runtime_configuration" as const,
        change: { operation: "budget_mode" as const, mode: "saver" as const },
      },
      target: { ownerId: "runtime_settings", resourceId: "budget_mode", expectedRevision: 2 },
    };
    api.patchSettings.mockResolvedValue({ revision: 2, budgetMode: "balanced", changePlanReceipt: canonical });
    api.fetchChangePlan.mockResolvedValue(canonical);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
      await act(async () =>
        root.render(
          <QueryClientProvider client={client}>
            <CockpitNavigationProvider>
              <BudgetModeControl />
            </CockpitNavigationProvider>
          </QueryClientProvider>,
        ),
      );
      await vi.waitFor(() => expect(container.textContent).toContain("Current: Balanced"));
      // Each mode says what it means, and the help says none of them switches models or caps spending.
      expect(container.querySelector("dl")?.textContent).toBe(
        "Saver: Your preference is lower cost.Balanced: The everyday default: no lean toward cost or quality.Power: Your preference is answer quality over cost.",
      );
      const select = container.querySelector("select")!;
      expect(document.getElementById(select.getAttribute("aria-describedby")!)?.textContent).toBe(
        "Saved as a preference only: no mode switches models or caps spending today.",
      );
      await act(async () => {
        select.value = "saver";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await act(async () => {
        container.querySelector<HTMLButtonElement>("button.bg-accent")?.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await vi.waitFor(() =>
        expect(api.patchSettings).toHaveBeenCalledWith({ expectedRevision: 2, budgetMode: "saver" }),
      );
      expect(container.textContent).toContain("Approval required");
      expect(container.textContent).toContain("draft remains unsaved");
      expect(container.textContent).not.toContain("Budget preference saved");
      expect(container.querySelector<HTMLButtonElement>("button.bg-accent")?.disabled).toBe(true);
      let link!: HTMLAnchorElement;
      await vi.waitFor(() => {
        link = container.querySelector<HTMLAnchorElement>('a[href^="/inbox?"]')!;
        expect(link).not.toBeNull();
      });
      const target = new URL(link.href);
      expect(target.searchParams.getAll("approvalId")).toEqual(["approval-1"]);
      expect(target.searchParams.get("workspaceId")).toBe("default");
      expect(target.searchParams.get("source")).toBe("budget");
      expect(target.searchParams.get("sessionId")).toBe("retained");
      expect(target.hash).toBe("#budget-mode");
      expect(target.searchParams.get("shell")).toBe("cockpit");
      expect(target.searchParams.has("shellScope")).toBe(false);
      expect(container.querySelector('a[href*="shell=classic"]')).toBeNull();
      api.fetchSettings.mockResolvedValue({ revision: 3, budgetMode: "saver" });
      api.fetchChangePlan.mockResolvedValue({
        planId: "plan-1",
        status: "completed",
        revision: 3,
        origin: { workspaceId: "default", surface: "settings" },
        kind: "runtime_configuration",
        request: { kind: "runtime_configuration", change: { operation: "budget_mode", mode: "saver" } },
        target: { ownerId: "runtime_settings", expectedRevision: 2 },
        summary: "Applied",
      });
      await act(async () => {
        [...container.querySelectorAll("button")].find((item) => item.textContent === "Refresh change status")!.click();
      });
      await vi.waitFor(() => expect(container.textContent).toContain("Change saved and confirmed."));
      expect(container.textContent).not.toContain("Change submitted.");
      expect(container.textContent).not.toContain("Continue approved change");
      expect(container.querySelector('a[href^="/inbox?"]')).toBeNull();
    } finally {
      act(() => root.unmount());
      client.clear();
      container.remove();
    }
  });

  it("re-reads settings and blocks a stale draft before mutation", async () => {
    api.fetchSettings
      .mockResolvedValueOnce({ revision: 2, budgetMode: "balanced" })
      .mockResolvedValue({ revision: 3, budgetMode: "power" });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
      await act(async () =>
        root.render(
          <QueryClientProvider client={client}>
            <CockpitNavigationProvider>
              <BudgetModeControl />
            </CockpitNavigationProvider>
          </QueryClientProvider>,
        ),
      );
      await vi.waitFor(() => expect(container.textContent).toContain("Current: Balanced"));
      const select = container.querySelector("select")!;
      await act(async () => {
        select.value = "saver";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await act(async () => {
        container.querySelector<HTMLButtonElement>("button.bg-accent")?.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await vi.waitFor(() => expect(container.textContent).toContain("Budget settings changed"));
      // The newer saved value reaches the draft one render after the notice about the refused save.
      await vi.waitFor(() =>
        expect(container.textContent).toContain("The saved setting changed after this draft began"),
      );
      expect(api.patchSettings).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      client.clear();
      container.remove();
    }
  });
});

it("offers native budget inspection after an uncertain write without another mutation or clearing the lock", async () => {
  api.fetchSettings.mockResolvedValue({ revision: 2, budgetMode: "balanced" });
  api.patchSettings.mockRejectedValue(new Error("Lost response"));
  // The open changes cannot be read either, so the lost answer stays unconfirmed and saving stays paused.
  api.fetchChangePlans.mockRejectedValue(new Error("Lost response"));
  window.history.replaceState(
    { retained: true },
    "",
    "/settings/safety?source=budget&runId=run%2Fone&shell=cockpit#budget-mode",
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container),
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <CockpitNavigationProvider>
            <BudgetModeControl />
          </CockpitNavigationProvider>
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => expect(container.textContent).toContain("Current: Balanced"));
    const select = container.querySelector("select")!;
    await act(async () => {
      select.value = "saver";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const save = [...container.querySelectorAll("button")].find((item) => item.textContent === "Save preference")!;
    await act(async () => save.click());
    await vi.waitFor(() => expect(container.textContent).toContain("this save isn't confirmed yet"));
    const link = [...container.querySelectorAll("a")].find(
      (item) => item.textContent === "Inspect budget settings activity",
    )!;
    const target = new URL(link.href);
    expect(target.pathname).toBe("/settings/safety");
    expect(target.hash).toBe("#budget-mode");
    expect(target.searchParams.get("source")).toBe("budget");
    expect(target.searchParams.get("runId")).toBe("run/one");
    expect(target.searchParams.get("shell")).toBe("cockpit");
    expect(container.querySelector('a[href*="shell=classic"]')).toBeNull();
    // The page's Refresh re-reads every query the page shows.
    await act(async () => client.invalidateQueries());
    expect(save.disabled).toBe(true);
    expect(select.disabled).toBe(true);
    expect(api.patchSettings).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("this save isn't confirmed yet");
    expect(container.textContent).not.toContain("was not saved");
  } finally {
    act(() => root.unmount());
    client.clear();
    container.remove();
  }
});

describe("cockpit budget preference links", () => {
  it("links to System › Spend (U-ST-017)", async () => {
    api.fetchSettings.mockResolvedValue({ revision: 2, budgetMode: "balanced" });
    window.history.replaceState(null, "", "/settings/safety?shell=cockpit#budget-mode");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
      await act(async () =>
        root.render(
          <QueryClientProvider client={client}>
            <CockpitNavigationProvider>
              <BudgetModeControl />
            </CockpitNavigationProvider>
          </QueryClientProvider>,
        ),
      );
      await vi.waitFor(() => expect(container.textContent).toContain("Current: Balanced"));
      const link = [...container.querySelectorAll("a")].find(
        (anchor) => anchor.textContent === "See what you spent in System › Spend",
      );
      expect(link?.getAttribute("href")).toContain("/system/spend");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      client.clear();
    }
  });
});

describe("automatic background budget in Safety", () => {
  const baseline = { revision: 2, budgetMode: "balanced", automaticBackgroundUsdCap: 0.25 };
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let client: QueryClient;

  beforeEach(() => {
    window.history.replaceState(null, "", "/settings/safety?shell=cockpit#automatic-background-budget");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
  });

  async function renderBudget(settings: object = baseline) {
    api.fetchSettings.mockResolvedValue(settings);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CockpitNavigationProvider>
            <BudgetModeControl />
          </CockpitNavigationProvider>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => expect(container.textContent).toContain("Current: Balanced"));
    return container.querySelector<HTMLElement>("#automatic-background-budget")!;
  }

  const input = () => container.querySelector<HTMLInputElement>("#automatic-background-budget input")!;
  const button = (label = "Save daily cap") =>
    [...container.querySelectorAll("button")].find((item) => item.textContent === label)!;

  async function edit(amount: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), amount);
      input().dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("says subscription learning counts here, and that zero turns it off", async () => {
    const panel = await renderBudget({
      ...baseline,
      automaticBackground: { utcDay: "2026-12-21", limitUsd: 0, spentUsd: 0, reservedUsd: 0, pendingCount: 0 },
    });
    expect(panel.textContent).toContain("Learning on a ChatGPT or Claude subscription counts here at API prices");
    expect(panel.textContent).toContain("Paid and subscription background calls are off.");
    expect(panel.textContent).toContain("Set zero to stop paid and subscription background calls.");
  });

  it("shares the settings read and distinguishes the effective limit from the configured cap", async () => {
    const panel = await renderBudget({
      ...baseline,
      automaticBackground: {
        utcDay: "2026-12-21",
        limitUsd: 0.0000002,
        spentUsd: 0.1 + 0.2,
        reservedUsd: 0.0000001,
        pendingCount: 1,
      },
    });
    expect(api.fetchSettings).toHaveBeenCalledTimes(1);
    expect(panel.textContent).toContain("Effective daily limit <$0.01");
    expect(panel.textContent).toContain("$0.30 used · <$0.01 reserved for 1 pending call");
    expect(input().value).toBe("0.25");
    expect(button().disabled).toBe(true);
  });

  it.each([
    [1, "1 model call in this workspace needs checking."],
    [3, "3 model calls in this workspace need checking."],
  ])("leads to the calls whose outcome is unknown (%i)", async (open, sentence) => {
    calls.open = open;
    const panel = await renderBudget();
    await vi.waitFor(() => expect(panel.textContent).toContain(sentence));
    expect(panel.textContent).toContain(
      "Budget held for a call is released once you say it never reached the provider.",
    );
    const link = panel.querySelector<HTMLAnchorElement>('a[href$="#calls-to-check"]')!;
    expect(link.textContent).toBe("Check calls in System › Spend");
    expect(new URL(link.href).pathname).toBe("/system/spend");
  });

  it("does not mention calls to check when there are none", async () => {
    const panel = await renderBudget();
    expect(panel.textContent).not.toContain("checking");
    expect(panel.querySelector('a[href$="#calls-to-check"]')).toBeNull();
  });

  it("never passes off a failed read as no calls to check", async () => {
    calls.fail = true;
    const panel = await renderBudget();
    const failure = "GoatCitadel couldn't read whether model calls in this workspace need checking.";
    await vi.waitFor(() => expect(panel.textContent).toContain(failure));
    const again = [...panel.querySelectorAll("button")].find((element) => element.textContent === "Try again")!;
    Object.assign(calls, { fail: false, open: 2 });
    again.focus();
    await act(async () => again.click());
    await vi.waitFor(() => expect(panel.textContent).toContain("2 model calls in this workspace need checking."));
    expect(panel.textContent).not.toContain(failure);
    // The button left with the failure.
    expect(document.activeElement?.id).toBe("automatic-background-budget");

    // An older count says nothing about now.
    calls.fail = true;
    await act(async () => void (await client.refetchQueries({ queryKey: ["system", "unchecked-model-calls"] })));
    await vi.waitFor(() => expect(panel.textContent).toContain(failure));
    expect(panel.textContent).not.toContain("2 model calls in this workspace need checking.");
  });

  it("leaves the cap unavailable when the Gateway omits it", async () => {
    const panel = await renderBudget({ revision: 2, budgetMode: "balanced" });
    expect(panel.textContent).toContain("spending limit is unavailable");
    expect(input()).toBeNull();
    expect(api.patchSettings).not.toHaveBeenCalled();
  });

  it.each(["", "-1", "1e-400"])("blocks %j on the button and the leave dialog save path", async (amount) => {
    const panel = await renderBudget();
    await edit(amount);
    expect(panel.textContent).toContain("Enter an amount of zero or more");
    expect(button().disabled).toBe(true);
    const dirty = getDirtySectionKeys();
    expect(dirty).toHaveLength(1);
    const save = getDirtySectionActions(dirty[0]!)?.onSave;
    await act(async () => {
      expect(await save?.()).toBe(false);
    });
    expect(api.patchSettings).not.toHaveBeenCalled();
  });

  it("accepts an explicit zero after a fresh revision check and reads back the saved value", async () => {
    const panel = await renderBudget();
    expect(panel.textContent).toContain("background usage is unavailable");
    await edit("0.00");
    const updated = { ...baseline, revision: 3, automaticBackgroundUsdCap: 0 };
    api.patchSettings.mockImplementation(async () => {
      api.fetchSettings.mockResolvedValue(updated);
      return updated;
    });
    await act(async () => button().click());
    expect(api.patchSettings).toHaveBeenCalledExactlyOnceWith({ expectedRevision: 2, automaticBackgroundUsdCap: 0 });
    await vi.waitFor(() => expect(panel.textContent).toContain("Automatic background budget saved"));
    expect(input().value).toBe("0");
    expect(button().disabled).toBe(true);
  });

  it("preserves a draft on a stale revision without sending a write", async () => {
    const panel = await renderBudget();
    await edit("2.5");
    api.fetchSettings.mockResolvedValue({ ...baseline, revision: 3, automaticBackgroundUsdCap: 1 });
    await act(async () => button().click());
    await vi.waitFor(() => expect(panel.textContent).toContain("The spending limit changed"));
    expect(input().value).toBe("2.5");
    expect(api.patchSettings).not.toHaveBeenCalled();
  });

  it("keeps approval pending and accepts only evidence for the submitted amount", async () => {
    const panel = await renderBudget();
    const plan = {
      ...awaitingLlamaApproval(llamaPlanFixture()),
      revision: 1,
      origin: { workspaceId: "default", surface: "settings" },
      request: { kind: "runtime_configuration", change: { operation: "automatic_background_budget", limitUsd: 2 } },
      target: { ownerId: "runtime_settings", resourceId: "automatic_background_budget", expectedRevision: 2 },
    };
    api.patchSettings.mockResolvedValue({ ...baseline, changePlanReceipt: plan });
    api.fetchChangePlan.mockResolvedValue(plan);
    await edit("2");
    await act(async () => button().click());
    await vi.waitFor(() => expect(panel.querySelector('a[href^="/inbox?"]')).not.toBeNull());
    const link = new URL(panel.querySelector<HTMLAnchorElement>('a[href^="/inbox?"]')!.href);
    expect(link.hash).toBe("#automatic-background-budget");
    expect(link.searchParams.get("approvalId")).toBe("approval-1");
    expect(input().disabled).toBe(true);
    const applied = { ...plan, revision: 3, status: "completed" };
    api.fetchSettings.mockResolvedValue({ ...baseline, revision: 3, automaticBackgroundUsdCap: 2 });
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["system", "settings-governed"] });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(panel.textContent).not.toContain("Apply draft to latest version");
    api.fetchChangePlan.mockResolvedValue({
      ...applied,
      request: { ...plan.request, change: { ...plan.request.change, limitUsd: 3 } },
    });
    await act(async () => button("Refresh change status").click());
    await vi.waitFor(() => expect(panel.textContent).toContain("Change evidence does not match"));
    expect(input().disabled).toBe(true);
    api.fetchChangePlan.mockResolvedValue(applied);
    await act(async () => button("Refresh change status").click());
    await vi.waitFor(() => expect(panel.textContent).toContain("Change saved and confirmed"));
    expect(api.patchSettings).toHaveBeenCalledTimes(1);
  });
});

describe("daily spending limit in Safety", () => {
  const resetsAt = "2026-12-25T00:00:00.000Z";
  const baseline = {
    revision: 2,
    budgetMode: "balanced",
    dailyUsdLimit: null as number | null,
    dailySpending: { limitUsd: null as number | null, spentUsd: 3.2, unpricedCalls: 2, resetsAt },
  };
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let client: QueryClient;

  beforeEach(() => {
    window.history.replaceState(null, "", "/settings/safety?shell=cockpit#daily-spending-limit");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
  });

  async function renderLimit(settings: object = baseline) {
    api.fetchSettings.mockResolvedValue(settings);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CockpitNavigationProvider>
            <BudgetModeControl />
          </CockpitNavigationProvider>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => expect(container.textContent).toContain("Current: Balanced"));
    return container.querySelector<HTMLElement>("#daily-spending-limit")!;
  }
  const input = () => container.querySelector<HTMLInputElement>("#daily-spending-limit input")!;
  const save = () =>
    [...container.querySelectorAll<HTMLButtonElement>("#daily-spending-limit button")].find(
      (item) => item.textContent === "Save limit",
    )!;
  async function edit(amount: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), amount);
      input().dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("shows today's cost, the local reset time and what is not counted", async () => {
    const panel = await renderLimit();
    expect(panel.textContent).toContain(`Today: $3.20 · starts again at ${formatClockTime(resetsAt)}`);
    expect(panel.textContent).toContain("2 calls today have no known price and are not counted.");
    expect(panel.textContent).toContain("Live voice with OpenAI is not counted either.");
    expect(panel.textContent).not.toContain("The limit is reached");
    expect(input().value).toBe("");
    expect(save().disabled).toBe(true);
  });

  it("says when the limit is reached", async () => {
    const dailySpending = { limitUsd: 3, spentUsd: 3.2, unpricedCalls: 0, resetsAt };
    const panel = await renderLimit({ ...baseline, dailyUsdLimit: 3, dailySpending });
    expect(panel.textContent).toContain("The limit is reached, so paid model calls are stopped.");
    expect(panel.textContent).toContain("Live voice with OpenAI is not counted.");
    expect(input().value).toBe("3");
  });

  it.each([
    [null, "12.50", 12.5],
    [null, "0", 0],
    [10, "", null],
  ])("saves %s changed to %j", async (before, typed, dailyUsdLimit) => {
    const settings = { ...baseline, dailyUsdLimit: before };
    const panel = await renderLimit(settings);
    await edit(typed);
    const updated = { ...settings, revision: 3, dailyUsdLimit };
    api.patchSettings.mockImplementation(async () => {
      api.fetchSettings.mockResolvedValue(updated);
      return updated;
    });
    await act(async () => save().click());
    expect(api.patchSettings).toHaveBeenCalledExactlyOnceWith({ expectedRevision: 2, dailyUsdLimit });
    await vi.waitFor(() => expect(panel.textContent).toContain("Daily spending limit saved"));
  });

  it.each(["-1", "ten", "1,000", "0x10", "1e-400"])("never reads %j as a limit or as no limit", async (typed) => {
    const panel = await renderLimit({ ...baseline, dailyUsdLimit: 10 });
    await edit(typed);
    expect(panel.textContent).toContain("Enter an amount of zero or more, or leave it empty.");
    expect(save().disabled).toBe(true);
  });

  it("keeps the approval pending and links back here", async () => {
    const panel = await renderLimit({ ...baseline, dailyUsdLimit: 10 });
    const plan = {
      ...awaitingLlamaApproval(llamaPlanFixture()),
      revision: 1,
      origin: { workspaceId: "default", surface: "settings" },
      request: { kind: "runtime_configuration", change: { operation: "daily_spending_limit", limitUsd: null } },
      target: { ownerId: "runtime_settings", resourceId: "daily_spending_limit", expectedRevision: 2 },
    };
    api.patchSettings.mockResolvedValue({ ...baseline, dailyUsdLimit: 10, changePlanReceipt: plan });
    api.fetchChangePlan.mockResolvedValue(plan);
    await edit("");
    await act(async () => save().click());
    await vi.waitFor(() => expect(panel.querySelector('a[href^="/inbox?"]')).not.toBeNull());
    expect(new URL(panel.querySelector<HTMLAnchorElement>('a[href^="/inbox?"]')!.href).hash).toBe(
      "#daily-spending-limit",
    );
    expect(input().disabled).toBe(true);
  });
});

describe("Chat reply limits in Safety", () => {
  const baseline = {
    revision: 2,
    budgetMode: "balanced",
    dailyUsdLimit: null,
    chatReplyLimits: { maxMinutes: null as number | null, maxToolCalls: null as number | null },
  };
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let client: QueryClient;

  beforeEach(() => {
    window.history.replaceState(null, "", "/settings/safety?shell=cockpit#chat-reply-limits");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
  });

  async function renderLimits(settings: object) {
    api.fetchSettings.mockResolvedValue(settings);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CockpitNavigationProvider>
            <BudgetModeControl />
          </CockpitNavigationProvider>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => expect(container.textContent).toContain("Current: Balanced"));
    return container.querySelector<HTMLElement>("#chat-reply-limits")!;
  }
  const inputs = () => [...container.querySelectorAll<HTMLInputElement>("#chat-reply-limits input")];
  const save = () =>
    [...container.querySelectorAll<HTMLButtonElement>("#chat-reply-limits button")].find(
      (item) => item.textContent === "Save limits",
    )!;
  async function edit(index: number, typed: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(inputs()[index], typed);
      inputs()[index]!.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("is empty when no limit is set", async () => {
    await renderLimits(baseline);
    expect(inputs().map((input) => input.value)).toEqual(["", ""]);
    expect(save().disabled).toBe(true);
  });

  it.each([
    ["one limit", {}, ["45", ""], { maxMinutes: 45, maxToolCalls: null }],
    ["both limits", {}, ["100000", " 7 "], { maxMinutes: 100_000, maxToolCalls: 7 }],
    ["no limit again", { maxMinutes: 30, maxToolCalls: 80 }, ["", ""], { maxMinutes: null, maxToolCalls: null }],
  ])("saves %s", async (_name, before, typed, chatReplyLimits) => {
    const settings = { ...baseline, chatReplyLimits: { ...baseline.chatReplyLimits, ...before } };
    const panel = await renderLimits(settings);
    await edit(0, typed[0]!);
    await edit(1, typed[1]!);
    const updated = { ...settings, revision: 3, chatReplyLimits };
    api.patchSettings.mockImplementation(async () => {
      api.fetchSettings.mockResolvedValue(updated);
      return updated;
    });
    await act(async () => save().click());
    expect(api.patchSettings).toHaveBeenCalledExactlyOnceWith({ expectedRevision: 2, chatReplyLimits });
    await vi.waitFor(() => expect(panel.textContent).toContain("Chat reply limits saved"));
  });

  it.each(["0", "-1", "1.5", "ten", "1,000", "0x10", "1e3", "99999999999999999999"])(
    "never reads %j as a limit or as no limit",
    async (typed) => {
      const panel = await renderLimits({ ...baseline, chatReplyLimits: { maxMinutes: 30, maxToolCalls: null } });
      await edit(1, typed);
      expect(panel.textContent).toContain("Enter a whole number of 1 or more, or leave it empty.");
      expect(save().disabled).toBe(true);
    },
  );

  it("keeps the approval pending and links back here", async () => {
    const panel = await renderLimits(baseline);
    const plan = {
      ...awaitingLlamaApproval(llamaPlanFixture()),
      revision: 1,
      origin: { workspaceId: "default", surface: "settings" },
      request: {
        kind: "runtime_configuration",
        change: { operation: "chat_reply_limits", maxMinutes: null, maxToolCalls: 9 },
      },
      target: { ownerId: "runtime_settings", resourceId: "chat_reply_limits", expectedRevision: 2 },
    };
    api.patchSettings.mockResolvedValue({ ...baseline, changePlanReceipt: plan });
    api.fetchChangePlan.mockResolvedValue(plan);
    await edit(1, "9");
    await act(async () => save().click());
    await vi.waitFor(() => expect(panel.querySelector('a[href^="/inbox?"]')).not.toBeNull());
    expect(new URL(panel.querySelector<HTMLAnchorElement>('a[href^="/inbox?"]')!.href).hash).toBe("#chat-reply-limits");
    expect(inputs().every((input) => input.disabled)).toBe(true);
  });
});
