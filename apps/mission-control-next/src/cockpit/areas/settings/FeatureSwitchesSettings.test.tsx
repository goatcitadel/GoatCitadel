// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { __resetSettingsChangesForTests } from "../../../features/native-routes/settings/use-settings-change";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import { FeatureSwitchesSettings } from "./FeatureSwitchesSettings";
import { FEATURE_SWITCHES, FEATURE_SWITCH_FLAGS } from "./feature-switches";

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

async function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <CockpitNavigationProvider>
          <FeatureSwitchesSettings />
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

function switchNamed(container: HTMLElement, name: string) {
  return [...container.querySelectorAll<HTMLElement>('[role="switch"]')].find(
    (entry) => entry.getAttribute("aria-label") === name,
  )!;
}

const positionIn = (container: HTMLElement, rowId: string) =>
  container.querySelector(`#${rowId} [role="switch"]`)?.getAttribute("aria-checked");

afterEach(() => {
  __resetSettingsChangesForTests();
  __resetSessionDraftsForTests();
  vi.resetAllMocks();
});

describe("cockpit Features switches", () => {
  it("explains installation-wide switches and shows the states reported by the Gateway", async () => {
    api.fetchSettings.mockResolvedValue({
      revision: 4,
      features: { memoryLifecycleAdminV1Enabled: true, cronReviewQueueV1Enabled: false },
    });
    const { container, unmount } = await mount();
    try {
      expect(container.textContent).toContain("for the whole installation as soon as you flip it");
      await vi.waitFor(() => {
        expect(positionIn(container, "feature-switch-memory-administration")).toBe("true");
        expect(positionIn(container, "feature-switch-scheduler-review")).toBe("false");
      });
    } finally {
      unmount();
    }
  });

  it("brings the switch a link names into view", async () => {
    window.history.replaceState(null, "", "/settings/advanced?shell=cockpit#feature-switch-scheduler-review");
    api.fetchSettings.mockResolvedValue({ revision: 4, features: { cronReviewQueueV1Enabled: false } });
    const scroll = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scroll;
    try {
      const { container, unmount } = await mount();
      try {
        const row = container.querySelector("#feature-switch-scheduler-review");
        expect(row).not.toBeNull();
        await vi.waitFor(() => expect(scroll.mock.contexts).toContain(row));
      } finally {
        unmount();
      }
    } finally {
      Element.prototype.scrollIntoView = original;
      window.history.replaceState(null, "", "/");
    }
  });

  it("lists every switch with its plain name and applies one flag when its switch is flipped", async () => {
    api.fetchSettings.mockResolvedValue({ revision: 4, features: { memoryLifecycleAdminV1Enabled: false } });
    api.patchSettings.mockResolvedValue({
      revision: 5,
      features: { memoryLifecycleAdminV1Enabled: true },
      changePlanReceipt: {
        planId: "plan-memory",
        status: "completed",
        revision: 3,
        summary: "Memory administration is now on.",
      },
    });
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(positionIn(container, "feature-switch-memory-administration")).toBe("false"));
      expect([...container.querySelectorAll("h4")].map((entry) => entry.textContent)).toEqual(
        FEATURE_SWITCHES.map((entry) => entry.label),
      );
      expect(container.querySelector("#feature-switch-memory-administration")).not.toBeNull();
      await act(async () => {
        switchNamed(container, "Memory administration").click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(api.patchSettings).toHaveBeenCalledExactlyOnceWith({
        expectedRevision: 4,
        features: { memoryLifecycleAdminV1Enabled: true },
      });
    } finally {
      unmount();
    }
  });

  it("shows a switch the Gateway did not report as unreported, not as off", async () => {
    api.fetchSettings.mockResolvedValue({ revision: 4, features: {} });
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() =>
        expect(container.textContent).toContain(
          "GoatCitadel did not report this setting. Try again, or update GoatCitadel, before changing it.",
        ),
      );
      expect(container.querySelector('[role="switch"]')).toBeNull();
    } finally {
      unmount();
    }
  });

  it("keeps setting keys behind each row's closed More", async () => {
    api.fetchSettings.mockResolvedValue({
      revision: 4,
      features: Object.fromEntries(FEATURE_SWITCH_FLAGS.map((flag) => [flag, false])),
    });
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(container.querySelector('[role="switch"]')).not.toBeNull());
      const more = [...container.querySelectorAll("details")];
      expect(more.map((entry) => entry.open)).toEqual(FEATURE_SWITCH_FLAGS.map(() => false));
      for (const flag of FEATURE_SWITCH_FLAGS)
        expect(more.some((entry) => entry.textContent?.includes(flag))).toBe(true);
      for (const entry of more) entry.remove();
      for (const flag of FEATURE_SWITCH_FLAGS) expect(container.textContent).not.toContain(flag);
    } finally {
      unmount();
    }
  });
});
