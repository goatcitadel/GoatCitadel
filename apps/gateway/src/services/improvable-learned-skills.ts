import path from "node:path";
import type { CandidateSkillVersionRecord, LearningReviewSource } from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import { readCandidateSkillArtifacts } from "./candidate-skill-artifact-review.js";
import { readAdmittedFeatureReferences } from "./chat-learning-skill-manifest.js";
import { candidateRuntimeSkillId, loadApprovedCandidateSkill } from "./candidate-runtime-skills.js";
import { MAX_IMPROVED_SKILL_CHARS, type ImprovableSkill } from "./learned-skill-improvement.js";
import { isLearnedSkill, isSwitchedOn } from "./learned-skill-lifecycle.js";

const MAX_SKILLS = 2;
const WORKSPACE_SCAN_LIMIT = 200;
const VERSION_SCAN_LIMIT = 500;
const TOOL_RUN_LIMIT = 100;
const WAITING_MS = 30 * 24 * 60 * 60 * 1_000;

type VersionStorage = Pick<AsyncStorage, "approvals" | "candidateSkillVersions">;
export interface ImprovableSkillDeps {
  storage: VersionStorage &
    Pick<
      AsyncStorage,
      "chatToolRuns" | "chatTurnCapabilityProfiles" | "chatTurnTraces" | "durableRuns" | "sessionMutationAdmissions"
    >;
  rootDir: string;
  candidateRoot: string;
  onError(ref: string, error: unknown): void;
}

/**
 * The learned skills these turns used and a review may improve, newest use first. Never throws: a skill that can't be
 * read is left alone, and the review goes on without it.
 */
export async function readImprovableSkills(
  deps: ImprovableSkillDeps,
  input: { workspaceId: string; sources: readonly LearningReviewSource[] },
): Promise<ImprovableSkill[]> {
  const { workspaceId, sources } = input;
  const skills: ImprovableSkill[] = [];
  try {
    const used = await readUsedSkillIds(deps.storage, sources);
    if (used.length === 0) return [];
    const inUse = await deps.storage.candidateSkillVersions.listApprovedInstructions(workspaceId, WORKSPACE_SCAN_LIMIT);
    const byId = new Map(inUse.map((version) => [candidateRuntimeSkillId(version.candidateId), version.candidateId]));
    let left = MAX_IMPROVED_SKILL_CHARS;
    for (const candidateId of used.flatMap((skillId) => byId.get(skillId) ?? [])) {
      if (skills.length >= MAX_SKILLS) break;
      const skill = await readSkill(deps, { candidateId, workspaceId });
      if (!skill || skill.markdown.length > left) continue;
      left -= skill.markdown.length;
      skills.push(skill);
    }
  } catch (error) {
    deps.onError(workspaceId, error);
  }
  return skills;
}

/**
 * The version in use, when it was learned from chats and nothing about it waits for the operator: neither an approval
 * nor an earlier improvement.
 */
export async function findImprovableVersion(
  storage: VersionStorage,
  { candidateId, workspaceId }: { candidateId: string; workspaceId: string },
): Promise<CandidateSkillVersionRecord | undefined> {
  const versions = await storage.candidateSkillVersions.listByCandidateId(candidateId, VERSION_SCAN_LIMIT);
  const inUse = versions.find(isSwitchedOn);
  if (!inUse || !isLearnedSkill(inUse) || inUse.workspaceId !== workspaceId) return undefined;
  const since = Date.now() - WAITING_MS;
  const waits = versions.some(
    (version) =>
      version.lifecycleState === "candidate" &&
      version.supersedesVersionId === inUse.versionId &&
      Date.parse(version.createdAt) >= since,
  );
  if (waits) return undefined;
  const { pending } = await storage.approvals.getCandidateLifecycleDecisions(candidateId, workspaceId);
  return pending ? undefined : inUse;
}

async function readSkill(
  deps: ImprovableSkillDeps,
  input: { candidateId: string; workspaceId: string },
): Promise<ImprovableSkill | undefined> {
  try {
    const version = await findImprovableVersion(deps.storage, input);
    if (!version) return undefined;
    const candidateRoot = path.resolve(deps.rootDir, deps.candidateRoot);
    // Refuses a bundle whose files were changed by hand.
    const { rootDir } = deps;
    if (!(await loadApprovedCandidateSkill({ rootDir, candidateRoot, version, workspaceId: input.workspaceId })))
      return undefined;
    const files = await readCandidateSkillArtifacts(rootDir, candidateRoot, version, 0);
    const markdown = files.artifacts.find((item) => item.label === "Instructions")?.content;
    return markdown ? { candidateId: version.candidateId, versionId: version.versionId, markdown } : undefined;
  } catch (error) {
    deps.onError(input.candidateId, error);
    return undefined;
  }
}

/** Skills whose instructions a turn loaded, and ones the model opened itself. */
async function readUsedSkillIds(
  storage: ImprovableSkillDeps["storage"],
  sources: readonly LearningReviewSource[],
): Promise<string[]> {
  const used = new Set<string>();
  for (const { sourceTurnId } of [...sources].reverse()) {
    // An ordinary turn keeps this with its accepted message; only some turns have a profile of their own.
    const admitted = await readAdmittedFeatureReferences(storage, sourceTurnId);
    const profile = await storage.chatTurnCapabilityProfiles.findByTurn(sourceTurnId);
    for (const { skillId } of [
      ...(admitted?.references.selectedSkills?.activatedSkills ?? []),
      ...(profile?.selection.activatedSkills ?? []),
    ])
      used.add(skillId);
    const runs = await storage.chatToolRuns.readCompleteByTurn(sourceTurnId, TOOL_RUN_LIMIT);
    for (const { toolName, status, args } of runs ?? [])
      if (toolName === "skills.read" && status === "executed" && typeof args?.skillId === "string")
        used.add(args.skillId);
  }
  return [...used];
}
