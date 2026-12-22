// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHANGE_PLAN_RUNTIME_FEATURE_FLAG_LABELS, type ChangePlanRecord } from "@goatcitadel/contracts";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { __resetSettingsChangesForTests } from "../../../features/native-routes/settings/use-settings-change";
import { BrowserErrandsControl } from "./BrowserErrandsControl";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import {
  awaitingLlamaApproval,
  llamaPlanFixture,
} from "../../../features/native-routes/settings/llama-setup.test-support";

const api = vi.hoisted(() => ({ fetchSettings: vi.fn(), patchSettings: vi.fn(), fetchChangePlan: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/approvals", () => ({
  fetchApproval: () => new Promise(() => undefined),
}));
vi.mock("@goatcitadel/mission-control-shared/api/chat", () => ({
  fetchChatMessaging: async () => ({ workspaceId: "default", channels: [] }),
}));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({
  fetchSettings: api.fetchSettings,
  patchSettings: api.patchSettings,
  fetchChangePlan: api.fetchChangePlan,
  isApiRequestError: (value: unknown) => Boolean(value && typeof value === "object" && "status" in value),
}));

const settingsAt = (revision: number, enabled?: boolean) => ({
  revision,
  features: enabled === undefined ? {} : { browserErrandsEnabled: enabled },
});

async function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <CockpitNavigationProvider>
          <BrowserErrandsControl />
        </CockpitNavigationProvider>
      </QueryClientProvider>,
    ),
  );
  return {
    container,
    unmount: () => {
      act(() => root.unmount());
      client.clear();
      container.remove();
    },
  };
}

const checkbox = (container: HTMLElement) => container.querySelector<HTMLInputElement>("input[type=checkbox]")!;

afterEach(() => {
  __resetSettingsChangesForTests();
  __resetSessionDraftsForTests();
  vi.resetAllMocks();
});

describe("cockpit Browser errands setting", () => {
  it("leads back to the Safety page while a save's outcome is unknown", async () => {
    window.history.replaceState(null, "", "/settings/tools?shell=cockpit&workspaceId=a#browser-errands");
    api.fetchSettings.mockResolvedValue(settingsAt(2, false));
    api.patchSettings.mockRejectedValue(new Error("Failed to fetch"));
    const { container, unmount } = await mount();
    const recovery = () =>
      [...container.querySelectorAll("a")].find((link) => link.textContent?.includes("Inspect Browser errands"));
    try {
      await vi.waitFor(() => expect(container.textContent).toContain("Current: Off"));
      await act(async () => checkbox(container).click());
      await act(async () =>
        [...container.querySelectorAll("button")].find((entry) => entry.textContent === "Save setting")!.click(),
      );
      await vi.waitFor(() => expect(recovery()).toBeDefined());
      expect(recovery()!.getAttribute("href")).toContain("/settings/safety?workspaceId=a");
      expect(recovery()!.getAttribute("href")).toContain("#browser-errands");
    } finally {
      unmount();
      window.history.replaceState(null, "", "/");
    }
  });

  it("shows the shared description and the Web access note", async () => {
    api.fetchSettings.mockResolvedValue(settingsAt(2, false));
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(container.textContent).toContain("Current: Off"));
      expect(container.textContent).toContain(
        CHANGE_PLAN_RUNTIME_FEATURE_FLAG_LABELS.browserErrandsEnabled!.description,
      );
      expect(container.textContent).toContain("Web access turned on in Chat");
      const link = container.querySelector<HTMLAnchorElement>('a[href*="/settings/models"]');
      expect(link?.textContent).toBe("Connect ChatGPT in Models");
      expect(link?.classList.contains("underline")).toBe(true);
    } finally {
      unmount();
    }
  });

  it.each(["awaiting approval", "matching", "wrong flag", "wrong value", "wrong owner"])(
    "reconciles the draft with %s change evidence",
    async (scenario) => {
      api.fetchSettings.mockResolvedValue(settingsAt(2, false));
      const base = awaitingLlamaApproval(llamaPlanFixture());
      const canonical = {
        ...base,
        revision: 1,
        summary: "Approval required",
        origin: { workspaceId: "default", surface: "settings" as const },
        request: {
          kind: "runtime_configuration" as const,
          change: { operation: "feature_flag" as const, flag: "browserErrandsEnabled" as const, enabled: true },
        },
        target: { ownerId: "runtime_settings", resourceId: "feature:browserErrandsEnabled", expectedRevision: 2 },
      };
      api.patchSettings.mockResolvedValue({ ...settingsAt(2, false), changePlanReceipt: canonical });
      api.fetchChangePlan.mockResolvedValue(canonical);
      const { container, unmount } = await mount();
      try {
        await vi.waitFor(() => expect(container.textContent).toContain("Current: Off"));
        await act(async () => checkbox(container).click());
        await act(async () => {
          [...container.querySelectorAll("button")].find((item) => item.textContent === "Save setting")!.click();
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(api.patchSettings).toHaveBeenLastCalledWith({
          expectedRevision: 2,
          features: { browserErrandsEnabled: true },
        });
        expect(container.textContent).toContain("Approval required");
        expect(container.textContent).not.toContain("Setting saved.");
        if (scenario === "awaiting approval") return;

        const applied: ChangePlanRecord = {
          ...canonical,
          revision: 2,
          status: "applied",
          phase: "terminal",
          target: {
            ...canonical.target,
            ownerId: scenario === "wrong owner" ? "other_owner" : canonical.target.ownerId,
          },
          request: {
            kind: "runtime_configuration",
            change: {
              operation: "feature_flag",
              flag: scenario === "wrong flag" ? "documentEditingV1Enabled" : "browserErrandsEnabled",
              enabled: scenario !== "wrong value",
            },
          },
        };
        api.fetchChangePlan.mockResolvedValue(applied);
        if (scenario === "matching") {
          api.fetchSettings.mockResolvedValue(settingsAt(3, true));
        }
        await act(async () => {
          [...container.querySelectorAll("button")]
            .find((item) => item.textContent === "Refresh change status")!
            .click();
        });
        if (scenario === "matching") {
          await vi.waitFor(() => expect(container.textContent).toContain("Change saved and confirmed."));
          expect(container.textContent).not.toContain("Unsaved draft:");
          expect(checkbox(container).checked).toBe(true);
        } else {
          await vi.waitFor(() => expect(container.textContent).toContain("Change evidence does not match"));
          expect(container.textContent).toContain("Unsaved draft: On");
          expect(container.textContent).toContain("Current: Off");
        }
      } finally {
        unmount();
      }
    },
  );

  it("shows a missing flag as unreported instead of off", async () => {
    api.fetchSettings.mockResolvedValue(settingsAt(2));
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(container.textContent).toContain("GoatCitadel did not report this setting"));
      expect(container.querySelector("input[type=checkbox]")).toBeNull();
    } finally {
      unmount();
    }
  });
});
