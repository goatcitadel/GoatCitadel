import { describe, expect, it } from "vitest";
import {
  isThreadMutatingStreamChunk,
  updateThreadFromStreamChunk,
  type PendingStreamTurnSeed,
} from "./chat-thread-reducer";

const sessionId = "session-1";

function userMessage(id = "user-1", content = "Plan the work") {
  return {
    messageId: id,
    sessionId,
    role: "user",
    actorType: "user",
    actorId: "operator",
    content,
    timestamp: "2026-05-04T12:00:00.000Z",
  };
}

function baseTurn(turnId = "turn-1") {
  return {
    turnId,
    userMessage: userMessage(`user-${turnId}`),
    assistantMessage: {
      messageId: `assistant-${turnId}`,
      sessionId,
      role: "assistant",
      actorType: "agent",
      actorId: "assistant",
      content: "Existing",
      timestamp: "2026-05-04T12:00:01.000Z",
    },
    trace: {
      turnId,
      sessionId,
      userMessageId: `user-${turnId}`,
      assistantMessageId: `assistant-${turnId}`,
      status: "completed",
      mode: "chat",
      toolRuns: [],
      citations: [],
      routing: {},
    },
    toolRuns: [],
    citations: [],
    branch: {
      siblingTurnIds: [turnId],
      activeSiblingIndex: 0,
      siblingCount: 1,
      isSelectedPath: true,
      newestLeafTurnId: turnId,
    },
  };
}

function baseThread() {
  return {
    sessionId,
    selectedTurnId: "turn-2",
    activeLeafTurnId: "turn-2",
    turns: [baseTurn("turn-1"), baseTurn("turn-2"), baseTurn("turn-3")],
    systemNotices: [
      {
        kind: "system_heartbeat",
        noticeId: "heartbeat-1",
        turnId: "heartbeat-turn-1",
        message: {
          messageId: "heartbeat-1",
          sessionId,
          role: "assistant",
          actorType: "system",
          actorId: "system-heartbeat",
          content: "Check the backup now.",
          timestamp: "2026-05-04T12:00:02.000Z",
        },
      },
    ],
    systemNoticeHiddenCount: 2,
  };
}

function seed(): PendingStreamTurnSeed {
  return {
    userMessage: userMessage("user-new", "New prompt"),
    parentTurnId: "turn-2",
    branchKind: "append",
    sourceTurnId: undefined,
    mode: "send",
  } as PendingStreamTurnSeed;
}

describe("chat-thread-reducer", () => {
  it("preserves running execution when an optional question arrives", () => {
    const thread = baseThread();
    thread.turns[1]!.trace.status = "running";
    const result = updateThreadFromStreamChunk(
      thread as never,
      {
        type: "user_input_required",
        sessionId,
        turnId: "turn-2",
        prompt: { promptId: "optional-1", turnId: "turn-2", delivery: "background", required: false },
      } as never,
      null,
      sessionId,
      null,
    )!;
    expect(result.turns[1]?.trace.status).toBe("running");
    expect(result.turns[1]?.trace.pendingUserInput?.promptId).toBe("optional-1");
  });
  it("identifies only thread-mutating stream chunks", () => {
    for (const type of [
      "message_start",
      "delta",
      "message_done",
      "tool_start",
      "tool_result",
      "user_input_required",
      "trace_update",
      "capability_upgrade_suggestion",
      "citation",
      "thinking_delta",
    ]) {
      expect(isThreadMutatingStreamChunk({ type } as never)).toBe(true);
    }
    expect(isThreadMutatingStreamChunk({ type: "tool_activity" } as never)).toBe(false);
    expect(isThreadMutatingStreamChunk({ type: "heartbeat" } as never)).toBe(false);
  });

  it("keeps incomplete history marked when starting a new turn", () => {
    const next = updateThreadFromStreamChunk(
      { ...baseThread(), historyPending: true } as never,
      {
        type: "message_start",
        sessionId,
        turnId: "turn-new",
        messageId: "assistant-new",
        parentTurnId: "turn-2",
      } as never,
      seed(),
      sessionId,
      null,
    );
    expect(next?.activeLeafTurnId).toBe("turn-new");
    expect(next?.historyPending).toBe(true);
  });

  it("ignores chunks for other sessions and starts optimistic turns from the seed", () => {
    const current = baseThread() as never;
    expect(
      updateThreadFromStreamChunk(
        current,
        { type: "message_start", sessionId: "other-session", turnId: "turn-new" } as never,
        seed(),
        sessionId,
        null,
      ),
    ).toBe(current);
    expect(
      updateThreadFromStreamChunk(
        current,
        { type: "message_start", sessionId, turnId: "turn-new" } as never,
        null,
        sessionId,
        null,
      ),
    ).toBe(current);

    const next = updateThreadFromStreamChunk(
      current,
      {
        type: "message_start",
        sessionId,
        turnId: "turn-new",
        messageId: "assistant-new",
        parentTurnId: "turn-2",
        branchKind: "append",
      } as never,
      seed(),
      sessionId,
      {
        mode: "code",
        providerId: "openai",
        model: "gpt-5.5",
        planningMode: "advisory",
        webMode: "manual",
        memoryMode: "workspace",
        thinkingLevel: "deep",
        speedMode: "fast",
        subagentPolicy: "always",
        toolAutonomy: "auto",
      } as never,
    )!;

    expect(next.turns.map((turn) => turn.turnId)).toEqual(["turn-1", "turn-2", "turn-new"]);
    expect(next.activeLeafTurnId).toBe("turn-new");
    expect(next.selectedTurnId).toBe("turn-new");
    expect(next.turns.at(-1)?.assistantMessage?.content).toBe("");
    expect(next.turns.at(-1)?.trace.mode).toBe("code");
    expect(next.turns.at(-1)?.trace.speedMode).toBe("fast");
    expect(next.turns.at(-1)?.trace.subagentPolicy).toBe("always");
    expect(next.turns.at(-1)?.trace.effectiveToolAutonomy).toBe("manual");
    expect(next.turns.at(-1)?.trace.routing).toMatchObject({
      primaryProviderId: "openai",
      effectiveModel: "gpt-5.5",
    });
    expect(next.systemNotices).toBe(current.systemNotices);
    expect(next.systemNoticeHiddenCount).toBe(2);

    const appendedWithoutKnownParent = updateThreadFromStreamChunk(
      current,
      {
        type: "message_start",
        sessionId,
        turnId: "turn-orphan",
        messageId: "assistant-orphan",
        parentTurnId: "missing-parent",
        branchKind: "append",
      } as never,
      seed(),
      sessionId,
      null,
    )!;
    expect(appendedWithoutKnownParent.turns.map((turn) => turn.turnId)).toEqual([
      "turn-1",
      "turn-2",
      "turn-3",
      "turn-orphan",
    ]);
    expect(appendedWithoutKnownParent.systemNotices).toBe(current.systemNotices);
    expect(appendedWithoutKnownParent.systemNoticeHiddenCount).toBe(2);
  });

  it("preserves the assistant message when a start for the same message is replayed", () => {
    const current = baseThread() as Parameters<typeof updateThreadFromStreamChunk>[0];
    const replayed = updateThreadFromStreamChunk(
      current,
      { type: "message_start", sessionId, turnId: "turn-2", messageId: "assistant-turn-2" },
      null,
      sessionId,
      null,
    );
    expect(replayed).toBe(current);
  });

  it("preserves retained system notices when a replayed message_start refreshes an existing turn", () => {
    const current = baseThread() as never;

    const replayed = updateThreadFromStreamChunk(
      current,
      {
        type: "message_start",
        sessionId,
        turnId: "turn-2",
        messageId: "assistant-turn-2-replayed",
      } as never,
      null,
      sessionId,
      null,
    )!;

    expect(replayed.systemNotices).toBe(current.systemNotices);
    expect(replayed.systemNoticeHiddenCount).toBe(2);
    expect(replayed.turns[1]?.assistantMessage?.messageId).toBe("assistant-turn-2-replayed");
  });

  it("applies streamed deltas and final assistant content", () => {
    const started = updateThreadFromStreamChunk(
      null,
      {
        type: "message_start",
        sessionId,
        turnId: "turn-new",
        messageId: "assistant-new",
        branchKind: "retry",
        sourceTurnId: "turn-old",
      } as never,
      { ...seed(), parentTurnId: undefined, branchKind: "retry", sourceTurnId: "turn-old", mode: "retry" },
      sessionId,
      null,
    )!;
    expect(started.systemNotices).toEqual([]);
    expect(started.systemNoticeHiddenCount).toBe(0);
    const withDelta = updateThreadFromStreamChunk(
      started,
      { type: "delta", sessionId, turnId: "turn-new", messageId: "assistant-new", delta: "Hello" } as never,
      null,
      sessionId,
      null,
    )!;
    expect(withDelta.turns[0]?.assistantMessage?.content).toBe("Hello");
    expect(
      updateThreadFromStreamChunk(
        withDelta,
        { type: "delta", sessionId, turnId: "turn-new", messageId: "assistant-new", delta: "" } as never,
        null,
        sessionId,
        null,
      ),
    ).toBe(withDelta);

    const done = updateThreadFromStreamChunk(
      withDelta,
      {
        type: "message_done",
        sessionId,
        turnId: "turn-new",
        messageId: "assistant-final",
        content: "Hello world",
        repaired: true,
      } as never,
      null,
      sessionId,
      null,
    )!;
    expect(done.turns[0]?.assistantMessage).toMatchObject({
      messageId: "assistant-final",
      content: "Hello world",
    });
    expect(done.turns[0]?.trace.completion).toMatchObject({
      repaired: true,
      status: "complete",
    });

    expect(
      updateThreadFromStreamChunk(
        done,
        {
          type: "message_done",
          sessionId,
          turnId: "turn-new",
          messageId: "assistant-final",
          content: "Hello world",
        } as never,
        null,
        sessionId,
        null,
      ),
    ).toBe(done);

    const doneWithExistingCompletion = updateThreadFromStreamChunk(
      {
        ...done,
        turns: [
          {
            ...done.turns[0]!,
            trace: {
              ...done.turns[0]!.trace,
              completion: { repaired: true, status: "complete", finishReason: "stop" },
            },
          },
        ],
      } as never,
      {
        type: "message_done",
        sessionId,
        turnId: "turn-new",
        messageId: "assistant-final",
        content: "Hello world",
        repaired: true,
      } as never,
      null,
      sessionId,
      null,
    )!;
    expect(doneWithExistingCompletion.turns[0]?.trace.completion).toMatchObject({
      repaired: true,
      finishReason: "stop",
    });
  });

  it("adds assistant messages when deltas and completion arrive before a placeholder exists", () => {
    const current = {
      sessionId,
      selectedTurnId: "turn-1",
      activeLeafTurnId: "turn-1",
      turns: [
        {
          ...baseTurn("turn-1"),
          assistantMessage: undefined,
        },
      ],
    };
    const withDelta = updateThreadFromStreamChunk(
      current as never,
      { type: "delta", sessionId, turnId: "turn-1", delta: "Partial" } as never,
      null,
      sessionId,
      null,
    )!;
    expect(withDelta.turns[0]?.assistantMessage).toMatchObject({
      messageId: "assistant-turn-1",
      content: "Partial",
    });

    const withDone = updateThreadFromStreamChunk(
      { ...current, turns: [{ ...current.turns[0]!, assistantMessage: undefined }] } as never,
      {
        type: "message_done",
        sessionId,
        turnId: "turn-1",
        messageId: "assistant-done",
        content: "Complete",
      } as never,
      null,
      sessionId,
      null,
    )!;
    expect(withDone.turns[0]?.assistantMessage).toMatchObject({
      messageId: "assistant-done",
      content: "Complete",
    });
  });

  it("retains distinct case-sensitive source URLs and merges supporting passages", () => {
    const current = baseThread() as Parameters<typeof updateThreadFromStreamChunk>[0];
    const paragraph = { toolRunId: "read-1", text: "First passage" };
    const additional = { toolRunId: "read-2", text: "Second passage" };
    const deliver = (
      thread: typeof current,
      citation: NonNullable<typeof current>["turns"][number]["citations"][number],
    ) =>
      updateThreadFromStreamChunk(
        thread,
        { type: "citation", sessionId, turnId: "turn-2", citation },
        null,
        sessionId,
        null,
      );
    const source = { citationId: "source", url: "HTTPS://Example.test/Docs?q=X", passages: [] };
    const first = deliver(current, source);
    const enriched = deliver(first, { ...source, url: "https://example.test/Docs?q=X", passages: [paragraph] });
    const merged = deliver(enriched, { ...source, passages: [paragraph, additional] });
    const differentPath = deliver(merged, { citationId: "path", url: "https://example.test/docs?q=X" });
    const differentValue = deliver(differentPath, { citationId: "query", url: "https://example.test/Docs?q=x" });
    expect(differentValue?.turns[1]?.citations.map((citation) => citation.citationId)).toEqual([
      "source",
      "path",
      "query",
    ]);
    expect(differentValue?.turns[1]?.citations[0]?.passages).toEqual([paragraph, additional]);
  });

  it("replaces tool runs, dedupes citations, and merges trace updates", () => {
    const current = baseThread() as never;
    const toolRun = {
      toolRunId: "tool-1",
      turnId: "turn-2",
      toolName: "web.search",
      status: "running",
      startedAt: "2026-05-04T12:00:02.000Z",
    };
    const withTool = updateThreadFromStreamChunk(
      current,
      { type: "tool_start", sessionId, turnId: "turn-2", toolRun } as never,
      null,
      sessionId,
      null,
    )!;
    const withReplacedTool = updateThreadFromStreamChunk(
      withTool,
      {
        type: "tool_result",
        sessionId,
        turnId: "turn-2",
        toolRun: { ...toolRun, status: "completed", completedAt: "2026-05-04T12:00:03.000Z" },
      } as never,
      null,
      sessionId,
      null,
    )!;
    expect(withReplacedTool.turns[1]?.toolRuns).toHaveLength(1);
    expect(withReplacedTool.turns[1]?.toolRuns[0]?.status).toBe("completed");

    const withCitation = updateThreadFromStreamChunk(
      withReplacedTool,
      {
        type: "citation",
        sessionId,
        turnId: "turn-2",
        citation: {
          citationId: "cite-1",
          url: " HTTPS://Example.test/Doc ",
          title: "Original title",
          sourceType: "web",
        },
      } as never,
      null,
      sessionId,
      null,
    )!;
    const withSecondCitation = updateThreadFromStreamChunk(
      withCitation,
      {
        type: "citation",
        sessionId,
        turnId: "turn-2",
        citation: {
          citationId: "cite-other",
          url: "https://example.test/other",
          title: "Other title",
          sourceType: "web",
        },
      } as never,
      null,
      sessionId,
      null,
    )!;
    const withMergedCitation = updateThreadFromStreamChunk(
      withSecondCitation,
      {
        type: "citation",
        sessionId,
        turnId: "turn-2",
        citation: {
          citationId: "cite-2",
          url: "https://example.test/Doc",
          snippet: "Merged snippet",
          sourceType: "web",
        },
      } as never,
      null,
      sessionId,
      null,
    )!;
    expect(withMergedCitation.turns[1]?.citations).toEqual([
      {
        citationId: "cite-1",
        url: " HTTPS://Example.test/Doc ",
        title: "Original title",
        snippet: "Merged snippet",
        sourceType: "web",
        knowledge: undefined,
      },
      {
        citationId: "cite-other",
        url: "https://example.test/other",
        title: "Other title",
        sourceType: "web",
      },
    ]);

    const withTrace = updateThreadFromStreamChunk(
      withMergedCitation,
      {
        type: "trace_update",
        sessionId,
        turnId: "turn-2",
        trace: {
          assistantMessageId: "assistant-trace",
          status: "running",
          toolRuns: withMergedCitation.turns[1]?.toolRuns,
          citations: [
            {
              citationId: "knowledge-1",
              url: "memory://one",
              title: "Memory",
              sourceType: "memory",
              knowledge: {
                attachmentId: "attachment-1",
                sourceRef: "source-1",
                retrievalMode: "semantic",
              },
            },
            {
              citationId: "knowledge-2",
              url: "memory://duplicate",
              sourceType: "memory",
              provenance: {
                relationScope: "self",
                freshness: "recent",
                selectionReason: "selected by semantic-hint retrieval score 0.956",
                retrievalStrategy: "semantic_hints",
              },
              knowledge: {
                attachmentId: "attachment-1",
                sourceRef: "source-1",
                retrievalMode: "semantic",
              },
            },
          ],
          routing: { fallbackUsed: true },
          capabilityUpgradeSuggestions: [{ suggestionId: "cap-1", title: "Use skill" }],
        },
      } as never,
      null,
      sessionId,
      null,
    )!;
    expect(withTrace.turns[1]?.assistantMessage?.messageId).toBe("assistant-trace");
    expect(withTrace.turns[1]?.trace.routing).toEqual({ fallbackUsed: true });
    expect(withTrace.turns[1]?.citations).toHaveLength(1);
    expect(withTrace.turns[1]?.citations[0]?.provenance?.selectionReason).toBe(
      "selected by semantic-hint retrieval score 0.956",
    );

    const noAssistantTrace = updateThreadFromStreamChunk(
      {
        ...current,
        turns: [{ ...current.turns[0]!, assistantMessage: undefined }],
      } as never,
      {
        type: "trace_update",
        sessionId,
        turnId: "turn-1",
        trace: { assistantMessageId: "assistant-from-trace" },
      } as never,
      null,
      sessionId,
      null,
    )!;
    expect(noAssistantTrace.turns[0]?.assistantMessage).toBeUndefined();
    expect(noAssistantTrace.turns[0]?.trace.assistantMessageId).toBe("assistant-from-trace");
  });

  it("retains tool identity and order through results, duplicates and delayed starts or approval waits", () => {
    let current = baseThread() as never;
    const first = {
      toolRunId: "first",
      turnId: "turn-2",
      sessionId,
      toolName: "session.status",
      status: "started",
      startedAt: "2026-10-02T00:00:00Z",
    };
    const second = { ...first, toolRunId: "second" };
    const deliver = (type: string, toolRun: object) => {
      current = updateThreadFromStreamChunk(
        current,
        { type, sessionId, turnId: "turn-2", toolRun } as never,
        null,
        sessionId,
        null,
      )! as never;
      return current as unknown as ReturnType<typeof updateThreadFromStreamChunk>;
    };
    deliver("tool_start", first);
    deliver("tool_start", second);
    deliver("tool_result", { ...first, status: "executed", result: { message: "Recorded result" } });
    deliver("tool_start", first);
    const repeated = deliver("tool_result", { ...first, status: "executed", result: { message: "Recorded result" } })!;
    expect(repeated.turns[1]!.toolRuns.map((run) => run.toolRunId)).toEqual(["first", "second"]);
    expect(repeated.turns[1]!.toolRuns[0]!.status).toBe("executed");
    expect(repeated.turns[1]!.toolRuns[0]!.result?.message).toBe("Recorded result");
    for (const status of ["executed", "failed", "blocked"]) {
      deliver("tool_result", { ...first, status, result: { message: "Recorded result" } });
      deliver("tool_start", first);
      const replayed = deliver("tool_result", { ...first, status: "approval_required", approvalId: "replayed-wait" })!;
      expect(replayed.turns[1]!.toolRuns.map((run) => run.toolRunId)).toEqual(["first", "second"]);
      expect(replayed.turns[1]!.toolRuns[0]!.status).toBe(status);
      expect(replayed.turns[1]!.toolRuns[0]!.result?.message).toBe("Recorded result");
      const trace = updateThreadFromStreamChunk(
        replayed,
        { type: "trace_update", sessionId, turnId: "turn-2", trace: { toolRuns: [first, second] } } as never,
        null,
        sessionId,
        null,
      )!;
      expect(trace.turns[1]!.toolRuns[0]).toMatchObject({ status, result: { message: "Recorded result" } });
      expect(trace.turns[1]!.trace.toolRuns).toBe(trace.turns[1]!.toolRuns);
      const olderTrace = updateThreadFromStreamChunk(
        trace,
        { type: "trace_update", sessionId, turnId: "turn-2", trace: { toolRuns: [second] } } as never,
        null,
        sessionId,
        null,
      )!;
      expect(olderTrace.turns[1]!.toolRuns).toEqual(trace.turns[1]!.toolRuns);
      expect(olderTrace.turns[1]!.trace.toolRuns).toBe(trace.turns[1]!.toolRuns);
    }
    deliver("tool_result", { ...second, status: "approval_required" });
    expect(deliver("tool_start", second)!.turns[1]!.toolRuns[1]!.status).toBe("started");
  });

  it("preserves selection fields on in-place turn updates and skips no-op trace updates", () => {
    const base = baseThread();
    const current = base as never;

    // A chunk for an older turn must not drag selection or the active leaf to it.
    const withTool = updateThreadFromStreamChunk(
      current,
      {
        type: "tool_start",
        sessionId,
        turnId: "turn-1",
        toolRun: {
          toolRunId: "tool-old",
          turnId: "turn-1",
          toolName: "web.search",
          status: "running",
          startedAt: "2026-05-04T12:00:02.000Z",
        },
      } as never,
      null,
      sessionId,
      null,
    )!;
    expect(withTool.selectedTurnId).toBe("turn-2");
    expect(withTool.activeLeafTurnId).toBe("turn-2");

    // A trace update that changes nothing keeps the thread reference stable.
    const sameTrace = updateThreadFromStreamChunk(
      current,
      { type: "trace_update", sessionId, turnId: "turn-2", trace: { status: "completed" } } as never,
      null,
      sessionId,
      null,
    );
    expect(sameTrace).toBe(current);

    // A real trace change re-allocates the turn but keeps the assistant message
    // identity when its messageId is unchanged.
    const withStatusChange = updateThreadFromStreamChunk(
      current,
      { type: "trace_update", sessionId, turnId: "turn-2", trace: { status: "running" } } as never,
      null,
      sessionId,
      null,
    )!;
    expect(withStatusChange).not.toBe(current);
    expect(withStatusChange.turns[1]?.trace.status).toBe("running");
    expect(withStatusChange.turns[1]?.assistantMessage).toBe(base.turns[1]!.assistantMessage);
  });

  it("updates capability suggestions, user-input waits, and leaves unknown turn chunks unchanged", () => {
    const current = baseThread() as never;
    const withSuggestions = updateThreadFromStreamChunk(
      current,
      {
        type: "capability_upgrade_suggestion",
        sessionId,
        turnId: "turn-2",
        capabilityUpgradeSuggestions: [{ suggestionId: "cap-1", title: "Install helper" }],
      } as never,
      null,
      sessionId,
      null,
    )!;
    expect(withSuggestions.turns[1]?.trace.capabilityUpgradeSuggestions).toEqual([
      { suggestionId: "cap-1", title: "Install helper" },
    ]);

    const withPrompt = updateThreadFromStreamChunk(
      withSuggestions,
      {
        type: "user_input_required",
        sessionId,
        turnId: "turn-2",
        prompt: { promptId: "prompt-1", message: "Need a decision" },
      } as never,
      null,
      sessionId,
      null,
    )!;
    expect(withPrompt.turns[1]?.trace.status).toBe("waiting_for_user_input");
    expect(withPrompt.turns[1]?.trace.pendingUserInput).toEqual({ promptId: "prompt-1", message: "Need a decision" });

    expect(
      updateThreadFromStreamChunk(
        withPrompt,
        { type: "delta", sessionId, turnId: "missing-turn", delta: "ignored" } as never,
        null,
        sessionId,
        null,
      ),
    ).toBe(withPrompt);
    expect(
      updateThreadFromStreamChunk(
        withPrompt,
        { type: "heartbeat", sessionId, turnId: "turn-2" } as never,
        null,
        sessionId,
        null,
      ),
    ).toBe(withPrompt);
    expect(
      updateThreadFromStreamChunk(null, { type: "delta", sessionId, delta: "ignored" } as never, null, sessionId, null),
    ).toBeNull();
  });

  describe("thinking_delta", () => {
    it("accumulates thinking text across chunks for the matching turn", () => {
      const current = baseThread() as never;
      const first = updateThreadFromStreamChunk(
        current,
        { type: "thinking_delta", sessionId, turnId: "turn-2", delta: "Considering the " } as never,
        null,
        sessionId,
        null,
      )!;
      expect(first.turns[1]?.thinking).toBe("Considering the ");

      const second = updateThreadFromStreamChunk(
        first as never,
        { type: "thinking_delta", sessionId, turnId: "turn-2", delta: "options." } as never,
        null,
        sessionId,
        null,
      )!;
      expect(second.turns[1]?.thinking).toBe("Considering the options.");
      // Other turns and fields are untouched.
      expect(second.turns[0]?.thinking).toBeUndefined();
      expect(second.turns[1]?.assistantMessage).toBe(current.turns[1]!.assistantMessage);
    });

    it("caps accumulated thinking at 16k chars, keeping the tail with a head-truncation marker", () => {
      const current = baseThread() as never;
      const firstChunk = "a".repeat(15_990);
      const withFirstChunk = updateThreadFromStreamChunk(
        current,
        { type: "thinking_delta", sessionId, turnId: "turn-2", delta: firstChunk } as never,
        null,
        sessionId,
        null,
      )!;
      expect(withFirstChunk.turns[1]?.thinking).toHaveLength(15_990);

      // Push well past the cap: the combined length before capping is
      // 15_990 + 500 = 16_490, comfortably over 16_000.
      const overflowChunk = "b".repeat(500);
      const withOverflow = updateThreadFromStreamChunk(
        withFirstChunk as never,
        { type: "thinking_delta", sessionId, turnId: "turn-2", delta: overflowChunk } as never,
        null,
        sessionId,
        null,
      )!;
      const capped = withOverflow.turns[1]?.thinking ?? "";
      expect(capped.length).toBeLessThanOrEqual(16_000);
      expect(capped.startsWith("… ")).toBe(true);
      // The freshest reasoning (the tail, ending in the overflow chunk) survives.
      expect(capped.endsWith("b".repeat(500))).toBe(true);
      // The oldest "a" characters were dropped to make room.
      expect(capped.includes("a".repeat(15_990))).toBe(false);
    });

    it("keeps many small streamed thinking chunks within the 16k cap", () => {
      let thread = baseThread() as never;
      for (let index = 0; index < 40; index += 1) {
        thread = updateThreadFromStreamChunk(
          thread,
          { type: "thinking_delta", sessionId, turnId: "turn-2", delta: "c".repeat(500) } as never,
          null,
          sessionId,
          null,
        ) as never;
      }
      const stored = (thread as { turns: Array<{ thinking?: string }> }).turns[1]?.thinking ?? "";
      expect(stored.length).toBeLessThanOrEqual(16_000);
      expect(stored.endsWith("c".repeat(500))).toBe(true);
    });

    it("no-ops for an unknown turnId", () => {
      const current = baseThread() as never;
      const result = updateThreadFromStreamChunk(
        current,
        { type: "thinking_delta", sessionId, turnId: "missing-turn", delta: "ignored" } as never,
        null,
        sessionId,
        null,
      );
      expect(result).toBe(current);
    });
  });
});
