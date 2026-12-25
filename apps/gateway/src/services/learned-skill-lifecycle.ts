import {
  ConflictError,
  type CandidateSkillVersionRecord,
  type GovernedLifecycleEventRecord,
} from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";

/** Resolves the approvals that switch learned skills on, and archives unused ones, without the operator. */
export const LEARNED_SKILL_ACTOR_ID = "system:learned-skill-auto-activation";

/** Marks a skill in the catalog that no operator approved. Turns outside the operator's private chats don't get it. */
export const LEARNED_AUTOMATICALLY_TRUST_LABEL = "Learned, switched on automatically";

const LEARNED_SOURCE_KINDS: ReadonlySet<CandidateSkillVersionRecord["sourceKind"]> = new Set([
  "background_workflow",
  "learned_correction",
  "history_workshop",
]);

export function isLearnedSkill(version: Pick<CandidateSkillVersionRecord, "sourceKind">): boolean {
  return LEARNED_SOURCE_KINDS.has(version.sourceKind);
}

/** This exact change was requested before: by someone else, or in an approval that has since been answered. */
export function isRepeatedRequest(error: unknown): boolean {
  return (
    error instanceof ConflictError && error.message.includes("already exists with different immutable request bytes")
  );
}

export function isSwitchedOn(version: Pick<CandidateSkillVersionRecord, "lifecycleState">): boolean {
  return version.lifecycleState === "approved" || version.lifecycleState === "trusted";
}

/** Who switched a candidate on or off last, and when. Newest first. */
export async function listCandidateSwitches(
  storage: Pick<AsyncStorage, "governedLifecycleEvents">,
  candidateId: string,
  limit = 50,
): Promise<GovernedLifecycleEventRecord[]> {
  const events = await storage.governedLifecycleEvents.listByTarget(
    "capability_state",
    "capability_candidate",
    candidateId,
    limit,
  );
  return events.filter((event) =>
    ["candidate_promoted", "candidate_revoked", "candidate_rolled_back", "system_revoked"].includes(event.operation),
  );
}

/** The version's own latest switch-on: a later event may be about another version of the same skill. */
export async function findSwitchOn(
  storage: Pick<AsyncStorage, "governedLifecycleEvents">,
  { candidateId, versionId }: Pick<CandidateSkillVersionRecord, "candidateId" | "versionId">,
): Promise<GovernedLifecycleEventRecord | undefined> {
  return storage.governedLifecycleEvents.findLatestCandidateSwitchOn(candidateId, versionId);
}

/**
 * Who approved the version in use. Undoing an improvement goes back to the version before it, which doesn't mean the
 * operator approved that one: a skill that switched on by itself stays out of group chats.
 */
export async function findSwitchOnAuthority(
  ...[storage, version]: Parameters<typeof findSwitchOn>
): Promise<GovernedLifecycleEventRecord | undefined> {
  const switchedOn = await findSwitchOn(storage, version);
  if (switchedOn?.operation !== "candidate_rolled_back") return switchedOn;
  const { candidateId, versionId } = version;
  return (await storage.governedLifecycleEvents.findLatestCandidatePromotion(candidateId, versionId)) ?? switchedOn;
}

/**
 * Who opened this skill to chats beyond the operator's private ones. Choosing an improvement is a yes to that change,
 * not to the wider reach of a skill GoatCitadel switched on, so an improvement reaches only as far as its first version.
 */
export async function findReachAuthority(
  storage: Pick<AsyncStorage, "candidateSkillVersions" | "governedLifecycleEvents">,
  version: CandidateSkillVersionRecord,
): Promise<GovernedLifecycleEventRecord | undefined> {
  const seen = new Set<string>();
  let current = version;
  for (;;) {
    const authority = await findSwitchOnAuthority(storage, current);
    seen.add(current.versionId);
    if (authority?.actorType !== "operator" || !current.supersedesVersionId) return authority;
    const base = await storage.candidateSkillVersions.find(current.supersedesVersionId);
    // Without the version it came from, its reach can't be verified.
    if (!base || seen.has(base.versionId)) return undefined;
    current = base;
  }
}

export async function wasSwitchedOnAutomatically(...args: Parameters<typeof findSwitchOn>): Promise<boolean> {
  return (await findSwitchOnAuthority(...args))?.actorId === LEARNED_SKILL_ACTOR_ID;
}
