import { describe, expect, it, vi } from "vitest";
import { createSqliteAsyncStorage, type Storage } from "@goatcitadel/storage";
import { resumeAgentChatTurnStream } from "../chat-turn-entry-service.js";
import { ChatTurnExecutionRegistry, ChatTurnStreamRegistrationMismatchError } from "../chat-turn-execution-registry.js";
import { openMigratedStorage } from "../migrated-storage.test-support.js";
import { GatewayChatStreamRuntime } from "./chat-stream-runtime.js";

function mockAppendNext(initialSequence = 0, appended?: Array<{ payload: Record<string, unknown> }>) {
  let sequence = initialSequence;
  return vi.fn(async (event: { payload: Record<string, unknown> }) => {
    sequence += 1;
    const stored = { ...event, sequence, payload: { ...event.payload, sequence } };
    appended?.push(stored);
    return stored;
  });
}

function mockStreamWrites(initialSequence = 0, appended?: Array<{ payload: Record<string, unknown> }>) {
  const appendNext = mockAppendNext(initialSequence, appended);
  return {
    appendNext,
    appendNextBatch: vi.fn((events: Array<{ payload: Record<string, unknown> }>) =>
      Promise.all(events.map(appendNext)),
    ),
  };
}

describe("GatewayChatStreamRuntime retention", () => {
  it("returns a persisted chunk when cleanup fails and throttles further cleanup attempts", async () => {
    const appendNext = mockAppendNext();
    const purgeBefore = vi.fn().mockRejectedValueOnce(new Error("retention unavailable"));
    const reportRetentionFailure = vi.fn();
    const runImmediateTransaction = vi.fn(async (work: () => Promise<unknown>) => await work());
    const runtime = new GatewayChatStreamRuntime({
      storage: {
        chatStreamEvents: { appendNext, getLatestSequence: () => 0, purgeBefore },
        runImmediateTransaction,
      } as unknown as Storage,
      chatTurnExecutionRegistry: new ChatTurnExecutionRegistry(),
      createHydratedChatTurnTrace: async (_turnId, trace) => trace,
      reportRetentionFailure,
    });
    const lease = await runtime.registerActiveChatTurnStream("session-1", "turn-1");
    const chunk = {
      type: "message_start" as const,
      sessionId: "session-1",
      turnId: "turn-1",
      messageId: "message-1",
      branchKind: "append" as const,
    };

    const persisted = await runtime.persistChatStreamChunk(chunk, undefined, lease);
    expect(persisted).toMatchObject({ sequence: 1, eventId: expect.any(String) });
    expect(appendNext).toHaveBeenCalledWith(expect.objectContaining({ eventId: persisted.eventId }));
    expect(appendNext.mock.invocationCallOrder[0]).toBeLessThan(purgeBefore.mock.invocationCallOrder[0]!);
    expect(runImmediateTransaction).toHaveBeenCalledOnce();
    expect(reportRetentionFailure).toHaveBeenCalledOnce();

    await expect(runtime.persistChatStreamChunk(chunk, undefined, lease)).resolves.toMatchObject({ sequence: 2 });
    expect(purgeBefore).toHaveBeenCalledOnce();

    runtime.setLastChatStreamPurgeAt(Date.now() - 60_000);
    await expect(runtime.persistChatStreamChunk(chunk, undefined, lease)).resolves.toMatchObject({ sequence: 3 });
    expect(purgeBefore).toHaveBeenCalledTimes(2);
    expect(reportRetentionFailure).toHaveBeenCalledOnce();
  });
});

describe("GatewayChatStreamRuntime registration identity", () => {
  it("rejects stale producer deltas before they can mutate the resumed stream projector", async () => {
    const appended: Array<{ payload: Record<string, unknown> }> = [];
    const registry = new ChatTurnExecutionRegistry();
    const storage = {
      chatStreamEvents: {
        ...mockStreamWrites(0, appended),
        getLatestSequence: vi.fn(() => 0),
        purgeBefore: vi.fn(),
      },
    } as unknown as Storage;
    const runtime = new GatewayChatStreamRuntime({
      storage,
      chatTurnExecutionRegistry: registry,
      createHydratedChatTurnTrace: async (_turnId, trace) => trace,
      initialLastChatStreamPurgeAt: Date.now(),
    });

    const pausedAttempt = await runtime.registerActiveChatTurnStream("session-1", "turn-1", "run-1");
    await runtime.persistChatStreamChunk(
      {
        type: "delta",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "message-1",
        delta: "Authorization: Bearer ",
      },
      "run-1",
      pausedAttempt,
    );
    const resumedAttempt = await runtime.registerActiveChatTurnStream("session-1", "turn-1", "run-1", {
      continuation: true,
    });
    const appendCountBeforeStaleWrite = appended.length;

    await expect(
      runtime.persistChatStreamChunk(
        {
          type: "delta",
          sessionId: "session-1",
          turnId: "turn-1",
          messageId: "message-1",
          delta: "stale-producer-data ",
        },
        "run-1",
        pausedAttempt,
      ),
    ).rejects.toThrow(ChatTurnStreamRegistrationMismatchError);
    expect(appended).toHaveLength(appendCountBeforeStaleWrite);

    expect(runtime.completeActiveChatTurnStream("turn-1", pausedAttempt.registrationId)).toBe(false);
    expect(runtime.closeActiveChatTurnStream("turn-1", pausedAttempt.registrationId)).toBe(false);
    expect(runtime.getActiveChatTurnStream("turn-1")).toBe(resumedAttempt);
    expect(resumedAttempt.completed).toBe(false);

    await runtime.persistChatStreamChunk(
      {
        type: "delta",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "message-1",
        delta: "hunter2\n",
      },
      "run-1",
      resumedAttempt,
    );

    expect(JSON.stringify(appended)).not.toContain("hunter2");
    expect(appended.at(-1)?.payload).toMatchObject({ type: "delta" });
  });

  it.each([true, false])(
    "submits an entire terminal projection across a producer replacement (explicit=%s)",
    async (explicit) => {
      const registry = new ChatTurnExecutionRegistry();
      const writes = mockStreamWrites();
      const runtime = new GatewayChatStreamRuntime({
        storage: { chatStreamEvents: { ...writes, getLatestSequence: () => 0 } } as unknown as Storage,
        chatTurnExecutionRegistry: registry,
        createHydratedChatTurnTrace: async (_turnId, trace) => trace,
        initialLastChatStreamPurgeAt: Date.now(),
      });
      const producer = await runtime.registerActiveChatTurnStream("session-1", "turn-1", "run-1");
      const turn = { sessionId: "session-1", turnId: "turn-1", messageId: "message-1" };
      const registration = explicit ? producer : undefined;
      await runtime.persistChatStreamChunk(
        { ...turn, type: "thinking_delta", delta: "buffered tail" },
        "run-1",
        registration,
      );
      const appendBatch = writes.appendNextBatch.getMockImplementation()!;
      writes.appendNextBatch.mockImplementationOnce(async (events) => {
        const replacement = await runtime.registerActiveChatTurnStream("session-1", "turn-1", "run-1", {
          continuation: true,
        });
        expect(replacement.nextSequence).toBe(1);
        return appendBatch(events);
      });

      await expect(
        runtime.persistChatStreamChunk({ ...turn, type: "done" }, "run-1", registration),
      ).resolves.toMatchObject({
        type: "done",
        sequence: 3,
      });
      expect(writes.appendNextBatch).toHaveBeenCalledExactlyOnceWith([
        expect.objectContaining({ chunkType: "thinking_delta" }),
        expect.objectContaining({ chunkType: "done" }),
      ]);
      expect(producer.isActive()).toBe(false);
      expect(runtime.getActiveChatTurnStream("turn-1")?.nextSequence).toBe(1);
    },
  );

  it("rejects stale producer terminal chunks without resetting the resumed stream projector", async () => {
    const appended: Array<{ payload: Record<string, unknown> }> = [];
    const registry = new ChatTurnExecutionRegistry();
    const runtime = new GatewayChatStreamRuntime({
      storage: {
        chatStreamEvents: {
          ...mockStreamWrites(0, appended),
          getLatestSequence: vi.fn(() => 0),
          purgeBefore: vi.fn(),
        },
      } as unknown as Storage,
      chatTurnExecutionRegistry: registry,
      createHydratedChatTurnTrace: async (_turnId, trace) => trace,
      initialLastChatStreamPurgeAt: Date.now(),
    });

    const pausedAttempt = await runtime.registerActiveChatTurnStream("session-1", "turn-1", "run-1");
    await runtime.persistChatStreamChunk(
      {
        type: "delta",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "message-1",
        delta: "Authorization: Bearer ",
      },
      "run-1",
      pausedAttempt,
    );
    const resumedAttempt = await runtime.registerActiveChatTurnStream("session-1", "turn-1", "run-1", {
      continuation: true,
    });
    const appendCountBeforeStaleTerminal = appended.length;

    await expect(
      runtime.persistChatStreamChunk(
        {
          type: "done",
          sessionId: "session-1",
          turnId: "turn-1",
          messageId: "message-1",
        },
        "run-1",
        pausedAttempt,
      ),
    ).rejects.toThrow(ChatTurnStreamRegistrationMismatchError);
    expect(appended).toHaveLength(appendCountBeforeStaleTerminal);
    expect(runtime.getActiveChatTurnStream("turn-1")).toBe(resumedAttempt);

    await runtime.persistChatStreamChunk(
      {
        type: "delta",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "message-1",
        delta: "hunter2\n",
      },
      "run-1",
      resumedAttempt,
    );

    expect(JSON.stringify(appended)).not.toContain("hunter2");
  });

  it("keeps resumed text suppressed even after retained stream events expire", async () => {
    const appended: Array<{ payload: Record<string, unknown> }> = [];
    const runtime = new GatewayChatStreamRuntime({
      storage: {
        chatStreamEvents: {
          ...mockStreamWrites(0, appended),
          getLatestSequence: vi.fn(() => 0),
          purgeBefore: vi.fn(),
        },
      } as unknown as Storage,
      chatTurnExecutionRegistry: new ChatTurnExecutionRegistry(),
      createHydratedChatTurnTrace: async (_turnId, trace) => trace,
      initialLastChatStreamPurgeAt: Date.now(),
    });

    await runtime.registerActiveChatTurnStream("session-1", "turn-expired", "run-1", {
      continuation: false,
    });
    const resumedAttempt = await runtime.registerActiveChatTurnStream("session-1", "turn-expired", "run-1", {
      continuation: true,
    });
    await runtime.persistChatStreamChunk(
      {
        type: "delta",
        sessionId: "session-1",
        turnId: "turn-expired",
        messageId: "message-1",
        delta: "ordinary public response.",
      },
      "run-1",
      resumedAttempt,
    );

    expect(appended.at(-1)?.payload).toMatchObject({ type: "delta", delta: "" });
    expect(JSON.stringify(appended)).not.toContain("ordinary public response");
  });

  it("keeps a fresh durable producer live when only message_start was already persisted", async () => {
    const appended: Array<{ payload: Record<string, unknown> }> = [];
    const runtime = new GatewayChatStreamRuntime({
      storage: {
        chatStreamEvents: {
          ...mockStreamWrites(0, appended),
          getLatestSequence: vi.fn(() => 1),
          purgeBefore: vi.fn(),
        },
      } as unknown as Storage,
      chatTurnExecutionRegistry: new ChatTurnExecutionRegistry(),
      createHydratedChatTurnTrace: async (_turnId, trace) => trace,
      initialLastChatStreamPurgeAt: Date.now(),
    });

    const producer = await runtime.registerActiveChatTurnStream("session-1", "turn-fresh", "run-1");
    await runtime.persistChatStreamChunk(
      {
        type: "delta",
        sessionId: "session-1",
        turnId: "turn-fresh",
        messageId: "message-1",
        delta: "ordinary public response.\n",
      },
      "run-1",
      producer,
    );

    expect(appended.at(-1)?.payload).toMatchObject({ type: "delta", delta: "ordinary public response.\n" });
  });

  it("falls back to retained sequence truth when no explicit continuation signal is supplied", async () => {
    const appended: Array<{ payload: Record<string, unknown> }> = [];
    const runtime = new GatewayChatStreamRuntime({
      storage: {
        chatStreamEvents: {
          ...mockStreamWrites(0, appended),
          getLatestSequence: vi.fn(() => 2),
          purgeBefore: vi.fn(),
        },
      } as unknown as Storage,
      chatTurnExecutionRegistry: new ChatTurnExecutionRegistry(),
      createHydratedChatTurnTrace: async (_turnId, trace) => trace,
      initialLastChatStreamPurgeAt: Date.now(),
    });

    const producer = await runtime.registerActiveChatTurnStream("session-1", "turn-resumed", "run-1");
    await runtime.persistChatStreamChunk(
      {
        type: "delta",
        sessionId: "session-1",
        turnId: "turn-resumed",
        messageId: "message-1",
        delta: "must stay suppressed\n",
      },
      "run-1",
      producer,
    );

    expect(appended.at(-1)?.payload).toMatchObject({ type: "delta", delta: "" });
  });

  it("rejects a producer lease presented for another turn", async () => {
    const runtime = new GatewayChatStreamRuntime({
      storage: {
        chatStreamEvents: {
          appendNext: mockAppendNext(),
          getLatestSequence: vi.fn(() => 0),
          purgeBefore: vi.fn(),
        },
      } as unknown as Storage,
      chatTurnExecutionRegistry: new ChatTurnExecutionRegistry(),
      createHydratedChatTurnTrace: async (_turnId, trace) => trace,
      initialLastChatStreamPurgeAt: Date.now(),
    });
    const producer = await runtime.registerActiveChatTurnStream("session-1", "turn-1", "run-1");

    await expect(
      runtime.persistChatStreamChunk(
        {
          type: "delta",
          sessionId: "session-1",
          turnId: "turn-2",
          messageId: "message-1",
          delta: "wrong turn",
        },
        "run-1",
        producer,
      ),
    ).rejects.toThrow(ChatTurnStreamRegistrationMismatchError);
  });
});

describe("GatewayChatStreamRuntime terminal admission barrier", () => {
  it("allocates unique sequences for concurrent registered and unregistered writes", async () => {
    const db = openMigratedStorage();
    try {
      const storage = createSqliteAsyncStorage(db);
      const runtimes = [0, 1].map(
        () =>
          new GatewayChatStreamRuntime({
            storage,
            chatTurnExecutionRegistry: new ChatTurnExecutionRegistry(),
            createHydratedChatTurnTrace: async (_turnId, trace) => trace,
            initialLastChatStreamPurgeAt: Date.now(),
          }),
      );
      const chunk = { type: "error", sessionId: "session-1", turnId: "turn-1", error: "fixture" } as const;
      const producer = await runtimes[0]!.registerActiveChatTurnStream("session-1", "turn-1");
      const stored = await Promise.all([
        runtimes[0]!.persistChatStreamChunk(chunk, undefined, producer),
        runtimes[1]!.persistChatStreamChunk(chunk),
        runtimes[0]!.persistChatStreamChunk(chunk, undefined, producer),
      ]);
      expect(stored.map((event) => event.sequence).sort()).toEqual([1, 2, 3]);
      expect(producer.nextSequence).toBe(stored[2]!.sequence + 1);
      const retained = db.chatStreamEvents.listByTurn("turn-1");
      expect(retained.map((event) => event.sequence)).toEqual([1, 2, 3]);
      expect(retained.map((event) => event.payload.sequence)).toEqual([1, 2, 3]);

      const turn = { ...chunk, messageId: "assistant-1" };
      await runtimes[0]!.persistChatStreamChunk(
        { ...turn, type: "thinking_delta", delta: "buffered" },
        undefined,
        producer,
      );
      await Promise.all([
        runtimes[0]!.persistChatStreamChunk(
          { ...turn, type: "message_done", content: "Final reply", repaired: false },
          undefined,
          producer,
        ),
        runtimes[0]!.persistChatStreamChunk({ ...turn, type: "done" }, undefined, producer),
      ]);
      expect(db.chatStreamEvents.listByTurn("turn-1", 4).map((event) => event.chunkType)).toEqual([
        "thinking_delta",
        "message_done",
        "done",
      ]);
    } finally {
      db.close();
    }
  }, 20_000);

  it("drains events appended between an empty read and producer completion", async () => {
    const done = {
      type: "done",
      eventId: "terminal",
      sequence: 1,
      sessionId: "session-1",
      turnId: "turn-1",
      messageId: "assistant",
    };
    const listByTurn = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ sequence: 1, payload: done }]);
    const runtime = new GatewayChatStreamRuntime({
      storage: { chatStreamEvents: { listByTurn } } as unknown as Storage,
      chatTurnExecutionRegistry: new ChatTurnExecutionRegistry(),
      createHydratedChatTurnTrace: async (_turnId, trace) => trace,
    });
    vi.spyOn(runtime, "isDurableTurnStillStreaming").mockResolvedValue(false);
    const stream = runtime.streamPersistedChatTurnEvents("session-1", "turn-1", { liveTail: true });

    await expect(stream.next()).resolves.toEqual({ value: done, done: false });
    await expect(stream.next()).resolves.toEqual({ value: undefined, done: true });
    expect(listByTurn).toHaveBeenCalledTimes(2);
  });

  it("completes concurrent expired-cursor reconnects against the same retained turn", async () => {
    const db = openMigratedStorage();
    try {
      db.chatTurnTraces.create({
        sessionId: "session-1",
        turnId: "turn-1",
        userMessageId: "user-1",
        assistantMessageId: "assistant-1",
        status: "completed",
        mode: "chat",
        webMode: "off",
        memoryMode: "off",
        thinkingLevel: "standard",
        startedAt: new Date().toISOString(),
      });
      const database = createSqliteAsyncStorage(db);
      const storage = {
        chatStreamEvents: database.chatStreamEvents,
        chatTurnTraces: database.chatTurnTraces,
        chatMessages: { get: async () => ({ messageId: "assistant-1", content: "Canonical answer." }) },
        runImmediateTransaction: database.runImmediateTransaction,
      } as typeof database;
      const options = {
        storage,
        createHydratedChatTurnTrace: async (_turnId: string, trace: ReturnType<typeof db.chatTurnTraces.get>) => trace,
        initialLastChatStreamPurgeAt: Date.now(),
      };
      const reconnect = async () => {
        const runtime = new GatewayChatStreamRuntime({
          ...options,
          chatTurnExecutionRegistry: new ChatTurnExecutionRegistry(),
        });
        const host = { storage, streamPersistedChatTurnEvents: runtime.streamPersistedChatTurnEvents.bind(runtime) };
        const chunks = [];
        for await (const chunk of resumeAgentChatTurnStream(host, "session-1", "turn-1", "expired-event")) {
          chunks.push(chunk);
        }
        return chunks;
      };

      const replies = await Promise.all([reconnect(), reconnect()]);
      expect(replies[1]?.map((chunk) => chunk.eventId)).toEqual(replies[0]?.map((chunk) => chunk.eventId));
      expect(db.chatStreamEvents.listByTurn("turn-1")).toHaveLength(3);
      for (const chunks of replies) {
        expect(chunks.map((chunk) => chunk.type)).toEqual(["trace_update", "message_done", "done"]);
        expect(chunks[1]).toMatchObject({ content: "Canonical answer." });
        expect(chunks[2]?.sequence).toBe(chunks[0]!.sequence + 2);
        expect(db.chatStreamEvents.getByEventId(chunks[2]!.eventId)).toMatchObject({ chunkType: "done" });
      }
    } finally {
      db.close();
    }
  }, 20_000);

  it.each([true, false])("replays an expired cursor on an active turn with liveTail=%s", async (liveTail) => {
    const appendNext = mockAppendNext();
    const trace = { sessionId: "session-1", turnId: "turn-1", status: "running" };
    const event = {
      eventId: "retained-event",
      sessionId: "session-1",
      turnId: "turn-1",
      sequence: 4,
      payload: {
        type: "message_start",
        eventId: "retained-event",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "assistant-1",
        branchKind: "append",
        sequence: 4,
      },
    };
    const runtime = new GatewayChatStreamRuntime({
      storage: {
        chatStreamEvents: {
          appendNext,
          getByEventId: () => undefined,
          listByTurn: (_turnId: string, afterSequence: number) => (afterSequence < event.sequence ? [event] : []),
        },
        chatTurnTraces: { get: async () => trace },
      } as unknown as Storage,
      chatTurnExecutionRegistry: new ChatTurnExecutionRegistry(),
      createHydratedChatTurnTrace: async (_turnId, current) => current,
    });
    const stream = runtime.streamPersistedChatTurnEvents("session-1", "turn-1", {
      sinceEventId: "expired-event",
      liveTail,
    });
    try {
      await expect(stream.next()).resolves.toMatchObject({
        value: { type: "message_start", eventId: event.eventId, sequence: event.sequence },
      });
      if (!liveTail) {
        await expect(stream.next()).resolves.toEqual({ value: undefined, done: true });
      }
      expect(appendNext).not.toHaveBeenCalled();
    } finally {
      await stream.return(undefined);
    }
  });

  it.each([
    { terminalKind: "completed", leadingError: false },
    { terminalKind: "failed", leadingError: true },
  ])(
    "holds a retained $terminalKind terminal event until canonical durable release completes",
    async ({ leadingError }) => {
      let release!: () => void;
      const delayedRelease = new Promise<void>((resolve) => {
        release = resolve;
      });
      const beforeDeliverTerminalChatStreamEvent = vi.fn(async () => {
        await delayedRelease;
        return true;
      });
      const events = [
        ...(leadingError
          ? [
              {
                eventId: "event-error",
                sessionId: "session-1",
                turnId: "turn-1",
                sequence: 1,
                runId: "run-1",
                chunkType: "error",
                payload: {
                  type: "error",
                  sessionId: "session-1",
                  turnId: "turn-1",
                  error: "provider failed",
                },
                createdAt: "2026-07-29T00:00:00.000Z",
              },
            ]
          : []),
        {
          eventId: "event-done",
          sessionId: "session-1",
          turnId: "turn-1",
          sequence: leadingError ? 2 : 1,
          runId: "run-1",
          chunkType: "done",
          payload: {
            type: "done",
            sessionId: "session-1",
            turnId: "turn-1",
            messageId: "message-1",
          },
          createdAt: "2026-07-29T00:00:00.001Z",
        },
      ];
      const runtime = new GatewayChatStreamRuntime({
        storage: {
          chatStreamEvents: {
            listByTurn: vi.fn((_turnId: string, afterSequence: number) =>
              events.filter((event) => event.sequence > afterSequence),
            ),
          },
        } as unknown as Storage,
        chatTurnExecutionRegistry: new ChatTurnExecutionRegistry(),
        createHydratedChatTurnTrace: async (_turnId, trace) => trace,
        beforeDeliverTerminalChatStreamEvent,
      });
      const stream = runtime.streamPersistedChatTurnEvents("session-1", "turn-1");

      if (leadingError) {
        await expect(stream.next()).resolves.toMatchObject({ value: { type: "error", error: "provider failed" } });
      }
      let terminalSettled = false;
      const terminal = stream.next().then((result) => {
        terminalSettled = true;
        return result;
      });
      await vi.waitFor(() => expect(beforeDeliverTerminalChatStreamEvent).toHaveBeenCalledOnce());
      await Promise.resolve();
      expect(terminalSettled).toBe(false);

      release();

      await expect(terminal).resolves.toMatchObject({ value: { type: "done", turnId: "turn-1" }, done: false });
      await expect(stream.next()).resolves.toEqual({ value: undefined, done: true });
      expect(beforeDeliverTerminalChatStreamEvent).toHaveBeenCalledWith({
        runId: "run-1",
        sessionId: "session-1",
        turnId: "turn-1",
      });
    },
  );

  it("returns a visible recovery error instead of done when canonical admission remains active", async () => {
    let released = false;
    const beforeDeliverTerminalChatStreamEvent = vi.fn(async () => released);
    const doneEvent = {
      eventId: "event-done",
      sessionId: "session-1",
      turnId: "turn-1",
      sequence: 1,
      runId: "run-1",
      chunkType: "done",
      payload: {
        type: "done",
        eventId: "event-done",
        sequence: 1,
        runId: "run-1",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "message-1",
      },
      createdAt: "2026-07-29T00:00:00.001Z",
    };
    const runtime = new GatewayChatStreamRuntime({
      storage: {
        chatStreamEvents: {
          getByEventId: vi.fn((eventId: string) => (eventId === doneEvent.eventId ? doneEvent : undefined)),
          listByTurn: vi.fn((_turnId: string, afterSequence: number) =>
            doneEvent.sequence > afterSequence ? [doneEvent] : [],
          ),
        },
      } as unknown as Storage,
      chatTurnExecutionRegistry: new ChatTurnExecutionRegistry(),
      createHydratedChatTurnTrace: async (_turnId, trace) => trace,
      beforeDeliverTerminalChatStreamEvent,
    });
    const stream = runtime.streamPersistedChatTurnEvents("session-1", "turn-1");

    const recovery = await stream.next();
    expect(recovery).toMatchObject({
      value: {
        type: "error",
        eventId: "event-done",
        turnId: "turn-1",
        error: expect.stringMatching(/durable admission is still active/iu),
      },
      done: false,
    });
    await expect(stream.next()).resolves.toEqual({ value: undefined, done: true });

    const stillBlocked = runtime.streamPersistedChatTurnEvents("session-1", "turn-1", {
      sinceEventId: "event-done",
    });
    await expect(stillBlocked.next()).resolves.toMatchObject({
      value: { type: "error", eventId: "event-done" },
      done: false,
    });
    await expect(stillBlocked.next()).resolves.toEqual({ value: undefined, done: true });

    released = true;
    const admitted = runtime.streamPersistedChatTurnEvents("session-1", "turn-1", {
      sinceEventId: "event-done",
    });
    await expect(admitted.next()).resolves.toMatchObject({
      value: { type: "done", eventId: "event-done", turnId: "turn-1" },
      done: false,
    });
    await expect(admitted.next()).resolves.toEqual({ value: undefined, done: true });
    expect(beforeDeliverTerminalChatStreamEvent).toHaveBeenCalledTimes(3);
  });

  it("re-gates an unresolvable recovery cursor until admission releases", async () => {
    let released = false;
    let sequence = 10;
    const beforeDeliverTerminalChatStreamEvent = vi.fn(async () => released);
    const persistChatStreamChunk = vi.fn((chunk: Record<string, unknown>, runId?: string) => ({
      ...chunk,
      eventId: `fallback-${sequence}`,
      sequence: sequence++,
      ...(runId ? { runId } : {}),
    }));
    const trace = {
      sessionId: "session-1",
      turnId: "turn-1",
      assistantMessageId: "message-1",
      status: "completed",
      durable: { runId: "run-1" },
      completion: { status: "complete", repaired: false },
    };
    const runtime = new GatewayChatStreamRuntime({
      storage: {
        chatStreamEvents: {
          getByEventId: vi.fn(() => undefined),
          getLatestSequence: vi.fn(() => 9),
          listByTurn: vi.fn(() => []),
        },
        chatTurnTraces: { get: vi.fn(() => trace), getForUpdate: vi.fn(() => trace) },
        chatMessages: {
          get: vi.fn(() => ({ messageId: "message-1", content: "Canonical answer." })),
        },
        runImmediateTransaction: async (work: () => Promise<unknown>) => await work(),
      } as unknown as Storage,
      chatTurnExecutionRegistry: new ChatTurnExecutionRegistry(),
      createHydratedChatTurnTrace: async (_turnId, trace) => trace,
      beforeDeliverTerminalChatStreamEvent,
      persistChatStreamChunk: persistChatStreamChunk as never,
    });

    const blocked = [];
    for await (const chunk of runtime.streamPersistedChatTurnEvents("session-1", "turn-1", {
      sinceEventId: "event-done:admission-recovery",
    })) {
      blocked.push(chunk);
    }
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatchObject({
      type: "error",
      eventId: "event-done:admission-recovery",
      error: expect.stringMatching(/durable admission is still active/iu),
    });
    expect(persistChatStreamChunk).not.toHaveBeenCalled();

    released = true;
    const admitted = [];
    for await (const chunk of runtime.streamPersistedChatTurnEvents("session-1", "turn-1", {
      sinceEventId: "event-done:admission-recovery",
    })) {
      admitted.push(chunk);
    }
    expect(admitted.map((chunk) => chunk.type)).toEqual(["trace_update", "message_done", "done"]);
    expect(admitted.filter((chunk) => chunk.type === "done")).toHaveLength(1);
    expect(beforeDeliverTerminalChatStreamEvent).toHaveBeenCalledTimes(2);
  });
});

describe("GatewayChatStreamRuntime idle live-tail polling", () => {
  it("backs off while a durable run waits and reuses the run lookup", async () => {
    vi.useFakeTimers();
    try {
      const get = vi.fn(async () => ({ run_id: "run-1" }));
      const prepare = vi.fn(async () => ({ get }));
      const getRun = vi.fn(async () => ({ status: "waiting" }));
      const listByTurn = vi.fn(() => []);
      const runtime = new GatewayChatStreamRuntime({
        storage: {
          chatStreamEvents: { listByTurn },
          gatewaySql: { prepare },
          durableRuns: { getRun },
        } as unknown as Storage,
        chatTurnExecutionRegistry: new ChatTurnExecutionRegistry(),
        createHydratedChatTurnTrace: async (_turnId, trace) => trace,
      });
      const abort = new AbortController();
      const stream = runtime.streamPersistedChatTurnEvents("session-1", "turn-1", {
        liveTail: true,
        signal: abort.signal,
      });
      const next = stream.next();

      await vi.advanceTimersByTimeAsync(20_000);

      // A fixed 200 ms cadence would poll ~100 times in 20 s.
      expect(listByTurn.mock.calls.length).toBeGreaterThan(5);
      expect(listByTurn.mock.calls.length).toBeLessThan(20);
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(get).toHaveBeenCalledTimes(1);

      abort.abort();
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(next).resolves.toEqual({ value: undefined, done: true });
    } finally {
      vi.useRealTimers();
    }
  });
});
