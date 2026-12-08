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
): Promise<GovernedLifecycleEventRecord[]> {
  const events = await storage.governedLifecycleEvents.listByTarget(
    "capability_state",
    "capability_candidate",
    candidateId,
    50,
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
  const switches = await listCandidateSwitches(storage, candidateId);
  return switches.find(
    (event) =>
      event.sourceId === versionId &&
      (event.operation === "candidate_promoted" || event.operation === "candidate_rolled_back"),
  );
}

export async function wasSwitchedOnAutomatically(...args: Parameters<typeof findSwitchOn>): Promise<boolean> {
  return (await findSwitchOn(...args))?.actorId === LEARNED_SKILL_ACTOR_ID;
}
