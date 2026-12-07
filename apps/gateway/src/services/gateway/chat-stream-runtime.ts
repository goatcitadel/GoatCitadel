import { randomUUID } from "node:crypto";
import {
  isChatTurnTerminalStatus,
  type ChatStreamChunk,
  type ChatStreamChunkDraft,
  type ChatTurnTraceRecord,
} from "@goatcitadel/contracts";
import type { AsyncStorage as Storage } from "@goatcitadel/storage";
import { CHAT_TERMINAL_ADMISSION_RECOVERY_MESSAGE } from "../chat-turn-helpers.js";
import type { ActiveChatTurnStreamExecution, ChatTurnExecutionRegistry } from "../chat-turn-execution-registry.js";
import type { ChatTurnStreamRegistrationOptions } from "../chat-turn-runtime-collaborators.js";
import type { PersistableChatStreamChunk } from "../chat-turn-types.js";
import { projectChatStreamChunkForPublic } from "../chat-secret-projection.js";
import {
  CHAT_STREAM_SECRET_PROJECTION_VERSION,
  CHAT_STREAM_SECRET_PROJECTION_VERSION_FIELD,
  ChatStreamSecretProjector,
} from "../chat-stream-secret-projector.js";
import { toChatStreamChunk } from "./chat-stream-codecs.js";

const CHAT_STREAM_EVENT_POLL_INTERVAL_MS = 200;
/** Idle (no new events) polls back off up to this ceiling; a new event or signal resets to the base interval. */
const CHAT_STREAM_EVENT_IDLE_POLL_MAX_INTERVAL_MS = 2_000;

/** Per-live-tail reuse of the run lookup so an idle reader does not re-prepare and re-query every poll. */
export interface DurableTurnProbeCache {
  statement?: Awaited<ReturnType<Storage["gatewaySql"]["prepare"]>>;
  runId?: string;
}

/** Next idle poll delay: doubles from the base interval up to the idle ceiling. */
export function nextChatStreamIdlePollDelayMs(currentMs: number): number {
  return Math.min(
    Math.max(currentMs, CHAT_STREAM_EVENT_POLL_INTERVAL_MS) * 2,
    CHAT_STREAM_EVENT_IDLE_POLL_MAX_INTERVAL_MS,
  );
}
const CHAT_STREAM_EVENT_RETENTION_MS = 24 * 60 * 60 * 1000;

export interface GatewayChatStreamRuntimeHost {
  storage: Storage;
  chatTurnExecutionRegistry: ChatTurnExecutionRegistry;
  createHydratedChatTurnTrace(turnId: string, trace: ChatTurnTraceRecord): Promise<ChatTurnTraceRecord>;
  beforeDeliverTerminalChatStreamEvent?(input: { runId: string; sessionId: string; turnId: string }): Promise<boolean>;
  reportRetentionFailure?(): void;
  persistChatStreamChunk?(
    chunk: PersistableChatStreamChunk,
    runId?: string,
    streamRegistration?: ActiveChatTurnStreamExecution,
  ): Promise<ChatStreamChunk>;
  initialLastChatStreamPurgeAt?: number;
}

export class GatewayChatStreamRuntime {
  private lastChatStreamPurgeAt: number;
  private chatStreamEventWaiters?: Map<string, Set<() => void>>;
  private readonly secretProjector = new ChatStreamSecretProjector();

  public constructor(private readonly host: GatewayChatStreamRuntimeHost) {
    this.lastChatStreamPurgeAt = host.initialLastChatStreamPurgeAt ?? 0;
  }

  public setLastChatStreamPurgeAt(value: number): void {
    this.lastChatStreamPurgeAt = value;
  }

  public getLastChatStreamPurgeAt(): number {
    return this.lastChatStreamPurgeAt;
  }

  public async registerActiveChatTurnStream(
    sessionId: string,
    turnId: string,
    runId?: string,
    options?: ChatTurnStreamRegistrationOptions,
  ): Promise<ActiveChatTurnStreamExecution> {
    const latestSequence = await this.host.storage.chatStreamEvents.getLatestSequence(turnId);
    this.secretProjector.beginTurn(turnId, {
      suppressTextUntilTerminal: options?.continuation === true || latestSequence > 1,
    });
    return this.host.chatTurnExecutionRegistry.registerActiveStream(sessionId, turnId, latestSequence, runId, {
      onClose: () => this.secretProjector.resetTurn(turnId),
    });
  }

  public getActiveChatTurnStream(turnId: string): ActiveChatTurnStreamExecution | undefined {
    return this.host.chatTurnExecutionRegistry.getActiveStream(turnId);
  }

  public captureCancelledOutput(
    sessionId: string,
    turnId: string,
  ): { throughSequence: number; tail: string } | undefined {
    const active = this.getActiveChatTurnStream(turnId);
    if (!active?.isActive() || active.sessionId !== sessionId) return undefined;
    return {
      throughSequence: active.nextSequence - 1,
      tail: this.secretProjector.snapshotAssistantTail(sessionId, turnId),
    };
  }

  public completeActiveChatTurnStream(turnId: string, registrationId: string): boolean {
    return this.host.chatTurnExecutionRegistry.completeActiveStream(turnId, registrationId);
  }

  public closeActiveChatTurnStream(turnId: string, registrationId: string): boolean {
    if (!this.host.chatTurnExecutionRegistry.closeActiveStream(turnId, registrationId)) {
      return false;
    }
    this.secretProjector.resetTurn(turnId);
    return true;
  }

  public async persistChatStreamChunk(
    chunk: PersistableChatStreamChunk,
    runId?: string,
    streamRegistration?: ActiveChatTurnStreamExecution,
  ): Promise<ChatStreamChunk> {
    if (streamRegistration) {
      streamRegistration.requireActive(chunk.turnId);
    }
    const activeStream = streamRegistration ?? this.host.chatTurnExecutionRegistry.getActiveStream(chunk.turnId);
    let persisted: ChatStreamChunk | undefined;
    for (const projectedChunk of this.secretProjector.projectAll(chunk) as PersistableChatStreamChunk[]) {
      persisted = await this.persistProjectedChatStreamChunk(
        projectedChunk,
        runId,
        streamRegistration ?? (activeStream?.isActive() ? activeStream : undefined),
      );
    }
    if (!persisted) {
      throw new Error(`Secret projection produced no persisted chunk for chat turn ${chunk.turnId}.`);
    }
    return persisted;
  }

  private async persistProjectedChatStreamChunk(
    projectedChunk: PersistableChatStreamChunk,
    runId?: string,
    activeStream?: ActiveChatTurnStreamExecution,
  ): Promise<ChatStreamChunk> {
    const { chatStreamEvents } = this.host.storage;
    const eventId = randomUUID();
    const payload = { ...projectedChunk, eventId, ...(runId ? { runId } : {}) };
    const event = {
      eventId,
      sessionId: projectedChunk.sessionId,
      turnId: projectedChunk.turnId,
      runId,
      chunkType: projectedChunk.type,
      payload: {
        ...payload,
        [CHAT_STREAM_SECRET_PROJECTION_VERSION_FIELD]: CHAT_STREAM_SECRET_PROJECTION_VERSION,
      },
      createdAt: new Date().toISOString(),
    };
    let sequence: number;
    if (activeStream) {
      sequence = activeStream.claimNextSequence(projectedChunk.turnId);
      await chatStreamEvents.append({ ...event, sequence, payload: { ...event.payload, sequence } });
    } else {
      sequence = (await chatStreamEvents.appendNext(event)).sequence;
    }
    // Wake any live-tail reader immediately so it doesn't wait out the poll
    // interval before forwarding this chunk to the client (P0-#1).
    this.signalChatStreamEvent(projectedChunk.turnId);
    try {
      await this.purgeExpiredChatStreamEventsIfNeeded();
    } catch {
      try {
        this.host.reportRetentionFailure?.();
      } catch {
        // Diagnostics must not change the result of an already-persisted write.
      }
    }
    return { ...payload, sequence } as ChatStreamChunk;
  }

  public async purgeExpiredChatStreamEventsIfNeeded(): Promise<void> {
    const now = Date.now();
    if (now - this.lastChatStreamPurgeAt < 60_000) {
      return;
    }
    this.lastChatStreamPurgeAt = now;
    const cutoffIso = new Date(now - CHAT_STREAM_EVENT_RETENTION_MS).toISOString();
    // Use a savepoint when the append belongs to a larger storage transaction.
    const storage = this.host.storage;
    await storage.runImmediateTransaction(() => storage.chatStreamEvents.purgeBefore(cutoffIso));
  }

  public async *streamPersistedChatTurnEvents(
    sessionId: string,
    turnId: string,
    options?: {
      sinceEventId?: string;
      liveTail?: boolean;
      returnOnDurableInterrupt?: boolean;
      signal?: AbortSignal;
    },
  ): AsyncGenerator<ChatStreamChunk> {
    const storage = this.host.storage;
    let afterSequence = 0;
    if (options?.sinceEventId) {
      const priorEvent = await storage.chatStreamEvents.getByEventId(options.sinceEventId);
      if (priorEvent?.turnId === turnId) {
        const priorPayload = toChatStreamChunk(priorEvent.payload);
        // A client can receive the retained terminal id together with a
        // recovery notice while durable admission is still active. Re-evaluate
        // that exact persisted done event on reconnect so the barrier remains
        // authoritative and the canonical cursor stays resolvable.
        afterSequence = priorPayload?.type === "done" ? Math.max(0, priorEvent.sequence - 1) : priorEvent.sequence;
      } else {
        const terminalFallback = yield* this.streamTurnStateFallback(sessionId, turnId, options.sinceEventId);
        if (terminalFallback || !options?.liveTail) {
          return;
        }
      }
    }

    const durableProbe: DurableTurnProbeCache = {};
    let idlePollDelayMs = CHAT_STREAM_EVENT_POLL_INTERVAL_MS;
    let drainingAfterCompletion = false;
    while (true) {
      if (options?.signal?.aborted) {
        return;
      }
      const events = await storage.chatStreamEvents.listByTurn(turnId, afterSequence, 200);
      if (events.length > 0) {
        idlePollDelayMs = CHAT_STREAM_EVENT_POLL_INTERVAL_MS;
        for (const event of events) {
          afterSequence = event.sequence;
          const payload = toChatStreamChunk(event.payload);
          if (!payload) {
            continue;
          }
          if (payload.type === "done" && event.runId) {
            // A persisted terminal event is a delivery signal, not durable
            // completion authority. Let the canonical durable owner settle the
            // exact run/admission handoff before any live or reconnect reader
            // observes the stream as complete.
            const released = await this.host.beforeDeliverTerminalChatStreamEvent?.({
              runId: event.runId,
              sessionId,
              turnId,
            });
            if (released === false) {
              yield {
                type: "error",
                eventId: event.eventId,
                sequence: event.sequence,
                sessionId,
                turnId,
                error: CHAT_TERMINAL_ADMISSION_RECOVERY_MESSAGE,
              };
              return;
            }
          }
          if (
            (payload.type === "delta" || payload.type === "thinking_delta") &&
            !hasCurrentStreamSecretProjection(event.payload)
          ) {
            yield { ...payload, delta: "" };
          } else {
            yield projectChatStreamChunkForPublic(payload);
          }
          if (payload.type === "done") {
            return;
          }
        }
        continue;
      }

      if (!options?.liveTail || drainingAfterCompletion) {
        return;
      }
      const active = this.host.chatTurnExecutionRegistry.getActiveStream(turnId);
      const durablePending = options?.liveTail
        ? await this.isDurableTurnStillStreaming(
            turnId,
            { includeInterrupts: options.returnOnDurableInterrupt !== true },
            durableProbe,
          )
        : false;
      if ((!active || active.completed) && !durablePending) {
        // A terminal event can commit between the empty read and observing completion.
        drainingAfterCompletion = true;
        continue;
      }
      // Back off while nothing arrives (for example a run waiting on approval); a signalled
      // append wakes the wait immediately and the next batch of events resets the delay.
      const waitStartedAt = Date.now();
      await this.waitForChatStreamEvent(turnId, idlePollDelayMs, options?.signal);
      idlePollDelayMs =
        Date.now() - waitStartedAt < idlePollDelayMs
          ? CHAT_STREAM_EVENT_POLL_INTERVAL_MS
          : nextChatStreamIdlePollDelayMs(idlePollDelayMs);
    }
  }

  /**
   * In-process producers wake readers immediately. Timeout polling covers
   * cross-process writes and register-after-append races, with idle backoff
   * from 200 ms to a maximum polling interval of two seconds.
   */
  public signalChatStreamEvent(turnId: string): void {
    const waiters = this.chatStreamEventWaiters?.get(turnId);
    if (!waiters || waiters.size === 0) {
      return;
    }
    // Each notify() removes itself from the set, so iterate a snapshot.
    for (const notify of [...waiters]) {
      notify();
    }
  }

  public waitForChatStreamEvent(turnId: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.resolve();
    }
    if (!this.chatStreamEventWaiters) {
      this.chatStreamEventWaiters = new Map();
    }
    const waiters = this.chatStreamEventWaiters;
    return new Promise<void>((resolve) => {
      let settled = false;
      let registeredSet = waiters.get(turnId);
      if (!registeredSet) {
        registeredSet = new Set<() => void>();
        waiters.set(turnId, registeredSet);
      }
      const ownSet = registeredSet;
      const settle = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        ownSet.delete(notify);
        if (ownSet.size === 0 && waiters.get(turnId) === ownSet) {
          waiters.delete(turnId);
        }
        clearTimeout(timer);
        if (signal) {
          signal.removeEventListener("abort", settle);
        }
        resolve();
      };
      const notify = settle;
      const timer = setTimeout(settle, timeoutMs);
      ownSet.add(notify);
      if (signal) {
        signal.addEventListener("abort", settle, { once: true });
      }
    });
  }

  public async isDurableTurnStillStreaming(
    turnId: string,
    options?: { includeInterrupts?: boolean },
    probe?: DurableTurnProbeCache,
  ): Promise<boolean> {
    const storage = this.host.storage;
    let runId: string | null = probe?.runId ?? null;
    if (!runId) {
      const statement =
        probe?.statement ??
        (await storage.gatewaySql.prepare(
          `
      SELECT run_id
      FROM chat_stream_events
      WHERE turn_id = ?
      ORDER BY sequence DESC
      LIMIT 1
    `,
        ));
      if (probe) probe.statement = statement;
      const eventRow = await statement.get<{ run_id: string | null }>(turnId);
      runId = eventRow?.run_id ?? null;
      if (!runId) {
        try {
          runId = (await storage.chatTurnTraces.get(turnId)).durable?.runId ?? null;
        } catch {
          runId = null;
        }
      }
      // A turn's durable run never changes once known, so later polls skip both lookups.
      if (runId && probe) probe.runId = runId;
    }
    if (!runId) {
      return false;
    }
    try {
      const run = await storage.durableRuns.getRun(runId);
      if (run.status === "queued" || run.status === "running") {
        return true;
      }
      return options?.includeInterrupts !== false && (run.status === "waiting" || run.status === "paused");
    } catch {
      return false;
    }
  }

  public async *withEphemeralStreamEnvelope(
    source: AsyncGenerator<ChatStreamChunkDraft>,
    runId?: string,
  ): AsyncGenerator<ChatStreamChunk> {
    let sequence = 1;
    const secretProjector = new ChatStreamSecretProjector();
    const turnIds = new Set<string>();
    let sourceFailed = false;
    let sourceError: unknown;
    try {
      for await (const chunk of source) {
        if (typeof chunk.turnId === "string") {
          turnIds.add(chunk.turnId);
        }
        for (const projectedChunk of secretProjector.projectAll(chunk)) {
          yield {
            ...projectedChunk,
            eventId: randomUUID(),
            sequence,
            ...(runId ? { runId } : {}),
          } as ChatStreamChunk;
          sequence += 1;
        }
      }
    } catch (error) {
      sourceFailed = true;
      sourceError = error;
    }
    for (const turnId of turnIds) {
      for (const projectedChunk of secretProjector.flushTurn(turnId)) {
        yield {
          ...projectedChunk,
          eventId: randomUUID(),
          sequence,
          ...(runId ? { runId } : {}),
        } as ChatStreamChunk;
        sequence += 1;
      }
    }
    if (sourceFailed) {
      throw sourceError;
    }
  }

  public async *streamTurnStateFallback(
    sessionId: string,
    turnId: string,
    recoveryEventId?: string,
  ): AsyncGenerator<ChatStreamChunk, boolean> {
    const storage = this.host.storage;
    const trace = await storage.chatTurnTraces.get(turnId);
    if (trace.sessionId !== sessionId) {
      return true;
    }
    if (!isChatTurnTerminalStatus(trace.status) || this.getActiveChatTurnStream(turnId)?.isActive()) {
      // A live producer owns the sequence. Replay the retained stream from its
      // beginning and let the reader skip any sequences it already received.
      return false;
    }
    const hydratedTrace = await this.host.createHydratedChatTurnTrace(turnId, trace);
    const terminalRunId = hydratedTrace.durable?.runId;
    const assistantMessage = trace.assistantMessageId
      ? await storage.chatMessages.get(trace.assistantMessageId)
      : undefined;
    if (assistantMessage && terminalRunId) {
      const released = await this.host.beforeDeliverTerminalChatStreamEvent?.({
        runId: terminalRunId,
        sessionId,
        turnId,
      });
      if (released === false) {
        // Preserve the caller's existing cursor. Normal barrier recovery uses
        // the canonical persisted done id; legacy synthetic or stale cursors
        // remain on the gated fallback path until admission releases.
        yield {
          type: "error",
          eventId: recoveryEventId ?? "",
          sequence: await storage.chatStreamEvents.getLatestSequence(turnId),
          sessionId,
          turnId,
          error: CHAT_TERMINAL_ADMISSION_RECOVERY_MESSAGE,
        };
        return true;
      }
    }
    const chunks = await storage.runImmediateTransaction(async () => {
      // Concurrent reconnects serialize materialization on the canonical turn
      // row. Finish the batch before yielding so delivery never holds the lock.
      const current = await storage.chatTurnTraces.getForUpdate(turnId);
      if (current.sessionId !== sessionId) {
        return [];
      }
      if (
        current.status !== trace.status ||
        current.assistantMessageId !== trace.assistantMessageId ||
        current.durable?.runId !== trace.durable?.runId ||
        this.getActiveChatTurnStream(turnId)?.isActive()
      ) {
        return undefined;
      }
      // Reuse the retained terminal batch under the same lock used to append it.
      const latestSequence = await storage.chatStreamEvents.getLatestSequence(turnId);
      const batchSize = assistantMessage ? 3 : 1;
      const retained = await storage.chatStreamEvents.listByTurn(
        turnId,
        Math.max(0, latestSequence - batchSize),
        batchSize,
      );
      const [traceChunk, messageChunk, doneChunk] = retained.map((event) => toChatStreamChunk(event.payload));
      if (
        retained.length === batchSize &&
        retained.every((event) => event.sessionId === sessionId && event.runId === terminalRunId) &&
        traceChunk?.type === "trace_update" &&
        traceChunk.trace.status === current.status &&
        traceChunk.trace.assistantMessageId === current.assistantMessageId
      ) {
        if (!assistantMessage) {
          return [projectChatStreamChunkForPublic(traceChunk)];
        }
        if (
          messageChunk?.type === "message_done" &&
          messageChunk.messageId === assistantMessage.messageId &&
          doneChunk?.type === "done" &&
          doneChunk.messageId === assistantMessage.messageId
        ) {
          return [traceChunk, messageChunk, doneChunk].map(projectChatStreamChunkForPublic);
        }
      }
      const persist = this.host.persistChatStreamChunk ?? ((chunk, runId) => this.persistChatStreamChunk(chunk, runId));
      const recovered = [
        await persist(
          {
            type: "trace_update",
            sessionId,
            turnId,
            trace: hydratedTrace,
          },
          terminalRunId,
        ),
      ];
      if (assistantMessage) {
        recovered.push(
          await persist(
            {
              type: "message_done",
              sessionId,
              turnId,
              messageId: assistantMessage.messageId,
              content: assistantMessage.content,
              repaired: Boolean(hydratedTrace.completion?.repaired),
            },
            terminalRunId,
          ),
        );
        recovered.push(
          await persist(
            {
              type: "done",
              sessionId,
              turnId,
              messageId: assistantMessage.messageId,
            },
            terminalRunId,
          ),
        );
      }
      return recovered;
    });
    if (!chunks) {
      return false;
    }
    yield* chunks;
    return true;
  }
}

function hasCurrentStreamSecretProjection(value: unknown): boolean {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>)[CHAT_STREAM_SECRET_PROJECTION_VERSION_FIELD] ===
      CHAT_STREAM_SECRET_PROJECTION_VERSION
  );
}
