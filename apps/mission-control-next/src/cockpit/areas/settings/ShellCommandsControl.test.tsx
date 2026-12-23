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
import { ShellCommandsControl } from "./ShellCommandsControl";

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
  features: value === undefined ? {} : { shellCommandsInChatEnabled: value },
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
            <ShellCommandsControl />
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

describe("Shell commands in Chat setting", () => {
  it.each([true, false])("submits only the requested preference and waits for approval (%s)", async (enabled) => {
    api.fetchSettings.mockResolvedValue(settings(!enabled));
    const plan = {
      ...awaitingLlamaApproval(llamaPlanFixture()),
      summary: "Approval required",
      origin: { workspaceId: "default", surface: "settings" as const },
      request: {
        kind: "runtime_configuration" as const,
        change: {
          operation: "feature_flag" as const,
          flag: "shellCommandsInChatEnabled" as const,
          enabled,
        },
      },
      target: { ownerId: "runtime_settings", resourceId: "feature:shellCommandsInChatEnabled", expectedRevision: 4 },
    };
    api.patchSettings.mockResolvedValue({ ...settings(!enabled), changePlanReceipt: plan });
    api.fetchChangePlan.mockResolvedValue(plan);
    await withControl(async (container) => {
      await vi.waitFor(() => expect(container.querySelector('[role="switch"]')).not.toBeNull());
      expect(container.textContent).toContain("aren’t limited to your write folders");
      expect(container.textContent).toContain("messaging channels and remote workers");
      const toggle = container.querySelector<HTMLButtonElement>('[role="switch"]')!;
      expect(toggle.getAttribute("aria-checked")).toBe(String(!enabled));
      await act(async () => toggle.click());
      await vi.waitFor(() => expect(container.textContent).toContain("Waiting for your approval"));
      // The requested position shows while it waits, and it can't be flipped again.
      expect(toggle.getAttribute("aria-checked")).toBe(String(enabled));
      expect(toggle.getAttribute("aria-disabled")).toBe("true");
      expect(api.patchSettings).toHaveBeenCalledExactlyOnceWith({
        expectedRevision: 4,
        features: { shellCommandsInChatEnabled: enabled },
      });
    });
  });

  it("says plainly when the policy file already allows shell commands", async () => {
    api.fetchSettings.mockResolvedValue({
      ...settings(false),
      shellCommandsHost: { allowedByPolicyFile: true, blockedByToolRules: false, windows: true },
    });
    await withControl(async (container) => {
      await vi.waitFor(() => expect(container.textContent).toContain("policy file already allows shell commands"));
      expect(container.textContent).toContain("your Windows account’s access");
      expect(container.textContent).not.toContain("Chat can’t run shell commands");
    });
  });

  it("does not say On works while another tool rule blocks shell commands", async () => {
    api.fetchSettings.mockResolvedValue({
      ...settings(true),
      shellCommandsHost: { allowedByPolicyFile: false, blockedByToolRules: true, windows: true },
    });
    await withControl(async (container) => {
      await vi.waitFor(() => expect(container.textContent).toContain("Your tool rules block shell commands"));
      expect(container.textContent).not.toContain("Chat asks before each command");
    });
  });

  it("waits when an older Gateway does not report the flag", async () => {
    api.fetchSettings.mockResolvedValue(settings());
    await withControl(async (container) => {
      await vi.waitFor(() => expect(container.textContent).toContain("did not report this setting"));
      expect(container.querySelector('[role="switch"]')).toBeNull();
    });
  });
});
