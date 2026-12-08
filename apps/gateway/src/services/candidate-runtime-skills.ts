import path from "node:path";
import { createHash } from "node:crypto";
import {
  ConflictError,
  type CandidateSkillVersionRecord,
  type LoadedSkill,
  type SkillLifecycleRecord,
} from "@goatcitadel/contracts";
import { parseSkillMarkdown, resolveSkillNameViolation } from "@goatcitadel/skills";
import { readCandidateSkillArtifacts } from "./candidate-skill-artifact-review.js";
import { isLearnedSkill, LEARNED_AUTOMATICALLY_TRUST_LABEL } from "./learned-skill-lifecycle.js";
import { isLegacyLearnedSkillMarkdown } from "./learned-skill-text.js";
import { captureSkillContentIntegrity } from "./skill-content-integrity.js";

const INSTRUCTION_SOURCE_KINDS: readonly CandidateSkillVersionRecord["sourceKind"][] = [
  "workflow_capture",
  "capability_pack",
  "background_workflow",
  "learned_correction",
  "history_workshop",
];

const candidateSuffix = (candidateId: string) => createHash("sha256").update(candidateId).digest("hex").slice(0, 12);

/** The id an approved candidate's skill has in the catalog, where its uses are counted. */
export const candidateRuntimeSkillId = (candidateId: string) => `extra:reviewed-${candidateSuffix(candidateId)}`;

/** Project only reviewed instruction bundles; never execute a candidate program. */
export async function loadApprovedCandidateSkill(input: {
  rootDir: string;
  candidateRoot: string;
  version: CandidateSkillVersionRecord;
  switchedOnAutomatically?: boolean;
  workspaceId: string;
}): Promise<{ skill: LoadedSkill; lifecycle: SkillLifecycleRecord } | undefined> {
  const { version } = input;
  if (
    version.workspaceId !== input.workspaceId ||
    version.lineageStatus !== "governed" ||
    !INSTRUCTION_SOURCE_KINDS.includes(version.sourceKind) ||
    !["approved", "trusted"].includes(version.lifecycleState) ||
    version.programArtifact ||
    version.schemaArtifact
  )
    return undefined;
  const reviewed = await readCandidateSkillArtifacts(input.rootDir, input.candidateRoot, version, 0);
  const markdown = reviewed.artifacts.find((item) => item.label === "Instructions")!.content;
  if (isLegacyLearnedSkillMarkdown(markdown)) return undefined;
  const parsed = parseSkillMarkdown(markdown);
  if (resolveSkillNameViolation(parsed.frontmatter.name))
    throw new ConflictError({ message: "Approved skill has an invalid name." });
  const dir = path.resolve(input.rootDir, version.bundleRoot);
  const integrity = await captureSkillContentIntegrity(dir);
  const expected = [version.manifestArtifact, version.instructionArtifact, version.proofArtifact];
  if (
    integrity.files.length !== expected.length ||
    integrity.files.some(
      (file) =>
        !expected.some(
          (artifact) =>
            path.resolve(dir, file.path) === path.resolve(input.rootDir, artifact.relPath) &&
            file.sha256 === artifact.sha256 &&
            file.bytes === artifact.bytes,
        ),
    )
  ) {
    throw new ConflictError({ message: "Approved skill bundle changed after artifact review." });
  }
  const suffix = candidateSuffix(version.candidateId);
  const skillId = candidateRuntimeSkillId(version.candidateId);
  return {
    skill: {
      skillId,
      name: `${parsed.frontmatter.name}-${suffix}`,
      // The skill list given to the model shows this; without it the list shows the start of the instructions.
      description: parsed.frontmatter.description,
      source: "extra",
      dir,
      tags: parsed.frontmatter.metadata?.tags ?? [],
      declaredTools: parsed.frontmatter.metadata?.tools ?? [],
      requires: parsed.frontmatter.metadata?.requires ?? [],
      // Keep the reviewed human name routable while the catalog name retains its
      // collision-resistant suffix. This remains downstream of workspace/trust checks.
      keywords: [
        ...new Set([
          parsed.frontmatter.name,
          ...learnedTopicKeywords(version),
          ...(parsed.frontmatter.metadata?.keywords ?? []),
        ]),
      ],
      instructionBody: parsed.body,
      mtime: version.updatedAt,
    },
    lifecycle: {
      skillId,
      category: "self_generated",
      lifecycleState: version.lifecycleState,
      trustLabel: input.switchedOnAutomatically ? LEARNED_AUTOMATICALLY_TRUST_LABEL : "Operator approved",
      reviewWarning: input.switchedOnAutomatically
        ? "It passed the safety checks. It hasn't been tested on new tasks."
        : "Instruction reuse is approved; behavioral validation is recorded separately.",
      provenance: {
        source: version.sourceKind,
        sourceRef: `candidate:${version.candidateId}:${version.versionId}`,
        contentIntegrity: {
          manifestVersion: integrity.manifestVersion,
          treeSha256: integrity.treeSha256,
          fileCount: integrity.fileCount,
          totalBytes: integrity.totalBytes,
          verified: true,
        },
      },
      createdAt: version.createdAt,
      updatedAt: version.updatedAt,
    },
  };
}

/** People write "weekly report", not "weekly-report". One word alone is too common to match on. */
function learnedTopicKeywords(version: CandidateSkillVersionRecord): string[] {
  if (!isLearnedSkill(version)) return [];
  const topic = version.title
    .toLowerCase()
    .replace(/[-_\s]+/gu, " ")
    .trim();
  return topic.includes(" ") ? [topic] : [];
}
