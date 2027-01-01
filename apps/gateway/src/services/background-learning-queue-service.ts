import {
  redactSecretText,
  type BackgroundLearningReadiness,
  type DurableRunRecord,
  type LearningReviewJob,
  type LearningReviewSource,
  type OperatorProfileFact,
  type LearningDispatchBudget,
} from "@goatcitadel/contracts";
import { learningReviewStageKey, type AsyncStorage } from "@goatcitadel/storage";
import { logger } from "@goatcitadel/gateway-core";
import {
  buildBackgroundReviewOperationId,
  type BackgroundReviewService,
  type BackgroundReviewSkillSuggestion,
} from "./background-review-service.js";
import { isDurableWorkflowTimeout } from "./durable-control-error.js";
import { learningBudgetExhausted } from "./background-learning-readiness.js";
import type { ImprovableSkill } from "./learned-skill-improvement.js";
import { fitLearningTurn } from "./learning-turn-text.js";

/** The most source text one review sends, labels included. */
const MAX_REVIEW_CHARS = 7200;

type SourceInput = Omit<LearningReviewSource, "sourceHash">;
type SourcePacket = { source: LearningReviewSource; userText: string; assistantText: string };
type OperationSettlement = "settled" | "not_started" | "unknown" | "failed";
export interface LearningReviewOutcome {
  disposition: "complete" | "deferred";
  reasonCode?: string;
  jobId: string;
  candidateIds: string[];
  skillProposalIds: string[];
}
export interface BackgroundLearningQueueDeps {
  storage: Pick<AsyncStorage, "backgroundLearningJobs" | "durableRuns" | "runImmediateTransaction">;
  backgroundReview: Pick<BackgroundReviewService, "extractTurnMemoryFacts" | "suggestTurnSkill">;
  readiness(
    input: { workspaceId: string; sessionId: string },
    options?: { sourceOnly?: boolean },
  ): Promise<BackgroundLearningReadiness>;
  readDestinations?(input: {
    workspaceId: string;
    sessionId: string;
  }): Promise<{ memory: boolean; skill: boolean; maintenance: boolean }>;
  estimateBudget(input: {
    stage: "memory" | "skill";
    userText: string;
    assistantText: string;
    improvable?: readonly ImprovableSkill[];
  }): Promise<LearningDispatchBudget | undefined>;
  /** Learned skills these turns used, which the skill review may improve. Never throws. */
  readImprovableSkills?(input: { workspaceId: string; sources: LearningReviewSource[] }): Promise<ImprovableSkill[]>;
  /** Storage/config-only fence used inside the parent's enqueue transaction. */
  admitQueueWrite?(input: {
    workspaceId: string;
    sessionId: string;
    kind?: "review" | "maintenance";
  }): Promise<boolean>;
  isSharedLocalModel(): Promise<boolean>;
  hasForegroundExecution(): boolean;
  inspectSource(input: SourceInput, allowSettlingChild?: boolean): Promise<SourcePacket | undefined>;
  sourceEffectsAreSettled(source: LearningReviewSource): Promise<boolean>;
  proposeMemory(
    job: LearningReviewJob,
    sources: LearningReviewSource[],
    facts: OperatorProfileFact[],
  ): Promise<string[]>;
  proposeSkill?(
    job: LearningReviewJob,
    sources: LearningReviewSource[],
    suggestion: BackgroundReviewSkillSuggestion,
  ): Promise<string[]>;
  /** Read-only refresh signal after canonical proposal and stage persistence. */
  publishCommittedProposals?(input: {
    jobId: string;
    workspaceId: string;
    sessionId: string;
    candidateIds: string[];
    skillProposalIds: string[];
  }): Promise<void>;
  /** Tests may supply an explicit accounting fixture; production reads its repository. */
  readSettlement?(operationId: string): Promise<OperationSettlement>;
  now?: () => number;
}

/** Runs only through the existing durable worker. No independent scheduler. */
export class BackgroundLearningQueueService {
  private readonly activeLocalReviews = new Set<AbortController>();
  private localStarts = 0;
  private reservedUntil = 0;
  private foregroundTurnId?: string;

  // A healthy socket can appear before the managed model finishes warming.
  // Hold through the whole start, then allow time to open a chat and press Send.
  public beginLocalStartup(): (ready: boolean) => void {
    this.localStarts++;
    this.notifyForegroundActivity();
    let released = false;
    return (ready) => {
      if (released) return;
      released = true;
      this.localStarts--;
      if (ready) this.reserveLocalChat();
    };
  }

  public reserveLocalChat(): void {
    this.reservedUntil = this.now() + 15_000;
    this.notifyForegroundActivity();
  }

  public localChatReserved(): boolean {
    return this.localStarts > 0 || this.now() < this.reservedUntil;
  }

  public hasForegroundWork(): boolean {
    return this.localChatReserved() || this.deps.hasForegroundExecution();
  }

  public async isCommitmentReadyToClaim(turnId: unknown, activeExecution: boolean): Promise<boolean> {
    if (this.localStarts > 0) return false;
    // The submitting stream can still hold its write lease while it waits for
    // this child. Only the latest turn may use the grace period after inference.
    if (this.localChatReserved()) {
      return !activeExecution && this.foregroundTurnId !== undefined && turnId === this.foregroundTurnId;
    }
    if (!activeExecution) return true;
    return this.canRunAlongsideForeground();
  }

  private async canRunAlongsideForeground(): Promise<boolean> {
    return !(await this.deps.isSharedLocalModel()) && !this.localChatReserved();
  }

  public constructor(private readonly deps: BackgroundLearningQueueDeps) {}
  public notifyForegroundActivity(turnId?: string): void {
    // A new start, preflight or submission revokes the prior turn's priority.
    this.foregroundTurnId = turnId;
    for (const controller of this.activeLocalReviews) controller.abort(new Error("Foreground work has priority."));
  }
  public close(): void {
    this.notifyForegroundActivity();
  }
  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  public async enqueueLearningReview(
    input: SourceInput & { kind?: "review" | "maintenance"; due: boolean },
  ): Promise<{ jobId?: string; disposition: "queued" | "deduplicated" | "disabled" }> {
    const admitted = this.deps.admitQueueWrite
      ? await this.deps.admitQueueWrite(input)
      : await this.deps
          .readiness(input)
          .then((readiness) =>
            input.kind === "maintenance"
              ? readiness.canEvaluateMaintenance
              : readiness.canExtractMemory || readiness.canDraftSkill,
          );
    if (!admitted) return { disposition: "disabled" };
    const { kind = "review", due, ...identity } = input;
    const packet = await this.deps.inspectSource(identity, true);
    if (!packet || containsSecret(packet) || !(await this.deps.sourceEffectsAreSettled(packet.source)))
      return { disposition: "disabled" };
    const destinations = await this.destinations({ workspaceId: identity.workspaceId, sessionId: identity.sessionId });
    const requested: Array<"memory" | "skill"> = [];
    if (kind === "maintenance" ? destinations.maintenance : destinations.memory) requested.push("memory");
    if (kind === "review" && destinations.skill) requested.push("skill");
    if (!requested.length) return { disposition: "disabled" };
    return await this.deps.storage.backgroundLearningJobs.enqueue({
      source: packet.source,
      kind,
      due,
      destinations: requested,
      now: new Date(this.now()).toISOString(),
    });
  }
  public async isReadyToClaim(run: DurableRunRecord): Promise<boolean> {
    // Avoid even opening the review and probing its provider on the Chat path.
    if (this.localChatReserved()) return false;
    const job = await this.readJob(run);
    if (!job || ["completed", "cancelled"].includes(job.status)) return true;
    if (job.reasonCode === "paid_result_unavailable") return false;
    if (job.operation && ["dispatching", "unknown"].includes(job.operation.status))
      return (await this.settlement(job.operation.operationId)) !== "unknown";
    if (job.status === "awaiting_reconciliation") return false;
    if (hasPendingSettledOutput(job) && (await this.destinationEnabled(job, job.operation!.stage)))
      return !(await this.foregroundBusy());
    // The durable worker scans these jobs ahead of new Chat turns. While turns are
    // still coalescing, only a source cancellation can make the job claimable.
    const waiting = !job.due && this.now() - Date.parse(job.firstQueuedAt) < 30 * 60_000;
    const readiness = await this.deps.readiness(job, { sourceOnly: waiting });
    // An invalid source must be allowed to settle as cancelled, without a model.
    if (readiness.source.state === "blocked") return readiness.source.reasonCode !== "autonomy_disabled";
    if (waiting) return false;
    // Only a leased worker can settle a job whose budget changed after enqueue.
    if (!hasPendingSettledOutput(job) && learningBudgetExhausted(readiness)) return !(await this.foregroundBusy());
    if (
      !(job.kind === "maintenance"
        ? readiness.canEvaluateMaintenance
        : readiness.canExtractMemory || readiness.canDraftSkill)
    )
      return false;
    return !(await this.foregroundBusy());
  }
  public async process(run: DurableRunRecord, signal?: AbortSignal): Promise<LearningReviewOutcome> {
    const original = await this.readJob(run);
    if (!original || !run.leaseOwnerId)
      throw new Error("Learning workflow is missing its canonical job or worker lease.");
    const claim = { runId: run.runId, leaseOwnerId: run.leaseOwnerId };
    if (["completed", "cancelled"].includes(original.status)) return outcome(original, "complete");
    if (await this.foregroundBusy()) return outcome(original, "deferred", "foreground_priority");
    let job = await this.deps.storage.backgroundLearningJobs.freeze(original.jobId, claim);
    if (job.operation && ["dispatching", "unknown"].includes(job.operation.status)) {
      const settlement = await this.settlement(job.operation.operationId);
      if (settlement === "settled" && !job.operation.result) {
        // Known cost is not the lost model output. Reconcile/review before a
        // new paid generation; never invent an empty successful extraction.
        job = await this.deps.storage.backgroundLearningJobs.defer(
          job.jobId,
          claim,
          job.revision,
          "paid_result_unavailable",
        );
        return outcome(job, "deferred", "paid_result_unavailable");
      }
      job = await this.deps.storage.backgroundLearningJobs.settleDispatch(
        job.jobId,
        claim,
        job.revision,
        settlement,
        job.operation.result,
      );
      if (settlement === "unknown") return outcome(job, "deferred", "usage_reconciliation_required");
      if (job.status === "cancelled") return outcome(job, "complete", job.reasonCode);
    }
    const readiness = await this.deps.readiness(job);
    const blocked = readiness.source.state === "blocked";
    if (blocked && readiness.source.reasonCode === "autonomy_disabled")
      return outcome(job, "deferred", "autonomy_disabled");
    const pendingOutput = hasPendingSettledOutput(job);
    if (blocked || (!pendingOutput && learningBudgetExhausted(readiness))) {
      const reason = blocked ? "source_ineligible" : "budget_exhausted";
      job = await this.deps.storage.backgroundLearningJobs.defer(job.jobId, claim, job.revision, reason, true);
      return outcome(job, "complete", reason);
    }
    if (!pendingOutput) {
      const runnable =
        job.kind === "maintenance"
          ? readiness.canEvaluateMaintenance
          : readiness.canExtractMemory || readiness.canDraftSkill;
      if (!runnable) return outcome(job, "deferred", "learning_not_ready");
    }
    const packets: SourcePacket[] = [];
    let chars = 0;
    for (const source of job.sources.slice(job.cursor)) {
      const current = await this.currentSource(source);
      if (!current) {
        if (job.operation?.status === "settled") {
          job = await this.deps.storage.backgroundLearningJobs.discardSourceBatch(job.jobId, claim, job.revision);
          return outcome(job, "deferred", "source_batch_changed");
        }
        if (packets.length) break;
        job = await this.deps.storage.backgroundLearningJobs.excludeCurrentSource(
          job.jobId,
          claim,
          job.revision,
          "source_changed",
        );
        return outcome(job, job.status === "completed" ? "complete" : "deferred", "source_changed");
      }
      const labels = 2 * current.source.sourceTurnId.length + 120;
      const fitted = fitLearningTurn(current, MAX_REVIEW_CHARS - labels);
      if (!fitted) {
        if (packets.length) break;
        if (job.operation?.status === "settled") {
          job = await this.deps.storage.backgroundLearningJobs.discardSourceBatch(job.jobId, claim, job.revision);
          return outcome(job, "deferred", "source_batch_changed");
        }
        job = await this.deps.storage.backgroundLearningJobs.excludeCurrentSource(
          job.jobId,
          claim,
          job.revision,
          "source_size_limit",
        );
        return outcome(job, job.status === "completed" ? "complete" : "deferred", "source_size_limit");
      }
      const packet = { ...current, ...fitted };
      const length = packet.userText.length + packet.assistantText.length + labels;
      if (packets.length && chars + length > MAX_REVIEW_CHARS) break;
      packets.push(packet);
      chars += length;
    }
    if (!packets.length) {
      job = await this.deps.storage.backgroundLearningJobs.defer(
        job.jobId,
        claim,
        job.revision,
        "source_requires_expansion",
      );
      return outcome(job, "deferred", "source_requires_expansion");
    }
    const from = job.cursor,
      through = from + packets.length;
    if (job.operation?.status === "settled" && (job.operation.from !== from || job.operation.through !== through)) {
      job = await this.deps.storage.backgroundLearningJobs.discardSourceBatch(job.jobId, claim, job.revision);
      return outcome(job, "deferred", "source_batch_changed");
    }
    const userText = packets
      .map((packet) => `[Operator source ${packet.source.sourceTurnId}]\n${packet.userText}`)
      .join("\n\n");
    const assistantText = packets
      .map((packet) => `[Assistant context; proposal only; ${packet.source.sourceTurnId}]\n${packet.assistantText}`)
      .join("\n\n");
    for (const stage of ["memory", "skill"] as const) {
      if (job.completedStages.includes(learningReviewStageKey({ stage, from, through }))) continue;
      if (!(job.destinations ?? ["memory"]).includes(stage)) {
        job = await this.deps.storage.backgroundLearningJobs.recordStageResult(job.jobId, claim, job.revision, {
          stage,
          from,
          through,
        });
        continue;
      }
      if (!(await this.destinationEnabled(job, stage))) return outcome(job, "deferred", "learning_not_ready");
      if (stage === "skill" && !this.deps.proposeSkill) return outcome(job, "deferred", "skill_writer_unavailable");
      if (await this.foregroundBusy()) return outcome(job, "deferred", "foreground_priority");
      signal?.throwIfAborted();
      const utilityKind = stage === "memory" ? "background_memory_extraction" : "background_skill_suggestion";
      let operation = job.operation;
      if (
        !operation ||
        operation.stage !== stage ||
        operation.from !== from ||
        operation.through !== through ||
        operation.status === "not_started"
      ) {
        const current = await this.deps.readiness(job);
        if (
          stage === "memory"
            ? !(job.kind === "maintenance" ? current.canEvaluateMaintenance : current.canExtractMemory)
            : !current.canDraftSkill
        )
          return outcome(job, "deferred", "learning_not_ready");
        const operationRoot = `learning:${job.jobId}:batch:${from}:${through}:dispatch:${job.dispatchGeneration + 1}`;
        const operationId = buildBackgroundReviewOperationId(utilityKind, "", { operationId: operationRoot });
        const improvable =
          stage === "skill"
            ? await this.deps.readImprovableSkills?.({
                workspaceId: job.workspaceId,
                sources: packets.map((packet) => packet.source),
              })
            : undefined;
        const budget = await this.deps.estimateBudget({ stage, userText, assistantText, improvable });
        if (!budget) return outcome(job, "deferred", "pricing_unavailable");
        const admitted = await this.deps.storage.backgroundLearningJobs.beginDispatch(
          job.jobId,
          claim,
          { operationId, stage, from, through, budget },
          job.revision,
        );
        if (!admitted) return outcome(job, "deferred", "budget_exhausted");
        job = admitted;
        operation = job.operation!;
        const controller = new AbortController();
        const sharedLocal = await this.deps.isSharedLocalModel();
        if (sharedLocal) this.activeLocalReviews.add(controller);
        const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
        let result: Record<string, unknown> | undefined;
        let settlement: OperationSettlement | undefined;
        let preempted: boolean | undefined;
        try {
          // Recheck source hashes immediately before dispatch. Extraction is
          // tool-free and happens outside every database transaction.
          for (const packet of packets)
            if (!(await this.currentSource(packet.source))) throw new Error("Learning source changed before dispatch.");
          if (await this.foregroundBusy()) controller.abort(new Error("Foreground work has priority."));
          combined.throwIfAborted();
          const lineage = {
            workspaceId: job.workspaceId,
            sessionId: job.sessionId,
            sourceTurnId: packets[0]!.source.sourceTurnId,
            effectExecutionId: job.runId,
            operationId: operationRoot,
            admittedModel: { providerId: budget.providerId, model: budget.model },
          };
          result =
            stage === "memory"
              ? {
                  facts: await this.deps.backgroundReview.extractTurnMemoryFacts(
                    userText,
                    assistantText,
                    combined,
                    lineage,
                  ),
                }
              : {
                  suggestion: await this.deps.backgroundReview.suggestTurnSkill(
                    userText,
                    assistantText,
                    combined,
                    lineage,
                    improvable,
                  ),
                };
        } catch (error) {
          if (!controller.signal.aborted) throw error;
        } finally {
          this.activeLocalReviews.delete(controller);
          // Foreground priority, or the runtime stopping the worker, pausing or
          // cancelling the run, is not a model failure and never counts toward
          // the cap. A workflow timeout is the model not answering in time, so
          // it counts. The queue's own preemption wins when both fired.
          preempted =
            controller.signal.aborted || (signal?.aborted === true && !isDurableWorkflowTimeout(signal.reason));
          settlement = await this.settlement(operation.operationId);
          job = await this.deps.storage.backgroundLearningJobs.settleDispatch(
            job.jobId,
            claim,
            job.revision,
            settlement,
            result,
            { preempted },
          );
        }
        // Usage proved the call produced nothing: the next drain dispatches a
        // new generation, or the job was cancelled after repeated failures.
        if (settlement === "failed")
          return outcome(
            job,
            job.status === "cancelled" ? "complete" : "deferred",
            preempted ? "dispatch_preempted" : "learning_model_failed",
          );
        if (job.operation?.status !== "settled")
          return outcome(
            job,
            "deferred",
            job.operation?.status === "unknown" ? "usage_reconciliation_required" : "dispatch_not_started",
          );
      }
      if (!job.operation?.result) return outcome(job, "deferred", "paid_result_unavailable");
      // Filing already-settled proposal data needs current destination/source
      // authority, not another provider slot or another inference budget.
      if (!(await this.destinationEnabled(job, stage))) return outcome(job, "deferred", "learning_not_ready");
      let committedReferences: { candidateIds: string[]; skillProposalIds: string[] } | undefined;
      job = await this.deps.storage.runImmediateTransaction(async () => {
        // Session/source locks precede the queue partition and worker locks,
        // matching the parent post-commit admission order.
        let sourcesCurrent = true;
        for (const packet of packets) if (!(await this.currentSource(packet.source))) sourcesCurrent = false;
        const locked = await this.deps.storage.backgroundLearningJobs.lockForProcessing(job.jobId, claim);
        if (locked.completedStages.includes(learningReviewStageKey({ stage, from, through }))) return locked;
        if (!sourcesCurrent)
          return await this.deps.storage.backgroundLearningJobs.discardSourceBatch(
            locked.jobId,
            claim,
            locked.revision,
          );
        if (!(await this.destinationEnabled(locked, stage))) return locked;
        const result = locked.operation!.result!;
        const candidateIds =
          stage === "memory"
            ? await this.deps.proposeMemory(
                locked,
                packets.map((packet) => packet.source),
                result.facts as OperatorProfileFact[],
              )
            : [];
        const skillProposalIds =
          stage === "skill"
            ? await this.deps.proposeSkill!(
                locked,
                packets.map((packet) => packet.source),
                result.suggestion as BackgroundReviewSkillSuggestion,
              )
            : [];
        const recorded = await this.deps.storage.backgroundLearningJobs.recordStageResult(
          locked.jobId,
          claim,
          locked.revision,
          {
            stage,
            from,
            through,
            candidateIds,
            skillProposalIds,
          },
        );
        committedReferences = { candidateIds, skillProposalIds };
        return recorded;
      });
      if (
        committedReferences &&
        (committedReferences.candidateIds.length || committedReferences.skillProposalIds.length)
      ) {
        try {
          await this.deps.publishCommittedProposals?.({
            jobId: job.jobId,
            workspaceId: job.workspaceId,
            sessionId: job.sessionId,
            ...committedReferences,
          });
        } catch {
          logger.warn("Learning proposals saved; realtime refresh unavailable", { jobId: job.jobId, stage });
        }
      }
      if (job.status === "cancelled") return outcome(job, "complete", job.reasonCode);
      if (job.reasonCode === "source_batch_changed" && !job.operation)
        return outcome(job, "deferred", "source_batch_changed");
      if (!job.completedStages.includes(learningReviewStageKey({ stage, from, through })))
        return outcome(job, "deferred", "learning_not_ready");
    }
    job = await this.deps.storage.backgroundLearningJobs.advance(job.jobId, claim, job.revision, through);
    return outcome(
      job,
      job.status === "completed" ? "complete" : "deferred",
      job.status === "completed" ? undefined : "remaining_sources",
    );
  }
  /** Reuses durable retry readiness; policy deferral consumes no failed attempt. */
  public async releaseForRetry(run: DurableRunRecord, result: LearningReviewOutcome): Promise<void> {
    await this.deps.storage.runImmediateTransaction(async () => {
      const current = await this.deps.storage.durableRuns.lockFreshActiveLeaseForUpdate(run.runId, run.leaseOwnerId!);
      if (!current) throw new Error("Learning worker lease changed before yield.");
      await this.deps.storage.durableRuns.upsertRetryWithDatabaseClock({
        runId: run.runId,
        attemptNo: Math.max(1, current.attemptCount),
        reason: result.reasonCode ?? "learning_deferred",
        delayMs: result.reasonCode === "remaining_sources" ? 1000 : 15_000,
      });
      await this.deps.storage.durableRuns.createCheckpoint({
        runId: run.runId,
        checkpointKind: "run_waiting",
        state: { ...result, kind: "learning_review_deferral", authority: "system_proposal_only" },
      });
      await this.deps.storage.durableRuns.updateRun({
        runId: run.runId,
        status: "queued",
        clearLease: true,
        metadata: { ...current.metadata, learningReviewDisposition: result.reasonCode },
        expectedVersion: current.version,
      });
    });
  }
  private async currentSource(source: LearningReviewSource): Promise<SourcePacket | undefined> {
    const { sourceHash, ...identity } = source;
    const packet = await this.deps.inspectSource(identity);
    return packet &&
      packet.source.sourceHash === sourceHash &&
      !containsSecret(packet) &&
      (await this.deps.sourceEffectsAreSettled(source))
      ? packet
      : undefined;
  }
  private async readJob(run: DurableRunRecord): Promise<LearningReviewJob | undefined> {
    if (
      run.workflowKey !== "learning.review" ||
      run.payload.version !== "learning.review.v1" ||
      typeof run.payload.jobId !== "string"
    )
      return undefined;
    const job = await this.deps.storage.backgroundLearningJobs.get(run.payload.jobId);
    if (job && job.runId !== run.runId) throw new Error("Learning workflow binding changed.");
    return job;
  }
  private async settlement(operationId: string) {
    if (this.deps.readSettlement) {
      return await this.deps.readSettlement(operationId);
    }
    return await this.deps.storage.backgroundLearningJobs.readOperationSettlement(operationId);
  }
  private async destinations(input: { workspaceId: string; sessionId: string }) {
    if (this.deps.readDestinations) return await this.deps.readDestinations(input);
    const current = await this.deps.readiness(input);
    return {
      memory: current.canExtractMemory,
      skill: current.canDraftSkill,
      maintenance: current.canEvaluateMaintenance,
    };
  }
  private async destinationEnabled(job: LearningReviewJob, stage: "memory" | "skill"): Promise<boolean> {
    const current = await this.destinations(job);
    return stage === "memory" ? (job.kind === "maintenance" ? current.maintenance : current.memory) : current.skill;
  }
  private async foregroundBusy(): Promise<boolean> {
    if (this.localChatReserved()) return true;
    if (await this.canRunAlongsideForeground()) return this.localChatReserved();
    const state = await this.deps.storage.backgroundLearningJobs.readForegroundActivity();
    return (
      this.hasForegroundWork() ||
      state.active ||
      Boolean(state.lastActivityAt && this.now() - Date.parse(state.lastActivityAt) < 15_000)
    );
  }
}
function hasPendingSettledOutput(job: LearningReviewJob): boolean {
  return (
    job.operation?.status === "settled" &&
    Boolean(job.operation.result) &&
    !job.completedStages.includes(learningReviewStageKey(job.operation))
  );
}
function containsSecret(packet: SourcePacket): boolean {
  return (
    redactSecretText(`${packet.userText}\n${packet.assistantText}`.normalize("NFKC"), { env: process.env })
      .redactionCount > 0
  );
}
function outcome(
  job: LearningReviewJob,
  disposition: LearningReviewOutcome["disposition"],
  reasonCode?: string,
): LearningReviewOutcome {
  return {
    disposition,
    jobId: job.jobId,
    candidateIds: job.candidateIds,
    skillProposalIds: job.skillProposalIds,
    ...(reasonCode ? { reasonCode } : {}),
  };
}
