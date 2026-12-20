import { beforeEach, expect, it, vi } from "vitest";
import { fetchChatSessionCoreState, fetchChatThread } from "./chat";
const request = vi.hoisted(() => vi.fn());
vi.mock("./client-core.js", async (original) => ({
  ...(await original<typeof import("./client-core.js")>()),
  request,
}));
beforeEach(() => {
  request.mockReset();
});
it("uses one encoded canonical core read instead of three separate requests", async () => {
  const canonical = {
    sessionId: "s/1",
    thread: { sessionId: "s/1", turns: [] },
    binding: null,
    prefs: { sessionId: "s/1", revision: 1 },
  };
  request.mockResolvedValue(canonical);
  expect(await fetchChatSessionCoreState("s/1")).toBe(canonical);
  expect(request).toHaveBeenCalledExactlyOnceWith("/api/v1/chat/sessions/s%2F1/core-state");
});
it("requests a recent window on the existing URL and accepts an older Gateway's full response", async () => {
  const full = { sessionId: "s1", thread: { sessionId: "s1", turns: [] } };
  request.mockResolvedValue(full);
  expect(await fetchChatSessionCoreState("s1", { initialWindow: true })).toBe(full);
  expect(request).toHaveBeenCalledExactlyOnceWith("/api/v1/chat/sessions/s1/core-state", {
    signal: undefined,
    headers: { Prefer: "goatcitadel-recent-turns" },
  });
});

it("passes selection-owned signals to both reads so reopened chats cannot join a retired GET", async () => {
  const { signal } = new AbortController();
  await fetchChatSessionCoreState("s/1", { initialWindow: true, signal });
  await fetchChatThread("s/1", { signal });
  expect(request.mock.calls).toEqual([
    ["/api/v1/chat/sessions/s%2F1/core-state", { signal, headers: { Prefer: "goatcitadel-recent-turns" } }],
    ["/api/v1/chat/sessions/s%2F1/thread", { signal }],
  ]);
});
it("retains transcript-free refresh intent", async () => {
  request.mockResolvedValue({ sessionId: "s1", binding: null, prefs: { sessionId: "s1" } });
  await fetchChatSessionCoreState("s1", { includeThread: false, initialWindow: true });
  expect(request).toHaveBeenCalledExactlyOnceWith("/api/v1/chat/sessions/s1/core-state?includeThread=false");
});
it("propagates owner failure without retries or speculative fallback reads", async () => {
  const failure = new Error("Owner unavailable");
  request.mockRejectedValue(failure);
  let observed: unknown;
  try {
    await fetchChatSessionCoreState("s1", { initialWindow: true });
  } catch (error) {
    observed = error;
  }
  expect(observed).toBe(failure);
  expect(request).toHaveBeenCalledTimes(1);
});
