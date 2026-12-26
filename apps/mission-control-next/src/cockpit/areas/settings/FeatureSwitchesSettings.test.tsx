// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { __resetSettingsChangesForTests } from "../../../features/native-routes/settings/use-settings-change";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import { FeatureSwitchesSettings } from "./FeatureSwitchesSettings";
import { FEATURE_SWITCH_FLAGS } from "./feature-switches";
import { SHOWN_FEATURE_GROUPS, MORE_FEATURES } from "./feature-switch-groups";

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

  /** Opens a feature link while the settings read is held, and records what is scrolled into view. */
  async function openLink(
    id: string,
    check: (link: {
      container: HTMLElement;
      scrolled: () => unknown[];
      read: () => Promise<void>;
      settle: (ms?: number) => Promise<void>;
    }) => Promise<void>,
  ) {
    window.history.replaceState(null, "", `/settings/advanced?shell=cockpit#${id}`);
    let finishRead: (() => void) | undefined;
    api.fetchSettings.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishRead = () =>
            resolve({ revision: 4, features: Object.fromEntries(FEATURE_SWITCH_FLAGS.map((flag) => [flag, false])) });
        }),
    );
    const original = Element.prototype.scrollIntoView;
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const { container, unmount } = await mount();
    const settle = (ms = 0) => act(async () => void (await new Promise((resolve) => setTimeout(resolve, ms))));
    try {
      await check({
        container,
        scrolled: () => scroll.mock.contexts,
        read: async () => {
          finishRead!();
          await vi.waitFor(() => expect(container.querySelector('[role="switch"]')).not.toBeNull());
          await settle();
        },
        settle,
      });
    } finally {
      unmount();
      Element.prototype.scrollIntoView = original;
      window.history.replaceState(null, "", "/");
    }
  }

  it("brings the switch a link names into view once, after the settings read filled the rows", async () => {
    await openLink("feature-switch-scheduler-review", async ({ container, scrolled, read, settle }) => {
      const row = container.querySelector("#feature-switch-scheduler-review")!;
      await settle(20);
      expect(scrolled()).toEqual([]);
      await read();
      expect(scrolled()).toEqual([row]);
      // The cockpit's page scroller keeps a marked link in view instead of restoring the old position.
      expect(row.closest("[data-cockpit-scroll-target]")?.getAttribute("data-cockpit-scroll-target")).toBe(row.id);
      // Search moves focus to the switch it opened.
      expect(row.getAttribute("tabindex")).toBe("-1");
      await settle(400);
      expect(scrolled()).toEqual([row]);
    });
  });

  it("opens the closed group for a link to one of its switches, and leaves it closed otherwise", async () => {
    const inside = MORE_FEATURES[0]!.anchor;
    await openLink(inside, async ({ container, scrolled, read }) => {
      const row = container.querySelector(`#${inside}`)!;
      await read();
      expect(row.closest("details")!.open).toBe(true);
      expect(scrolled()).toEqual([row]);
    });
    await openLink(SHOWN_FEATURE_GROUPS[0]!.features[0]!.anchor, async ({ container, read }) => {
      await read();
      expect(container.querySelector(`#${inside}`)!.closest("details")!.open).toBe(false);
    });
  });

  it("stays at the top of the page for the tab's own address", async () => {
    await openLink("feature-switches", async ({ container, scrolled, read, settle }) => {
      await read();
      await settle(20);
      expect(scrolled()).toEqual([]);
      expect(container.querySelector("[data-cockpit-scroll-target]")).toBeNull();
    });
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
        [...SHOWN_FEATURE_GROUPS.flatMap((group) => group.features), ...MORE_FEATURES].map((entry) => entry.label),
      );
      expect([...container.querySelectorAll("h3")].map((entry) => entry.textContent)).toEqual([
        "Features",
        ...SHOWN_FEATURE_GROUPS.map((group) => group.label),
      ]);
      const groupLine = container.querySelector(`#${MORE_FEATURES[0]!.anchor}`)!.closest("details")!.firstElementChild!;
      expect(groupLine.textContent).toContain("More features (34)");
      // The line names every area the switches inside are used in.
      const named = /used in (.+)\./u.exec(groupLine.textContent!)![1]!.split(/, | and /u);
      for (const { flag, usedIn } of MORE_FEATURES)
        expect(
          named.some((area) => usedIn.startsWith(area) || usedIn.endsWith(` in ${area}`)),
          flag,
        ).toBe(true);
      expect(named.filter((area) => !MORE_FEATURES.some((entry) => entry.usedIn.includes(area)))).toEqual([]);
      expect(container.textContent).not.toContain("Less common");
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
      const more = [...container.querySelectorAll<HTMLDetailsElement>('[id^="feature-switch-"] details')];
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
