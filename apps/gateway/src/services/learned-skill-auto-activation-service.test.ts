import { APPROVAL_EXPIRY_ACTOR_ID } from "@goatcitadel/contracts";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { findSwitchOn, LEARNED_SKILL_ACTOR_ID } from "./learned-skill-lifecycle.js";
import { readLearnedSkillChatProvenance } from "./learned-skill-chat-provenance.js";
import { candidateRuntimeSkillId } from "./candidate-runtime-skills.js";
import { activationFor, type LearnedSkillFixture as Fixture } from "./learned-skill-activation.test-support.js";
import {
  backgroundDraft,
  cleanupLearnedSkillFixtures,
  learnedCorrection,
  stageImprovement,
} from "./learned-skill.test-support.js";
import { MIGRATED_STORAGE_WARMUP_TIMEOUT_MS, warmMigratedStorage } from "./migrated-storage.test-support.js";

vi.mock("./learned-skill-chat-provenance.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./learned-skill-chat-provenance.js")>()),
  readLearnedSkillChatProvenance: vi.fn(),
}));
const readChat = vi.mocked(readLearnedSkillChatProvenance);
const SAFE_CHAT = { privateOperatorChat: true, unattendedSource: false, outsideContent: false };

beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);
beforeEach(() => {
  readChat.mockReset().mockResolvedValue(SAFE_CHAT);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupLearnedSkillFixtures();
});

describe("switching on a learned skill", () => {
  it.each([
    ["drafted from finished chats", backgroundDraft],
    ["learned from corrections", learnedCorrection],
  ])("clean candidate activates and records evidence: %s", async (_label, fixture) => {
    const f = await (fixture as () => Promise<Fixture>)();
    const a = activationFor(f);
    expect(await a.service.activate(f.version.candidateId)).toEqual({ status: "switched_on" });
    expect(a.state()).toBe("approved");
    const [approval, ...others] = a.approvals();
    expect(others).toEqual([]);
    expect(approval).toMatchObject({ status: "approved", resolvedBy: LEARNED_SKILL_ACTOR_ID });
    expect(approval!.resolutionNote).toContain("private chat");
    expect(f.storage.governedLifecycleEvents.find(`capability-lifecycle:${approval!.approvalId}`)).toMatchObject({
      actorId: LEARNED_SKILL_ACTOR_ID,
      actorType: "system",
    });
  });

  it("floor-failing candidate asks in place", async () => {
    readChat.mockResolvedValue({ ...SAFE_CHAT, outsideContent: true });
    const f = await backgroundDraft();
    const a = activationFor(f);
    expect(await a.service.activate(f.version.candidateId)).toEqual({ status: "asks", reason: "outside_content" });
    expect(a.approvals()).toEqual([]);
    expect(a.state()).toBe("candidate");
  });

  it("finds a version's activation beyond the candidate history window", async () => {
    const f = await backgroundDraft();
    const a = activationFor(f);
    await a.service.activate(f.version.candidateId);
    const event = f.storage.governedLifecycleEvents.get(`capability-lifecycle:${a.approvals()[0]!.approvalId}`);
    for (let index = 0; index < 51; index++) {
      const eventId = `newer-candidate-event-${index}`;
      const at = new Date(Date.parse(event.recordedAt) + index + 1).toISOString();
      f.storage.governedLifecycleEvents.create({
        ...event,
        eventId,
        idempotencyKey: eventId,
        sourceId: "another-version",
        occurredAt: at,
        recordedAt: at,
      });
    }
    await expect(findSwitchOn(f.deps.storage, f.version)).resolves.toEqual(event);
  });

  it.each([
    ["setting_off", { enabled: false }],
    ["setting_off", { autonomyOff: true }],
    ["remote_hardened", { profile: "remote_hardened" }],
  ])("asks for %s with %o", async (reason, change) => {
    const f = await backgroundDraft();
    const a = activationFor(f);
    Object.assign(a.settings, change);
    expect(await a.service.activate(f.version.candidateId)).toEqual({ status: "asks", reason });
    expect(a.approvals()).toEqual([]);
  });

  it("checks again right before approving", async () => {
    const f = await backgroundDraft();
    const a = activationFor(f);
    readChat.mockResolvedValueOnce(SAFE_CHAT).mockResolvedValue({ ...SAFE_CHAT, privateOperatorChat: false });
    expect(await a.service.activate(f.version.candidateId)).toEqual({ status: "asks", reason: "not_private_chat" });
    expect(a.resolveApproval).not.toHaveBeenCalled();
    expect(a.state()).toBe("candidate");
  });

  it("respects an operator rejection while checking the candidate again", async () => {
    const f = await backgroundDraft();
    const a = activationFor(f);
    readChat.mockImplementation(async () => {
      const pending = a.approvals().find((approval) => approval.status === "pending");
      if (pending) f.storage.approvals.resolve(pending.approvalId, { decision: "reject", resolvedBy: "op" });
      return SAFE_CHAT;
    });
    expect(await a.service.activate(f.version.candidateId)).toEqual({ status: "asks", reason: "decided" });
    expect(a.resolveApproval).not.toHaveBeenCalled();
    expect(a.state()).toBe("candidate");
  });

  it("switches nothing on when the setting goes off during the check", async () => {
    const f = await backgroundDraft();
    const a = activationFor(f);
    readChat.mockImplementation(async () => {
      a.settings.enabled = false;
      return SAFE_CHAT;
    });
    expect(await a.service.activate(f.version.candidateId)).toEqual({ status: "asks", reason: "setting_off" });
    expect(a.state()).toBe("candidate");
  });

  it("never throws: a failure is reported and the skill stays off", async () => {
    const f = await backgroundDraft();
    const a = activationFor(f);
    a.resolveApproval.mockRejectedValue(new Error("database is locked"));
    expect(await a.service.activate(f.version.candidateId)).toEqual({ status: "asks", reason: "failed" });
    expect(a.onError).toHaveBeenCalledWith(f.version.candidateId, expect.any(Error));
    expect(a.state()).toBe("candidate");
  });

  it("switches on once when two callers ask at the same time", async () => {
    const f = await backgroundDraft();
    const a = activationFor(f);
    const results = await Promise.all([1, 2].map(() => a.service.activate(f.version.candidateId)));
    expect(results).toEqual([{ status: "switched_on" }, { status: "switched_on" }]);
    expect(a.resolveApproval).toHaveBeenCalledOnce();
  });

  it("honors an old rejection after 200 newer decisions, a correction and a restart", async () => {
    const f = await learnedCorrection();
    const a = activationFor(f);
    const { candidateId, versionId, workspaceId } = f.version;
    const asked = await a.capabilities.promoteCandidate(candidateId, a.revision(), versionId, "op");
    const approvals = f.storage.approvals;
    approvals.resolve(asked.pendingApproval!.approvalId, { decision: "reject", resolvedBy: "op" });
    await f.learn("chat-d");
    for (const count of [199, 1, 1]) {
      f.storage.db.transaction("immediate", () => {
        for (let i = 0; i < count; i++) {
          const other = approvals.create({
            kind: "shell.exec",
            riskLevel: "danger",
            payload: {},
            preview: {},
            linkage: { workspaceId },
          });
          approvals.resolve(other.approvalId, { decision: "reject", resolvedBy: "op" });
        }
      });
      expect(await a.create().whyOff(f.version)).toBe("decided");
    }
    await a.create().recoverPending(new Date(f.version.updatedAt));
    expect(a.resolveApproval).not.toHaveBeenCalled();
    expect(a.state()).toBe("candidate");
  });

  it("leaves a skill the operator declined alone, even after its revision moves on", async () => {
    const f = await learnedCorrection();
    const a = activationFor(f);
    const asked = await a.capabilities.promoteCandidate(f.version.candidateId, a.revision(), f.version.versionId, "op");
    f.storage.approvals.resolve(asked.pendingApproval!.approvalId, { decision: "reject", resolvedBy: "op" });
    expect(await a.service.activate(f.version.candidateId)).toEqual({ status: "asks", reason: "decided" });
    const before = a.revision();
    await f.learn("chat-d");
    expect(a.revision()).toBeGreaterThan(before);
    expect(await a.create().activate(f.version.candidateId)).toEqual({ status: "asks", reason: "decided" });
    expect(a.state()).toBe("candidate");
  });
});

describe("switching on an improvement", () => {
  async function improved(start: "automatic" | "operator" = "automatic") {
    const f = await backgroundDraft();
    const a = activationFor(f);
    const { candidateId, versionId } = f.version;
    const approve = async (
      ask: Promise<{ pendingApproval: { approvalId: string } | null }>,
      resolvedBy = "operator-1",
    ) => {
      const { pendingApproval } = await ask;
      await a.resolveApproval(pendingApproval!.approvalId, { decision: "approve", resolvedBy });
    };
    if (start === "automatic") await a.service.activate(candidateId);
    else await approve(a.capabilities.promoteCandidate(candidateId, a.revision(), versionId, "operator-1"));
    const improvement = (await stageImprovement(f))!.version;
    const stateOf = (id: string) => f.storage.candidateSkillVersions.get(id).lifecycleState;
    return { ...f, ...a, a, approve, improvement, stateOf };
  }

  it("replaces a version that switched on by itself, and keeps that version", async () => {
    const f = await improved();
    expect(await f.service.activate(f.version.candidateId)).toEqual({ status: "switched_on" });
    expect(f.stateOf(f.improvement.versionId)).toBe("approved");
    expect(f.stateOf(f.version.versionId)).toBe("deprecated");
  });

  it("asks when the operator switched on the version in use", async () => {
    const f = await improved("operator");
    expect(await f.service.activate(f.version.candidateId)).toEqual({ status: "asks", reason: "yours_in_use" });
    expect(await f.service.whyOff(f.improvement)).toBe("yours_in_use");
    expect(f.stateOf(f.version.versionId)).toBe("approved");
  });

  it("asks after an earlier improvement was undone", async () => {
    const f = await improved();
    await f.service.activate(f.version.candidateId);
    await f.approve(
      f.capabilities.rollbackCandidate(f.version.candidateId, f.version.versionId, f.revision(), "operator-1"),
    );
    expect(f.state()).toBe("approved");
    const next = (await stageImprovement(f, {
      sessionId: "chat-3",
      change: (markdown) => markdown.replace("Record discrepancies", "Record discrepancies by section"),
    }))!.version;
    expect(await f.service.activate(f.version.candidateId)).toEqual({ status: "asks", reason: "undone_before" });
    expect(f.stateOf(next.versionId)).toBe("candidate");
  });

  it("switches nothing on once the operator has switched the skill off", async () => {
    const f = await improved();
    await f.approve(
      f.capabilities.revokeCandidate(f.version.candidateId, f.revision(), f.version.versionId, "operator-1"),
    );
    expect(await f.service.activate(f.version.candidateId)).toEqual({ status: "asks", reason: "not_in_use" });
    expect(f.stateOf(f.improvement.versionId)).toBe("candidate");
  });

  it("asks when the setting is off or the chat had outside content", async () => {
    const f = await improved();
    f.settings.enabled = false;
    expect(await f.service.activate(f.version.candidateId)).toEqual({ status: "asks", reason: "setting_off" });
    f.settings.enabled = true;
    readChat.mockResolvedValue({ ...SAFE_CHAT, outsideContent: true });
    expect(await f.service.activate(f.version.candidateId)).toEqual({ status: "asks", reason: "outside_content" });
  });

  it("still archives an unused skill after Undo, 30 days from the Undo", async () => {
    const f = await improved();
    await f.service.activate(f.version.candidateId);
    await f.approve(
      f.capabilities.rollbackCandidate(f.version.candidateId, f.version.versionId, f.revision(), "operator-1"),
    );
    const later = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1_000);
    expect(await f.service.archiveUnused(later(29))).toEqual([]);
    expect(await f.service.archiveUnused(later(31))).toEqual([f.version.candidateId]);
  });
});

describe("after learning", () => {
  it("switches on the skills a finished review proposed", async () => {
    const f = await backgroundDraft();
    const a = activationFor(f);
    await a.service.activateProposals(["missing", f.proposalId]);
    expect(a.state()).toBe("approved");
  });

  it("adds the outcome to a /learn result that staged a skill, and to no other", async () => {
    const f = await learnedCorrection();
    const a = activationFor(f);
    expect(await a.service.settleLearning(f.staged)).toEqual({ ...f.staged, activation: { status: "switched_on" } });
    const later = await f.learn("chat-d");
    expect(later.outcome).toBe("evidence_recorded");
    expect(await a.service.settleLearning(later)).toEqual(later);
  });

  it("says a repeated /learn command's skill is on when it already is", async () => {
    const f = await learnedCorrection();
    const a = activationFor(f);
    await a.service.settleLearning(f.staged);
    expect((await a.service.settleLearning({ ...f.staged, replayed: true })).activation).toEqual({
      status: "switched_on",
    });
  });
});

describe("the maintenance pass", () => {
  it("finishes a switch-on the Gateway stopped in the middle of, once", async () => {
    const f = await backgroundDraft();
    const a = activationFor(f);
    await a.capabilities.promoteCandidate(
      f.version.candidateId,
      a.revision(),
      f.version.versionId,
      LEARNED_SKILL_ACTOR_ID,
    );
    const restarted = a.create();
    await restarted.recoverPending(new Date(f.version.updatedAt));
    expect(a.state()).toBe("approved");
    await restarted.recoverPending(new Date(f.version.updatedAt));
    expect(a.resolveApproval).toHaveBeenCalledOnce();
    expect(a.approvals()).toHaveLength(1);
  });

  it("asks again when the Gateway was stopped until its request expired", async () => {
    const f = await backgroundDraft();
    const a = activationFor(f);
    const { candidateId, versionId } = f.version;
    const asked = await a.capabilities.promoteCandidate(candidateId, a.revision(), versionId, LEARNED_SKILL_ACTOR_ID);
    f.storage.approvals.resolve(
      asked.pendingApproval!.approvalId,
      { decision: "reject", resolvedBy: APPROVAL_EXPIRY_ACTOR_ID },
      { allowExpired: true },
    );
    expect(await a.service.whyOff(f.version)).toBeUndefined();
    await a.create().recoverPending(new Date(f.version.updatedAt));
    expect(a.onError.mock.calls).toEqual([]);
    expect(a.state()).toBe("approved");
  });

  it("keeps an undone skill off", async () => {
    const f = await backgroundDraft();
    const a = activationFor(f);
    await a.service.activate(f.version.candidateId);
    const undo = await a.capabilities.revokeCandidate(f.version.candidateId, a.revision(), f.version.versionId, "op");
    await a.resolveApproval(undo.pendingApproval!.approvalId, { decision: "approve", resolvedBy: "op" });
    expect(a.state()).toBe("revoked");
    await a.create().recoverPending(new Date());
    expect(await a.create().activate(f.version.candidateId)).toEqual({ status: "asks", reason: "decided" });
    expect(a.state()).toBe("revoked");
  });

  it("leaves drafts older than a day, and does not check the same refused draft again", async () => {
    const f = await backgroundDraft();
    const a = activationFor(f);
    const drafted = Date.parse(f.version.updatedAt);
    await a.service.recoverPending(new Date(drafted + 24 * 60 * 60 * 1_000 + 1));
    expect(readChat).not.toHaveBeenCalled();
    readChat.mockResolvedValue({ ...SAFE_CHAT, outsideContent: true });
    await a.service.recoverPending(new Date(drafted));
    await a.service.recoverPending(new Date(drafted));
    expect(readChat).toHaveBeenCalledOnce();
    expect(a.state()).toBe("candidate");
  });

  it("stops retrying a draft that keeps failing", async () => {
    const f = await backgroundDraft();
    const a = activationFor(f);
    a.resolveApproval.mockRejectedValue(new Error("database is locked"));
    for (let pass = 0; pass < 5; pass += 1) await a.service.recoverPending(new Date(f.version.updatedAt));
    expect(a.resolveApproval).toHaveBeenCalledTimes(3);
  });
});

describe("archiving unused learned skills", () => {
  const DAY = 24 * 60 * 60 * 1_000;

  async function switchedOn() {
    const f = await backgroundDraft();
    const a = activationFor(f);
    await a.service.activate(f.version.candidateId);
    const onAt = () => Date.parse(f.storage.governedLifecycleEvents.find(eventId())!.occurredAt);
    const eventId = () =>
      `capability-lifecycle:${a.approvals().find((item) => item.status === "approved")!.approvalId}`;
    return { f, ...a, start: onAt(), skillId: candidateRuntimeSkillId(f.version.candidateId) };
  }

  it("unused learned skill archives after 30 days", async () => {
    const a = await switchedOn();
    expect(await a.service.archiveUnused(new Date(a.start + 30 * DAY - 1))).toEqual([]);
    expect(await a.service.archiveUnused(new Date(a.start + 30 * DAY))).toEqual([a.f.version.candidateId]);
    expect(a.state()).toBe("revoked");
    expect(a.resolveApproval).toHaveBeenLastCalledWith(expect.any(String), {
      decision: "approve",
      resolvedBy: LEARNED_SKILL_ACTOR_ID,
      resolutionNote: "unused_30_days",
    });
  });

  it("counts from the last use", async () => {
    const a = await switchedOn();
    a.uses[a.skillId] = { lastUsedAt: new Date(a.start + 10 * DAY).toISOString() };
    expect(await a.service.archiveUnused(new Date(a.start + 39 * DAY))).toEqual([]);
    expect(await a.service.archiveUnused(new Date(a.start + 40 * DAY))).toHaveLength(1);
  });

  it("counts a chat turn that loaded it on its own", async () => {
    const a = await switchedOn();
    const lastUsedAt = new Date(a.start + 20 * DAY).toISOString();
    const turns = vi
      .spyOn(a.f.storage.chatTurnCapabilityProfiles, "countSkillUsesSince")
      .mockImplementation((since) => (lastUsedAt >= since ? [{ skillId: a.skillId, uses: 1, lastUsedAt }] : []));
    // An older read of the skill must not hide the later turn.
    a.uses[a.skillId] = { lastUsedAt: new Date(a.start + 5 * DAY).toISOString() };
    expect(await a.service.archiveUnused(new Date(a.start + 50 * DAY - 1))).toEqual([]);
    expect(turns).toHaveBeenLastCalledWith(new Date(a.start + 20 * DAY - 1).toISOString());
    expect(await a.service.archiveUnused(new Date(a.start + 50 * DAY))).toHaveLength(1);
  });

  it("keeps a pinned skill, and one a schedule names", async () => {
    const a = await switchedOn();
    const late = new Date(a.start + 90 * DAY);
    a.uses[a.skillId] = { pinned: true };
    expect(await a.service.archiveUnused(late)).toEqual([]);
    delete a.uses[a.skillId];
    vi.spyOn(a.f.storage.cronJobs, "list").mockReturnValue([
      { name: "Fridays", action: "agent_turn", actionConfig: { prompt: "Do a Document review of the notes" } },
    ] as never);
    expect(await a.service.archiveUnused(late)).toEqual([]);
    expect(a.state()).toBe("approved");
    // A maintenance job never uses a skill, whatever it is called.
    vi.spyOn(a.f.storage.cronJobs, "list").mockReturnValue([
      { name: "Weekly Document Review", action: "curator" },
    ] as never);
    expect(await a.service.archiveUnused(late)).toHaveLength(1);
  });

  it("keeps a skill the operator switched on, and does nothing while the setting is off", async () => {
    const a = await switchedOn();
    const late = new Date(a.start + 90 * DAY);
    a.settings.enabled = false;
    expect(await a.service.archiveUnused(late)).toEqual([]);
    a.settings.enabled = true;
    const { candidateId, versionId } = a.f.version;
    for (const ask of ["revokeCandidate", "promoteCandidate"] as const) {
      const { pendingApproval } = await a.capabilities[ask](candidateId, a.revision(), versionId, "operator-1");
      await a.resolveApproval(pendingApproval!.approvalId, { decision: "approve", resolvedBy: "operator-1" });
    }
    expect(await a.service.archiveUnused(late)).toEqual([]);
    expect(a.state()).toBe("approved");
  });

  it("finds an old skill however many newer candidates there are", async () => {
    const a = await switchedOn();
    vi.spyOn(a.f.storage.candidateSkillVersions, "list").mockReturnValue([]);
    expect(await a.service.archiveUnused(new Date(a.start + 30 * DAY))).toHaveLength(1);
  });

  it("archives an eligible skill beyond a full page of pinned versions", async () => {
    const a = await switchedOn();
    const versions = a.f.storage.candidateSkillVersions;
    const older = new Date(a.start - DAY).toISOString();
    a.f.storage.db.transaction("immediate", () => {
      for (let index = 0; index < 500; index++) {
        const id = "pinned-" + index;
        versions.upsert({ ...a.f.version, candidateId: id, versionId: id, createdAt: older, updatedAt: older });
        versions.updateLifecycleState(id, "approved", older);
        a.uses[candidateRuntimeSkillId(id)] = { pinned: true };
      }
    });
    const list = vi.spyOn(versions, "listSwitchedOnLearned");
    const late = new Date(a.start + 30 * DAY);
    expect(await a.service.archiveUnused(late)).toEqual([a.f.version.candidateId]);
    expect(await a.service.archiveUnused(late)).toEqual([]);
    expect(list).toHaveBeenCalledTimes(4);
    expect(a.state()).toBe("revoked");
    expect(versions.get("pinned-0").lifecycleState).toBe("approved");
  });

  it("looks once a day", async () => {
    const a = await switchedOn();
    const archive = vi.spyOn(a.service, "archiveUnused");
    await a.service.runMaintenance(new Date(a.start));
    await a.service.runMaintenance(new Date(a.start + DAY - 1));
    expect(archive).toHaveBeenCalledOnce();
    await a.service.runMaintenance(new Date(a.start + DAY));
    expect(archive).toHaveBeenCalledTimes(2);
  });
});
