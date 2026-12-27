import { randomUUID } from "node:crypto";
import {
  ConflictError,
  NotFoundError,
  SemanticValidationError,
  type AssemblyParticipantModel,
  type ChatProjectRecord,
  type ProjectChangesPreview,
  type ProjectChangesState,
  type ReviewFindingAction,
  type ReviewFindingRecord,
  type ReviewOmissionReason,
  type ReviewOmittedFile,
  type ReviewRunRecord,
} from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import { collectReviewMaterial } from "./code-review-material.js";
import { sizeReviewModel } from "./code-review-model-call.js";
import { resolveEffectiveRuntimeScopeFromStorage } from "./effective-runtime-scope-service.js";
import { readChangedFiles, readFilesSavedSince, readProjectChanges, type ProjectFolder } from "./project-changes.js";
import { FINDING_EVENTS, planFindingChange, reviewedFilesOf } from "./project-code-review-findings.js";
import {
  ProjectCodeReviewRunner,
  isUnfinished,
  type CodeReviewRunnerHost,
  type ProjectReview,
} from "./project-code-review-runner.js";
import type { LlmService } from "./llm-service.js";
import type { TaskLifecycleService } from "./task-lifecycle-service.js";

const NOTHING_TO_REVIEW: Record<Exclude<ProjectChangesState, "ready">, string> = {
  unchanged: "Nothing changed in this project's folder since the last commit.",
  no_folder: "This project has no folder. Choose one first.",
  missing: "GoatCitadel can't find this project's folder.",
  outside: "This project's folder, or the Git data it uses, is outside the folders that GoatCitadel may read.",
  not_git: "This project's folder is not a Git repository.",
  no_commit:
    "This project's repository has no commit to compare with. Make a first commit, then review what you change.",
  too_many: "Too many files changed to review them at once. Commit part of them, or have Git ignore generated files.",
};

const NOT_READABLE: Record<Exclude<ReviewOmissionReason, "too_large">, string> = {
  sensitive: "have names that usually mean secrets",
  binary: "are not text",
  not_a_file: "are links or other repositories",
  conflict: "have a merge conflict",
  unreadable: "could not be opened",
};

type ChosenModel = Pick<AssemblyParticipantModel, "providerId" | "model">;

export interface ProjectReviewScope {
  projectId: string;
  workspaceId?: string;
  citadelId?: string;
}

export interface ProjectCodeReviewHost extends CodeReviewRunnerHost {
  storage: CodeReviewRunnerHost["storage"] &
    Pick<AsyncStorage, "audit" | "chatProjects" | "chatSessionMeta" | "chatSessionProjects" | "workspaces">;
  llm: CodeReviewRunnerHost["llm"] & Pick<LlmService, "describeProviderToolSupport" | "resolveExecutionApiStyle">;
  tasks: Pick<TaskLifecycleService, "createTask">;
  normalizeWorkspaceId(workspaceId?: string): string;
  /** Resolves a folder that a project's own record names. */
  projectFolder(workspacePath: string): ProjectFolder;
}

/** Code reviews of the uncommitted changes in a Chat project's folder. The models only read. */
export class ProjectCodeReviewService {
  private readonly runner: ProjectCodeReviewRunner;
  private readonly queues = new Map<string, Promise<unknown>>();

  public constructor(private readonly host: ProjectCodeReviewHost) {
    this.runner = new ProjectCodeReviewRunner(host);
  }

  public async readChanges(scope: ProjectReviewScope): Promise<ProjectChangesPreview> {
    const { project } = await this.openProject(scope);
    const changes = await readProjectChanges(this.host.projectFolder(project.workspacePath));
    return {
      projectId: project.projectId,
      state: changes.state,
      changedFiles: changes.state === "ready" ? changes.files.length : 0,
    };
  }

  /** Reads the changes, saves the review and returns while its models work. */
  public async start(
    scope: ProjectReviewScope,
    input: { models: readonly ChosenModel[]; costLimitUsd?: number; actorId?: string },
  ): Promise<ReviewRunRecord> {
    const { project, workspaceId } = await this.openProject(scope);
    const { projectId } = project;
    if (project.lifecycleStatus === "archived") {
      throw new SemanticValidationError("This project is archived. Restore it to review its changes.");
    }
    const participants = this.checkModels(input.models);
    return await this.inOrder(projectId, async () => {
      // Before the changes are read, which can take a while. Settling also ends a review whose Gateway is gone.
      const unfinished = await this.host.storage.structuredReviews.listUnfinishedProjectRuns(projectId);
      if ((await this.settleAll(unfinished)).some(isUnfinished)) throw alreadyRunning();
      const createdAt = new Date().toISOString();
      const { material, ...read } = await this.readMaterial(project, participants);
      const review: ProjectReview = {
        reviewRunId: `review-${randomUUID()}`,
        source: "native",
        status: "queued",
        rootPath: project.workspacePath,
        ...read,
        diffHash: material.diffHash,
        reviewerRoster: [],
        preflight: {
          participantCount: participants.length,
          reviewerLensCount: 0,
          estimatedReviewCalls: participants.length,
          ...(input.costLimitUsd === undefined ? {} : { costBudgetUsd: input.costLimitUsd }),
        },
        project: {
          projectId,
          workspaceId,
          name: project.name,
          participants,
          omittedFiles: material.omittedFiles,
          deletedFiles: material.deletedFiles,
        },
        modelReceipts: [],
        findings: [],
        createdAt,
      };
      // Another Gateway may have started one in the meantime.
      if (!(await this.runner.launch(review, material))) throw alreadyRunning();
      await this.audit("structured_review.started", review, { models: participants, actorId: input.actorId });
      return await this.readReview(projectId, review.reviewRunId);
    });
  }

  /** Newest first. */
  public async list(scope: ProjectReviewScope): Promise<{ items: ReviewRunRecord[] }> {
    const { project } = await this.openProject(scope);
    const reviews = await this.host.storage.structuredReviews.listProjectRuns(project.projectId);
    return { items: await this.settleAll(reviews) };
  }

  public async get(scope: ProjectReviewScope, reviewRunId: string): Promise<ReviewRunRecord> {
    const { project } = await this.openProject(scope);
    return await this.withSavedSince(project, await this.readReview(project.projectId, reviewRunId));
  }

  /** Works while reviews are switched off too. Leaves a review that has already ended as it is. */
  public async stop(scope: ProjectReviewScope, reviewRunId: string, actorId?: string): Promise<ReviewRunRecord> {
    const { project } = await this.findProject(scope);
    const review = await this.readReview(project.projectId, reviewRunId);
    if (!isUnfinished(review)) return await this.withSavedSince(project, review);
    await this.runner.stop(review);
    const ended = await this.readReview(project.projectId, reviewRunId);
    // It may have finished before the stop reached it.
    if (ended.status === "cancelled") await this.audit("structured_review.stopped", review, { actorId });
    return await this.withSavedSince(project, ended);
  }

  public async changeFinding(
    scope: ProjectReviewScope,
    reviewRunId: string,
    findingId: string,
    action: ReviewFindingAction,
    actorId?: string,
  ): Promise<ReviewFindingRecord> {
    const { projectId } = (await this.openProject(scope)).project;
    return await this.inOrder(reviewRunId, async () => {
      const review = await this.readReview(projectId, reviewRunId);
      const finding = review.findings.find((candidate) => candidate.findingId === findingId);
      if (!finding) throw new NotFoundError({ entity: "Finding", id: findingId });
      if (isUnfinished(review)) {
        throw new ConflictError({ message: "This review is still running. Wait until it has finished." });
      }
      const change = await planFindingChange(
        {
          conversations: this.host.storage.chatSessionProjects,
          tasks: this.host.tasks,
          readReview: async (id) => await this.readReview(projectId, id),
        },
        { project: review.project, finding, action },
      );
      const updated = { ...finding, ...change, updatedAt: new Date().toISOString() };
      await this.host.storage.structuredReviews.updateFinding(updated);
      await this.audit(FINDING_EVENTS[action.kind], review, { findingId, actorId });
      return updated;
    });
  }

  public async close(): Promise<void> {
    await this.runner.close();
  }

  private async openProject(scope: ProjectReviewScope) {
    await this.host.requireFeatureEnabled("structuredReviewV2Enabled");
    return await this.findProject(scope);
  }

  private async findProject({ projectId, workspaceId, citadelId }: ProjectReviewScope) {
    const scope = await resolveEffectiveRuntimeScopeFromStorage(this.host, { projectId, workspaceId, citadelId });
    return { project: await this.host.storage.chatProjects.get(projectId), workspaceId: scope.workspaceId };
  }

  private checkModels(models: readonly ChosenModel[]): AssemblyParticipantModel[] {
    const { llm } = this.host;
    const chosen = new Set<string>();
    return models.map(({ providerId, model }, index) => {
      const provider = llm.describeProviderToolSupport(providerId);
      if (!provider) {
        throw new SemanticValidationError(
          `The model provider ${providerId} is not set up. Pick another model, or set it up in Settings › Models.`,
        );
      }
      if (!canRun(llm, { providerId, model })) {
        throw new SemanticValidationError(
          `GoatCitadel can't run ${model} on ${provider.label}. Pick it from its own provider, or pick another model.`,
        );
      }
      const key = JSON.stringify([providerId, model]);
      if (chosen.has(key)) throw new SemanticValidationError(`${model} is chosen twice. Pick each model once.`);
      chosen.add(key);
      return { participantId: `${index + 1}`, providerId, model };
    });
  }

  /** Every model gets the same changes, so the one that can read least decides how much that is. */
  private async readMaterial({ workspacePath }: ChatProjectRecord, participants: readonly AssemblyParticipantModel[]) {
    const changes = await readProjectChanges(this.host.projectFolder(workspacePath));
    if (changes.state !== "ready") throw new SemanticValidationError(NOTHING_TO_REVIEW[changes.state]);
    const sizes = participants.map((participant) => ({
      model: participant.model,
      tokens: sizeReviewModel(this.host.llm, participant).materialTokens,
    }));
    const smallest = sizes.reduce((least, size) => (size.tokens < least.tokens ? size : least));
    const material = await collectReviewMaterial(readChangedFiles(changes), changes.headSha, smallest.tokens);
    if (material.files.length === 0) {
      throw new SemanticValidationError(
        material.omittedFiles.some(({ reason }) => reason === "too_large")
          ? `The changes are longer than ${smallest.model} can read at once. Pick a model that reads more, or commit part of them first.`
          : `None of the changed files can be read by a model. They ${describeOmissions(material.omittedFiles)}.`,
      );
    }
    return { material, reviewedSha: changes.headSha, changedFiles: changes.files.map((file) => file.path).sort() };
  }

  private async settleAll(reviews: readonly ReviewRunRecord[]): Promise<ProjectReview[]> {
    return await Promise.all(reviews.filter(isProjectReview).map((review) => this.runner.settle(review)));
  }

  private async readReview(projectId: string, reviewRunId: string): Promise<ProjectReview> {
    const review = await this.host.storage.structuredReviews.getRun(reviewRunId);
    if (!review || !isProjectReview(review) || review.project.projectId !== projectId) {
      throw new NotFoundError({ entity: "Code review", id: reviewRunId });
    }
    return await this.runner.settle(review);
  }

  /** Adds which files were saved after the review began and after a fix was asked for. File times say no more. */
  private async withSavedSince({ workspacePath }: ChatProjectRecord, review: ProjectReview): Promise<ReviewRunRecord> {
    // The project may have been given another folder since.
    if (isUnfinished(review) || review.rootPath !== workspacePath) return review;
    const { deletedFiles, omittedFiles } = review.project;
    const unread = new Set(omittedFiles.map((file) => file.path));
    const reviewed = review.changedFiles.filter((file) => !unread.has(file));
    const savedSince = async (files: string[], since: string) =>
      await readFilesSavedSince(this.host.projectFolder(workspacePath), { files, deletedFiles, since });
    const withFixTimes = review.findings.map(async (finding) => {
      if (finding.status !== "fix_requested" || !finding.fixRequestedAt) return finding;
      const saved = await savedSince(reviewedFilesOf(finding, reviewed), finding.fixRequestedAt);
      return { ...finding, savedSinceFixRequest: saved.length > 0 };
    });
    return {
      ...review,
      project: { ...review.project, filesSavedSince: await savedSince(reviewed, review.createdAt) },
      findings: await Promise.all(withFixTimes),
    };
  }

  private async audit(event: string, review: ProjectReview, details: Record<string, unknown>): Promise<void> {
    const { reviewRunId, project } = review;
    await this.host.storage.audit.append("approvals", {
      event,
      reviewRunId,
      projectId: project.projectId,
      ...details,
    });
  }

  /** Runs work on one project or review in turn, so that a second click finds what the first one did. */
  private async inOrder<T>(key: string, work: () => Promise<T>): Promise<T> {
    const result = (this.queues.get(key) ?? Promise.resolve()).then(work);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(key, settled);
    try {
      return await result;
    } finally {
      if (this.queues.get(key) === settled) this.queues.delete(key);
    }
  }
}

function alreadyRunning(): SemanticValidationError {
  return new SemanticValidationError(
    "A review of this project is already running. Wait until it has finished, or stop it.",
  );
}

function describeOmissions(files: readonly ReviewOmittedFile[]): string {
  const present = Object.entries(NOT_READABLE).filter(([reason]) => files.some((file) => file.reason === reason));
  return new Intl.ListFormat("en", { type: "disjunction" }).format(present.map(([, words]) => words));
}

/** Every call is refused for a model that GoatCitadel knows from another provider, even when this one lists it. */
function canRun(llm: ProjectCodeReviewHost["llm"], { providerId, model }: ChosenModel): boolean {
  try {
    llm.resolveExecutionApiStyle(providerId, model);
    return true;
  } catch {
    return false;
  }
}

function isProjectReview(review: ReviewRunRecord): review is ProjectReview {
  return review.project !== undefined;
}
