import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { STREAM_READY_FALLBACK_MS, STREAM_STABLE_OPEN_MS, connectEventStream, runUiAction } from "./client";

class MemoryStorage implements Storage {
  private readonly items = new Map<string, string>();

  get length() {
    return this.items.size;
  }

  clear(): void {
    this.items.clear();
  }

  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }

  key(index: number): string | null {
    return Array.from(this.items.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.items.delete(key);
  }

  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
}

class FakeEventSource {
  static instances: FakeEventSource[] = [];

  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly close = vi.fn();
  private readonly listeners = new Map<string, Array<(event: { data: string }) => void>>();

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: (event: { data: string }) => void): void {
    const current = this.listeners.get(type) ?? [];
    current.push(listener);
    this.listeners.set(type, current);
  }

  emit(type: string, data: unknown): void {
    const payload = typeof data === "string" ? data : JSON.stringify(data);
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data: payload });
    }
  }
}

function installBrowser() {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: {
      location: new URL("http://localhost:5173/app"),
      localStorage: new MemoryStorage(),
      sessionStorage: new MemoryStorage(),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
}

async function flushAsync() {
  for (let index = 0; index < 10; index += 1) {
    await Promise.resolve();
  }
}

async function waitForEventSourceCount(count: number) {
  for (let index = 0; index < 50; index += 1) {
    await flushAsync();
    if (FakeEventSource.instances.length === count) {
      return;
    }
  }
  expect(FakeEventSource.instances).toHaveLength(count);
}

async function waitForStateSuffix(states: string[], suffix: string[]) {
  for (let index = 0; index < 50; index += 1) {
    await flushAsync();
    if (states.slice(-suffix.length).join("\n") === suffix.join("\n")) {
      return;
    }
  }
  expect(states.slice(-suffix.length)).toEqual(suffix);
}

describe("client event stream", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T12:00:00.000Z"));
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.stubGlobal("crypto", { randomUUID: vi.fn(() => "client-uuid") });
    vi.stubGlobal("EventSource", FakeEventSource);
    FakeEventSource.instances = [];
    installBrowser();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    FakeEventSource.instances = [];
  });

  it("wraps UI actions with success and error metadata", async () => {
    await expect(runUiAction(async () => "ok")).resolves.toMatchObject({
      state: "success",
      data: "ok",
      startedAt: "2026-01-01T12:00:00.000Z",
      finishedAt: "2026-01-01T12:00:00.000Z",
    });
    await expect(
      runUiAction(async () => {
        throw new Error("boom");
      }),
    ).resolves.toMatchObject({
      state: "error",
      error: "boom",
    });
  });

  it("connects once, forwards events, persists cursors, handles replay gaps, reconnects, and cleans up", async () => {
    const events: unknown[] = [];
    const states: string[] = [];
    const statuses: unknown[] = [];

    const cleanup = connectEventStream(
      (event) => events.push(event),
      (state) => states.push(state),
      (status) => statuses.push(status),
    );

    await waitForEventSourceCount(1);
    const source = FakeEventSource.instances[0]!;
    const streamUrl = new URL(source.url);
    expect(streamUrl.pathname).toBe("/api/v1/events/stream");
    expect(streamUrl.searchParams.get("clientId")).toBe("client-uuid");
    expect(streamUrl.searchParams.get("replay")).toBe("20");
    expect(states).toEqual(["closed", "connecting"]);

    source.onopen?.();
    expect(states.at(-1)).toBe("open");

    source.emit("stream-ready", {
      leaseId: "lease-1",
      clientId: "client-1",
      gatewayNodeId: "node-1",
    });
    expect(statuses.at(-1)).toMatchObject({
      state: "open",
      leaseId: "lease-1",
      clientId: "client-1",
      gatewayNodeId: "node-1",
    });

    source.onmessage?.({
      data: JSON.stringify({
        eventId: "event-1",
        sequence: 7,
        eventType: "workspace.updated",
        source: "gateway",
        timestamp: "2026-01-01T12:01:00.000Z",
      }),
    });
    source.onmessage?.({ data: "{bad json" });
    expect(events).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(window.localStorage.getItem("goatcitadel.events.cursor.v1")).toBe("7");

    source.emit("replay-gap", { oldestCursor: 10 });
    expect(window.localStorage.getItem("goatcitadel.events.cursor.v1")).toBeNull();
    expect(events.at(-1)).toMatchObject({
      eventType: "system",
      source: "events",
      payload: { kind: "replay_gap", oldestCursor: 10 },
    });

    source.onerror?.();
    expect(source.close).toHaveBeenCalled();
    expect(states.slice(-2)).toEqual(["error", "retrying"]);

    await vi.advanceTimersByTimeAsync(1000);
    await waitForEventSourceCount(2);
    // The rejected cursor must not be sent again, or the gap would repeat forever.
    const reconnectUrl = new URL(FakeEventSource.instances[1]!.url);
    expect(reconnectUrl.searchParams.has("afterCursor")).toBe(false);
    expect(reconnectUrl.searchParams.get("replay")).toBe("20");
    expect(states.at(-1)).toBe("connecting");
    const stateCountAfterReconnect = states.length;
    const eventCountAfterReconnect = events.length;
    source.onopen?.();
    source.onmessage?.({
      data: JSON.stringify({
        eventId: "stale",
        eventType: "stale",
        source: "gateway",
        timestamp: "2026-01-01T12:02:00.000Z",
      }),
    });
    source.emit("replay-gap", { oldestCursor: 99 });
    source.emit("stream-ready", { leaseId: "stale-lease" });
    source.onerror?.();
    expect(states).toHaveLength(stateCountAfterReconnect);
    expect(events).toHaveLength(eventCountAfterReconnect);

    cleanup();
    expect(FakeEventSource.instances.at(-1)?.close).toHaveBeenCalled();
  });

  it("keeps backing off when the gateway accepts the stream and then drops it", async () => {
    const cleanup = connectEventStream(() => undefined);
    await waitForEventSourceCount(1);

    // Accept then drop, three times: delays must grow 1s, 2s, 4s instead of resetting to 1s on open.
    for (const [index, delayMs] of [1000, 2000, 4000].entries()) {
      const source = FakeEventSource.instances[index]!;
      source.onopen?.();
      source.onerror?.();
      await vi.advanceTimersByTimeAsync(delayMs - 1);
      await flushAsync();
      expect(FakeEventSource.instances).toHaveLength(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      await waitForEventSourceCount(index + 2);
    }

    cleanup();
  });

  it("resets backoff after stream-ready or a stable open period", async () => {
    const cleanup = connectEventStream(() => undefined);
    await waitForEventSourceCount(1);

    FakeEventSource.instances[0]!.onerror?.();
    await vi.advanceTimersByTimeAsync(1000);
    await waitForEventSourceCount(2);
    FakeEventSource.instances[1]!.onerror?.();
    await vi.advanceTimersByTimeAsync(2000);
    await waitForEventSourceCount(3);

    // Stable open: the next failure retries at the base delay again.
    FakeEventSource.instances[2]!.onopen?.();
    await vi.advanceTimersByTimeAsync(STREAM_STABLE_OPEN_MS);
    FakeEventSource.instances[2]!.onerror?.();
    await vi.advanceTimersByTimeAsync(1000);
    await waitForEventSourceCount(4);

    // stream-ready resets immediately.
    FakeEventSource.instances[3]!.onopen?.();
    FakeEventSource.instances[3]!.emit("stream-ready", { leaseId: "lease" });
    FakeEventSource.instances[3]!.onerror?.();
    await vi.advanceTimersByTimeAsync(1000);
    await waitForEventSourceCount(5);

    cleanup();
  });

  it("tells subscribers the retry count was cleared after a stable open", async () => {
    const statuses: Array<{ reconnectAttempts: number }> = [];
    const cleanup = connectEventStream(
      () => undefined,
      undefined,
      (status) => statuses.push({ reconnectAttempts: status.reconnectAttempts }),
    );
    await waitForEventSourceCount(1);
    FakeEventSource.instances[0]!.onerror?.();
    await vi.advanceTimersByTimeAsync(1000);
    await waitForEventSourceCount(2);
    expect(statuses.at(-1)?.reconnectAttempts).toBe(1);

    FakeEventSource.instances[1]!.onopen?.();
    await vi.advanceTimersByTimeAsync(STREAM_STABLE_OPEN_MS);
    expect(statuses.at(-1)?.reconnectAttempts).toBe(0);

    cleanup();
  });

  it("reuses stored client ids and cursors when building stream URLs", async () => {
    window.localStorage.setItem("goatcitadel.events.client.v1", "client-existing");
    window.localStorage.setItem("goatcitadel.events.cursor.v1", "9");

    const cleanup = connectEventStream(() => undefined);
    await waitForEventSourceCount(1);

    const streamUrl = new URL(FakeEventSource.instances[0]!.url);
    expect(streamUrl.searchParams.get("clientId")).toBe("client-existing");
    expect(streamUrl.searchParams.get("afterCursor")).toBe("9");
    expect(streamUrl.searchParams.has("replay")).toBe(false);

    cleanup();
  });

  it("keeps delivering to later subscribers when one throws, for events and replay gaps", async () => {
    const received: string[] = [];
    const cleanups = [
      connectEventStream(() => {
        throw new Error("subscriber boom");
      }),
      connectEventStream((event) => received.push(event.eventType)),
    ];
    await waitForEventSourceCount(1);
    const source = FakeEventSource.instances[0]!;

    source.onmessage?.({
      data: JSON.stringify({
        eventId: "e1",
        eventType: "chat",
        source: "gateway",
        sequence: 5,
        timestamp: "t",
        payload: {},
      }),
    });
    expect(received).toEqual(["chat"]);

    source.emit("replay-gap", { oldestCursor: 10 });
    expect(received).toEqual(["chat", "system"]);

    for (const cleanup of cleanups) cleanup();
  });

  it("survives blocked localStorage with an in-memory client id and no cursor persistence", async () => {
    // Only the realtime keys are blocked; gateway auth storage is a separate owner.
    const storage = window.localStorage;
    const guard =
      <Args extends [string, ...string[]], Result>(original: (...args: Args) => Result) =>
      (...args: Args): Result => {
        if (args[0].startsWith("goatcitadel.events.")) throw new Error("storage blocked");
        return original.apply(storage, args);
      };
    Object.assign(storage, {
      getItem: guard(storage.getItem),
      setItem: guard(storage.setItem),
      removeItem: guard(storage.removeItem),
    });

    const cleanup = connectEventStream(() => undefined);
    await waitForEventSourceCount(1);
    const source = FakeEventSource.instances[0]!;
    const url = new URL(source.url);
    expect(url.searchParams.get("clientId")).toBe("client-uuid");
    expect(url.searchParams.has("afterCursor")).toBe(false);

    source.onmessage?.({
      data: JSON.stringify({
        eventId: "e1",
        eventType: "chat",
        source: "gateway",
        sequence: 7,
        timestamp: "t",
        payload: {},
      }),
    });
    await vi.advanceTimersByTimeAsync(5_000);
    source.emit("replay-gap", { oldestCursor: 10 });

    cleanup();
  });

  it("falls back to replay when stored cursors are invalid and ignores non-positive event cursors", async () => {
    window.localStorage.setItem("goatcitadel.events.client.v1", "client-existing");
    for (const invalidCursor of ["0", "-1", "abc"]) {
      FakeEventSource.instances = [];
      window.localStorage.setItem("goatcitadel.events.cursor.v1", invalidCursor);

      const cleanup = connectEventStream(() => undefined);
      await waitForEventSourceCount(1);

      const streamUrl = new URL(FakeEventSource.instances[0]!.url);
      expect(streamUrl.searchParams.get("clientId")).toBe("client-existing");
      expect(streamUrl.searchParams.get("replay")).toBe("20");
      expect(streamUrl.searchParams.has("afterCursor")).toBe(false);
      cleanup();
    }

    window.localStorage.removeItem("goatcitadel.events.cursor.v1");
    FakeEventSource.instances = [];
    const cleanup = connectEventStream(() => undefined);
    await waitForEventSourceCount(1);
    const source = FakeEventSource.instances[0]!;

    source.onmessage?.({
      data: JSON.stringify({
        eventId: "event-zero",
        sequence: 0,
        eventType: "workspace.updated",
        source: "gateway",
        timestamp: "2026-01-01T12:01:00.000Z",
      }),
    });
    expect(window.localStorage.getItem("goatcitadel.events.cursor.v1")).toBeNull();
    cleanup();
  });

  it("bridges stored auth for EventSource URLs and clears auth when the gateway says the bridge is not needed", async () => {
    window.sessionStorage.setItem(
      "goatcitadel.gateway.auth",
      JSON.stringify({ mode: "token", token: "token-1", tokenQueryParam: "access_token" }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: "SSE token bridge is not needed when auth mode is none" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    const cleanup = connectEventStream(() => undefined);
    await waitForEventSourceCount(1);

    expect(window.sessionStorage.getItem("goatcitadel.gateway.auth")).toBeNull();
    expect(new URL(FakeEventSource.instances[0]!.url).searchParams.has("sse_token")).toBe(false);

    cleanup();
  });

  it("treats the tokenless auth-none bridge reply like the legacy 400 and never appends sse_token", async () => {
    window.sessionStorage.setItem(
      "goatcitadel.gateway.auth",
      JSON.stringify({ mode: "token", token: "token-1", tokenQueryParam: "access_token" }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ success: true, data: { scope: "events:stream", authMode: "none" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    const cleanup = connectEventStream(() => undefined);
    await waitForEventSourceCount(1);

    expect(window.sessionStorage.getItem("goatcitadel.gateway.auth")).toBeNull();
    const streamUrl = new URL(FakeEventSource.instances[0]!.url);
    expect(streamUrl.searchParams.has("sse_token")).toBe(false);
    expect(streamUrl.search).not.toContain("undefined");

    cleanup();
  });

  it("appends successful SSE bridge tokens for basic auth streams", async () => {
    window.sessionStorage.setItem(
      "goatcitadel.gateway.auth",
      JSON.stringify({ mode: "basic", username: "operator", password: "secret", tokenQueryParam: "access_token" }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ success: true, data: { token: "sse-token", scope: "events:stream" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    const cleanup = connectEventStream(() => undefined);
    await waitForEventSourceCount(1);

    expect(new URL(FakeEventSource.instances[0]!.url).searchParams.get("sse_token")).toBe("sse-token");
    cleanup();
  });

  it("bridges token-only stored auth for EventSource URLs", async () => {
    window.sessionStorage.setItem(
      "goatcitadel.gateway.auth",
      JSON.stringify({ token: "token-only", tokenQueryParam: "access_token" }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ success: true, data: { token: "token-only-sse", scope: "events:stream" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    const cleanup = connectEventStream(() => undefined);
    await waitForEventSourceCount(1);

    expect(new URL(FakeEventSource.instances[0]!.url).searchParams.get("sse_token")).toBe("token-only-sse");
    cleanup();
  });

  it("ignores malformed stream-ready and replay-gap payloads without breaking subscribers", async () => {
    const events: unknown[] = [];
    const statuses: unknown[] = [];

    const cleanup = connectEventStream(
      (event) => events.push(event),
      undefined,
      (status) => statuses.push(status),
    );
    await waitForEventSourceCount(1);
    const source = FakeEventSource.instances[0]!;

    source.emit("stream-ready", "{bad json");
    source.emit("replay-gap", "{bad json");

    expect(events.at(-1)).toMatchObject({
      eventType: "system",
      payload: { kind: "replay_gap", error: "replay_gap" },
    });
    expect(statuses.at(-1)).toMatchObject({ state: "connecting" });

    cleanup();
  });

  it("normalizes payload-less frames and drops frames missing discriminant fields (MCSHARED-001)", async () => {
    const events: Array<{ eventType?: string; payload?: unknown }> = [];

    const cleanup = connectEventStream((event) => events.push(event as { eventType?: string; payload?: unknown }));
    await waitForEventSourceCount(1);
    const source = FakeEventSource.instances[0]!;

    // Valid frame without a `payload` field: must be forwarded with payload defaulted to {}.
    source.onmessage?.({
      data: JSON.stringify({
        eventId: "evt-no-payload",
        sequence: 3,
        eventType: "workspace.updated",
        source: "gateway",
        timestamp: "2026-01-01T12:01:00.000Z",
      }),
    });
    // Malformed frame missing eventType/source: must be dropped, not forwarded, and must not throw.
    expect(() => source.onmessage?.({ data: JSON.stringify({ eventId: "evt-bad", sequence: 4 }) })).not.toThrow();
    // A subsequent valid frame must still be processed after the dropped one.
    source.onmessage?.({
      data: JSON.stringify({
        eventId: "evt-after",
        sequence: 5,
        eventType: "task.updated",
        source: "gateway",
        timestamp: "2026-01-01T12:02:00.000Z",
        payload: { kind: "task" },
      }),
    });

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ eventType: "workspace.updated", payload: {} });
    expect(events[1]).toMatchObject({ eventType: "task.updated", payload: { kind: "task" } });

    cleanup();
  });

  it("stays inert when the browser window is unavailable", async () => {
    vi.stubGlobal("window", undefined);
    const states: string[] = [];

    const cleanup = connectEventStream(
      () => undefined,
      (state) => states.push(state),
    );
    await flushAsync();

    expect(states).toEqual(["closed"]);
    expect(FakeEventSource.instances).toHaveLength(0);
    cleanup();
  });

  it("reports connection errors when EventSource URL creation fails", async () => {
    window.sessionStorage.setItem(
      "goatcitadel.gateway.auth",
      JSON.stringify({ mode: "token", token: "token-1", tokenQueryParam: "access_token" }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: "bridge failed" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    const states: string[] = [];

    const cleanup = connectEventStream(
      () => undefined,
      (state) => states.push(state),
    );
    await waitForStateSuffix(states, ["error", "retrying"]);

    expect(FakeEventSource.instances).toHaveLength(0);

    cleanup();
  });

  it("marks catch-up frames replayed until stream-ready", async () => {
    const received: Array<[number, boolean]> = [];
    const cleanup = connectEventStream((event, delivery) => {
      received.push([event.sequence ?? 0, delivery.replayed]);
    });
    await waitForEventSourceCount(1);
    const source = FakeEventSource.instances[0]!;
    source.onopen?.();
    const frame = (sequence: number) => ({
      eventId: `event-${sequence}`,
      sequence,
      eventType: "chat_thread_updated",
      source: "chat",
      timestamp: "2026-01-01T12:00:00.000Z",
      payload: {},
    });
    source.onmessage?.({ data: JSON.stringify(frame(1)) });
    source.emit("stream-ready", { leaseId: "lease-1" });
    source.onmessage?.({ data: JSON.stringify(frame(2)) });
    expect(received).toEqual([
      [1, true],
      [2, false],
    ]);
    cleanup();
  });

  it("treats an older stream without stream-ready as live after the fallback", async () => {
    const deliveries: boolean[] = [];
    const cleanup = connectEventStream((_event, delivery) => deliveries.push(delivery.replayed));
    await waitForEventSourceCount(1);
    const source = FakeEventSource.instances[0]!;
    source.onopen?.();
    await vi.advanceTimersByTimeAsync(STREAM_READY_FALLBACK_MS);
    source.onmessage?.({
      data: JSON.stringify({
        eventId: "event-live",
        sequence: 3,
        eventType: "chat_thread_updated",
        source: "chat",
        timestamp: "2026-01-01T12:00:00.000Z",
        payload: {},
      }),
    });
    expect(deliveries).toEqual([false]);
    cleanup();
  });
});
