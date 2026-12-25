// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import {
  publishEventStreamStatus,
  resetEventStreamStatus,
} from "@goatcitadel/mission-control-shared/state/event-stream-status-store";
import { CapabilityCatalog } from "./CapabilityCatalog";

const catalog = vi.hoisted(() => ({ isError: true, issues: [] as string[] }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({
    isError: catalog.isError,
    isLoading: false,
    isFetching: false,
    error: new Error("Owner unavailable"),
    data: {
      items: [{ capabilityId: "private-stale-item", name: "Stale capability" }],
      callableKnown: true,
      skillsKnown: true,
      skillsById: {},
      issues: catalog.issues,
    },
    refetch: vi.fn(),
  }),
}));
vi.mock("@goatcitadel/mission-control-shared/hooks/useMediaQuery", () => ({ useMediaQuery: () => false }));

describe("capability catalog owner refresh", () => {
  it("withholds cached catalog entries after a failed owner read", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<CapabilityCatalog />));
      expect(container.textContent).toContain("Library unavailable");
      expect(container.textContent).not.toContain("Stale capability");
      expect(container.textContent).not.toContain("capabilities shown");
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it("offers Refresh for a partial catalog even while live updates work", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const refresh = () =>
      [...container.querySelectorAll("button")].some((node) => node.textContent?.trim() === "Refresh");
    catalog.isError = false;
    publishEventStreamStatus({ state: "open", reconnectAttempts: 0 });
    try {
      await act(async () => root.render(<CapabilityCatalog key="whole" />));
      expect(refresh()).toBe(false);
      catalog.issues = ["Skill state and usage could not be checked."];
      await act(async () => root.render(<CapabilityCatalog key="partial" />));
      expect(refresh()).toBe(true);
    } finally {
      act(() => root.unmount());
      resetEventStreamStatus();
      catalog.isError = true;
      catalog.issues = [];
      container.remove();
    }
  });
});
