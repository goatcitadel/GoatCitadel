import { describe, expect, it, vi } from "vitest";
import type { ChatStreamChunkDraft, ChatTurnTraceRecord } from "@goatcitadel/contracts";
import { HEARTBEAT_PERMISSION_PROFILE_ID } from "@goatcitadel/contracts";
import { ChatSteerService } from "./chat-steer-service.js";
import type { ChatTurnAgentRunnerInput } from "./chat-turn-agent-runner.js";
import { ChatTurnExecutionRegistry } from "./chat-turn-execution-registry.js";
import type { ChatTurnStreamHost } from "./chat-turn-stream-service.js";
import { DailySpendingLimitError } from "./daily-spending-limit.js";
import { LlmDispatchGuardRejectedError } from "./llm-dispatch-guard.js";
import { routeWithModelRouter } from "./model-router-decision-service.js";

const { isChatTurnCancelledErrorMock } = vi.hoisted(() => ({
  isChatTurnCancelledErrorMock: vi.fn(
    (error: unknown) => error instanceof Error && error.name === "ProviderCancelledError",
  ),
}));

vi.mock("./chat-turn-helpers.js", () => ({
  buildDelegationFailureGuidance: () => "fallback guidance",
  buildEmptyAssistantTurnFallbackText: () => "Recovered empty assistant output.",
  buildIncompleteDelegatedTraceFailureGuidance: (failure: { failureClass?: string } | undefined) =>
    failure?.failureClass === "tool_run_budget_exceeded"
      ? "continue from gathered leads guidance"
      : "fallback guidance",
  ChatTurnCancelledError: class ChatTurnCancelledError extends Error {},
  dedupeChatCitations: (items: unknown[]) => items,
  isIncompleteDelegatedTraceFailure: (failure: { failureClass?: string } | undefined) =>
    failure?.failureClass === "tool_run_budget_exceeded",
  isChatTurnCancelledError: isChatTurnCancelledErrorMock,
  readDurableCancellation: () => undefined,
  readDurableRecoveryInterruption: () => undefined,
  mergeExecutionPlanStepStatuses: (_steps: unknown, next: unknown) => next,
  patchChatTurnTraceIfStatus: (
    repository: {
      get(turnId: string): ChatTurnTraceRecord;
      patch(turnId: string, input: Partial<ChatTurnTraceRecord>): ChatTurnTraceRecord;
      patchIfStatus?: (
        turnId: string,
        expected: ChatTurnTraceRecord["status"][],
        input: Partial<ChatTurnTraceRecord>,
      ) => ChatTurnTraceRecord | undefined;
    },
    turnId: string,
    expected: ChatTurnTraceRecord["status"][],
    input: Partial<ChatTurnTraceRecord>,
  ) => {
    const patched = repository.patchIfStatus
      ? repository.patchIfStatus(turnId, expected, input)
      : repository.patch(turnId, input);
    if (!patched) {
      throw new Error(`Chat turn ${turnId} completion lost lifecycle ownership.`);
    }
    return patched;
  },
  tryPatchChatTurnTraceIfStatus: (
    repository: {
      get(turnId: string): ChatTurnTraceRecord;
      patch(turnId: string, input: Partial<ChatTurnTraceRecord>): ChatTurnTraceRecord;
      patchIfStatus?: (
        turnId: string,
        expected: ChatTurnTraceRecord["status"][],
        input: Partial<ChatTurnTraceRecord>,
      ) => ChatTurnTraceRecord | undefined;
    },
    turnId: string,
    expected: ChatTurnTraceRecord["status"][],
    input: Partial<ChatTurnTraceRecord>,
  ) => {
    const current = repository.get(turnId);
    if (!expected.includes(current.status)) {
      return { patched: false, trace: current };
    }
    const patched = repository.patchIfStatus
      ? repository.patchIfStatus(turnId, expected, input)
      : repository.patch(turnId, input);
    return patched ? { patched: true, trace: patched } : { patched: false, trace: repository.get(turnId) };
  },
  renderExecutionPlanAsMarkdown: () => "execution plan",
  splitIntoChunks: (value: string) => [value],
  toTitleCase: (value: string) => value,
  truncateSummaryLine: (value: string) => value,
}));

vi.mock("./chat-turn-realtime.js", () => ({
  buildChatTurnRealtimeOptions: () => undefined,
}));

const {
  collectOrchestrationToolRuns,
  executeDelegatedPlanStep,
  executePreparedModeOrchestration,
  isTerminalSynthesisStep,
  streamPreparedAgentChatTurn,
} = await import("./chat-turn-stream-service.js");

// Unmocked on purpose: IMPORTANT-1 coverage below drives the real
// `executePreparedAgentChatTurnBackground` re-emit loop (not a stubbed
// `streamPreparedAgentChatTurn`) so a regression that drops a chunk type from
// that loop's manual `if (chunk.type === ...)` guards is actually caught.
const { executePreparedAgentChatTurnBackground } = await import("./chat-turn-dispatch-service.js");

function createTestStreamRegistration() {
  return new ChatTurnExecutionRegistry().registerActiveStream("session-1", "turn-1", 0);
}

describe("streamPreparedAgentChatTurn", () => {
  it("parks a confirmed durable delegation without inventing an empty completion", async () => {
    const host = createHost();
    host.turnRuntime.runStream = vi.fn(async function* () {
      const trace = host.storage.chatTurnTraces.patch("turn-1", {
        status: "waiting_for_tool",
        durable: { runId: "parent-run", status: "running" },
        routing: { confirmedDelegation: { runId: "delegation-run", proposalId: "stored-plan", waiting: true } },
      });
      yield { type: "trace_update" as const, sessionId: "session-1", turnId: "turn-1", trace };
    });
    const chunks = [];
    for await (const chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "Use a QA specialist" },
      createPreparedTurn(),
      "chat_thread_turn_appended",
      undefined,
      {
        deferGeneralPostCommit: true,
        canonicalWriteFence: async (work) => await work(),
      },
    ))
      chunks.push(chunk);
    expect(host.storage.chatTurnTraces.get("turn-1").status).toBe("waiting_for_tool");
    expect(host.ingestEvent).not.toHaveBeenCalled();
    expect(chunks.filter((chunk) => ["delta", "message_done", "done"].includes(chunk.type))).toEqual([]);
    expect(chunks.some((chunk) => chunk.type === "trace_update" && chunk.trace.status === "waiting_for_tool")).toBe(
      true,
    );
    expect(host.updateActiveLeafOrThrow).toHaveBeenCalledWith("session-1", "turn-0", "turn-1");
  });

  it("commits verified worker output through Chat without a second local, council, or delegated execution", async () => {
    const host = createHost();
    const prepared = createPreparedTurn({ subagentPolicy: "auto_when_useful" });
    const drain = vi.spyOn(host.steerService, "drainPending");
    const closeSteers = vi.spyOn(host.steerService, "closeActiveTurn");
    let insideFence = 0;
    const canonicalWriteFence = async <T>(work: () => T | Promise<T>): Promise<Awaited<T>> => {
      insideFence++;
      try {
        return await work();
      } finally {
        insideFence--;
      }
    };
    const recordAssistantCommit = vi.fn(async () => {
      expect(insideFence).toBeGreaterThan(0);
    });
    const chunks = [];
    for await (const chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "hello", modelCouncil: { enabled: true } } as never,
      prepared,
      "chat_thread_turn_appended",
      undefined,
      {
        canonicalWriteFence,
        deferGeneralPostCommit: true,
        remoteWorkerExecution: {
          taskId: "worker-generated-task",
          async *stream({ canonicalWriteFence: fence }) {
            await fence(() => undefined);
            expect(
              host.steerService.enqueue({
                sessionId: "session-1",
                expectedTurnId: "turn-1",
                instruction: "Changed instructions",
              }),
            ).toMatchObject({
              accepted: false,
              turnId: "turn-1",
              reason: expect.stringContaining("saved instructions"),
            });
            yield {
              type: "usage",
              sessionId: "session-1",
              turnId: "turn-1",
              usage: { inputTokens: 12, outputTokens: 8, costUsd: 0.002 },
              modelUsageEventIds: ["worker-usage"],
            };
            yield {
              type: "message_done",
              sessionId: "session-1",
              turnId: "turn-1",
              messageId: "assistant-1",
              content: "Verified worker answer.",
            };
          },
          recordAssistantCommit,
        },
      },
    ))
      chunks.push(chunk);
    expect(host.turnRuntime.runStream).not.toHaveBeenCalled();
    expect(host.resolvePreparedTurnOrchestration).not.toHaveBeenCalled();
    expect(host.createChatCompletion).not.toHaveBeenCalled();
    expect(host.agentSendChatMessage).not.toHaveBeenCalled();
    expect(host.agentSendChatMessageStream).not.toHaveBeenCalled();
    expect(drain).not.toHaveBeenCalled();
    expect(closeSteers).toHaveBeenCalledExactlyOnceWith({
      sessionId: "session-1",
      turnId: "turn-1",
      reason: "This reply is finishing. Send your note as a new message.",
    });
    expect(recordAssistantCommit).toHaveBeenCalledExactlyOnceWith("assistant-1", "Verified worker answer.");
    expect(host.ingestEvent).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        eventId: "assistant-1",
        message: { role: "assistant", content: "Verified worker answer." },
        taskId: "worker-generated-task",
        usage: expect.objectContaining({ canonicalUsageEventIds: ["worker-usage"] }),
      }),
      expect.objectContaining({ onCommit: expect.any(Function) }),
    );
    expect(host.storage.chatTurnTraces.get("turn-1")).toMatchObject({
      status: "completed",
      assistantMessageId: "assistant-1",
      usage: { inputTokens: 12, outputTokens: 8, costUsd: 0.002 },
      completion: { status: "complete", repaired: false },
    });
    expect(chunks.filter((chunk) => chunk.type === "message_done")).toHaveLength(1);
  });

  it("rejects a worker completion with a different caller-selected task before invoking either runner", async () => {
    const host = createHost();
    const recordAssistantCommit = vi.fn();
    const stream = vi.fn(async function* () {});
    const consume = async () => {
      for await (const _chunk of streamPreparedAgentChatTurn(
        host,
        "session-1",
        { content: "hello", policyTaskId: "caller-task" },
        createPreparedTurn(),
        "chat_thread_turn_appended",
        undefined,
        {
          canonicalWriteFence: async (work) => await work(),
          deferGeneralPostCommit: true,
          remoteWorkerExecution: { taskId: "other-task", stream, recordAssistantCommit },
        },
      )) {
        /* drain */
      }
    };
    await expect(consume()).rejects.toThrow("task differs from its admitted execution");
    expect(stream).not.toHaveBeenCalled();
    expect(host.turnRuntime.runStream).not.toHaveBeenCalled();
    expect(host.ingestEvent).not.toHaveBeenCalled();
  });

  it("rejects empty worker output instead of manufacturing a completed Chat answer", async () => {
    const host = createHost();
    const recordAssistantCommit = vi.fn();
    const consume = async () => {
      for await (const chunk of streamPreparedAgentChatTurn(
        host,
        "session-1",
        { content: "hello" },
        createPreparedTurn(),
        "chat_thread_turn_appended",
        undefined,
        {
          canonicalWriteFence: async (work) => await work(),
          deferGeneralPostCommit: true,
          remoteWorkerExecution: { taskId: "worker-generated-task", async *stream() {}, recordAssistantCommit },
        },
      ))
        expect(chunk.type).not.toBe("message_done");
    };
    await expect(consume()).rejects.toThrow("no verified response");
    expect(recordAssistantCommit).not.toHaveBeenCalled();
    expect(host.ingestEvent).not.toHaveBeenCalled();
  });

  it("collects child turn tool runs in delegation step order", async () => {
    const host = createHost();
    host.storage.chatDelegationSteps.listByRun = vi.fn(() => [
      { stepId: "step-1", childTurnId: "child-2" },
      { stepId: "step-2" },
      { stepId: "step-3", childTurnId: "child-1" },
    ]) as never;
    host.storage.chatToolRuns.listByTurnIds = vi.fn(
      () =>
        new Map([
          ["child-1", [{ toolRunId: "run-child-1", toolName: "browser.search", status: "executed" }]],
          ["child-2", [{ toolRunId: "run-child-2", toolName: "memory.search", status: "executed" }]],
        ]),
    ) as never;

    expect((await collectOrchestrationToolRuns(host, "run-1")).map((toolRun) => toolRun.toolRunId)).toEqual([
      "run-child-2",
      "run-child-1",
    ]);
  });

  it("executes delegated steps through a child session with filtered prompt-lab local tools", async () => {
    const host = createHost();
    host.resolveToolPolicyContext = vi.fn((input) => ({
      operatorId: input.operatorId,
      authActorId: input.authActorId,
      authActorSource: input.authActorSource,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      taskId: input.taskId,
      runId: input.runId,
      surface: input.surface,
      permissionProfileId: input.permissionProfileId,
      localOperatorOverrideId: input.localOperatorOverrideId,
    }));
    host.agentSendChatMessage = vi.fn(async () => ({
      sessionId: "delegate-session",
      userMessage: { messageId: "delegate-user" },
      assistantMessage: {
        messageId: "delegate-assistant",
        content: "Reviewed the release notes and produced the final synthesis.",
      },
      turnId: "delegate-turn",
      trace: {
        turnId: "delegate-turn",
        sessionId: "delegate-session",
        status: "completed",
        model: "delegate-model",
        routing: { effectiveProviderId: "delegate-provider" },
      },
      citations: [{ citationId: "citation-1", title: "Release notes" }],
      routing: { effectiveProviderId: "delegate-provider" },
    })) as never;
    const prepared = createPreparedTurn({ mode: "cowork", normalizationProfile: "prompt_pack_harness" });
    const abortController = new AbortController();

    const result = await executeDelegatedPlanStep(host, prepared, {
      ...createDelegatedStepInput(),
      priorSteps: [
        {
          stepId: "planner",
          role: "planner",
          index: 0,
          status: "completed",
          output: "Planner output with concrete handoff.",
          summary: "Planner summary",
        },
      ],
      operatorId: "operator-1",
      authActorId: "operator-1",
      authActorSource: "token",
      permissionProfileId: "profile-parent",
      localOperatorOverrideId: "override-parent",
      policyContext: {
        permissionProfileId: "profile-parent",
        agentCeiling: { version: 1, layers: [{ source: "agent:lead@2", allow: ["fs.read"] }] },
      },
      signal: abortController.signal,
    } as never);

    const delegatedRequest = vi.mocked(host.agentSendChatMessage).mock.calls[0]?.[1] as {
      content: string;
      permissionProfileId?: string;
      localOperatorOverrideId?: string;
      policyRunId?: string;
      policyTaskId?: string;
      parentDelegationStepId?: string;
    };
    expect(host.resolveToolPolicyContext).toHaveBeenCalledWith(
      expect.objectContaining({
        permissionProfileId: "profile-parent",
        localOperatorOverrideId: "override-parent",
        taskId: "chat-orchestration:turn-1",
        runId: "run-1",
      }),
    );
    expect(host.createChatSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "default",
        title: "Delegate · synthesis",
        mode: "cowork",
      }),
    );
    expect(host.updateChatSessionPrefs).toHaveBeenCalledWith(
      "delegate-session",
      expect.objectContaining({
        orchestrationEnabled: false,
        subagentPolicy: "off",
        providerId: "delegate-provider",
        model: "delegate-model",
      }),
    );
    expect(delegatedRequest.content).toContain("Prior handoffs");
    expect(delegatedRequest.content).toContain("browser.search");
    expect(delegatedRequest.content).not.toContain("file.find");
    expect(delegatedRequest).toHaveProperty("policyContext.agentCeiling", {
      version: 1,
      layers: [{ source: "agent:lead@2", allow: ["fs.read"] }],
    });
    expect(delegatedRequest.permissionProfileId).toBe("profile-parent");
    expect(delegatedRequest.localOperatorOverrideId).toBe("override-parent");
    expect(delegatedRequest.policyRunId).toBe("run-1");
    expect(delegatedRequest.policyTaskId).toBe("chat-orchestration:turn-1");
    expect(delegatedRequest.parentDelegationStepId).toBe("run-1:orch-step-synthesis");
    expect(vi.mocked(host.agentSendChatMessage).mock.calls[0]?.[2]).toEqual({ abortSignal: abortController.signal });
    expect(result).toEqual(
      expect.objectContaining({
        status: "completed",
        providerId: "delegate-provider",
        model: "delegate-model",
        childSessionId: "delegate-session",
        childTurnId: "delegate-turn",
        citations: [expect.objectContaining({ citationId: "citation-1" })],
      }),
    );
  });

  it("labels delegated timeout failures before provider results with recovery guidance", async () => {
    const host = createHost();
    host.agentSendChatMessage = vi.fn(async () => {
      throw new Error("deadline exceeded before provider result");
    }) as never;

    const result = await executeDelegatedPlanStep(host, createPreparedTurn({ mode: "cowork" }), {
      ...createDelegatedStepInput(),
      step: {
        ...createDelegatedStepInput().step,
        role: "researcher",
        delegatedRole: "researcher",
      },
    } as never);

    expect(result).toEqual(
      expect.objectContaining({
        status: "failed",
        summary: "researcher failed",
        error: "deadline exceeded before provider result",
        failureGuidance: "fallback guidance",
        childSessionId: "delegate-session",
      }),
    );
    expect(host.recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "orchestration.step.timeout_without_provider_result",
        runtimeError: expect.objectContaining({
          retryable: true,
        }),
        context: expect.objectContaining({
          delegatedDispatchStarted: true,
          delegatedResponseReceived: false,
          timeoutClassification: "timeout_without_provider_result",
        }),
      }),
    );
  });

  it("rethrows durable workflow timeouts from delegated steps before fallback or synthesis", async () => {
    const host = createHost();
    const timeout = Object.assign(new Error("durable workflow timed out"), {
      name: "DurableWorkflowTimeoutError",
    });
    host.agentSendChatMessage = vi.fn(async () => {
      throw timeout;
    }) as never;

    await expect(
      executeDelegatedPlanStep(host, createPreparedTurn({ mode: "cowork" }), createDelegatedStepInput() as never),
    ).rejects.toBe(timeout);

    expect(host.recordDevDiagnostic).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "orchestration.step.timeout_without_provider_result" }),
    );
  });

  it.each(["ModelUsageDispatchUncertainError", "ModelUsageSettlementError", "ModelUsageDispatchPersistenceError"])(
    "rethrows %s from delegated execution without committing a failed-step projection",
    async (errorName) => {
      const host = createHost();
      const accountingError = Object.assign(new Error(`canonical accounting failure: ${errorName}`), {
        name: errorName,
      });
      host.agentSendChatMessage = vi.fn(async () => {
        throw accountingError;
      }) as never;

      await expect(
        executeDelegatedPlanStep(host, createPreparedTurn({ mode: "cowork" }), createDelegatedStepInput() as never),
      ).rejects.toBe(accountingError);

      expect(host.recordDevDiagnostic).not.toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.stringMatching(/orchestration\.step\.(failed|timeout)_before_result/),
        }),
      );
    },
  );

  it("marks a delegated step that the daily spending limit stopped", async () => {
    const host = createHost();
    const message = "Today's spending limit is reached.";
    host.agentSendChatMessage = vi.fn(async () => ({
      sessionId: "delegate-session",
      userMessage: { messageId: "delegate-user" },
      assistantMessage: { messageId: "delegate-assistant", content: "Notes gathered so far." },
      turnId: "delegate-turn",
      trace: {
        turnId: "delegate-turn",
        sessionId: "delegate-session",
        status: "partial",
        failure: { failureClass: "budget_exceeded", message, retryable: true },
      },
      citations: [],
    })) as never;
    await expect(
      executeDelegatedPlanStep(host, createPreparedTurn({ mode: "cowork" }), createDelegatedStepInput() as never),
    ).resolves.toMatchObject({ output: "Notes gathered so far.", spendingRefusal: message });
  });

  it("converts delegated child failure responses into failed step results with guidance", async () => {
    const host = createHost();
    host.agentSendChatMessage = vi.fn(async () => ({
      sessionId: "delegate-session",
      userMessage: { messageId: "delegate-user" },
      assistantMessage: undefined,
      turnId: "delegate-turn-failed",
      trace: {
        turnId: "delegate-turn-failed",
        sessionId: "delegate-session",
        status: "failed",
        model: "delegate-model",
        failure: {
          failureClass: "tool_failed",
          message: "delegate tool failed",
          retryable: true,
        },
      },
      citations: [],
      routing: { effectiveProviderId: "delegate-provider" },
    })) as never;

    const result = await executeDelegatedPlanStep(host, createPreparedTurn({ mode: "cowork" }), {
      ...createDelegatedStepInput(),
      step: {
        ...createDelegatedStepInput().step,
        role: "qa-validator",
        delegatedRole: "qa-validator",
      },
    } as never);

    expect(result).toEqual(
      expect.objectContaining({
        status: "failed",
        output: "delegate tool failed",
        error: "delegate tool failed",
        failureGuidance: "fallback guidance",
        childTurnId: "delegate-turn-failed",
      }),
    );
  });

  it("does not treat child tool-budget traces as clean completed delegated steps", async () => {
    const host = createHost();
    host.agentSendChatMessage = vi.fn(async () => ({
      sessionId: "delegate-session",
      userMessage: { messageId: "delegate-user" },
      assistantMessage: {
        messageId: "delegate-assistant",
        content: "Strong leads gathered; hours and email still need verification.",
      },
      turnId: "delegate-turn-budget",
      trace: {
        turnId: "delegate-turn-budget",
        sessionId: "delegate-session",
        status: "completed",
        model: "delegate-model",
        failure: {
          failureClass: "tool_run_budget_exceeded",
          message: "Tool run budget exceeded for this turn after 7 tool calls.",
          retryable: true,
        },
      },
      citations: [],
      routing: { effectiveProviderId: "delegate-provider" },
    })) as never;

    const result = await executeDelegatedPlanStep(host, createPreparedTurn({ mode: "cowork" }), {
      ...createDelegatedStepInput(),
      step: {
        ...createDelegatedStepInput().step,
        role: "researcher",
        delegatedRole: "researcher",
      },
    } as never);

    expect(result).toEqual(
      expect.objectContaining({
        status: "failed",
        output: "Strong leads gathered; hours and email still need verification.",
        error: "Tool run budget exceeded for this turn after 7 tool calls.",
        failureGuidance: "continue from gathered leads guidance",
        childTurnId: "delegate-turn-budget",
      }),
    );
  });

  it("records delegated aborts before dispatch without calling the child turn runtime", async () => {
    const host = createHost();
    const controller = new AbortController();
    controller.abort(new Error("operator stopped delegation"));

    const result = await executeDelegatedPlanStep(host, createPreparedTurn({ mode: "cowork" }), {
      ...createDelegatedStepInput(),
      signal: controller.signal,
    } as never);

    expect(host.agentSendChatMessage).not.toHaveBeenCalled();
    expect(result).toEqual(
      expect.objectContaining({
        status: "cancelled",
        summary: "synthesis cancelled",
        error: "turn-1",
        childSessionId: "delegate-session",
      }),
    );
    expect(host.recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "orchestration.step.cancelled_before_result",
        runtimeStatus: "cancelled",
        context: expect.objectContaining({
          delegatedDispatchStarted: false,
          delegatedResponseReceived: false,
        }),
      }),
    );
  });

  it.each(["DurableWorkerInterruptionError", "DurableRunPausedError", "DurableRunCancelledError"])(
    "rethrows %s from the delegated canonical write fence",
    async (errorName) => {
      const host = createHost();
      const controlError = new Error(`delegated control signal: ${errorName}`);
      controlError.name = errorName;
      let fenceCalls = 0;
      const canonicalWriteFence = <T>(work: () => T): T => {
        fenceCalls += 1;
        if (fenceCalls === 2) {
          throw controlError;
        }
        return work();
      };

      await expect(
        executeDelegatedPlanStep(host, createPreparedTurn({ mode: "cowork" }), {
          ...createDelegatedStepInput(),
          canonicalWriteFence,
        } as never),
      ).rejects.toBe(controlError);
      expect(host.agentSendChatMessage).not.toHaveBeenCalled();
    },
  );

  it("marks empty-output stream recovery as repaired in both the trace and message_done", async () => {
    const host = createHost();
    const chunks = [];

    for await (const chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "hello", mode: "chat" } as never,
      createPreparedTurn(),
      "chat_thread_turn_appended",
    )) {
      chunks.push(chunk);
    }

    const messageDone = chunks.find((chunk) => chunk.type === "message_done");
    const traceUpdate = [...chunks].reverse().find((chunk) => chunk.type === "trace_update");

    expect(messageDone).toEqual(
      expect.objectContaining({
        type: "message_done",
        content: "Recovered empty assistant output.",
        repaired: true,
        repair: {
          applied: true,
          kind: "deterministic_empty_output_synthesis",
          source: "stream_layer",
          preRepairContent: "",
          postRepairContent: "Recovered empty assistant output.",
        },
      }),
    );
    expect(traceUpdate).toEqual(
      expect.objectContaining({
        type: "trace_update",
        trace: expect.objectContaining({
          completion: expect.objectContaining({
            status: "complete",
            repaired: true,
            repair: expect.objectContaining({
              applied: true,
              kind: "deterministic_empty_output_synthesis",
              source: "stream_layer",
            }),
          }),
        }),
      }),
    );
    expect(host.storage.chatTurnTraces.get("turn-1").completion).toEqual({
      status: "complete",
      repaired: true,
      repair: {
        applied: true,
        kind: "deterministic_empty_output_synthesis",
        source: "stream_layer",
        preRepairContent: "",
        postRepairContent: "Recovered empty assistant output.",
      },
    });
    expect(host.hooksService.runInlineHooks).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: "before_message_write",
        payload: expect.objectContaining({
          turnId: "turn-1",
          messageId: "assistant-1",
          contentLength: "Recovered empty assistant output.".length,
          stream: true,
        }),
      }),
    );
    expect(host.hooksService.enqueueAfterHooks).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: "agent_end",
        payload: expect.objectContaining({
          turnId: "turn-1",
          status: "completed",
          stream: true,
          repaired: true,
        }),
      }),
    );
    expect(chunks.at(-1)).toEqual(
      expect.objectContaining({
        type: "done",
      }),
    );
  });

  it("commits the minimal terminal completion when a system-heartbeat runner leaves the trace active", async () => {
    const host = createHost();
    host.turnRuntime.runStream = vi.fn(async function* () {
      yield {
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "assistant-1",
        content: '{"notify":false}',
      };
      expect(host.storage.chatTurnTraces.get("turn-1").status).toBe("running");
    }) as never;
    const prepared = createPreparedTurn() as unknown as Record<string, unknown>;
    prepared.serverOnlyPosture = {
      kind: "system_heartbeat",
      actorId: "system-heartbeat",
      operation: "chat_system_heartbeat",
      occurrenceId: "heartbeat-occurrence-1",
      claimSha256: "a".repeat(64),
      durableRunId: "run-1",
    };

    for await (const _chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "heartbeat", mode: "chat", permissionProfileId: HEARTBEAT_PERMISSION_PROFILE_ID } as never,
      prepared as never,
      "chat_thread_turn_appended",
    )) {
      // drain
    }

    expect(host.turnRuntime.runStream).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: prepared.workspaceId,
        serverOnlyPosture: prepared.serverOnlyPosture,
      }),
    );
    expect(host.storage.chatTurnTraces.get("turn-1")).toMatchObject({
      status: "completed",
      assistantMessageId: "assistant-1",
    });
    expect(host.storage.chatTurnTraces.get("turn-1").completion).toEqual({
      status: "complete",
      repaired: false,
    });
    expect(Object.keys(host.storage.chatTurnTraces.get("turn-1").completion ?? {}).sort()).toEqual([
      "repaired",
      "status",
    ]);
  });

  describe("answer review", () => {
    function answeringHost(answer = "Paris is the capital of France.") {
      const host = createHost();
      host.turnRuntime.runStream = vi.fn(async function* () {
        host.storage.chatTurnTraces.patch("turn-1", {
          status: "completed",
          routing: { effectiveProviderId: "openai", effectiveModel: "gpt-5.4" },
        });
        yield { type: "delta", sessionId: "session-1", turnId: "turn-1", messageId: "assistant-1", delta: answer };
        yield {
          type: "message_done",
          sessionId: "session-1",
          turnId: "turn-1",
          messageId: "assistant-1",
          content: answer,
        };
      }) as never;
      return host;
    }

    function preparedWithReview(depth: "off" | "standard" | "strict") {
      const prepared = createPreparedTurn() as unknown as { prefs: Record<string, unknown> };
      prepared.prefs.orchestrationReviewDepth = depth;
      return prepared as never;
    }

    async function drain(
      host: ReturnType<typeof createHost>,
      prepared: never,
      onChunk?: (chunk: ChatStreamChunkDraft) => void,
    ) {
      const chunks: ChatStreamChunkDraft[] = [];
      for await (const chunk of streamPreparedAgentChatTurn(
        host,
        "session-1",
        { content: "What is the capital of France?", mode: "chat" } as never,
        prepared,
        "chat_thread_turn_appended",
      )) {
        chunks.push(chunk);
        onChunk?.(chunk);
      }
      return chunks;
    }

    it("does not call the reviewer when review is off", async () => {
      const host = answeringHost();
      const chunks = await drain(host, preparedWithReview("off"));
      expect(host.createChatCompletion).not.toHaveBeenCalled();
      expect(host.storage.chatTurnTraces.get("turn-1").reflection?.answerReview).toBeUndefined();
      expect(
        chunks.some(
          (chunk) => chunk.type === "trace_update" && chunk.trace.reflection?.answerReview?.outcome === "running",
        ),
      ).toBe(false);
    });

    it("streams a running review before the reviewer call and replaces it with the saved verdict", async () => {
      const host = answeringHost();
      const seenBeforeReview: string[] = [];
      let chunks: Awaited<ReturnType<typeof drain>> = [];
      const collected: typeof chunks = [];
      host.createChatCompletion = vi.fn(async () => {
        seenBeforeReview.push(
          ...collected
            .filter((chunk) => chunk.type === "trace_update")
            .map((chunk) =>
              chunk.type === "trace_update" ? (chunk.trace.reflection?.answerReview?.outcome ?? "") : "",
            ),
        );
        return { choices: [{ index: 0, message: { content: '{"verdict":"pass","issues":[]}' } }] };
      }) as never;

      chunks = await drain(host, preparedWithReview("standard"), (chunk) => collected.push(chunk));

      expect(seenBeforeReview).toContain("running");
      const reviewUpdates = chunks
        .filter((chunk) => chunk.type === "trace_update" && chunk.trace.reflection?.answerReview)
        .map((chunk) => (chunk.type === "trace_update" ? chunk.trace.reflection?.answerReview?.outcome : undefined));
      expect(reviewUpdates[0]).toBe("running");
      expect(reviewUpdates.at(-1)).toBe("passed");
      // The saved trace never keeps the live-only running outcome.
      expect(host.storage.chatTurnTraces.get("turn-1").reflection?.answerReview?.outcome).toBe("passed");
    });

    it("reviews the answer before the assistant message is written and records the verdict", async () => {
      const host = answeringHost();
      const order: string[] = [];
      host.createChatCompletion = vi.fn(async () => {
        order.push("review");
        return { choices: [{ index: 0, message: { content: '{"verdict":"pass","issues":[]}' } }] };
      }) as never;
      const ingest = host.ingestEvent as ReturnType<typeof vi.fn>;
      const originalIngest = ingest.getMockImplementation()!;
      ingest.mockImplementation(async (...args: unknown[]) => {
        order.push("ingest");
        return originalIngest(...(args as Parameters<typeof originalIngest>));
      });

      const chunks = await drain(host, preparedWithReview("standard"));

      expect(order).toEqual(["review", "ingest"]);
      expect(host.createChatCompletion).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: "openai", model: "gpt-5.4", stream: false }),
        expect.objectContaining({ utilityKind: "chat_answer_review", turnId: "turn-1" }),
      );
      expect(host.storage.chatTurnTraces.get("turn-1").reflection?.answerReview).toMatchObject({
        depth: "standard",
        outcome: "passed",
        action: "recorded",
      });
      expect(chunks.find((chunk) => chunk.type === "message_done")).toMatchObject({
        content: "Paris is the capital of France.",
      });
      expect(host.storage.chatTurnTraces.get("turn-1")).toMatchObject({
        status: "completed",
        assistantMessageId: "assistant-1",
      });
    });

    it("completes the turn and records review unavailable when the reviewer fails", async () => {
      const host = answeringHost();
      host.createChatCompletion = vi.fn(async () => {
        throw new Error("provider timeout");
      }) as never;

      const chunks = await drain(host, preparedWithReview("standard"));

      expect(chunks.find((chunk) => chunk.type === "message_done")).toMatchObject({
        content: "Paris is the capital of France.",
      });
      expect(chunks.some((chunk) => chunk.type === "error")).toBe(false);
      expect(host.storage.chatTurnTraces.get("turn-1")).toMatchObject({
        status: "completed",
        reflection: { answerReview: { outcome: "unavailable", reason: "The reviewer call timed out." } },
      });
    });

    it("appends strict review issues to the streamed and persisted answer", async () => {
      const host = answeringHost();
      host.createChatCompletion = vi.fn(async () => ({
        choices: [{ index: 0, message: { content: '{"verdict":"issues","issues":["No source supports this."]}' } }],
      })) as never;

      const chunks = await drain(host, preparedWithReview("strict"));

      const messageDone = chunks.find((chunk) => chunk.type === "message_done") as { content: string };
      expect(messageDone.content).toMatch(/^Paris is the capital of France\.\n\n---\n\*\*Review notes:\*\*/);
      expect(messageDone.content).toContain("- No source supports this.");
      const deltas = chunks
        .filter((chunk) => chunk.type === "delta")
        .map((chunk) => (chunk as { delta: string }).delta);
      expect(deltas.join("")).toBe(messageDone.content);
      const ingested = (host.ingestEvent as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as {
        message: { content: string };
      };
      expect(ingested.message.content).toBe(messageDone.content);
      expect(host.storage.chatTurnTraces.get("turn-1").reflection?.answerReview).toMatchObject({
        depth: "strict",
        outcome: "issues_found",
        action: "noted_in_answer",
        issues: ["No source supports this."],
      });
    });
  });

  it("keeps the runner's saved citations when an approval-resumed segment streams none", async () => {
    const host = createHost();
    const earlierSource = {
      citationId: "search-run-0",
      url: "https://www.pewresearch.org/2025/05/08/americans-trust-in-one-another/",
      title: "Americans' Declining Trust in Each Other",
      sourceType: "web" as const,
    };
    // The resumed segment only ran documents.create; the runner re-derived the earlier search
    // sources from persisted tool runs and saved them on its terminal trace without streaming them.
    host.turnRuntime.runStream = vi.fn(async function* () {
      host.storage.chatTurnTraces.patch("turn-1", { citations: [earlierSource] });
      yield {
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "assistant-1",
        content: "Here is the PDF.",
      };
    }) as never;

    for await (const _chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "Research it and put the results into a pdf", mode: "chat" } as never,
      createPreparedTurn(),
      "chat_thread_turn_appended",
    )) {
      // drain
    }

    expect(host.storage.chatTurnTraces.get("turn-1").citations).toEqual([earlierSource]);
  });

  it("persists linked assistant output after an earlier retry branch was selected before dispatch", async () => {
    const host = createHost();
    let activeLeafTurnId = "turn-1";
    host.updateActiveLeafOrThrow = vi.fn((_sessionId, expectedActiveLeafTurnId, nextActiveLeafTurnId) => {
      if (activeLeafTurnId === nextActiveLeafTurnId) return;
      if (activeLeafTurnId !== expectedActiveLeafTurnId) {
        throw new Error("retry branch selection drifted after provider dispatch");
      }
      activeLeafTurnId = nextActiveLeafTurnId;
    });
    host.turnRuntime.runStream = vi.fn(async function* () {
      yield {
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "assistant-1",
        content: "RETRY_OK",
      };
    }) as never;
    const prepared = createPreparedTurn() as ReturnType<typeof createPreparedTurn> & {
      branchSelectionBaseTurnId?: string;
    };
    prepared.branchKind = "retry";
    prepared.sourceTurnId = "turn-earlier-source";
    prepared.parentTurnId = "turn-source-parent";
    prepared.branchSelectionBaseTurnId = "turn-later-active-leaf";
    // Durable admission has already persisted the retry trace and selected it
    // as the active leaf before this worker is allowed to call the provider.
    host.storage.chatTurnTraces.patch("turn-1", {
      branchKind: prepared.branchKind,
      sourceTurnId: prepared.sourceTurnId,
      parentTurnId: prepared.parentTurnId,
    });

    const chunks = [];
    for await (const chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "Retry the earlier prompt.", mode: "chat" } as never,
      prepared,
      "chat_thread_turn_retried",
    )) {
      chunks.push(chunk);
    }

    expect(chunks).toContainEqual(
      expect.objectContaining({
        type: "message_done",
        turnId: "turn-1",
        messageId: "assistant-1",
        content: "RETRY_OK",
      }),
    );
    expect(chunks.filter((chunk) => chunk.type === "delta")).toEqual([
      expect.objectContaining({
        type: "delta",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "assistant-1",
        delta: "RETRY_OK",
      }),
    ]);
    expect(host.ingestEvent).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        eventId: "assistant-1",
        message: { role: "assistant", content: "RETRY_OK" },
      }),
      expect.objectContaining({ onCommit: expect.any(Function) }),
    );
    expect(host.storage.chatTurnTraces.get("turn-1")).toMatchObject({
      status: "completed",
      assistantMessageId: "assistant-1",
      branchKind: "retry",
      sourceTurnId: "turn-earlier-source",
      parentTurnId: "turn-source-parent",
    });
    expect(activeLeafTurnId).toBe("turn-1");
    expect(host.updateActiveLeafOrThrow).toHaveBeenCalledWith("session-1", "turn-source-parent", "turn-1");
  });

  it("places streamed delegated canonical usage task ownership on the ingest payload", async () => {
    const host = createHost();
    host.turnRuntime.runStream = vi.fn(async function* () {
      yield {
        type: "usage",
        sessionId: "session-1",
        turnId: "turn-1",
        usage: { inputTokens: 2, outputTokens: 3, cachedInputTokens: 0, costUsd: 0.01 },
        modelUsageEventIds: ["usage-child-stream-1"],
      };
      yield {
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "assistant-1",
        content: "Delegated stream answer.",
      };
    }) as never;

    for await (const _chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      {
        content: "delegated stream work",
        mode: "chat",
        policyTaskId: "chat-orchestration:parent-turn",
      } as never,
      createPreparedTurn(),
      "chat_thread_turn_appended",
    )) {
      // Drain the stream so the canonical assistant ingest commits.
    }

    const payload = vi.mocked(host.ingestEvent).mock.calls[0]?.[1];
    expect(payload).toEqual(
      expect.objectContaining({
        taskId: "chat-orchestration:parent-turn",
        usage: expect.objectContaining({
          canonicalUsageEventIds: ["usage-child-stream-1"],
          canonicalUsageOwner: {
            workspaceId: "default",
            sessionId: "session-1",
            turnId: "turn-1",
          },
        }),
      }),
    );
    expect(payload?.usage?.canonicalUsageOwner).not.toHaveProperty("taskId");
  });

  it("rethrows durable control aborts without marking the Chat turn cancelled", async () => {
    const host = createHost();
    const abortController = new AbortController();
    const interruption = Object.assign(new Error("lease ownership transferred"), {
      name: "DurableWorkerInterruptionError",
    });
    abortController.abort(interruption);
    const drain = async () => {
      for await (const _chunk of streamPreparedAgentChatTurn(
        host,
        "session-1",
        { content: "hello", mode: "chat" } as never,
        createPreparedTurn(),
        "chat_thread_turn_appended",
        undefined,
        { abortSignal: abortController.signal },
      )) {
        // drain
      }
    };

    await expect(drain()).rejects.toBe(interruption);
    expect(host.markChatTurnCancelled).not.toHaveBeenCalled();
  });

  it("registers a turn-scoped agent.fanout executor around the direct runtime stream and disposes it afterwards", async () => {
    const host = createHost();
    const dispose = vi.fn();
    const register = vi.fn(() => dispose);
    (host as unknown as { subagentFanout: { register: typeof register } }).subagentFanout = { register };
    host.turnRuntime.runStream = vi.fn(async function* () {
      // The executor must be live while the runtime streams, so a mid-turn
      // model agent.fanout call routed through the policy engine can find it.
      expect(register).toHaveBeenCalledWith("session-1", expect.any(Function));
      expect(dispose).not.toHaveBeenCalled();
      yield {
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "assistant-1",
        content: "Fan-out ready answer.",
      };
    }) as never;

    const dispatchHost = {
      ...host,
      storage: {
        ...host.storage,
        durableRuns: { getRun: vi.fn(() => ({ status: "running" })) },
      },
      persistChatStreamChunk: vi.fn(),
      finalizeDurableChatRun: vi.fn(),
      completeActiveChatTurnStream: vi.fn(),
      closeActiveChatTurnStream: vi.fn(),
    } as never;

    await executePreparedAgentChatTurnBackground(
      dispatchHost,
      "session-1",
      { content: "hello", mode: "cowork" } as never,
      createPreparedTurn({ mode: "cowork", subagentPolicy: "auto_when_useful" }),
      "chat_thread_turn_appended",
      undefined,
      undefined,
      { streamRegistration: createTestStreamRegistration() },
    );

    expect(register).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("answers a Plan first turn through the ordinary runtime with no orchestration, plan record or delegation", async () => {
    const host = createHost();
    host.turnRuntime.runStream = vi.fn(async function* () {
      yield {
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "assistant-1",
        content: "1. Clear the shelf.\n2. Sort the books.\n3. Put them back.",
      };
    }) as never;
    const prepared = createPreparedTurn() as any;
    prepared.prefs.planningMode = "advisory";
    prepared.effectiveToolAutonomy = "manual";

    for await (const _chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "Plan three steps to tidy a small bookshelf." } as never,
      prepared,
      "chat_thread_turn_appended",
      undefined,
    )) {
      // Drain the turn.
    }

    expect(host.turnRuntime.runStream).toHaveBeenCalledTimes(1);
    const runnerInput = vi.mocked(host.turnRuntime.runStream).mock.calls[0]?.[0] as any;
    expect(runnerInput.toolAutonomy).toBe("manual");
    expect(host.createChatCompletion).not.toHaveBeenCalled();
    expect(host.agentSendChatMessage).not.toHaveBeenCalled();
    expect(host.storage.chatExecutionPlans.create).not.toHaveBeenCalled();
    expect(host.storage.chatDelegationRuns.create).not.toHaveBeenCalled();
  });

  it("never registers an agent.fanout executor for a turn floored to subagentPolicy off (delegated-child shape)", async () => {
    const host = createHost();
    const register = vi.fn(() => vi.fn());
    (host as unknown as { subagentFanout: { register: typeof register } }).subagentFanout = { register };
    host.turnRuntime.runStream = vi.fn(async function* () {
      yield {
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "assistant-1",
        content: "Delegated child answer.",
      };
    }) as never;

    const dispatchHost = {
      ...host,
      storage: {
        ...host.storage,
        durableRuns: { getRun: vi.fn(() => ({ status: "running" })) },
      },
      persistChatStreamChunk: vi.fn(),
      finalizeDurableChatRun: vi.fn(),
      completeActiveChatTurnStream: vi.fn(),
      closeActiveChatTurnStream: vi.fn(),
    } as never;

    const flooredPrepared = createPreparedTurn({ mode: "cowork" });
    (flooredPrepared.prefs as Record<string, unknown>).subagentPolicy = "off";
    (flooredPrepared.normalized as Record<string, unknown>).subagentPolicy = "off";

    await executePreparedAgentChatTurnBackground(
      dispatchHost,
      "session-1",
      { content: "delegated work", mode: "cowork" } as never,
      flooredPrepared,
      "chat_thread_turn_appended",
      undefined,
      undefined,
      { streamRegistration: createTestStreamRegistration() },
    );

    // Even if a child model hallucinated an agent.fanout call past the schema
    // gate, its session must hold no executor — the runtime hook fails closed.
    expect(register).not.toHaveBeenCalled();
  });

  it("never registers an agent.fanout executor for restricted autonomous stream turns", async () => {
    const host = createHost();
    const register = vi.fn(() => vi.fn());
    (host as unknown as { subagentFanout: { register: typeof register } }).subagentFanout = { register };
    host.turnRuntime.runStream = vi.fn(async function* () {
      yield {
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "assistant-1",
        content: "Heartbeat answer.",
      };
    }) as never;

    const dispatchHost = {
      ...host,
      storage: {
        ...host.storage,
        durableRuns: { getRun: vi.fn(() => ({ status: "running" })) },
      },
      persistChatStreamChunk: vi.fn(),
      finalizeDurableChatRun: vi.fn(),
      completeActiveChatTurnStream: vi.fn(),
      closeActiveChatTurnStream: vi.fn(),
    } as never;

    await executePreparedAgentChatTurnBackground(
      dispatchHost,
      "session-1",
      { content: "heartbeat", mode: "cowork", permissionProfileId: HEARTBEAT_PERMISSION_PROFILE_ID } as never,
      createPreparedTurn({ mode: "cowork", subagentPolicy: "auto_when_useful" }),
      "chat_thread_turn_appended",
      undefined,
      undefined,
      { streamRegistration: createTestStreamRegistration() },
    );

    expect(register).not.toHaveBeenCalled();
  });

  it("disposes the agent.fanout executor even when the runtime stream throws mid-turn", async () => {
    const host = createHost();
    const dispose = vi.fn();
    const register = vi.fn(() => dispose);
    (host as unknown as { subagentFanout: { register: typeof register } }).subagentFanout = { register };
    host.turnRuntime.runStream = vi.fn(async function* () {
      yield {
        type: "delta",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "assistant-1",
        delta: "partial",
      };
      throw new Error("synthetic stream failure");
    }) as never;

    const dispatchHost = {
      ...host,
      storage: {
        ...host.storage,
        durableRuns: { getRun: vi.fn(() => ({ status: "running" })) },
      },
      persistChatStreamChunk: vi.fn(),
      finalizeDurableChatRun: vi.fn(),
      completeActiveChatTurnStream: vi.fn(),
      closeActiveChatTurnStream: vi.fn(),
    } as never;

    await executePreparedAgentChatTurnBackground(
      dispatchHost,
      "session-1",
      { content: "hello", mode: "cowork" } as never,
      createPreparedTurn({ mode: "cowork", subagentPolicy: "auto_when_useful" }),
      "chat_thread_turn_appended",
      undefined,
      undefined,
      { streamRegistration: createTestStreamRegistration() },
    ).catch(() => undefined);

    // The registration generator's finally must fire on a throw, or a stale
    // executor would linger for the session after the turn dies.
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("forwards a thinking_delta chunk from the turn runtime through to the persisted-chunk sink exactly once, without leaking it into the persisted assistant message", async () => {
    // IMPORTANT-1 regression coverage: streamPreparedAgentChatTurn's manual
    // re-emit loop must forward "thinking_delta" the same way it forwards the
    // adjacent "usage"/"citation" chunk types. Stubbing turnRuntime.runStream
    // stands in for the orchestrator with chatThinkingStreamV1Enabled ON (that
    // flag gate is covered separately in chat-turn-agent-runner.thinking-stream
    // .test.ts; here we only need to prove the stream/dispatch layers don't
    // silently drop the chunk once the orchestrator has emitted it).
    const host = createHost();
    host.turnRuntime.runStream = vi.fn(async function* () {
      yield {
        type: "thinking_delta",
        sessionId: "session-1",
        turnId: "turn-1",
        delta: "Reasoning about the answer.",
      };
      yield {
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "assistant-1",
        content: "Here is the answer.",
      };
    }) as never;

    const persistChatStreamChunk = vi.fn();
    const dispatchHost = {
      ...host,
      storage: {
        ...host.storage,
        durableRuns: { getRun: vi.fn(() => ({ status: "running" })) },
      },
      persistChatStreamChunk,
      finalizeDurableChatRun: vi.fn(),
      completeActiveChatTurnStream: vi.fn(),
      closeActiveChatTurnStream: vi.fn(),
    } as never;

    await executePreparedAgentChatTurnBackground(
      dispatchHost,
      "session-1",
      { content: "hello", mode: "chat" } as never,
      createPreparedTurn(),
      "chat_thread_turn_appended",
      undefined,
      undefined,
      { streamRegistration: createTestStreamRegistration() },
    );

    const thinkingCalls = persistChatStreamChunk.mock.calls.filter(([chunk]) => chunk.type === "thinking_delta");
    expect(thinkingCalls).toHaveLength(1);
    expect(thinkingCalls[0]?.[0]).toEqual(
      expect.objectContaining({
        type: "thinking_delta",
        turnId: "turn-1",
        delta: "Reasoning about the answer.",
      }),
    );

    // MINOR / storage-layer safety assertion: forwarding the thinking_delta
    // chunk to the stream sink (above) must not also leak the reasoning text
    // into the PERSISTED assistant message. `host.ingestEvent` is the real
    // write path (see gateway-service.ts ingestEvent -> EventIngestService ->
    // storage.chatMessages.upsert) that streamPreparedAgentChatTurn calls with
    // the final assistant content once the turn completes; asserting on its
    // captured payload here is the storage-layer analog of the existing
    // stream-layer safety invariant in
    // chat-turn-agent-runner.thinking-stream.test.ts.
    const assistantIngestCall = (host.ingestEvent as ReturnType<typeof vi.fn>).mock.calls.find(
      ([, payload]) => (payload as { message?: { role?: string } })?.message?.role === "assistant",
    );
    expect(assistantIngestCall).toBeDefined();
    const persistedContent = (assistantIngestCall?.[1] as { message: { content: string } }).message.content;
    expect(persistedContent).toBe("Here is the answer.");
    expect(persistedContent).not.toContain("Reasoning about the answer.");
    // The reasoning is saved on the turn's trace instead, so a reloaded thread can still show it.
    expect(host.storage.chatTurnTraces.get("turn-1").reasoning).toBe("Reasoning about the answer.");
  });

  it("starts the shown text again when the reply goes on after an answer", async () => {
    const host = createHost();
    const identity = { sessionId: "session-1", turnId: "turn-1", messageId: "assistant-1" };
    host.turnRuntime.runStream = vi.fn(async function* () {
      yield { type: "delta", ...identity, delta: "I fixed it." };
      yield { type: "message_start", ...identity, branchKind: "append" };
      yield { type: "message_done", ...identity, content: "I fixed it.\n\nThe tests pass." };
    }) as never;

    const chunks: ChatStreamChunkDraft[] = [];
    for await (const chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "hello", mode: "chat" },
      createPreparedTurn(),
      "chat_thread_turn_appended",
      undefined,
      { skipMessageStart: true },
    )) {
      chunks.push(chunk);
    }

    const shown = chunks.flatMap((chunk) =>
      chunk.type === "delta" ? [chunk.delta] : chunk.type === "message_start" ? ["(starts again)"] : [],
    );
    // No text followed, so the whole answer is streamed at the end, like that of a reply without any.
    expect(shown).toEqual(["I fixed it.", "(starts again)", "I fixed it.\n\nThe tests pass."]);
  });

  it("forwards retained tool-activity evidence through the durable stream sink exactly once", async () => {
    const host = createHost();
    host.turnRuntime.runStream = vi.fn(async function* () {
      yield {
        type: "tool_activity",
        sessionId: "session-1",
        turnId: "turn-1",
        toolRunId: "tool-run-1",
        toolName: "session.status",
        startedAt: "2026-07-13T08:00:00.000Z",
        activityAt: "2026-07-13T08:00:05.000Z",
        activitySequence: 1,
        elapsedMs: 5_000,
      };
      yield {
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "assistant-1",
        content: "The tool completed.",
      };
    }) as never;

    const persistChatStreamChunk = vi.fn();
    const dispatchHost = {
      ...host,
      storage: {
        ...host.storage,
        durableRuns: { getRun: vi.fn(() => ({ status: "running" })) },
      },
      persistChatStreamChunk,
      finalizeDurableChatRun: vi.fn(),
      completeActiveChatTurnStream: vi.fn(),
      closeActiveChatTurnStream: vi.fn(),
    } as never;

    await executePreparedAgentChatTurnBackground(
      dispatchHost,
      "session-1",
      { content: "hello", mode: "chat" } as never,
      createPreparedTurn(),
      "chat_thread_turn_appended",
      undefined,
      undefined,
      { streamRegistration: createTestStreamRegistration() },
    );

    const activityCalls = persistChatStreamChunk.mock.calls.filter(([chunk]) => chunk.type === "tool_activity");
    expect(activityCalls).toHaveLength(1);
    expect(activityCalls[0]?.[0]).toEqual(
      expect.objectContaining({
        type: "tool_activity",
        turnId: "turn-1",
        toolRunId: "tool-run-1",
        toolName: "session.status",
        activitySequence: 1,
        elapsedMs: 5_000,
      }),
    );
  });

  it("persists zero thinking_delta chunks when the turn runtime never emits one (flag off)", async () => {
    const host = createHost();
    host.turnRuntime.runStream = vi.fn(async function* () {
      yield {
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "assistant-1",
        content: "Here is the answer.",
      };
    }) as never;

    const persistChatStreamChunk = vi.fn();
    const dispatchHost = {
      ...host,
      storage: {
        ...host.storage,
        durableRuns: { getRun: vi.fn(() => ({ status: "running" })) },
      },
      persistChatStreamChunk,
      finalizeDurableChatRun: vi.fn(),
      completeActiveChatTurnStream: vi.fn(),
      closeActiveChatTurnStream: vi.fn(),
    } as never;

    await executePreparedAgentChatTurnBackground(
      dispatchHost,
      "session-1",
      { content: "hello", mode: "chat" } as never,
      createPreparedTurn(),
      "chat_thread_turn_appended",
      undefined,
      undefined,
      { streamRegistration: createTestStreamRegistration() },
    );

    const thinkingCalls = persistChatStreamChunk.mock.calls.filter(([chunk]) => chunk.type === "thinking_delta");
    expect(thinkingCalls).toHaveLength(0);
    expect(host.storage.chatTurnTraces.get("turn-1").reasoning).toBeUndefined();
  });

  it("forces a complex routed turn through the exact frozen direct path with hash-only usage attribution", async () => {
    const host = createHost();
    host.resolvePreparedTurnOrchestration = vi.fn(async () => createDelegatedModeOrchestrationResolution()) as never;
    host.turnRuntime.runStream = vi.fn(async function* () {
      yield {
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "assistant-1",
        content: "Answer grounded in the admitted context.",
      };
    }) as never;
    const contextText = "Routed context snapshot (immutable).\nExact admitted bytes that must appear once.";
    const prepared = createPreparedTurn({ mode: "cowork", subagentPolicy: "off" }) as any;
    prepared.history = [
      { role: "system", content: "Base guidance." },
      { role: "system", content: contextText },
      { role: "user", content: "Compare the selected evidence." },
    ];
    prepared.routedContextSnapshot = {
      snapshotId: "routed-snapshot-1",
      sourceRequestHash: "1".repeat(64),
      snapshotHash: "2".repeat(64),
      contextText,
      entries: [{ ref: "memory-1", admittedText: "Exact admitted bytes that must not enter attribution." }],
    };

    for await (const _chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "Compare the selected evidence.", mode: "cowork" } as never,
      prepared,
      "chat_thread_turn_appended",
      createDelegatedModeOrchestrationResolution(),
    )) {
      // Drain the direct turn.
    }

    expect(host.resolvePreparedTurnOrchestration).not.toHaveBeenCalled();
    expect(host.createChatCompletion).not.toHaveBeenCalled();
    expect(host.agentSendChatMessage).not.toHaveBeenCalled();
    expect(host.agentSendChatMessageStream).not.toHaveBeenCalled();
    expect(host.turnRuntime.runStream).toHaveBeenCalledTimes(1);
    const runnerInput = vi.mocked(host.turnRuntime.runStream).mock.calls[0]?.[0] as any;
    expect(
      runnerInput.historyMessages.filter(
        (message: { role: string; content: unknown }) =>
          message.role === "system" &&
          typeof message.content === "string" &&
          message.content.startsWith("Routed context snapshot (immutable)."),
      ),
    ).toEqual([{ role: "system", content: contextText }]);
    expect(runnerInput.serverContextUsageAttribution).toEqual({
      contextSnapshotId: "routed-snapshot-1",
      contextIntentHash: "1".repeat(64),
      contextResolutionHash: "2".repeat(64),
    });
    expect(Object.keys(runnerInput.serverContextUsageAttribution).sort()).toEqual([
      "contextIntentHash",
      "contextResolutionHash",
      "contextSnapshotId",
    ]);
    expect(JSON.stringify(runnerInput.serverContextUsageAttribution)).not.toMatch(
      /memory-1|admittedText|Exact admitted bytes|contextText|contextRefs/,
    );
    expect(prepared.modelRouterDecision.orchestration).toEqual(
      expect.objectContaining({
        decision: "bypassed",
        reason: expect.stringContaining("frozen provider/model budget"),
      }),
    );
  });

  it("records the daily spending limit as what stopped an orchestrated reply", async () => {
    const host = createHost();
    const reason = "Today's spending limit is reached.";
    host.createChatCompletion = vi
      .fn()
      .mockRejectedValue(new LlmDispatchGuardRejectedError(new DailySpendingLimitError(reason))) as never;
    const chunks = [];
    for await (const chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "plan dinner", mode: "cowork" } as never,
      createPreparedTurn({ mode: "cowork" }),
      "chat_thread_turn_appended",
      createModeOrchestrationResolution(),
    )) {
      chunks.push(chunk);
    }
    expect(host.createChatCompletion).toHaveBeenCalledTimes(1);
    expect(chunks.find((chunk) => chunk.type === "message_done")).toMatchObject({ content: reason });
    expect(vi.mocked(host.storage.chatTurnTraces.patchIfStatus).mock.calls.map((call) => call[2])).toContainEqual(
      expect.objectContaining({
        failure: expect.objectContaining({
          failureClass: "budget_exceeded",
          message: reason,
          recommendedAction: "change_spending_limit",
        }),
      }),
    );
  });

  it("streams orchestration progress and final synthesized deltas before message_done", async () => {
    const host = createHost();
    host.resolvePreparedTurnOrchestration = vi.fn(async () => createModeOrchestrationResolution()) as never;
    host.createChatCompletion = vi
      .fn()
      .mockResolvedValueOnce({
        model: "gpt-5.4",
        choices: [{ index: 0, message: { content: "Planner output" }, finish_reason: "stop" }],
      })
      .mockResolvedValueOnce({
        model: "gpt-5.4",
        choices: [
          {
            index: 0,
            message: { content: "## Dinner Party Plan\n\nFinal host-ready checklist." },
            finish_reason: "stop",
          },
        ],
      }) as never;

    const chunks = [];
    for await (const chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "plan dinner", mode: "cowork" } as never,
      createPreparedTurn({ mode: "cowork" }),
      "chat_thread_turn_appended",
      createModeOrchestrationResolution(),
    )) {
      chunks.push(chunk);
    }

    const messageDoneIndex = chunks.findIndex((chunk) => chunk.type === "message_done");
    const progressTraceIndex = chunks.findIndex(
      (chunk) => chunk.type === "trace_update" && Boolean(chunk.trace.orchestration?.steps.length),
    );
    const deltaIndex = chunks.findIndex((chunk) => chunk.type === "delta");

    expect(progressTraceIndex).toBeGreaterThan(0);
    expect(progressTraceIndex).toBeLessThan(messageDoneIndex);
    expect(deltaIndex).toBeGreaterThan(progressTraceIndex);
    expect(deltaIndex).toBeLessThan(messageDoneIndex);
    expect(chunks[deltaIndex]).toEqual(
      expect.objectContaining({
        type: "delta",
        delta: "## Dinner Party Plan\n\nFinal host-ready checklist.",
      }),
    );
    expect(chunks[messageDoneIndex]).toEqual(
      expect.objectContaining({
        type: "message_done",
        content: "## Dinner Party Plan\n\nFinal host-ready checklist.",
      }),
    );
    const persistedPlanSteps = (host.storage.chatDelegationSteps.create as ReturnType<typeof vi.fn>).mock.calls.map(
      ([step]) => step,
    );
    const planner = persistedPlanSteps.find((step) => step.role === "planner");
    const synthesizer = persistedPlanSteps.find((step) => step.role === "synthesizer");
    expect(planner).toEqual(expect.objectContaining({ parallelizable: false, dependsOnStepIds: [] }));
    expect(synthesizer).toEqual(expect.objectContaining({ parallelizable: false, dependsOnStepIds: [planner.stepId] }));
  });

  it("fences orchestration assistant truth when the durable lease changes immediately before ingest", async () => {
    const host = createHost();
    host.resolvePreparedTurnOrchestration = vi.fn(async () => createModeOrchestrationResolution()) as never;
    host.createChatCompletion = vi
      .fn()
      .mockResolvedValueOnce({
        model: "gpt-5.4",
        choices: [{ index: 0, message: { content: "Planner output" }, finish_reason: "stop" }],
      })
      .mockResolvedValueOnce({
        model: "gpt-5.4",
        choices: [{ index: 0, message: { content: "Final answer from stale worker A." }, finish_reason: "stop" }],
      }) as never;
    let leaseOwned = true;
    const originalIngest = host.ingestEvent;
    host.ingestEvent = vi.fn(async (idempotencyKey, payload, options) => {
      leaseOwned = false;
      return originalIngest(idempotencyKey, payload, options);
    });
    const canonicalWriteFence = <T>(work: () => T): T => {
      if (!leaseOwned) {
        const error = new Error("worker A lost the durable lease");
        error.name = "DurableWorkerInterruptionError";
        throw error;
      }
      return work();
    };
    const drain = async () => {
      for await (const _chunk of streamPreparedAgentChatTurn(
        host,
        "session-1",
        { content: "plan dinner", mode: "cowork" } as never,
        createPreparedTurn({ mode: "cowork" }),
        "chat_thread_turn_appended",
        createModeOrchestrationResolution(),
        { canonicalWriteFence },
      )) {
        // drain
      }
    };

    await expect(drain()).rejects.toMatchObject({ name: "DurableWorkerInterruptionError" });
    expect(host.storage.chatTurnTraces.get("turn-1")).toMatchObject({ status: "running" });
    expect(host.storage.chatTurnTraces.get("turn-1").assistantMessageId).toBeUndefined();
    expect(host.updateActiveLeafOrThrow).not.toHaveBeenCalled();
    expect(host.markChatTurnCancelled).not.toHaveBeenCalled();
  });

  it("stops post-commit mutations when the durable lease changes after assistant truth commits", async () => {
    const host = createHost();
    let leaseOwned = true;
    host.collectCapabilityUpgradeSuggestions = vi.fn(async () => {
      leaseOwned = false;
      return [];
    }) as never;
    const canonicalWriteFence = <T>(work: () => T): T => {
      if (!leaseOwned) {
        const error = new Error("worker A lost the durable lease after assistant commit");
        error.name = "DurableWorkerInterruptionError";
        throw error;
      }
      return work();
    };
    const drain = async () => {
      for await (const _chunk of streamPreparedAgentChatTurn(
        host,
        "session-1",
        { content: "answer once", mode: "chat" } as never,
        createPreparedTurn(),
        "chat_thread_turn_appended",
        undefined,
        { canonicalWriteFence },
      )) {
        // drain
      }
    };

    await expect(drain()).rejects.toMatchObject({ name: "DurableWorkerInterruptionError" });
    expect(host.ingestEvent).toHaveBeenCalledTimes(1);
    expect(host.storage.chatTurnTraces.get("turn-1")).toMatchObject({
      status: "completed",
      assistantMessageId: "assistant-1",
    });
    expect(host.recordCapabilityGapFromTrace).not.toHaveBeenCalled();
    expect(host.extractAndPersistLearnedMemory).not.toHaveBeenCalled();
    expect(host.recordTurnCommitments).not.toHaveBeenCalled();
    expect(host.scheduleBackgroundReviewIfDue).not.toHaveBeenCalled();
    expect(host.scheduleChatMemoryContextPrewarm).not.toHaveBeenCalled();
    expect(host.scheduleMemoryMaintenancePostTurnEvaluation).not.toHaveBeenCalled();
    expect(host.publishRealtime).not.toHaveBeenCalled();
    expect(host.hooksService.enqueueAfterHooks).not.toHaveBeenCalled();
    expect(host.markChatTurnCancelled).not.toHaveBeenCalled();
  });

  it("emits capability_upgrade_suggestion in-band on a normal completion", async () => {
    const host = createHost();
    host.resolvePreparedTurnOrchestration = vi.fn(async () => createModeOrchestrationResolution()) as never;
    host.collectCapabilityUpgradeSuggestions = vi.fn(async () => [
      {
        suggestionId: "capability-1",
        capabilityId: "shell.exec",
        label: "Shell execution",
        reason: "A follow-up step would benefit from shell access.",
      },
    ]) as never;
    host.createChatCompletion = vi
      .fn()
      .mockResolvedValueOnce({
        model: "gpt-5.4",
        choices: [{ index: 0, message: { content: "Planner output" }, finish_reason: "stop" }],
      })
      .mockResolvedValueOnce({
        model: "gpt-5.4",
        choices: [{ index: 0, message: { content: "Final host-ready checklist." }, finish_reason: "stop" }],
      }) as never;

    const chunks = [];
    for await (const chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "plan dinner", mode: "cowork" } as never,
      createPreparedTurn({ mode: "cowork" }),
      "chat_thread_turn_appended",
      createModeOrchestrationResolution(),
    )) {
      chunks.push(chunk);
    }

    // Regression guard: capability suggestions must be emitted in-band on normal
    // completions (not silently deferred to an unconsumed realtime event).
    expect(chunks.some((chunk) => chunk.type === "message_done")).toBe(true);
    expect(chunks.some((chunk) => chunk.type === "capability_upgrade_suggestion")).toBe(true);
  });

  it("retires direct commitments and legacy provider schedulers for an interactive turn", async () => {
    const host = createHost();
    for await (const _chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "hello", mode: "chat" } as never,
      createPreparedTurn(),
      "chat_thread_turn_appended",
    )) {
      // drain
    }
    expect(host.recordTurnCommitments).not.toHaveBeenCalled();
    expect(host.scheduleBackgroundReviewIfDue).not.toHaveBeenCalled();
    expect(host.scheduleMemoryMaintenancePostTurnEvaluation).not.toHaveBeenCalled();
  });

  it("does not run legacy provider schedulers for delegated-child streamed turns", async () => {
    const host = createHost();
    for await (const _chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "delegated work", mode: "chat", parentDelegationStepId: "run-1:step-1" } as never,
      createPreparedTurn({ parentDelegationStepId: "run-1:step-1" }),
      "chat_thread_turn_appended",
    )) {
      // drain
    }

    expect(host.turnRuntime.runStream).toHaveBeenCalledWith(
      expect.objectContaining({ parentDelegationStepId: "run-1:step-1" }),
    );

    expect(host.recordTurnCommitments).not.toHaveBeenCalled();
    expect(host.scheduleBackgroundReviewIfDue).not.toHaveBeenCalled();
    expect(host.scheduleMemoryMaintenancePostTurnEvaluation).not.toHaveBeenCalled();
  });

  it("retires autonomous direct commitments and provider schedulers", async () => {
    const host = createHost();
    for await (const _chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "heartbeat", mode: "chat", permissionProfileId: HEARTBEAT_PERMISSION_PROFILE_ID } as never,
      createPreparedTurn(),
      "chat_thread_turn_appended",
    )) {
      // drain
    }
    expect(host.recordTurnCommitments).not.toHaveBeenCalled();
    expect(host.scheduleBackgroundReviewIfDue).not.toHaveBeenCalled();
    expect(host.scheduleMemoryMaintenancePostTurnEvaluation).not.toHaveBeenCalled();
  });

  it("persists advisory-only orchestration plans without delegated execution", async () => {
    const host = createHost();
    const progress: Array<Record<string, unknown>> = [];
    const resolution = createModeOrchestrationResolution() as any;
    resolution.executionPlanDraft.advisoryOnly = true;

    const result = await executePreparedModeOrchestration(
      host,
      createPreparedTurn({ mode: "cowork" }),
      { content: "plan dinner", mode: "cowork" } as never,
      undefined,
      (summary) => {
        progress.push(summary);
      },
      resolution,
    );

    expect(result).toEqual(
      expect.objectContaining({
        finalOutput: "execution plan",
        finalSummary: "Dinner planning workflow.",
        citations: [],
        stepResults: [],
        executionPlanId: "plan-1",
      }),
    );
    expect(progress).toHaveLength(2);
    expect(host.createChatCompletion).not.toHaveBeenCalled();
    expect(host.storage.chatDelegationRuns.patch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        status: "completed",
        finalSummary: "Dinner planning workflow.",
        stitchedOutput: "execution plan",
        citations: [],
      }),
    );
    expect(host.storage.chatExecutionPlans.patch).toHaveBeenCalledWith(
      "plan-1",
      expect.objectContaining({
        status: "ready",
        summary: "Dinner planning workflow.",
      }),
    );
  });

  it("rejects prepared mode orchestration when the prepared turn no longer resolves", async () => {
    await expect(
      executePreparedModeOrchestration(createHost(), createPreparedTurn({ mode: "cowork" }), {
        content: "plan dinner",
        mode: "cowork",
      } as never),
    ).rejects.toThrow("Prepared chat turn is not eligible for orchestration");
  });

  it("fails closed before orchestration persistence when a routed turn reaches the mode executor directly", async () => {
    const host = createHost();
    const prepared = createPreparedTurn({ mode: "cowork", subagentPolicy: "off" }) as any;
    prepared.routedContextSnapshot = {
      snapshotId: "routed-snapshot-guard",
      sourceRequestHash: "3".repeat(64),
      snapshotHash: "4".repeat(64),
      contextText: "Routed context snapshot (immutable).\nGuarded bytes.",
    };

    await expect(
      executePreparedModeOrchestration(
        host,
        prepared,
        { content: "complex routed task", mode: "cowork" } as never,
        undefined,
        undefined,
        createDelegatedModeOrchestrationResolution(),
      ),
    ).rejects.toThrow("cannot execute mode orchestration outside their frozen provider/model budget");

    expect(host.resolvePreparedTurnOrchestration).not.toHaveBeenCalled();
    expect(host.storage.chatExecutionPlans.create).not.toHaveBeenCalled();
    expect(host.createChatCompletion).not.toHaveBeenCalled();
    expect(host.agentSendChatMessage).not.toHaveBeenCalled();
  });

  it("saves the reasoning streamed before an approval wait, and a resumed pass appends to it", async () => {
    const host = createHost();
    const runPass = async (delta: string) => {
      host.turnRuntime.runStream = vi.fn(async function* () {
        yield { type: "thinking_delta", sessionId: "session-1", turnId: "turn-1", delta };
        yield { type: "approval_required", sessionId: "session-1", turnId: "turn-1", approvalId: "approval-1" };
      }) as never;
      for await (const _chunk of streamPreparedAgentChatTurn(
        host,
        "session-1",
        { content: "run command", mode: "code" } as never,
        createPreparedTurn({ mode: "code" }),
        "chat_thread_turn_appended",
      )) {
        // drain
      }
    };

    await runPass("I need to run the command.");
    expect(host.storage.chatTurnTraces.get("turn-1").reasoning).toBe("I need to run the command.");
    await runPass("Approved, so I run it.");
    expect(host.storage.chatTurnTraces.get("turn-1").reasoning).toBe(
      "I need to run the command.\n\nApproved, so I run it.",
    );
  });

  it("finalizes approval-required streams without writing an assistant message", async () => {
    const host = createHost();
    host.turnRuntime.runStream = vi.fn(async function* () {
      yield {
        type: "approval_required",
        sessionId: "session-1",
        turnId: "turn-1",
        approvalId: "approval-1",
      };
    }) as never;
    host.storage.chatToolRuns.listByTurn = vi.fn(() => [
      {
        toolRunId: "tool-1",
        turnId: "turn-1",
        toolName: "shell.exec",
        status: "approval_required",
        approvalId: "approval-1",
      },
    ]) as never;
    host.collectCapabilityUpgradeSuggestions = vi.fn(async () => [
      {
        suggestionId: "capability-1",
        capabilityId: "shell.exec",
        label: "Shell execution",
        reason: "Approval is waiting on a shell command.",
      },
    ]) as never;

    const chunks = [];
    for await (const chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "run command", mode: "code" } as never,
      createPreparedTurn({ mode: "code" }),
      "chat_thread_turn_appended",
    )) {
      chunks.push(chunk);
    }

    expect(chunks.map((chunk) => chunk.type)).toEqual([
      "message_start",
      "approval_required",
      "capability_upgrade_suggestion",
      "trace_update",
    ]);
    expect(host.ingestEvent).not.toHaveBeenCalled();
    expect(host.updateActiveLeafOrThrow).toHaveBeenCalledWith("session-1", "turn-0", "turn-1");
    expect(host.recordCapabilityGapFromTrace).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "session-1",
        turnId: "turn-1",
      }),
    );
    expect(host.hooksService.enqueueAfterHooks).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: "agent_end",
        payload: expect.objectContaining({
          turnId: "turn-1",
          approvalId: "approval-1",
          toolRunCount: 1,
          stream: true,
        }),
      }),
    );
  });

  it("defers approval-wait post-commit consumers to the durable reconciler", async () => {
    const host = createHost();
    host.turnRuntime.runStream = vi.fn(async function* () {
      yield {
        type: "approval_required",
        sessionId: "session-1",
        turnId: "turn-1",
        approvalId: "approval-durable",
      };
    }) as never;
    host.storage.chatToolRuns.listByTurn = vi.fn(() => [
      {
        toolRunId: "tool-durable",
        turnId: "turn-1",
        sessionId: "session-1",
        toolName: "shell.exec",
        status: "approval_required",
        approvalId: "approval-durable",
        startedAt: "2026-07-11T00:00:00.000Z",
      },
    ]) as never;

    const chunks = [];
    for await (const chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "run command", mode: "chat" } as never,
      createPreparedTurn(),
      "chat_thread_turn_appended",
      undefined,
      { deferGeneralPostCommit: true },
    )) {
      chunks.push(chunk);
    }

    expect(chunks.some((chunk) => chunk.type === "trace_update")).toBe(true);
    expect(host.recordCapabilityGapFromTrace).not.toHaveBeenCalled();
    expect(host.publishRealtime).not.toHaveBeenCalled();
    expect(host.hooksService.enqueueAfterHooks).not.toHaveBeenCalled();
  });

  it("keeps optional questions nonblocking through the outer stream and completes the answer", async () => {
    const host = createHost();
    host.turnRuntime.runStream = vi.fn(async function* () {
      yield {
        type: "user_input_required",
        sessionId: "session-1",
        turnId: "turn-1",
        prompt: {
          promptId: "optional-1",
          turnId: "turn-1",
          kind: "text",
          title: "Style",
          question: "Which style?",
          required: false,
          delivery: "background",
        },
      };
      yield { type: "delta", sessionId: "session-1", turnId: "turn-1", delta: "Work finished." };
      await host.storage.chatTurnTraces.patch("turn-1", { status: "completed", finishedAt: new Date().toISOString() });
      yield {
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "assistant-1",
        content: "Work finished.",
      };
    }) as never;
    const chunks = [];
    for await (const chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "continue", mode: "chat" } as never,
      createPreparedTurn(),
      "chat_thread_turn_appended",
      undefined,
      { skipMessageStart: true },
    ))
      chunks.push(chunk);
    expect(chunks.some((chunk) => chunk.type === "user_input_required")).toBe(true);
    expect(chunks).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "message_done", content: "Work finished." })]),
    );
    expect(chunks.filter((chunk) => chunk.type === "trace_update").at(-1)).toMatchObject({
      trace: { status: "completed" },
    });
    expect(host.ingestEvent).toHaveBeenCalled();
  });

  it("finalizes user-input-required streams without done or assistant persistence", async () => {
    const host = createHost();
    const prompt = {
      promptId: "clarify-1",
      message: "Which repository should I inspect?",
      choices: ["gateway", "mission-control"],
    };
    host.turnRuntime.runStream = vi.fn(async function* () {
      yield {
        type: "user_input_required",
        sessionId: "session-1",
        turnId: "turn-1",
        prompt,
      };
    }) as never;

    const chunks = [];
    for await (const chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "inspect it", mode: "chat" } as never,
      createPreparedTurn(),
      "chat_thread_turn_appended",
      undefined,
      { skipMessageStart: true },
    )) {
      chunks.push(chunk);
    }

    expect(chunks.map((chunk) => chunk.type)).toEqual(["user_input_required", "trace_update"]);
    expect(chunks[1]).toEqual(
      expect.objectContaining({
        trace: expect.objectContaining({
          status: "waiting_for_user_input",
          pendingUserInput: prompt,
        }),
      }),
    );
    expect(host.ingestEvent).not.toHaveBeenCalled();
    expect(chunks.some((chunk) => chunk.type === "done")).toBe(false);
  });

  it("marks an aborted stream as cancelled and still ends the active execution", async () => {
    const host = createHost();
    let controller: AbortController | undefined;
    host.beginActiveChatTurnExecution = vi.fn((_sessionId, _turnId, _eventType) => {
      controller = new AbortController();
      return controller;
    }) as never;
    host.turnRuntime.runStream = vi.fn(async function* () {
      yield* [] as Iterable<never>;
      controller?.abort();
      throw new Error("aborted during provider stream");
    }) as never;
    host.markChatTurnCancelled = vi.fn(() => ({
      turnId: "turn-1",
      sessionId: "session-1",
      userMessageId: "user-1",
      parentTurnId: "turn-0",
      branchKind: "append",
      status: "cancelled",
      mode: "chat",
      webMode: "off",
      memoryMode: "off",
      thinkingLevel: "standard",
      startedAt: "2026-04-18T00:00:00.000Z",
      toolRuns: [],
      citations: [],
      routing: {},
      failure: {
        failureClass: "cancelled",
        message: "Cancelled by operator.",
        retryable: true,
      },
    })) as never;

    const chunks = [];
    for await (const chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "cancel", mode: "chat" } as never,
      createPreparedTurn(),
      "chat_thread_turn_appended",
    )) {
      chunks.push(chunk);
    }

    expect(chunks.map((chunk) => chunk.type)).toEqual(["message_start", "trace_update"]);
    expect(chunks.at(-1)).toEqual(
      expect.objectContaining({
        trace: expect.objectContaining({
          status: "cancelled",
          failure: expect.objectContaining({ failureClass: "cancelled" }),
        }),
      }),
    );
    expect(host.markChatTurnCancelled).toHaveBeenCalledWith("session-1", "turn-1");
    expect(host.endActiveChatTurnExecution).toHaveBeenCalledWith("turn-1", controller);
  });

  it("does not let a provider cancellation-name spoof cancel an exact system heartbeat", async () => {
    const host = createHost();
    const providerError = Object.assign(new Error("provider supplied a cancellation-like error"), {
      name: "ProviderCancelledError",
    });
    host.turnRuntime.runStream = vi.fn(async function* () {
      yield* [] as Iterable<never>;
      throw providerError;
    }) as never;
    const prepared = createPreparedTurn() as unknown as Record<string, unknown>;
    prepared.serverOnlyPosture = {
      kind: "system_heartbeat",
      actorId: "system-heartbeat",
      operation: "chat_system_heartbeat",
      occurrenceId: "heartbeat-occurrence-1",
      claimSha256: "a".repeat(64),
      durableRunId: "run-1",
    };

    await expect(async () => {
      for await (const _chunk of streamPreparedAgentChatTurn(
        host,
        "session-1",
        { content: "heartbeat", mode: "chat" } as never,
        prepared as never,
        "chat_thread_turn_appended",
        undefined,
      )) {
        // The provider throws before yielding any chunk.
      }
    }).rejects.toBe(providerError);

    expect(host.markChatTurnCancelled).not.toHaveBeenCalled();
    expect(host.endActiveChatTurnExecution).toHaveBeenCalled();
  });

  it("surfaces an authoritative cleanup settlement fault even when the turn signal is already aborted", async () => {
    const host = createHost();
    let controller: AbortController | undefined;
    const settlementError = Object.assign(new Error("canonical cancellation settlement failed"), {
      name: "ModelUsageSettlementError",
    });
    host.beginActiveChatTurnExecution = vi.fn(() => {
      controller = new AbortController();
      return controller;
    }) as never;
    host.turnRuntime.runStream = vi.fn(async function* () {
      controller?.abort();
      const unreachableChunks: Record<string, unknown>[] = [];
      yield* unreachableChunks;
      throw settlementError;
    }) as never;

    const consume = async (): Promise<void> => {
      for await (const _chunk of streamPreparedAgentChatTurn(
        host,
        "session-1",
        { content: "cancel while settlement fails", mode: "chat" } as never,
        createPreparedTurn(),
        "chat_thread_turn_appended",
      )) {
        // Drain until the authoritative cleanup fault is surfaced.
      }
    };

    await expect(consume()).rejects.toBe(settlementError);
    expect(host.markChatTurnCancelled).not.toHaveBeenCalled();
    expect(host.endActiveChatTurnExecution).toHaveBeenCalledWith("turn-1", controller);
  });

  it.each(["partial", "failed"] as const)(
    "persists the runner's %s answer without relabeling it completed",
    async (status) => {
      const host = createHost();
      const failure = {
        failureClass: "tool_run_budget_exceeded",
        message: "Bounded review stopped.",
        retryable: true,
      } as const;
      const completion = { status: "complete", repaired: false } as const;
      host.turnRuntime.runStream = vi.fn(async function* () {
        const trace = host.storage.chatTurnTraces.patch("turn-1", { status, failure, completion });
        yield {
          type: "message_done",
          sessionId: "session-1",
          turnId: "turn-1",
          messageId: "assistant-1",
          content: "Source findings; browser review remains incomplete.",
        };
        yield { type: "trace_update", sessionId: "session-1", turnId: "turn-1", trace };
      }) as never;
      const chunks = [];
      for await (const chunk of streamPreparedAgentChatTurn(
        host,
        "session-1",
        { content: "review" } as never,
        createPreparedTurn(),
        "chat_thread_turn_appended",
      ))
        chunks.push(chunk);

      expect(host.ingestEvent).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          eventId: "assistant-1",
          message: { role: "assistant", content: "Source findings; browser review remains incomplete." },
        }),
        expect.objectContaining({ onCommit: expect.any(Function) }),
      );
      expect(host.storage.chatTurnTraces.get("turn-1")).toMatchObject({
        status,
        failure,
        completion,
        assistantMessageId: "assistant-1",
      });
      expect(chunks.some((chunk) => chunk.type === "message_done")).toBe(true);
    },
  );

  it.each(["missing", "wrong_turn", "wrong_session", "wrong_event_turn", "wrong_event_session", "wrong_assistant"])(
    "rejects a partial completion with %s runner ownership evidence",
    async (mismatch) => {
      const host = createHost();
      host.turnRuntime.runStream = vi.fn(async function* () {
        const trace = host.storage.chatTurnTraces.patch("turn-1", { status: "partial" });
        yield {
          type: "message_done",
          sessionId: "session-1",
          turnId: "turn-1",
          messageId: "assistant-1",
          content: "Unowned answer.",
        };
        if (mismatch !== "missing")
          yield {
            type: "trace_update",
            sessionId: mismatch === "wrong_event_session" ? "other" : "session-1",
            turnId: mismatch === "wrong_event_turn" ? "other" : "turn-1",
            trace: {
              ...trace,
              ...(mismatch === "wrong_turn" ? { turnId: "other" } : {}),
              ...(mismatch === "wrong_session" ? { sessionId: "other" } : {}),
              ...(mismatch === "wrong_assistant" ? { assistantMessageId: "other" } : {}),
            },
          };
      }) as never;
      await expect(async () => {
        for await (const _chunk of streamPreparedAgentChatTurn(
          host,
          "session-1",
          { content: "review" } as never,
          createPreparedTurn(),
          "chat_thread_turn_appended",
        )) {
          /* Drain. */
        }
      }).rejects.toThrow("lost lifecycle ownership to partial");
      expect(host.ingestEvent).not.toHaveBeenCalled();
    },
  );

  it.each(["before_write", "during_commit"])(
    "rejects a competing terminal owner %s after the runner's partial result",
    async (timing) => {
      const host = createHost();
      host.turnRuntime.runStream = vi.fn(async function* () {
        const trace = host.storage.chatTurnTraces.patch("turn-1", { status: "partial" });
        yield {
          type: "message_done",
          sessionId: "session-1",
          turnId: "turn-1",
          messageId: "assistant-1",
          content: "Partial answer.",
        };
        yield { type: "trace_update", sessionId: "session-1", turnId: "turn-1", trace };
        if (timing === "before_write") host.storage.chatTurnTraces.patch("turn-1", { status: "failed" });
      }) as never;
      if (timing === "during_commit")
        host.ingestEvent = vi.fn(async (_key, _payload, options) => {
          host.storage.chatTurnTraces.patch("turn-1", { status: "failed" });
          await options?.onCommit?.();
        }) as never;
      await expect(async () => {
        for await (const _chunk of streamPreparedAgentChatTurn(
          host,
          "session-1",
          { content: "review" } as never,
          createPreparedTurn(),
          "chat_thread_turn_appended",
        )) {
          /* Drain. */
        }
      }).rejects.toThrow();
      expect(host.storage.chatTurnTraces.get("turn-1").status).toBe("failed");
      expect(host.updateActiveLeafOrThrow).not.toHaveBeenCalled();
      if (timing === "before_write") expect(host.ingestEvent).not.toHaveBeenCalled();
    },
  );

  it.each(["running", "partial", "failed"] as const)(
    "does not resurrect a %s turn cancelled after the provider's terminal chunk",
    async (status) => {
      const host = createHost();
      let controller: AbortController | undefined;
      host.beginActiveChatTurnExecution = vi.fn(() => {
        controller = new AbortController();
        return controller;
      }) as never;
      host.turnRuntime.runStream = vi.fn(async function* () {
        const trace = host.storage.chatTurnTraces.patch("turn-1", { status });
        yield { type: "trace_update", sessionId: "session-1", turnId: "turn-1", trace };
        yield {
          type: "message_done",
          sessionId: "session-1",
          turnId: "turn-1",
          messageId: "assistant-1",
          content: "Provider finished before cancellation.",
        };
        controller?.abort();
      }) as never;
      const cancelledTrace = {
        ...createPreparedTurn().turnTrace,
        turnId: "turn-1",
        sessionId: "session-1",
        userMessageId: "user-1",
        parentTurnId: "turn-0",
        branchKind: "append",
        status: "cancelled",
        mode: "chat",
        webMode: "off",
        memoryMode: "off",
        thinkingLevel: "standard",
        startedAt: "2026-04-18T00:00:00.000Z",
        toolRuns: [],
        citations: [],
        routing: {},
      } as ChatTurnTraceRecord;
      host.markChatTurnCancelled = vi.fn(() => cancelledTrace) as never;

      const chunks = [];
      for await (const chunk of streamPreparedAgentChatTurn(
        host,
        "session-1",
        { content: "cancel after terminal chunk", mode: "chat" } as never,
        createPreparedTurn(),
        "chat_thread_turn_appended",
        undefined,
        { skipMessageStart: true },
      )) {
        chunks.push(chunk);
      }

      expect(host.markChatTurnCancelled).toHaveBeenCalledWith("session-1", "turn-1");
      expect(host.ingestEvent).not.toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ actor: { type: "agent", id: "assistant" } }),
      );
      expect(host.storage.chatTurnTraces.patch).not.toHaveBeenCalledWith(
        "turn-1",
        expect.objectContaining({ status: "completed" }),
      );
      expect(chunks.some((chunk) => chunk.type === "done")).toBe(false);
      expect(chunks.at(-1)).toEqual(expect.objectContaining({ type: "trace_update", trace: cancelledTrace }));
    },
  );
});

describe("streamPreparedAgentChatTurn mid-turn steers", () => {
  const steeredUserMessage = (content: string) =>
    expect.objectContaining({
      actor: { type: "user", id: "operator" },
      message: { role: "user", content, steered: true },
    });
  const answer = (content: string) => ({
    type: "message_done" as const,
    sessionId: "session-1",
    turnId: "turn-1",
    messageId: "assistant-1",
    content,
  });
  const ingestedMessages = (host: ReturnType<typeof createHost>) =>
    vi.mocked(host.ingestEvent).mock.calls.map(([, payload]) => payload.message as Record<string, unknown> | undefined);

  it("gives the direct runner a drain that records each mid-turn steer as a steered user message", async () => {
    const host = createHost();
    let fencedWrites = 0;
    const canonicalWriteFence = async <T>(work: () => T | Promise<T>): Promise<Awaited<T>> => {
      fencedWrites += 1;
      return await work();
    };
    const drained: unknown[] = [];
    host.turnRuntime.runStream = vi.fn(async function* (input: ChatTurnAgentRunnerInput) {
      expect(await input.drainSteers?.()).toEqual([]);
      expect(
        host.steerService.enqueue({
          sessionId: "session-1",
          expectedTurnId: "turn-1",
          instruction: "use metric units",
        }),
      ).toMatchObject({
        accepted: true,
        turnId: "turn-1",
      });
      const fencedWritesBeforeDrain = fencedWrites;
      drained.push(...((await input.drainSteers?.()) ?? []));
      expect(fencedWrites).toBeGreaterThan(fencedWritesBeforeDrain);
      yield answer("The coast is about 8 km away.");
    }) as never;

    for await (const _chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "How far is the coast?" },
      createPreparedTurn(),
      "chat_thread_turn_appended",
      undefined,
      { canonicalWriteFence },
    )) {
      // Drain the turn.
    }

    expect(drained).toEqual([{ role: "user", content: "[Steer] use metric units" }]);
    expect(host.ingestEvent).toHaveBeenCalledWith(
      expect.any(String),
      steeredUserMessage("use metric units"),
      expect.objectContaining({ onCommit: expect.any(Function) }),
    );
    const messages = ingestedMessages(host);
    const steerIndex = messages.findIndex((message) => message?.steered === true);
    const answerIndex = messages.findIndex((message) => message?.role === "assistant");
    expect(messages.filter((message) => message?.steered === true)).toHaveLength(1);
    expect(steerIndex).toBeGreaterThanOrEqual(0);
    expect(answerIndex).toBeGreaterThan(steerIndex);
  });

  it("fails the steer drain when a steer ingest skips its canonical write fence", async () => {
    const host = createHost();
    const ingestEvent = host.ingestEvent;
    host.ingestEvent = vi.fn(async (idempotencyKey, payload, options) => {
      if ((payload.message as { steered?: boolean } | undefined)?.steered) return undefined;
      return await ingestEvent(idempotencyKey, payload, options);
    }) as never;
    let drainError: unknown;
    host.turnRuntime.runStream = vi.fn(async function* (input: ChatTurnAgentRunnerInput) {
      host.steerService.enqueue({ sessionId: "session-1", expectedTurnId: "turn-1", instruction: "use metric units" });
      drainError = await input.drainSteers?.().catch((error: unknown) => error);
      yield answer("Answer.");
    }) as never;

    for await (const _chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "How far is the coast?" },
      createPreparedTurn(),
      "chat_thread_turn_appended",
    )) {
      // Drain the turn.
    }

    expect(drainError).toBeInstanceOf(Error);
    expect((drainError as Error).message).toBe("Chat turn turn-1 steer ingest skipped its canonical write fence.");
  });

  it("records steers queued before the runner starts and hands them to the runner as history", async () => {
    const host = createHost();
    vi.spyOn(host.steerService, "drainPending").mockReturnValueOnce([
      { instruction: "keep it short", enqueuedAt: "2026-04-18T00:00:01.000Z" },
    ]);
    host.turnRuntime.runStream = vi.fn(async function* () {
      yield answer("Short answer.");
    }) as never;

    for await (const _chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "Explain tides." },
      createPreparedTurn(),
      "chat_thread_turn_appended",
    )) {
      // Drain the turn.
    }

    const runnerInput = vi.mocked(host.turnRuntime.runStream).mock.calls[0]?.[0] as ChatTurnAgentRunnerInput;
    expect(runnerInput.historyMessages).toEqual([{ role: "user", content: "[Steer] keep it short" }]);
    // Passed again on their own, so passes that rebuild their messages (the fallback answer) keep them.
    expect(runnerInput.startupSteerMessages).toEqual([{ role: "user", content: "[Steer] keep it short" }]);
    expect(host.ingestEvent).toHaveBeenCalledWith(
      expect.any(String),
      steeredUserMessage("keep it short"),
      expect.objectContaining({ onCommit: expect.any(Function) }),
    );
  });

  it("delivers a steer queued during an orchestration model call to the next call and records it", async () => {
    const host = createHost();
    host.resolvePreparedTurnOrchestration = vi.fn(async () => createModeOrchestrationResolution()) as never;
    const sentMessages: unknown[][] = [];
    host.createChatCompletion = vi.fn(async (request: { messages: unknown[] }) => {
      sentMessages.push([...request.messages]);
      if (sentMessages.length === 1) {
        host.steerService.enqueue({
          sessionId: "session-1",
          expectedTurnId: "turn-1",
          instruction: "use metric units",
        });
        return {
          model: "gpt-5.4",
          choices: [{ index: 0, message: { content: "Planner output" }, finish_reason: "stop" }],
        };
      }
      return { model: "gpt-5.4", choices: [{ index: 0, message: { content: "Plan in km." }, finish_reason: "stop" }] };
    }) as never;

    for await (const _chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "plan dinner", mode: "cowork" } as never,
      createPreparedTurn({ mode: "cowork" }),
      "chat_thread_turn_appended",
      createModeOrchestrationResolution(),
    )) {
      // Drain the turn.
    }

    expect(sentMessages).toHaveLength(2);
    expect(sentMessages[0]).not.toContainEqual({ role: "user", content: "[Steer] use metric units" });
    expect(sentMessages[1]).toContainEqual({ role: "user", content: "[Steer] use metric units" });
    expect(host.ingestEvent).toHaveBeenCalledWith(
      expect.any(String),
      steeredUserMessage("use metric units"),
      expect.objectContaining({ onCommit: expect.any(Function) }),
    );
  });

  /** What was still queued when the turn unregistered its steer queue. */
  const captureQueueAtUnregister = (host: ReturnType<typeof createHost>) => {
    const steerService = host.steerService;
    const unregister = steerService.unregisterActiveTurn.bind(steerService);
    let queued: unknown[] | undefined;
    vi.spyOn(steerService, "unregisterActiveTurn").mockImplementation((input) => {
      queued = steerService.drainPending(input);
      unregister(input);
    });
    return () => queued;
  };
  /** The operator sends a steer while the stream service writes the runner's answer. */
  const enqueueSteerWhileAnswerIsWritten = (host: ReturnType<typeof createHost>, failSteerIngest = false) => {
    const ingestEvent = host.ingestEvent;
    host.ingestEvent = vi.fn(async (idempotencyKey, payload, options) => {
      const message = payload.message as { role?: string; steered?: boolean } | undefined;
      if (message?.steered && failSteerIngest) throw new Error("transcript write failed for: use metric units");
      if (message?.role === "assistant") {
        expect(
          host.steerService.enqueue({
            sessionId: "session-1",
            expectedTurnId: "turn-1",
            instruction: "use metric units",
          }),
        ).toMatchObject({
          accepted: true,
        });
      }
      return await ingestEvent(idempotencyKey, payload, options);
    }) as never;
  };
  const runDirectTurn = async (host: ReturnType<typeof createHost>) => {
    host.turnRuntime.runStream = vi.fn(async function* () {
      yield answer("The coast is about 5 miles away.");
    }) as never;
    const chunks: ChatStreamChunkDraft[] = [];
    for await (const chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "How far is the coast?" },
      createPreparedTurn(),
      "chat_thread_turn_appended",
    )) {
      chunks.push(chunk);
    }
    return chunks;
  };

  it("records a steer that arrives after the runner's last model call without calling the model again", async () => {
    const baselineChunks = await runDirectTurn(createHost());
    const host = createHost();
    const queueAtUnregister = captureQueueAtUnregister(host);
    enqueueSteerWhileAnswerIsWritten(host);

    const chunks = await runDirectTurn(host);

    expect(host.turnRuntime.runStream).toHaveBeenCalledTimes(1);
    expect(host.createChatCompletion).not.toHaveBeenCalled();
    expect(host.ingestEvent).toHaveBeenCalledWith(
      expect.any(String),
      steeredUserMessage("use metric units"),
      expect.objectContaining({ onCommit: expect.any(Function) }),
    );
    const messages = ingestedMessages(host);
    expect(messages.findIndex((message) => message?.steered === true)).toBeGreaterThan(
      messages.findIndex((message) => message?.role === "assistant"),
    );
    expect(queueAtUnregister()).toEqual([]);
    expect(chunks.map((chunk) => chunk.type)).toEqual(baselineChunks.map((chunk) => chunk.type));
    expect(host.storage.chatTurnTraces.get("turn-1").status).toBe("completed");
  });

  it("records a steer sent while the turn stops for an approval wait", async () => {
    const host = createHost();
    const queueAtUnregister = captureQueueAtUnregister(host);
    host.turnRuntime.runStream = vi.fn(async function* () {
      yield { type: "approval_required", sessionId: "session-1", turnId: "turn-1", approvalId: "approval-1" };
    }) as never;
    host.storage.chatToolRuns.listByTurn = vi.fn(() => [
      { toolRunId: "tool-1", turnId: "turn-1", toolName: "shell.exec", status: "approval_required" },
    ]) as never;

    const chunks: ChatStreamChunkDraft[] = [];
    for await (const chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "run command", mode: "code" } as never,
      createPreparedTurn({ mode: "code" }),
      "chat_thread_turn_appended",
    )) {
      chunks.push(chunk);
      if (chunk.type === "approval_required") {
        expect(
          host.steerService.enqueue({
            sessionId: "session-1",
            expectedTurnId: "turn-1",
            instruction: "use metric units",
          }),
        ).toMatchObject({
          accepted: true,
        });
      }
    }

    expect(host.turnRuntime.runStream).toHaveBeenCalledTimes(1);
    expect(host.createChatCompletion).not.toHaveBeenCalled();
    expect(ingestedMessages(host)).toEqual([{ role: "user", content: "use metric units", steered: true }]);
    expect(queueAtUnregister()).toEqual([]);
    expect(chunks.map((chunk) => chunk.type)).toEqual(["message_start", "approval_required", "trace_update"]);
  });

  it("keeps the steers after a failed steer ingest queued and records them before the turn ends", async () => {
    const host = createHost();
    const queueAtUnregister = captureQueueAtUnregister(host);
    const ingestEvent = host.ingestEvent;
    const steerIngestAttempts: string[] = [];
    host.ingestEvent = vi.fn(async (idempotencyKey, payload, options) => {
      const message = payload.message as { content?: string; steered?: boolean } | undefined;
      if (message?.steered) {
        steerIngestAttempts.push(String(message.content));
        if (message.content === "second") throw new Error("transcript write failed");
      }
      return await ingestEvent(idempotencyKey, payload, options);
    }) as never;
    let drainError: unknown;
    host.turnRuntime.runStream = vi.fn(async function* (input: ChatTurnAgentRunnerInput) {
      for (const instruction of ["first", "second", "third"]) {
        host.steerService.enqueue({ sessionId: "session-1", expectedTurnId: "turn-1", instruction });
      }
      drainError = await input.drainSteers?.().catch((error: unknown) => error);
      yield answer("Answer.");
    }) as never;

    for await (const _chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "How far is the coast?" },
      createPreparedTurn(),
      "chat_thread_turn_appended",
    )) {
      // Drain the turn.
    }

    expect((drainError as Error).message).toBe("transcript write failed");
    // The failed steer is never retried, since its write may have committed. The one after it
    // stayed queued and is recorded once, after the answer, by the end-of-turn drain.
    expect(steerIngestAttempts).toEqual(["first", "second", "third"]);
    const messages = ingestedMessages(host);
    expect(messages.findIndex((message) => message?.content === "third")).toBeGreaterThan(
      messages.findIndex((message) => message?.role === "assistant"),
    );
    expect(queueAtUnregister()).toEqual([]);
  });

  it("refuses a steer sent once the finishing turn closes its queue and records the ones sent before", async () => {
    const host = createHost();
    const queueAtUnregister = captureQueueAtUnregister(host);
    const steerService = host.steerService;
    const close = steerService.closeActiveTurn.bind(steerService);
    let sentAfterClose: unknown;
    vi.spyOn(steerService, "closeActiveTurn").mockImplementation((input) => {
      expect(
        steerService.enqueue({ sessionId: "session-1", expectedTurnId: "turn-1", instruction: "sent before close" })
          .accepted,
      ).toBe(true);
      close(input);
      sentAfterClose = steerService.enqueue({
        sessionId: "session-1",
        expectedTurnId: "turn-1",
        instruction: "sent after close",
      });
    });

    await runDirectTurn(host);

    expect(sentAfterClose).toEqual({
      sessionId: "session-1",
      turnId: "turn-1",
      accepted: false,
      reason: "This reply is finishing. Send your note as a new message.",
    });
    expect(
      ingestedMessages(host)
        .filter((message) => message?.steered === true)
        .map((message) => message?.content),
    ).toEqual(["sent before close"]);
    expect(queueAtUnregister()).toEqual([]);
  });

  it("keeps the turn's outcome and logs without the steer text when a late steer cannot be recorded", async () => {
    const baselineHost = createHost();
    const baselineChunks = await runDirectTurn(baselineHost);
    const host = createHost();
    enqueueSteerWhileAnswerIsWritten(host, true);
    const unregister = vi.spyOn(host.steerService, "unregisterActiveTurn");
    const stderrLines: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      stderrLines.push(String(chunk));
      return true;
    });

    let chunks: ChatStreamChunkDraft[];
    try {
      chunks = await runDirectTurn(host);
    } finally {
      stderr.mockRestore();
    }

    expect(chunks.map((chunk) => chunk.type)).toEqual(baselineChunks.map((chunk) => chunk.type));
    expect(host.storage.chatTurnTraces.get("turn-1")).toMatchObject({
      status: "completed",
      assistantMessageId: "assistant-1",
    });
    expect(unregister).toHaveBeenCalledWith({ sessionId: "session-1", turnId: "turn-1" });
    expect(host.endActiveChatTurnExecution).toHaveBeenCalledWith("turn-1", expect.any(AbortController));
    const logged = stderrLines.filter((line) => line.includes("steers that arrived after the last model call"));
    expect(logged).toHaveLength(1);
    expect(JSON.parse(logged[0]!)).toMatchObject({
      level: "warn",
      sessionId: "session-1",
      turnId: "turn-1",
      errorName: "Error",
    });
    expect(logged[0]).not.toContain("use metric units");
  });
});

describe("isTerminalSynthesisStep", () => {
  const plan = {
    steps: [
      { stepId: "a", role: "planner", stage: 0, delegatedRole: "Planner" },
      { stepId: "b", role: "synthesizer", stage: 1, delegatedRole: "Synthesis" },
    ],
  } as never;

  it("returns true for the sole delegated synthesizer in the top stage", () => {
    expect(isTerminalSynthesisStep(plan, (plan as any).steps[1])).toBe(true);
  });

  it("returns false for a non-synthesizer sibling that shares the top stage", () => {
    const tiePlan = {
      steps: [
        { stepId: "a", role: "worker", stage: 1, delegatedRole: "Worker" },
        { stepId: "b", role: "synthesizer", stage: 1, delegatedRole: "Synthesis" },
      ],
    } as never;
    // The synthesizer is NOT alone in the max stage, so even it is buffered.
    expect(isTerminalSynthesisStep(tiePlan, (tiePlan as any).steps[1])).toBe(false);
  });

  it("returns false for a synthesizer that is not in the top stage", () => {
    const midPlan = {
      steps: [
        { stepId: "a", role: "synthesizer", stage: 1, delegatedRole: "Synthesis" },
        { stepId: "b", role: "critic", stage: 2, delegatedRole: "Critic" },
      ],
    } as never;
    expect(isTerminalSynthesisStep(midPlan, (midPlan as any).steps[0])).toBe(false);
  });

  it("returns false for a synthesizer without a delegatedRole (e.g. chat mode)", () => {
    const chatPlan = {
      steps: [
        { stepId: "a", role: "answerer", stage: 0 },
        { stepId: "b", role: "synthesizer", stage: 1 },
      ],
    } as never;
    expect(isTerminalSynthesisStep(chatPlan, (chatPlan as any).steps[1])).toBe(false);
  });
});

describe("streamPreparedAgentChatTurn S1 terminal-token streaming", () => {
  it("yields real terminal deltas (parent ids) before message_done and persists the matching finalText", async () => {
    const host = createHost();
    host.resolvePreparedTurnOrchestration = vi.fn(async () => createDelegatedModeOrchestrationResolution()) as never;
    host.agentSendChatMessage = plannerBufferedSendMock() as never;
    const childStream = childStreamMock({
      deltas: ["## Dinner Party Plan\n\n", "Final host-ready checklist."],
    });
    host.agentSendChatMessageStream = childStream as never;

    const chunks: any[] = [];
    for await (const chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "plan dinner", mode: "cowork" } as never,
      createPreparedTurn({ mode: "cowork" }),
      "chat_thread_turn_appended",
      createDelegatedModeOrchestrationResolution(),
    )) {
      chunks.push(chunk);
    }

    const finalText = "## Dinner Party Plan\n\nFinal host-ready checklist.";
    const realDeltas = chunks.filter((chunk) => chunk.type === "delta");
    const messageDoneIndex = chunks.findIndex((chunk) => chunk.type === "message_done");
    const firstDeltaIndex = chunks.findIndex((chunk) => chunk.type === "delta");

    // (a) the terminal child's real deltas were forwarded live, before done.
    expect(childStream).toHaveBeenCalledTimes(1);
    expect(firstDeltaIndex).toBeGreaterThan(0);
    expect(firstDeltaIndex).toBeLessThan(messageDoneIndex);
    // The forwarded deltas carry the PARENT turn + assistant message ids.
    for (const delta of realDeltas) {
      expect(delta.turnId).toBe("turn-1");
      expect(delta.messageId).toBe("assistant-1");
    }
    // (b) no synthetic 120-char split: deltas are exactly the streamed pieces,
    // and their concat equals finalText (one piece per streamed token group).
    expect(realDeltas.map((delta) => delta.delta)).toEqual(["## Dinner Party Plan\n\n", "Final host-ready checklist."]);
    expect(realDeltas.map((delta) => delta.delta).join("")).toBe(finalText);
    expect(chunks[messageDoneIndex].content).toBe(finalText);
    // (c) persistence received the complete finalText.
    expect(host.ingestEvent).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        message: expect.objectContaining({ role: "assistant", content: finalText }),
      }),
      expect.objectContaining({ onCommit: expect.any(Function) }),
    );
  });

  it("does not drop terminal deltas when the parent stream is backpressured", async () => {
    const host = createHost();
    host.resolvePreparedTurnOrchestration = vi.fn(async () => createDelegatedModeOrchestrationResolution()) as never;
    host.agentSendChatMessage = plannerBufferedSendMock() as never;
    const deltas = Array.from({ length: 320 }, (_value, index) => `d${index}|`);
    const finalText = deltas.join("");
    host.agentSendChatMessageStream = childStreamMock({ deltas }) as never;

    const iterator = streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "plan dinner", mode: "cowork" } as never,
      createPreparedTurn({ mode: "cowork" }),
      "chat_thread_turn_appended",
      createDelegatedModeOrchestrationResolution(),
    )[Symbol.asyncIterator]();

    const chunks: any[] = [];
    while (!chunks.some((chunk) => chunk.type === "delta")) {
      const next = await iterator.next();
      expect(next.done).toBe(false);
      chunks.push(next.value);
    }

    await new Promise((resolve) => setTimeout(resolve, 0));

    while (true) {
      const next = await iterator.next();
      if (next.done) {
        break;
      }
      chunks.push(next.value);
    }

    const streamedDeltas = chunks.filter((chunk) => chunk.type === "delta").map((chunk) => chunk.delta);
    expect(streamedDeltas).toEqual(deltas);
    expect(streamedDeltas.join("")).toBe(finalText);
    expect(chunks.find((chunk) => chunk.type === "message_done")?.content).toBe(finalText);
  });

  it("uses the byte-identical buffered path when the kill switch is engaged", async () => {
    const host = createHost();
    host.isFeatureEnabled = vi.fn((flag: string) => flag === "orchestrationFinalStreamingV1Disabled") as never;
    host.resolvePreparedTurnOrchestration = vi.fn(async () => createDelegatedModeOrchestrationResolution()) as never;
    // Both delegated steps go through the buffered send; the synthesizer returns
    // the final output. The stream API must NOT be consulted.
    host.agentSendChatMessage = vi.fn(async (_sessionId: string, request: any) => ({
      sessionId: "delegate-session",
      userMessage: { messageId: "delegate-user" },
      assistantMessage: {
        messageId: "delegate-assistant",
        content: /Delegated role:\s*Synthesis/.test(request.content) ? "Final buffered answer." : "Planner output.",
      },
      turnId: "delegate-turn",
      trace: {
        turnId: "delegate-turn",
        sessionId: "delegate-session",
        status: "completed",
        model: "delegate-model",
        routing: { effectiveProviderId: "delegate-provider" },
      },
      citations: [],
      routing: { effectiveProviderId: "delegate-provider" },
    })) as never;
    const childStream = childStreamMock({ deltas: ["should not be used"] });
    host.agentSendChatMessageStream = childStream as never;

    const chunks: any[] = [];
    for await (const chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "plan dinner", mode: "cowork" } as never,
      createPreparedTurn({ mode: "cowork" }),
      "chat_thread_turn_appended",
      createDelegatedModeOrchestrationResolution(),
    )) {
      chunks.push(chunk);
    }

    expect(childStream).not.toHaveBeenCalled();
    const messageDone = chunks.find((chunk) => chunk.type === "message_done");
    expect(messageDone?.content).toBe("Final buffered answer.");
    // The buffered path emits the synthetic split (mocked to a single chunk).
    const deltas = chunks.filter((chunk) => chunk.type === "delta");
    expect(deltas.map((delta) => delta.delta)).toEqual(["Final buffered answer."]);
  });

  it("replaces a streamed draft through message_done when the final answer diverges", async () => {
    const host = createHost();
    host.resolvePreparedTurnOrchestration = vi.fn(async () => createDelegatedModeOrchestrationResolution()) as never;
    host.agentSendChatMessage = plannerBufferedSendMock() as never;
    const childStream = childStreamMock({
      deltas: ["partial draft "],
      doneContent: "Recovered authoritative final answer.",
    });
    host.agentSendChatMessageStream = childStream as never;

    const chunks: any[] = [];
    for await (const chunk of streamPreparedAgentChatTurn(
      host,
      "session-1",
      { content: "plan dinner", mode: "cowork" } as never,
      createPreparedTurn({ mode: "cowork" }),
      "chat_thread_turn_appended",
      createDelegatedModeOrchestrationResolution(),
    )) {
      chunks.push(chunk);
    }

    const messageDone = chunks.find((chunk) => chunk.type === "message_done");
    expect(messageDone?.content).toBe("Recovered authoritative final answer.");
    const deltas = chunks.filter((chunk) => chunk.type === "delta");
    const deltaTexts = deltas.map((delta) => delta.delta);
    expect(deltaTexts).toEqual(["partial draft "]);
    expect(host.ingestEvent).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        message: expect.objectContaining({ content: "Recovered authoritative final answer." }),
      }),
      expect.objectContaining({ onCommit: expect.any(Function) }),
    );
  });
});

describe("executeDelegatedPlanStep S1 streaming fallback", () => {
  it.each([false, true])("propagates durable interruption even with a terminal result (%s)", async (sendTerminal) => {
    const host = createHost();
    const interruption = new Error("worker interrupted");
    interruption.name = "DurableWorkerInterruptionError";
    const childStream = childStreamMock({ deltas: ["Partial answer."], doneContent: "Final answer." });
    host.agentSendChatMessageStream = vi.fn(async function* () {
      if (sendTerminal) yield* childStream();
      throw interruption;
    }) as never;
    host.agentSendChatMessage = vi.fn() as never;

    await expect(
      executeDelegatedPlanStep(host, createPreparedTurn({ mode: "cowork" }), {
        ...createDelegatedStepInput(),
        streamTerminalStep: true,
        finalDeltaSink: { push: vi.fn(), markStreamed: vi.fn() },
      } as never),
    ).rejects.toBe(interruption);
    expect(host.agentSendChatMessage).not.toHaveBeenCalled();
  });

  it("streams the terminal child and reconstructs the completed step result", async () => {
    const host = createHost();
    const childStream = childStreamMock({ deltas: ["Final ", "answer."] });
    host.agentSendChatMessageStream = childStream as never;
    const pushed: string[] = [];
    let streamedMarked = false;

    const result = await executeDelegatedPlanStep(host, createPreparedTurn({ mode: "cowork" }), {
      ...createDelegatedStepInput(),
      streamTerminalStep: true,
      finalDeltaSink: {
        push: (delta: string) => pushed.push(delta),
        markStreamed: () => {
          streamedMarked = true;
        },
      },
    } as never);

    expect(childStream).toHaveBeenCalledTimes(1);
    expect(host.agentSendChatMessage).not.toHaveBeenCalled();
    expect(pushed).toEqual(["Final ", "answer."]);
    expect(streamedMarked).toBe(true);
    expect(result.status).toBe("completed");
    expect(result.output).toBe("Final answer.");
  });

  it("fails without repeating an already dispatched child when the stream throws before any delta", async () => {
    const host = createHost();
    const childStream = vi.fn(() => ({
      [Symbol.asyncIterator]() {
        return {
          async next() {
            throw new Error("stream exploded before first token");
          },
        };
      },
    }));
    host.agentSendChatMessageStream = childStream as never;
    host.agentSendChatMessage = vi.fn() as never;
    const pushed: string[] = [];

    const result = await executeDelegatedPlanStep(host, createPreparedTurn({ mode: "cowork" }), {
      ...createDelegatedStepInput(),
      streamTerminalStep: true,
      finalDeltaSink: { push: (delta: string) => pushed.push(delta), markStreamed: () => {} },
    } as never);

    expect(childStream).toHaveBeenCalledTimes(1);
    expect(host.agentSendChatMessage).not.toHaveBeenCalled();
    expect(pushed).toEqual([]);
    expect(result.status).toBe("failed");
    expect(result.error).toBe("stream exploded before first token");
  });

  it("does NOT re-send after a delta when the stream throws mid-flight", async () => {
    const host = createHost();
    const childStream = vi.fn(async function* () {
      yield {
        type: "delta",
        sessionId: "delegate-session",
        turnId: "child-turn-1",
        messageId: "child-msg-1",
        delta: "partial ",
      };
      yield {
        type: "trace_update",
        sessionId: "delegate-session",
        turnId: "child-turn-1",
        trace: {
          turnId: "child-turn-1",
          sessionId: "delegate-session",
          status: "completed",
          model: "delegate-model",
          routing: { effectiveProviderId: "delegate-provider" },
        },
      };
      yield {
        type: "message_done",
        sessionId: "delegate-session",
        turnId: "child-turn-1",
        messageId: "child-msg-1",
        content: "partial recovered",
      };
      throw new Error("stream exploded after message_done");
    });
    host.agentSendChatMessageStream = childStream as never;
    host.agentSendChatMessage = vi.fn() as never;
    const pushed: string[] = [];

    const result = await executeDelegatedPlanStep(host, createPreparedTurn({ mode: "cowork" }), {
      ...createDelegatedStepInput(),
      streamTerminalStep: true,
      finalDeltaSink: { push: (delta: string) => pushed.push(delta), markStreamed: () => {} },
    } as never);

    // A token already reached the parent → never re-send (would duplicate).
    expect(host.agentSendChatMessage).not.toHaveBeenCalled();
    expect(pushed).toEqual(["partial "]);
    // Reconstructed from the terminal message_done/trace that was already seen.
    expect(result.status).toBe("completed");
    expect(result.output).toBe("partial recovered");
  });

  it.each([true, false])("fails an incomplete delegated stream (throws = %s)", async (throws) => {
    const host = createHost();
    const childStream = vi.fn(async function* () {
      yield {
        type: "trace_update",
        sessionId: "delegate-session",
        turnId: "child-turn-1",
        trace: {
          turnId: "child-turn-1",
          sessionId: "delegate-session",
          status: "running",
          model: "delegate-model",
          routing: { effectiveProviderId: "delegate-provider" },
        },
      };
      yield {
        type: "delta",
        sessionId: "delegate-session",
        turnId: "child-turn-1",
        messageId: "child-msg-1",
        delta: "partial ",
      };
      if (throws) throw new Error("stream exploded before terminal result");
    });
    host.agentSendChatMessageStream = childStream as never;
    host.agentSendChatMessage = vi.fn() as never;
    const pushed: string[] = [];

    const result = await executeDelegatedPlanStep(host, createPreparedTurn({ mode: "cowork" }), {
      ...createDelegatedStepInput(),
      streamTerminalStep: true,
      finalDeltaSink: { push: (delta: string) => pushed.push(delta), markStreamed: () => {} },
    } as never);

    expect(host.agentSendChatMessage).not.toHaveBeenCalled();
    expect(pushed).toEqual(["partial "]);
    expect(result.status).toBe("failed");
    expect(result.output).toBeUndefined();
    expect(result.error).toBe(
      throws
        ? "stream exploded before terminal result"
        : "The delegated stream ended before reporting a terminal result.",
    );
  });

  it("fails the delegated step when a post-delta stream error leaves a transient waiting_for_tool trace", async () => {
    const host = createHost();
    const childStream = vi.fn(async function* () {
      yield {
        type: "delta",
        sessionId: "delegate-session",
        turnId: "child-turn-1",
        messageId: "child-msg-1",
        delta: "partial ",
      };
      // Transient in-flight marker patched in right before a tool call; the child
      // then crashes before the tool result / message_done arrives.
      yield {
        type: "trace_update",
        sessionId: "delegate-session",
        turnId: "child-turn-1",
        trace: {
          turnId: "child-turn-1",
          sessionId: "delegate-session",
          status: "waiting_for_tool",
          model: "delegate-model",
          routing: { effectiveProviderId: "delegate-provider" },
        },
      };
      throw new Error("stream exploded mid tool call");
    });
    host.agentSendChatMessageStream = childStream as never;
    host.agentSendChatMessage = vi.fn() as never;
    const pushed: string[] = [];

    const result = await executeDelegatedPlanStep(host, createPreparedTurn({ mode: "cowork" }), {
      ...createDelegatedStepInput(),
      streamTerminalStep: true,
      finalDeltaSink: { push: (delta: string) => pushed.push(delta), markStreamed: () => {} },
    } as never);

    // waiting_for_tool is not an authoritative terminal trace, so the mid-tool-call
    // failure must surface as a failed step rather than a "running"/partial result.
    expect(host.agentSendChatMessage).not.toHaveBeenCalled();
    expect(pushed).toEqual(["partial "]);
    expect(result.status).toBe("failed");
    expect(result.output).toBeUndefined();
    expect(result.error).toBe("stream exploded mid tool call");
  });
});

function createHost(): ChatTurnStreamHost & {
  storage: {
    chatTurnTraces: {
      get: (turnId: string) => ChatTurnTraceRecord;
      patch: ReturnType<typeof vi.fn>;
      patchIfStatus: ReturnType<typeof vi.fn>;
    };
  };
  hooksService: {
    runInlineHooks: ReturnType<typeof vi.fn>;
    enqueueAfterHooks: ReturnType<typeof vi.fn>;
  };
} {
  let trace: ChatTurnTraceRecord = {
    turnId: "turn-1",
    sessionId: "session-1",
    userMessageId: "user-1",
    parentTurnId: "turn-0",
    branchKind: "append",
    status: "running",
    mode: "chat",
    webMode: "off",
    memoryMode: "off",
    thinkingLevel: "standard",
    startedAt: "2026-04-18T00:00:00.000Z",
    toolRuns: [],
    citations: [],
    routing: {},
  };

  const patchTrace = vi.fn((_turnId: string, patch: Partial<ChatTurnTraceRecord>) => {
    trace = { ...trace, ...patch };
    return trace;
  });
  const patchTraceIfStatus = vi.fn(
    (_turnId: string, expected: ChatTurnTraceRecord["status"][], patch: Partial<ChatTurnTraceRecord>) =>
      expected.includes(trace.status) ? patchTrace(_turnId, patch) : undefined,
  );

  return {
    storage: {
      chatDelegationSteps: {
        create: vi.fn((input) => ({
          ...input,
          status: input.status ?? "pending",
          startedAt: input.startedAt ?? "2026-04-18T00:00:00.000Z",
        })),
        patch: vi.fn((stepId, input) => ({
          stepId,
          runId: "run-1",
          role: "synthesizer",
          index: 1,
          startedAt: "2026-04-18T00:00:00.000Z",
          ...input,
        })),
        listByRun: vi.fn(() => []),
      },
      chatToolRuns: {
        listByTurn: vi.fn(() => []),
        listByTurnIds: vi.fn(() => new Map()),
      },
      chatExecutionPlans: {
        create: vi.fn((input) => ({
          planId: "plan-1",
          ...input,
          steps: input.steps ?? [],
        })),
        patch: vi.fn(),
        get: vi.fn(() => ({ planId: "plan-1", steps: [] })),
      },
      chatDelegationRuns: {
        create: vi.fn(),
        patch: vi.fn(),
      },
      chatSessionProjects: {
        get: vi.fn(),
      },
      chatTurnTraces: {
        create: vi.fn(() => trace),
        patch: patchTrace,
        patchIfStatus: patchTraceIfStatus,
        get: vi.fn((_turnId: string) => trace),
      },
    },
    turnRuntime: {
      runStream: vi.fn(async function* () {}),
    },
    hooksService: {
      runInlineHooks: vi.fn(async () => ({ runs: [] })),
      enqueueAfterHooks: vi.fn(),
    } as never,
    resolvePreparedTurnOrchestration: vi.fn(async () => undefined),
    createChatCompletion: vi.fn(),
    recordDevDiagnostic: vi.fn(),
    buildChatOrchestrationSummary: vi.fn((input) => ({
      runId: input.runId,
      objective: input.objective,
      workflowTemplate: input.routeDecision.workflowTemplate,
      status: input.finalized ? "completed" : "running",
      modePolicy: input.modePolicy,
      visibility: input.routeDecision.visibility,
      finalSummary: input.finalSummary,
      integritySignals: input.integritySignals,
      routeDecision: input.routeDecision,
      steps: input.stepResults.map((step: any) => ({
        stepId: step.stepId,
        role: step.role,
        label: step.label,
        index: step.index,
        status: step.status,
        providerId: step.providerId,
        model: step.model,
        startedAt: step.startedAt,
        finishedAt: step.finishedAt,
        durationMs: step.durationMs,
        summary: step.summary,
        error: step.error,
      })),
    })),
    createChatSession: vi.fn(() => ({
      sessionId: "delegate-session",
      sessionKey: "mission:operator:delegate-session",
      workspaceId: "default",
      scope: "mission",
      includeInHistory: true,
      pinned: false,
      lifecycleStatus: "active",
      channel: "mission",
      account: "operator",
      updatedAt: "2026-04-18T00:00:00.000Z",
      lastActivityAt: "2026-04-18T00:00:00.000Z",
      tokenTotal: 0,
      costUsdTotal: 0,
    })),
    inheritDelegatedSessionToolGrants: vi.fn(),
    updateChatSessionPrefs: vi.fn(),
    agentSendChatMessage: vi.fn(),
    agentSendChatMessageStream: vi.fn(async function* () {}),
    isFeatureEnabled: vi.fn(() => false),
    beginActiveChatTurnExecution: vi.fn(() => new AbortController()),
    endActiveChatTurnExecution: vi.fn(),
    getActiveChatTurnStream: vi.fn(() => ({
      registrationId: "stream-registration-1",
      sessionId: "session-1",
      turnId: "turn-1",
      startedAt: "2026-04-18T00:00:00.000Z",
      nextSequence: 1,
      completed: false,
    })),
    createHydratedChatTurnTrace: vi.fn((_turnId: string, nextTrace: ChatTurnTraceRecord) => nextTrace),
    steerService: new ChatSteerService(),
    ingestEvent: vi.fn(async (_idempotencyKey, _payload, options?: { onCommit?: () => unknown | Promise<unknown> }) => {
      await options?.onCommit?.();
      return undefined;
    }),
    updateActiveLeafOrThrow: vi.fn(),
    collectCapabilityUpgradeSuggestions: vi.fn(async () => []),
    collectSpecialistCandidateSuggestions: vi.fn(() => []),
    publishRealtime: vi.fn(),
    extractAndPersistLearnedMemory: vi.fn(),
    recordTurnCommitments: vi.fn(),
    scheduleChatMemoryContextPrewarm: vi.fn(),
    scheduleMemoryMaintenancePostTurnEvaluation: vi.fn(),
    scheduleBackgroundReviewIfDue: vi.fn(),
    recordCapabilityGapFromTrace: vi.fn(),
    markChatTurnCancelled: vi.fn(() => trace),
  } as unknown as ChatTurnStreamHost & {
    storage: {
      chatTurnTraces: {
        get: (turnId: string) => ChatTurnTraceRecord;
        patch: ReturnType<typeof vi.fn>;
        patchIfStatus: ReturnType<typeof vi.fn>;
      };
    };
    hooksService: {
      runInlineHooks: ReturnType<typeof vi.fn>;
      enqueueAfterHooks: ReturnType<typeof vi.fn>;
    };
  };
}

function createPreparedTurn(
  overrides: {
    mode?: "chat" | "cowork" | "code";
    normalizationProfile?: string;
    subagentPolicy?: "off" | "ask_when_useful" | "auto_when_useful";
    parentDelegationStepId?: string;
  } = {},
) {
  const mode = overrides.mode ?? "chat";
  return {
    session: {
      sessionId: "session-1",
    },
    turnId: "turn-1",
    userEventId: "user-1",
    assistantMessageId: "assistant-1",
    parentTurnId: "turn-0",
    branchKind: "append",
    sourceTurnId: undefined,
    parentDelegationStepId: overrides.parentDelegationStepId,
    content: "hello",
    route: {
      provider: "openai",
      model: "gpt-5.4",
    },
    normalized: {
      mode,
      webMode: "off",
      memoryMode: "off",
      thinkingLevel: "standard",
      normalizationProfile: overrides.normalizationProfile,
      subagentPolicy: overrides.subagentPolicy,
    },
    prefs: {
      mode,
      providerId: "openai",
      model: "gpt-5.4",
      webMode: "off",
      memoryMode: "off",
      thinkingLevel: "standard",
      subagentPolicy: overrides.subagentPolicy,
    },
    history: [],
    autonomy: {
      proactiveMode: "off",
      lastProactiveRunId: undefined,
      retrievalMode: "off",
    },
    effectiveToolAutonomy: "manual",
    retrievalTrace: undefined,
    workspaceId: "default",
    resolvedGuidance: {
      globalFilesUsed: [],
      workspaceFilesUsed: [],
      truncated: false,
    },
    modelRouterDecision: routeWithModelRouter({ prompt: "hello" }),
  } as never;
}

function createDelegatedStepInput() {
  const step = {
    stepId: "orch-step-synthesis",
    index: 1,
    role: "synthesizer",
    delegatedRole: "synthesis",
    label: "Synthesis",
    stage: 1,
    objective: "Synthesize the final answer.",
    successCriteria: "Return a concise final handoff.",
    expectedOutput: "Final answer",
    dependsOnStepIds: ["planner"],
    suggestedTools: ["browser.search", "file.find", "code.search"],
    providerId: "delegate-provider",
    model: "delegate-model",
  };
  return {
    task: {
      sessionId: "session-1",
      workspaceId: "default",
      mode: "cowork",
      objective: "review release notes",
      prefs: {
        mode: "cowork",
        providerId: "openai",
        model: "gpt-5.4",
        webMode: "off",
        memoryMode: "off",
        thinkingLevel: "standard",
      },
      conversation: [{ role: "user", content: "Please review the release notes." }],
      historyMessages: [],
    },
    plan: {
      workflowTemplate: "cowork.plan.work.synthesize",
      summary: "Review then synthesize.",
      routeDecision: {
        modePolicy: "cowork",
        workflowTemplate: "cowork.plan.work.synthesize",
        hidden: false,
        visibility: "explicit",
        intensity: "balanced",
        providerPreference: "balanced",
        reviewDepth: "standard",
        parallelism: "sequential",
        selectedRoles: ["Planner", "Synthesis"],
        selectedProviders: [],
        triggerReason: "test",
      },
      steps: [step],
    },
    priorSteps: [],
    step,
    stepIndex: 1,
    runId: "run-1",
  };
}

function createModeOrchestrationResolution() {
  const routeDecision = {
    modePolicy: "cowork",
    workflowTemplate: "cowork.plan.work.synthesize",
    hidden: false,
    visibility: "explicit",
    intensity: "balanced",
    providerPreference: "balanced",
    reviewDepth: "standard",
    parallelism: "sequential",
    selectedRoles: ["Planner", "Synthesis"],
    selectedProviders: [],
    triggerReason: "test",
  };
  const steps = [
    {
      stepId: "orch-step-1",
      index: 0,
      role: "planner",
      stage: 0,
      objective: "Plan the dinner party.",
      parallelizable: false,
      providerId: "openai",
      model: "gpt-5.4",
    },
    {
      stepId: "orch-step-2",
      index: 1,
      role: "synthesizer",
      label: "Synthesis",
      stage: 1,
      objective: "Synthesize the final answer.",
      parallelizable: false,
      dependsOnStepIds: ["orch-step-1"],
      providerId: "openai",
      model: "gpt-5.4",
    },
  ];
  return {
    routerInput: {
      task: {
        sessionId: "session-1",
        workspaceId: "default",
        mode: "cowork",
        objective: "plan dinner",
        prefs: {
          mode: "cowork",
          providerId: "openai",
          model: "gpt-5.4",
          webMode: "off",
          memoryMode: "off",
          thinkingLevel: "standard",
        },
        conversation: [],
        historyMessages: [],
      },
      runtime: {},
      capabilities: [],
      policy: {},
    },
    orchestrationPlan: {
      workflowTemplate: "cowork.plan.work.synthesize",
      routeDecision,
      summary: "Dinner planning workflow.",
      source: "workflow_template",
      steps,
    },
    executionPlanDraft: {
      source: "workflow_template",
      advisoryOnly: false,
      objective: "plan dinner",
      summary: "Dinner planning workflow.",
      steps: steps.map((step) => ({
        stepId: step.stepId,
        index: step.index,
        objective: step.objective,
        parallelizable: step.parallelizable,
        dependsOnStepIds: step.dependsOnStepIds,
        status: "pending",
      })),
    },
  } as never;
}

// A resolution whose terminal synthesizer step carries a `delegatedRole`, so the
// orchestration engine routes it through `executeDelegatedStep` and the S1
// streaming branch (real terminal-token forwarding) can engage.
function createDelegatedModeOrchestrationResolution() {
  const resolution = createModeOrchestrationResolution() as any;
  for (const step of resolution.orchestrationPlan.steps) {
    step.delegatedRole = step.role === "synthesizer" ? "Synthesis" : (step.label ?? step.role);
  }
  return resolution;
}

// Builds a child `agentSendChatMessageStream` mock that yields real `delta`
// chunks (child ids), then an authoritative completed `trace_update`, a
// `message_done`, and a terminal `done` — the live shape the runtime emits.
function childStreamMock(input: {
  deltas: string[];
  doneContent?: string;
  traceStatus?: string;
  childTurnId?: string;
}) {
  const childTurnId = input.childTurnId ?? "child-turn-1";
  const doneContent = input.doneContent ?? input.deltas.join("");
  return vi.fn(async function* () {
    yield { type: "message_start", sessionId: "delegate-session", turnId: childTurnId, messageId: "child-msg-1" };
    for (const delta of input.deltas) {
      yield { type: "delta", sessionId: "delegate-session", turnId: childTurnId, messageId: "child-msg-1", delta };
    }
    yield {
      type: "trace_update",
      sessionId: "delegate-session",
      turnId: childTurnId,
      trace: {
        turnId: childTurnId,
        sessionId: "delegate-session",
        status: input.traceStatus ?? "completed",
        model: "delegate-model",
        routing: { effectiveProviderId: "delegate-provider" },
      },
    };
    yield {
      type: "message_done",
      sessionId: "delegate-session",
      turnId: childTurnId,
      messageId: "child-msg-1",
      content: doneContent,
    };
    yield { type: "done", sessionId: "delegate-session", turnId: childTurnId, messageId: "child-msg-1" };
  });
}

// Drives the orchestration delegated-step completion mock so the engine's
// `executeDelegatedStep` callback resolves quickly: the planner step uses the
// buffered child send (createChatCompletion is NOT used once delegatedRole is
// set), so we stub `agentSendChatMessage` for the non-streamed planner step.
function plannerBufferedSendMock() {
  return vi.fn(async () => ({
    sessionId: "delegate-session",
    userMessage: { messageId: "delegate-user" },
    assistantMessage: { messageId: "delegate-assistant", content: "Planner output." },
    turnId: "planner-turn",
    trace: {
      turnId: "planner-turn",
      sessionId: "delegate-session",
      status: "completed",
      model: "delegate-model",
      routing: { effectiveProviderId: "delegate-provider" },
    },
    citations: [],
    routing: { effectiveProviderId: "delegate-provider" },
  }));
}
