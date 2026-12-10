// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { firstRunFeatureChoices } from "@goatcitadel/contracts";
import { FirstRunFeaturesCard, shouldOfferFirstRunFeatures } from "./FirstRunFeaturesCard";

const api = vi.hoisted(() => ({ fetchSettings: vi.fn(), navigate: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({ fetchSettings: api.fetchSettings }));
vi.mock("../../app/use-cockpit-route", () => ({ useCockpitRoute: () => ({ navigate: api.navigate }) }));

const flags = firstRunFeatureChoices().map((choice) => choice.flag);
const sources = (source: "default" | "operator", chosen: string[] = []) =>
  Object.fromEntries(flags.map((flag) => [flag, chosen.includes(flag) ? "operator" : source]));
const settings = (chosen: string[] = []) => ({
  revision: 3,
  features: {},
  featurePreferences: { sources: sources("default", chosen), upgradeReview: [], upgradeFingerprint: "" },
});

async function withCard(completed: boolean, verify: (container: HTMLElement) => Promise<void>) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={query}>
          <FirstRunFeaturesCard completed={completed} />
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
const button = (container: HTMLElement, text: string) =>
  [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === text);

beforeEach(() => window.localStorage.clear());
afterEach(() => vi.resetAllMocks());

describe("New in 1.0 card", () => {
  it("card shows once on upgraded installs", async () => {
    api.fetchSettings.mockResolvedValue(settings());
    await withCard(true, async (container) => {
      await vi.waitFor(() => expect(container.textContent).toContain("New in 1.0: choose what's on"));
      await act(async () => button(container, "Choose features")!.click());
      expect(api.navigate).toHaveBeenCalledWith("/settings/first-run#features");
      await act(async () => button(container, "Not now")!.click());
      expect(container.textContent).not.toContain("New in 1.0");
    });
    await withCard(true, async (container) => {
      await act(async () => undefined);
      expect(container.textContent).not.toContain("New in 1.0");
    });
  });

  it("card hides once any grouped feature was chosen", () => {
    expect(shouldOfferFirstRunFeatures(true, settings(["voiceTalkLoopV1Enabled"]) as never, false)).toBe(false);
    expect(shouldOfferFirstRunFeatures(true, settings() as never, false)).toBe(true);
  });

  it("card hides before first run is finished, after dismissal, and without preference sources", () => {
    expect(shouldOfferFirstRunFeatures(false, settings() as never, false)).toBe(false);
    expect(shouldOfferFirstRunFeatures(true, settings() as never, true)).toBe(false);
    expect(shouldOfferFirstRunFeatures(true, { revision: 3, features: {} } as never, false)).toBe(false);
  });
});
