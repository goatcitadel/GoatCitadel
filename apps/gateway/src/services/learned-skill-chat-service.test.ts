import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { listWorkspaceCandidateSkills } from "./candidate-skill-catalog-service.js";
import { activationFor, type LearnedSkillFixture } from "./learned-skill-activation.test-support.js";
import { LearnedSkillChatService } from "./learned-skill-chat-service.js";
import { readLearnedSkillChatProvenance } from "./learned-skill-chat-provenance.js";
import { LEARNED_SKILL_ASK_COPY, LEARNED_SKILL_SWITCHED_ON_COPY } from "./learned-skill-copy.js";
import { LEARNED_SKILL_ACTOR_ID } from "./learned-skill-lifecycle.js";
import { backgroundDraft, cleanupLearnedSkillFixtures, learnedCorrection } from "./learned-skill.test-support.js";
import { MIGRATED_STORAGE_WARMUP_TIMEOUT_MS, warmMigratedStorage } from "./migrated-storage.test-support.js";

vi.mock("./learned-skill-chat-provenance.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./learned-skill-chat-provenance.js")>()),
  readLearnedSkillChatProvenance: vi.fn(),
}));
const readChat = vi.mocked(readLearnedSkillChatProvenance);
const SAFE_CHAT = { privateOperatorChat: true, unattendedSource: false, outsideContent: false };
const OUTSIDE_CHAT = { ...SAFE_CHAT, outsideContent: true };

beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);
beforeEach(() => {
  readChat.mockReset().mockResolvedValue(SAFE_CHAT);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupLearnedSkillFixtures();
});

function chatFor(f: LearnedSkillFixture, sessionId = "chat") {
  const a = activationFor(f);
  for (const id of ["chat", "chat-a", "chat-c", "other-chat"]) {
    f.storage.chatSessionMeta.ensure(id, undefined, "default");
    f.storage.chatSessionMeta.patch(id, { origin: "operator" });
  }
  vi.spyOn(f.storage.sessions, "getBySessionId").mockImplementation((id) => ({ sessionId: id, kind: "dm" }) as never);
  const service = new LearnedSkillChatService({
    ...f.deps,
    capabilities: a.capabilities,
    activation: a.service,
    resolveApproval: a.resolveApproval,
    deploymentProfile: () => a.settings.profile,
    onError: a.onError,
  });
  const only = async () => {
    const { items } = await service.list(sessionId);
    expect(items).toHaveLength(1);
    return items[0]!;
  };
  const change = async (on: boolean, revision?: number) => {
    const { candidateId, versionId } = f.version;
    const expectedRevision = revision ?? a.revision();
    return service.change({ sessionId, candidateId, versionId, expectedRevision, actorId: "operator-1" }, on);
  };
  const catalog = async () =>
    (
      await listWorkspaceCandidateSkills(
        { rootDir: f.root, storage: f.deps.storage },
        `${f.root}/candidates`,
        "default",
        new Map(),
      )
    ).skills;
  return { ...a, chat: service, only, change, catalog };
}

describe("learned skills in their chat", () => {
  it("shows a skill that switched on by itself, under the last turn it came from", async () => {
    const f = await backgroundDraft();
    const c = chatFor(f);
    await c.service.activate(f.version.candidateId);
    expect(await c.only()).toMatchObject({
      candidateId: f.version.candidateId,
      versionId: f.version.versionId,
      revision: c.revision(),
      turnId: "turn-2",
      name: "document-review",
      state: "switched_on_automatically",
      reason: LEARNED_SKILL_SWITCHED_ON_COPY,
      instructions: expect.stringContaining("Compare each one."),
    });
    expect((await c.only()).instructions).not.toContain("description:");
    expect((await c.chat.list("other-chat")).items).toEqual([]);
    expect((await c.catalog())[0]).toMatchObject({ trustLabel: "Learned, switched on automatically" });
  });

  it("shows a correction's skill only in the chat that completed it", async () => {
    const f = await learnedCorrection();
    const c = chatFor(f, "chat-c");
    expect(await c.only()).toMatchObject({ turnId: "turn-chat-c", state: "off" });
    expect((await c.chat.list("chat-a")).items).toEqual([]);
  });

  it("says why a skill is off, and Switch on approves it as the operator", async () => {
    readChat.mockResolvedValue(OUTSIDE_CHAT);
    const f = await backgroundDraft();
    const c = chatFor(f);
    expect(await c.only()).toMatchObject({ state: "off", reason: LEARNED_SKILL_ASK_COPY.outside_content });
    expect(await c.change(true)).toEqual({ status: "done" });
    expect(await c.only()).toMatchObject({ state: "switched_on" });
    expect(c.approvals()[0]).toMatchObject({ status: "approved", resolvedBy: "operator-1" });
    expect((await c.catalog())[0]).toMatchObject({ trustLabel: "Operator approved" });
  });

  it("Undo revokes immediately", async () => {
    const f = await backgroundDraft();
    const c = chatFor(f);
    await c.service.activate(f.version.candidateId);
    expect(await c.catalog()).toHaveLength(1);
    const shown = (await c.only()).revision;
    expect(await c.change(false, shown)).toEqual({ status: "done" });
    expect(await c.catalog()).toEqual([]);
    expect(await c.only()).toMatchObject({ state: "undone" });
    // A second click still carries the revision it was drawn with.
    expect(await c.change(false, shown)).toEqual({ status: "done" });
    expect(await c.service.activate(f.version.candidateId)).toEqual({ status: "asks", reason: "decided" });
  });

  it("answers two Undo clicks at once with done", async () => {
    const f = await backgroundDraft();
    const c = chatFor(f);
    await c.service.activate(f.version.candidateId);
    const revision = c.revision();
    expect(await Promise.all([c.change(false, revision), c.change(false, revision)])).toEqual([
      { status: "done" },
      { status: "done" },
    ]);
  });

  it("switches an undone skill back on after its chat's work has gone", async () => {
    const f = await backgroundDraft();
    const c = chatFor(f);
    await c.service.activate(f.version.candidateId);
    await c.change(false);
    f.eligible.mockReturnValue(undefined as never);
    expect(await c.change(true)).toEqual({ status: "done" });
    expect(await c.only()).toMatchObject({ state: "switched_on" });
    expect(await c.catalog()).toHaveLength(1);
  });

  it("shows a skill GoatCitadel archived", async () => {
    const f = await backgroundDraft();
    const c = chatFor(f);
    await c.service.activate(f.version.candidateId);
    const { pendingApproval } = await c.capabilities.revokeCandidate(
      f.version.candidateId,
      c.revision(),
      f.version.versionId,
      LEARNED_SKILL_ACTOR_ID,
    );
    await c.resolveApproval(pendingApproval!.approvalId, { decision: "approve", resolvedBy: LEARNED_SKILL_ACTOR_ID });
    expect(await c.only()).toMatchObject({ state: "archived", reason: "It wasn't used for 30 days." });
  });

  it("waits for a separate approval on a shared remote install", async () => {
    const f = await backgroundDraft();
    const c = chatFor(f);
    await c.service.activate(f.version.candidateId);
    c.settings.profile = "remote_hardened";
    c.resolveApproval.mockClear();
    const undo = await c.change(false);
    expect(undo).toMatchObject({ status: "waiting", approvalId: expect.any(String) });
    expect(c.resolveApproval).not.toHaveBeenCalled();
    expect(c.state()).toBe("approved");
  });

  it("switches on when an automatic switch-on stopped halfway", async () => {
    const f = await backgroundDraft();
    const c = chatFor(f);
    const { candidateId, versionId } = f.version;
    await c.capabilities.promoteCandidate(candidateId, c.revision(), versionId, LEARNED_SKILL_ACTOR_ID);
    expect(await c.change(true)).toEqual({ status: "done" });
    expect(await c.only()).toMatchObject({ state: "switched_on" });
  });

  it.each(["operator-1", "someone-else"])("still switches on after %s's request was declined", async (requester) => {
    readChat.mockResolvedValue(OUTSIDE_CHAT);
    const f = await backgroundDraft();
    const c = chatFor(f);
    const { pendingApproval } = await c.capabilities.promoteCandidate(
      f.version.candidateId,
      c.revision(),
      f.version.versionId,
      requester,
    );
    await c.resolveApproval(pendingApproval!.approvalId, { decision: "reject", resolvedBy: "operator-1" });
    expect(await c.only()).toMatchObject({ state: "off", reason: LEARNED_SKILL_ASK_COPY.decided });
    expect(await c.change(true)).toEqual({ status: "done" });
    expect(c.state()).toBe("approved");
  });

  it("offers no Switch on for a draft whose work has changed, and a late click changes nothing", async () => {
    const f = await backgroundDraft();
    const c = chatFor(f);
    expect(await c.only()).not.toHaveProperty("canSwitchOn");
    f.eligible.mockReturnValue(undefined as never);
    expect(await c.only()).toMatchObject({
      state: "off",
      canSwitchOn: false,
      reason: "The work it came from has changed since, so it can't be switched on.",
    });
    const before = c.revision();
    await expect(c.change(true)).rejects.toMatchObject({ httpStatus: 409 });
    expect(c.revision()).toBe(before);
  });

  it("shows nothing in a channel conversation", async () => {
    const f = await backgroundDraft();
    const c = chatFor(f);
    vi.spyOn(f.storage.sessions, "getBySessionId").mockReturnValue({ sessionId: "chat", kind: "group" } as never);
    expect((await c.chat.list("chat")).items).toEqual([]);
    await expect(c.change(true)).rejects.toMatchObject({ httpStatus: 404 });
  });

  it("refuses a stale revision, another workspace and another chat", async () => {
    const f = await backgroundDraft();
    const c = chatFor(f);
    await expect(c.change(true, c.revision() + 1)).rejects.toMatchObject({ code: "WRITE_CONFLICT" });
    await expect(c.chat.list("chat", "elsewhere")).rejects.toMatchObject({ httpStatus: 404 });
    const { candidateId, versionId } = f.version;
    await expect(
      c.chat.change(
        { sessionId: "other-chat", candidateId, versionId, expectedRevision: c.revision(), actorId: "operator-1" },
        true,
      ),
    ).rejects.toMatchObject({ httpStatus: 404 });
    expect(c.state()).toBe("candidate");
  });
});
