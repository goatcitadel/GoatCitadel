import { createHash } from "node:crypto";
import path from "node:path";
import {
  ConflictError,
  SKILL_PERMISSION_ENVELOPE_VERSION,
  type CandidateSkillVersionRecord,
  type LearnedSkillAssessment,
  type LearnedSkillOrigin,
  type LearningReviewSource,
  type SkillPermissionEnvelopeV1,
} from "@goatcitadel/contracts";
import { parseSkillMarkdown } from "@goatcitadel/skills";
import type { AsyncStorage } from "@goatcitadel/storage";
import {
  assertBackgroundSkillSourcesUnchanged,
  type BackgroundSkillEvidenceStorage,
} from "./background-skill-candidate-evidence.js";
import { readCandidateSkillArtifacts } from "./candidate-skill-artifact-review.js";
import {
  listLearnedSkillChatTurns,
  readLearnedSkillChatProvenance,
  type LearnedSkillChatProvenance,
  type LearnedSkillChatStorage,
} from "./learned-skill-chat-provenance.js";
import { isLegacyLearnedSkillMarkdown } from "./learned-skill-text.js";
import { isBundledSkillName } from "./plugin-skill-name-rules.js";
import { collectSkillFindings, summarizeSkillFindings } from "./skill-content-scan.js";

export interface LearnedSkillAssessmentDeps {
  storage: LearnedSkillChatStorage &
    BackgroundSkillEvidenceStorage &
    Pick<AsyncStorage, "candidateSkillEvidenceLinks" | "skillLearningEvidence">;
  rootDir: string;
  candidateRoot: string;
}

export interface LearnedSkillFacts {
  assessment: LearnedSkillAssessment;
  envelope: SkillPermissionEnvelopeV1;
  origin: LearnedSkillOrigin;
  /** The chat that completed the skill, where its notice belongs. */
  sessionId: string;
  sourceTurnIds: string[];
}

type SourceFacts = Pick<LearnedSkillFacts, "origin" | "sessionId" | "sourceTurnIds"> & {
  sourcesCurrent: boolean;
  chat: LearnedSkillChatProvenance;
};
type LearningEvidence = NonNullable<Awaited<ReturnType<AsyncStorage["skillLearningEvidence"]["find"]>>>;

const SKILL_FILE = "SKILL.md";
const MAX_CORRECTION_CHATS = 50;
const PLAIN_FRONTMATTER_KEYS: ReadonlySet<string> = new Set(["name", "description", "metadata"]);
/** `tools` and `requires` are read on their own; the rest would change what the skill does or when it is used. */
const READ_METADATA_KEYS: ReadonlySet<string> = new Set(["version", "tags", "tools", "requires"]);

/**
 * Reads the facts the auto-activation floor needs from stored records and the candidate's hashed files. Sources that
 * changed are a fact to report; a file that no longer matches its hash, or a failed read, is an error.
 */
export async function assessLearnedSkill(
  deps: LearnedSkillAssessmentDeps,
  version: CandidateSkillVersionRecord,
): Promise<LearnedSkillFacts> {
  const readSources =
    version.sourceKind === "background_workflow"
      ? readDraftSources
      : version.sourceKind === "learned_correction" || version.sourceKind === "history_workshop"
        ? readCorrectionSources
        : undefined;
  if (!readSources) throw new ConflictError({ message: "This candidate is not a learned skill." });
  const files = await readCandidateSkillArtifacts(
    deps.rootDir,
    path.resolve(deps.rootDir, deps.candidateRoot),
    version,
    0,
  );
  const text = (label: string) => files.artifacts.find((item) => item.label === label)?.content ?? "";
  const markdown = text("Instructions");
  const { frontmatter } = parseSkillMarkdown(markdown);
  const findings = collectSkillFindings([{ path: SKILL_FILE, bytes: Buffer.from(markdown, "utf8") }]);
  const { origin, sessionId, sourceTurnIds, sourcesCurrent, chat } = await readSources(
    deps,
    version,
    parseRecord(text("Provenance")),
    parseRecord(text("Validation evidence")),
  );
  return {
    assessment: {
      ...chat,
      // Text staged before learned skills could be switched on tells the model not to use it.
      sourcesCurrent: sourcesCurrent && !isLegacyLearnedSkillMarkdown(markdown),
      scanVerdict: summarizeSkillFindings(findings, "untrusted").verdict,
      shadowsBundledName: isBundledSkillName(frontmatter.name),
    },
    envelope: {
      version: SKILL_PERMISSION_ENVELOPE_VERSION,
      toolIds: frontmatter.metadata?.tools ?? [],
      environmentVariableNames: [],
      networkOrigins: findings.filter((finding) => finding.code === "network_use").map((finding) => finding.path),
      filesystem: { readScopes: [], writeScopes: [] },
      scripts: [],
      dependencies: {
        packages: [],
        nativeRequirements: [
          ...(frontmatter.metadata?.requires ?? []),
          ...Object.keys(frontmatter).filter((key) => !PLAIN_FRONTMATTER_KEYS.has(key)),
          ...Object.keys(frontmatter.metadata ?? {})
            .filter((key) => !READ_METADATA_KEYS.has(key))
            .map((key) => `metadata.${key}`),
        ],
      },
    },
    origin,
    sessionId,
    sourceTurnIds,
  };
}

async function readDraftSources(
  deps: LearnedSkillAssessmentDeps,
  version: CandidateSkillVersionRecord,
  manifest: Record<string, unknown>,
): Promise<SourceFacts> {
  const sessionId = manifest.sourceSessionId;
  const sources = manifest.learningReviewSources;
  if (typeof sessionId !== "string" || !Array.isArray(sources) || sources.length === 0 || !version.workspaceId)
    throw new ConflictError({ message: "Background workflow manifest changed." });
  const sourceTurnIds = (sources as LearningReviewSource[]).map((source) => source.sourceTurnId);
  return {
    origin: { kind: "background_workflow" },
    sessionId,
    sourceTurnIds,
    sourcesCurrent: await draftSourcesAreCurrent(deps, version),
    chat: await readLearningSourceChat(deps.storage, { workspaceId: version.workspaceId, sessionId, sourceTurnIds }),
  };
}

/**
 * What reached the conversation behind every source turn. The last turn usually covers the others, but not one that was retried or
 * edited: that turn is on another branch, and the lesson was written from its answer all the same.
 */
export async function readLearningSourceChat(
  storage: LearnedSkillChatStorage,
  input: { workspaceId: string; sessionId: string; sourceTurnIds: string[] },
): Promise<LearnedSkillChatProvenance> {
  const { sessionId, workspaceId, sourceTurnIds } = input;
  const chats: LearnedSkillChatProvenance[] = [];
  const covered = new Set<string>();
  for (const turnId of [...sourceTurnIds].reverse()) {
    if (covered.has(turnId)) continue;
    chats.push(await readLearnedSkillChatProvenance(storage, { workspaceId, sessionId, turnId }));
    for (const trace of await listLearnedSkillChatTurns(storage, { sessionId, turnId })) covered.add(trace.turnId);
  }
  return combineChats(chats);
}

/** Safe only when every chat is, and there is at least one. */
function combineChats(chats: LearnedSkillChatProvenance[]): LearnedSkillChatProvenance {
  return {
    privateOperatorChat: chats.length > 0 && chats.every((chat) => chat.privateOperatorChat),
    unattendedSource: chats.some((chat) => chat.unattendedSource),
    outsideContent: chats.some((chat) => chat.outsideContent),
  };
}

/** False for a background draft that can no longer be approved. */
export async function draftSourcesAreCurrent(
  deps: Parameters<typeof assertBackgroundSkillSourcesUnchanged>[0],
  version: CandidateSkillVersionRecord,
): Promise<boolean> {
  try {
    await assertBackgroundSkillSourcesUnchanged(deps, version);
    return true;
  } catch (error) {
    if (error instanceof ConflictError) return false;
    throw error;
  }
}

async function readCorrectionSources(
  deps: LearnedSkillAssessmentDeps,
  version: CandidateSkillVersionRecord,
  manifest: Record<string, unknown>,
  proof: Record<string, unknown>,
): Promise<SourceFacts> {
  const { storage } = deps;
  const links = await storage.candidateSkillEvidenceLinks.listByVersion(version.versionId, MAX_CORRECTION_CHATS + 1);
  const evidence: LearningEvidence[] = [];
  for (const link of links.slice(0, MAX_CORRECTION_CHATS)) {
    const record = await storage.skillLearningEvidence.find(link.evidenceId);
    if (record) evidence.push(record);
  }
  const completing =
    typeof proof.evidenceId === "string" ? await storage.skillLearningEvidence.find(proof.evidenceId) : undefined;
  if (!completing?.sourceSessionId || !completing.sourceTurnId)
    throw new ConflictError({ message: "The correction behind this skill is unavailable." });
  const allRead = links.length <= MAX_CORRECTION_CHATS && evidence.length === links.length;
  const chat = await readCorrectionChats(storage, evidence);
  return {
    origin: {
      kind: "operator_correction",
      poisoningStatus: evidence.find((item) => item.poisoningStatus !== "clean")?.poisoningStatus ?? "clean",
      operatorAuthored: manifest.correctionOrigin === "authenticated_operator",
    },
    sessionId: completing.sourceSessionId,
    sourceTurnIds: [completing.sourceTurnId],
    sourcesCurrent:
      evidence.some((item) => item.evidenceId === completing.evidenceId) &&
      (await correctionsAreCurrent(storage, version, completing, evidence)),
    chat: { ...chat, outsideContent: chat.outsideContent || !allRead },
  };
}

async function readCorrectionChats(
  storage: LearnedSkillAssessmentDeps["storage"],
  evidence: LearningEvidence[],
): Promise<LearnedSkillChatProvenance> {
  const chats: LearnedSkillChatProvenance[] = [];
  for (const { workspaceId, sourceSessionId: sessionId, sourceTurnId: turnId } of evidence) {
    if (!sessionId || !turnId) return { privateOperatorChat: false, unattendedSource: true, outsideContent: true };
    chats.push(await readLearnedSkillChatProvenance(storage, { workspaceId, sessionId, turnId }));
  }
  return combineChats(chats);
}

async function correctionsAreCurrent(
  storage: LearnedSkillAssessmentDeps["storage"],
  version: CandidateSkillVersionRecord,
  completing: LearningEvidence,
  evidence: LearningEvidence[],
): Promise<boolean> {
  const { workspaceId, targetKey, fingerprint } = completing;
  if (workspaceId !== version.workspaceId || fingerprint !== version.sourceFingerprint) return false;
  const messages = await storage.chatMessages.listByMessageIds(evidence.flatMap((item) => item.sourceMessageId ?? []));
  const unchanged = evidence.every((item) => {
    const message = messages.get(item.sourceMessageId ?? "");
    return (
      item.workspaceId === workspaceId &&
      item.targetKey === targetKey &&
      item.fingerprint === fingerprint &&
      message?.sessionId === item.sourceSessionId &&
      createHash("sha256")
        .update(message?.content ?? "", "utf8")
        .digest("hex") === item.sourceSha256
    );
  });
  // The rule that staged it must still hold: three chats, and no later correction that disagrees.
  return (
    unchanged &&
    (await storage.skillLearningEvidence.summarizeRecurrence({ workspaceId, targetKey, fingerprint }))
      .automaticStagingEligible
  );
}

function parseRecord(json: string): Record<string, unknown> {
  const value: unknown = JSON.parse(json);
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new ConflictError({ message: "Learned skill records are malformed." });
  return value as Record<string, unknown>;
}
