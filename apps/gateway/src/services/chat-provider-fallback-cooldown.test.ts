import { expect, it, vi } from "vitest";
import type { LlmDispatchGuardInput } from "./llm-dispatch-guard.js";
import { reserveChatProviderFallbackAttempt } from "./chat-provider-fallback-cooldown.js";

const target = { providerId: "backup", model: "model" };
const dispatch = {} as LlmDispatchGuardInput;
const guard = async () => {};

it("allows only one recovery probe in flight and preserves a newer rate limit", async () => {
  const runtime = {};
  let now = 10_000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const reserve = () => reserveChatProviderFallbackAttempt(runtime, "session", target);
  try {
    const first = reserve()!;
    const alreadyInFlight = reserve()!;
    await first.trackDispatch(guard)(dispatch);
    await alreadyInFlight.trackDispatch(guard)(dispatch);
    first.settle("rate_limited");

    now += 120_000;
    const probe = reserve()!;
    await probe.trackDispatch(guard)(dispatch);
    now += 30_000;
    expect(reserve()).toBeUndefined();

    alreadyInFlight.settle("rate_limited");
    probe.settle("success");
    now += 119_999;
    expect(reserve()).toBeUndefined();
    now += 1;
    expect(reserve()).toBeDefined();
  } finally {
    clock.mockRestore();
  }
});

it("does not count a rejected dispatch guard as a probe or let it reset cooldown", async () => {
  const runtime = {};
  let now = 10_000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const reserve = () => reserveChatProviderFallbackAttempt(runtime, "session", target);
  try {
    const first = reserve()!;
    await first.trackDispatch(guard)(dispatch);
    first.settle("rate_limited");
    now += 120_000;
    const rejected = reserve()!;
    await expect(
      rejected.trackDispatch(async () => {
        throw new Error("stale authority");
      })(dispatch),
    ).rejects.toThrow("stale authority");
    rejected.settle("other");
    expect(reserve()).toBeDefined();
  } finally {
    clock.mockRestore();
  }
});

it("blocks a reserved attempt if a rate limit arrives before its transport guard finishes", async () => {
  const runtime = {};
  const reserve = () => reserveChatProviderFallbackAttempt(runtime, "session", target);
  const first = reserve()!;
  const waiting = reserve()!;
  await first.trackDispatch(guard)(dispatch);
  const barrier = Promise.withResolvers<void>();
  const pendingDispatch = waiting.trackDispatch(() => barrier.promise)(dispatch);
  first.settle("rate_limited");
  barrier.resolve();
  await expect(pendingDispatch).rejects.toThrow(/cooldown/);
  waiting.settle("other");
  expect(reserve()).toBeUndefined();
});
