import { randomUUID } from "node:crypto";
import {
  FeatureDisabledError,
  NotFoundError,
  type AssemblyRunRecord,
  type CreateAssemblyRunInput,
  type ReviewProjectDetails,
  type ReviewRunRecord,
} from "@goatcitadel/contracts";
import { logger } from "@goatcitadel/gateway-core";
import type { AsyncStorage } from "@goatcitadel/storage";
import type { AssemblyRunWork } from "./assembly-service.js";
import type { ReviewMaterial } from "./code-review-material.js";
import type { ReviewModelHost } from "./code-review-model-call.js";
import { runCodeReview, type CodeReview, type CodeReviewRecorder } from "./code-review-run.js";
import { materializeStructuredReviewFinding } from "./review-readiness-service.js";

const log = logger.child("project-code-review");
const LEASE_MS = 60_000;

const GOATCITADEL_STOPPED = "GoatCitadel stopped while this review was running.";
const BROKE_OFF = "GoatCitadel couldn't finish this review. Try again.";
const NOT_STARTED = "GoatCitadel couldn't start this review. Try again.";

export type ProjectReview = ReviewRunRecord & { project: ReviewProjectDetails };
type Ending = { status: "completed" | "failed" | "cancelled"; error?: string };

export interface CodeReviewRunnerHost extends ReviewModelHost {
  storage: Pick<AsyncStorage, "assembly" | "chatProjects" | "modelUsageEvents" | "structuredReviews">;
  requireFeatureEnabled(flag: "structuredReviewV2Enabled"): Promise<void>;
  createAssemblyRun(input: CreateAssemblyRunInput, work: AssemblyRunWork): Promise<AssemblyRunRecord>;
}

interface ActiveReview {
  stop: AbortController;
  settled: Promise<void>;
}

/** Has the models of a saved review do their part, and makes sure that no review keeps saying it runs. */
export class ProjectCodeReviewRunner {
  private readonly active = new Map<string, ActiveReview>();
  private readonly shutdown = new AbortController();
  private readonly ownerId = `code-review:${randomUUID()}`;

  public constructor(private readonly host: CodeReviewRunnerHost) {}

  /**
   * The changes are only held in memory, except for the lines that a finding quotes, which are saved with it. The
   * Assembly run that is saved names the project and the models.
   */
  public async launch(review: ProjectReview, material: ReviewMaterial): Promise<void> {
    const { workspaceId, name, participants } = review.project;
    const costBudgetUsd = review.preflight?.costBudgetUsd;
    try {
      await this.host.createAssemblyRun(
        {
          workspaceId,
          title: `Code review of ${name}`,
          prompt: `Review the uncommitted changes in the project ${name}.`,
          settings: {
            mode: "critique",
            participantModels: participants,
            maxRounds: 1,
            maxCritiquePasses: 1,
            maxInterModelExchanges: participants.length,
            convergenceThreshold: 1,
            stagnationWindow: 1,
            ...(costBudgetUsd === undefined ? {} : { costBudgetUsd }),
            domainPreset: "coding",
            synthesisStyle: "detailed",
            exportTargets: [],
          },
        },
        async (run, hostSignal) => await this.carryOut(review, material, run.runId, hostSignal),
      );
    } catch (error) {
      log.error("a code review did not start", error);
      await this.finish(review.reviewRunId, { status: "failed", error: NOT_STARTED });
    }
  }

  /** Resolves once the review has ended. What its finished models found stays. */
  public async stop(review: ProjectReview): Promise<void> {
    const active = this.active.get(review.reviewRunId);
    if (!active) return await this.endAbandoned(review, { status: "cancelled" });
    active.stop.abort();
    await active.settled;
  }

  /** A review that nobody works on any more has ended, whatever its record says. */
  public async settle(review: ProjectReview): Promise<ProjectReview> {
    if (!isUnfinished(review) || (await this.isWorkedOn(review))) return review;
    const ending: Ending = { status: "failed", error: GOATCITADEL_STOPPED };
    await this.endAbandoned(review, ending);
    return { ...review, ...ending, finishedAt: new Date().toISOString() };
  }

  /** Ends the reviews that run here. One that starts after this ends at once. */
  public async close(): Promise<void> {
    this.shutdown.abort();
    await Promise.all([...this.active.values()].map(({ settled }) => settled));
  }

  private async carryOut(
    review: ProjectReview,
    material: ReviewMaterial,
    assemblyRunId: string,
    hostSignal?: AbortSignal,
  ): Promise<"completed" | "stopped"> {
    const { reviewRunId } = review;
    // It may have been stopped before its turn came.
    if ((await this.host.storage.structuredReviews.getRun(reviewRunId))?.status !== "queued") return "stopped";
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, this.shutdown.signal, ...(hostSignal ? [hostSignal] : [])]);
    let settle!: () => void;
    this.active.set(reviewRunId, { stop, settled: new Promise((resolve) => (settle = resolve)) });
    try {
      const work = this.askModels(review, { material, assemblyRunId, signal }, stop);
      const ending = await work.catch((error: unknown): Ending => {
        if (stop.signal.aborted) return { status: "cancelled" };
        if (signal.aborted) return { status: "failed", error: GOATCITADEL_STOPPED };
        log.error("a code review broke off", error);
        return { status: "failed", error: BROKE_OFF };
      });
      await this.finish(reviewRunId, ending);
      if (ending.status === "completed") return "completed";
      if (signal.aborted) return "stopped";
      throw new Error(ending.error);
    } finally {
      this.active.delete(reviewRunId);
      settle();
    }
  }

  private async askModels(
    review: ProjectReview,
    given: Pick<CodeReview, "material" | "assemblyRunId" | "signal">,
    stop: AbortController,
  ): Promise<Ending> {
    const release = await this.holdLease(given.assemblyRunId, async () => await this.endIfUnwanted(review, stop));
    try {
      const { workspaceId, participants } = review.project;
      const { error } = await runCodeReview(
        this.host,
        { ...given, workspaceId, participants, costLimitUsd: review.preflight?.costBudgetUsd },
        this.recorderFor(review, stop),
      );
      return error ? { status: "failed", error } : { status: "completed" };
    } finally {
      await release();
    }
  }

  /** Without the feature or its project, a review has no page on which a person could still stop it. */
  private async endIfUnwanted({ project }: ProjectReview, stop: AbortController): Promise<void> {
    try {
      await this.host.requireFeatureEnabled("structuredReviewV2Enabled");
      await this.host.storage.chatProjects.get(project.projectId);
    } catch (error) {
      if (!(error instanceof FeatureDisabledError || error instanceof NotFoundError)) throw error;
      stop.abort();
    }
  }

  private recorderFor(review: ProjectReview, stop: AbortController): CodeReviewRecorder {
    const { reviewRunId } = review;
    const { structuredReviews } = this.host.storage;
    return {
      progress: async (modelReceipts) => {
        // Another process on the same database can end a review, but not reach the one that works on it.
        if (!(await this.readUnfinished(reviewRunId))) stop.abort();
        stop.signal.throwIfAborted();
        await structuredReviews.updateRun(reviewRunId, { status: "running", modelReceipts });
        // Afterwards, so that the record shows which models had finished.
        await this.endIfUnwanted(review, stop);
        stop.signal.throwIfAborted();
      },
      add: async (findings) => {
        const now = new Date().toISOString();
        const records = findings.map((finding) =>
          materializeStructuredReviewFinding(reviewRunId, finding, now, "open"),
        );
        for (const record of records) await structuredReviews.createFinding(record);
        return records.map(({ findingId }) => findingId);
      },
      reject: async (findingId, rejectedBy) => {
        const finding = await structuredReviews.getFinding(findingId);
        if (!finding) return;
        const updatedAt = new Date().toISOString();
        await structuredReviews.updateFinding({ ...finding, status: "dismissed", rejectedBy, updatedAt });
      },
    };
  }

  /** Tells other processes on the same database, and this one after a restart, that the review is being worked on. */
  private async holdLease(assemblyRunId: string, onRenewal: () => Promise<void>): Promise<() => Promise<void>> {
    const renew = async () => {
      await this.host.storage.assembly.updateRun(assemblyRunId, {
        leaseOwnerId: this.ownerId,
        leaseExpiresAt: new Date(Date.now() + LEASE_MS).toISOString(),
      });
    };
    await renew();
    let latest = Promise.resolve();
    const timer = setInterval(() => {
      latest = renew()
        .then(onRenewal)
        .catch((error: unknown) => log.error("a code review could not renew its lease", error));
    }, LEASE_MS / 3);
    timer.unref();
    // A renewal that is still being written would undo the ending that is written next.
    return async () => {
      clearInterval(timer);
      await latest;
    };
  }

  private async isWorkedOn({ reviewRunId, createdAt, assemblyRunId }: ReviewRunRecord): Promise<boolean> {
    if (this.active.has(reviewRunId) || Date.parse(createdAt) > Date.now() - LEASE_MS) return true;
    if (!assemblyRunId) return false;
    const { leaseExpiresAt } = await this.host.storage.assembly.getRun(assemblyRunId);
    return leaseExpiresAt !== undefined && Date.parse(leaseExpiresAt) > Date.now();
  }

  private async endAbandoned({ reviewRunId, assemblyRunId }: ReviewRunRecord, ending: Ending): Promise<void> {
    await this.finish(reviewRunId, ending);
    if (!assemblyRunId) return;
    await this.host.storage.assembly.updateRun(assemblyRunId, {
      status: ending.status === "cancelled" ? "stopped" : "failed",
      error: ending.error,
      finishedAt: new Date().toISOString(),
    });
  }

  private async readUnfinished(reviewRunId: string): Promise<ReviewRunRecord | undefined> {
    const saved = await this.host.storage.structuredReviews.getRun(reviewRunId);
    return saved && isUnfinished(saved) ? saved : undefined;
  }

  private async finish(reviewRunId: string, { status, error }: Ending): Promise<void> {
    const saved = await this.readUnfinished(reviewRunId);
    if (!saved) return;
    await this.host.storage.structuredReviews.updateRun(reviewRunId, {
      status,
      modelReceipts: saved.modelReceipts,
      finishedAt: new Date().toISOString(),
      error,
    });
  }
}

export function isUnfinished({ status }: ReviewRunRecord): boolean {
  return status === "queued" || status === "running";
}
