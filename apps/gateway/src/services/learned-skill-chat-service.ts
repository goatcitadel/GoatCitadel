import path from "node:path";
import {
  NotFoundError,
  type ApprovalResolveInput,
  type CandidateSkillVersionRecord,
  type ChatLearnedSkill,
  type ChatLearnedSkillChange,
  type ChatLearnedSkillSectionChange,
  type ChatLearnedSkillsResponse,
} from "@goatcitadel/contracts";
import { parseSkillMarkdown } from "@goatcitadel/skills";
import type { AsyncStorage } from "@goatcitadel/storage";
import { readCandidateSkillArtifacts } from "./candidate-skill-artifact-review.js";
import type { CapabilitySystemService } from "./capability-system-service.js";
import { draftSourcesAreCurrent } from "./learned-skill-assessment.js";
import type { LearnedSkillAutoActivationService } from "./learned-skill-auto-activation-service.js";
import {
  LEARNED_SKILL_ARCHIVED_COPY,
  LEARNED_SKILL_ASK_COPY,
  LEARNED_SKILL_CANNOT_SWITCH_ON_COPY,
  LEARNED_CORRECTION_SWITCHED_ON_COPY,
  LEARNED_SKILL_SWITCHED_ON_COPY,
  LEARNED_SKILL_SYSTEM_OFF_COPY,
  type LearnedSkillAskReason,
} from "./learned-skill-copy.js";
import { describeSkillChanges } from "./learned-skill-improvement.js";
import {
  findSwitchOn,
  isRepeatedRequest,
  isSwitchedOn,
  LEARNED_SKILL_ACTOR_ID,
  listCandidateSwitches,
  wasSwitchedOnAutomatically,
} from "./learned-skill-lifecycle.js";
import { isLegacyLearnedSkillMarkdown } from "./learned-skill-text.js";

const WORKSPACE_SCAN_LIMIT = 200;
const MAX_SHOWN = 20;
const MAX_REMEMBERED_SOURCES = 1_000;

export interface LearnedSkillChatDeps {
  storage: Pick<
    AsyncStorage,
    | "approvals"
    | "backgroundLearningJobs"
    | "candidateSkillVersions"
    | "chatSessionMeta"
    | "chatToolRuns"
    | "chatTurnTraces"
    | "governedLifecycleEvents"
    | "sessions"
    | "skillAggregateRevisions"
    | "skillLearningEvidence"
  >;
  rootDir: string;
  candidateRoot: string;
  capabilities: Pick<CapabilitySystemService, "promoteCandidate" | "revokeCandidate" | "rollbackCandidate">;
  activation: Pick<LearnedSkillAutoActivationService, "whyOff">;
  resolveApproval(approvalId: string, input: ApprovalResolveInput): Promise<unknown>;
  deploymentProfile(): string | undefined;
  onError(candidateId: string, error: unknown): void;
}

export interface LearnedSkillChangeInput {
  sessionId: string;
  workspaceId?: string;
  candidateId: string;
  versionId: string;
  expectedRevision: number;
  actorId: string;
}

interface LearnedSkillSource {
  sessionId: string;
  turnId: string;
  instructions: string;
  improvement?: { reason: string; changes: ChatLearnedSkillSectionChange[] };
}

/** The checks passed; the panel itself says that Chat waits for the operator. */
const WAITS_FOR_OPERATOR: ReadonlySet<LearnedSkillAskReason> = new Set(["yours_in_use", "undone_before", "not_in_use"]);

/** The skills a chat taught, and the operator's Undo and Switch on for them. */
export class LearnedSkillChatService {
  /** A version's files never change, so each is read once. Null: nothing to show. */
  private readonly sources = new Map<string, LearnedSkillSource | null>();

  public constructor(private readonly deps: LearnedSkillChatDeps) {}

  public async list(sessionId: string, workspaceId?: string): Promise<ChatLearnedSkillsResponse> {
    const items: ChatLearnedSkill[] = [];
    for (const { version, source } of await this.learnedIn(sessionId, workspaceId)) {
      if (items.length >= MAX_SHOWN) break;
      const { candidateId, versionId, title: name } = version;
      const { revision } = await this.deps.storage.skillAggregateRevisions.ensure("candidate_skill", candidateId);
      const { turnId, instructions, improvement } = source;
      items.push({
        candidateId,
        versionId,
        revision,
        turnId,
        name,
        instructions,
        ...(improvement ? { improvement: { changes: improvement.changes } } : {}),
        ...(await this.describe(version, improvement?.reason)),
      });
    }
    return { items };
  }

  /** Asks for the lifecycle approval an operator would give, and gives it: the click is the decision. */
  public async change(input: LearnedSkillChangeInput, on: boolean): Promise<ChatLearnedSkillChange> {
    const { candidateId, versionId } = input;
    const learned = await this.learnedIn(input.sessionId, input.workspaceId);
    if (!learned.some(({ version }) => version.versionId === versionId && version.candidateId === candidateId))
      throw new NotFoundError({ entity: "Learned skill", id: candidateId });
    if (await this.isAlready(versionId, on)) return { status: "done" };
    const approval = await this.request(input, on, on ? undefined : await this.versionToRestore(versionId));
    if (!approval) return { status: "done" };
    if (this.deps.deploymentProfile() === "remote_hardened")
      return { status: "waiting", approvalId: approval.approvalId };
    try {
      await this.deps.resolveApproval(approval.approvalId, {
        decision: "approve",
        resolvedBy: input.actorId,
        resolutionNote: on ? "Switched on in the chat it came from." : "Undone in the chat it came from.",
      });
    } catch (error) {
      // A second click shares the approval the first one is giving.
      if (await this.isAlready(versionId, on)) return { status: "done" };
      throw error;
    }
    if (await this.isAlready(versionId, on)) return { status: "done" };
    throw new Error(`Learned skill ${candidateId} was approved but did not change.`);
  }

  /** Undoing an improvement puts the version it replaced back, instead of leaving the skill off. */
  private async versionToRestore(versionId: string): Promise<string | undefined> {
    const { candidateSkillVersions } = this.deps.storage;
    const { supersedesVersionId } = await candidateSkillVersions.get(versionId);
    const base = supersedesVersionId ? await candidateSkillVersions.find(supersedesVersionId) : undefined;
    return base?.lifecycleState === "deprecated" ? base.versionId : undefined;
  }

  private async request(input: LearnedSkillChangeInput, on: boolean, restore?: string) {
    const { candidateId, versionId, expectedRevision, actorId } = input;
    const { capabilities, storage } = this.deps;
    const ask = async (revision: number) =>
      (on
        ? await capabilities.promoteCandidate(candidateId, revision, versionId, actorId)
        : restore
          ? await capabilities.rollbackCandidate(candidateId, restore, revision, actorId)
          : await capabilities.revokeCandidate(candidateId, revision, versionId, actorId)
      ).pendingApproval;
    const approval = await ask(expectedRevision).catch((error: unknown) => {
      // Someone else already asked for this exact change, for example an automatic switch-on that was cut short.
      // Any other conflict, such as a changed file or source, is a real refusal.
      if (isRepeatedRequest(error)) return undefined;
      throw error;
    });
    if (approval === null || approval?.status === "pending" || (await this.isAlready(versionId, on))) return approval;
    // The same request always means the same approval, even one that was declined. This click is a new decision.
    const next = await storage.skillAggregateRevisions.advanceExpectedRevision(
      "candidate_skill",
      candidateId,
      expectedRevision,
    );
    return ask(next.revision);
  }

  private async isAlready(versionId: string, on: boolean): Promise<boolean> {
    const version = await this.deps.storage.candidateSkillVersions.get(versionId);
    return on ? isSwitchedOn(version) : version.lifecycleState === "revoked" || (await this.wasRestored(version));
  }

  /** This improvement was in use, and the version before it is back. */
  private async wasRestored(version: CandidateSkillVersionRecord): Promise<boolean> {
    const { storage } = this.deps;
    if (version.lifecycleState !== "deprecated" || !(await this.baseInUse(version))) return false;
    const { candidateId, supersedesVersionId } = version;
    const back = await findSwitchOn(storage, { candidateId, versionId: supersedesVersionId! });
    return back?.operation === "candidate_rolled_back" && (await findSwitchOn(storage, version)) !== undefined;
  }

  private async baseInUse({ supersedesVersionId }: CandidateSkillVersionRecord): Promise<boolean> {
    if (!supersedesVersionId) return false;
    const base = await this.deps.storage.candidateSkillVersions.find(supersedesVersionId);
    return base !== undefined && isSwitchedOn(base);
  }

  /** A replaced version has nothing to offer, and neither does an improvement to a version no longer in use. */
  private async hasNotice(version: CandidateSkillVersionRecord): Promise<boolean> {
    if (version.lifecycleState === "deprecated") return this.wasRestored(version);
    return version.lifecycleState !== "candidate" || !version.supersedesVersionId || this.baseInUse(version);
  }

  private async describe(
    version: CandidateSkillVersionRecord,
    improvementReason?: string,
  ): Promise<Pick<ChatLearnedSkill, "state" | "reason" | "canSwitchOn">> {
    if (version.lifecycleState === "deprecated") return { state: "restored" };
    if (isSwitchedOn(version)) {
      const automatic = await wasSwitchedOnAutomatically(this.deps.storage, version);
      const state = automatic ? "switched_on_automatically" : "switched_on";
      if (improvementReason) return { state, reason: improvementReason };
      if (!automatic) return { state };
      const fromDraft = version.sourceKind === "background_workflow";
      return { state, reason: fromDraft ? LEARNED_SKILL_SWITCHED_ON_COPY : LEARNED_CORRECTION_SWITCHED_ON_COPY };
    }
    if (version.lifecycleState === "revoked") {
      const switches = await listCandidateSwitches(this.deps.storage, version.candidateId);
      const off = switches.find((event) => event.operation !== "candidate_promoted");
      if (off?.operation === "system_revoked") return { state: "off", reason: LEARNED_SKILL_SYSTEM_OFF_COPY };
      return off?.actorId === LEARNED_SKILL_ACTOR_ID
        ? { state: "archived", reason: LEARNED_SKILL_ARCHIVED_COPY }
        : { state: "undone" };
    }
    if (!(await draftSourcesAreCurrent(this.deps, version)))
      return { state: "off", reason: LEARNED_SKILL_CANNOT_SWITCH_ON_COPY, canSwitchOn: false };
    const reason = await this.deps.activation.whyOff(version);
    return {
      state: "off",
      ...(reason && !WAITS_FOR_OPERATOR.has(reason) ? { reason: LEARNED_SKILL_ASK_COPY[reason] } : {}),
    };
  }

  private async learnedIn(sessionId: string, workspaceId?: string) {
    const [meta, session] = await Promise.all([
      this.deps.storage.chatSessionMeta.get(sessionId),
      this.deps.storage.sessions.getBySessionId(sessionId),
    ]);
    if (meta?.lifecycleStatus !== "active" || (workspaceId !== undefined && workspaceId !== meta.workspaceId))
      throw new NotFoundError({ entity: "Chat", id: sessionId });
    // Channel and system conversations never teach skills.
    if (meta.origin !== "operator" || session.kind !== "dm") return [];
    const versions = await this.deps.storage.candidateSkillVersions.listLearned(meta.workspaceId, WORKSPACE_SCAN_LIMIT);
    const learned: Array<{ version: CandidateSkillVersionRecord; source: LearnedSkillSource }> = [];
    for (const version of versions) {
      if (version.lifecycleState === "deprecated" && !version.supersedesVersionId) continue;
      const source = await this.readSource(version);
      if (source?.sessionId === sessionId && (await this.hasNotice(version))) learned.push({ version, source });
    }
    return learned;
  }

  private async readSource(version: CandidateSkillVersionRecord): Promise<LearnedSkillSource | null> {
    const known = this.sources.get(version.versionId);
    if (known !== undefined) return known;
    let source: LearnedSkillSource | null;
    try {
      source = await this.loadSource(version);
    } catch (error) {
      // One damaged bundle must not hide the chat's other skills. Chat doesn't use it either.
      this.deps.onError(version.candidateId, error);
      return null;
    }
    if (this.sources.size >= MAX_REMEMBERED_SOURCES) this.sources.clear();
    this.sources.set(version.versionId, source);
    return source;
  }

  private async loadSource(version: CandidateSkillVersionRecord): Promise<LearnedSkillSource | null> {
    const { rootDir, candidateRoot, storage } = this.deps;
    const readFiles = async (of: CandidateSkillVersionRecord) => {
      const files = await readCandidateSkillArtifacts(rootDir, path.resolve(rootDir, candidateRoot), of, 0);
      return (label: string) => files.artifacts.find((item) => item.label === label)?.content ?? "";
    };
    const text = await readFiles(version);
    const markdown = text("Instructions");
    // Text staged before learned skills could be switched on never loads, so there is nothing to offer.
    if (isLegacyLearnedSkillMarkdown(markdown)) return null;
    const instructions = parseSkillMarkdown(markdown).body.trim();
    if (version.sourceKind === "background_workflow") {
      const manifest = JSON.parse(text("Provenance")) as {
        sourceSessionId?: string;
        learningReviewSources?: Array<{ sourceTurnId?: string }>;
        improvementReason?: string;
      };
      const turnId = manifest.learningReviewSources?.at(-1)?.sourceTurnId;
      if (!manifest.sourceSessionId || !turnId) return null;
      const source = { sessionId: manifest.sourceSessionId, turnId, instructions };
      if (!version.supersedesVersionId || !manifest.improvementReason) return source;
      const base = await readFiles(await storage.candidateSkillVersions.get(version.supersedesVersionId));
      const changes = describeSkillChanges(base("Instructions"), markdown);
      return { ...source, improvement: { reason: manifest.improvementReason, changes } };
    }
    const { evidenceId } = JSON.parse(text("Validation evidence")) as { evidenceId?: string };
    const evidence = evidenceId ? await storage.skillLearningEvidence.find(evidenceId) : undefined;
    return evidence?.sourceSessionId && evidence.sourceTurnId
      ? { sessionId: evidence.sourceSessionId, turnId: evidence.sourceTurnId, instructions }
      : null;
  }
}
