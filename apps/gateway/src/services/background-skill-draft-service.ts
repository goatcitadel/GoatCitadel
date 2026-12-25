import { createHash } from "node:crypto";
import path from "node:path";
import {
  canonicalJsonString,
  ConflictError,
  type CapabilityArtifactRecord,
  type CandidateSkillVersionRecord,
  type CapabilityProposalRecord,
  type LearningReviewSource,
} from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import { logger } from "@goatcitadel/gateway-core";
import { writeImmutableBundle } from "./candidate-skill-artifacts.js";
import { readCandidateSkillArtifacts } from "./candidate-skill-artifact-review.js";
import { findImprovableVersion, readImprovableSkills, type ImprovableSkillDeps } from "./improvable-learned-skills.js";
import { assertSkillImprovement } from "./learned-skill-improvement.js";
import type { SkillImprovement } from "./skill-improvement-review.js";
import { validateWorkflowSkillDraft } from "./workflow-skill-draft-validation.js";

type SourceStorage = Pick<AsyncStorage, "backgroundLearningJobs" | "chatTurnTraces" | "chatToolRuns">;
type DraftStorage = SourceStorage &
  ImprovableSkillDeps["storage"] &
  Pick<
    AsyncStorage,
    "candidateSkillVersions" | "capabilityProposals" | "skillAggregateRevisions" | "runImmediateTransaction"
  >;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export interface BackgroundSkillDraftInput {
  jobId: string;
  workspaceId: string;
  sessionId: string;
  sources: LearningReviewSource[];
  markdown: string;
}
/** How one kind of draft is stored: the parts a new skill and an improvement don't share. */
interface DraftPlan {
  candidateId: string;
  versionId: string;
  sourceFingerprint: string;
  frozenBatchFingerprint: string;
  createdAt: string;
  runId: string;
  validation: ReturnType<typeof validateWorkflowSkillDraft>;
  title: string;
  summary: string;
  proposalTitle: string;
  supersedes?: { versionId: string; reason: string };
}

/** Proposal rights only. Never calls authenticated workflow capture or changes a callable state. */
export class BackgroundSkillDraftService {
  public constructor(private readonly deps: { storage: DraftStorage; rootDir: string; candidateRoot: string }) {}
  public async proposeBackgroundSkillDraft(input: BackgroundSkillDraftInput) {
    const validation = validateWorkflowSkillDraft(input.markdown);
    const sourceFingerprint = await assertBackgroundSkillSourcesCurrent(this.deps.storage, input);
    const frozenBatchFingerprint = hash(canonicalJsonString(input.sources));
    const candidateId = `background-${hash(`${input.jobId}\0${frozenBatchFingerprint}`).slice(0, 24)}`;
    const versionId = `background-version-${hash(`${candidateId}\0${sourceFingerprint}\0${hash(input.markdown)}`).slice(0, 32)}`;
    const job = (await this.deps.storage.backgroundLearningJobs.get(input.jobId))!;
    const title = validation.inferredSkillName ?? candidateId;
    const createdAt = job.frozenAt ?? job.firstQueuedAt;
    const draft = this.buildDraft(input, {
      candidateId,
      versionId,
      sourceFingerprint,
      frozenBatchFingerprint,
      createdAt,
      runId: job.runId,
      validation,
      title,
      summary: "Drafted from completed work. It stays off until it is switched on.",
      proposalTitle: `Review workflow draft: ${title}`,
    });
    await writeImmutableBundle(draft.root, draft.bundlePath, draft.files);
    const revision = await this.deps.storage.runImmediateTransaction(async () => {
      if ((await assertBackgroundSkillSourcesCurrent(this.deps.storage, input)) !== sourceFingerprint)
        throw new ConflictError({ message: "Background workflow evidence changed while staging." });
      const replayed = await this.readReplay(draft);
      if (replayed !== undefined) return replayed;
      // A second response for one frozen job is a new review, never a silent edit.
      if (await this.deps.storage.candidateSkillVersions.findLatestByCandidateId(candidateId))
        throw new ConflictError({ message: "This review already produced a different skill draft." });
      const fence = await this.deps.storage.skillAggregateRevisions.createInitialRevisionFence(
        "candidate_skill",
        candidateId,
        createdAt,
      );
      await this.deps.storage.candidateSkillVersions.upsert(draft.candidate);
      await this.deps.storage.capabilityProposals.upsert(draft.proposal);
      return fence.revision;
    });
    return draftOutcome(draft, revision);
  }

  /** Learned skills these turns used, for the review to improve. */
  public readImprovableSkills(input: Parameters<typeof readImprovableSkills>[1]) {
    const onError = (ref: string, error: unknown) =>
      logger.warn("A learned skill could not be read for review; it stays as it is", {
        ref,
        error: error instanceof Error ? error.message : String(error),
      });
    return readImprovableSkills({ ...this.deps, onError }, input);
  }

  /**
   * Stages a better version of a learned skill in use. The version in use and its files are not touched. Undefined when
   * that version was replaced or switched off since the review read it, or something about it waits for the operator.
   */
  public async proposeSkillImprovement(
    input: BackgroundSkillDraftInput & { improves: SkillImprovement },
  ): Promise<ReturnType<typeof draftOutcome> | undefined> {
    const { storage } = this.deps;
    const { candidateId, versionId: baseId, reason } = input.improves;
    const base = await storage.candidateSkillVersions.find(baseId);
    if (!base || base.candidateId !== candidateId || base.workspaceId !== input.workspaceId) return undefined;
    const files = await readCandidateSkillArtifacts(this.deps.rootDir, this.root(), base, 0);
    const baseMarkdown = files.artifacts.find((item) => item.label === "Instructions")!.content;
    const validation = assertSkillImprovement(baseMarkdown, input.markdown);
    const sourceFingerprint = await assertBackgroundSkillSourcesCurrent(storage, input);
    const versionId = `background-version-${hash(`${candidateId}\0${baseId}\0${sourceFingerprint}\0${hash(input.markdown)}`).slice(0, 32)}`;
    const job = (await storage.backgroundLearningJobs.get(input.jobId))!;
    const draft = this.buildDraft(input, {
      candidateId,
      versionId,
      sourceFingerprint,
      frozenBatchFingerprint: hash(canonicalJsonString(input.sources)),
      createdAt: laterThan(base.createdAt, job.frozenAt ?? job.firstQueuedAt),
      runId: job.runId,
      validation,
      title: base.title,
      summary: "Improves a learned skill. The version in use stays until this one is switched on.",
      proposalTitle: `Review skill improvement: ${base.title}`,
      supersedes: { versionId: baseId, reason },
    });
    const canStage = async () =>
      (await findImprovableVersion(storage, { candidateId, workspaceId: input.workspaceId }))?.versionId === baseId;
    if ((await this.readReplay(draft)) === undefined && !(await canStage())) return undefined;
    await writeImmutableBundle(draft.root, draft.bundlePath, draft.files);
    const revision = await storage.runImmediateTransaction(async () => {
      if ((await assertBackgroundSkillSourcesCurrent(storage, input)) !== sourceFingerprint)
        throw new ConflictError({ message: "Background workflow evidence changed while staging." });
      const replayed = await this.readReplay(draft);
      if (replayed !== undefined) return replayed;
      if (!(await canStage())) return undefined;
      const { revision: current } = await storage.skillAggregateRevisions.ensure("candidate_skill", candidateId);
      await storage.candidateSkillVersions.upsert(draft.candidate);
      await storage.capabilityProposals.upsert(draft.proposal);
      return (await storage.skillAggregateRevisions.advanceExpectedRevision("candidate_skill", candidateId, current))
        .revision;
    });
    return revision === undefined ? undefined : draftOutcome(draft, revision);
  }

  private root(): string {
    return path.resolve(this.deps.rootDir, this.deps.candidateRoot);
  }

  /** The skill's revision when this exact draft is already stored. */
  private async readReplay({ candidate, proposal }: StagedDraft): Promise<number | undefined> {
    const { storage } = this.deps;
    const replay = await storage.candidateSkillVersions.find(candidate.versionId);
    if (!replay) return undefined;
    const revision = await storage.skillAggregateRevisions.get("candidate_skill", candidate.candidateId);
    if (
      replay.instructionArtifact.sha256 !== candidate.instructionArtifact.sha256 ||
      replay.sourceFingerprint !== candidate.sourceFingerprint ||
      !revision ||
      !(await storage.capabilityProposals.find(proposal.proposalId))
    )
      throw new ConflictError({ message: "Background draft replay does not match its immutable evidence." });
    return revision.revision;
  }

  private buildDraft(input: BackgroundSkillDraftInput, plan: DraftPlan) {
    const { candidateId, versionId, sourceFingerprint, frozenBatchFingerprint, createdAt, validation, supersedes } =
      plan;
    const root = this.root(),
      bundlePath = path.join(root, candidateId, versionId);
    const manifest = {
      manifestVersion: 1,
      candidateId,
      versionId,
      sourceKind: "background_workflow",
      lineageStatus: "governed",
      workspaceId: input.workspaceId,
      sourceSessionId: input.sessionId,
      learningJobId: input.jobId,
      learningReviewSources: input.sources,
      frozenBatchFingerprint,
      sourceFingerprint,
      createdByActorId: "system:background-learning",
      instructionAuthority: "model",
      requestAuthority: "system_proposal_only",
      createdAt,
      ...(supersedes ? { supersedesVersionId: supersedes.versionId, improvementReason: supersedes.reason } : {}),
    };
    const proof = {
      validation,
      sourceFingerprint,
      instructionSha256: hash(input.markdown),
      evaluation: "structure_and_safety_passed",
      behavioralValidation: "not_run",
      callable: false,
      activationPerformed: false,
    };
    const files = {
      "manifest.json": JSON.stringify(manifest, null, 2),
      "SKILL.md": input.markdown,
      "proof.json": JSON.stringify(proof, null, 2),
    };
    const artifact = (filename: keyof typeof files, mimeType: string): CapabilityArtifactRecord => ({
      artifactId: `${versionId}-${filename}`,
      relPath: path.relative(this.deps.rootDir, path.join(bundlePath, filename)).replaceAll("\\", "/"),
      sha256: hash(files[filename]),
      bytes: Buffer.byteLength(files[filename]),
      mimeType,
      createdAt,
    });
    const candidate: CandidateSkillVersionRecord = {
      candidateId,
      versionId,
      sourceKind: "background_workflow",
      lineageStatus: "governed",
      workspaceId: input.workspaceId,
      sourceFingerprint,
      createdByActorId: "system:background-learning",
      originatingRunId: plan.runId,
      ...(supersedes ? { supersedesVersionId: supersedes.versionId } : {}),
      title: plan.title,
      summary: plan.summary,
      bundleRoot: path.relative(this.deps.rootDir, bundlePath).replaceAll("\\", "/"),
      lifecycleState: "candidate",
      manifestArtifact: artifact("manifest.json", "application/json"),
      instructionArtifact: artifact("SKILL.md", "text/markdown"),
      proofArtifact: artifact("proof.json", "application/json"),
      createdAt,
      updatedAt: createdAt,
    };
    const proposal: CapabilityProposalRecord = {
      proposalId: `background-proposal-${hash(versionId).slice(0, 32)}`,
      proposalKind: "skill",
      status: "proposed",
      title: plan.proposalTitle,
      summary: plan.summary,
      candidateId,
      activationTargetId: candidateId,
      payload: { ...manifest, ...proof, versionId },
      createdAt,
      updatedAt: createdAt,
    };
    return { root, bundlePath, files, candidate, proposal };
  }
}

interface StagedDraft {
  candidate: CandidateSkillVersionRecord;
  proposal: CapabilityProposalRecord;
}

/** The newest version of a skill is found by its time, so an improvement is never dated before what it improves. */
function laterThan(base: string, time: string): string {
  return Date.parse(time) > Date.parse(base) ? time : new Date(Date.parse(base) + 1).toISOString();
}

function draftOutcome({ candidate, proposal }: StagedDraft, revision: number) {
  return {
    candidateId: candidate.candidateId,
    versionId: candidate.versionId,
    proposalId: proposal.proposalId,
    revision,
    activationPerformed: false as const,
    evaluation: "structure_and_safety_passed" as const,
    behavioralValidation: "not_run" as const,
  };
}

export async function assertBackgroundSkillSourcesCurrent(
  storage: SourceStorage,
  input: Pick<BackgroundSkillDraftInput, "jobId" | "workspaceId" | "sessionId" | "sources">,
): Promise<string> {
  const job = await storage.backgroundLearningJobs.get(input.jobId);
  if (!job?.frozenAt) throw new ConflictError({ message: "Background skill sources must be frozen before review." });
  if (
    !job ||
    job.kind !== "review" ||
    job.workspaceId !== input.workspaceId ||
    job.sessionId !== input.sessionId ||
    !job.destinations?.includes("skill") ||
    !input.sources.length ||
    input.sources.length > 50
  )
    throw new ConflictError({ message: "Background skill source scope changed." });
  const evidence: unknown[] = [];
  const positions = input.sources.map((source) =>
    job.sources.findIndex((item) => canonicalJsonString(item) === canonicalJsonString(source)),
  );
  if (positions.some((position, index) => position < 0 || (index > 0 && position !== positions[index - 1]! + 1)))
    throw new ConflictError({ message: "Background skill requires the canonical frozen source order." });
  for (const source of input.sources) {
    if (!job.sources.some((item) => canonicalJsonString(item) === canonicalJsonString(source)))
      throw new ConflictError({ message: "Background skill source is outside the frozen review." });
    const { sourceHash, ...identity } = source,
      current = await storage.backgroundLearningJobs.readEligibleSource(identity);
    const trace = await storage.chatTurnTraces.get(source.sourceTurnId);
    if (
      current?.source.sourceHash !== sourceHash ||
      trace.sessionId !== input.sessionId ||
      trace.status !== "completed" ||
      trace.completion?.status !== "complete" ||
      !(Number(trace.completion.providerCallCount) > 0) ||
      trace.failure ||
      trace.completion.failedFileMutations?.length
    )
      throw new ConflictError({ message: "Background skill requires current successful source work." });
    const tools = await storage.chatToolRuns.readCompleteByTurn(source.sourceTurnId, 100);
    if (
      !tools ||
      tools.some(
        (tool) =>
          tool.sessionId !== input.sessionId ||
          tool.status !== "executed" ||
          !tool.finishedAt ||
          tool.error ||
          tool.effectDisposition === "unknown" ||
          !["none", "concrete"].includes(tool.effectOutcomeKind ?? ""),
      )
    )
      throw new ConflictError({ message: "Background skill requires settled tool evidence." });
    evidence.push({
      source,
      completion: trace.completion,
      tools: tools.map((tool) => ({
        id: tool.toolRunId,
        resultHash: hash(canonicalJsonString(tool.result ?? null)),
        effectHash: hash(canonicalJsonString(tool.effectEvidence ?? null)),
        finishedAt: tool.finishedAt,
      })),
    });
  }
  return hash(canonicalJsonString(evidence));
}
