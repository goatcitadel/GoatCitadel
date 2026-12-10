// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { firstRunFeatureChoices } from "@goatcitadel/contracts";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { __resetSettingsChangesForTests } from "../../../features/native-routes/settings/use-settings-change";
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
  verify: (container: HTMLElement, done: ReturnType<typeof vi.fn>, open: ReturnType<typeof vi.fn>) => Promise<void>,
) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const done = vi.fn();
  const open = vi.fn();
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
    await verify(container, done, open);
  } finally {
    await act(async () => root.unmount());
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
      expect(open).toHaveBeenCalledWith("/settings/tools#desktop-errands");
    });
  });
});
