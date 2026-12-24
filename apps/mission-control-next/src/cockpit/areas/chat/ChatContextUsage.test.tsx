// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ChatContextUsageResponse } from "@goatcitadel/contracts";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COCKPIT_STALE_TIME_MS } from "../../data/query-client";
import { ChatContextFullNotice } from "./ChatContextFullNotice";
import { ChatContextUsagePanel } from "./ChatContextUsage";

const api = vi.hoisted(() => ({ fetchChatContextUsage: vi.fn(), compactChatContext: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/chat", () => api);

const usage = (
  usedTokens: number,
  compaction: ChatContextUsageResponse["compaction"] = "available",
): ChatContextUsageResponse => ({
  sessionId: "s1",
  usage: { usedTokens, contextWindowTokens: 200_000, providerReported: true },
  compaction,
});
const active = (
  overrides: { turnId?: string; status?: string; historicalReadOnly?: boolean; selectedSessionId?: string } = {},
) =>
  ({
    selectedSessionId: overrides.selectedSessionId ?? "s1",
    historicalReadOnly: overrides.historicalReadOnly ?? false,
    thread: {
      turns: [
        {
          turnId: overrides.turnId ?? "t1",
          branch: { isSelectedPath: true },
          trace: { status: overrides.status ?? "completed" },
        },
      ],
    },
  }) as unknown as MissionThreadedActiveSessionSurfaceProps;

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
beforeEach(() => {
  api.fetchChatContextUsage.mockReset().mockResolvedValue(usage(46_213));
  api.compactChatContext.mockReset().mockResolvedValue(usage(46_213, "requested"));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: COCKPIT_STALE_TIME_MS } } });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  client.clear();
});

const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));
async function render(Component: typeof ChatContextUsagePanel, value = active(), sessionId = "s1") {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <Component active={value} sessionId={sessionId} />
      </QueryClientProvider>,
    ),
  );
  await settle();
}
const button = () => container.querySelector("button");
async function press() {
  await act(async () => button()!.click());
  await settle();
}

describe("ChatContextUsagePanel", () => {
  it("says how full the conversation is and compacts on request, moving focus to what happens next", async () => {
    await render(ChatContextUsagePanel);
    expect(container.textContent).toContain("About 46,000 of 200,000 tokens (23%)");
    expect(container.querySelector("progress")?.getAttribute("value")).toBe("23");
    expect(container.textContent).toContain("You still see all of them.");
    await press();
    expect(api.compactChatContext).toHaveBeenCalledWith("s1");
    expect(button()).toBeNull();
    expect(document.activeElement?.textContent).toBe("Older messages will be shortened from the next message on.");
  });

  it("explains why it can't compact instead of offering it", async () => {
    api.fetchChatContextUsage.mockResolvedValue(usage(900, "nothing_to_compact"));
    await render(ChatContextUsagePanel);
    expect(button()).toBeNull();
    expect(container.textContent).toContain("There is nothing more to shorten right now.");
  });

  it("offers nothing in a conversation that can only be read", async () => {
    await render(ChatContextUsagePanel, active({ historicalReadOnly: true }));
    expect(container.textContent).toContain("23%");
    expect(button()).toBeNull();
  });

  it("measures again after the next answer, keeping the old size meanwhile", async () => {
    await render(ChatContextUsagePanel);
    let finish = (_value: ChatContextUsageResponse) => {};
    api.fetchChatContextUsage.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    await render(ChatContextUsagePanel, active({ turnId: "t2" }));
    expect(container.textContent).toContain("23%");
    await act(async () => finish(usage(20_000)));
    await settle();
    expect(container.textContent).toContain("(10%)");
  });

  it("does not read another conversation's size while one is being opened", async () => {
    await render(ChatContextUsagePanel, active({ selectedSessionId: "s2" }));
    expect(api.fetchChatContextUsage).not.toHaveBeenCalled();
    expect(container.textContent).toBe("");
  });

  it("announces a refused request and checks again what is possible", async () => {
    api.compactChatContext.mockRejectedValue(new Error("offline"));
    await render(ChatContextUsagePanel);
    await press();
    expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy();
    expect(api.fetchChatContextUsage).toHaveBeenCalledTimes(2);
  });

  it("says when the size could not be loaded", async () => {
    api.fetchChatContextUsage.mockRejectedValue(new Error("offline"));
    await render(ChatContextUsagePanel);
    expect(container.textContent).toContain("could not be loaded");
  });
});

describe("a compact request that ends differently than expected", () => {
  it("keeps the reason on screen, and focus on it, when shortening turns out to be unavailable", async () => {
    api.compactChatContext.mockRejectedValue(new Error("offline"));
    await render(ChatContextUsagePanel);
    api.fetchChatContextUsage.mockResolvedValue(usage(46_213, "paused"));
    act(() => button()!.focus());
    await press();
    const alert = container.querySelector('[role="alert"]');
    expect(button()).toBeNull();
    expect(alert?.textContent).toBeTruthy();
    expect(document.activeElement).toBe(alert);
    // It belongs to that attempt, not to the answers after it.
    await render(ChatContextUsagePanel, active({ turnId: "t2" }));
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("stays with the conversation it was pressed in", async () => {
    let finish = (_value: ChatContextUsageResponse) => {};
    api.compactChatContext.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    await render(ChatContextUsagePanel);
    await press();
    api.fetchChatContextUsage.mockResolvedValue({ ...usage(20_000), sessionId: "s2" });
    await render(ChatContextUsagePanel, active({ selectedSessionId: "s2", turnId: "u1" }), "s2");
    expect(button()?.textContent).toBe("Compact now");
    await act(async () => finish(usage(46_213, "requested")));
    await settle();
    expect(container.textContent).toContain("(10%)");
    expect(button()?.textContent).toBe("Compact now");
  });
});

describe("ChatContextFullNotice", () => {
  it("explains why a full conversation can't be shortened", async () => {
    api.fetchChatContextUsage.mockResolvedValue(usage(156_000, "paused"));
    await render(ChatContextFullNotice);
    expect(button()).toBeNull();
    expect(container.textContent).toContain("Shortening is paused here");
  });

  it("stays away until the conversation is three quarters full", async () => {
    api.fetchChatContextUsage.mockResolvedValue(usage(148_000));
    await render(ChatContextFullNotice);
    expect(container.textContent).toBe("");
    api.fetchChatContextUsage.mockResolvedValue(usage(156_000));
    await render(ChatContextFullNotice, active({ turnId: "t2" }));
    // The size check and the notice it brings in share one read.
    expect(api.fetchChatContextUsage).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("This conversation is about 78% full.");
    api.compactChatContext.mockResolvedValue(usage(156_000, "requested"));
    await press();
    expect(api.compactChatContext).toHaveBeenCalledWith("s1");
    expect(container.textContent).toContain("Older messages will be shortened from the next message on.");
  });
});
