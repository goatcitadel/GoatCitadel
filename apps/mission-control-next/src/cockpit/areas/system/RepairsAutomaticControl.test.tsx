// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { RuntimeRepairAutomaticStatus } from "@goatcitadel/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { __resetSettingsChangesForTests } from "../../../features/native-routes/settings/use-settings-change";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import {
  awaitingLlamaApproval,
  llamaPlanFixture,
} from "../../../features/native-routes/settings/llama-setup.test-support";
import { RepairsAutomaticControl, automaticRepairFacts, automaticRepairPendingNote } from "./RepairsAutomaticControl";

const api = vi.hoisted(() => ({ fetchSettings: vi.fn(), patchSettings: vi.fn(), fetchChangePlan: vi.fn() }));
// The in-place approval dialog reads its approval; these tests cover the save, so the read never settles.
vi.mock("@goatcitadel/mission-control-shared/api/approvals", () => ({
  fetchApproval: () => new Promise(() => undefined),
}));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({
  fetchSettings: api.fetchSettings,
  patchSettings: api.patchSettings,
  fetchChangePlan: api.fetchChangePlan,
  isApiRequestError: (value: unknown) => Boolean(value && typeof value === "object" && "status" in value),
}));

const off: RuntimeRepairAutomaticStatus = {
  enabled: false,
  blockedBy: "flag_off",
  attemptsLastHour: 0,
  maxPerHour: 5,
  maxPerRun: 1,
  maxAgeHours: 24,
  workflows: ["chat.turn.execute", "memory.maintenance", "curator.tick"],
};
const settingsAt = (revision: number, enabled?: boolean) => ({
  revision,
  features: enabled === undefined ? {} : { runtimeRepairSweepV1Enabled: enabled },
});

async function mount(status: RuntimeRepairAutomaticStatus | undefined = off) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <CockpitNavigationProvider>
          <RepairsAutomaticControl status={status} />
        </CockpitNavigationProvider>
      </QueryClientProvider>,
    ),
  );
  const unmount = () => {
    act(() => root.unmount());
    client.clear();
    container.remove();
  };
  return { container, unmount };
}

const toggle = (container: HTMLElement) => container.querySelector<HTMLButtonElement>('[role="switch"]')!;

afterEach(() => {
  __resetSettingsChangesForTests();
  __resetSessionDraftsForTests();
  vi.resetAllMocks();
});

describe("automatic repairs switch", () => {
  it("names the switch plainly, says it is off by default, and states its limits", async () => {
    api.fetchSettings.mockResolvedValue(settingsAt(3, false));
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(toggle(container)?.getAttribute("aria-checked")).toBe("false"));
      expect(container.querySelector("h2")?.textContent).toBe("Automatic repairs");
      expect(container.textContent).toContain("Off by default.");
      // The introduction promises no particular number of retries; the limits list says how many.
      expect(container.textContent).not.toContain("retries a stopped run once");
      expect(container.textContent).toContain("Now: Off. GoatCitadel only watches and lists what looks stuck.");
      expect(container.textContent).not.toContain("Current: Off");
      expect(toggle(container).getAttribute("aria-label")).toBe("Retry stopped runs automatically");
      const facts = document.getElementById(toggle(container).getAttribute("aria-describedby")!)!;
      expect(facts.textContent).toContain(
        "Only chats, memory maintenance and curator runs. Message and webhook deliveries are never retried. A retried chat starts its turn again and can repeat tool calls it made.",
      );
      expect(facts.textContent).toContain("Once per run, at most 5 repairs an hour");
      expect(facts.textContent).toContain("It never answers approvals or changes settings.");
      expect(container.textContent).not.toContain("chat.turn.execute");
    } finally {
      unmount();
    }
  });

  it("turning it on raises a feature_flag change plan that waits for approval in place", async () => {
    api.fetchSettings.mockResolvedValue(settingsAt(3, false));
    window.history.replaceState({}, "", "/system/repairs?shell=cockpit#automatic-repairs");
    const canonical = {
      ...awaitingLlamaApproval(llamaPlanFixture()),
      revision: 1,
      summary: "Approval required",
      origin: { workspaceId: "default", surface: "settings" as const },
      request: {
        kind: "runtime_configuration" as const,
        change: { operation: "feature_flag" as const, flag: "runtimeRepairSweepV1Enabled" as const, enabled: true },
      },
      target: { ownerId: "runtime_settings", resourceId: "feature:runtimeRepairSweepV1Enabled", expectedRevision: 3 },
    };
    api.patchSettings.mockResolvedValue({ ...settingsAt(3, false), changePlanReceipt: canonical });
    api.fetchChangePlan.mockResolvedValue(canonical);
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(toggle(container)?.getAttribute("aria-checked")).toBe("false"));
      await act(async () => toggle(container).click());
      expect(container.textContent).toContain("Unsaved draft: On");
      await act(async () => {
        [...container.querySelectorAll("button")].find((item) => item.textContent === "Save setting")!.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(api.patchSettings).toHaveBeenLastCalledWith({
        expectedRevision: 3,
        features: { runtimeRepairSweepV1Enabled: true },
      });
      expect(container.textContent).toContain("Approval required");
      expect(container.textContent).not.toContain("Setting saved.");
      let link!: HTMLAnchorElement;
      await vi.waitFor(() => {
        link = container.querySelector<HTMLAnchorElement>('a[href^="/inbox?"]')!;
        expect(link).not.toBeNull();
      });
      expect(new URL(link.href).hash).toBe("#automatic-repairs");
    } finally {
      unmount();
    }
  });

  it("says a saved switch takes effect at the next check", async () => {
    api.fetchSettings.mockResolvedValue(settingsAt(4, true));
    const { container, unmount } = await mount(off);
    try {
      await vi.waitFor(() => expect(toggle(container)?.getAttribute("aria-checked")).toBe("true"));
      expect(container.textContent).toContain("Repairs start at the next check, within 5 minutes.");
    } finally {
      unmount();
    }
  });

  it("shows a missing flag as unreported instead of off", async () => {
    api.fetchSettings.mockResolvedValue(settingsAt(2));
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(container.textContent).toContain("GoatCitadel did not report this setting"));
      expect(container.textContent).not.toContain("Current: Off");
      expect(container.querySelector('[role="switch"]')).toBeNull();
    } finally {
      unmount();
    }
  });
});

describe("automatic repairs copy", () => {
  it("states the limits the sweep reported", () => {
    expect(
      automaticRepairFacts({ ...off, workflows: ["curator.tick"], maxPerRun: 2, maxPerHour: 1, maxAgeHours: 1 }),
    ).toEqual([
      "Only curator runs. Message and webhook deliveries are never retried.",
      "Up to 2 times per run, at most 1 repair an hour, and only runs that stopped in the last hour.",
      "It never answers approvals or changes settings. Every repair is listed on this page.",
    ]);
    expect(automaticRepairFacts({ ...off, workflows: [] })[0]).toBe(
      "No kinds of runs are allowed in the config file, so nothing is retried.",
    );
    // Before the sweep reports, the defaults are described.
    expect(automaticRepairFacts(undefined)[1]).toBe(
      "Once per run, at most 5 repairs an hour, and only runs that stopped in the last 24 hours.",
    );
  });

  it("explains a difference between the saved switch and what the sweep does now", () => {
    expect(automaticRepairPendingNote(true, off)).toBe("Repairs start at the next check, within 5 minutes.");
    expect(automaticRepairPendingNote(false, { ...off, enabled: true, blockedBy: undefined })).toBe(
      "Repairs stop at the next check, within 5 minutes.",
    );
    expect(automaticRepairPendingNote(true, { ...off, blockedBy: "remote_hardened" })).toBe(
      "This installation uses the hardened remote profile, so repairs never run here, whatever this switch says.",
    );
    expect(automaticRepairPendingNote(false, off)).toBe("");
    expect(automaticRepairPendingNote(true, { ...off, enabled: true, blockedBy: undefined })).toBe("");
    expect(automaticRepairPendingNote(true, undefined)).toBe("");
  });
});
