import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { LearningReviewSource } from "@goatcitadel/contracts";
import { createSqliteAsyncStorage, type Storage } from "@goatcitadel/storage";
import { vi } from "vitest";
import { BackgroundSkillDraftService } from "./background-skill-draft-service.js";
import { TempMigratedStorages } from "./migrated-storage.test-support.js";
import { SkillLearningService } from "./skill-learning-service.js";

/** Real storage and the real staging services, so learned-skill tests start from candidates as the Gateway makes them. */
const storages = new TempMigratedStorages();
const opened: Array<{ root: string; storage: Storage }> = [];

export async function cleanupLearnedSkillFixtures(): Promise<void> {
  for (const { root, storage } of opened.splice(0)) {
    storage.close();
    await fs.rm(root, { recursive: true, force: true });
  }
  storages.cleanup();
}

const at = (second: number) => new Date(Date.UTC(2026, 11, 8, 12, 0, second)).toISOString();

async function open() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gc-learned-assessment-"));
  await fs.mkdir(path.join(root, "candidates"), { recursive: true });
  const storage = storages.open({
    transcriptsDir: path.join(root, "transcripts"),
    auditDir: path.join(root, "audit"),
  });
  opened.push({ root, storage });
  const deps = { storage: createSqliteAsyncStorage(storage), rootDir: root, candidateRoot: "candidates" };
  return { root, storage, deps };
}

export function draftMarkdown(input: { frontmatter?: string[]; name?: string } = {}): string {
  const sections = {
    "When to use": "Review a supplied document before publication.",
    Inputs: "A document and the expected requirements. Ask for missing inputs.",
    Instructions: "1. Read the requirements.\n2. Compare each one.\n3. Record discrepancies.",
    "Failure handling": "Stop when the source is unavailable and ask for a readable copy.",
    Output: "A list of discrepancies with source references.",
    Verification: "Confirm every discrepancy against the original source.",
    Boundaries: "Do not publish or modify the supplied document.",
  };
  return [
    "---",
    `name: ${input.name ?? "document-review"}`,
    "description: Review supplied documents using repeatable evidence checks.",
    ...(input.frontmatter ?? []),
    "---",
    "# Document review",
    ...Object.entries(sections).map(([heading, text]) => `\n## ${heading}\n\n${text}`),
  ].join("\n");
}

/** Two turns, the second following the first, or replacing it when the first was retried or edited. */
export async function backgroundDraft(markdown = draftMarkdown(), options: { firstTurnReplaced?: boolean } = {}) {
  const f = await open();
  const source = (index: number): LearningReviewSource => ({
    workspaceId: "default",
    sessionId: "chat",
    sessionIncarnationId: "incarnation",
    controllerGeneration: 1,
    parentRunId: `parent-${index}`,
    postCommitGenerationId: `generation-${index}`,
    sourceTurnId: `turn-${index}`,
    effectExecutionId: `effect-${index}`,
    sourceHash: "a".repeat(64),
  });
  const sources = [source(1), source(2)];
  const [queued] = sources.map((item, index) =>
    f.storage.backgroundLearningJobs.enqueue({
      source: item,
      kind: "review",
      destinations: ["skill"],
      due: index === 0,
    }),
  );
  const run = f.storage.durableRuns.tryClaimQueuedRunWithDatabaseClock({
    runId: f.storage.backgroundLearningJobs.get(queued!.jobId)!.runId,
    workerId: "fixture",
    leaseDurationMs: 60_000,
  })!;
  f.storage.backgroundLearningJobs.freeze(queued!.jobId, { runId: run.runId, leaseOwnerId: run.leaseOwnerId! });
  for (const { sourceTurnId } of sources)
    f.storage.chatTurnTraces.create({
      turnId: sourceTurnId,
      sessionId: "chat",
      ...(sourceTurnId === "turn-2" && !options.firstTurnReplaced ? { parentTurnId: "turn-1" } : {}),
      userMessageId: `user-${sourceTurnId}`,
      assistantMessageId: `assistant-${sourceTurnId}`,
      status: "completed",
      mode: "chat",
      webMode: "off",
      memoryMode: "auto",
      thinkingLevel: "standard",
      finishedAt: at(1),
      completion: { status: "complete", providerCallCount: 1, repaired: false },
    });
  const eligible = vi.spyOn(f.storage.backgroundLearningJobs, "readEligibleSource").mockImplementation((input) => ({
    ...input,
    source: { ...input, sourceHash: "a".repeat(64) },
    userText: "Review this document",
    assistantText: "Compared the requirements.",
  }));
  const draft = await new BackgroundSkillDraftService(f.deps).proposeBackgroundSkillDraft({
    jobId: queued!.jobId,
    workspaceId: "default",
    sessionId: "chat",
    sources,
    markdown,
  });
  return {
    ...f,
    version: f.storage.candidateSkillVersions.get(draft.versionId),
    proposalId: draft.proposalId,
    eligible,
  };
}

const CORRECTION = "Release review: Always run the focused test suite before publishing changes.";

export async function learnedCorrection(correction = CORRECTION) {
  const f = await open();
  const service = new SkillLearningService({ ...f.deps, readEffectiveConfigRevision: () => 1, now: () => at(50) });
  const learn = async (sessionId: string) => {
    f.storage.chatSessionMeta.ensure(sessionId, at(1), "default");
    f.storage.chatMessages.upsert(
      {
        messageId: `assistant-${sessionId}`,
        sessionId,
        role: "assistant",
        sourceAuthority: "agent_proposed",
        actorType: "agent",
        actorId: "assistant",
        content: `Answer in ${sessionId}`,
        timestamp: at(2),
      },
      at(2),
    );
    f.storage.chatTurnTraces.create({
      turnId: `turn-${sessionId}`,
      sessionId,
      userMessageId: `user-${sessionId}`,
      assistantMessageId: `assistant-${sessionId}`,
      status: "completed",
      mode: "chat",
      webMode: "off",
      memoryMode: "auto",
      thinkingLevel: "standard",
      startedAt: at(1),
      finishedAt: at(3),
    });
    return service.learnFromLatestTurn({
      sessionId,
      correction,
      actor: { actorId: "operator", authActorSource: "loopback" },
    });
  };
  await learn("chat-a");
  await learn("chat-b");
  const staged = await learn("chat-c");
  return { ...f, learn, staged, version: f.storage.candidateSkillVersions.get(staged.versionId!) };
}
