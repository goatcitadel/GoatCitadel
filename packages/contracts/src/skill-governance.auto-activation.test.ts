import { describe, expect, it } from "vitest";
import { SHIPPED_FEATURE_SWITCHABILITY } from "./shipped-feature-flags.js";
import {
  canAutoActivateLearnedSkill,
  SKILL_PERMISSION_ENVELOPE_VERSION,
  type LearnedSkillAssessment,
  type LearnedSkillFloorReason,
  type LearnedSkillOrigin,
  type SkillPermissionEnvelopeV1,
} from "./skill-governance.js";

type Version = Parameters<typeof canAutoActivateLearnedSkill>[0];
interface Case {
  version: Version;
  assessment: LearnedSkillAssessment;
  envelope: SkillPermissionEnvelopeV1;
  origin: LearnedSkillOrigin;
}

const artifact = {
  artifactId: "artifact",
  relPath: "candidate/file",
  sha256: "a".repeat(64),
  bytes: 1,
  mimeType: "text/plain",
  createdAt: "2026-12-08T00:00:00.000Z",
};
const drafted: Case = {
  version: { sourceKind: "background_workflow", lineageStatus: "governed", lifecycleState: "candidate" },
  assessment: {
    sourcesCurrent: true,
    privateOperatorChat: true,
    unattendedSource: false,
    outsideContent: false,
    scanVerdict: "clean",
    shadowsBundledName: false,
  },
  envelope: {
    version: SKILL_PERMISSION_ENVELOPE_VERSION,
    toolIds: [],
    environmentVariableNames: [],
    networkOrigins: [],
    filesystem: { readScopes: [], writeScopes: [] },
    scripts: [],
    dependencies: { packages: [], nativeRequirements: [] },
  },
  origin: { kind: "background_workflow" },
};
const corrected: Case = {
  ...drafted,
  version: { ...drafted.version, sourceKind: "learned_correction" },
  origin: { kind: "operator_correction", poisoningStatus: "clean", operatorAuthored: true },
};
const decide = (input: Case) =>
  canAutoActivateLearnedSkill(input.version, input.assessment, input.envelope, input.origin);
const version = (change: Partial<Version>): Case => ({ ...drafted, version: { ...drafted.version, ...change } });
const facts = (change: Partial<LearnedSkillAssessment>): Case => ({
  ...drafted,
  assessment: { ...drafted.assessment, ...change },
});
const adds = (change: Partial<SkillPermissionEnvelopeV1>): Case => ({
  ...drafted,
  envelope: { ...drafted.envelope, ...change },
});
const correction = (change: Partial<Extract<LearnedSkillOrigin, { kind: "operator_correction" }>>): Case => ({
  ...corrected,
  origin: { kind: "operator_correction", poisoningStatus: "clean", operatorAuthored: true, ...change },
});

describe("auto-activation floor table", () => {
  it.each([
    ["a drafted skill", drafted],
    ["a correction from /learn", corrected],
    ["a correction from history", { ...corrected, version: { ...corrected.version, sourceKind: "history_workshop" } }],
  ] satisfies Array<[string, Case]>)("allows %s that meets every condition", (_name, input) => {
    expect(decide(input)).toEqual({ ok: true });
  });

  it.each([
    ["old lineage", version({ lineageStatus: "legacy_missing" }), "not_governed"],
    ["missing lineage", version({ lineageStatus: undefined }), "not_governed"],
    ["already revoked", version({ lifecycleState: "revoked" }), "not_governed"],
    ["another source kind", version({ sourceKind: "upstream_hub" }), "not_governed"],
    ["origin that does not match the source", { ...drafted, origin: corrected.origin }, "not_governed"],
    ["correction claiming a draft's origin", { ...corrected, origin: drafted.origin }, "not_governed"],
    ["program", version({ programArtifact: artifact }), "has_program"],
    ["schema", version({ schemaArtifact: artifact }), "has_program"],
    ["tools", adds({ toolIds: ["http.get"] }), "adds_permissions"],
    ["environment variables", adds({ environmentVariableNames: ["TOKEN"] }), "adds_permissions"],
    ["network origins", adds({ networkOrigins: ["https://example.com"] }), "adds_permissions"],
    ["read scopes", adds({ filesystem: { readScopes: ["."], writeScopes: [] } }), "adds_permissions"],
    ["write scopes", adds({ filesystem: { readScopes: [], writeScopes: ["."] } }), "adds_permissions"],
    ["scripts", adds({ scripts: ["run.sh"] }), "adds_permissions"],
    ["packages", adds({ dependencies: { packages: ["left-pad"], nativeRequirements: [] } }), "adds_permissions"],
    ["native needs", adds({ dependencies: { packages: [], nativeRequirements: ["git"] } }), "adds_permissions"],
    ["changed sources", facts({ sourcesCurrent: false }), "sources_changed"],
    ["a shared chat", facts({ privateOperatorChat: false }), "not_private_chat"],
    ["a scheduled run", facts({ unattendedSource: true }), "unattended_source"],
    ["outside content", facts({ outsideContent: true }), "outside_content"],
    ["a scan warning", facts({ scanVerdict: "warn" }), "scan_not_clean"],
    ["a scan block", facts({ scanVerdict: "block" }), "scan_not_clean"],
    ["a bundled skill's name", facts({ shadowsBundledName: true }), "bundled_name"],
    ["a blocked correction", correction({ poisoningStatus: "blocked" }), "correction_not_clean"],
    ["a quarantined correction", correction({ poisoningStatus: "quarantined" }), "correction_not_clean"],
    ["a conflicting correction", correction({ poisoningStatus: "conflicting" }), "correction_not_clean"],
    ["someone else's correction", correction({ operatorAuthored: false }), "correction_not_clean"],
  ] satisfies Array<[string, Case, LearnedSkillFloorReason]>)("asks first for %s", (_name, input, reason) => {
    expect(decide(input)).toEqual({ ok: false, reason });
  });
});

it("lets operators turn automatic switch-on off", () => {
  expect(SHIPPED_FEATURE_SWITCHABILITY.learnedSkillsAutoActivateV1Enabled).toBe(true);
});
