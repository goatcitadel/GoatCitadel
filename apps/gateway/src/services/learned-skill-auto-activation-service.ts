import {
  canAutoActivateLearnedSkill,
  type ApprovalResolveInput,
  type CandidateSkillVersionRecord,
} from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import type { CapabilitySystemService } from "./capability-system-service.js";
import type {
  LearnedSkillActivation,
  LearnedSkillAskReason,
  LearnedSkillImprovementAskReason,
} from "./learned-skill-copy.js";
import { candidateRuntimeSkillId } from "./candidate-runtime-skills.js";
import {
  findSwitchOn,
  isLearnedSkill,
  isRepeatedRequest,
  isSwitchedOn,
  LEARNED_SKILL_ACTOR_ID,
  listCandidateSwitches,
  wasSwitchedOnAutomatically,
} from "./learned-skill-lifecycle.js";
import { assessLearnedSkill, type LearnedSkillAssessmentDeps } from "./learned-skill-assessment.js";

const RESOLUTION_NOTE =
  "Switched on automatically. Checked: from the operator's own private chat, nothing from outside, no scheduled or " +
  "triggered run, sources unchanged, safety scan clean, no tools, scripts or network access added.";

const RECOVERY_WINDOW_MS = 24 * 60 * 60 * 1_000;
const RECOVERY_SCAN_LIMIT = 200;
const MAX_ATTEMPTS = 3;
const MAX_REMEMBERED_REFUSALS = 500;
const DAY_MS = 24 * 60 * 60 * 1_000;
const UNUSED_ARCHIVE_MS = 30 * DAY_MS;
const ARCHIVE_SCAN_LIMIT = 500;
const SWITCH_SCAN_LIMIT = 500;
/** What a chat contained can't change back. Settings and the version in use can, so those are read each time. */
const CHANGEABLE_REASONS: ReadonlySet<LearnedSkillAskReason> = new Set([
  "setting_off",
  "remote_hardened",
  "yours_in_use",
  "undone_before",
  "not_in_use",
]);

export interface LearnedSkillAutoActivationDeps extends LearnedSkillAssessmentDeps {
  storage: LearnedSkillAssessmentDeps["storage"] &
    Pick<AsyncStorage, "approvals" | "capabilityProposals" | "chatTurnCapabilityProfiles" | "cronJobs">;
  capabilities: Pick<CapabilitySystemService, "promoteCandidate" | "revokeCandidate">;
  /** Pins, and when the model last opened a skill itself, by runtime skill id. */
  readSkillUse(): Promise<Record<string, { pinned?: boolean; lastUsedAt?: string }>>;
  resolveApproval(approvalId: string, input: ApprovalResolveInput): Promise<unknown>;
  readFeatureFlags(): Promise<{ learnedSkillsAutoActivateV1Enabled?: boolean; autonomyV1Disabled?: boolean }>;
  deploymentProfile(): string | undefined;
  onError(candidateId: string, error: unknown): void;
}

const asks = (reason: LearnedSkillAskReason): LearnedSkillActivation => ({ status: "asks", reason });

/**
 * Switches on a learned skill that passes the floor, through the same lifecycle approval an operator would give, so
 * its hash checks and evidence are the same. Anything else is left off for the operator to decide.
 */
export class LearnedSkillAutoActivationService {
  private readonly running = new Map<string, Promise<LearnedSkillActivation>>();
  /** Drafts the maintenance pass is done with. Only this process remembers; a restart checks them once more. */
  private readonly settled = new Set<string>();
  private readonly attempts = new Map<string, number>();
  private readonly refusals = new Map<string, LearnedSkillAskReason>();
  private archiveCheckedAt = Number.NEGATIVE_INFINITY;

  public constructor(private readonly deps: LearnedSkillAutoActivationDeps) {}

  /** Never throws: learning has already succeeded, and the skill is simply left off. */
  public activate(candidateId: string): Promise<LearnedSkillActivation> {
    const current = this.running.get(candidateId);
    if (current) return current;
    const next = this.tryActivate(candidateId)
      .catch((error: unknown) => {
        this.deps.onError(candidateId, error);
        return asks("failed");
      })
      .finally(() => this.running.delete(candidateId));
    this.running.set(candidateId, next);
    return next;
  }

  /** Why a skill that is still a draft did not switch on. Undefined when nothing stands in its way. */
  public async whyOff(version: CandidateSkillVersionRecord): Promise<LearnedSkillAskReason | undefined> {
    try {
      if (await this.wasDeclined(version)) return "decided";
      const known = this.refusals.get(version.versionId);
      if (known) return known;
      const reason = await this.refusal(version);
      // Chat need not read it all again on every refresh.
      if (reason && !CHANGEABLE_REASONS.has(reason)) {
        if (this.refusals.size >= MAX_REMEMBERED_REFUSALS) this.refusals.clear();
        this.refusals.set(version.versionId, reason);
      }
      return reason;
    } catch (error) {
      this.deps.onError(version.candidateId, error);
      return "failed";
    }
  }

  /** For skills a finished background review has proposed and saved. */
  public async activateProposals(proposalIds: readonly string[]): Promise<void> {
    for (const proposalId of proposalIds) {
      const proposal = await this.deps.storage.capabilityProposals.find(proposalId);
      if (proposal?.candidateId) await this.activate(proposal.candidateId);
    }
  }

  /** Adds what happened to the skill a `/learn` command staged, if it staged one. */
  public async settleLearning<T extends { outcome: string; candidateId?: string; versionId?: string }>(
    learning: T,
  ): Promise<T & { activation?: LearnedSkillActivation }> {
    if (learning.outcome !== "candidate_created" || !learning.candidateId || !learning.versionId) return learning;
    const activation = await this.activate(learning.candidateId);
    if (activation.status === "asks" && activation.reason === "decided") {
      if (isSwitchedOn(await this.deps.storage.candidateSkillVersions.get(learning.versionId)))
        return { ...learning, activation: { status: "switched_on" } };
    }
    return { ...learning, activation };
  }

  /** Finishes what a stopped Gateway left undone. Older drafts are left for the operator. */
  public async recoverPending(now = new Date()): Promise<void> {
    if (await this.closedGate()) return;
    const since = new Date(now.getTime() - RECOVERY_WINDOW_MS).toISOString();
    const versions = await this.deps.storage.candidateSkillVersions.list(RECOVERY_SCAN_LIMIT);
    const pending = versions.filter(
      (version) =>
        isUndecidedLearnedSkill(version) && version.createdAt >= since && !this.settled.has(version.versionId),
    );
    for (const { candidateId, versionId } of pending) {
      const result = await this.activate(candidateId);
      const attempts = (this.attempts.get(versionId) ?? 0) + 1;
      const retry = result.status === "asks" && result.reason === "failed" && attempts < MAX_ATTEMPTS;
      if (retry) {
        this.attempts.set(versionId, attempts);
      } else {
        this.attempts.delete(versionId);
        this.settled.add(versionId);
      }
    }
  }

  public async runMaintenance(now = new Date()): Promise<void> {
    await this.recoverPending(now);
    if (now.getTime() - this.archiveCheckedAt < DAY_MS) return;
    await this.archiveUnused(now);
    this.archiveCheckedAt = now.getTime();
  }

  /**
   * Switches off skills it switched on itself that went 30 days without use, and returns their ids. Nothing is deleted;
   * Switch on in the chat brings one back. Skills the operator switched on, pinned or named in a schedule stay.
   */
  public async archiveUnused(now: Date): Promise<string[]> {
    if (await this.closedGate()) return [];
    const { storage } = this.deps;
    let versions = await storage.candidateSkillVersions.listSwitchedOnLearned(ARCHIVE_SCAN_LIMIT);
    if (versions.length === 0) return [];
    const since = new Date(now.getTime() - UNUSED_ARCHIVE_MS).toISOString();
    const [uses, turns, jobs] = await Promise.all([
      this.deps.readSkillUse(),
      storage.chatTurnCapabilityProfiles.countSkillUsesSince(since),
      storage.cronJobs.list(),
    ]);
    // A turn that had the skill's instructions added for it records the use only in its own profile.
    const turnUses = new Map(turns.map((turn) => [turn.skillId, turn.lastUsedAt]));
    // Only these run work that can use a skill; the built-in "Curator Weekly Report" must not keep every weekly report.
    const schedules = jobs
      .filter((job) => job.action === "agent_turn" || job.action === "task")
      .map((job) => spaced(JSON.stringify([job.name, job.description, job.actionConfig])));
    const archived: string[] = [];
    for (;;) {
      for (const version of versions) {
        const skillId = candidateRuntimeSkillId(version.candidateId);
        const { pinned, lastUsedAt } = uses[skillId] ?? {};
        if (pinned || schedules.some((text) => text.includes(spaced(version.title)) || text.includes(spaced(skillId))))
          continue;
        try {
          const switchedOn = await findSwitchOn(storage, version);
          if (!switchedOn || !(await wasSwitchedOnAutomatically(storage, version))) continue;
          const seen = [switchedOn.occurredAt, lastUsedAt, turnUses.get(skillId)].flatMap((time) => time ?? []);
          const idleSince = Math.max(...seen.map((time) => Date.parse(time)));
          if (now.getTime() - idleSince < UNUSED_ARCHIVE_MS) continue;
          if (await this.archive(version)) archived.push(version.candidateId);
        } catch (error) {
          this.deps.onError(version.candidateId, error);
        }
      }
      if (versions.length < ARCHIVE_SCAN_LIMIT || (await this.closedGate())) break;
      // Advance even when everything on this page was pinned or has since been archived.
      const { updatedAt, versionId } = versions[versions.length - 1]!;
      versions = await storage.candidateSkillVersions.listSwitchedOnLearned(ARCHIVE_SCAN_LIMIT, {
        updatedAt,
        versionId,
      });
    }
    return archived;
  }

  private async archive({ candidateId, versionId }: CandidateSkillVersionRecord): Promise<boolean> {
    const { storage, capabilities } = this.deps;
    const { revision } = await storage.skillAggregateRevisions.ensure("candidate_skill", candidateId);
    const { pendingApproval } = await capabilities.revokeCandidate(
      candidateId,
      revision,
      versionId,
      LEARNED_SKILL_ACTOR_ID,
    );
    if (pendingApproval?.status !== "pending") return false;
    await this.deps.resolveApproval(pendingApproval.approvalId, {
      decision: "approve",
      resolvedBy: LEARNED_SKILL_ACTOR_ID,
      resolutionNote: "unused_30_days",
    });
    return true;
  }

  private async tryActivate(candidateId: string): Promise<LearnedSkillActivation> {
    const { storage, capabilities } = this.deps;
    const version = await storage.candidateSkillVersions.findLatestByCandidateId(candidateId);
    if (!version || !isUndecidedLearnedSkill(version) || (await this.wasDeclined(version))) return asks("decided");
    const refused = await this.refusal(version);
    if (refused) return asks(refused);
    const ask = async (revision: number) =>
      (await capabilities.promoteCandidate(candidateId, revision, version.versionId, LEARNED_SKILL_ACTOR_ID))
        .pendingApproval;
    const { revision } = await storage.skillAggregateRevisions.ensure("candidate_skill", candidateId);
    const pendingApproval = await ask(revision).catch(async (error: unknown) => {
      if (!isRepeatedRequest(error) || !(await this.requestExpired(version))) throw error;
      // Nobody answered it while the Gateway was stopped. A new revision makes a new request.
      const next = await storage.skillAggregateRevisions.advanceExpectedRevision(
        "candidate_skill",
        candidateId,
        revision,
      );
      return ask(next.revision);
    });
    if (pendingApproval?.status !== "pending") return asks("decided");
    const refusedSince = await this.refusal(version);
    if (refusedSince) return asks(refusedSince);
    if (await this.wasDeclined(version)) return asks("decided");
    await this.deps.resolveApproval(pendingApproval.approvalId, {
      decision: "approve",
      resolvedBy: LEARNED_SKILL_ACTOR_ID,
      resolutionNote: RESOLUTION_NOTE,
    });
    const after = await storage.candidateSkillVersions.get(version.versionId);
    if (after.lifecycleState === "approved") return { status: "switched_on" };
    throw new Error(`Learned skill ${candidateId} was approved but is still ${after.lifecycleState}.`);
  }

  private async refusal(version: CandidateSkillVersionRecord): Promise<LearnedSkillAskReason | undefined> {
    const closed = await this.closedGate();
    if (closed) return closed;
    const { assessment, envelope, origin } = await assessLearnedSkill(this.deps, version);
    const floor = canAutoActivateLearnedSkill(version, assessment, envelope, origin);
    // Reading the chats takes a while; the operator may have switched this off meanwhile.
    if (!floor.ok) return floor.reason;
    return (await this.improvementRefusal(version)) ?? (await this.closedGate());
  }

  /** An improvement replaces only a version GoatCitadel switched on itself, and only while the operator never objected. */
  private async improvementRefusal(
    version: CandidateSkillVersionRecord,
  ): Promise<LearnedSkillImprovementAskReason | undefined> {
    if (!version.supersedesVersionId) return undefined;
    const { storage } = this.deps;
    const base = await storage.candidateSkillVersions.find(version.supersedesVersionId);
    if (!base || !isSwitchedOn(base)) return "not_in_use";
    if (!(await wasSwitchedOnAutomatically(storage, base))) return "yours_in_use";
    const switches = await listCandidateSwitches(storage, version.candidateId, SWITCH_SCAN_LIMIT);
    const undone = switches.some(
      ({ operation, actorId }) =>
        (operation === "candidate_revoked" || operation === "candidate_rolled_back") &&
        actorId !== LEARNED_SKILL_ACTOR_ID,
    );
    return undone ? "undone_before" : undefined;
  }

  private async closedGate(): Promise<"setting_off" | "remote_hardened" | undefined> {
    if (this.deps.deploymentProfile() === "remote_hardened") return "remote_hardened";
    const flags = await this.deps.readFeatureFlags();
    return flags.learnedSkillsAutoActivateV1Enabled === true && flags.autonomyV1Disabled !== true
      ? undefined
      : "setting_off";
  }

  /** A correction in another chat moves the revision on, which makes a new approval; the operator's no still stands. */
  private async wasDeclined(version: CandidateSkillVersionRecord): Promise<boolean> {
    return (await this.decisions(version)).declined;
  }

  /** The last request ran out, and no one has asked since. */
  private async requestExpired(version: CandidateSkillVersionRecord): Promise<boolean> {
    const { declined, expired, pending } = await this.decisions(version);
    return expired && !declined && !pending;
  }

  private decisions({ candidateId, workspaceId }: CandidateSkillVersionRecord) {
    if (!workspaceId) throw new Error("A learned skill must have a workspace to check its approvals.");
    return this.deps.storage.approvals.getCandidateLifecycleDecisions(candidateId, workspaceId);
  }
}

/** "weekly-report" and "Weekly report" are the same name. */
const spaced = (text: string) => text.toLowerCase().replace(/[-_\s]+/gu, " ");

function isUndecidedLearnedSkill(version: CandidateSkillVersionRecord): boolean {
  return isLearnedSkill(version) && version.lifecycleState === "candidate";
}
