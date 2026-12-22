// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { __resetSettingsChangesForTests } from "../../../features/native-routes/settings/use-settings-change";
import { ChatThinkingStreamControl } from "./ChatThinkingStreamControl";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import {
  awaitingLlamaApproval,
  llamaPlanFixture,
} from "../../../features/native-routes/settings/llama-setup.test-support";

const api = vi.hoisted(() => ({ fetchSettings: vi.fn(), patchSettings: vi.fn(), fetchChangePlan: vi.fn() }));
// The approval can't be read in these tests, so the row keeps its Inbox link instead of opening the dialog.
vi.mock("@goatcitadel/mission-control-shared/api/approvals", () => ({
  fetchApproval: async () => {
    throw new Error("offline");
  },
}));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({
  fetchSettings: api.fetchSettings,
  patchSettings: api.patchSettings,
  fetchChangePlan: api.fetchChangePlan,
  isApiRequestError: (value: unknown) => Boolean(value && typeof value === "object" && "status" in value),
}));

const settingsAt = (revision: number, thinking?: boolean) => ({
  revision,
  features: thinking === undefined ? {} : { chatThinkingStreamV1Enabled: thinking },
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
          <ChatThinkingStreamControl />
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
const position = (container: HTMLElement) => toggle(container)?.getAttribute("aria-checked");

async function flip(container: HTMLElement) {
  await act(async () => {
    toggle(container).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

afterEach(() => {
  __resetSettingsChangesForTests();
  __resetSessionDraftsForTests();
  vi.resetAllMocks();
});

describe("cockpit model reasoning in Chat setting", () => {
  it("names the setting plainly and states its limits", async () => {
    api.fetchSettings.mockResolvedValue(settingsAt(2, false));
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(position(container)).toBe("false"));
      expect(container.querySelector("h3")?.textContent).toBe("Model reasoning in Chat");
      expect(container.textContent).toContain("When on, a model's reasoning streams into Chat");
      // It ships on, so the row must not claim otherwise.
      expect(container.textContent).not.toContain("Off by default");
      const facts = document.getElementById("chat-thinking-stream-facts")!;
      expect(toggle(container).getAttribute("aria-describedby")).toContain(facts.parentElement!.id);
      expect(facts.textContent).toContain("unreviewed text");
      expect(facts.textContent).toContain("Only models that report their reasoning send any.");
      expect(facts.textContent).toContain("gone after a page reload");
      expect(toggle(container).getAttribute("aria-label")).toBe("Model reasoning in Chat");
      expect(toggle(container).getAttribute("aria-checked")).toBe("false");
      expect(toggle(container).disabled).toBe(false);
      expect(container.textContent).toContain("its newest line shows next to that label");
    } finally {
      unmount();
    }
  });

  it("turning it on raises a feature_flag change plan that waits for approval", async () => {
    api.fetchSettings.mockResolvedValue(settingsAt(2, false));
    window.history.replaceState({}, "", "/settings/models?shell=cockpit#chat-thinking-stream");
    const canonical = {
      ...awaitingLlamaApproval(llamaPlanFixture()),
      revision: 1,
      summary: "Approval required",
      origin: { workspaceId: "default", surface: "settings" as const },
      request: {
        kind: "runtime_configuration" as const,
        change: { operation: "feature_flag" as const, flag: "chatThinkingStreamV1Enabled" as const, enabled: true },
      },
      target: { ownerId: "runtime_settings", resourceId: "feature:chatThinkingStreamV1Enabled", expectedRevision: 2 },
    };
    api.patchSettings.mockResolvedValue({ ...settingsAt(2, false), changePlanReceipt: canonical });
    api.fetchChangePlan.mockResolvedValue(canonical);
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(position(container)).toBe("false"));
      await flip(container);
      expect(api.patchSettings).toHaveBeenLastCalledWith({
        expectedRevision: 2,
        features: { chatThinkingStreamV1Enabled: true },
      });
      expect(container.textContent).toContain("Waiting for your approval");
      expect(container.textContent).not.toContain("Turned on.");
      let link!: HTMLAnchorElement;
      await vi.waitFor(() => {
        link = container.querySelector<HTMLAnchorElement>('a[href^="/inbox?"]')!;
        expect(link).not.toBeNull();
      });
      expect(new URL(link.href).hash).toBe("#chat-thinking-stream");
    } finally {
      unmount();
    }
  });

  it("shows a missing flag as unreported instead of off", async () => {
    api.fetchSettings.mockResolvedValue(settingsAt(2));
    const { container, unmount } = await mount();
    try {
      await vi.waitFor(() => expect(container.textContent).toContain("GoatCitadel did not report this setting"));
      expect(container.querySelector('[role="switch"]')).toBeNull();
    } finally {
      unmount();
    }
  });
});
