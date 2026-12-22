// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { firstRunFeatureChoices } from "@goatcitadel/contracts";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { __resetSettingsChangesForTests } from "../../../features/native-routes/settings/use-settings-change";
import {
  awaitingLlamaApproval,
  llamaPlanFixture,
} from "../../../features/native-routes/settings/llama-setup.test-support";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import { FirstRunFeatures, FIRST_RUN_FEATURE_ROWS } from "./FirstRunFeatures";
import { changedFeatureChoices, decodeFeatureChoices, encodeFeatureChoices } from "./use-first-run-features";

const api = vi.hoisted(() => ({ fetchSettings: vi.fn(), patchSettings: vi.fn(), fetchChangePlan: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({
  ...api,
  isApiRequestError: (value: unknown) => Boolean(value && typeof value === "object" && "status" in value),
}));
vi.mock("@goatcitadel/mission-control-shared/api/approvals", () => ({
  fetchApproval: () => new Promise(() => undefined),
}));

const defaults = Object.fromEntries(firstRunFeatureChoices().map((choice) => [choice.flag, choice.defaultEnabled]));
const settings = (revision: number, features: Record<string, boolean>) => ({ revision, features });

async function withStep(
  verify: (
    container: HTMLElement,
    done: ReturnType<typeof vi.fn>,
    open: ReturnType<typeof vi.fn>,
    unmount: () => Promise<void>,
  ) => Promise<void>,
) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const done = vi.fn();
  const open = vi.fn();
  let mounted = true;
  const unmount = async () => {
    if (!mounted) return;
    mounted = false;
    await act(async () => root.unmount());
  };
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={query}>
          <CockpitNavigationProvider>
            <FirstRunFeatures onDone={done} onOpen={open} />
          </CockpitNavigationProvider>
        </QueryClientProvider>,
      ),
    );
    await verify(container, done, open, unmount);
  } finally {
    await unmount();
    query.clear();
    container.remove();
  }
}

const button = (container: HTMLElement, text: string) =>
  [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === text);
const switchFor = (container: HTMLElement, label: string) =>
  container.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`);

afterEach(() => {
  __resetSettingsChangesForTests();
  __resetSessionDraftsForTests();
  vi.resetAllMocks();
});

describe("first-run feature choices encoding", () => {
  it("round-trips the reported switches and lists only what changed", () => {
    const saved = encodeFeatureChoices({ voiceTalkLoopV1Enabled: true, desktopErrandsV1Enabled: false });
    const draft = encodeFeatureChoices({ voiceTalkLoopV1Enabled: false, desktopErrandsV1Enabled: false });
    expect(decodeFeatureChoices(saved)).toEqual({ voiceTalkLoopV1Enabled: true, desktopErrandsV1Enabled: false });
    expect(changedFeatureChoices(draft, saved)).toEqual({ voiceTalkLoopV1Enabled: false });
  });

  it("the step's rows cover every first-run feature once", () => {
    const flags = FIRST_RUN_FEATURE_ROWS.flatMap((row) => row.flags);
    expect([...flags].sort()).toEqual(
      firstRunFeatureChoices()
        .map((choice) => choice.flag)
        .sort(),
    );
  });
});

describe("Choose what's on", () => {
  it("skip stays available when the features cannot be read", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, {}));
    await withStep(async (container, done) => {
      await vi.waitFor(() => expect(container.textContent).toContain("GoatCitadel did not report these features."));
      expect(switchFor(container, "Hands-free talk")).toBeNull();
      expect(button(container, "Skip for now")!.disabled).toBe(false);
      await act(async () => button(container, "Skip for now")!.click());
      expect(done).toHaveBeenCalledWith("skipped");
      expect(api.patchSettings).not.toHaveBeenCalled();
    });
  });

  it("waits for approval before the step counts, and Skip waits with it", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, defaults));
    const plan = {
      ...awaitingLlamaApproval(llamaPlanFixture()),
      summary: "Approval required",
      origin: { workspaceId: "default", surface: "settings" as const },
      request: {
        kind: "runtime_configuration" as const,
        change: {
          operation: "feature_flags" as const,
          flags: { voiceTalkLoopV1Enabled: false, desktopErrandsV1Enabled: true },
        },
      },
      target: { ownerId: "runtime_settings", resourceId: "feature_flags", expectedRevision: 4 },
    };
    api.patchSettings.mockResolvedValue({ ...settings(4, defaults), changePlanReceipt: plan });
    api.fetchChangePlan.mockResolvedValue(plan);
    await withStep(async (container, done) => {
      await vi.waitFor(() => expect(switchFor(container, "Hands-free talk")).not.toBeNull());
      await act(async () => switchFor(container, "Hands-free talk")!.click());
      await act(async () => switchFor(container, "Desktop errands")!.click());
      await act(async () => button(container, "Apply 2 changes")!.click());
      await vi.waitFor(() => expect(container.textContent).toContain("Approval required"));
      expect(api.patchSettings).toHaveBeenCalledExactlyOnceWith({
        expectedRevision: 4,
        features: { voiceTalkLoopV1Enabled: false, desktopErrandsV1Enabled: true },
      });
      expect(done).not.toHaveBeenCalled();
      expect(button(container, "Skip for now")!.disabled).toBe(true);
    });
  });

  it("confirms the switches it changed when another switch changed elsewhere during approval", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, defaults));
    const waitingPlan = {
      ...awaitingLlamaApproval(llamaPlanFixture()),
      summary: "Approval required",
      origin: { workspaceId: "default", surface: "settings" as const },
      request: {
        kind: "runtime_configuration" as const,
        change: { operation: "feature_flag" as const, flag: "voiceTalkLoopV1Enabled" as const, enabled: false },
      },
      target: { ownerId: "runtime_settings", resourceId: "voiceTalkLoopV1Enabled", expectedRevision: 4 },
    };
    api.patchSettings.mockResolvedValue({ ...settings(4, defaults), changePlanReceipt: waitingPlan });
    api.fetchChangePlan.mockResolvedValue(waitingPlan);
    await withStep(async (container, done) => {
      await vi.waitFor(() => expect(switchFor(container, "Hands-free talk")).not.toBeNull());
      await act(async () => switchFor(container, "Hands-free talk")!.click());
      await act(async () => button(container, "Apply 1 change")!.click());
      await vi.waitFor(() => expect(container.textContent).toContain("Approval required"));
      // Canvas widgets is switched off in Settings › Advanced while this change waits, then this one is approved.
      api.fetchSettings.mockResolvedValue(
        settings(6, { ...defaults, voiceTalkLoopV1Enabled: false, canvasWidgetsV1Enabled: false }),
      );
      api.fetchChangePlan.mockResolvedValue({ ...waitingPlan, status: "applied", summary: "Feature saved" });
      await act(async () => button(container, "Refresh change status")!.click());
      await vi.waitFor(() => expect(done).toHaveBeenCalledWith("applied"));
      // The other change shows as saved; it is not offered back as a change to undo.
      await vi.waitFor(() =>
        expect(switchFor(container, "Canvas widgets")?.getAttribute("aria-checked")).toBe("false"),
      );
      expect(button(container, "Apply 1 change")).toBeUndefined();
    });
  });

  it("does not move setup when an Apply finishes after the step closed", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, defaults));
    let answer: (value: unknown) => void = () => undefined;
    api.patchSettings.mockImplementation(
      (body: { features: Record<string, boolean> }) =>
        new Promise((resolve) => {
          answer = () => {
            const saved = settings(5, { ...defaults, ...body.features });
            api.fetchSettings.mockResolvedValue(saved);
            resolve(saved);
          };
        }),
    );
    await withStep(async (container, done, _open, unmount) => {
      await vi.waitFor(() => expect(switchFor(container, "Hands-free talk")).not.toBeNull());
      await act(async () => switchFor(container, "Hands-free talk")!.click());
      await act(async () => button(container, "Apply 1 change")!.click());
      await vi.waitFor(() => expect(api.patchSettings).toHaveBeenCalledTimes(1));
      await unmount();
      await act(async () => answer(undefined));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(done).not.toHaveBeenCalled();
    });
  });

  it("Skip waits for an earlier feature change that is still waiting for approval", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, defaults));
    api.patchSettings.mockRejectedValue({
      status: 409,
      body: { code: "WRITE_CONFLICT", details: { resourceKind: "change_plan", resourceId: "plan-waiting" } },
    });
    api.fetchChangePlan.mockRejectedValue(new Error("offline"));
    await withStep(async (container, done) => {
      await vi.waitFor(() => expect(switchFor(container, "Hands-free talk")).not.toBeNull());
      await act(async () => switchFor(container, "Hands-free talk")!.click());
      await act(async () => button(container, "Apply 1 change")!.click());
      await vi.waitFor(() => expect(container.textContent).toContain("already waiting"));
      expect(button(container, "Skip for now")!.disabled).toBe(true);
      expect(done).not.toHaveBeenCalled();
    });
  });

  it("describes the saved switches as current choices, not recommendations", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, { ...defaults, voiceTalkLoopV1Enabled: false }));
    await withStep(async (container) => {
      await vi.waitFor(() => expect(switchFor(container, "Hands-free talk")).not.toBeNull());
      expect(container.textContent).not.toContain("These are the recommended choices");
      expect(container.textContent).toContain("Your current choices are shown");
    });
  });

  it("keeps the draft when settings changed elsewhere before Apply", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, defaults));
    await withStep(async (container, done) => {
      await vi.waitFor(() => expect(switchFor(container, "Hands-free talk")).not.toBeNull());
      await act(async () => switchFor(container, "Hands-free talk")!.click());
      api.fetchSettings.mockResolvedValue(settings(5, { ...defaults, canvasWidgetsV1Enabled: false }));
      await act(async () => button(container, "Apply 1 change")!.click());
      await vi.waitFor(() =>
        expect(container.textContent).toContain(
          "Settings changed. Apply your choices to the latest version before trying again.",
        ),
      );
      expect(button(container, "Apply draft to latest version")).toBeDefined();
      expect(api.patchSettings).not.toHaveBeenCalled();
      expect(done).not.toHaveBeenCalled();
      expect(switchFor(container, "Hands-free talk")!.getAttribute("aria-checked")).toBe("false");
    });
  });

  it("moving a draft to the latest version keeps only the switches you changed", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, defaults));
    api.patchSettings.mockImplementation(async (body: { features: Record<string, boolean> }) => {
      const saved = settings(6, { ...defaults, canvasWidgetsV1Enabled: false, ...body.features });
      api.fetchSettings.mockResolvedValue(saved);
      return saved;
    });
    await withStep(async (container, done) => {
      await vi.waitFor(() => expect(switchFor(container, "Hands-free talk")).not.toBeNull());
      await act(async () => switchFor(container, "Hands-free talk")!.click());
      // Canvas widgets is switched off elsewhere before this draft is applied.
      api.fetchSettings.mockResolvedValue(settings(5, { ...defaults, canvasWidgetsV1Enabled: false }));
      await act(async () => button(container, "Apply 1 change")!.click());
      await vi.waitFor(() => expect(button(container, "Apply draft to latest version")).toBeDefined());
      await act(async () => button(container, "Apply draft to latest version")!.click());
      expect(switchFor(container, "Canvas widgets")!.getAttribute("aria-checked")).toBe("false");
      expect(switchFor(container, "Hands-free talk")!.getAttribute("aria-checked")).toBe("false");
      await act(async () => button(container, "Apply 1 change")!.click());
      await vi.waitFor(() => expect(done).toHaveBeenCalledWith("applied"));
      expect(api.patchSettings).toHaveBeenCalledExactlyOnceWith({
        expectedRevision: 5,
        features: { voiceTalkLoopV1Enabled: false },
      });
    });
  });

  it("features step applies choices in one plan", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, defaults));
    api.patchSettings.mockImplementation(async (body: { features: Record<string, boolean> }) => {
      const saved = settings(5, { ...defaults, ...body.features });
      api.fetchSettings.mockResolvedValue(saved);
      return saved;
    });
    await withStep(async (container, done) => {
      await vi.waitFor(() => expect(switchFor(container, "Hands-free talk")).not.toBeNull());
      await act(async () => switchFor(container, "Hands-free talk")!.click());
      await act(async () => switchFor(container, "Desktop errands")!.click());
      expect(button(container, "Apply 2 changes")).toBeDefined();
      await act(async () => button(container, "Apply 2 changes")!.click());
      await vi.waitFor(() => expect(done).toHaveBeenCalledWith("applied"));
      expect(api.patchSettings).toHaveBeenCalledExactlyOnceWith({
        expectedRevision: 4,
        features: { voiceTalkLoopV1Enabled: false, desktopErrandsV1Enabled: true },
      });
    });
  });

  it("a combined row switches every feature it covers", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, defaults));
    await withStep(async (container) => {
      const label = "Voice replies and incoming voice messages";
      await vi.waitFor(() => expect(switchFor(container, label)).not.toBeNull());
      await act(async () => switchFor(container, label)!.click());
      expect(button(container, "Apply 2 changes")).toBeDefined();
    });
  });

  it("skip keeps defaults", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, defaults));
    await withStep(async (container, done) => {
      await vi.waitFor(() => expect(switchFor(container, "Hands-free talk")).not.toBeNull());
      await act(async () => switchFor(container, "Hands-free talk")!.click());
      await act(async () => button(container, "Skip for now")!.click());
      expect(done).toHaveBeenCalledWith("skipped");
      expect(api.patchSettings).not.toHaveBeenCalled();
    });
  });

  it("unchanged choices count as reviewed without a save", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, defaults));
    await withStep(async (container, done) => {
      await vi.waitFor(() => expect(button(container, "Keep these choices")).toBeDefined());
      await act(async () => button(container, "Keep these choices")!.click());
      expect(done).toHaveBeenCalledWith("kept");
      expect(api.patchSettings).not.toHaveBeenCalled();
    });
  });

  it("hides a feature the Gateway did not report", async () => {
    const { voiceTalkLoopV1Enabled: _omitted, ...reported } = defaults;
    api.fetchSettings.mockResolvedValue(settings(4, reported));
    await withStep(async (container) => {
      await vi.waitFor(() => expect(switchFor(container, "Canvas widgets")).not.toBeNull());
      expect(switchFor(container, "Hands-free talk")).toBeNull();
    });
  });

  it("set up now links leave through the caller", async () => {
    api.fetchSettings.mockResolvedValue(settings(4, defaults));
    await withStep(async (container, _done, open) => {
      await vi.waitFor(() => expect(switchFor(container, "Desktop errands")).not.toBeNull());
      const links = [...container.querySelectorAll("button")].filter((item) => item.textContent === "Set up now");
      expect(links).toHaveLength(3);
      await act(async () => links[2]!.click());
      expect(open).toHaveBeenCalledWith("/settings/safety#desktop-errands");
    });
  });
});
