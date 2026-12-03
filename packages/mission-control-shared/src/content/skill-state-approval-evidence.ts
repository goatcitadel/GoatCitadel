import { capabilitySkillReactivationSummary, type ApprovalRequest } from "@goatcitadel/contracts";
import type { ApprovalEvidenceModel, ApprovalTargetEntry } from "./approval-helpers.js";

// The shapes below mirror the Gateway's own fail-closed parse of a skill approval's payload
// (`parseSkillLifecycleApprovalBinding` and `parseRequestEnvelope` in
// apps/gateway/src/services/skill-governance-journey-producer.ts, `parseSkillStateSetMutation` in
// apps/gateway/src/services/skill-state-service.ts, `parseSkillIntegrityReactivateMutation` in
// apps/gateway/src/services/skill-source-lifecycle.ts). Nothing is imported from the Gateway: a payload the Gateway
// would refuse to apply is never offered as an exact action here either.

/** `SKILL_LIFECYCLE_APPROVAL_BINDING_VERSION`. */
const BINDING_VERSION = "goatcitadel.skill-lifecycle-approval.v1";
/** `SKILL_LIFECYCLE_REQUEST_ENVELOPE_VERSION`: the stored request's version (not the hashed request's own). */
const REQUEST_ENVELOPE_VERSION = "goatcitadel.skill-lifecycle-request-envelope.v1";
const BINDING_KEYS: ReadonlySet<string> = new Set([
  "schemaVersion",
  "scopeKind",
  "subjectKind",
  "subjectId",
  "action",
  "requestSha256",
  "expectedStateSha256",
  "supersedesApprovalId",
]);
const REQUEST_KEYS = ["mutation", "requesterId", "schemaVersion"] as const;
const MUTATION_KEYS = ["note", "skillId", "state"] as const;
const REACTIVATE_MUTATION_KEYS = ["fileCount", "manifestVersion", "skillId", "totalBytes", "treeSha256"] as const;
/** The exact-byte manifest version a skill's files are hashed with. */
const SKILL_TREE_MANIFEST_VERSION = "goatcitadel.skill-tree.v1";
const SHA256 = /^[a-f0-9]{64}$/u;

/** A skill's switch states as the Gateway stores them, in the words the Skills tab uses. */
const STATE_WORDS: ReadonlyMap<unknown, string> = new Map([
  ["enabled", "On"],
  ["sleep", "Paused"],
  ["disabled", "Off"],
]);

const SKILL_STATE_CONSEQUENCE =
  "Approving switches this one skill once, as listed, for every workspace. Denying leaves it as it is.";

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
const textOf = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined);
const hasExactly = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).sort().join("\n") === [...keys].sort().join("\n");

/** The binding of one skill's change of this kind, as the Gateway parses it; undefined for any other shape. */
function stateBindingOf(
  value: unknown,
  action: "skill_state_set" | "skill_integrity_reactivate" = "skill_state_set",
): Record<string, unknown> | undefined {
  const binding = recordOf(value);
  if (!binding || Object.keys(binding).some((key) => !BINDING_KEYS.has(key))) return undefined;
  return binding.schemaVersion === BINDING_VERSION &&
    binding.scopeKind === "global" &&
    binding.subjectKind === "skill" &&
    binding.action === action &&
    typeof binding.requestSha256 === "string" &&
    SHA256.test(binding.requestSha256) &&
    typeof binding.expectedStateSha256 === "string" &&
    SHA256.test(binding.expectedStateSha256)
    ? binding
    : undefined;
}

/** The stored request's mutation, when the envelope has exactly the Gateway's shape and the mutation these keys. */
function requestMutationOf(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  const request = recordOf(value);
  if (!request || !hasExactly(request, REQUEST_KEYS) || request.schemaVersion !== REQUEST_ENVELOPE_VERSION) {
    return undefined;
  }
  if (!textOf(request.requesterId)) return undefined;
  const mutation = recordOf(request.mutation);
  return mutation && hasExactly(mutation, keys) ? mutation : undefined;
}

/** The stored request's switch change, when the envelope and the mutation have exactly the Gateway's shape. */
function stateMutationOf(value: unknown): Record<string, unknown> | undefined {
  const mutation = requestMutationOf(value, MUTATION_KEYS);
  return mutation && (mutation.note === null || typeof mutation.note === "string") ? mutation : undefined;
}

const countOf = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/** The stored request's files to approve, when the envelope and the mutation have exactly the Gateway's shape. */
function reactivateMutationOf(
  value: unknown,
): { skillId: string; treeSha256: string; fileCount: number; totalBytes: number } | undefined {
  const mutation = requestMutationOf(value, REACTIVATE_MUTATION_KEYS);
  const skillId = textOf(mutation?.skillId);
  const treeSha256 = mutation?.treeSha256;
  const fileCount = countOf(mutation?.fileCount);
  const totalBytes = countOf(mutation?.totalBytes);
  if (
    !skillId ||
    mutation?.manifestVersion !== SKILL_TREE_MANIFEST_VERSION ||
    typeof treeSha256 !== "string" ||
    !SHA256.test(treeSha256) ||
    fileCount === undefined ||
    totalBytes === undefined
  ) {
    return undefined;
  }
  return { skillId, treeSha256, fileCount, totalBytes };
}

/**
 * A skill switch change (`skill.lifecycle`, action `skill_state_set`), reviewed from the request the approval stores:
 * its binding hashes that request, and the Gateway applies it once approved, only to the state it was asked against.
 * Listed only when the binding and the stored request have exactly the shape the Gateway parses, and the binding, the
 * request and the preview name the same skill and the same new state; anything else keeps the generic model, which
 * offers nothing exact to approve. A skill's switch is the install's, not one workspace's, so the scope says so.
 */
export function skillStateApprovalEvidence(approval: ApprovalRequest): ApprovalEvidenceModel | null {
  const payload = recordOf(approval.payload);
  const binding = stateBindingOf(payload?.skillLifecycle);
  const mutation = stateMutationOf(payload?.request);
  const preview = recordOf(approval.preview);
  const skillId = textOf(mutation?.skillId);
  const target = STATE_WORDS.get(mutation?.state);
  if (
    !binding ||
    !skillId ||
    !target ||
    binding.subjectId !== skillId ||
    preview?.skillId !== skillId ||
    preview.state !== mutation?.state
  )
    return null;
  const now = STATE_WORDS.get(preview.currentState);
  const note = textOf(mutation?.note);
  const entries: ApprovalTargetEntry[] = [
    { label: "Skill", value: skillId },
    ...(now ? [{ label: "Now", value: now }] : []),
    { label: "Switch to", value: target },
    ...(note ? [{ label: "Note", value: note }] : []),
  ];
  return {
    targets: entries.map((entry) => `${entry.label}: ${entry.value}`),
    targetEntries: entries,
    commands: [],
    changes: [],
    supporting: [],
    scopeSummary: "Every workspace on this install.",
    consequence: SKILL_STATE_CONSEQUENCE,
  };
}

/**
 * Approving a changed skill's files (`skill.lifecycle`, action `skill_integrity_reactivate`), reviewed from the request
 * the approval stores: its binding hashes that request, and the Gateway applies it once approved, only while the stored
 * row and the files are still exactly the ones asked about. Listed only when the binding and the stored request have
 * exactly the shape the Gateway parses, and the binding, the request and the preview name the same skill and the same
 * files; anything else keeps the generic model. The skill is named by the preview's name, else its id.
 */
export function skillIntegrityReactivationApprovalEvidence(approval: ApprovalRequest): ApprovalEvidenceModel | null {
  const payload = recordOf(approval.payload);
  const binding = stateBindingOf(payload?.skillLifecycle, "skill_integrity_reactivate");
  const mutation = reactivateMutationOf(payload?.request);
  const preview = recordOf(approval.preview);
  if (
    !binding ||
    !mutation ||
    binding.subjectId !== mutation.skillId ||
    preview?.skillId !== mutation.skillId ||
    preview.treeSha256 !== mutation.treeSha256
  )
    return null;
  const skillName = textOf(preview.skillName)?.trim() ?? mutation.skillId;
  const files = `${mutation.fileCount} ${mutation.fileCount === 1 ? "file" : "files"}, ${mutation.totalBytes} bytes`;
  const entries: ApprovalTargetEntry[] = [
    { label: "Skill", value: skillName },
    { label: "Files", value: files },
    { label: "Content hash", value: mutation.treeSha256.slice(0, 12) },
  ];
  return {
    targets: entries.map((entry) => `${entry.label}: ${entry.value}`),
    targetEntries: entries,
    commands: [],
    changes: [],
    supporting: [],
    scopeSummary: "Every workspace on this install.",
    consequence: capabilitySkillReactivationSummary(skillName),
  };
}
