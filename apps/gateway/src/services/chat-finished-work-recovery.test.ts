import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  buildToolEffectEvidence,
  SCHEDULED_TURN_PERMISSION_PROFILE_ID,
  type ChatTurnTraceRecord,
  type DurableRunRecord,
} from "@goatcitadel/contracts";
import { createSqliteAsyncStorage, type ChatToolRunCreateInput, type Storage } from "@goatcitadel/storage";
import { goalStepMessageId } from "./chat-goal-run-messages.js";
import { assertChatTurnToolUseOpen, closeChatTurnToolUse, readChatTurnControl } from "./chat-turn-control.js";
import { isDurableWorkflowRecoverable } from "./durable-execution-service.js";
import { buildDurableLocalProcessLeaseOwnerId, DurableRunService } from "./durable-run-service.js";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "./migrated-storage.test-support.js";
import type { ServiceContext } from "./service-context.js";
import {
  computeEffectiveChatTurnRequestMaterialSha256,
  computeFrozenChatTurnAdmissionMaterialSha256,
} from "./session-control-service.js";
import { SharedHostLifecycleService } from "./shared-host-lifecycle-service.js";

const SESSION = "session-1";
const TURN = "turn-1";
const RUN = "run-1";
const ANSWER = "assistant-1";
const STARTED = "2026-12-26T00:00:00.000Z";
const EXPIRED = "2026-12-26T00:01:00.000Z";
const CLAIM = { chatTurnControlV1: { answersFromResults: { claimedAt: expect.any(String) } } };

const storages = new TempMigratedStorages();
beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);
afterEach(() => storages.cleanup());

type StreamEvent = Record<string, unknown> & { type: string };

interface Seed {
  readonly userMessageId?: string;
  /** The reply that was running when the person sent one more message. */
  readonly sentDuring?: string;
  readonly request?: Record<string, unknown>;
  readonly tools?: readonly Partial<ChatToolRunCreateInput>[];
  readonly events?: readonly StreamEvent[];
  readonly trace?: Partial<ChatTurnTraceRecord>;
  readonly metadata?: Record<string, unknown>;
  readonly leaseOwnerId?: string;
  readonly leaseExpiresAt?: string;
  readonly on?: boolean;
}

/** What the reply saves about a call that got this far. */
function reached(phase: Parameters<typeof buildToolEffectEvidence>[0]["phase"]): Partial<ChatToolRunCreateInput> {
  const { disposition, outcomeKind, evidence } = buildToolEffectEvidence({ potential: "unknown", phase });
  return {
    effectPotential: "unknown",
    effectDisposition: disposition,
    effectOutcomeKind: outcomeKind,
    effectEvidence: evidence,
  };
}
const failed = { status: "failed" as const, result: undefined, error: "It failed.", ...reached("dispatch_failed") };
const edit = { toolName: "fs.patch", args: { path: "src/price.ts" }, result: { path: "src/price.ts" } };
const tests = { toolName: "tests.run", result: { exitCode: 0, stdout: "12 passed" } };
const beforeTools: StreamEvent[] = [
  { type: "message_start", messageId: ANSWER },
  { type: "thinking_delta", delta: "First the price." },
  { type: "delta", delta: "I'll look at the price first." },
];
const toolEvents: StreamEvent[] = [
  { type: "tool_start", toolRun: { toolRunId: "tool-1" } },
  { type: "tool_result", toolRun: { toolRunId: "tool-1" } },
  { type: "trace_update" },
];

/** A reply that a restart cut off after its two tools, before it began to answer. */
function cutOff(seed: Seed = {}) {
  const storage = storages.open();
  const userMessageId = seed.userMessageId ?? "user-1";
  const request = { content: "Fix the price and run the tests.", policyRunId: RUN, ...seed.request };
  const admissionMaterialSha256 = computeFrozenChatTurnAdmissionMaterialSha256(request);
  storage.sessions.upsert({
    sessionId: SESSION,
    sessionKey: `mission:operator:${SESSION}`,
    kind: "dm",
    channel: "mission",
    account: "operator",
    timestamp: STARTED,
  });
  const message = {
    messageId: userMessageId,
    sessionId: SESSION,
    role: "user",
    sourceAuthority: "operator",
    actorType: "user",
    actorId: "operator",
    content: request.content,
    timestamp: STARTED,
  } as const;
  storage.chatMessages.upsert(message);
  if (seed.sentDuring) {
    const messageId = `steer:${seed.sentDuring}:${randomUUID()}`;
    storage.chatMessages.upsert({ ...message, messageId, content: "Rename the helper too.", steered: true });
  }
  storage.durableRuns.createRun({
    runId: RUN,
    workflowKey: "chat.turn.execute",
    status: "running",
    payload: {
      version: "chat.turn.execute.v2",
      admissionId: "admission-1",
      sessionIncarnationId: "incarnation-1",
      admissionMaterialSha256,
      workspaceId: "default",
      admissionAggregateRevision: 1,
      admissionControllerGeneration: 1,
      effectiveRequestMaterialSha256: computeEffectiveChatTurnRequestMaterialSha256(admissionMaterialSha256, request),
      requestActor: { actorKind: "operator", actorId: "operator:test" },
      sessionId: SESSION,
      turnId: TURN,
      userMessageId,
      assistantMessageId: ANSWER,
      branchKind: "new",
      threadEventType: "chat_thread_turn_appended",
      request,
    },
    metadata: { kept: "as it was", ...seed.metadata },
    startedAt: STARTED,
    leaseOwnerId: seed.leaseOwnerId ?? "worker-old",
    leaseHeartbeatAt: STARTED,
    leaseExpiresAt: seed.leaseExpiresAt ?? EXPIRED,
  });
  storage.chatTurnTraces.create({
    turnId: TURN,
    sessionId: SESSION,
    userMessageId,
    status: "running",
    mode: "chat",
    webMode: "auto",
    memoryMode: "auto",
    thinkingLevel: "standard",
    effectiveToolAutonomy: "safe_auto",
    startedAt: STARTED,
    durable: { runId: RUN, status: "running" },
  });
  if (seed.trace) storage.chatTurnTraces.patch(TURN, seed.trace);
  for (const [index, tool] of (seed.tools ?? [edit, tests]).entries()) {
    storage.chatToolRuns.create({
      toolRunId: `tool-${index + 1}`,
      turnId: TURN,
      sessionId: SESSION,
      toolName: "fs.read",
      status: "executed",
      startedAt: STARTED,
      finishedAt: "2026-12-26T00:00:05.000Z",
      ...reached("completed"),
      ...tool,
    });
  }
  for (const [index, payload] of (seed.events ?? [...beforeTools, ...toolEvents]).entries()) {
    storage.chatStreamEvents.append({
      eventId: `event-${index + 1}`,
      sessionId: SESSION,
      turnId: TURN,
      sequence: index + 1,
      runId: RUN,
      chunkType: payload.type,
      payload,
      createdAt: STARTED,
    });
  }
  const host = {
    storage: createSqliteAsyncStorage(storage),
    isFeatureEnabled: vi.fn(async (flag: string) => flag !== "chatFinishedWorkCheckV1Enabled" || (seed.on ?? true)),
  };
  const decide = async () => await isDurableWorkflowRecoverable(host as never, storage.durableRuns.getRun(RUN));
  return { storage, host, decide };
}

/** The takeover of runs whose worker is gone, without starting them again. */
function takeOver({ storage, host }: ReturnType<typeof cutOff>, afterDecision?: () => void) {
  const service = new DurableRunService(
    {
      storage: host.storage,
      config: { assistant: { durable: { enabled: true, workflowTimeoutMs: 30_000 }, mesh: { nodeId: "test-node" } } },
      publishRealtime: () => {},
      requireFeatureEnabled: () => {},
      isFeatureEnabled: () => true,
      normalizeWorkspaceId: (workspaceId?: string) => workspaceId ?? "default",
      gatewaySql: host.storage.gatewaySql,
      llmService: {},
      policyEngine: {},
      logger: { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} },
    } as unknown as ServiceContext,
    {
      backgroundTasks: new Set(),
      sharedHostLifecycle: new SharedHostLifecycleService({ enabled: false }),
      isLocalProcessAlive: () => false,
      workflowRegistry: {
        executeWorkflow: vi.fn(),
        isWorkflowRecoverable: async (run: DurableRunRecord) => {
          const decision = await isDurableWorkflowRecoverable(host as never, run);
          afterDecision?.();
          return decision;
        },
        markWorkflowUnrecoverable: vi.fn(async () => undefined),
      },
    },
  );
  const sweep = (service as unknown as { reconcileRecoverableRuns(): Promise<number> }).reconcileRecoverableRuns;
  return { sweep: async () => await sweep.call(service), run: () => storage.durableRuns.getRun(RUN) };
}

function putBackInTheHandsOfADeadWorker(storage: Storage): void {
  storage.durableRuns.updateRun({
    runId: RUN,
    status: "running",
    leaseOwnerId: "worker-old",
    leaseHeartbeatAt: STARTED,
    leaseExpiresAt: EXPIRED,
    expectedVersion: storage.durableRuns.getRun(RUN).version,
  });
}

describe("a reply that a restart cut off after its tools", () => {
  it("may still write its answer from the recorded results", async () => {
    const { decide } = cutOff();
    // Every other user of this decision sees a refusal, so nothing runs the whole reply again.
    expect(await decide()).toEqual({
      recoverable: false,
      reason: "Durable Chat output was emitted before interruption and cannot be safely replayed.",
      interrupted: true,
      resumeOnceWith: { kept: "as it was", ...CLAIM },
    });
  });

  it("may do so when nothing at all was shown before its tools", async () => {
    const { decide } = cutOff({ events: toolEvents });
    expect(await decide()).toMatchObject({ recoverable: false, interrupted: true, resumeOnceWith: CLAIM });
  });

  it("may do so when you had only sent an earlier reply another message", async () => {
    expect(await cutOff({ sentDuring: "turn-0" }).decide()).toMatchObject({ resumeOnceWith: CLAIM });
  });

  it("may do so when a tool failed or a rule stopped it, because that is known", async () => {
    const blocked = { status: "blocked" as const, error: "Not allowed", ...reached("pre_dispatch_blocked") };
    const { decide } = cutOff({ tools: [edit, { ...tests, ...failed }, { toolName: "shell.exec", ...blocked }] });
    expect(await decide()).toMatchObject({ resumeOnceWith: CLAIM });
  });

  it.each([
    ["after its worker's time ran out", {}],
    [
      "after its process ended",
      {
        leaseOwnerId: buildDurableLocalProcessLeaseOwnerId({ pid: 987_654, nonce: randomUUID() }),
        leaseExpiresAt: "2099-01-01T00:00:00.000Z",
      },
    ],
  ])("is queued once %s, and no tool can run in it any more", async (_name, seed) => {
    const reply = cutOff(seed);
    const { storage, host } = reply;
    const { sweep, run } = takeOver(reply);

    expect(await sweep()).toBe(1);

    expect(run()).toMatchObject({ status: "queued", metadata: { kept: "as it was", ...CLAIM } });
    expect(run().leaseOwnerId).toBeUndefined();
    expect(await readChatTurnControl(host.storage, SESSION, TURN)).toEqual(CLAIM.chatTurnControlV1);
    await expect(assertChatTurnToolUseOpen(host.storage, SESSION, TURN)).rejects.toThrow("recorded results");

    // A second restart in the middle of that answer: once was the only try.
    putBackInTheHandsOfADeadWorker(storage);
    expect(await reply.decide()).toEqual({
      recoverable: false,
      reason: "Durable Chat output was emitted before interruption and cannot be safely replayed.",
      interrupted: true,
    });
    expect(await takeOver(reply).sweep()).toBe(0);
    expect(run().status).not.toBe("queued");
  });

  it("is not queued when it changed between the decision and the takeover", async () => {
    const reply = cutOff();
    const { storage, host } = reply;
    const refuse = { outcome: "denied" as const, actorId: "operator", closedAt: STARTED };
    const { sweep, run } = takeOver(reply, () => {
      const current = storage.durableRuns.getRun(RUN);
      storage.durableRuns.updateRun({
        runId: RUN,
        status: "running",
        expectedVersion: current.version,
        metadata: { ...current.metadata, chatTurnControlV1: { toolClosure: refuse } },
      });
    });

    expect(await sweep()).toBe(0);

    expect(run()).toMatchObject({ status: "running", metadata: { chatTurnControlV1: { toolClosure: refuse } } });
    expect((await readChatTurnControl(host.storage, SESSION, TURN)).answersFromResults).toBeUndefined();
  });

  const text = { type: "delta", delta: "The price is fixed" };
  const started = { status: "started" as const, finishedAt: undefined, result: undefined };
  const waits = {
    status: "approval_required" as const,
    approvalId: "approval-1",
    result: undefined,
    ...reached("approval_wait"),
  };
  const posted = { toolName: "http.post", args: { url: "https://shop.example" } };
  const unsafe: [string, Seed][] = [
    ["its answer had begun to show", { events: [...beforeTools, ...toolEvents, text] }],
    ["its answer was finished", { events: [...toolEvents, { type: "message_done", content: "The price is fixed." }] }],
    ["the saved stream no longer shows its tools", { events: beforeTools }],
    ["a tool was still running", { tools: [edit, { ...tests, ...started, ...reached("dispatch_started") }] }],
    ["a tool waited for approval", { tools: [edit, { ...tests, ...waits }] }],
    ["a tool never recorded its end", { tools: [edit, { ...tests, finishedAt: undefined }] }],
    ["a tool was interrupted", { tools: [edit, { ...tests, ...failed, ...reached("interrupted") }] }],
    ["nobody knows if a message went out", { tools: [{ toolName: "gmail.send", ...failed }] }],
    [
      "nobody knows if a request went out",
      { tools: [{ ...posted, result: { externalOutcome: "unknown_after_send" } }] },
    ],
    [
      "an old record doesn't say what a tool did",
      {
        tools: [
          {
            ...edit,
            effectPotential: undefined,
            effectDisposition: undefined,
            effectOutcomeKind: undefined,
            effectEvidence: undefined,
          },
        ],
      },
    ],
    ["a command still ran in the background", { tools: [{ toolName: "shell.exec_background", result: { pid: 7 } }] }],
    ["helpers were still working", { tools: [{ toolName: "agent.fanout", result: { status: "started" } }] }],
    ["helpers had worked for it", { tools: [{ toolName: "agent.fanout", result: { status: "completed" } }] }],
    ["Code Mode had worked for it", { tools: [{ toolName: "code_mode.request", result: { status: "completed" } }] }],
    ["work was queued elsewhere", { tools: [{ toolName: "video.generate", result: { status: "queued" } }] }],
    ["another tool was about to run", { trace: { status: "waiting_for_tool" } }],
    [
      "it waited for an answer",
      {
        trace: {
          pendingUserInput: {
            promptId: "prompt-1",
            kind: "text",
            question: "Which price?",
            createdAt: STARTED,
          } as unknown as ChatTurnTraceRecord["pendingUserInput"],
        },
      },
    ],
    [
      "helpers were confirmed for it",
      { trace: { routing: { confirmedDelegation: { runId: "run-2", proposalId: "proposal-1", waiting: true } } } },
    ],
    ["a local coding run looks after itself", { trace: { routing: { executionProfile: "sustained_local_coding" } } }],
    [
      "an earlier answer had been shown",
      {
        trace: {
          routing: {
            finishedWork: { phase: "continuing", things: [], earlier: { answer: "Fixed.", comparedResults: 1 } },
          },
        },
      },
    ],
    ["you had sent it another message", { sentDuring: TURN }],
    ["it was tried before", { metadata: { chatTurnControlV1: { answersFromResults: { claimedAt: STARTED } } } }],
    ["helpers were proposed", { metadata: { chatTurnControlV1: { delegationProposal: { proposalId: "p" } } } }],
    ["the setting is off", { on: false }],
    ["it is a goal's own step", { userMessageId: goalStepMessageId(TURN) }],
    ["it was scheduled", { request: { permissionProfileId: SCHEDULED_TURN_PERMISSION_PROFILE_ID } }],
    ["it is an evaluation", { request: { normalizationProfile: "prompt_pack_harness" } }],
  ];

  it.each(unsafe)("keeps today's refusal when %s", async (_name, seed) => {
    const decision = await cutOff(seed).decide();
    expect(decision.recoverable).toBe(false);
    expect(decision).not.toHaveProperty("resumeOnceWith");
  });

  it("keeps today's refusal when its answer was saved", async () => {
    const { storage, decide } = cutOff();
    storage.chatMessages.upsert({
      messageId: ANSWER,
      sessionId: SESSION,
      role: "assistant",
      sourceAuthority: "agent_proposed",
      actorType: "agent",
      actorId: "assistant",
      content: "The price is fixed.",
      timestamp: STARTED,
    });
    expect(await decide()).not.toHaveProperty("resumeOnceWith");
  });

  it("keeps today's refusal when you had refused an approval", async () => {
    const { host, decide } = cutOff();
    await closeChatTurnToolUse(host.storage, SESSION, TURN, {
      outcome: "denied",
      actorId: "operator",
      closedAt: STARTED,
    });
    expect(await decide()).not.toHaveProperty("resumeOnceWith");
  });

  it("keeps today's refusal in a side chat and on another computer", async () => {
    const side = cutOff();
    side.storage.sessions.upsert({
      sessionId: "session-0",
      sessionKey: "mission:operator:session-0",
      kind: "dm",
      channel: "mission",
      account: "operator",
      timestamp: STARTED,
    });
    side.storage.chatSideChats.upsert({
      sideChatId: "side-1",
      parentSessionId: "session-0",
      childSessionId: SESSION,
      createdFromSurface: "chat",
    });
    expect(await side.decide()).not.toHaveProperty("resumeOnceWith");

    const elsewhere = cutOff();
    vi.spyOn(elsewhere.storage.chatExecutionPlacements, "get").mockReturnValue({
      executionKind: "remote_worker",
    } as never);
    expect(await elsewhere.decide()).not.toHaveProperty("resumeOnceWith");
  });

  it("still starts a reply without any tool result over again, as before", async () => {
    expect(await cutOff({ tools: [], events: [] }).decide()).toEqual({ recoverable: true });
  });

  it("reads a long saved stream to its end", async () => {
    const thinking = Array.from({ length: 1_200 }, () => ({ type: "thinking_delta", delta: "still thinking " }));
    expect(await cutOff({ events: [...toolEvents, ...thinking] }).decide()).toMatchObject({ resumeOnceWith: CLAIM });
    const late = await cutOff({ events: [...toolEvents, ...thinking, text] }).decide();
    expect(late).not.toHaveProperty("resumeOnceWith");
  });
});
