import path from "node:path";
import {
  ConflictError,
  type CandidateSkillVersionRecord,
  type CandidateSkillEvaluationBinding,
  type LearningReviewSource,
  type SkillListItem,
} from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import { parseSkillMarkdown } from "@goatcitadel/skills";
import { readCandidateSkillArtifacts } from "./candidate-skill-artifact-review.js";
import { listCandidateSwitches } from "./learned-skill-lifecycle.js";
import { assertBackgroundSkillSourcesCurrent } from "./background-skill-draft-service.js";
export type BackgroundSkillEvidenceStorage = Pick<
  AsyncStorage,
  | "candidateSkillVersions"
  | "skillAggregateRevisions"
  | "backgroundLearningJobs"
  | "chatTurnTraces"
  | "chatToolRuns"
  | "governedLifecycleEvents"
>;
type EvidenceDeps = { storage: BackgroundSkillEvidenceStorage; rootDir: string; candidateRoot: string };
export async function readBackgroundSkillEvaluationTarget(deps: EvidenceDeps, version: CandidateSkillVersionRecord) {
  if (
    version.sourceKind !== "background_workflow" ||
    version.lineageStatus !== "governed" ||
    !version.workspaceId ||
    !version.sourceFingerprint ||
    version.createdByActorId !== "system:background-learning" ||
    version.programArtifact ||
    version.schemaArtifact
  )
    throw new ConflictError({ message: "Background workflow provenance is unavailable." });
  const revision = await deps.storage.skillAggregateRevisions.get("candidate_skill", version.candidateId);
  if (!revision) throw new ConflictError({ message: "Background workflow revision is unavailable." });
  const review = await readCandidateSkillArtifacts(
    deps.rootDir,
    path.resolve(deps.rootDir, deps.candidateRoot),
    version,
    revision.revision,
  );
  const manifest = JSON.parse(review.artifacts.find((item) => item.label === "Provenance")!.content) as Record<
    string,
    unknown
  >;
  if (
    manifest.candidateId !== version.candidateId ||
    manifest.versionId !== version.versionId ||
    manifest.workspaceId !== version.workspaceId ||
    manifest.sourceFingerprint !== version.sourceFingerprint ||
    manifest.requestAuthority !== "system_proposal_only" ||
    typeof manifest.learningJobId !== "string" ||
    typeof manifest.sourceSessionId !== "string" ||
    !Array.isArray(manifest.learningReviewSources)
  )
    throw new ConflictError({ message: "Background workflow manifest changed." });
  const fingerprint = await assertBackgroundSkillSourcesCurrent(deps.storage, {
    jobId: manifest.learningJobId,
    workspaceId: version.workspaceId,
    sessionId: manifest.sourceSessionId,
    sources: manifest.learningReviewSources as LearningReviewSource[],
  });
  if (fingerprint !== version.sourceFingerprint)
    throw new ConflictError({ message: "Background workflow source evidence changed. Prepare a fresh draft." });
  const markdown = review.artifacts.find((item) => item.label === "Instructions")!.content,
    parsed = parseSkillMarkdown(markdown);
  const binding: CandidateSkillEvaluationBinding = {
    candidateId: version.candidateId,
    versionId: version.versionId,
    revision: revision.revision,
    instructionSha256: version.instructionArtifact.sha256,
    manifestSha256: version.manifestArtifact.sha256,
    sourceFingerprint: version.sourceFingerprint,
  };
  const skill: SkillListItem = {
    skillId: `candidate-version:${version.versionId}`,
    name: parsed.frontmatter.name,
    source: "extra",
    dir: path.resolve(deps.rootDir, version.bundleRoot),
    tags: [],
    declaredTools: [],
    requires: [],
    keywords: [],
    instructionBody: parsed.body,
    mtime: version.updatedAt,
    revision: revision.revision,
    state: "disabled",
    lifecycleState: version.lifecycleState,
    callable: false,
  };
  return { skill, binding };
}
export async function resolveBackgroundSkillEvaluationTarget(deps: EvidenceDeps, skillId: string) {
  if (!skillId.startsWith("candidate-version:")) return undefined;
  const version = await deps.storage.candidateSkillVersions.find(skillId.slice("candidate-version:".length));
  return version ? readBackgroundSkillEvaluationTarget(deps, version) : undefined;
}
/** Approval needs the exact drafted files and the same finished work behind them. It does not need an evaluation. */
export async function assertBackgroundSkillSourcesUnchanged(
  deps: EvidenceDeps,
  version: CandidateSkillVersionRecord,
): Promise<void> {
  if (version.sourceKind !== "background_workflow") return;
  // Switching an approved draft back on reuses the review it already had; its chat may be long gone. The caller still
  // checks every file's hash.
  if (version.lifecycleState === "revoked") {
    const switches = await listCandidateSwitches(deps.storage, version.candidateId);
    if (switches.some((event) => event.operation === "candidate_promoted" && event.sourceId === version.versionId))
      return;
  }
  await readBackgroundSkillEvaluationTarget(deps, version);
}
