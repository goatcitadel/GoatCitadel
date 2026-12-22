import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { canAutoActivateLearnedSkill, type CandidateSkillVersionRecord } from "@goatcitadel/contracts";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { assessLearnedSkill } from "./learned-skill-assessment.js";
import { readLearnedSkillChatProvenance } from "./learned-skill-chat-provenance.js";
import { legacyLearnedSkillText } from "./learned-skill-text.js";
import {
  backgroundDraft,
  cleanupLearnedSkillFixtures,
  draftMarkdown,
  learnedCorrection,
} from "./learned-skill.test-support.js";
import { MIGRATED_STORAGE_WARMUP_TIMEOUT_MS, warmMigratedStorage } from "./migrated-storage.test-support.js";

// The chat reader has its own suite. Here it answers per chat, so each test shows which chats and turns are asked about.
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

/** The candidate as if it had been staged with different text: the file and its recorded hash agree. */
async function restaged(
  root: string,
  version: CandidateSkillVersionRecord,
  key: "instructionArtifact" | "manifestArtifact",
  change: (text: string) => string,
): Promise<CandidateSkillVersionRecord> {
  const file = path.join(root, version[key].relPath);
  const before = await fs.readFile(file, "utf8");
  const text = change(before);
  expect(text).not.toBe(before);
  await fs.writeFile(file, text);
  const sha256 = createHash("sha256").update(text).digest("hex");
  return { ...version, [key]: { ...version[key], bytes: Buffer.byteLength(text), sha256 } };
}

describe("a skill drafted from finished chats", () => {
  it("passes the floor and is checked up to its last source turn", async () => {
    const f = await backgroundDraft();
    const facts = await assessLearnedSkill(f.deps, f.version);
    expect(facts).toMatchObject({
      assessment: { ...SAFE_CHAT, sourcesCurrent: true, scanVerdict: "clean", shadowsBundledName: false },
      origin: { kind: "background_workflow" },
      sessionId: "chat",
      sourceTurnIds: ["turn-1", "turn-2"],
    });
    expect(canAutoActivateLearnedSkill(f.version, facts.assessment, facts.envelope, facts.origin)).toEqual({
      ok: true,
    });
    expect(readChat.mock.calls.map(([, input]) => input)).toEqual([
      { workspaceId: "default", sessionId: "chat", turnId: "turn-2" },
    ]);
  });

  it("checks an answer that a retry or edit replaced, because the draft was written from it too", async () => {
    readChat.mockImplementation(async (_storage, { turnId }) => ({
      ...SAFE_CHAT,
      outsideContent: turnId === "turn-1",
    }));
    const f = await backgroundDraft(draftMarkdown(), { firstTurnReplaced: true });
    const facts = await assessLearnedSkill(f.deps, f.version);
    expect(facts.assessment.outsideContent).toBe(true);
    expect(canAutoActivateLearnedSkill(f.version, facts.assessment, facts.envelope, facts.origin).ok).toBe(false);
  });

  it("reports what the chat reader found", async () => {
    readChat.mockResolvedValue({ privateOperatorChat: false, unattendedSource: true, outsideContent: true });
    const f = await backgroundDraft();
    expect((await assessLearnedSkill(f.deps, f.version)).assessment).toMatchObject({
      privateOperatorChat: false,
      unattendedSource: true,
      outsideContent: true,
    });
  });

  it("reports changed sources instead of failing", async () => {
    const f = await backgroundDraft();
    f.eligible.mockReturnValue(undefined);
    expect((await assessLearnedSkill(f.deps, f.version)).assessment.sourcesCurrent).toBe(false);
  });

  it("does not hide a storage failure as changed sources", async () => {
    const f = await backgroundDraft();
    f.eligible.mockImplementation(() => {
      throw new Error("database is closed");
    });
    await expect(assessLearnedSkill(f.deps, f.version)).rejects.toThrow("database is closed");
  });

  it("refuses a file that changed after it was drafted", async () => {
    const f = await backgroundDraft();
    const file = path.join(f.root, f.version.instructionArtifact.relPath);
    const text = await fs.readFile(file, "utf8");
    await fs.writeFile(file, text.replace("Compare", "Compose"));
    await expect(assessLearnedSkill(f.deps, f.version)).rejects.toThrow("hash changed");
  });

  it.each([
    ["tools", ["metadata:", "  tools: [shell.exec]"], { toolIds: ["shell.exec"] }],
    [
      "requirements",
      ["metadata:", "  requires: [git]"],
      { dependencies: { packages: [], nativeRequirements: ["git"] } },
    ],
    [
      "keywords, which would choose when the skill is used",
      ["metadata:", "  keywords: [the]"],
      { dependencies: { packages: [], nativeRequirements: ["metadata.keywords"] } },
    ],
    [
      "any other field",
      ["allowed-tools: shell"],
      { dependencies: { packages: [], nativeRequirements: ["allowed-tools"] } },
    ],
  ])("counts %s as added permissions", async (_label, frontmatter, envelope) => {
    const f = await backgroundDraft(draftMarkdown({ frontmatter }));
    const facts = await assessLearnedSkill(f.deps, f.version);
    expect(facts.envelope).toMatchObject(envelope);
    expect(canAutoActivateLearnedSkill(f.version, facts.assessment, facts.envelope, facts.origin)).toEqual({
      ok: false,
      reason: "adds_permissions",
    });
  });

  it("accepts a version and tags", async () => {
    const f = await backgroundDraft(draftMarkdown({ frontmatter: ["metadata:", '  version: "1"', "  tags: [docs]"] }));
    const facts = await assessLearnedSkill(f.deps, f.version);
    expect(canAutoActivateLearnedSkill(f.version, facts.assessment, facts.envelope, facts.origin).ok).toBe(true);
  });

  // Drafting refuses both of these already; the check does not rely on that.
  it("counts a web address in the instructions as network access", async () => {
    const f = await backgroundDraft();
    const version = await restaged(f.root, f.version, "instructionArtifact", (text) =>
      text.replace("Compare each one", "Compare with https://example.com/rules"),
    );
    expect((await assessLearnedSkill(f.deps, version)).envelope.networkOrigins).toEqual(["SKILL.md"]);
  });

  it("reports instructions the safety scan objects to", async () => {
    const f = await backgroundDraft();
    const version = await restaged(f.root, f.version, "instructionArtifact", (text) =>
      text.replace("Compare each one", "Run rm -rf build"),
    );
    expect((await assessLearnedSkill(f.deps, version)).assessment.scanVerdict).toBe("warn");
  });

  it("notices a built-in skill's name", async () => {
    const f = await backgroundDraft(draftMarkdown({ name: "research" }));
    expect((await assessLearnedSkill(f.deps, f.version)).assessment.shadowsBundledName).toBe(true);
  });
});

describe("a skill learned from corrections", () => {
  it("passes the floor, checks every chat behind it and belongs to the chat that completed it", async () => {
    const f = await learnedCorrection();
    const facts = await assessLearnedSkill(f.deps, f.version);
    expect(facts).toMatchObject({
      origin: { kind: "operator_correction", poisoningStatus: "clean", operatorAuthored: true },
      sessionId: "chat-c",
      sourceTurnIds: ["turn-chat-c"],
    });
    expect(canAutoActivateLearnedSkill(f.version, facts.assessment, facts.envelope, facts.origin)).toEqual({
      ok: true,
    });
    expect(readChat.mock.calls.map(([, input]) => `${input.sessionId}/${input.turnId}`).sort()).toEqual([
      "chat-a/turn-chat-a",
      "chat-b/turn-chat-b",
      "chat-c/turn-chat-c",
    ]);
  });

  it.each([
    ["privateOperatorChat", false],
    ["unattendedSource", true],
    ["outsideContent", true],
  ] as const)("lets one earlier chat decide %s", async (field, value) => {
    const f = await learnedCorrection();
    readChat.mockImplementation(async (_storage, input) =>
      input.sessionId === "chat-a" ? { ...SAFE_CHAT, [field]: value } : SAFE_CHAT,
    );
    expect((await assessLearnedSkill(f.deps, f.version)).assessment).toMatchObject({ ...SAFE_CHAT, [field]: value });
  });

  it("reports changed sources when an answer it corrected was edited", async () => {
    const f = await learnedCorrection();
    const message = f.storage.chatMessages.get("assistant-chat-a")!;
    f.storage.db
      .prepare("UPDATE chat_messages SET content = ? WHERE message_id = ?")
      .run("A different answer", message.messageId);
    expect((await assessLearnedSkill(f.deps, f.version)).assessment.sourcesCurrent).toBe(false);
  });

  it("reports changed sources when a later correction on the topic disagrees", async () => {
    const f = await learnedCorrection();
    vi.spyOn(f.storage.skillLearningEvidence, "summarizeRecurrence").mockReturnValue({
      workspaceId: "default",
      targetKey: "skill:release-review",
      fingerprint: f.version.sourceFingerprint!,
      distinctSessionCount: 3,
      hasConflictingFingerprint: true,
      hasNonCleanEvidence: false,
      minimumDistinctSessions: 3,
      automaticStagingEligible: false,
    });
    expect((await assessLearnedSkill(f.deps, f.version)).assessment.sourcesCurrent).toBe(false);
  });

  it("does not vouch for text staged before learned skills could be switched on", async () => {
    const f = await learnedCorrection();
    const version = await restaged(
      f.root,
      f.version,
      "instructionArtifact",
      () =>
        legacyLearnedSkillText({ title: "Release review", correction: "Run tests.", targetKey: "skill:release-review" })
          .markdown,
    );
    expect((await assessLearnedSkill(f.deps, version)).assessment.sourcesCurrent).toBe(false);
  });

  it("does not vouch for more chats than it reads", async () => {
    const f = await learnedCorrection();
    const [link] = f.storage.candidateSkillEvidenceLinks.listByVersion(f.version.versionId);
    vi.spyOn(f.storage.candidateSkillEvidenceLinks, "listByVersion").mockReturnValue(
      Array.from({ length: 51 }, () => link!),
    );
    expect((await assessLearnedSkill(f.deps, f.version)).assessment.outsideContent).toBe(true);
    expect(readChat.mock.calls.length).toBeLessThanOrEqual(50);
  });

  it("reads who wrote the correction from the hashed manifest", async () => {
    const f = await learnedCorrection();
    const version = await restaged(f.root, f.version, "manifestArtifact", (text) =>
      text.replace('"authenticated_operator"', '"model"'),
    );
    expect((await assessLearnedSkill(f.deps, version)).origin).toMatchObject({ operatorAuthored: false });
  });
});

it("refuses a kind of candidate it has no checks for", async () => {
  const f = await backgroundDraft();
  await expect(assessLearnedSkill(f.deps, { ...f.version, sourceKind: "workflow_capture" })).rejects.toThrow(
    "not a learned skill",
  );
});
