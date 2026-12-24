import fs from "node:fs/promises";
import path from "node:path";
import type { LearningReviewSource } from "@goatcitadel/contracts";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { candidateRuntimeSkillId } from "./candidate-runtime-skills.js";
import { readAdmittedFeatureReferences } from "./chat-learning-skill-manifest.js";
import { readImprovableSkills } from "./improvable-learned-skills.js";
import { activationFor } from "./learned-skill-activation.test-support.js";
import { readLearnedSkillChatProvenance } from "./learned-skill-chat-provenance.js";
import {
  backgroundDraft,
  cleanupLearnedSkillFixtures,
  draftMarkdown,
  IMPROVEMENT_REASON,
  learnedCorrection,
  stageImprovement,
} from "./learned-skill.test-support.js";
import { MIGRATED_STORAGE_WARMUP_TIMEOUT_MS, warmMigratedStorage } from "./migrated-storage.test-support.js";

vi.mock("./chat-learning-skill-manifest.js", () => ({ readAdmittedFeatureReferences: vi.fn() }));
vi.mock("./learned-skill-chat-provenance.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./learned-skill-chat-provenance.js")>()),
  readLearnedSkillChatProvenance: vi.fn(),
}));

beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);
beforeEach(() => {
  vi.mocked(readLearnedSkillChatProvenance)
    .mockReset()
    .mockResolvedValue({ privateOperatorChat: true, unattendedSource: false, outsideContent: false });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupLearnedSkillFixtures();
});

type Fixture = Awaited<ReturnType<typeof backgroundDraft>> | Awaited<ReturnType<typeof learnedCorrection>>;

/** A chat whose last turn loaded the skill's instructions, or opened it with the reading tool. */
async function used(f: Fixture, how: "instructions" | "admission" | "tool" | "not" = "instructions") {
  const skillId = candidateRuntimeSkillId(f.version.candidateId);
  vi.spyOn(f.storage.chatTurnCapabilityProfiles, "findByTurn").mockImplementation(
    (turnId) =>
      (how === "instructions" && turnId === "later-2"
        ? { selection: { activatedSkills: [{ skillId }] } }
        : undefined) as never,
  );
  vi.spyOn(f.storage.chatToolRuns, "readCompleteByTurn").mockImplementation(
    (turnId) =>
      (how === "tool" && turnId === "later-1"
        ? [{ toolName: "skills.read", status: "executed", args: { skillId } }]
        : []) as never,
  );
  // An ordinary turn has no profile of its own: what it loaded was fixed when the message was accepted.
  vi.mocked(readAdmittedFeatureReferences).mockImplementation(async (_storage, turnId) =>
    how === "admission" && turnId === "later-2"
      ? ({ references: { selectedSkills: { activatedSkills: [{ skillId }] } } } as never)
      : undefined,
  );
  const onError = vi.fn();
  const read = () =>
    readImprovableSkills(
      { ...f.deps, onError },
      {
        workspaceId: "default",
        sources: ["later-1", "later-2"].map((sourceTurnId) => ({ sourceTurnId }) as LearningReviewSource),
      },
    );
  return { read, onError };
}

async function switchedOn(markdown?: string) {
  const f = await backgroundDraft(markdown);
  const a = activationFor(f);
  await a.service.activate(f.version.candidateId);
  return { ...f, a };
}

describe("the learned skills a review may improve", () => {
  it.each(["instructions", "admission", "tool"] as const)("offers one these turns used: %s", async (how) => {
    const f = await switchedOn();
    const { read } = await used(f, how);
    expect(await read()).toEqual([
      { candidateId: f.version.candidateId, versionId: f.version.versionId, markdown: draftMarkdown() },
    ]);
  });

  it("offers a skill learned from corrections", async () => {
    const f = await learnedCorrection();
    await activationFor(f).service.activate(f.version.candidateId);
    expect(await (await used(f)).read()).toMatchObject([{ candidateId: f.version.candidateId }]);
  });

  it("offers nothing when these turns didn't use it, or it is off", async () => {
    const f = await switchedOn();
    expect(await (await used(f, "not")).read()).toEqual([]);
    const off = await backgroundDraft();
    expect(await (await used(off)).read()).toEqual([]);
  });

  it("leaves a skill alone when its file was edited", async () => {
    const f = await switchedOn();
    await fs.appendFile(path.join(f.root, f.version.instructionArtifact.relPath), "\nMine.\n");
    const { read, onError } = await used(f);
    expect(await read()).toEqual([]);
    expect(onError).toHaveBeenCalledWith(f.version.candidateId, expect.any(Error));
  });

  it("leaves a skill that didn't come from chats alone", async () => {
    const f = await switchedOn();
    const { candidateSkillVersions } = f.storage;
    const list = candidateSkillVersions.listByCandidateId.bind(candidateSkillVersions);
    vi.spyOn(candidateSkillVersions, "listByCandidateId").mockImplementation((...args) =>
      list(...args).map((version) => ({ ...version, sourceKind: "workflow_capture" })),
    );
    expect(await (await used(f)).read()).toEqual([]);
  });

  it("leaves out a skill too long to send, and one of another workspace", async () => {
    const long = await switchedOn(draftMarkdown().replace("3. Record", `3. ${"Check again. ".repeat(700)}Record`));
    expect(await (await used(long)).read()).toEqual([]);
    const f = await switchedOn();
    await used(f);
    expect(
      await readImprovableSkills(
        { ...f.deps, onError: vi.fn() },
        { workspaceId: "other", sources: [{ sourceTurnId: "later-2" } as LearningReviewSource] },
      ),
    ).toEqual([]);
  });

  it("offers nothing more while an improvement waits for the operator, for 30 days", async () => {
    const f = await switchedOn();
    await stageImprovement(f);
    const { read } = await used(f);
    expect(await read()).toEqual([]);
    vi.useFakeTimers({ now: Date.now() + 31 * 24 * 60 * 60 * 1_000, toFake: ["Date"] });
    try {
      expect(await read()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a skill alone while an approval for it is open", async () => {
    const f = await switchedOn();
    await f.a.capabilities.revokeCandidate(f.version.candidateId, f.a.revision(), f.version.versionId, "operator-1");
    expect(await (await used(f)).read()).toEqual([]);
  });
});

describe("staging an improvement", () => {
  it("adds a version that is off, and leaves the one in use and its files as they were", async () => {
    const f = await switchedOn();
    const before = f.a.revision();
    const staged = (await stageImprovement(f))!;
    expect(staged).toMatchObject({ candidateId: f.version.candidateId, activationPerformed: false });
    expect(staged.version).toMatchObject({
      sourceKind: "background_workflow",
      lifecycleState: "candidate",
      supersedesVersionId: f.version.versionId,
      title: f.version.title,
    });
    expect(f.a.revision()).toBe(before + 1);
    expect(f.a.state()).toBe("approved");
    expect(await fs.readFile(path.join(f.root, f.version.instructionArtifact.relPath), "utf8")).toBe(draftMarkdown());
    const manifest = JSON.parse(await fs.readFile(path.join(f.root, staged.version.manifestArtifact.relPath), "utf8"));
    expect(manifest).toMatchObject({
      supersedesVersionId: f.version.versionId,
      improvementReason: IMPROVEMENT_REASON,
      sourceSessionId: "chat-2",
    });
    expect(f.storage.capabilityProposals.find(staged.proposalId)).toMatchObject({
      candidateId: f.version.candidateId,
      status: "proposed",
    });
  });

  it("stages nothing when the version it was written for is no longer the one in use", async () => {
    const f = await switchedOn();
    expect(await stageImprovement(f, { baseVersionId: "background-version-gone" })).toBeUndefined();
    const { pendingApproval } = await f.a.capabilities.revokeCandidate(
      f.version.candidateId,
      f.a.revision(),
      f.version.versionId,
      "operator-1",
    );
    await f.a.resolveApproval(pendingApproval!.approvalId, { decision: "approve", resolvedBy: "operator-1" });
    expect(await stageImprovement(f, { sessionId: "chat-3" })).toBeUndefined();
    expect(f.storage.candidateSkillVersions.listByCandidateId(f.version.candidateId, 10)).toHaveLength(1);
  });

  it("improves a skill learned from corrections, whose sections differ", async () => {
    const f = await learnedCorrection();
    const a = activationFor(f);
    await a.service.activate(f.version.candidateId);
    const change = (markdown: string) => markdown.replace("## Instructions\n", "## Instructions\n\nTotals first.\n");
    const staged = (await stageImprovement(f, { change }))!;
    expect(await a.service.activate(f.version.candidateId)).toEqual({ status: "switched_on" });
    expect(f.storage.candidateSkillVersions.get(staged.versionId).lifecycleState).toBe("approved");
    expect(a.state()).toBe("deprecated");
  });

  it("is still the newest version when its review was queued before the version it improves", async () => {
    const f = await switchedOn();
    const later = new Date(Date.now() + 60_000).toISOString();
    const find = f.storage.candidateSkillVersions.find.bind(f.storage.candidateSkillVersions);
    vi.spyOn(f.storage.candidateSkillVersions, "find").mockImplementation((id) => {
      const version = find(id);
      return version?.versionId === f.version.versionId ? { ...version, createdAt: later } : version;
    });
    expect((await stageImprovement(f))!.version.createdAt > later).toBe(true);
  });

  it("refuses one that adds tools, whatever the review returned", async () => {
    const f = await switchedOn();
    const change = (markdown: string) =>
      markdown
        .replace("name: document-review", "name: document-review\nmetadata:\n  tools: [shell.exec]")
        .replace("2. Compare", "2. Check");
    await expect(stageImprovement(f, { change })).rejects.toThrow("name, tools or settings");
  });
});
