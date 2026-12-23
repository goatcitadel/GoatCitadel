import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import type { RealtimeEvent } from "@goatcitadel/contracts";
import { withRouteAccess } from "./route-access.js";
import { writeSseChunk, writeSsePayload } from "./sse-writer.js";

const listQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(500).default(100),
  cursor: z.string().optional(),
  workspaceId: z.string().trim().min(1).optional(),
});

const streamQuerySchema = z.object({
  replay: z.coerce.number().int().nonnegative().max(500).default(50),
  afterCursor: z.string().optional(),
  clientId: z.string().trim().min(1).max(128).optional(),
});

const STREAM_REPLAY_LIMIT = 500;
// Live deliveries record the lease cursor at most this often instead of once
// per event, so a busy stream does not do a storage write for every event.
export const LEASE_TOUCH_INTERVAL_MS = 1000;
const DEFAULT_MAX_SSE_CONNECTIONS_PER_IP = 25;
const SEQUENCE_CURSOR_PATTERN = /^\d+$/;

export const eventsRoutes: FastifyPluginAsync = async (fastify) => {
  const activeSseConnectionsByIp = new Map<string, number>();
  const maxSseConnectionsPerIp = resolveMaxSseConnectionsPerIp();

  fastify.get("/api/v1/events", withRouteAccess(fastify, "authenticated-read"), async (request, reply) => {
    const parsed = listQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }

    const requestedSequenceCursor = parseSequenceCursor(parsed.data.cursor);
    const readSequenceBounds = () => fastify.services.realtimeEvents.getRealtimeEventSequenceBounds();
    const bounds = await readSequenceBounds();
    const sendRetentionGap = (observed: typeof bounds) => {
      return reply.code(409).send({
        error: "replay_gap",
        requestedCursor: String(requestedSequenceCursor),
        oldestCursor: observed.oldestSequence !== undefined ? String(observed.oldestSequence) : undefined,
        newestCursor: observed.newestSequence !== undefined ? String(observed.newestSequence) : undefined,
        lastPrunedCursor: observed.lastPrunedSequence !== undefined ? String(observed.lastPrunedSequence) : undefined,
      });
    };
    const isBackwardCursorBehindRetention = (observed: typeof bounds) => {
      // A REST cursor requests older rows. Preserve the retained oldest-row
      // boundary and use the deletion marker when no rows remain.
      const floor = observed.oldestSequence ?? observed.lastPrunedSequence;
      return requestedSequenceCursor !== undefined && floor !== undefined && requestedSequenceCursor < floor;
    };
    if (isBackwardCursorBehindRetention(bounds)) return sendRetentionGap(bounds);

    const { limit, cursor, workspaceId } = parsed.data;
    const items = await fastify.services.realtimeEvents.listRealtimeEvents(limit, cursor, workspaceId);
    if (requestedSequenceCursor !== undefined) {
      const refreshedBounds = await readSequenceBounds();
      if (isBackwardCursorBehindRetention(refreshedBounds)) return sendRetentionGap(refreshedBounds);
    }
    const last = items[items.length - 1];
    const nextCursor = items.length === parsed.data.limit && last ? String(last.sequence) : undefined;
    return reply.send({ items, nextCursor });
  });

  fastify.get("/api/v1/events/stream", withRouteAccess(fastify, "sse-read"), async (request, reply) => {
    const parsed = streamQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }

    const connectionKey = normalizeSseConnectionKey(request.ip);
    const activeConnections = activeSseConnectionsByIp.get(connectionKey) ?? 0;
    if (activeConnections >= maxSseConnectionsPerIp) {
      return reply.code(429).send({
        error: "Too many active realtime streams for this client.",
        code: "SSE_CONNECTION_LIMIT",
        limit: maxSseConnectionsPerIp,
      });
    }
    activeSseConnectionsByIp.set(connectionKey, activeConnections + 1);
    let connectionReleased = false;
    const releaseConnection = () => {
      if (connectionReleased) {
        return;
      }
      connectionReleased = true;
      const current = activeSseConnectionsByIp.get(connectionKey) ?? 0;
      if (current <= 1) {
        activeSseConnectionsByIp.delete(connectionKey);
        return;
      }
      activeSseConnectionsByIp.set(connectionKey, current - 1);
    };

    const raw = reply.raw;
    const controller = new AbortController();
    const corsOrigin = reply.getHeader("Access-Control-Allow-Origin");
    const corsCredentials = reply.getHeader("Access-Control-Allow-Credentials");
    const corsVary = reply.getHeader("Vary");

    // From this point onward the route owns the raw response. Mark it hijacked
    // before writing headers so a later async replay/storage failure cannot make
    // Fastify attempt a second response and crash with ERR_HTTP_HEADERS_SENT.
    reply.hijack();
    raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      ...(typeof corsOrigin === "string" ? { "Access-Control-Allow-Origin": corsOrigin } : {}),
      ...(typeof corsCredentials === "string" ? { "Access-Control-Allow-Credentials": corsCredentials } : {}),
      ...(typeof corsVary === "string" ? { Vary: corsVary } : {}),
    });
    raw.flushHeaders?.();
    await writeSseChunk(raw, ": connected\n\n", controller.signal);

    const send = (payload: unknown, eventId?: number) => {
      return writeSsePayload(raw, payload, {
        eventId: typeof eventId === "number" && Number.isFinite(eventId) ? eventId : undefined,
        signal: controller.signal,
      });
    };

    const sendNamedEvent = (eventName: string, payload: unknown) => {
      return writeSsePayload(raw, payload, { eventName, signal: controller.signal });
    };

    const requestedCursor =
      parseSequenceCursor(parsed.data.afterCursor) ??
      parseSequenceCursor(readLastEventId(request.headers["last-event-id"]));
    const clientId = parsed.data.clientId?.trim() || randomUUID();
    // A failed lease open must release the per-IP slot that was incremented
    // above. The route already owns the raw response, so end it before letting
    // Fastify record the rejected handler promise.
    let lease: Awaited<ReturnType<typeof fastify.services.realtimeEvents.openRealtimeStreamLease>>;
    try {
      lease = await fastify.services.realtimeEvents.openRealtimeStreamLease({
        streamName: "events",
        clientId,
        requestedCursor,
        connectedAt: new Date().toISOString(),
      });
    } catch (error) {
      releaseConnection();
      controller.abort(new Error("stream_lease_open_error"));
      raw.end();
      throw error;
    }
    let closed = false;
    let writeChain = Promise.resolve();
    let unsubscribe: () => void = () => undefined;
    // Declared up-front (and cleared in cleanup) because cleanup() can run
    // before the keep-alive interval is created — e.g. a replay-gap early return
    // or a disconnect during replay. Assigned after the replay buffer is flushed.
    let keepAlive: ReturnType<typeof setInterval> | undefined = undefined;
    // The newest delivered cursor not yet written to the lease, and the timer
    // that writes it. Both are cleared on cleanup, which writes any pending
    // cursor before closing the lease.
    let pendingLeaseTouch: { lastSentSequence: number; lastEventAt: string } | undefined;
    let leaseTouchTimer: ReturnType<typeof setTimeout> | undefined;
    const flushLeaseTouch = async () => {
      if (leaseTouchTimer !== undefined) {
        clearTimeout(leaseTouchTimer);
        leaseTouchTimer = undefined;
      }
      const pending = pendingLeaseTouch;
      pendingLeaseTouch = undefined;
      if (pending) {
        await fastify.services.realtimeEvents.touchRealtimeStreamLease({ leaseId: lease.leaseId, ...pending });
      }
    };
    const recordDeliveredForLease = (event: RealtimeEvent) => {
      if (closed) {
        return;
      }
      pendingLeaseTouch = { lastSentSequence: event.sequence, lastEventAt: event.timestamp };
      if (leaseTouchTimer !== undefined) {
        return;
      }
      leaseTouchTimer = setTimeout(() => {
        leaseTouchTimer = undefined;
        flushLeaseTouch().catch(() => cleanup("stream_lease_touch_error"));
      }, LEASE_TOUCH_INTERVAL_MS);
      leaseTouchTimer.unref?.();
    };
    function cleanup(closeReason = "client_disconnect") {
      if (closed) {
        return;
      }
      closed = true;
      controller.abort(new Error(closeReason));
      if (keepAlive !== undefined) {
        clearInterval(keepAlive);
      }
      unsubscribe();
      const closeLease = () =>
        fastify.services.realtimeEvents.closeRealtimeStreamLease({
          leaseId: lease.leaseId,
          closeReason,
        });
      if (pendingLeaseTouch === undefined && leaseTouchTimer === undefined) {
        void Promise.resolve(closeLease()).catch(() => undefined);
      } else {
        // Write the last delivered cursor before the lease is closed.
        void flushLeaseTouch()
          .catch(() => undefined)
          .then(closeLease)
          .catch(() => undefined);
      }
      releaseConnection();
      try {
        raw.end();
      } catch {
        // ignore
      }
    }

    // Attach the live subscription BEFORE taking the replay snapshot so events
    // published in the gap between snapshot and subscribe are not lost. Live
    // events are buffered in memory until the replay snapshot has been flushed,
    // then drained (deduplicated against the snapshot by monotonic sequence) and
    // finally delivered directly. See INFRA-003.
    let replayFlushed = false;
    let lastDeliveredSequence = requestedCursor;
    // Bound the pre-flush live buffer so one stalled replay flush (slow client)
    // cannot grow gateway memory without limit.
    const MAX_LIVE_BUFFER_EVENTS = 2000;
    const liveBuffer: RealtimeEvent[] = [];
    const deliverLiveEvent = (event: RealtimeEvent) => {
      writeChain = writeChain
        .then(async () => {
          if (closed) {
            return;
          }
          // Drop events already covered by the replay snapshot or an earlier
          // delivery so nothing is forwarded twice.
          if (lastDeliveredSequence !== undefined && event.sequence <= lastDeliveredSequence) {
            return;
          }
          const wrote = await send(event, event.sequence);
          if (!wrote) {
            cleanup("stream_write_error");
            return;
          }
          lastDeliveredSequence = event.sequence;
          recordDeliveredForLease(event);
        })
        .catch(() => cleanup("stream_write_error"));
    };
    unsubscribe = fastify.services.realtimeEvents.subscribeRealtime(
      (event: RealtimeEvent) => {
        if (replayFlushed) {
          deliverLiveEvent(event);
          return;
        }
        liveBuffer.push(event);
        if (liveBuffer.length > MAX_LIVE_BUFFER_EVENTS) {
          // Replay flush is stalling; tear down rather than buffer unbounded. The
          // client reconnects and replays from its cursor (a sequence gap it already
          // detects and recovers from), instead of one stuck stream leaking memory.
          cleanup("stream_replay_buffer_overflow");
        }
      },
      { includeApprovalActionTokens: canReceiveApprovalActionTokens(request) },
    );

    raw.on("close", () => cleanup("client_disconnect"));
    request.raw.on("aborted", () => cleanup("client_aborted"));

    const readSequenceBounds = () => fastify.services.realtimeEvents.getRealtimeEventSequenceBounds();
    let bounds: Awaited<ReturnType<typeof readSequenceBounds>>;
    try {
      bounds = await readSequenceBounds();
    } catch (error) {
      cleanup("stream_replay_error");
      throw error;
    }
    const sendRetentionGap = async (observed: typeof bounds) => {
      await sendNamedEvent("replay-gap", {
        error: "replay_gap",
        requestedCursor,
        oldestCursor: observed.oldestSequence,
        newestCursor: observed.newestSequence,
        lastPrunedCursor: observed.lastPrunedSequence,
      });
      cleanup("replay_gap");
    };
    if (requestedCursor !== undefined && isCursorBehindRetention(requestedCursor, bounds)) {
      await sendRetentionGap(bounds);
      return;
    }

    if (requestedCursor !== undefined && isCursorAheadOfStore(requestedCursor, bounds)) {
      // Every live event would look already delivered, so the stream would report ready and stay silent.
      // The gap tells the client to drop its cursor and reconnect.
      await sendNamedEvent("replay-gap", {
        error: "replay_gap",
        reason: "cursor_ahead_of_store",
        requestedCursor,
        oldestCursor: bounds.oldestSequence,
        newestCursor: bounds.newestSequence,
      });
      cleanup("replay_gap");
      return;
    }

    let replay: RealtimeEvent[];
    try {
      replay =
        requestedCursor !== undefined
          ? await fastify.services.realtimeEvents.listRealtimeEventsAfterSequence(requestedCursor, STREAM_REPLAY_LIMIT)
          : (await fastify.services.realtimeEvents.listRealtimeEvents(parsed.data.replay)).reverse();
      if (requestedCursor !== undefined) {
        // Pruning can advance after the first bounds read but before replay.
        // Validate the cursor again before emitting a possibly incomplete window.
        const refreshedBounds = await readSequenceBounds();
        if (isCursorBehindRetention(requestedCursor, refreshedBounds)) {
          await sendRetentionGap(refreshedBounds);
          return;
        }
      }
    } catch (error) {
      cleanup("stream_replay_error");
      throw error;
    }
    const latestReplayEvent = replay[replay.length - 1];
    if (
      requestedCursor !== undefined &&
      bounds.newestSequence !== undefined &&
      (latestReplayEvent?.sequence ?? requestedCursor) < bounds.newestSequence
    ) {
      await sendNamedEvent("replay-gap", {
        error: "replay_gap",
        reason: "replay_window_truncated",
        requestedCursor,
        oldestCursor: bounds.oldestSequence,
        lastReplayCursor: latestReplayEvent?.sequence,
        newestCursor: bounds.newestSequence,
        replayLimit: STREAM_REPLAY_LIMIT,
      });
      cleanup("replay_gap");
      return;
    }
    // Prefer a live-buffered copy when the same event also appears in the
    // retained snapshot. Most payloads are identical, but narrowly authorized
    // transient approval capabilities exist only on the live copy by design.
    const bufferedReplayEvents = new Map<number, RealtimeEvent>(liveBuffer.map((event) => [event.sequence, event]));
    const replayForDelivery = replay.map((event) => bufferedReplayEvents.get(event.sequence) ?? event);
    for (const event of replayForDelivery) {
      await send(event, event.sequence);
    }
    const latestDeliveredReplayEvent = replayForDelivery[replayForDelivery.length - 1];
    if (latestDeliveredReplayEvent !== undefined) {
      lastDeliveredSequence = latestDeliveredReplayEvent.sequence;
    }

    // Flush events that arrived while the snapshot was being read/written.
    // Drain in a loop because additional events may be buffered while we await
    // each write. Dedup by monotonic sequence so events already covered by the
    // snapshot (or earlier flushed entries) are not sent twice, and preserve
    // ascending order. Once the buffer is empty we switch to direct delivery;
    // the listener guard means no event can slip in between the final drain and
    // the flag flip.
    let flushIndex = 0;
    let flushedEventCount = 0;
    let lastFlushedEvent: RealtimeEvent | undefined;
    while (!closed && flushIndex < liveBuffer.length) {
      const event = liveBuffer[flushIndex];
      flushIndex += 1;
      if (!event) {
        continue;
      }
      if (lastDeliveredSequence !== undefined && event.sequence <= lastDeliveredSequence) {
        continue;
      }
      const wrote = await send(event, event.sequence);
      if (!wrote) {
        cleanup("stream_write_error");
        return;
      }
      lastDeliveredSequence = event.sequence;
      flushedEventCount += 1;
      lastFlushedEvent = event;
    }
    replayFlushed = true;

    if (closed) {
      return;
    }

    const lastSentEvent = lastFlushedEvent ?? latestDeliveredReplayEvent;
    try {
      await fastify.services.realtimeEvents.touchRealtimeStreamLease({
        leaseId: lease.leaseId,
        requestedCursor,
        lastSentSequence: lastSentEvent?.sequence,
        lastEventAt: lastSentEvent?.timestamp,
      });
    } catch (error) {
      cleanup("stream_lease_touch_error");
      throw error;
    }
    await sendNamedEvent("stream-ready", {
      leaseId: lease.leaseId,
      clientId: lease.clientId,
      gatewayNodeId: lease.gatewayNodeId,
      requestedCursor,
      replayedEventCount: replay.length + flushedEventCount,
      lastSentSequence: lastSentEvent?.sequence,
    });

    keepAlive = setInterval(() => {
      void writeSseChunk(raw, ": keep-alive\n\n", controller.signal)
        .then(async (wrote) => {
          if (!wrote) {
            cleanup("keepalive_write_error");
            return;
          }
          await fastify.services.realtimeEvents.touchRealtimeStreamLease({
            leaseId: lease.leaseId,
          });
        })
        .catch(() => cleanup("keepalive_write_error"));
    }, 25000);
  });
};

export function canReceiveApprovalActionTokens(request: {
  authActorSource?: string;
  headers: Record<string, unknown>;
  ip?: string;
  ips?: string[];
  raw: { socket: { remoteAddress?: string | null } };
}): boolean {
  if (["token", "basic", "loopback", "sse"].includes(request.authActorSource ?? "")) {
    return true;
  }
  if (request.authActorSource !== "none" && request.authActorSource !== undefined) {
    return false;
  }
  const proxyHopCount = Array.isArray(request.ips) ? request.ips.length : 0;
  if ("x-forwarded-for" in request.headers || "forwarded" in request.headers || proxyHopCount > 1) {
    return false;
  }
  const remoteAddress = request.raw.socket.remoteAddress ?? request.ip ?? "";
  const normalized = remoteAddress.replace("::ffff:", "").trim().toLowerCase();
  return normalized === "127.0.0.1" || normalized === "::1";
}

function parseSequenceCursor(cursor?: string): number | undefined {
  if (!cursor) {
    return undefined;
  }
  const trimmed = cursor.trim();
  if (!SEQUENCE_CURSOR_PATTERN.test(trimmed)) {
    return undefined;
  }
  const value = Number.parseInt(trimmed, 10);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function isCursorBehindRetention(
  cursor: number,
  bounds: { oldestSequence?: number; lastPrunedSequence?: number },
): boolean {
  // Prefer actual deletions. Allocator gaps are legitimate idempotency races;
  // legacy stores with no marker retain their conservative oldest-row check.
  const floor = bounds.lastPrunedSequence ?? bounds.oldestSequence;
  return floor !== undefined && cursor < floor;
}

/**
 * True when the cursor is higher than any sequence this store has handed out, which happens after restoring an
 * older database. Compares with the allocator, not the newest row, because pruning can empty the stream.
 */
function isCursorAheadOfStore(cursor: number, bounds: { lastAllocatedSequence?: number }): boolean {
  return bounds.lastAllocatedSequence !== undefined && cursor > bounds.lastAllocatedSequence;
}

function readLastEventId(value: string | string[] | undefined): string | undefined {
  if (!value || Array.isArray(value)) {
    return undefined;
  }
  return value;
}

function normalizeSseConnectionKey(ip: string): string {
  return ip.trim().toLowerCase().replace(/%.+$/, "");
}

function resolveMaxSseConnectionsPerIp(): number {
  const raw = process.env.GOATCITADEL_SSE_MAX_CONNECTIONS_PER_IP?.trim();
  if (!raw) {
    return DEFAULT_MAX_SSE_CONNECTIONS_PER_IP;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_SSE_CONNECTIONS_PER_IP;
}

export const __internal = {
  normalizeSseConnectionKey,
  resolveMaxSseConnectionsPerIp,
};
