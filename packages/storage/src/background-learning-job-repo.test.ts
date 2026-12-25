import { it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";
import { SystemSettingsRepository } from "./system-settings-repo.js";
import { DurableRunRepository } from "./durable-run-repo.js";
import { BackgroundLearningJobRepository } from "./background-learning-job-repo.js";
import type { LearningReviewSource } from "@goatcitadel/contracts";
import { SessionRepository } from "./session-repo.js";
import { SessionControlRepository } from "./session-control-repo.js";
import { ChatSessionMetaRepository } from "./chat-session-meta-repo.js";
import { ChatMessageRepository } from "./chat-message-repo.js";
import { ChatTurnTraceRepository } from "./chat-turn-trace-repo.js";
const files = new TempSqliteFiles();
afterEach(() => files.cleanup());
function fixture() {
  const db = files.open({ dbPath: files.path("learning-queue") });
  const settings = new SystemSettingsRepository(db),
    runs = new DurableRunRepository(db);
  return { db, settings, runs, repo: new BackgroundLearningJobRepository(db, settings, runs) };
}
const source = (index: number): LearningReviewSource => ({
  workspaceId: "A",
  sessionId: "s",
  sessionIncarnationId: "incarnation-1",
  controllerGeneration: 1,
  parentRunId: `parent-${index}`,
  postCommitGenerationId: `generation-${index}`,
  sourceTurnId: `turn-${index}`,
  effectExecutionId: `effect-${index}`,
  sourceHash: "a".repeat(64),
});
it("coalesces pending sources, deduplicates effect settlement and freezes a running source revision", () => {
  const f = fixture(),
    first = f.repo.enqueue({ source: source(1), kind: "review", due: true });
  assert.equal(f.repo.enqueue({ source: source(1), kind: "review", due: true }).disposition, "deduplicated");
  for (const index of [2, 3])
    assert.equal(f.repo.enqueue({ source: source(index), kind: "review", due: false }).jobId, first.jobId);
  const pending = f.repo.get(first.jobId)!;
  assert.equal(pending.sources.length, 3);
  assert.deepEqual(
    f.repo.listForSourceTurn("A", "s", "turn-1").map((job) => job.jobId),
    [first.jobId],
  );
  assert.deepEqual(f.repo.listForSourceTurn("foreign", "s", "turn-1"), []);
  const claimed = f.runs.tryClaimQueuedRunWithDatabaseClock({
    runId: pending.runId,
    workerId: "worker",
    leaseDurationMs: 60_000,
  })!;
  const claim = { runId: claimed.runId, leaseOwnerId: claimed.leaseOwnerId! };
  const frozen = f.repo.freeze(first.jobId, claim);
  assert.equal(frozen.sources.length, 3);
  const fourth = f.repo.enqueue({ source: source(4), kind: "review", due: false });
  assert.notEqual(fourth.jobId, first.jobId);
  assert.equal(f.repo.get(first.jobId)!.sources.length, 3);
  const restarted = new BackgroundLearningJobRepository(f.db, f.settings, f.runs);
  assert.equal(restarted.get(fourth.jobId)!.sources[0]!.sourceTurnId, "turn-4");
  assert.throws(() =>
    restarted.enqueue({ source: { ...source(1), sourceHash: "b".repeat(64) }, kind: "review", due: true }),
  );
});
it("bounds source sets at fifty, preserves enqueue age and fences dispatch checkpoints", () => {
  const f = fixture();
  const first = f.repo.enqueue({ source: source(1), kind: "review", due: true, now: "2026-11-18T01:00:00.000Z" });
  for (let index = 2; index <= 50; index++)
    assert.equal(f.repo.enqueue({ source: source(index), kind: "review", due: false }).jobId, first.jobId);
  assert.notEqual(f.repo.enqueue({ source: source(51), kind: "review", due: true }).jobId, first.jobId);
  const job = f.repo.get(first.jobId)!;
  assert.equal(job.firstQueuedAt, "2026-11-18T01:00:00.000Z");
  assert.equal(job.sources.length, 50);
  assert.throws(() => f.repo.freeze(first.jobId, { runId: job.runId, leaseOwnerId: "other" }));
  const run = f.runs.tryClaimQueuedRunWithDatabaseClock({
    runId: job.runId,
    workerId: "worker",
    leaseDurationMs: 60_000,
  })!;
  const claim = { runId: run.runId, leaseOwnerId: "worker" };
  const frozen = f.repo.freeze(first.jobId, claim);
  const dispatch = f.repo.beginDispatch(
    first.jobId,
    claim,
    { operationId: "review-operation", stage: "memory", from: 0, through: 3 },
    frozen.revision,
  );
  assert.ok(dispatch);
  assert.equal(dispatch.operation?.status, "dispatching");
  assert.throws(() =>
    f.repo.beginDispatch(
      first.jobId,
      claim,
      { operationId: "replacement", stage: "memory", from: 0, through: 3 },
      frozen.revision,
    ),
  );
  f.repo.settleDispatch(first.jobId, claim, dispatch.revision, "unknown");
  assert.equal(f.repo.get(first.jobId)!.status, "awaiting_reconciliation");
  assert.throws(() =>
    f.repo.beginDispatch(
      first.jobId,
      claim,
      { operationId: "replayed-paid-call", stage: "memory", from: 0, through: 3 },
      f.repo.get(first.jobId)!.revision,
    ),
  );
});
it("binds source bytes to the current private session incarnation, controller and completed parent effect", () => {
  const f = fixture(),
    now = new Date().toISOString();
  new SessionRepository(f.db).upsert({
    sessionId: "s",
    sessionKey: "s",
    kind: "dm",
    channel: "web",
    account: "operator",
    timestamp: now,
  });
  const meta = new ChatSessionMetaRepository(f.db);
  meta.ensure("s", now, "default");
  meta.patch("s", { origin: "operator" });
  new SessionControlRepository(f.db).initializeExistingSession({
    workspaceId: "default",
    sessionId: "s",
    idempotencyKey: "init-queue",
    correlationId: "init-queue",
  });
  const messages = new ChatMessageRepository(f.db);
  messages.upsert({
    messageId: "u",
    sessionId: "s",
    role: "user",
    actorType: "user",
    actorId: "operator",
    sourceAuthority: "operator",
    content: "I prefer concise replies.",
    timestamp: now,
  });
  messages.upsert({
    messageId: "a",
    sessionId: "s",
    role: "assistant",
    actorType: "agent",
    actorId: "assistant",
    sourceAuthority: "agent_proposed",
    content: "Understood.",
    timestamp: now,
  });
  new ChatTurnTraceRepository(f.db).create({
    turnId: "turn-1",
    sessionId: "s",
    userMessageId: "u",
    assistantMessageId: "a",
    status: "completed",
    mode: "chat",
    webMode: "off",
    memoryMode: "auto",
    thinkingLevel: "standard",
    finishedAt: now,
  });
  const { sourceHash: _hash, ...input } = {
    ...source(1),
    workspaceId: "default",
    sessionIncarnationId: meta.get("s")!.lifecycleIntentId ?? "legacy-session-incarnation:s",
  };
  f.runs.createRun({
    runId: input.parentRunId,
    workflowKey: "chat.turn.execute",
    status: "completed",
    payload: {
      version: "chat.turn.execute.v2",
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: input.sourceTurnId,
      sessionIncarnationId: input.sessionIncarnationId,
      admissionControllerGeneration: 1,
    },
  });
  f.runs.createRun({
    runId: input.effectExecutionId,
    workflowKey: "chat.post_commit.effect",
    status: "completed",
    metadata: {
      parentRunId: input.parentRunId,
      postCommitGenerationId: input.postCommitGenerationId,
      turnId: input.sourceTurnId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
    },
  });
  const packet = f.repo.readEligibleSource(input);
  assert.equal(packet?.source.sourceHash.length, 64);
  assert.equal(packet?.userText, "I prefer concise replies.");
  assert.equal(f.repo.readEligibleSource({ ...input, workspaceId: "foreign" }), undefined);
  assert.equal(f.repo.readEligibleSource({ ...input, sessionIncarnationId: "old-incarnation" }), undefined);
  assert.equal(f.repo.readEligibleSource({ ...input, controllerGeneration: 2 }), undefined);
  f.db.prepare("UPDATE chat_messages SET content = 'I prefer detailed replies.' WHERE message_id = 'u'").run();
  assert.notEqual(f.repo.readEligibleSource(input)?.source.sourceHash, packet?.source.sourceHash);
  f.db.prepare("UPDATE chat_messages SET source_authority = 'external_channel' WHERE message_id = 'u'").run();
  assert.equal(f.repo.readEligibleSource(input), undefined);
});

it("reserves concurrent background cost before dispatch and never refunds unknown usage", () => {
  const f = fixture();
  const budget = {
    providerId: "openai",
    model: "fixture",
    pricingCatalogVersion: "fixture",
    pricingCatalogHash: "b".repeat(64),
    reservedCostUsd: 0.6,
    dailyCostCeilingUsd: 1,
  };
  const dispatches = [];
  for (const index of [1, 2]) {
    const queued = f.repo.enqueue({
      source: { ...source(index), sessionId: `session-${index}` },
      kind: "review",
      due: true,
    });
    const job = f.repo.get(queued.jobId)!;
    const run = f.runs.tryClaimQueuedRunWithDatabaseClock({
      runId: job.runId,
      workerId: `worker-${index}`,
      leaseDurationMs: 60_000,
    })!;
    const claim = { runId: job.runId, leaseOwnerId: run.leaseOwnerId! };
    const frozen = f.repo.freeze(job.jobId, claim);
    const dispatch = f.repo.beginDispatch(
      job.jobId,
      claim,
      { operationId: `priced-${index}`, stage: "memory", from: 0, through: 1, budget },
      frozen.revision,
    );
    dispatches.push(dispatch);
    if (index === 1) f.repo.settleDispatch(job.jobId, claim, dispatch!.revision, "unknown");
  }
  assert.ok(dispatches[0]);
  assert.equal(dispatches[1], undefined);
});
const paidBudget = {
  providerId: "openai",
  model: "fixture",
  pricingCatalogVersion: "fixture",
  pricingCatalogHash: "b".repeat(64),
  reservedCostUsd: 0.2,
  dailyCostCeilingUsd: 1,
};
type UsageRow = {
  transport?: "intent" | "accepted" | "dispatch_unknown";
  outcome:
    | "in_flight"
    | "succeeded"
    | "failed_before_usage"
    | "failed_after_usage"
    | "interrupted_after_dispatch"
    | "cancelled";
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  usagePool?: "standard" | "subscription";
};
let usageSequence = 0;
/** One canonical attempt row, shaped as the accounting service records it. */
function recordUsage(f: ReturnType<typeof fixture>, operationId: string, row: UsageRow): void {
  usageSequence += 1;
  f.db
    .prepare(
      `INSERT INTO model_usage_events (event_id,idempotency_key,source,call_kind,operation_id,dispatch_generation,dispatch_owner_id,dispatch_lease_expires_at,started_at,transport_status,terminal_outcome,input_tokens,output_tokens,cost_usd,usage_pool) VALUES (?,?,'manual_test','utility',?,'generation','owner',?,?,?,?,?,?,?,?)`,
    )
    .run(
      `usage-${usageSequence}`,
      `usage-key-${usageSequence}`,
      operationId,
      new Date(Date.now() + 600_000).toISOString(),
      new Date(Date.now() + usageSequence).toISOString(),
      row.transport ?? "accepted",
      row.outcome,
      row.inputTokens ?? null,
      row.outputTokens ?? null,
      row.costUsd ?? null,
      row.usagePool ?? "standard",
    );
}
function claimFrozenJob(f: ReturnType<typeof fixture>, sources = 1) {
  const queued = f.repo.enqueue({ source: source(1), kind: "review", due: true });
  for (let index = 2; index <= sources; index++) f.repo.enqueue({ source: source(index), kind: "review", due: false });
  const queuedJob = f.repo.get(queued.jobId)!;
  const run = f.runs.tryClaimQueuedRunWithDatabaseClock({
    runId: queuedJob.runId,
    workerId: "worker",
    leaseDurationMs: 60_000,
  })!;
  const claim = { runId: run.runId, leaseOwnerId: run.leaseOwnerId! };
  return { claim, job: f.repo.freeze(queued.jobId, claim) };
}
it("classifies dispatched usage as complete, provably unused or unknown", () => {
  const f = fixture();
  const cases: Array<[string, UsageRow[], ReturnType<typeof f.repo.readOperationSettlement>]> = [
    ["paid provider error before generation", [{ outcome: "failed_before_usage" }], "failed"],
    // Zero-cost (local) providers record cost 0 on every terminal row, so a
    // local provider error lands as failed_after_usage with no tokens.
    ["local provider error", [{ outcome: "failed_after_usage", costUsd: 0 }], "failed"],
    ["local model preempted", [{ outcome: "cancelled", costUsd: 0 }], "failed"],
    ["paid cancellation", [{ outcome: "cancelled" }], "unknown"],
    ["paid failure after usage without cost", [{ outcome: "failed_after_usage", inputTokens: 40 }], "unknown"],
    ["failure before usage that reports tokens", [{ outcome: "failed_before_usage", inputTokens: 40 }], "unknown"],
    ["interrupted after dispatch", [{ outcome: "interrupted_after_dispatch", costUsd: 0 }], "unknown"],
    ["still in flight", [{ outcome: "in_flight" }], "unknown"],
    ["local dispatch unknown", [{ transport: "dispatch_unknown", outcome: "in_flight", costUsd: 0 }], "unknown"],
    [
      "subscription call with known tokens and no bill",
      [{ outcome: "succeeded", inputTokens: 40, outputTokens: 5, usagePool: "subscription" }],
      "settled",
    ],
    // No bill is pending on a subscription, so an ended call never waits for one.
    ["subscription answer without tokens", [{ outcome: "succeeded", usagePool: "subscription" }], "settled"],
    ["subscription call timed out", [{ outcome: "cancelled", usagePool: "subscription" }], "failed"],
    ["subscription limit reached", [{ outcome: "failed_before_usage", usagePool: "subscription" }], "failed"],
    [
      "subscription call lost in a restart",
      [{ outcome: "interrupted_after_dispatch", usagePool: "subscription" }],
      "failed",
    ],
    [
      "subscription dispatch still unknown",
      [{ transport: "dispatch_unknown", outcome: "in_flight", usagePool: "subscription" }],
      "unknown",
    ],
    [
      "paid call with known tokens and no cost",
      [{ outcome: "succeeded", inputTokens: 40, outputTokens: 5 }],
      "unknown",
    ],
    [
      "transport retry succeeded",
      [{ outcome: "failed_before_usage" }, { outcome: "succeeded", inputTokens: 10, outputTokens: 5, costUsd: 0.01 }],
      "settled",
    ],
    [
      "failure beside an uncertain attempt",
      [{ outcome: "failed_before_usage" }, { transport: "dispatch_unknown", outcome: "in_flight" }],
      "unknown",
    ],
  ];
  for (const [name, rows, expected] of cases) {
    const operationId = `classify:${name}`;
    for (const row of rows) recordUsage(f, operationId, row);
    assert.equal(f.repo.readOperationSettlement(operationId), expected, name);
  }
  for (let index = 0; index < 65; index++) recordUsage(f, "classify:bounded", { outcome: "failed_before_usage" });
  assert.equal(f.repo.readOperationSettlement("classify:bounded"), "unknown");
});
it("returns a job whose model call failed before usage to the queue and refunds its reservation", () => {
  const f = fixture();
  const frozen = claimFrozenJob(f),
    claim = frozen.claim;
  let job = frozen.job;
  job = f.repo.beginDispatch(
    job.jobId,
    claim,
    { operationId: "failed-call", stage: "memory", from: 0, through: 1, budget: paidBudget },
    job.revision,
  )!;
  assert.equal(f.repo.readBudgetSnapshot(f.runs.readDatabaseNow()).reservedCostUsd, 0.2);
  recordUsage(f, "failed-call", { outcome: "failed_before_usage" });
  assert.equal(f.repo.readOperationSettlement("failed-call"), "failed");
  job = f.repo.settleDispatch(job.jobId, claim, job.revision, "failed", { facts: [] });
  assert.equal(job.status, "running");
  assert.equal(job.operation, undefined);
  assert.deepEqual(f.repo.readBudgetSnapshot(f.runs.readDatabaseNow()), {
    spentCostUsd: 0,
    reservedCostUsd: 0,
    unsettledOperations: 0,
  });
  const retry = f.repo.beginDispatch(
    job.jobId,
    claim,
    { operationId: "retried-call", stage: "memory", from: 0, through: 1 },
    job.revision,
  );
  assert.equal(retry?.operation?.generation, 2);
});
it("settles a transport retry that succeeded after a failed attempt at the succeeded cost", () => {
  const f = fixture();
  const frozen = claimFrozenJob(f),
    claim = frozen.claim;
  let job = frozen.job;
  job = f.repo.beginDispatch(
    job.jobId,
    claim,
    { operationId: "retried-transport", stage: "memory", from: 0, through: 1, budget: paidBudget },
    job.revision,
  )!;
  recordUsage(f, "retried-transport", { outcome: "failed_before_usage" });
  recordUsage(f, "retried-transport", { outcome: "succeeded", inputTokens: 120, outputTokens: 30, costUsd: 0.05 });
  assert.equal(f.repo.readOperationSettlement("retried-transport"), "settled");
  job = f.repo.settleDispatch(job.jobId, claim, job.revision, "settled", { facts: [] });
  assert.equal(job.operation?.status, "settled");
  assert.deepEqual(f.repo.readBudgetSnapshot(f.runs.readDatabaseNow()), {
    spentCostUsd: 0.05,
    reservedCostUsd: 0,
    unsettledOperations: 0,
  });
});
it("settles a finished subscription review that has no bill", () => {
  const f = fixture();
  const { claim, job: frozen } = claimFrozenJob(f);
  const budget = { ...paidBudget, providerId: "openai-codex", reservedCostUsd: 0 };
  const job = f.repo.beginDispatch(
    frozen.jobId,
    claim,
    { operationId: "subscription-call", stage: "memory", from: 0, through: 1, budget },
    frozen.revision,
  )!;
  recordUsage(f, "subscription-call", {
    outcome: "succeeded",
    inputTokens: 900,
    outputTokens: 80,
    usagePool: "subscription",
  });
  const settlement = f.repo.readOperationSettlement("subscription-call");
  const settled = f.repo.settleDispatch(job.jobId, claim, job.revision, settlement, { facts: [] });
  assert.equal(settled.operation?.status, "settled");
  assert.deepEqual(f.repo.readBudgetSnapshot(f.runs.readDatabaseNow()), {
    spentCostUsd: 0,
    reservedCostUsd: 0,
    unsettledOperations: 0,
  });
});
it("still holds an uncertain dispatch for reconciliation and refuses to call it failed", () => {
  const f = fixture();
  const frozen = claimFrozenJob(f),
    claim = frozen.claim;
  let job = frozen.job;
  job = f.repo.beginDispatch(
    job.jobId,
    claim,
    { operationId: "uncertain-call", stage: "memory", from: 0, through: 1, budget: paidBudget },
    job.revision,
  )!;
  recordUsage(f, "uncertain-call", { transport: "dispatch_unknown", outcome: "in_flight" });
  assert.equal(f.repo.readOperationSettlement("uncertain-call"), "unknown");
  assert.throws(() => f.repo.settleDispatch(job.jobId, claim, job.revision, "failed"));
  job = f.repo.settleDispatch(job.jobId, claim, job.revision, "unknown");
  assert.equal(job.status, "awaiting_reconciliation");
  assert.equal(job.operation?.status, "unknown");
  assert.equal(f.repo.readBudgetSnapshot(f.runs.readDatabaseNow()).reservedCostUsd, 0.2);
});
it("cancels a job after its third consecutive failed model call, not after earlier settled work", () => {
  const f = fixture();
  const frozen = claimFrozenJob(f, 2),
    claim = frozen.claim;
  let job = frozen.job;
  job = f.repo.beginDispatch(
    job.jobId,
    claim,
    { operationId: "first-window", stage: "memory", from: 0, through: 1 },
    job.revision,
  )!;
  recordUsage(f, "first-window", { outcome: "succeeded", inputTokens: 10, outputTokens: 5, costUsd: 0 });
  job = f.repo.settleDispatch(job.jobId, claim, job.revision, "settled", { facts: [] });
  for (const stage of ["memory", "skill"] as const)
    job = f.repo.recordStageResult(job.jobId, claim, job.revision, { stage, from: 0, through: 1 });
  job = f.repo.advance(job.jobId, claim, job.revision, 1);
  const failures: UsageRow[] = [
    { outcome: "failed_before_usage" },
    { outcome: "failed_after_usage", costUsd: 0 },
    { outcome: "cancelled", costUsd: 0 },
  ];
  for (const [index, row] of failures.entries()) {
    const operationId = `second-window-${index + 1}`;
    job = f.repo.beginDispatch(job.jobId, claim, { operationId, stage: "memory", from: 1, through: 2 }, job.revision)!;
    recordUsage(f, operationId, row);
    job = f.repo.settleDispatch(job.jobId, claim, job.revision, "failed");
    assert.equal(job.status, index < 2 ? "running" : "cancelled", `after failure ${index + 1}`);
    assert.equal(job.operation, undefined);
  }
  assert.equal(job.reasonCode, "learning_model_failed");
  assert.equal(job.dispatchGeneration, 4);
  assert.equal(f.repo.get(job.jobId)?.status, "cancelled");
});
it("refunds a preempted call without counting it: preemption neither resets nor advances the failure count", () => {
  const f = fixture();
  const frozen = claimFrozenJob(f),
    claim = frozen.claim,
    localBudget = { ...paidBudget, providerId: "llamacpp", reservedCostUsd: 0 };
  let job = frozen.job;
  const modelError: UsageRow = { outcome: "failed_after_usage", costUsd: 0 },
    preemption: UsageRow = { outcome: "cancelled", costUsd: 0 };
  const steps = [
    { preempted: false, row: modelError },
    { preempted: true, row: preemption },
    { preempted: false, row: modelError },
    { preempted: true, row: preemption },
    { preempted: true, row: preemption },
    { preempted: false, row: modelError },
  ];
  const observed: Array<[string, number | undefined]> = [];
  for (const [index, step] of steps.entries()) {
    const operationId = `preemption-${index + 1}`;
    job = f.repo.beginDispatch(
      job.jobId,
      claim,
      { operationId, stage: "memory", from: 0, through: 1, budget: localBudget },
      job.revision,
    )!;
    recordUsage(f, operationId, step.row);
    job = f.repo.settleDispatch(job.jobId, claim, job.revision, "failed", undefined, { preempted: step.preempted });
    assert.equal(job.operation, undefined);
    assert.equal(f.repo.readBudgetSnapshot(f.runs.readDatabaseNow()).unsettledOperations, 0);
    observed.push([job.status, job.dispatchFailures]);
  }
  assert.deepEqual(observed, [
    ["running", 1],
    ["running", 1],
    ["running", 2],
    ["running", 2],
    ["running", 2],
    ["cancelled", 3],
  ]);
  assert.equal(job.reasonCode, "learning_model_failed");
});
