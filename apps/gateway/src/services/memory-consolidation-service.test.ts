import { describe, expect, it, vi } from "vitest";
import type { ChatTurnTraceRecord, TranscriptEvent } from "@goatcitadel/contracts";
import {
  jaccardSimilarity,
  MemoryConsolidationService,
  parseDraftedCandidates,
  tokenizeInsight,
  type MemoryConsolidationDeps,
} from "./memory-consolidation-service.js";

function buildTrace(
  input: Partial<ChatTurnTraceRecord> & Pick<ChatTurnTraceRecord, "turnId" | "sessionId">,
): ChatTurnTraceRecord {
  return {
    userMessageId: `${input.turnId}-user`,
    assistantMessageId: `${input.turnId}-assistant`,
    status: "completed",
    memoryMode: "auto",
    completion: { status: "complete", repaired: false, providerCallCount: 1 },
    startedAt: "2026-07-01T00:00:00.000Z",
    ...input,
  } as ChatTurnTraceRecord;
}

it.each(["off", "read_only"] as const)("never mines a completed turn whose memory mode was %s", async (memoryMode) => {
  const harness = createHarness({
    listCompletedTracePage: async () => [buildTrace({ turnId: "t1", sessionId: "s1", memoryMode })],
  });
  expect((await harness.service.runConsolidation()).proposed).toBe(0);
  expect(harness.deps.createChatCompletion).not.toHaveBeenCalled();
});

it.each([
  undefined,
  { status: "truncated", repaired: false, providerCallCount: 1 },
  { status: "complete", repaired: false, providerCallCount: 0 },
])("skips sparse or incomplete traces without canonical completion evidence: %s", async (completion) => {
  const harness = createHarness({
    listCompletedTracePage: async () => [
      buildTrace({ turnId: "t1", sessionId: "s1", completion: completion as ChatTurnTraceRecord["completion"] }),
    ],
  });
  expect((await harness.service.runConsolidation()).proposed).toBe(0);
  expect(harness.deps.createChatCompletion).not.toHaveBeenCalled();
});

function buildEvents(
  sessionId: string,
  turnId = "t1",
  text = "The deployment failed because the staging bucket region moved to eu-west-1 and the sync script still assumed us-east-1. " +
    "We fixed it by reading the region from terraform outputs instead of hardcoding it.",
): TranscriptEvent[] {
  return [
    {
      eventId: `${turnId}-user`,
      actionId: "a1",
      idempotencyKey: "k1",
      sessionId,
      sessionKey: sessionId,
      timestamp: "2026-07-01T00:00:00.000Z",
      type: "message.user",
      actorType: "user",
      actorId: "operator",
      payload: { message: { role: "user", content: text } },
    },
    {
      eventId: `${turnId}-assistant`,
      actionId: "a2",
      idempotencyKey: "k2",
      sessionId,
      sessionKey: sessionId,
      timestamp: "2026-07-01T00:01:00.000Z",
      type: "message.assistant",
      actorType: "agent",
      actorId: "assistant",
      payload: { message: { role: "assistant", content: text } },
    },
  ];
}

const DRAFT_JSON = JSON.stringify([
  {
    type: "repo_fact",
    insight: "The staging bucket region is eu-west-1; sync scripts must read it from terraform outputs.",
    confidence: 0.8,
  },
]);

function createHarness(overrides: Partial<MemoryConsolidationDeps> = {}) {
  const proposed: Array<{ insight: string; actorId: string }> = [];
  const watermarks: string[] = [];
  const deps: MemoryConsolidationDeps = {
    isFeatureEnabled: async (flag) =>
      flag === "memoryConsolidationV1Enabled" || flag === "memoryLifecycleAdminV1Enabled",
    listCompletedTracePage: async () => [buildTrace({ turnId: "t1", sessionId: "s1" })],
    readTranscriptOrEmpty: async (sessionId) => buildEvents(sessionId),
    createChatCompletion: vi.fn(async () => ({
      choices: [{ message: { content: DRAFT_JSON } }],
    })) as unknown as MemoryConsolidationDeps["createChatCompletion"],
    resolveModelDefaults: async () => ({ providerId: "glm", model: "glm-4-flash" }),
    proposeTraceMemoryCandidate: vi.fn(async (input, actorId) => {
      proposed.push({ insight: input.proposedInsight, actorId });
      return { candidateId: "c1" } as never;
    }),
    listExistingInsightsForDedup: vi.fn(async () => []),
    publishRealtime: vi.fn(async () => undefined),
    now: () => new Date("2026-07-05T10:00:00.000Z"),
    listWorkspaceIds: async () => ["workspace-a"],
    resolveEligibleSourceSession: async () => ({ workspaceId: "workspace-a" }),
    readProgress: async () => ({ revision: 0, cursor: { finishedAt: "2026-06-24T00:00:00.000Z", turnId: "" } }),
    claimProgress: async (_workspaceId: string, revision: number, leaseOwner: string) => ({
      revision: revision + 1,
      leaseOwner,
    }),
    commitProgress: async (
      _workspaceId: string,
      _revision: number,
      _leaseOwner: string,
      cursor?: { finishedAt: string },
    ) => {
      if (cursor && cursor.finishedAt > "2026-06-24T00:00:00.000Z") watermarks.push(cursor.finishedAt);
    },
    ...overrides,
  };
  return { service: new MemoryConsolidationService(deps), deps, proposed, watermarks };
}

const WAREHOUSE_DRAFTS = [
  {
    type: "workflow",
    insight:
      "Replacement parts must always be routed to the staging warehouse first for inspection before any transfer to the main warehouse.",
    confidence: 0.95,
  },
  {
    type: "decision",
    insight:
      "The staging warehouse is the designated first destination for all replacement parts, serving as an inspection checkpoint before main warehouse transfer.",
    confidence: 0.94,
  },
];

const localDefaults = async () => ({ providerId: "llamacpp", model: "Qwen", local: true });
function completion(content: string): Awaited<ReturnType<MemoryConsolidationDeps["createChatCompletion"]>> {
  return { choices: [{ index: 0, message: { role: "assistant", content } }] };
}

describe("local lesson deduplication", () => {
  it("keeps one source-bound proposal for a workflow restated as a decision", async () => {
    const sourceHash = "a".repeat(64);
    const createChatCompletion = vi
      .fn<MemoryConsolidationDeps["createChatCompletion"]>()
      .mockResolvedValueOnce(completion(JSON.stringify(WAREHOUSE_DRAFTS)))
      .mockResolvedValueOnce(completion('{"duplicates":[[0,1]]}'));
    const { service, deps, watermarks } = createHarness({
      createChatCompletion,
      resolveModelDefaults: localDefaults,
      readCanonicalSource: async ({ sessionId }) => ({ sourceHash, events: buildEvents(sessionId) }),
      listExistingInsightsForDedup: async () => ["Private history from an earlier session."],
    });
    expect(await service.runConsolidation()).toMatchObject({ drafted: 2, proposed: 1, deduplicated: 1 });
    expect(deps.proposeTraceMemoryCandidate).toHaveBeenCalledTimes(1);
    expect(deps.proposeTraceMemoryCandidate).toHaveBeenCalledWith(
      expect.objectContaining({
        candidateType: "workflow",
        proposedInsight: WAREHOUSE_DRAFTS[0]!.insight,
        confidence: 0.95,
        metadata: expect.objectContaining({ consolidationSource: expect.objectContaining({ sourceHash }) }),
      }),
      "memory-consolidation-job",
    );
    expect(watermarks).toHaveLength(1);
    expect(createChatCompletion).toHaveBeenCalledTimes(2);
    const [review, usage] = createChatCompletion.mock.calls[1]!;
    expect(review).toMatchObject({
      providerId: "llamacpp",
      model: "Qwen",
      timeoutMs: 120_000,
      requiredRuntimeTarget: { providerId: "llamacpp", model: "Qwen" },
      memory: { enabled: false, mode: "off" },
    });
    expect(JSON.parse(String(review.messages[1]?.content))).toEqual(
      WAREHOUSE_DRAFTS.map(({ insight }, id) => ({ id, insight })),
    );
    expect(usage).toMatchObject({
      callKind: "utility",
      utilityKind: "memory_candidate_consolidation",
      parentOperationId: createChatCompletion.mock.calls[0]![1].operationId,
      workspaceId: "workspace-a",
      sessionId: "s1",
      turnId: "t1",
    });
    expect(usage.operationId).not.toBe(createChatCompletion.mock.calls[0]![1].operationId);
  });

  it.each([0, 1])("recognizes either existing wording without replaying history to the provider (%s)", async (id) => {
    const createChatCompletion = vi
      .fn<MemoryConsolidationDeps["createChatCompletion"]>()
      .mockResolvedValueOnce(completion(JSON.stringify(WAREHOUSE_DRAFTS)))
      .mockResolvedValueOnce(completion('{"duplicates":[[0,1]]}'));
    const { service } = createHarness({
      resolveModelDefaults: localDefaults,
      createChatCompletion,
      listExistingInsightsForDedup: async () => [WAREHOUSE_DRAFTS[id]!.insight, "Private workspace history"],
    });
    expect(await service.runConsolidation()).toMatchObject({ proposed: 0, deduplicated: 2 });
    expect(JSON.stringify(createChatCompletion.mock.calls)).not.toContain("Private workspace history");
  });

  it("withholds an entire comparison containing a possible credential", async () => {
    const drafts = [
      ...WAREHOUSE_DRAFTS,
      { insight: "Authorization: Bearer synthetic-test-only-abcdefghijklmnopqrstuvwxyz123456789" },
    ];
    const createChatCompletion = vi.fn(async () => completion(JSON.stringify(drafts)));
    const { service } = createHarness({ createChatCompletion, resolveModelDefaults: localDefaults });
    await service.runConsolidation();
    expect(createChatCompletion).toHaveBeenCalledTimes(1);
  });

  it("leaves remote consolidation on its existing single call and lexical matching", async () => {
    const createChatCompletion = vi.fn(async () => completion(JSON.stringify(WAREHOUSE_DRAFTS)));
    const { service } = createHarness({ createChatCompletion });
    expect(await service.runConsolidation()).toMatchObject({ proposed: 2, deduplicated: 0 });
    expect(createChatCompletion).toHaveBeenCalledTimes(1);
  });

  it("skips an extra call for identical text and guards changes to constraints even against history", async () => {
    const original = "Staff may transfer unopened crates to the main warehouse before 9 am.";
    const drafts = [
      original,
      original,
      original.replace("9", "8"),
      original.replace("before", "after"),
      original.replace("may", "may not"),
    ];
    const createChatCompletion = vi.fn(async () => completion(JSON.stringify(drafts.map((insight) => ({ insight })))));
    const { service } = createHarness({
      createChatCompletion,
      resolveModelDefaults: localDefaults,
      listExistingInsightsForDedup: async () => [original.replace("9", "7")],
    });
    expect(await service.runConsolidation()).toMatchObject({ proposed: 4, deduplicated: 1 });
    expect(createChatCompletion).toHaveBeenCalledTimes(1);
  });

  it("preserves which action is negated despite a model vote and accepts a matching paraphrase", async () => {
    const drafts = [
      { type: "workflow", insight: "Do not sign invoices; archive completed records." },
      { type: "decision", insight: "Authorize bills; never file completed documents." },
      { type: "decision", insight: "Never sign invoices; file completed documents." },
    ];
    const createChatCompletion = vi
      .fn<MemoryConsolidationDeps["createChatCompletion"]>()
      .mockResolvedValueOnce(completion(JSON.stringify(drafts)))
      .mockResolvedValueOnce(completion('{"duplicates":[[0,1],[0,2]]}'));
    const { service, proposed } = createHarness({ createChatCompletion, resolveModelDefaults: localDefaults });
    expect(await service.runConsolidation()).toMatchObject({ proposed: 2, deduplicated: 1 });
    expect(proposed.map((item) => item.insight)).toEqual([drafts[0]!.insight, drafts[1]!.insight]);
  });

  it("keeps a reversed prohibition even when history uses exactly the same words", async () => {
    const insight = "Sign invoices; do not archive completed records.";
    const createChatCompletion = vi.fn(async () => completion(JSON.stringify([{ insight }])));
    const { service } = createHarness({
      createChatCompletion,
      resolveModelDefaults: localDefaults,
      listExistingInsightsForDedup: async () => ["Do not sign invoices; archive completed records."],
    });
    expect(await service.runConsolidation()).toMatchObject({ proposed: 1, deduplicated: 0 });
    expect(createChatCompletion).toHaveBeenCalledTimes(1);
  });

  it("requires a direct match to a retained lesson and rejects conflicting model votes", async () => {
    const drafts = [
      ...WAREHOUSE_DRAFTS,
      { insight: "Document the inspection before transferring replacement parts." },
      { insight: WAREHOUSE_DRAFTS[0]!.insight.replace("before", "after") },
    ];
    const createChatCompletion = vi
      .fn<MemoryConsolidationDeps["createChatCompletion"]>()
      .mockResolvedValueOnce(completion(JSON.stringify(drafts)))
      .mockResolvedValueOnce(completion('{"duplicates":[[0,1],[1,2],[0,3]]}'));
    const { service, proposed } = createHarness({ createChatCompletion, resolveModelDefaults: localDefaults });
    expect(await service.runConsolidation()).toMatchObject({ proposed: 3, deduplicated: 1 });
    expect(proposed.map((p) => p.insight)).toEqual([drafts[0]!.insight, drafts[2]!.insight, drafts[3]!.insight]);
  });

  it.each([
    '{"duplicates":[[0,1],[0,9]]}',
    '{"duplicates":[[1,0]]}',
    '{"duplicates":[[0,"1"]]}',
    "bad JSON",
    "timeout",
  ])("keeps distinct drafts and records a redacted diagnostic on an inconclusive review (%s)", async (response) => {
    const recordDevDiagnostic = vi.fn();
    const createChatCompletion = vi
      .fn<MemoryConsolidationDeps["createChatCompletion"]>()
      .mockResolvedValueOnce(completion(JSON.stringify(WAREHOUSE_DRAFTS)))
      .mockImplementationOnce(async () => {
        if (response === "timeout") throw new Error("private provider error");
        return completion(response);
      });
    const { service } = createHarness({
      createChatCompletion,
      recordDevDiagnostic,
      resolveModelDefaults: localDefaults,
    });
    expect(await service.runConsolidation()).toMatchObject({ sessionsFailed: 0, proposed: 2, deduplicated: 0 });
    expect(recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({ event: "memory.consolidation.comparison_unavailable" }),
    );
    expect(JSON.stringify(recordDevDiagnostic.mock.calls)).not.toMatch(/private provider error|warehouse/);
  });

  it.each([1, 2])("revalidates the canonical source after local call %s", async (changeAt) => {
    let calls = 0;
    const { service, watermarks } = createHarness({
      resolveModelDefaults: localDefaults,
      readCanonicalSource: async ({ sessionId }) => ({
        sourceHash: (calls >= changeAt ? "b" : "a").repeat(64),
        events: buildEvents(sessionId),
      }),
      createChatCompletion: async () =>
        completion(++calls === 1 ? JSON.stringify(WAREHOUSE_DRAFTS) : '{"duplicates":[[0,1]]}'),
    });
    expect((await service.runConsolidation()).proposed).toBe(0);
    expect(calls).toBe(changeAt);
    expect(watermarks).toEqual([]);
  });

  it("does not send drafts for comparison once autonomy is disabled", async () => {
    let stopped = false;
    const createChatCompletion = vi.fn(async () => {
      stopped = true;
      return completion(JSON.stringify(WAREHOUSE_DRAFTS));
    });
    const { service, watermarks } = createHarness({
      resolveModelDefaults: localDefaults,
      createChatCompletion,
      isFeatureEnabled: async (flag) => flag !== "autonomyV1Disabled" || stopped,
    });
    expect((await service.runConsolidation()).proposed).toBe(0);
    expect(createChatCompletion).toHaveBeenCalledTimes(1);
    expect(watermarks).toEqual([]);
  });

  it("propagates authoritative accounting failures during comparison without writing or advancing", async () => {
    const fault = Object.assign(new Error("settlement failed"), { name: "ModelUsageSettlementError" });
    const createChatCompletion = vi
      .fn<MemoryConsolidationDeps["createChatCompletion"]>()
      .mockResolvedValueOnce(completion(JSON.stringify(WAREHOUSE_DRAFTS)))
      .mockRejectedValueOnce(fault);
    const { service, proposed, watermarks } = createHarness({
      resolveModelDefaults: localDefaults,
      createChatCompletion,
    });
    await expect(service.runConsolidation()).rejects.toBe(fault);
    expect(proposed).toEqual([]);
    expect(watermarks).toEqual([]);
  });

  it("stops before a comparison when it cannot renew the lease for a second slow call", async () => {
    let elapsed = 0;
    const createChatCompletion = vi.fn(async () => {
      elapsed += 110_000;
      return completion(JSON.stringify(WAREHOUSE_DRAFTS));
    });
    const { service, proposed } = createHarness({
      createChatCompletion,
      resolveModelDefaults: localDefaults,
      now: () => new Date(Date.parse("2026-07-05T10:00:00Z") + elapsed),
      claimProgress: async (_workspace, revision, leaseOwner, now, mode) =>
        mode === "renew"
          ? undefined
          : {
              revision: revision + 1,
              leaseOwner,
              leaseExpiresAt: new Date(Date.parse(now) + 240_000).toISOString(),
            },
    });
    await expect(service.runConsolidation()).rejects.toThrow(/lease changed or expired before local review/);
    expect(proposed).toEqual([]);
    expect(createChatCompletion).toHaveBeenCalledTimes(1);
  });
});

describe("MemoryConsolidationService", () => {
  it.each([true, false])("checks the lease before a third slow local review (renewed %s)", async (renewed) => {
    let time = Date.parse("2026-07-05T10:00:00.000Z");
    let expires = 0;
    let reviews = 0;
    const commitProgress = vi.fn(async () => undefined);
    const { service } = createHarness({
      now: () => new Date(time),
      resolveModelDefaults: async () => ({ providerId: "studio", model: "Qwen", local: true }),
      listCompletedTracePage: async () =>
        ["a", "b", "c"].map((sessionId) => buildTrace({ turnId: sessionId, sessionId })),
      readTranscriptOrEmpty: async (sessionId) => buildEvents(sessionId, sessionId),
      claimProgress: async (_workspace, revision, leaseOwner, now, mode) => {
        if (mode === "renew") {
          expect(reviews).toBe(2);
          expect(Date.parse(now)).toBeLessThan(expires);
          if (!renewed) return undefined;
        }
        expires = Date.parse(now) + 300_000;
        return { revision: revision + 1, leaseOwner, leaseExpiresAt: new Date(expires).toISOString() };
      },
      createChatCompletion: async () => {
        time += 110_000;
        reviews++;
        return { choices: [{ message: { role: "assistant", content: "[]" } }] } as never;
      },
      commitProgress,
    });
    if (!renewed) {
      await expect(service.runConsolidation()).rejects.toThrow(/lease changed or expired/);
      expect(reviews).toBe(2);
      expect(commitProgress).not.toHaveBeenCalled();
      return;
    }
    expect((await service.runConsolidation()).sourceWindowsSampled).toBe(3);
    expect(reviews).toBe(3);
    expect(time).toBeLessThan(expires);
    expect(commitProgress).toHaveBeenCalledWith(
      "workspace-a",
      2,
      expect.any(String),
      expect.objectContaining({ turnId: "c" }),
      new Date(time).toISOString(),
      [],
    );
  });

  it.each([true, false])("checks the lease between slow local proposal writes (renewed %s)", async (renewed) => {
    const start = Date.parse("2026-07-05T10:00:00.000Z");
    let time = start;
    let expires = 0;
    let reviews = 0;
    let writes = 0;
    const commitProgress = vi.fn(async () => undefined);
    const { service } = createHarness({
      now: () => new Date(time),
      resolveModelDefaults: async () => ({ local: true }),
      listCompletedTracePage: async () => ["a", "b"].map((sessionId) => buildTrace({ turnId: sessionId, sessionId })),
      readTranscriptOrEmpty: async (sessionId) => buildEvents(sessionId, sessionId),
      claimProgress: async (_workspace, revision, leaseOwner, now, mode) => {
        if (mode === "renew") {
          expect(reviews).toBe(2);
          expect(writes).toBe(6);
          expect(Date.parse(now)).toBeLessThan(expires);
          if (!renewed) return undefined;
        }
        expires = Date.parse(now) + 300_000;
        return { revision: revision + 1, leaseOwner, leaseExpiresAt: new Date(expires).toISOString() };
      },
      createChatCompletion: async () => {
        time += 110_000;
        reviews++;
        const content = JSON.stringify(
          Array.from({ length: reviews === 1 ? 4 : 5 }, (_, index) => ({
            type: "fact",
            insight: `Inspect shipment ${reviews}00${index}.`,
          })),
        );
        return { choices: [{ message: { role: "assistant", content } }] } as never;
      },
      proposeTraceMemoryCandidate: async () => {
        time += reviews === 1 ? 8_000 : 9_999;
        writes++;
        expect(time).toBeLessThan(expires);
        return { candidateId: String(writes) } as never;
      },
      commitProgress,
    });
    if (!renewed) {
      await expect(service.runConsolidation()).rejects.toThrow(/lease changed or expired before local proposal/);
      expect(writes).toBe(6);
      expect(commitProgress).not.toHaveBeenCalled();
      return;
    }
    expect((await service.runConsolidation()).proposed).toBe(9);
    expect(time - start).toBe(301_995);
    expect(time).toBeLessThan(expires);
    expect(commitProgress).toHaveBeenCalledWith(
      "workspace-a",
      2,
      expect.any(String),
      expect.objectContaining({ turnId: "b" }),
      new Date(time).toISOString(),
      [],
    );
  });

  it.each([true, false])("extends the review request deadline only on a local route (local %s)", async (local) => {
    const { service, deps } = createHarness({
      resolveModelDefaults: async () => ({ providerId: "compatible", model: "Qwen", local }),
    });
    await service.runConsolidation();
    expect(vi.mocked(deps.createChatCompletion).mock.calls[0]![0].timeoutMs).toBe(local ? 120_000 : undefined);
  });

  it("binds canonical source hashes and withholds a proposal if source bytes change during drafting", async () => {
    let hash = "a".repeat(64);
    const h = createHarness({
      readCanonicalSource: async (input) => ({ sourceHash: hash, events: buildEvents(input.sessionId) }),
    });
    await h.service.runConsolidation();
    expect(vi.mocked(h.deps.proposeTraceMemoryCandidate).mock.calls[0]![0].metadata).toMatchObject({
      consolidationSource: { workspaceId: "workspace-a", sessionId: "s1", turnIds: ["t1"], sourceHash: hash },
    });
    const changed = createHarness({
      readCanonicalSource: async (input) => ({ sourceHash: hash, events: buildEvents(input.sessionId) }),
      createChatCompletion: async () => {
        hash = "b".repeat(64);
        return { choices: [{ message: { role: "assistant", content: DRAFT_JSON } }] } as never;
      },
    });
    expect((await changed.service.runConsolidation()).proposed).toBe(0);
    expect(changed.watermarks).toEqual([]);
  });
  it("does not send actual credential-bearing transcript messages to a review provider", async () => {
    const { service, deps } = createHarness({
      readTranscriptOrEmpty: async (sessionId) =>
        buildEvents(
          sessionId,
          "t1",
          "A completed synthetic project status note. ".repeat(6) +
            "Authorization: Bearer synthetic-test-only-abcdefghijklmnopqrstuvwxyz123456789",
        ),
    });
    await service.runConsolidation();
    expect(deps.createChatCompletion).not.toHaveBeenCalled();
    expect(deps.proposeTraceMemoryCandidate).not.toHaveBeenCalled();
  });

  it("allows identical lessons in different canonical workspaces", async () => {
    const { service, deps } = createHarness({
      listWorkspaceIds: async () => ["A", "B"],
      listCompletedTracePage: async ({ workspaceId }) => [buildTrace({ turnId: "t1", sessionId: workspaceId })],
      resolveEligibleSourceSession: async (sessionId) => ({ workspaceId: sessionId }),
    });
    const result = await service.runConsolidation();
    expect(result.proposed).toBe(2);
    expect(vi.mocked(deps.proposeTraceMemoryCandidate).mock.calls.map(([input]) => input.workspaceId)).toEqual([
      "A",
      "B",
    ]);
  });

  it("keeps a failed prefix retryable while a different workspace makes progress", async () => {
    const progress: Array<{ workspaceId: string; cursor?: { turnId: string } }> = [];
    const { service } = createHarness({
      listWorkspaceIds: async () => ["A", "B"],
      listCompletedTracePage: async ({ workspaceId }) => [buildTrace({ turnId: "t1", sessionId: workspaceId })],
      resolveEligibleSourceSession: async (sessionId) => ({ workspaceId: sessionId }),
      readTranscriptOrEmpty: async (sessionId) => {
        if (sessionId === "A") throw new Error("transient unavailable");
        return buildEvents(sessionId);
      },
      commitProgress: async (workspaceId, _revision, _owner, cursor) => {
        progress.push({ workspaceId, cursor });
      },
    });
    const result = await service.runConsolidation();
    expect(result.sessionsFailed).toBe(1);
    expect(result.proposed).toBe(1);
    expect(progress).toEqual([
      { workspaceId: "A", cursor: { finishedAt: "2026-06-24T00:00:00.000Z", turnId: "" } },
      { workspaceId: "B", cursor: { finishedAt: "2026-07-01T00:00:00.000Z", turnId: "t1" } },
    ]);
  });

  it("binds proposals and dedupe to the canonical non-default workspace", async () => {
    const { service, deps } = createHarness();
    await service.runConsolidation();
    expect(deps.proposeTraceMemoryCandidate).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "workspace-a", sourceSessionId: "s1" }),
      "memory-consolidation-job",
    );
    expect(deps.listExistingInsightsForDedup).toHaveBeenCalledWith("workspace-a");
  });

  it("does not read transcripts or call a provider when canonical ownership is missing", async () => {
    const readTranscriptOrEmpty = vi.fn(async (sessionId: string) => buildEvents(sessionId));
    const { service, deps, proposed } = createHarness({
      readTranscriptOrEmpty,
      ...{ resolveEligibleSourceSession: async () => undefined },
    });
    await service.runConsolidation();
    expect(readTranscriptOrEmpty).not.toHaveBeenCalled();
    expect(deps.createChatCompletion).not.toHaveBeenCalled();
    expect(proposed).toEqual([]);
  });

  it("does not propose if source ownership changes while drafting", async () => {
    let reads = 0;
    const { service, deps } = createHarness({
      ...{ resolveEligibleSourceSession: async () => ({ workspaceId: ++reads === 1 ? "workspace-a" : "foreign" }) },
    });
    await service.runConsolidation();
    expect(deps.proposeTraceMemoryCandidate).not.toHaveBeenCalled();
  });

  it("mines qualifying traces, drafts, and proposes approval-gated candidates", async () => {
    const { service, deps, proposed, watermarks } = createHarness();
    const summary = await service.runConsolidation();
    expect(summary.status).toBe("completed");
    expect(summary.proposed).toBe(1);
    expect(proposed[0].actorId).toBe("memory-consolidation-job");
    expect(proposed[0].insight).toContain("eu-west-1");
    expect(deps.proposeTraceMemoryCandidate).toHaveBeenCalledWith(
      expect.objectContaining({ sourceSessionId: "s1", sourceTurnId: "t1" }),
      "memory-consolidation-job",
    );
    expect(watermarks).toEqual(["2026-07-01T00:00:00.000Z"]);
  });

  it("uses only messages from qualifying turns and cites their session when the digest spans turns", async () => {
    const { service, deps } = createHarness({
      listCompletedTracePage: async () => [
        buildTrace({ turnId: "t1", sessionId: "s1" }),
        buildTrace({ turnId: "t2", sessionId: "s1" }),
        buildTrace({
          turnId: "failed",
          sessionId: "s1",
          reflection: { attempted: true, attemptCount: 1, outcome: "still_failed" },
        }),
      ],
      readTranscriptOrEmpty: async () => [
        ...buildEvents("s1", "old", "Before the consolidation window"),
        ...buildEvents("s1", "t1"),
        ...buildEvents("s1", "t2", "The release checklist now includes the bucket-region check."),
        ...buildEvents("s1", "failed", "Failed reflection content"),
        ...buildEvents("other-session", "t2", "Foreign session content"),
        ...buildEvents("s1", "unselected", "Unselected recent content"),
      ],
    });

    expect((await service.runConsolidation()).proposed).toBe(1);

    const [request, attribution] = vi.mocked(deps.createChatCompletion).mock.calls[0]!;
    const digest = request.messages[1]?.content;
    expect(digest).toContain("eu-west-1");
    expect(digest).toContain("The release checklist");
    expect(digest).not.toMatch(/Before the consolidation window|Failed reflection|Foreign session|Unselected recent/u);
    expect(attribution.sessionId).toBe("s1");
    expect(attribution).not.toHaveProperty("turnId");
    const [proposal] = vi.mocked(deps.proposeTraceMemoryCandidate).mock.calls[0]!;
    expect(proposal.sourceSessionId).toBe("s1");
    expect(proposal).not.toHaveProperty("sourceTurnId");
  });

  it("does not advance the watermark past unsampled qualifying sessions", async () => {
    const { service, watermarks } = createHarness({
      listCompletedTracePage: async () => [
        buildTrace({ turnId: "t1", sessionId: "s1", startedAt: "2026-07-01T00:00:01.000Z" }),
        buildTrace({ turnId: "t2", sessionId: "s2", startedAt: "2026-07-01T00:00:02.000Z" }),
        buildTrace({ turnId: "t3", sessionId: "s3", startedAt: "2026-07-01T00:00:03.000Z" }),
        buildTrace({ turnId: "t4", sessionId: "s4", startedAt: "2026-07-01T00:00:04.000Z" }),
      ],
    });

    const summary = await service.runConsolidation();

    expect(summary.sessionsSampled).toBe(3);
    expect(summary.qualifyingTurns).toBe(4);
    expect(summary.nextWatermark).toBe("2026-07-01T00:00:03.000Z");
    expect(watermarks).toEqual(["2026-07-01T00:00:03.000Z"]);
  });

  it("is inert when the consolidation flag is off", async () => {
    const { service, deps, proposed } = createHarness({
      isFeatureEnabled: async (flag) => flag === "memoryLifecycleAdminV1Enabled",
    });
    const summary = await service.runConsolidation();
    expect(summary.status).toBe("disabled");
    expect(proposed).toHaveLength(0);
    expect(deps.createChatCompletion).not.toHaveBeenCalled();
  });

  it("halts on the autonomy kill switch", async () => {
    const { service, deps, proposed } = createHarness({
      isFeatureEnabled: async () => true, // autonomyV1Disabled=true wins
    });
    const summary = await service.runConsolidation();
    expect(summary.status).toBe("skipped_kill_switch");
    expect(proposed).toHaveLength(0);
    expect(deps.createChatCompletion).not.toHaveBeenCalled();
  });

  it("skips still_failed reflection turns and filters low-confidence drafts", async () => {
    const { service, proposed } = createHarness({
      listCompletedTracePage: async () => [
        buildTrace({
          turnId: "t1",
          sessionId: "s1",
          reflection: { attempted: true, attemptCount: 1, outcome: "still_failed" },
        }),
      ],
    });
    const summary = await service.runConsolidation();
    expect(summary.qualifyingTurns).toBe(0);
    expect(proposed).toHaveLength(0);
  });

  it("deduplicates near-identical insights against existing memory", async () => {
    const { service, proposed } = createHarness({
      listExistingInsightsForDedup: async () => [
        "Staging bucket region is eu-west-1 and sync scripts must read it from terraform outputs.",
      ],
    });
    const summary = await service.runConsolidation();
    expect(summary.deduplicated).toBe(1);
    expect(proposed).toHaveLength(0);
  });

  it("does not advance the watermark when every sampled session fails", async () => {
    const { service, watermarks } = createHarness({
      createChatCompletion: vi.fn(async () => Promise.reject(new Error("provider down"))),
    });
    const summary = await service.runConsolidation();
    expect(summary.sessionsFailed).toBe(1);
    expect(summary.proposed).toBe(0);
    expect(watermarks).toHaveLength(0);
  });
});

describe("parseDraftedCandidates", () => {
  it("parses fenced or noisy JSON and enforces bounds", () => {
    const noisy = "Here you go:\n```json\n" + DRAFT_JSON + "\n```";
    const drafted = parseDraftedCandidates(noisy, "s1", "t1");
    expect(drafted).toHaveLength(1);
    expect(drafted[0].candidateType).toBe("repo_fact");
  });

  it("drops short, unconfident, and malformed items", () => {
    const content = JSON.stringify([
      { insight: "too short", confidence: 0.9 },
      { insight: "confident enough but the confidence value is below the floor for proposing", confidence: 0.2 },
      {
        type: "nonsense-type",
        insight: "an insight long enough to pass the minimum length check for candidates",
        confidence: 0.7,
      },
      "not-an-object",
    ]);
    const drafted = parseDraftedCandidates(content, "s1");
    expect(drafted).toHaveLength(1);
    expect(drafted[0].candidateType).toBe("fact");
  });

  it("returns empty on non-JSON content", () => {
    expect(parseDraftedCandidates("no structured data here", "s1")).toEqual([]);
  });
});

describe("lexical dedup helpers", () => {
  it("scores near-duplicates above the skip threshold and unrelated text below it", () => {
    const a = tokenizeInsight("The staging bucket region is eu-west-1 for sync scripts");
    const b = tokenizeInsight("Staging bucket region eu-west-1 sync scripts must use terraform");
    const c = tokenizeInsight("Operators prefer weekly cost reports delivered on Telegram");
    expect(jaccardSimilarity(a, b)).toBeGreaterThanOrEqual(0.5);
    expect(jaccardSimilarity(a, c)).toBeLessThan(0.2);
    expect(jaccardSimilarity(new Set(), a)).toBe(0);
  });
});
