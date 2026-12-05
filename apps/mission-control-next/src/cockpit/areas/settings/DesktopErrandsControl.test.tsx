// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { __resetSettingsChangesForTests } from "../../../features/native-routes/settings/use-settings-change";
import {
  awaitingLlamaApproval,
  llamaPlanFixture,
} from "../../../features/native-routes/settings/llama-setup.test-support";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import { DesktopErrandsControl } from "./DesktopErrandsControl";

const api = vi.hoisted(() => ({ fetchSettings: vi.fn(), patchSettings: vi.fn(), fetchChangePlan: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({
  ...api,
  isApiRequestError: (value: unknown) => Boolean(value && typeof value === "object" && "status" in value),
}));
vi.mock("@goatcitadel/mission-control-shared/api/approvals", () => ({
  fetchApproval: () => new Promise(() => undefined),
}));

const settings = (value?: boolean) => ({
  revision: 4,
  features: value === undefined ? {} : { desktopErrandsV1Enabled: value },
});

async function withControl(verify: (container: HTMLElement) => Promise<void>) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={query}>
          <CockpitNavigationProvider>
            <DesktopErrandsControl />
          </CockpitNavigationProvider>
        </QueryClientProvider>,
      ),
    );
    await verify(container);
  } finally {
    await act(async () => root.unmount());
    query.clear();
    container.remove();
  }
}

afterEach(() => {
  __resetSettingsChangesForTests();
  __resetSessionDraftsForTests();
  vi.resetAllMocks();
});

describe("Desktop errands setting", () => {
  it.each([true, false])(
    "submits only the requested preference and keeps the old value until approval (%s)",
    async (enabled) => {
      api.fetchSettings.mockResolvedValue(settings(!enabled));
      const plan = {
        ...awaitingLlamaApproval(llamaPlanFixture()),
        summary: "Approval required",
        origin: { workspaceId: "default", surface: "settings" as const },
        request: {
          kind: "runtime_configuration" as const,
          change: {
            operation: "feature_flag" as const,
            flag: "desktopErrandsV1Enabled" as const,
            enabled,
          },
        },
        target: { ownerId: "runtime_settings", resourceId: "feature:desktopErrandsV1Enabled", expectedRevision: 4 },
      };
      api.patchSettings.mockResolvedValue({ ...settings(!enabled), changePlanReceipt: plan });
      api.fetchChangePlan.mockResolvedValue(plan);
      await withControl(async (container) => {
        const current = `Current: ${enabled ? "Off" : "On"}`;
        await vi.waitFor(() => expect(container.textContent).toContain(current));
        expect(container.textContent).toContain("Windows");
        expect(container.textContent).toContain("monitor");
        const toggle = container.querySelector<HTMLButtonElement>('[role="switch"]')!;
        expect(toggle.getAttribute("aria-checked")).toBe(String(!enabled));
        await act(async () => toggle.click());
        const save = [...container.querySelectorAll("button")].find((button) => button.textContent === "Save setting")!;
        await act(async () => save.click());
        await vi.waitFor(() => expect(container.textContent).toContain("Approval required"));
        expect(container.textContent).toContain(current);
        expect(api.patchSettings).toHaveBeenCalledExactlyOnceWith({
          expectedRevision: 4,
          features: { desktopErrandsV1Enabled: enabled },
        });
      });
    },
  );

  it("waits when an older Gateway does not report the flag", async () => {
    api.fetchSettings.mockResolvedValue(settings());
    await withControl(async (container) => {
      await vi.waitFor(() => expect(container.textContent).toContain("did not report this setting"));
      expect(container.querySelector('[role="switch"]')).toBeNull();
    });
  });
});
