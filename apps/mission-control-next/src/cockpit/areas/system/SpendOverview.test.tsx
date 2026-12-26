// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { SpendOverview } from "./SpendOverview";

vi.mock("./SpendCallsToCheck", () => ({
  SpendCallsToCheck: ({ workspaceId }: { workspaceId: string }) => (
    <p data-calls-to-check={workspaceId}>
      <input aria-label="Note" />
    </p>
  ),
}));

const api = vi.hoisted(() => ({ fetchCostSummary: vi.fn(), fetchSettings: vi.fn(), fetchModelUsageEvents: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/system", () => ({
  fetchCostSummary: api.fetchCostSummary,
  fetchModelUsageEvents: api.fetchModelUsageEvents,
}));
vi.mock("@goatcitadel/mission-control-shared/api/settings", () => ({ fetchSettings: api.fetchSettings }));
vi.mock("@goatcitadel/mission-control-shared/api/workspaces", () => ({
  fetchWorkspaces: vi.fn().mockResolvedValue({ items: [] }),
}));
// The catalog names one of the two observed models; the other has no label (VR-04).
vi.mock("@goatcitadel/mission-control-shared/api/platform", () => ({
  fetchLlmConfig: vi.fn().mockResolvedValue({ providerConfigs: [] }),
  fetchLlmModels: vi.fn().mockResolvedValue({ items: [{ id: "model-a", label: "Model A" }, { id: "model-b" }] }),
}));

describe("cockpit Spend", () => {
  it("shows provider evidence as a lower bound and does not imply the routing mode is a cap", async () => {
    const originalHref = window.location.pathname + window.location.search + window.location.hash;
    window.history.replaceState(
      { retained: "cost-context" },
      "",
      "/system/spend?runId=r%2F1&sessionId=s%2F1&citadelId=carried&keep=yes&shell=cockpit&shellScope=visit#cost-evidence",
    );
    api.fetchModelUsageEvents.mockResolvedValue({ items: [], summary: { attemptCount: 0, uncertainDispatchCount: 0 } });
    api.fetchCostSummary.mockResolvedValue({
      scope: "day",
      from: "2026-09-27T00:00:00.000Z",
      to: "2026-09-29T00:00:00.000Z",
      items: [{ key: "2026-09-28", tokenTotal: 30, costUsd: 3 }],
      dailySeries: [
        {
          isoDate: "2026-09-28",
          costUsd: 3,
          segments: [
            { providerKey: "alpha", label: "Alpha", tokenTotal: 30, costUsd: 3, models: ["model-a", "model-b"] },
          ],
        },
      ],
    });
    api.fetchSettings.mockResolvedValue({ budgetMode: "balanced" });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
      await act(async () =>
        root.render(
          <QueryClientProvider client={client}>
            <SpendOverview />
          </QueryClientProvider>,
        ),
      );
      await vi.waitFor(() => expect(container.textContent).toContain("Budget preference: Balanced"));
      const continuation = [...container.querySelectorAll<HTMLAnchorElement>("a")].find(
        (link) => link.textContent === "Open spend details",
      );
      expect(continuation).toBeDefined();
      const destination = new URL(continuation!.href);
      expect(destination.pathname).toBe("/system/spend/details");
      expect(destination.searchParams.get("workspaceId")).toBe("default");
      expect(destination.searchParams.get("runId")).toBe("r/1");
      expect(destination.searchParams.get("sessionId")).toBe("s/1");
      expect(destination.searchParams.get("keep")).toBe("yes");
      expect(destination.searchParams.has("shellScope")).toBe(false);
      expect(destination.hash).toBe("#cost-evidence");
      expect(api.fetchCostSummary).toHaveBeenCalledWith("day");
      expect(container.textContent).toContain("Alpha");
      expect(container.textContent).toContain("At least $3.00");
      await vi.waitFor(() => expect(container.textContent).toContain("Models observed: Model A, Unnamed model"));
      expect(container.textContent).not.toContain("model-b");
      expect(container.textContent).toContain("The mode is not a spend limit");
      expect(container.textContent).toContain("Your daily spending limit, if you set one, covers all paid model calls");
      expect(container.querySelector('a[href$="#budget-mode"]')?.textContent).toBe("Review budget preference");
      expect(container.querySelector('a[href$="#automatic-background-budget"]')?.textContent).toBe(
        "Review automatic background budget",
      );
      expect(container.textContent).toContain("does not supply per-model cost totals");
      expect(container.textContent).toContain("Mon 28 Sep");
      expect(container.querySelector('time[datetime="2026-09-28"]')?.getAttribute("title")).toBe("Mon 28 Sep (UTC)");
      expect(container.textContent).toContain("Scale $0 to $5.00 · highest day At least $3.00");
      expect(container.textContent).not.toContain("Recorded groups");
      expect(container.textContent).toContain("Grouped by day (UTC) ·");
      expect(container.textContent).toContain("currency USD");
      expect(container.textContent).not.toContain("Installation scope");
      expect(container.textContent).toContain("(local time)");
      expect(container.textContent).toContain("does not make an estimate a measured bill");
    } finally {
      act(() => root.unmount());
      client.clear();
      container.remove();
      window.history.replaceState(null, "", originalHref);
    }
  });

  it("keeps the calls to check, and a note being written there, when the totals can't be refreshed", async () => {
    api.fetchModelUsageEvents.mockResolvedValue({ items: [], summary: { attemptCount: 0, uncertainDispatchCount: 0 } });
    api.fetchSettings.mockResolvedValue({ budgetMode: "balanced" });
    api.fetchCostSummary.mockResolvedValue({
      scope: "day",
      from: "2026-09-27T00:00:00.000Z",
      to: "2026-09-29T00:00:00.000Z",
      items: [],
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
      await act(async () =>
        root.render(
          <QueryClientProvider client={client}>
            <SpendOverview />
          </QueryClientProvider>,
        ),
      );
      await vi.waitFor(() => expect(container.textContent).toContain("Cost by day (UTC)"));
      const calls = container.querySelector('[data-calls-to-check="default"]')!;
      // Next to the sentence that says why the total is a minimum, before the chart.
      const chart = [...container.querySelectorAll("h2")].find(
        (heading) => heading.textContent === "Cost by day (UTC)",
      )!;
      expect(calls.compareDocumentPosition(chart) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      const note = calls.querySelector("input")!;
      note.value = "Half a note";

      api.fetchCostSummary.mockRejectedValue(new Error("offline"));
      await act(async () => void (await client.refetchQueries({ queryKey: ["system", "costs"] })));
      await vi.waitFor(() => expect(container.textContent).toContain("Spend unavailable"));
      expect(container.querySelector<HTMLInputElement>("[data-calls-to-check] input")).toBe(note);
      expect(note.value).toBe("Half a note");
    } finally {
      act(() => root.unmount());
      client.clear();
      container.remove();
    }
  });

  it("shows missing tokens as a lower bound and draws no-usage and unknown days as dashed, unscaled bars (SY-02)", async () => {
    const partialTokens = {
      inputTokensComplete: false,
      outputTokensComplete: true,
      cachedInputTokensComplete: true,
      costUsdComplete: false,
    };
    const complete = { ...partialTokens, inputTokensComplete: true, costUsdComplete: true };
    api.fetchModelUsageEvents.mockResolvedValue({ items: [], summary: { attemptCount: 0, uncertainDispatchCount: 0 } });
    api.fetchCostSummary.mockResolvedValue({
      scope: "day",
      from: "2026-09-26T00:00:00.000Z",
      to: "2026-09-28T00:00:00.000Z",
      items: [
        { key: "2026-09-27", tokenTotal: 0, costUsd: 0, metricAvailability: partialTokens },
        { key: "2026-09-28", tokenTotal: 500, costUsd: 2, metricAvailability: complete },
      ],
      dailySeries: [
        { isoDate: "2026-09-26", costUsd: 0, segments: [], metricAvailability: complete },
        {
          isoDate: "2026-09-27",
          costUsd: 0,
          segments: [{ providerKey: "beta", label: "Beta", costUsd: 0 }],
          metricAvailability: partialTokens,
        },
        {
          isoDate: "2026-09-28",
          costUsd: 2,
          segments: [{ providerKey: "alpha", label: "Alpha", costUsd: 2 }],
          metricAvailability: complete,
        },
      ],
    });
    api.fetchSettings.mockResolvedValue({ budgetMode: "balanced" });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
      await act(async () =>
        root.render(
          <QueryClientProvider client={client}>
            <SpendOverview />
          </QueryClientProvider>,
        ),
      );
      await vi.waitFor(() => expect(container.textContent).toContain("Recorded tokens"));
      expect(container.textContent).toContain("at least 500");
      expect(container.textContent).not.toContain("Recorded tokens0");
      expect(container.textContent).toContain("Token counts are missing or partial for 1 day");
      const states = [...container.querySelectorAll("li[data-day-state]")].map((item) =>
        item.getAttribute("data-day-state"),
      );
      expect(states).toEqual(["no_data", "unknown", "exact"]);
      const noData = container.querySelector('li[data-day-state="no_data"]')!;
      expect(noData.textContent).toContain("No usage");
      expect(noData.textContent).toContain("no usage recorded");
      expect(noData.querySelector(".border-dashed")).not.toBeNull();
      expect(noData.querySelector(".bg-accent")).toBeNull();
      expect(container.querySelector('li[data-day-state="unknown"]')!.textContent).toContain("Unknown");
      expect(container.textContent).toContain("highest day $2.00");
      expect(container.textContent).toContain("2 days without a known amount");
    } finally {
      act(() => root.unmount());
      client.clear();
      container.remove();
    }
  });
});
