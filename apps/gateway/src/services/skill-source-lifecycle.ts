import type { LoadedSkill, SkillLifecycleRecord } from "@goatcitadel/contracts";
import { captureSkillContentIntegritySync } from "./skill-content-integrity.js";

/** Trust label shared by every exact-byte demotion of a non-imported skill row. */
export const EXACT_BYTE_REVIEW_TRUST_LABEL = "Exact-byte review required";

/** Trust label of a workspace, managed or built-in skill whose files couldn't be read on this read. Never stored. */
export const FILES_UNREADABLE_TRUST_LABEL = "Files unreadable";

export const FILES_UNREADABLE_WARNING =
  "GoatCitadel couldn't read this skill's files to check them, so the AI can't use it right now. It will check again on the next refresh.";

export const FILES_CHANGED_WARNING =
  "This skill's files changed after you approved it, so the AI can't use it until you approve the new version.";

/** A built-in skill's changed files can't be approved: only the release lock vouches for a built-in's files. */
export const BUILT_IN_FILES_CHANGED_WARNING =
  "This built-in skill's files no longer match this release of GoatCitadel, so the AI can't use it until GoatCitadel is reinstalled or updated.";

/** A skill no exact-byte read bound before waits for its first approval: nobody approved files that then changed. */
export const FILES_NOT_CHECKED_WARNING =
  "GoatCitadel hasn't checked this skill's files yet, so the AI can't use it until you approve them.";

/**
 * Why a skill whose files no longer match its stored row waits. A built-in waits for GoatCitadel itself to change. A
 * row no read bound to exact bytes (a legacy row, or one first seen with files it couldn't read) never had files
 * approved, and neither has one still waiting for that first approval, so it never says its files changed since one.
 */
export function changedFilesWarning(source: LoadedSkill["source"], existing: SkillLifecycleRecord): string {
  if (source === "bundled") return BUILT_IN_FILES_CHANGED_WARNING;
  const neverApproved =
    existing.provenance?.contentIntegrity === undefined || existing.reviewWarning === FILES_NOT_CHECKED_WARNING;
  return neverApproved ? FILES_NOT_CHECKED_WARNING : FILES_CHANGED_WARNING;
}

export const SKILL_REACTIVATION_REFUSED_MESSAGE =
  "Only a workspace or managed skill whose files changed can be approved again.";

/** The files on disk are no longer the ones the operator was shown, so they must look again before approving. */
export const SKILL_FILES_CHANGED_AGAIN_MESSAGE =
  "This skill's files changed again. Refresh and review the new version.";

export interface SkillSourceManifestRead {
  provenance?: SkillLifecycleRecord["provenance"];
  /**
   * `unreadable`: the exact-byte capture of a workspace, managed or built-in skill's folder threw (a locked, oversized
   * or vanished file), so this read couldn't tell whether its files changed.
   */
  integrityStatus?: "verified" | "missing" | "mismatch" | "unreadable";
}

export function mapSkillSource(
  source: LoadedSkill["source"],
  manifest: SkillSourceManifestRead,
): Pick<SkillLifecycleRecord, "category" | "lifecycleState" | "trustLabel" | "reviewWarning"> {
  const exactBytesUnavailable = manifest.integrityStatus !== "verified";
  switch (source) {
    case "bundled":
      return {
        category: "built_in",
        lifecycleState: exactBytesUnavailable ? "candidate" : "trusted",
        trustLabel: exactBytesUnavailable ? EXACT_BYTE_REVIEW_TRUST_LABEL : "Built-in",
        reviewWarning: exactBytesUnavailable
          ? "Built-in skill content could not be bound to a bounded exact-byte manifest and is not callable."
          : undefined,
      };
    case "managed":
      return {
        category: "optional",
        lifecycleState: exactBytesUnavailable ? "candidate" : "trusted",
        trustLabel: exactBytesUnavailable ? EXACT_BYTE_REVIEW_TRUST_LABEL : "Managed optional",
        reviewWarning: exactBytesUnavailable
          ? "Managed skill content could not be bound to a bounded exact-byte manifest and is not callable."
          : undefined,
      };
    case "workspace":
      return {
        category: "project_local",
        lifecycleState: exactBytesUnavailable ? "candidate" : "approved",
        trustLabel: exactBytesUnavailable ? EXACT_BYTE_REVIEW_TRUST_LABEL : "Project-local",
        reviewWarning: exactBytesUnavailable
          ? "Workspace skill content could not be bound to a bounded exact-byte manifest and is not callable."
          : undefined,
      };
    case "extra":
    default:
      return {
        category: "community_imported",
        lifecycleState: "candidate",
        trustLabel: "Imported/community",
        reviewWarning:
          manifest.integrityStatus === "mismatch"
            ? "Imported skill content does not match its validated exact-byte provenance; re-import or re-review before activation."
            : manifest.integrityStatus === "missing"
              ? manifest.provenance?.sourceRef
                ? "Imported skill is missing exact-byte provenance and remains non-callable until re-imported and governed activation is recorded."
                : "Missing provenance manifest; imported skill remains non-callable until governed activation."
              : "Imported skill remains inspectable only until governed durable activation is recorded.",
      };
  }
}

/** The only sources whose changed files the operator can approve again, and the category each one's row carries. */
const REACTIVATABLE_CATEGORY_BY_SOURCE: Readonly<Record<string, SkillLifecycleRecord["category"]>> = Object.freeze({
  workspace: "project_local",
  managed: "optional",
});

/**
 * Whether the operator can approve this skill's changed files: a workspace or managed skill whose row an exact-byte
 * demotion left a candidate awaiting review. Built-in skills re-trust only through the release lock, imported and
 * self-generated ones through their own governed activation, and a revoked skill never comes back this way.
 */
export function isSkillIntegrityReactivatable(input: {
  source: string | undefined;
  category: SkillLifecycleRecord["category"] | undefined;
  lifecycleState: SkillLifecycleRecord["lifecycleState"] | undefined;
  trustLabel: string | undefined;
}): boolean {
  const category = input.source === undefined ? undefined : REACTIVATABLE_CATEGORY_BY_SOURCE[input.source];
  return (
    category !== undefined &&
    input.category === category &&
    input.lifecycleState === "candidate" &&
    input.trustLabel === EXACT_BYTE_REVIEW_TRUST_LABEL
  );
}

/** The exact files a `skill_integrity_reactivate` approval binds. */
export interface SkillIntegrityReactivateMutationV1 {
  skillId: string;
  manifestVersion: "goatcitadel.skill-tree.v1";
  treeSha256: string;
  fileCount: number;
  totalBytes: number;
}

/** What hashing a skill's folder now found: its exact files, or that they couldn't be read within the limits. */
export type SkillIntegrityReactivationCapture =
  | { readable: true; mutation: SkillIntegrityReactivateMutationV1 }
  | { readable: false; error: unknown };

/** Hashes the skill's folder now. A locked, oversized or vanished file reads as `readable: false`, never as a change. */
export function captureSkillIntegrityReactivation(
  skillId: string,
  skillDir: string,
): SkillIntegrityReactivationCapture {
  try {
    const integrity = captureSkillContentIntegritySync(skillDir);
    return {
      readable: true,
      mutation: {
        skillId,
        manifestVersion: integrity.manifestVersion,
        treeSha256: integrity.treeSha256,
        fileCount: integrity.fileCount,
        totalBytes: integrity.totalBytes,
      },
    };
  } catch (error) {
    return { readable: false, error };
  }
}

const REACTIVATE_MUTATION_KEYS = ["fileCount", "manifestVersion", "skillId", "totalBytes", "treeSha256"] as const;

/** Fail-closed parse of a stored `skill_integrity_reactivate` mutation: exactly the keys the request writes. */
export function parseSkillIntegrityReactivateMutation(value: unknown): SkillIntegrityReactivateMutationV1 | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== REACTIVATE_MUTATION_KEYS.length || keys.some((key, i) => key !== REACTIVATE_MUTATION_KEYS[i])) {
    return undefined;
  }
  if (
    typeof record.skillId !== "string" ||
    record.skillId.length === 0 ||
    record.manifestVersion !== "goatcitadel.skill-tree.v1" ||
    typeof record.treeSha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(record.treeSha256) ||
    !isNonNegativeSafeInteger(record.fileCount) ||
    !isNonNegativeSafeInteger(record.totalBytes)
  ) {
    return undefined;
  }
  return record as unknown as SkillIntegrityReactivateMutationV1;
}

/** Whether the files hashed now are exactly the ones an approval binds. */
export function skillIntegrityReactivationMatches(
  approved: SkillIntegrityReactivateMutationV1,
  current: SkillIntegrityReactivateMutationV1 | undefined,
): boolean {
  return (
    current !== undefined &&
    current.skillId === approved.skillId &&
    current.manifestVersion === approved.manifestVersion &&
    current.treeSha256 === approved.treeSha256 &&
    current.fileCount === approved.fileCount &&
    current.totalBytes === approved.totalBytes
  );
}

/**
 * What a read that couldn't hash a workspace, managed or built-in skill's files reports, without storing it: the AI
 * can't use the skill, and the projection drops the row's exact-byte binding, so neither the list nor the details show
 * the last verified hash as the files' current one. The stored row keeps its binding.
 */
export function buildUnreadableSkillLifecycleProjection(existing: SkillLifecycleRecord): SkillLifecycleRecord {
  const { provenance, ...row } = existing;
  const projection: SkillLifecycleRecord = {
    ...row,
    lifecycleState: "candidate",
    trustLabel: FILES_UNREADABLE_TRUST_LABEL,
    reviewWarning: FILES_UNREADABLE_WARNING,
  };
  if (!provenance) return projection;
  const { contentIntegrity: _lastVerified, ...unbound } = provenance;
  return { ...projection, provenance: unbound };
}

/**
 * The stored lifecycle row a `skill_integrity_reactivate` approval reviewed: its state, the hash it names, and the
 * skill's `runtime_skill` revision. Every applied reactivation advances that revision, so a row that comes back to the
 * same state and hash later (files restored after another edit) is a new review, never the used approval again.
 */
export function buildSkillIntegrityStateMaterial(
  row: SkillLifecycleRecord | undefined,
  runtimeSkillRevision: number,
): Record<string, unknown> {
  return {
    exists: row !== undefined,
    category: row?.category ?? null,
    lifecycleState: row?.lifecycleState ?? null,
    trustLabel: row?.trustLabel ?? null,
    treeSha256: row?.provenance?.contentIntegrity?.treeSha256 ?? null,
    runtimeSkillRevision,
  };
}

/**
 * The row an approved `skill_integrity_reactivate` writes: the source's own callable state and label, no warning, and
 * the approved hash as its exact-byte binding. It keeps the row's other provenance and when it was first seen.
 */
export function buildReactivatedSkillLifecycle(
  source: LoadedSkill["source"],
  existing: SkillLifecycleRecord,
  mutation: SkillIntegrityReactivateMutationV1,
  now: string,
): SkillLifecycleRecord {
  const mapped = mapSkillSource(source, { integrityStatus: "verified" });
  return {
    skillId: existing.skillId,
    category: mapped.category,
    lifecycleState: mapped.lifecycleState,
    trustLabel: mapped.trustLabel,
    provenance: {
      ...existing.provenance,
      source: existing.provenance?.source ?? source,
      contentIntegrity: {
        manifestVersion: mutation.manifestVersion,
        treeSha256: mutation.treeSha256,
        fileCount: mutation.fileCount,
        totalBytes: mutation.totalBytes,
        verified: true,
      },
    },
    createdAt: existing.createdAt,
    updatedAt: now,
  };
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
