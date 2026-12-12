import { describe, expect, it, vi } from "vitest";
import type { RealtimeEvent } from "@goatcitadel/contracts";
import { APPROVAL_OBSERVABILITY_REALTIME_ENVELOPE_KEY, RealtimeEventService } from "./realtime-event-service.js";

describe("RealtimeEventService", () => {
  it("preserves actual retention bounds from the canonical repository", async () => {
    const storage = fakeStorage();
    const bounds = { oldestSequence: 2, newestSequence: 3, lastPrunedSequence: 1 };
    storage.realtimeEvents.getSequenceBounds.mockReturnValue(bounds);
    const service = new RealtimeEventService({ storage, getGatewayNodeId: () => "node" });
    expect(await service.getRealtimeEventSequenceBounds()).toEqual(bounds);
  });

  it("publishes, emits, unsubscribes, and reads realtime events through storage", async () => {
    const storage = fakeStorage();
    const service = new RealtimeEventService({ storage, getGatewayNodeId: () => "node-1" });
    const listener = vi.fn();
    const unsubscribe = service.subscribeRealtime(listener);

    const event = await service.publishRealtime("heartbeat", "system", { ok: true });
    unsubscribe();
    await service.publishRealtime("heartbeat", "system", { ok: false });

    expect(event).toEqual({ sequence: 1, eventType: "heartbeat", source: "system" });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(event);
    expect(await service.listRealtimeEvents()).toEqual([{ sequence: 1 }]);
    expect(await service.listRealtimeEvents(5, "cursor-1")).toEqual([{ sequence: 1 }]);
    expect(await service.listRealtimeEvents(10, "30", "quiet")).toEqual([{ sequence: 1 }]);
    expect(await service.listRealtimeEventsAfterSequence(2)).toEqual([{ sequence: 3 }]);
    expect(await service.listRealtimeEventsAfterSequence(2, 7)).toEqual([{ sequence: 3 }]);
    expect(await service.getRealtimeEventSequenceBounds()).toEqual({ oldestSequence: 1, newestSequence: 3 });
    expect(storage.realtimeEvents.list).toHaveBeenNthCalledWith(1, 100, undefined, undefined);
    expect(storage.realtimeEvents.list).toHaveBeenNthCalledWith(2, 5, "cursor-1", undefined);
    expect(storage.realtimeEvents.list).toHaveBeenNthCalledWith(3, 10, "30", "quiet");
    expect(storage.realtimeEvents.listAfterSequence).toHaveBeenNthCalledWith(1, 2, 100);
    expect(storage.realtimeEvents.listAfterSequence).toHaveBeenNthCalledWith(2, 2, 7);
  });

  it("rejects invalid listeners before registering a deferred callback", async () => {
    const storage = fakeStorage();
    const service = new RealtimeEventService({ storage, getGatewayNodeId: () => "node-1" });

    expect(() => service.subscribeRealtime("not-a-listener" as never)).toThrow(TypeError);
    await expect(service.publishRealtime("heartbeat", "system", { ok: true })).resolves.toBeDefined();
  });

  it("isolates throwing live listeners after one idempotent retained append", async () => {
    const storage = fakeStorage();
    const retained = {
      eventId: "approval-observability:approval-1:resolve-realtime",
      sequence: 7,
      eventType: "approval_resolved",
      source: "approvals",
      timestamp: "2026-07-10T12:00:00.000Z",
      payload: { approvalId: "approval-1" },
    } as RealtimeEvent;
    storage.realtimeEvents.appendIdempotent
      .mockReturnValueOnce({ event: retained, inserted: true })
      .mockReturnValueOnce({ event: retained, inserted: false });
    const service = new RealtimeEventService({ storage, getGatewayNodeId: () => "node-1" });
    const healthyListener = vi.fn();
    service.subscribeRealtime(() => {
      throw new Error("listener failed");
    });
    service.subscribeRealtime(healthyListener);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const payload = {
      approvalId: "approval-1",
      [APPROVAL_OBSERVABILITY_REALTIME_ENVELOPE_KEY]: {
        deliveryId: retained.eventId,
        occurredAt: retained.timestamp,
        attribution: { actorId: "operator-original" },
      },
    };
    const options = {
      eventClass: "domain_fact" as const,
      eventAuthority: "retained_stream" as const,
      links: { approvalId: "approval-1" },
    };

    await expect(service.publishRealtime("approval_resolved", "approvals", payload, options)).resolves.toBe(retained);
    await expect(service.publishRealtime("approval_resolved", "approvals", payload, options)).resolves.toBe(retained);

    expect(storage.realtimeEvents.appendIdempotent).toHaveBeenCalledTimes(2);
    expect(healthyListener).toHaveBeenCalledOnce();
    expect(healthyListener).toHaveBeenCalledWith(retained);
    expect(warn).toHaveBeenCalledOnce();
    expect(storage.realtimeEvents.appendIdempotent).toHaveBeenCalledWith(
      "approval_resolved",
      "approvals",
      { approvalId: "approval-1" },
      options,
      {
        deliveryId: retained.eventId,
        occurredAt: retained.timestamp,
        attribution: { actorId: "operator-original" },
      },
    );
    warn.mockRestore();
  });

  it("rejects a malformed reserved observability envelope before non-idempotent persistence", async () => {
    const storage = fakeStorage();
    const service = new RealtimeEventService({ storage, getGatewayNodeId: () => "node-1" });

    await expect(
      service.publishRealtime(
        "approval_resolved",
        "approvals",
        {
          approvalId: "approval-1",
          [APPROVAL_OBSERVABILITY_REALTIME_ENVELOPE_KEY]: {
            deliveryId: "approval-observability:approval-1:resolve-realtime",
            occurredAt: "not-a-timestamp",
          },
        },
        {
          eventClass: "domain_fact",
          eventAuthority: "retained_stream",
          links: { approvalId: "approval-1" },
        },
      ),
    ).rejects.toThrow(/invalid approval observability realtime envelope/i);
    expect(storage.realtimeEvents.append).not.toHaveBeenCalled();
    expect(storage.realtimeEvents.appendIdempotent).not.toHaveBeenCalled();
  });

  it("projects new and legacy realtime payloads without mutating caller or storage truth", async () => {
    const rawPayload = {
      webhookUrl: "https://hooks.example.test/services/team/realtime-secret",
      authorization: "Bearer short",
      DATABASE_PASSWORD: "hunter2",
      tokenId: "realtime-token-id",
      tokenBudget: 128,
    };
    const legacyEvent = {
      eventId: "event-legacy-1",
      sequence: 7,
      eventType: "legacy_event",
      source: "legacy",
      timestamp: "2026-07-09T12:00:00.000Z",
      payload: rawPayload,
    } as RealtimeEvent;
    const storage = fakeStorage();
    storage.realtimeEvents.append.mockImplementation((_eventType, _source, payload) => ({
      ...legacyEvent,
      payload,
    }));
    storage.realtimeEvents.list.mockReturnValue([legacyEvent] as never);
    storage.realtimeEvents.listAfterSequence.mockReturnValue([legacyEvent] as never);
    const service = new RealtimeEventService({ storage, getGatewayNodeId: () => "node-1" });

    const published = await service.publishRealtime("legacy_event", "legacy", rawPayload);
    const listed = await service.listRealtimeEvents();
    const after = await service.listRealtimeEventsAfterSequence(0);

    for (const event of [published, listed[0], after[0]]) {
      expect(event?.payload).toEqual({
        webhookUrl: "[REDACTED]",
        authorization: "[REDACTED]",
        DATABASE_PASSWORD: "[REDACTED]",
        tokenId: "realtime-token-id",
        tokenBudget: 128,
      });
    }
    expect(storage.realtimeEvents.append).toHaveBeenCalledWith(
      "legacy_event",
      "legacy",
      expect.objectContaining({ webhookUrl: "[REDACTED]", authorization: "[REDACTED]" }),
      undefined,
    );
    expect(rawPayload.webhookUrl).toContain("realtime-secret");
    expect(rawPayload.authorization).toBe("Bearer short");
    expect(legacyEvent.payload).toBe(rawPayload);
  });

  it("requires explicit metadata for protected realtime events", async () => {
    const storage = fakeStorage();
    const service = new RealtimeEventService({ storage, getGatewayNodeId: () => "node-1" });

    await expect(service.publishRealtime("approval_created", "approvals", {})).rejects.toThrow(
      "Explicit realtime metadata is required",
    );
    await expect(
      service.publishRealtime("approval_resolved", "approvals", {}, { eventClass: "approval" } as never),
    ).rejects.toThrow("Explicit realtime metadata is required");
    await expect(
      service.publishRealtime("task_updated", "tasks", {}, {
        eventClass: "task",
        eventAuthority: "gateway",
        links: { taskId: "   " },
      } as never),
    ).rejects.toThrow("Explicit realtime metadata is required");
    await expect(service.publishRealtime("progress", "orchestration", {})).rejects.toThrow(
      "Explicit realtime metadata is required",
    );

    await service.publishRealtime(
      "approval_resolved",
      "approvals",
      { ok: true },
      {
        eventClass: "approval",
        eventAuthority: "gateway",
        links: { approvalId: "approval-1" },
        correlationId: "corr-1",
      },
    );
    await service.publishRealtime(
      "orchestration_event",
      "workflow",
      { ok: true },
      {
        eventClass: "orchestration",
        eventAuthority: "gateway",
        links: { runId: "run-1" },
      },
    );

    expect(storage.realtimeEvents.append).toHaveBeenCalledWith(
      "approval_resolved",
      "approvals",
      { ok: true },
      {
        eventClass: "approval",
        eventAuthority: "gateway",
        links: { approvalId: "approval-1" },
        correlationId: "corr-1",
      },
    );
  });

  it("manages realtime stream leases with gateway node identity", () => {
    const storage = fakeStorage();
    const service = new RealtimeEventService({ storage, getGatewayNodeId: () => "node-2" });

    expect(
      service.openRealtimeStreamLease({
        streamName: "events",
        clientId: "client-1",
        requestedCursor: 12,
        connectedAt: "2026-05-14T00:00:00.000Z",
      }),
    ).toEqual({ leaseId: "lease-1" });
    expect(service.touchRealtimeStreamLease({ leaseId: "lease-1", lastSentSequence: 13 })).toEqual({
      leaseId: "lease-1",
      touched: true,
    });
    expect(service.closeRealtimeStreamLease({ leaseId: "lease-1", closeReason: "done" })).toEqual({
      leaseId: "lease-1",
      closed: true,
    });

    expect(storage.realtimeStreamLeases.open).toHaveBeenCalledWith({
      streamName: "events",
      clientId: "client-1",
      gatewayNodeId: "node-2",
      requestedCursor: 12,
      openedAt: "2026-05-14T00:00:00.000Z",
    });
    expect(storage.realtimeStreamLeases.touch).toHaveBeenCalledWith({ leaseId: "lease-1", lastSentSequence: 13 });
    expect(storage.realtimeStreamLeases.close).toHaveBeenCalledWith({ leaseId: "lease-1", closeReason: "done" });
  });
});

function fakeStorage() {
  const append = vi.fn((eventType: string, source: string) => ({ sequence: 1, eventType, source }) as RealtimeEvent);
  return {
    realtimeEvents: {
      append,
      appendIdempotent: vi.fn(),
      list: vi.fn(() => [{ sequence: 1 }] as never),
      listAfterSequence: vi.fn(() => [{ sequence: 3 }] as never),
      getSequenceBounds: vi.fn(() => ({ oldestSequence: 1, newestSequence: 3 })),
    },
    realtimeStreamLeases: {
      open: vi.fn(() => ({ leaseId: "lease-1" }) as never),
      touch: vi.fn(() => ({ leaseId: "lease-1", touched: true }) as never),
      close: vi.fn(() => ({ leaseId: "lease-1", closed: true }) as never),
    },
  };
}
