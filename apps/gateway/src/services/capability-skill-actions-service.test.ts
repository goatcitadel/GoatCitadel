import { describe, expect, it, vi } from "vitest";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
  type ApprovalRequest,
  type CapabilitySkillOperationRequest,
  type CapabilitySkillReviewRequest,
  type DeploymentProfile,
  type SkillRuntimeState,
} from "@goatcitadel/contracts";
import {
  CapabilitySkillActionsService,
  CapabilitySkillSourceRefusedError,
  OPERATOR_SKILL_SKIP_NOTES,
  LEFTOVER_REFUSAL_MESSAGES,
  newestLeftoverCheck,
  type CapabilitySkillActionSources,
  type CapabilitySkillLifecycleRead,
  type OperatorSkillSkipReason,
  type PluginSkillListing,
  type SkillHubSettlementRead,
} from "./capability-skill-actions-service.js";
import { ApprovalExpiredAfterCommitError } from "./approval-lifecycle-service.js";
import { PLUGIN_SKILL_STEP_DECLINED_NOTE } from "./plugin-owned-refusal.js";
import { hubApproval, hubItem } from "./capability-skill-install.test-support.js";
import type { SkillHubOperatorApprovalSummary } from "./skill-hub-operator-service.js";
import type { SkillLifecyclePendingApproval, SkillStateMutationOutcome } from "./skill-state-service.js";

const ACTOR = "operator-1";
const SKILL = "bundled:research";
const SKILL_X = "extra:meeting-notes";

function pending(status: SkillLifecyclePendingApproval["status"] = "pending"): SkillStateMutationOutcome {
  return {
    pendingApproval: {
      approvalId: "approval-1",
      status,
      kind: "skill.lifecycle",
      action: "skill_state_set",
      subjectKind: "skill",
      subjectId: SKILL,
      requestSha256: "a".repeat(64),
      expectedStateSha256: "b".repeat(64),
      createdAt: "2026-10-28T00:00:00.000Z",
      replayed: status !== "pending",
      skillIds: [SKILL],
    },
  };
}

type ApprovalRead = Pick<ApprovalRequest, "kind" | "preview" | "status">;

/** The approval as the Inbox reads it. By default it was made while the skill was on. */
const approvalRead = (overrides: Partial<ApprovalRead> = {}): ApprovalRead => ({
  kind: "skill.lifecycle",
  status: "pending",
  preview: { title: "Approve skill state change", skillId: SKILL, currentState: "enabled" },
  ...overrides,
});

function sources(overrides: Partial<CapabilitySkillActionSources> = {}) {
  return {
    setSkillState: vi.fn(async (): Promise<SkillStateMutationOutcome> => pending()),
    resolveApproval: vi.fn(async () => ({})),
    readApproval: vi.fn(async (): Promise<ApprovalRead> => approvalRead()),
    appendApprovalAudit: vi.fn(async () => undefined),
    deploymentProfile: vi.fn((): DeploymentProfile => "trusted_local"),
    readApprovalSkipSetting: vi.fn(async () => false),
    reviewSkillHubSource: vi.fn(async () => ({ snapshot: { snapshotId: "skill-hub-review-1" }, replayed: false })),
    listSkillHub: vi.fn(async () => ({ items: [hubItem()] })),
    createSkillHubApproval: vi.fn(async () => ({ approval: hubApproval("install_inactive", "pending") })),
    // An ordinary check: not one a plugin brought, so no plugin record is read.
    findSkillHubSnapshot: vi.fn(async () => ({
      sourceProvider: "local",
      sourceRef: "skills/import-packs/himalaya",
      workspaceId: "default",
    })),
    listPluginRecords: vi.fn(async () => []),
    readSkillLifecycle: vi.fn(async (): Promise<CapabilitySkillLifecycleRead | undefined> => undefined),
    listSkillsRemovedWithPlugins: vi.fn(async (): Promise<ReadonlySet<string>> => new Set()),
    findSkillHubSettlement: vi.fn(async (): Promise<SkillHubSettlementRead | undefined> => undefined),
    findLeftoverCheck: vi.fn(async (): Promise<string | undefined> => undefined),
    listRemovedPlugins: vi.fn(async () => []),
    requestSkillIntegrityReactivation: vi.fn(async () => reactivationPending()),
    ...overrides,
  } satisfies CapabilitySkillActionSources;
}

const SKILL_W = "workspace:meeting-notes";

/** The owner's approval for a changed skill's files: one skill, and nothing for the switch to read. */
function reactivationPending(status: SkillLifecyclePendingApproval["status"] = "pending") {
  return {
    pendingApproval: {
      ...pending(status).pendingApproval!,
      approvalId: "approval-r",
      action: "skill_integrity_reactivate" as const,
      subjectId: SKILL_W,
      skillIds: [SKILL_W],
    },
  };
}

const request = (state: SkillRuntimeState) => ({
  workspaceId: "default",
  skillId: SKILL,
  state,
  expectedRevision: 3,
  actorId: ACTOR,
});

describe("CapabilitySkillActionsService", () => {
  it.each([
    ["remote_hardened", "on", "enabled", "waiting", undefined],
    ["remote_hardened", "on", "disabled", "waiting", undefined],
    ["remote_hardened", "off", "sleep", "waiting", undefined],
    ["trusted_local", "on", "enabled", "approved", "setting"],
    ["trusted_local", "on", "disabled", "approved", "setting"],
    ["local_dev", "on", "sleep", "approved", "setting"],
    ["trusted_local", "off", "disabled", "approved", "tightening"],
    ["local_dev", "off", "sleep", "approved", "tightening"],
    ["trusted_local", "off", "enabled", "waiting", undefined],
    ["local_dev", "off", "enabled", "waiting", undefined],
  ] as const)(
    "%s with the setting %s, switching to %s, is %s",
    async (profile, setting, state, status, reason: OperatorSkillSkipReason | undefined) => {
      const parts = sources({
        deploymentProfile: vi.fn((): DeploymentProfile => profile),
        readApprovalSkipSetting: vi.fn(async () => setting === "on"),
      });

      const outcome = await new CapabilitySkillActionsService(parts).setState(request(state));

      expect(outcome).toEqual({ status, approvalId: "approval-1" });
      // The owner is always asked first, with the operator as the requester and no note.
      expect(parts.setSkillState).toHaveBeenCalledWith(SKILL, state, { expectedRevision: 3, requesterId: ACTOR });
      if (reason) {
        expect(parts.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-1", {
          decision: "approve",
          resolvedBy: ACTOR,
          resolutionNote: OPERATOR_SKILL_SKIP_NOTES[reason],
        });
      } else {
        expect(parts.resolveApproval).not.toHaveBeenCalled();
        expect(parts.appendApprovalAudit).not.toHaveBeenCalled();
      }
      // remote_hardened always asks, so its setting is never even read.
      expect(parts.readApprovalSkipSetting).toHaveBeenCalledTimes(profile === "remote_hardened" ? 0 : 1);
    },
  );

  // Pausing gives power back when the skill is off, since a paused skill can still be used when it is named or matched
  // confidently. The state it is in comes from the approval the owner just made (Ruling R10).
  describe("pausing with the setting off", () => {
    it.each([
      ["on", "approved", "enabled"],
      ["off", "waiting", "disabled"],
    ] as const)("pausing a skill that is %s is %s", async (_label, status, currentState) => {
      const parts = sources({ readApproval: vi.fn(async () => approvalRead({ preview: { currentState } })) });

      const outcome = await new CapabilitySkillActionsService(parts).setState(request("sleep"));

      expect(outcome).toEqual({ status, approvalId: "approval-1" });
      expect(parts.readApproval).toHaveBeenCalledExactlyOnceWith("approval-1");
      if (status === "approved") {
        expect(parts.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-1", {
          decision: "approve",
          resolvedBy: ACTOR,
          resolutionNote: OPERATOR_SKILL_SKIP_NOTES.tightening,
        });
      } else {
        expect(parts.resolveApproval).not.toHaveBeenCalled();
        expect(parts.appendApprovalAudit).not.toHaveBeenCalled();
      }
    });

    it("waits when the approval doesn't say what state the skill was in", async () => {
      const parts = sources({ readApproval: vi.fn(async () => approvalRead({ preview: {} })) });

      const outcome = await new CapabilitySkillActionsService(parts).setState(request("sleep"));

      expect(outcome).toEqual({ status: "waiting", approvalId: "approval-1" });
      expect(parts.resolveApproval).not.toHaveBeenCalled();
    });

    it("waits, and logs why, when the approval can't be read", async () => {
      const failure = new Error("approval store locked");
      const reportFailure = vi.fn();
      const parts = sources({
        readApproval: vi.fn(async (): Promise<ApprovalRead> => {
          throw failure;
        }),
      });

      const outcome = await new CapabilitySkillActionsService(parts, reportFailure).setState(request("sleep"));

      expect(outcome).toEqual({ status: "waiting", approvalId: "approval-1" });
      expect(reportFailure).toHaveBeenCalledExactlyOnceWith("current_state", failure);
      expect(parts.resolveApproval).not.toHaveBeenCalled();
      expect(parts.appendApprovalAudit).not.toHaveBeenCalled();
    });

    it("never needs the state to turn a skill off", async () => {
      const parts = sources({ readApproval: vi.fn(async () => approvalRead({ preview: { currentState: "sleep" } })) });

      const outcome = await new CapabilitySkillActionsService(parts).setState(request("disabled"));

      expect(outcome).toEqual({ status: "approved", approvalId: "approval-1" });
      expect(parts.readApproval).not.toHaveBeenCalled();
    });

    it("never reads it with the setting on, or on a remote_hardened install", async () => {
      const withSetting = sources({
        readApprovalSkipSetting: vi.fn(async () => true),
        readApproval: vi.fn(async () => approvalRead({ preview: { currentState: "disabled" } })),
      });
      const hardened = sources({ deploymentProfile: vi.fn((): DeploymentProfile => "remote_hardened") });

      // The setting covers pausing an off skill too: with it on, every switch from here applies without asking.
      expect(await new CapabilitySkillActionsService(withSetting).setState(request("sleep"))).toEqual({
        status: "approved",
        approvalId: "approval-1",
      });
      expect(await new CapabilitySkillActionsService(hardened).setState(request("sleep"))).toEqual({
        status: "waiting",
        approvalId: "approval-1",
      });
      expect(withSetting.readApproval).not.toHaveBeenCalled();
      expect(hardened.readApproval).not.toHaveBeenCalled();
    });
  });

  it("returns unchanged when the skill is already in that state", async () => {
    const parts = sources({
      setSkillState: vi.fn(
        async (): Promise<SkillStateMutationOutcome> => ({
          pendingApproval: null,
          noMutationRequired: true,
          skillState: { skillId: SKILL, state: "disabled", revision: 3, updatedAt: "2026-10-28T00:00:00.000Z" },
        }),
      ),
      readApprovalSkipSetting: vi.fn(async () => true),
    });

    const outcome = await new CapabilitySkillActionsService(parts).setState(request("disabled"));

    expect(outcome).toEqual({ status: "unchanged" });
    expect(parts.readApprovalSkipSetting).not.toHaveBeenCalled();
    expect(parts.resolveApproval).not.toHaveBeenCalled();
    expect(parts.appendApprovalAudit).not.toHaveBeenCalled();
  });

  it("passes the owner's refusal through unchanged and resolves nothing", async () => {
    const refusal = new ConflictError({
      code: "WRITE_CONFLICT",
      message: "runtime_skill bundled:research changed since revision 3",
    });
    const parts = sources({
      setSkillState: vi.fn(async (): Promise<SkillStateMutationOutcome> => {
        throw refusal;
      }),
      readApprovalSkipSetting: vi.fn(async () => true),
    });

    await expect(new CapabilitySkillActionsService(parts).setState(request("enabled"))).rejects.toBe(refusal);
    expect(parts.resolveApproval).not.toHaveBeenCalled();
    expect(parts.appendApprovalAudit).not.toHaveBeenCalled();
  });

  it("keeps waiting when resolving fails", async () => {
    const failure = new Error("Approval approval-1 is already resolved");
    const reportFailure = vi.fn();
    const parts = sources({
      readApprovalSkipSetting: vi.fn(async () => true),
      resolveApproval: vi.fn(async () => {
        throw failure;
      }),
    });

    const outcome = await new CapabilitySkillActionsService(parts, reportFailure).setState(request("enabled"));

    // The approval is still in the Inbox for the operator; the real error goes to the server log.
    expect(outcome).toEqual({ status: "waiting", approvalId: "approval-1" });
    expect(reportFailure).toHaveBeenCalledExactlyOnceWith("resolve", failure);
    expect(parts.appendApprovalAudit).not.toHaveBeenCalled();
  });

  it("answers declined and expired when the approval ran out of time as the skip approved it", async () => {
    const reportFailure = vi.fn();
    const parts = sources({
      readApprovalSkipSetting: vi.fn(async () => true),
      // The approval owner committed the expiry check's rejection, then says so.
      resolveApproval: vi.fn(async () => {
        throw new ApprovalExpiredAfterCommitError("approval-1");
      }),
    });

    const outcome = await new CapabilitySkillActionsService(parts, reportFailure).setState(request("enabled"));

    expect(outcome).toEqual({ status: "declined", approvalId: "approval-1", expired: true });
    expect(parts.appendApprovalAudit).not.toHaveBeenCalled();
    expect(reportFailure).not.toHaveBeenCalled();
  });

  it("records operator_approval_skipped with the reason", async () => {
    const parts = sources();

    await new CapabilitySkillActionsService(parts).setState(request("sleep"));

    expect(parts.appendApprovalAudit).toHaveBeenCalledExactlyOnceWith("operator_approval_skipped", {
      approvalId: "approval-1",
      kind: "skill.lifecycle",
      reason: "tightening",
      actorId: ACTOR,
    });
    // The audit line follows the approval it describes.
    expect(parts.resolveApproval.mock.invocationCallOrder[0]).toBeLessThan(
      parts.appendApprovalAudit.mock.invocationCallOrder[0]!,
    );
  });

  it("still reports the change approved when the audit line can't be written", async () => {
    const failure = new Error("disk full");
    const reportFailure = vi.fn();
    const parts = sources({
      appendApprovalAudit: vi.fn(async () => {
        throw failure;
      }),
    });

    const outcome = await new CapabilitySkillActionsService(parts, reportFailure).setState(request("disabled"));

    // The approval itself records who approved it and why; the audit line is a second record.
    expect(outcome).toEqual({ status: "approved", approvalId: "approval-1" });
    expect(reportFailure).toHaveBeenCalledExactlyOnceWith("audit", failure);
  });

  it("counts a setting it can't read as off", async () => {
    const failure = new Error("settings store locked");
    const reportFailure = vi.fn();
    const unreadable = vi.fn(async (): Promise<boolean> => {
      throw failure;
    });
    const service = new CapabilitySkillActionsService(sources({ readApprovalSkipSetting: unreadable }), reportFailure);

    expect(await service.setState(request("enabled"))).toEqual({ status: "waiting", approvalId: "approval-1" });
    // Switching off only takes power away, so it applies whatever the setting says.
    expect(await service.setState(request("disabled"))).toEqual({ status: "approved", approvalId: "approval-1" });
    expect(reportFailure).toHaveBeenCalledWith("approval_skip", failure);
  });

  // The owner's approval ids follow from the request, so asking again for the same change hands back the approval it
  // already made while it waits or once it is approved; after a decline the owner makes a fresh one instead.
  describe("when the same request was already approved", () => {
    it("answers approved for a replayed approved approval, with no second audit line", async () => {
      const parts = sources({
        setSkillState: vi.fn(async (): Promise<SkillStateMutationOutcome> => pending("approved")),
        readApprovalSkipSetting: vi.fn(async () => true),
      });

      const outcome = await new CapabilitySkillActionsService(parts).setState(request("enabled"));

      expect(outcome).toEqual({ status: "approved", approvalId: "approval-1" });
      expect(parts.resolveApproval).not.toHaveBeenCalled();
      expect(parts.appendApprovalAudit).not.toHaveBeenCalled();
      expect(parts.readApproval).not.toHaveBeenCalled();
      expect(parts.readApprovalSkipSetting).not.toHaveBeenCalled();
    });
  });
});

describe("CapabilitySkillActionsService.reactivate", () => {
  const SHOWN_TREE = "fe".repeat(32);
  const ask = { skillId: SKILL_W, expectedTreeSha256: SHOWN_TREE, actorId: ACTOR };

  it.each([
    ["trusted_local", "on", "approved"],
    ["local_dev", "on", "approved"],
    ["trusted_local", "off", "waiting"],
    ["local_dev", "off", "waiting"],
    ["remote_hardened", "on", "waiting"],
    ["remote_hardened", "off", "waiting"],
  ] as const)("%s with the setting %s is %s", async (profile, setting, status) => {
    const parts = sources({
      deploymentProfile: vi.fn((): DeploymentProfile => profile),
      readApprovalSkipSetting: vi.fn(async () => setting === "on"),
    });

    const outcome = await new CapabilitySkillActionsService(parts).reactivate(ask);

    expect(outcome).toEqual({ status, approvalId: "approval-r" });
    // The owner is always asked first, for the files the operator was shown, with the operator as the requester.
    expect(parts.requestSkillIntegrityReactivation).toHaveBeenCalledExactlyOnceWith(SKILL_W, SHOWN_TREE, {
      requesterId: ACTOR,
    });
    expect(parts.setSkillState).not.toHaveBeenCalled();
    if (status === "approved") {
      expect(parts.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-r", {
        decision: "approve",
        resolvedBy: ACTOR,
        resolutionNote: OPERATOR_SKILL_SKIP_NOTES.setting,
      });
      expect(parts.appendApprovalAudit).toHaveBeenCalledExactlyOnceWith("operator_approval_skipped", {
        approvalId: "approval-r",
        kind: "skill.lifecycle",
        reason: "setting",
        actorId: ACTOR,
      });
    } else {
      expect(parts.resolveApproval).not.toHaveBeenCalled();
      expect(parts.appendApprovalAudit).not.toHaveBeenCalled();
    }
    // remote_hardened always asks, so its setting is never read.
    expect(parts.readApprovalSkipSetting).toHaveBeenCalledTimes(profile === "remote_hardened" ? 0 : 1);
  });

  it("is never a tightening: giving the AI a skill back always asks without the setting", async () => {
    const parts = sources({
      readApproval: vi.fn(async (): Promise<ApprovalRead> => approvalRead({ preview: { currentState: "enabled" } })),
    });

    expect(await new CapabilitySkillActionsService(parts).reactivate(ask)).toEqual({
      status: "waiting",
      approvalId: "approval-r",
    });
    expect(parts.readApproval).not.toHaveBeenCalled();
    expect(parts.resolveApproval).not.toHaveBeenCalled();
  });

  it("answers approved for an approval already approved, and resolves nothing again", async () => {
    const parts = sources({
      requestSkillIntegrityReactivation: vi.fn(async () => reactivationPending("approved")),
      readApprovalSkipSetting: vi.fn(async () => true),
    });

    expect(await new CapabilitySkillActionsService(parts).reactivate(ask)).toEqual({
      status: "approved",
      approvalId: "approval-r",
    });
    expect(parts.resolveApproval).not.toHaveBeenCalled();
    expect(parts.appendApprovalAudit).not.toHaveBeenCalled();
  });

  it("keeps waiting when resolving fails, and answers declined when the approval ran out of time", async () => {
    const failure = new Error("Approval approval-r is already resolved");
    const reportFailure = vi.fn();
    const failing = sources({
      readApprovalSkipSetting: vi.fn(async () => true),
      resolveApproval: vi.fn(async () => {
        throw failure;
      }),
    });
    expect(await new CapabilitySkillActionsService(failing, reportFailure).reactivate(ask)).toEqual({
      status: "waiting",
      approvalId: "approval-r",
    });
    expect(reportFailure).toHaveBeenCalledExactlyOnceWith("resolve", failure);

    const expiring = sources({
      readApprovalSkipSetting: vi.fn(async () => true),
      resolveApproval: vi.fn(async () => {
        throw new ApprovalExpiredAfterCommitError("approval-r");
      }),
    });
    expect(await new CapabilitySkillActionsService(expiring).reactivate(ask)).toEqual({
      status: "declined",
      approvalId: "approval-r",
      expired: true,
    });
    expect(expiring.appendApprovalAudit).not.toHaveBeenCalled();
  });

  it("passes the owner's refusal through unchanged and resolves nothing", async () => {
    const refusal = new ConflictError({
      message: "Only a workspace or managed skill whose files changed can be approved again.",
      details: { reason: "not_reactivatable" },
    });
    const parts = sources({
      readApprovalSkipSetting: vi.fn(async () => true),
      requestSkillIntegrityReactivation: vi.fn(async () => {
        throw refusal;
      }),
    });

    await expect(new CapabilitySkillActionsService(parts).reactivate(ask)).rejects.toBe(refusal);
    expect(parts.resolveApproval).not.toHaveBeenCalled();
  });
});

const review = (source: CapabilitySkillReviewRequest["source"]) => ({
  workspaceId: "default",
  source,
  idempotencyKey: "check-1",
  actorId: ACTOR,
});

describe("CapabilitySkillActionsService.checkSource", () => {
  it("checks a shipped pack the way the pack review does, and reads where it stands", async () => {
    const parts = sources();

    const checked = await new CapabilitySkillActionsService(parts).checkSource(
      review({ kind: "pack", packId: "himalaya" }),
    );

    expect(parts.reviewSkillHubSource).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "default",
      packId: "himalaya",
      idempotencyKey: "check-1",
      actorId: ACTOR,
    });
    expect(parts.listSkillHub).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "default",
      snapshotIds: ["skill-hub-review-1"],
    });
    expect(checked).toEqual({
      replayed: false,
      install: expect.objectContaining({
        snapshotId: "skill-hub-review-1",
        step: "check_passed",
        source: { kind: "pack", packId: "himalaya" },
      }),
    });
    // A check asks for nothing and approves nothing.
    expect(parts.createSkillHubApproval).not.toHaveBeenCalled();
    expect(parts.resolveApproval).not.toHaveBeenCalled();
  });

  it.each([
    "https://github.com/example/notes",
    "https://GitLab.com/example/notes",
    // An address ending in /skill.md would otherwise be read as a hosted bundle, which skips the trusted-host check.
    "https://codeberg.org/example/notes/raw/branch/main/skill.md",
  ])("reviews a Git address as git_url even when it ends in /skill.md: %s", async (sourceRef) => {
    const parts = sources({
      listSkillHub: vi.fn(async () => ({
        items: [hubItem({ snapshot: { sourceType: "git_url", sourceRef } })],
      })),
    });

    await new CapabilitySkillActionsService(parts).checkSource(review({ kind: "git", sourceRef }));

    expect(parts.reviewSkillHubSource).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "default",
      sourceRef,
      sourceType: "git_url",
      idempotencyKey: "check-1",
      actorId: ACTOR,
    });
  });

  it.each([
    "https://example.com/team/notes",
    "https://www.github.com/example/notes",
    "https://github.com:8443/example/notes",
    "http://github.com/example/notes",
    "ssh://git@github.com/example/notes",
    "git@github.com:example/notes.git",
    "github.com/example/notes",
  ])("refuses a Git host outside the trusted forges before reviewing: %s", async (sourceRef) => {
    const parts = sources();

    const refusal = await new CapabilitySkillActionsService(parts)
      .checkSource(review({ kind: "git", sourceRef }))
      .catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(CapabilitySkillSourceRefusedError);
    expect(refusal).toMatchObject({
      reason: "UNTRUSTED_GIT_HOST",
      message: "GoatCitadel installs skills only from GitHub, GitLab, Bitbucket or Codeberg.",
    });
    expect(parts.reviewSkillHubSource).not.toHaveBeenCalled();
  });

  it.each([
    ["UNKNOWN_FRONTMATTER_DIMENSION", "UNKNOWN_FRONTMATTER_DIMENSION"],
    ["BUNDLE_MANIFEST_INVALID", "BUNDLE_MANIFEST_INVALID"],
    ["PROMPT_INJECTION_DETECTED", "PROMPT_INJECTION_DETECTED"],
    // The source itself: unsafe, unreadable or not allowed, all reported on the field they came in.
    ["sourceRef", "SOURCE_REFUSED"],
    ["packId", "SOURCE_REFUSED"],
  ])("keeps the review's reason code on a rejected source (%s)", async (field, reason) => {
    const rejection = new ValidationError({ field, message: "Skill Hub review refused it." });
    const parts = sources({
      reviewSkillHubSource: vi.fn(async (): Promise<never> => {
        throw rejection;
      }),
    });

    const refusal = await new CapabilitySkillActionsService(parts)
      .checkSource(review({ kind: "pack", packId: "himalaya" }))
      .catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(CapabilitySkillSourceRefusedError);
    expect(refusal).toMatchObject({ reason, cause: rejection });
    // Plain words only: never the owner's message, which names Skill Hub.
    expect((refusal as Error).message).not.toContain("Skill Hub");
    expect(parts.listSkillHub).not.toHaveBeenCalled();
  });

  it("passes anything else the review throws through unchanged", async () => {
    const conflict = new ConflictError({ code: "WRITE_CONFLICT", message: "key bound to other material" });
    const parts = sources({
      reviewSkillHubSource: vi.fn(async (): Promise<never> => {
        throw conflict;
      }),
    });

    await expect(
      new CapabilitySkillActionsService(parts).checkSource(review({ kind: "pack", packId: "himalaya" })),
    ).rejects.toBe(conflict);
  });

  it("returns the older check for an idempotent review replay after 100 newer checks", async () => {
    const older = hubItem({ snapshotId: "check-older" });
    const newer = Array.from({ length: 100 }, (_, index) => hubItem({ snapshotId: `check-newer-${index}` }));
    const listSkillHub = vi.fn(
      async ({
        workspaceId,
        limit,
        snapshotIds,
      }: {
        workspaceId: string;
        limit?: number;
        snapshotIds?: readonly string[];
      }) => ({
        items:
          workspaceId !== "default"
            ? []
            : snapshotIds
              ? [...newer, older].filter((item) => snapshotIds.includes(item.snapshotId))
              : [...newer, older].slice(0, limit),
      }),
    );
    const parts = sources({
      reviewSkillHubSource: vi.fn(async () => ({ snapshot: { snapshotId: older.snapshotId }, replayed: true })),
      listSkillHub,
    });
    const service = new CapabilitySkillActionsService(parts);

    await expect(service.checkSource(review({ kind: "pack", packId: "himalaya" }))).resolves.toMatchObject({
      replayed: true,
      install: { snapshotId: older.snapshotId, step: "check_passed" },
    });
    expect(parts.reviewSkillHubSource).toHaveBeenCalledOnce();
    expect(listSkillHub).toHaveBeenCalledExactlyOnceWith({ workspaceId: "default", snapshotIds: [older.snapshotId] });
    expect(parts.createSkillHubApproval).not.toHaveBeenCalled();
    expect(parts.resolveApproval).not.toHaveBeenCalled();
  });

  it("answers plainly when the new check can't be read back", async () => {
    const parts = sources({ listSkillHub: vi.fn(async () => ({ items: [] })) });

    await expect(
      new CapabilitySkillActionsService(parts).checkSource(review({ kind: "pack", packId: "himalaya" })),
    ).rejects.toMatchObject({ httpStatus: 503, message: "This skill's check can't be read right now." });
  });
});

const step = (operationKind: CapabilitySkillOperationRequest["operationKind"]) => ({
  workspaceId: "default",
  snapshotId: "skill-hub-review-1",
  operationKind,
  actorId: ACTOR,
});

describe("CapabilitySkillActionsService.requestStep", () => {
  it.each([
    ["trusted_local", "on", "approved"],
    ["local_dev", "on", "approved"],
    ["trusted_local", "off", "waiting"],
    ["remote_hardened", "on", "waiting"],
    ["remote_hardened", "off", "waiting"],
  ] as const)("%s with the setting %s is %s", async (profile, setting, status) => {
    const parts = sources({
      deploymentProfile: vi.fn((): DeploymentProfile => profile),
      readApprovalSkipSetting: vi.fn(async () => setting === "on"),
    });

    const outcome = await new CapabilitySkillActionsService(parts).requestStep(step("install_inactive"));

    expect(outcome).toEqual({ status, approvalId: "approval-install_inactive" });
    // The Hub's own approval owner is always asked first, with the operator as the requester.
    expect(parts.createSkillHubApproval).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "default",
      snapshotId: "skill-hub-review-1",
      operationKind: "install_inactive",
      actorId: ACTOR,
    });
    if (status === "approved") {
      expect(parts.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-install_inactive", {
        decision: "approve",
        resolvedBy: ACTOR,
        resolutionNote: OPERATOR_SKILL_SKIP_NOTES.setting,
      });
      expect(parts.appendApprovalAudit).toHaveBeenCalledExactlyOnceWith("operator_approval_skipped", {
        approvalId: "approval-install_inactive",
        kind: "skill_hub.lifecycle",
        reason: "setting",
        actorId: ACTOR,
      });
    } else {
      expect(parts.resolveApproval).not.toHaveBeenCalled();
      expect(parts.appendApprovalAudit).not.toHaveBeenCalled();
    }
    // remote_hardened always asks, so its setting is never even read.
    expect(parts.readApprovalSkipSetting).toHaveBeenCalledTimes(profile === "remote_hardened" ? 0 : 1);
  });

  it("always asks under remote_hardened, for either step", async () => {
    for (const operationKind of ["install_inactive", "activate"] as const) {
      const parts = sources({
        deploymentProfile: vi.fn((): DeploymentProfile => "remote_hardened"),
        readApprovalSkipSetting: vi.fn(async () => true),
        createSkillHubApproval: vi.fn(async () => ({ approval: hubApproval(operationKind, "pending") })),
      });

      const outcome = await new CapabilitySkillActionsService(parts).requestStep(step(operationKind));

      expect(outcome).toEqual({ status: "waiting", approvalId: `approval-${operationKind}` });
      expect(parts.resolveApproval).not.toHaveBeenCalled();
      expect(parts.readApprovalSkipSetting).not.toHaveBeenCalled();
    }
  });

  it("answers approved for an approval the owner already approved, with no second skip", async () => {
    const parts = sources({
      readApprovalSkipSetting: vi.fn(async () => true),
      createSkillHubApproval: vi.fn(async () => ({ approval: hubApproval("activate", "approved") })),
    });

    const outcome = await new CapabilitySkillActionsService(parts).requestStep(step("activate"));

    expect(outcome).toEqual({ status: "approved", approvalId: "approval-activate" });
    expect(parts.resolveApproval).not.toHaveBeenCalled();
    expect(parts.appendApprovalAudit).not.toHaveBeenCalled();
    expect(parts.readApprovalSkipSetting).not.toHaveBeenCalled();
  });

  it("keeps waiting, and logs why, when resolving fails", async () => {
    const failure = new Error("approval store locked");
    const reportFailure = vi.fn();
    const parts = sources({
      readApprovalSkipSetting: vi.fn(async () => true),
      resolveApproval: vi.fn(async () => {
        throw failure;
      }),
    });

    const outcome = await new CapabilitySkillActionsService(parts, reportFailure).requestStep(step("install_inactive"));

    expect(outcome).toEqual({ status: "waiting", approvalId: "approval-install_inactive" });
    expect(reportFailure).toHaveBeenCalledExactlyOnceWith("resolve", failure);
    expect(parts.appendApprovalAudit).not.toHaveBeenCalled();
  });

  it("passes the owner's guard refusal through, with its blockers, and resolves nothing", async () => {
    const refusal = new ConflictError({
      code: "STATE_CONFLICT",
      message: "Skill Hub install_inactive is blocked: SOURCE_ALREADY_INSTALLED.",
      details: { blockers: ["SOURCE_ALREADY_INSTALLED"], snapshotId: "skill-hub-review-1" },
    });
    const parts = sources({
      readApprovalSkipSetting: vi.fn(async () => true),
      createSkillHubApproval: vi.fn(async (): Promise<{ approval: SkillHubOperatorApprovalSummary }> => {
        throw refusal;
      }),
    });

    await expect(new CapabilitySkillActionsService(parts).requestStep(step("install_inactive"))).rejects.toBe(refusal);
    expect(parts.resolveApproval).not.toHaveBeenCalled();
    expect(parts.appendApprovalAudit).not.toHaveBeenCalled();
  });

  describe("on a plugin's skill whose plugin is uninstalled while the step is asked for (F6)", () => {
    const listed: PluginSkillListing = {
      pluginId: "meeting-tools",
      name: "Meeting tools",
      installPlanId: "plan-meeting-tools",
      workspaceId: "default",
      state: "installed",
      pieces: [{ pieceId: "notes", kind: "skill", owned: true, skillSnapshotId: "skill-hub-review-1" }],
    };
    const pluginStep = (
      afterApproval: readonly PluginSkillListing[] | Error,
      overrides: Partial<CapabilitySkillActionSources> = {},
    ) =>
      sources({
        readApprovalSkipSetting: vi.fn(async () => true),
        createSkillHubApproval: vi.fn(async () => ({ approval: hubApproval("activate", "pending") })),
        findSkillHubSnapshot: vi.fn(async () => ({
          sourceProvider: "goatcitadel_plugin",
          sourceRef: `plugin:meeting-tools/notes@commit:${"c".repeat(40)}`,
          workspaceId: "default",
        })),
        // The first read gives the pass; the read once the approval exists sees what the uninstall did meanwhile.
        listPluginRecords: vi
          .fn(async (): Promise<readonly PluginSkillListing[]> => [listed])
          .mockResolvedValueOnce([listed])
          .mockImplementationOnce(async () => {
            if (afterApproval instanceof Error) throw afterApproval;
            return afterApproval;
          }),
        ...overrides,
      });

    it.each<[string, readonly PluginSkillListing[]]>([
      ["its record was removed", []],
      ["its uninstall began", [{ ...listed, state: "uninstalling" }]],
      ["another install replaced the same check", [{ ...listed, installPlanId: "other-install" }]],
    ])("declines the step as the operator, never approves it, when %s", async (_case, afterApproval) => {
      const parts = pluginStep(afterApproval);

      await expect(new CapabilitySkillActionsService(parts).requestStep(step("activate"))).rejects.toMatchObject({
        httpStatus: 409,
        code: "PLUGIN_OWNED",
        message: "This skill came with a plugin. Install the plugin to use it.",
      });
      expect(parts.createSkillHubApproval).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        pluginPass: { pluginId: "meeting-tools", installPlanId: "plan-meeting-tools" },
      });
      expect(parts.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-activate", {
        decision: "reject",
        resolvedBy: ACTOR,
        resolutionNote: PLUGIN_SKILL_STEP_DECLINED_NOTE,
      });
      expect(parts.appendApprovalAudit).not.toHaveBeenCalled();
    });

    it("approves as before while the record still lists the skill", async () => {
      const parts = pluginStep([listed]);

      await expect(new CapabilitySkillActionsService(parts).requestStep(step("activate"))).resolves.toEqual({
        status: "approved",
        approvalId: "approval-activate",
      });
      expect(parts.listPluginRecords).toHaveBeenCalledTimes(2);
      expect(parts.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-activate", {
        decision: "approve",
        resolvedBy: ACTOR,
        resolutionNote: OPERATOR_SKILL_SKIP_NOTES.setting,
      });
    });

    it("leaves the step waiting for the operator when the records can't be read again, or the decline fails", async () => {
      const unread = new Error("The saved plugin records can't be read.");
      const reportFailure = vi.fn();
      const parts = pluginStep(unread);

      await expect(
        new CapabilitySkillActionsService(parts, reportFailure).requestStep(step("activate")),
      ).resolves.toEqual({ status: "waiting", approvalId: "approval-activate" });
      expect(parts.resolveApproval).not.toHaveBeenCalled();
      expect(reportFailure).toHaveBeenCalledExactlyOnceWith("plugin_records", unread);

      const locked = new Error("approval store locked");
      const declineFails = pluginStep([], {
        resolveApproval: vi.fn(async () => {
          throw locked;
        }),
      });
      await expect(
        new CapabilitySkillActionsService(declineFails, reportFailure).requestStep(step("activate")),
      ).resolves.toEqual({ status: "waiting", approvalId: "approval-activate" });
      expect(reportFailure).toHaveBeenLastCalledWith("resolve", locked);
    });
  });
});

describe("CapabilitySkillActionsService.revokeForPluginUninstall", () => {
  const revoke = { workspaceId: "default", snapshotId: "plugin-check-1", pluginId: "meeting-tools", actorId: ACTOR };
  const revokeSources = (overrides: Partial<CapabilitySkillActionSources> = {}) =>
    sources({
      createSkillHubApproval: vi.fn(async () => ({ approval: hubApproval("revoke", "pending") })),
      ...overrides,
    });

  it.each(["trusted_local", "local_dev"] as const)(
    "revokes a plugin's skill on %s without asking, as the operator, whatever the setting says",
    async (profile) => {
      const parts = revokeSources({ deploymentProfile: vi.fn((): DeploymentProfile => profile) });

      const outcome = await new CapabilitySkillActionsService(parts).revokeForPluginUninstall(revoke);

      expect(outcome).toEqual({ status: "approved", approvalId: "approval-revoke" });
      // Skill Hub's own approval owner is asked for the revoke, with the plugin's pass and the operator as requester.
      expect(parts.createSkillHubApproval).toHaveBeenCalledExactlyOnceWith(
        { workspaceId: "default", snapshotId: "plugin-check-1", operationKind: "revoke", actorId: ACTOR },
        { pluginPass: { pluginId: "meeting-tools" } },
      );
      expect(parts.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-revoke", {
        decision: "approve",
        resolvedBy: ACTOR,
        resolutionNote: OPERATOR_SKILL_SKIP_NOTES.plugin_uninstall,
      });
      expect(parts.appendApprovalAudit).toHaveBeenCalledExactlyOnceWith("operator_approval_skipped", {
        approvalId: "approval-revoke",
        kind: "skill_hub.lifecycle",
        reason: "plugin_uninstall",
        actorId: ACTOR,
      });
      // Revoking only takes power away, so the skip setting (off here) is never read.
      expect(parts.readApprovalSkipSetting).not.toHaveBeenCalled();
    },
  );

  it("waits on remote_hardened, and resolves nothing", async () => {
    const parts = revokeSources({
      deploymentProfile: vi.fn((): DeploymentProfile => "remote_hardened"),
      readApprovalSkipSetting: vi.fn(async () => true),
    });

    const outcome = await new CapabilitySkillActionsService(parts).revokeForPluginUninstall(revoke);

    expect(outcome).toEqual({ status: "waiting", approvalId: "approval-revoke" });
    expect(parts.resolveApproval).not.toHaveBeenCalled();
    expect(parts.appendApprovalAudit).not.toHaveBeenCalled();
    expect(parts.readApprovalSkipSetting).not.toHaveBeenCalled();
  });

  it("reuses the revoke it already asked for while that one waits, and asks again once it is decided or gone", async () => {
    const hardened = vi.fn((): DeploymentProfile => "remote_hardened");
    const waiting = revokeSources({ deploymentProfile: hardened });
    await expect(
      new CapabilitySkillActionsService(waiting).revokeForPluginUninstall({
        ...revoke,
        knownApprovalId: "approval-old",
      }),
    ).resolves.toEqual({ status: "waiting", approvalId: "approval-old" });
    expect(waiting.readApproval).toHaveBeenCalledExactlyOnceWith("approval-old");
    // Never a second revoke while the first still waits, however far back in the approvals it sits.
    expect(waiting.createSkillHubApproval).not.toHaveBeenCalled();

    // Approved, refused or gone: whether an approved one revoked the skill is the uninstall's to read, so Skill Hub's
    // owner is asked again (and hands back that same approval while nothing about the skill changed).
    for (const gone of [
      vi.fn(async () => approvalRead({ status: "approved" })),
      vi.fn(async () => approvalRead({ status: "rejected" })),
      vi.fn(async (): Promise<ApprovalRead> => {
        throw new NotFoundError("Approval not found.");
      }),
    ]) {
      const parts = revokeSources({ readApproval: gone });
      await expect(
        new CapabilitySkillActionsService(parts).revokeForPluginUninstall({
          ...revoke,
          knownApprovalId: "approval-old",
        }),
      ).resolves.toEqual({ status: "approved", approvalId: "approval-revoke" });
      expect(parts.createSkillHubApproval).toHaveBeenCalledOnce();
    }
  });

  it("never resolves a revoke the owner already approved, and keeps waiting when resolving fails", async () => {
    const approved = revokeSources({
      createSkillHubApproval: vi.fn(async () => ({ approval: hubApproval("revoke", "approved") })),
    });
    await expect(new CapabilitySkillActionsService(approved).revokeForPluginUninstall(revoke)).resolves.toEqual({
      status: "approved",
      approvalId: "approval-revoke",
    });
    expect(approved.resolveApproval).not.toHaveBeenCalled();

    const failure = new Error("approval store locked");
    const reportFailure = vi.fn();
    const failing = revokeSources({
      resolveApproval: vi.fn(async () => {
        throw failure;
      }),
    });
    await expect(
      new CapabilitySkillActionsService(failing, reportFailure).revokeForPluginUninstall(revoke),
    ).resolves.toEqual({ status: "waiting", approvalId: "approval-revoke" });
    expect(reportFailure).toHaveBeenCalledExactlyOnceWith("resolve", failure);
    expect(failing.appendApprovalAudit).not.toHaveBeenCalled();
  });
});

describe("CapabilitySkillActionsService.requestRemoval", () => {
  const removal = { workspaceId: "default", skillId: "extra:meeting-notes", actorId: ACTOR };
  const leftBehind = {
    lifecycleState: "revoked" as const,
    provenance: { source: "extra", sourceRef: "skill-hub-review-1" },
  };
  const pluginCheck = {
    sourceProvider: "goatcitadel_plugin",
    sourceRef: `plugin:meeting-tools/notes@commit:${"c".repeat(40)}`,
    workspaceId: "default",
  };
  const removalSources = (overrides: Partial<CapabilitySkillActionSources> = {}) =>
    sources({
      readSkillLifecycle: vi.fn(async () => leftBehind),
      listSkillsRemovedWithPlugins: vi.fn(async () => new Set(["extra:meeting-notes"])),
      createSkillHubApproval: vi.fn(async () => ({ approval: hubApproval("remove", "pending") })),
      findSkillHubSnapshot: vi.fn(async () => pluginCheck),
      ...overrides,
    });

  it("asks for a remove approval with the plugin's pass and waits for the operator", async () => {
    const parts = removalSources();

    const outcome = await new CapabilitySkillActionsService(parts).requestRemoval(removal);

    expect(outcome).toEqual({ status: "waiting", approvalId: "approval-remove", workspaceId: "default" });
    expect(parts.readSkillLifecycle).toHaveBeenCalledExactlyOnceWith("default", "extra:meeting-notes");
    expect(parts.createSkillHubApproval).toHaveBeenCalledExactlyOnceWith(
      { workspaceId: "default", snapshotId: "skill-hub-review-1", operationKind: "remove", actorId: ACTOR },
      { pluginPass: { pluginId: "meeting-tools" } },
    );
    expect(parts.resolveApproval).not.toHaveBeenCalled();
  });

  it("asks without a pass for a skill that did not come with a plugin", async () => {
    const parts = removalSources({
      findSkillHubSnapshot: vi.fn(async () => ({
        sourceProvider: "local",
        sourceRef: "skills/import-packs/himalaya",
        workspaceId: "default",
      })),
    });

    await new CapabilitySkillActionsService(parts).requestRemoval(removal);

    expect(parts.createSkillHubApproval).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "default",
      snapshotId: "skill-hub-review-1",
      operationKind: "remove",
      actorId: ACTOR,
    });
  });

  it.each([
    ["trusted_local", "on"],
    ["local_dev", "on"],
    ["trusted_local", "off"],
    ["remote_hardened", "on"],
  ] as const)("%s with the setting %s still waits: a removal never skips its approval", async (profile, setting) => {
    const parts = removalSources({
      deploymentProfile: vi.fn((): DeploymentProfile => profile),
      readApprovalSkipSetting: vi.fn(async () => setting === "on"),
    });

    const outcome = await new CapabilitySkillActionsService(parts).requestRemoval(removal);

    expect(outcome).toEqual({ status: "waiting", approvalId: "approval-remove", workspaceId: "default" });
    expect(parts.resolveApproval).not.toHaveBeenCalled();
    expect(parts.appendApprovalAudit).not.toHaveBeenCalled();
    // The setting is never even read for a removal.
    expect(parts.readApprovalSkipSetting).not.toHaveBeenCalled();
  });

  it("never resolves an approval the owner already approved", async () => {
    const approved = removalSources({
      readApprovalSkipSetting: vi.fn(async () => true),
      createSkillHubApproval: vi.fn(async () => ({ approval: hubApproval("remove", "approved") })),
    });
    await expect(new CapabilitySkillActionsService(approved).requestRemoval(removal)).resolves.toEqual({
      status: "approved",
      approvalId: "approval-remove",
      workspaceId: "default",
    });
    expect(approved.resolveApproval).not.toHaveBeenCalled();
  });

  describe("readRemoval", () => {
    const intent = { operationId: "operation-remove", operationKind: "remove", workspaceId: "default" };
    const removalApprovalRead = (overrides: Record<string, unknown> = {}) =>
      vi.fn(
        async (): Promise<ApprovalRead> => ({
          kind: "skill_hub.lifecycle",
          status: "approved",
          preview: { schemaVersion: "goatcitadel.skill-hub-operation-intent.v1", intent: { ...intent, ...overrides } },
        }),
      );
    const settlement: SkillHubSettlementRead = {
      workspaceId: "default",
      approvalId: "approval-remove",
      operationId: "operation-remove",
      disposition: "applied",
      result: { code: "applied", otherScratchFolders: 2 },
    };

    it("reads the removal's own settlement by its approval, with its reason and left-over folders", async () => {
      const parts = removalSources({
        readApproval: removalApprovalRead(),
        findSkillHubSettlement: vi.fn(async () => settlement),
      });

      const read = await new CapabilitySkillActionsService(parts).readRemoval({
        workspaceId: "default",
        approvalId: "approval-remove",
      });

      expect(read).toEqual({
        approvalId: "approval-remove",
        approvalStatus: "approved",
        settlement: { disposition: "applied", reason: "applied", otherScratchFolders: 2 },
      });
      expect(parts.findSkillHubSettlement).toHaveBeenCalledExactlyOnceWith("operation-remove");
    });

    it("answers only the approval's status before the effect settles", async () => {
      const parts = removalSources({
        readApproval: removalApprovalRead(),
        findSkillHubSettlement: vi.fn(async () => undefined),
      });

      await expect(
        new CapabilitySkillActionsService(parts).readRemoval({ workspaceId: "default", approvalId: "approval-remove" }),
      ).resolves.toEqual({ approvalId: "approval-remove", approvalStatus: "approved" });
    });

    it.each([
      ["another step's approval", { operationKind: "revoke" }],
      ["another workspace's removal", { workspaceId: "other" }],
    ])("is not found for %s", async (_case, overrides) => {
      const parts = removalSources({
        readApproval: removalApprovalRead(overrides),
        findSkillHubSettlement: vi.fn(async () => settlement),
      });

      await expect(
        new CapabilitySkillActionsService(parts).readRemoval({ workspaceId: "default", approvalId: "approval-remove" }),
      ).rejects.toMatchObject({ httpStatus: 404 });
      expect(parts.findSkillHubSettlement).not.toHaveBeenCalled();
    });

    it("is not found for an approval of another kind, or a settlement bound to another approval", async () => {
      const otherKind = removalSources({
        readApproval: vi.fn(
          async (): Promise<ApprovalRead> => ({ kind: "skill.lifecycle", status: "approved", preview: { intent } }),
        ),
      });
      await expect(
        new CapabilitySkillActionsService(otherKind).readRemoval({
          workspaceId: "default",
          approvalId: "approval-remove",
        }),
      ).rejects.toMatchObject({ httpStatus: 404 });

      const crossed = removalSources({
        readApproval: removalApprovalRead(),
        findSkillHubSettlement: vi.fn(async () => ({ ...settlement, approvalId: "approval-other" })),
      });
      await expect(
        new CapabilitySkillActionsService(crossed).readRemoval({
          workspaceId: "default",
          approvalId: "approval-remove",
        }),
      ).resolves.toEqual({ approvalId: "approval-remove", approvalStatus: "approved" });
    });
  });

  it.each(["install_inactive", "activate"] as const)(
    "still skips the %s step with the setting on, so only the removal changed",
    async (operationKind) => {
      const parts = sources({
        readApprovalSkipSetting: vi.fn(async () => true),
        createSkillHubApproval: vi.fn(async () => ({ approval: hubApproval(operationKind, "pending") })),
      });

      const outcome = await new CapabilitySkillActionsService(parts).requestStep({
        workspaceId: "default",
        snapshotId: "skill-hub-review-1",
        operationKind,
        actorId: ACTOR,
      });

      expect(outcome.status).toBe("approved");
      expect(parts.resolveApproval).toHaveBeenCalledOnce();
    },
  );

  it("refuses a skill added in another workspace, before any approval", async () => {
    const parts = removalSources({
      findSkillHubSnapshot: vi.fn(async () => ({ ...pluginCheck, workspaceId: "other" })),
    });

    await expect(new CapabilitySkillActionsService(parts).requestRemoval(removal)).rejects.toMatchObject({
      httpStatus: 409,
      code: "STATE_CONFLICT",
      message: "This skill was added in another workspace. Remove it there.",
      details: { reason: "other_workspace" },
    });
    expect(parts.createSkillHubApproval).not.toHaveBeenCalled();
  });

  it.each<[string, Awaited<ReturnType<CapabilitySkillActionSources["readSkillLifecycle"]>>]>([
    ["is switched on", { ...leftBehind, lifecycleState: "approved" }],
    ["came from a bundled folder", { ...leftBehind, provenance: { source: "bundled", sourceRef: "research" } }],
    ["names no check", { ...leftBehind, provenance: { source: "extra" } }],
  ])("refuses a skill that %s", async (_case, record) => {
    const parts = removalSources({ readSkillLifecycle: vi.fn(async () => record) });

    await expect(new CapabilitySkillActionsService(parts).requestRemoval(removal)).rejects.toMatchObject({
      httpStatus: 409,
      code: "STATE_CONFLICT",
      message: "This skill can't be removed.",
      details: { reason: "not_removable" },
    });
    expect(parts.createSkillHubApproval).not.toHaveBeenCalled();
  });

  describe("a left-over never switched on", () => {
    const neverOn = (overrides: Partial<CapabilitySkillActionSources> = {}) =>
      removalSources({
        readSkillLifecycle: vi.fn(async () => undefined),
        readApprovalSkipSetting: vi.fn(async () => true),
        listRemovedPlugins: vi.fn(async () => [{ pluginId: "meeting-tools", skillIds: ["extra:meeting-notes"] }]),
        findLeftoverCheck: vi.fn(async (): Promise<string | undefined> => "skill-hub-review-newest"),
        listSkillHub: vi.fn(async () => ({
          items: [
            { snapshotId: "skill-hub-review-newest", actions: { remove: { allowed: true, blockers: [] } } },
          ] as never,
        })),
        ...overrides,
      });
    const refusedWith = async (parts: ReturnType<typeof neverOn>, reason: string, skillId = "extra:meeting-notes") => {
      await expect(
        new CapabilitySkillActionsService(parts).requestRemoval({ ...removal, skillId }),
      ).rejects.toMatchObject({
        httpStatus: 409,
        code: "STATE_CONFLICT",
        message: LEFTOVER_REFUSAL_MESSAGES[reason as keyof typeof LEFTOVER_REFUSAL_MESSAGES],
        details: { reason },
      });
      expect(parts.createSkillHubApproval).not.toHaveBeenCalled();
    };

    it("asks for its removal through its lineage's newest check, with its plugin's pass, and still waits", async () => {
      const parts = neverOn();

      const outcome = await new CapabilitySkillActionsService(parts).requestRemoval(removal);

      expect(outcome).toEqual({ status: "waiting", approvalId: "approval-remove", workspaceId: "default" });
      expect(parts.createSkillHubApproval).toHaveBeenCalledExactlyOnceWith(
        { workspaceId: "default", snapshotId: "skill-hub-review-newest", operationKind: "remove", actorId: ACTOR },
        { pluginPass: { pluginId: "meeting-tools" } },
      );
      expect(parts.resolveApproval).not.toHaveBeenCalled();
    });

    it("refuses the operator's own import of the same name: its check didn't come with the plugin", async () => {
      await refusedWith(
        neverOn({
          findSkillHubSnapshot: vi.fn(async () => ({
            sourceProvider: "local",
            sourceRef: "https://github.com/someone/notes",
            workspaceId: "default",
          })),
        }),
        "not_left_by_plugin",
      );
    });

    it("refuses a check that came with another plugin than the one whose uninstall left the skill", async () => {
      await refusedWith(
        neverOn({
          findSkillHubSnapshot: vi.fn(async () => ({
            ...pluginCheck,
            sourceRef: `plugin:other-tools/notes@commit:${"c".repeat(40)}`,
          })),
        }),
        "not_left_by_plugin",
      );
    });

    it("refuses while a record of its plugin exists again", async () => {
      const listed: PluginSkillListing = {
        pluginId: "meeting-tools",
        name: "Meeting tools",
        installPlanId: "plan-2",
        workspaceId: "default",
        state: "installed",
        pieces: [],
      };
      await refusedWith(neverOn({ listPluginRecords: vi.fn(async () => [listed]) }), "plugin_installed");
    });

    it("refuses with no uninstall tombstone naming it, before looking for a check", async () => {
      const parts = neverOn({ listRemovedPlugins: vi.fn(async () => []) });
      await refusedWith(parts, "not_left_by_plugin");
      expect(parts.findLeftoverCheck).not.toHaveBeenCalled();
    });

    it("refuses when no single lineage matches it (none, or two never removed)", async () => {
      await refusedWith(neverOn({ findLeftoverCheck: vi.fn(async () => undefined) }), "lineage_unclear");
    });

    it("refuses a lineage with a version that was switched on, in plain words", async () => {
      await refusedWith(
        neverOn({
          listSkillHub: vi.fn(async () => ({
            items: [
              {
                snapshotId: "skill-hub-review-newest",
                actions: { remove: { allowed: false, blockers: ["CANDIDATE_NOT_REVOKED"] } },
              },
            ] as never,
          })),
        }),
        "version_switched_on",
      );
    });

    it("refuses a name that ships with GoatCitadel, also for a revoked left-over with a record", async () => {
      await refusedWith(
        neverOn({
          listRemovedPlugins: vi.fn(async () => [{ pluginId: "meeting-tools", skillIds: ["extra:debugging"] }]),
        }),
        "bundled_skill",
        "extra:debugging",
      );
      await refusedWith(
        neverOn({
          readSkillLifecycle: vi.fn(async () => leftBehind),
          listSkillsRemovedWithPlugins: vi.fn(async () => new Set(["extra:debugging"])),
        }),
        "bundled_skill",
        "extra:debugging",
      );
    });

    it("refuses a check from another workspace (a lineage is only ever looked for in this one)", async () => {
      await refusedWith(
        neverOn({ findSkillHubSnapshot: vi.fn(async () => ({ ...pluginCheck, workspaceId: "other" })) }),
        "not_left_by_plugin",
      );
    });
  });

  it("finds the newest check of the one lineage that was never removed", () => {
    const version = (versionId: string, candidateId: string, updatedAt: string) => ({
      candidateId,
      versionId,
      sourceKind: "upstream_hub" as const,
      lineageStatus: "governed" as const,
      workspaceId: "default",
      title: "meeting-notes",
      upstreamSnapshotId: `check-${versionId}`,
      updatedAt,
    });
    const older = version("v1", "lineage-a", "2026-11-01T00:00:00.000Z");
    const newer = version("v2", "lineage-a", "2026-11-02T00:00:00.000Z");
    const removedLineage = version("v0", "lineage-old", "2026-11-03T00:00:00.000Z");
    expect(newestLeftoverCheck([older, newer, removedLineage], new Set(["lineage-old"]), "default", SKILL_X)).toBe(
      "check-v2",
    );
    // Two lineages left, or none, or another name: nothing to bind to.
    expect(newestLeftoverCheck([older, removedLineage], new Set(), "default", SKILL_X)).toBeUndefined();
    expect(newestLeftoverCheck([older], new Set(["lineage-a"]), "default", SKILL_X)).toBeUndefined();
    expect(newestLeftoverCheck([older], new Set(), "default", "bundled:meeting-notes")).toBeUndefined();
  });

  it("refuses a revoked Skill Hub skill no plugin uninstall left behind", async () => {
    // Revoked by hand in Library: the panel offers no removal for it, and neither does the service.
    const parts = removalSources({ listSkillsRemovedWithPlugins: vi.fn(async () => new Set(["extra:other"])) });

    await expect(new CapabilitySkillActionsService(parts).requestRemoval(removal)).rejects.toMatchObject({
      httpStatus: 409,
      code: "STATE_CONFLICT",
      message: "This skill can't be removed.",
      details: { reason: "not_removable" },
    });
    expect(parts.createSkillHubApproval).not.toHaveBeenCalled();
  });

  it("refuses a skill whose check is gone", async () => {
    const parts = removalSources({ findSkillHubSnapshot: vi.fn(async () => undefined) });

    await expect(new CapabilitySkillActionsService(parts).requestRemoval(removal)).rejects.toMatchObject({
      code: "STATE_CONFLICT",
      details: { reason: "not_removable" },
    });
    expect(parts.createSkillHubApproval).not.toHaveBeenCalled();
  });

  it.each(["installing", "installed", "uninstalling"] as const)(
    "refuses a skill a plugin still lists while the plugin is %s",
    async (state) => {
      const listed: PluginSkillListing = {
        pluginId: "meeting-tools",
        name: "Meeting tools",
        installPlanId: "plan-meeting-tools",
        workspaceId: "default",
        state,
        pieces: [{ pieceId: "notes", kind: "skill", owned: true, skillSnapshotId: "skill-hub-review-1" }],
      };
      const parts = removalSources({ listPluginRecords: vi.fn(async () => [listed]) });

      await expect(new CapabilitySkillActionsService(parts).requestRemoval(removal)).rejects.toMatchObject({
        httpStatus: 409,
        code: "PLUGIN_OWNED",
        message: "From Meeting tools. Uninstall it to remove this.",
      });
      expect(parts.createSkillHubApproval).not.toHaveBeenCalled();
    },
  );
});
