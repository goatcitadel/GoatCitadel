import { describe, expect, it } from "vitest";
import type { ApprovalRequest } from "@goatcitadel/contracts";
import { buildApprovalRequestReviewEvidenceModel } from "./approval-helpers.js";
import {
  skillIntegrityReactivationApprovalEvidence,
  skillStateApprovalEvidence,
} from "./skill-state-approval-evidence.js";

/**
 * A skill switch change as the Gateway really creates it (skill-state-service.ts): danger, linked to no workspace, the
 * binding and the stored request in the payload, and the preview the Gateway writes beside them.
 */
const approval: ApprovalRequest = {
  approvalId: "5f0b6d2e-6c1a-4d3e-9b7a-2f1e0c9d8b7a",
  kind: "skill.lifecycle",
  riskLevel: "danger",
  status: "pending",
  payload: {
    skillLifecycle: {
      schemaVersion: "goatcitadel.skill-lifecycle-approval.v1",
      scopeKind: "global",
      subjectKind: "skill",
      subjectId: "planner",
      action: "skill_state_set",
      requestSha256: "a".repeat(64),
      expectedStateSha256: "b".repeat(64),
    },
    request: {
      schemaVersion: "goatcitadel.skill-lifecycle-request-envelope.v1",
      requesterId: "operator",
      mutation: { skillId: "planner", state: "enabled", note: null },
    },
  },
  preview: {
    title: "Approve skill state change",
    action: "skill_state_set",
    skillId: "planner",
    state: "enabled",
    currentState: "disabled",
  },
  createdAt: "2026-10-29T10:00:00.000Z",
  explanationStatus: "not_requested",
};

const CONSEQUENCE =
  "Approving switches this one skill once, as listed, for every workspace. Denying leaves it as it is.";

interface StoredPayload {
  skillLifecycle: Record<string, unknown>;
  request?: Record<string, unknown> & { mutation: Record<string, unknown> };
}

/** The approval with a copy of its payload changed by `change`. */
function withPayload(change: (payload: StoredPayload) => void): ApprovalRequest {
  const payload = structuredClone(approval.payload) as unknown as StoredPayload;
  change(payload);
  return { ...approval, payload: payload as unknown as ApprovalRequest["payload"] };
}

describe("skill switch approval evidence", () => {
  it("lists the skill and its change from the request the approval stores, for the whole install", () => {
    expect(buildApprovalRequestReviewEvidenceModel(approval)).toEqual({
      targets: ["Skill: planner", "Now: Off", "Switch to: On"],
      targetEntries: [
        { label: "Skill", value: "planner" },
        { label: "Now", value: "Off" },
        { label: "Switch to", value: "On" },
      ],
      commands: [],
      changes: [],
      supporting: [],
      scopeSummary: "Every workspace on this install.",
      consequence: CONSEQUENCE,
    });
  });

  it("says Paused for a pause, and lists a note the change sets", () => {
    const pause = withPayload((payload) => {
      payload.request!.mutation = { skillId: "planner", state: "sleep", note: "Quiet for a week." };
    });
    const model = buildApprovalRequestReviewEvidenceModel({
      ...pause,
      preview: { ...(approval.preview as object), state: "sleep", currentState: "enabled", note: "Quiet for a week." },
    });
    expect(model?.targetEntries).toEqual([
      { label: "Skill", value: "planner" },
      { label: "Now", value: "On" },
      { label: "Switch to", value: "Paused" },
      { label: "Note", value: "Quiet for a week." },
    ]);
  });

  it("leaves out a starting state the preview doesn't name", () => {
    const { currentState: _ignored, ...preview } = approval.preview as Record<string, unknown>;
    expect(buildApprovalRequestReviewEvidenceModel({ ...approval, preview })?.targets).toEqual([
      "Skill: planner",
      "Switch to: On",
    ]);
  });

  // Anything that doesn't agree, or isn't one skill's switch, offers nothing exact to approve.
  it.each<[string, ApprovalRequest]>([
    ["a binding for another skill", withPayload((payload) => (payload.skillLifecycle.subjectId = "writer"))],
    ["a bulk change", withPayload((payload) => (payload.skillLifecycle.action = "skill_state_bulk_set"))],
    ["a binding that isn't the install's", withPayload((payload) => (payload.skillLifecycle.scopeKind = "workspace"))],
    [
      "a state the switch doesn't have",
      {
        ...withPayload(
          (payload) => (payload.request!.mutation = { skillId: "planner", state: "constructor", note: null }),
        ),
        preview: { ...(approval.preview as object), state: "constructor" },
      },
    ],
    ["no stored request", withPayload((payload) => delete payload.request)],
    // The shapes the Gateway's own parse refuses (skill-governance-journey-producer.ts, skill-state-service.ts).
    [
      "a mutation with a key the switch never sends",
      withPayload((payload) => (payload.request!.mutation = { ...payload.request!.mutation, enabled: true })),
    ],
    ["a mutation without its note", withPayload((payload) => delete payload.request!.mutation.note)],
    ["a note that is not text", withPayload((payload) => (payload.request!.mutation.note = 3))],
    ["another binding version", withPayload((payload) => (payload.skillLifecycle.schemaVersion = "v2"))],
    ["a binding with an unknown key", withPayload((payload) => (payload.skillLifecycle.extra = "x"))],
    ["a binding without its request hash", withPayload((payload) => delete payload.skillLifecycle.requestSha256)],
    ["another request version", withPayload((payload) => (payload.request!.schemaVersion = "v2"))],
    ["a request with an unknown key", withPayload((payload) => (payload.request!.extra = "x"))],
    ["a request without its requester", withPayload((payload) => delete payload.request!.requesterId)],
    ["a preview for another skill", { ...approval, preview: { ...(approval.preview as object), skillId: "writer" } }],
    ["a preview for another state", { ...approval, preview: { ...(approval.preview as object), state: "disabled" } }],
  ])("lists nothing exact for %s", (_what, record) => {
    const model = buildApprovalRequestReviewEvidenceModel(record);
    expect(model?.targets ?? []).toEqual([]);
    expect(model?.consequence).not.toBe(CONSEQUENCE);
  });

  it("leaves another kind's approval to its own model", () => {
    const model = buildApprovalRequestReviewEvidenceModel({ ...approval, kind: "file.write" });
    expect(model?.consequence).not.toBe(CONSEQUENCE);
  });
});

/** A changed skill's approval as the Gateway really creates it (skill-state-service.ts). */
const reactivation: ApprovalRequest = {
  ...approval,
  approvalId: "6a1c7e3f-7d2b-4e4f-8c8b-3f2e1d0c9b8a",
  payload: {
    skillLifecycle: {
      schemaVersion: "goatcitadel.skill-lifecycle-approval.v1",
      scopeKind: "global",
      subjectKind: "skill",
      subjectId: "workspace:notes",
      action: "skill_integrity_reactivate",
      requestSha256: "a".repeat(64),
      expectedStateSha256: "b".repeat(64),
    },
    request: {
      schemaVersion: "goatcitadel.skill-lifecycle-request-envelope.v1",
      requesterId: "operator",
      mutation: {
        skillId: "workspace:notes",
        manifestVersion: "goatcitadel.skill-tree.v1",
        treeSha256: "c".repeat(64),
        fileCount: 2,
        totalBytes: 512,
      },
    },
  },
  preview: {
    title: "Approve this skill's changed files",
    action: "skill_integrity_reactivate",
    skillId: "workspace:notes",
    skillName: "Meeting notes",
    treeSha256: "c".repeat(64),
    fileCount: 2,
    totalBytes: 512,
  },
};

const REACTIVATION_CONSEQUENCE = "Approve the changed files of Meeting notes so the AI can use it again.";

/** The changed skill's approval with a copy of its payload changed by `change`. */
function reactivationWith(change: (payload: StoredPayload) => void): ApprovalRequest {
  const payload = structuredClone(reactivation.payload) as unknown as StoredPayload;
  change(payload);
  return { ...reactivation, payload: payload as unknown as ApprovalRequest["payload"] };
}

describe("changed skill approval evidence", () => {
  it("names the skill and the files the approval binds, for the whole install", () => {
    const model = buildApprovalRequestReviewEvidenceModel(reactivation);
    expect(model).toEqual({
      targets: ["Skill: Meeting notes", "Files: 2 files, 512 bytes", `Content hash: ${"c".repeat(12)}`],
      targetEntries: [
        { label: "Skill", value: "Meeting notes" },
        { label: "Files", value: "2 files, 512 bytes" },
        { label: "Content hash", value: "c".repeat(12) },
      ],
      commands: [],
      changes: [],
      supporting: [],
      scopeSummary: "Every workspace on this install.",
      consequence: REACTIVATION_CONSEQUENCE,
    });
    expect(skillIntegrityReactivationApprovalEvidence(reactivation)).toEqual(model);
    // The switch's own reader never reads it as a switch change.
    expect(skillStateApprovalEvidence(reactivation)).toBeNull();
    expect(skillIntegrityReactivationApprovalEvidence(approval)).toBeNull();
  });

  it("names the skill by its id when the preview has no name, and says one file", () => {
    const { skillName: _ignored, ...preview } = reactivation.preview as Record<string, unknown>;
    const oneFile = reactivationWith((payload) => (payload.request!.mutation.fileCount = 1));
    const model = buildApprovalRequestReviewEvidenceModel({ ...oneFile, preview: { ...preview, fileCount: 1 } });
    expect(model?.targetEntries).toEqual([
      { label: "Skill", value: "workspace:notes" },
      { label: "Files", value: "1 file, 512 bytes" },
      { label: "Content hash", value: "c".repeat(12) },
    ]);
    expect(model?.consequence).toBe("Approve the changed files of workspace:notes so the AI can use it again.");
  });

  it.each<[string, ApprovalRequest]>([
    ["a binding for another skill", reactivationWith((payload) => (payload.skillLifecycle.subjectId = "writer"))],
    ["a binding for a batch", reactivationWith((payload) => (payload.skillLifecycle.subjectKind = "skill_batch"))],
    ["another binding version", reactivationWith((payload) => (payload.skillLifecycle.schemaVersion = "v2"))],
    [
      "a mutation with a key the Gateway never sends",
      reactivationWith((payload) => (payload.request!.mutation = { ...payload.request!.mutation, state: "enabled" })),
    ],
    ["a mutation without its hash", reactivationWith((payload) => delete payload.request!.mutation.treeSha256)],
    ["a hash that isn't one", reactivationWith((payload) => (payload.request!.mutation.treeSha256 = "not-a-hash"))],
    [
      "another manifest version",
      reactivationWith((payload) => (payload.request!.mutation.manifestVersion = "goatcitadel.skill-tree.v2")),
    ],
    ["a negative file count", reactivationWith((payload) => (payload.request!.mutation.fileCount = -1))],
    ["a fractional size", reactivationWith((payload) => (payload.request!.mutation.totalBytes = 1.5))],
    ["no stored request", reactivationWith((payload) => delete payload.request)],
    [
      "a preview for another skill",
      { ...reactivation, preview: { ...(reactivation.preview as object), skillId: "writer" } },
    ],
    [
      "a preview for other files",
      { ...reactivation, preview: { ...(reactivation.preview as object), treeSha256: "d".repeat(64) } },
    ],
  ])("lists nothing exact for %s", (_what, record) => {
    const model = buildApprovalRequestReviewEvidenceModel(record);
    expect(model?.targets ?? []).toEqual([]);
    expect(model?.consequence).not.toBe(REACTIVATION_CONSEQUENCE);
    expect(skillIntegrityReactivationApprovalEvidence(record)).toBeNull();
  });
});
