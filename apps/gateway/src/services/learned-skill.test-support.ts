import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CandidateSkillVersionRecord, LearningReviewSource } from "@goatcitadel/contracts";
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

/** Two finished turns, frozen for review. */
function reviewedTurns(
  f: Pick<Awaited<ReturnType<typeof open>>, "storage">,
  {
    sessionId,
    idPrefix = "",
    firstTurnReplaced,
  }: { sessionId: string; idPrefix?: string; firstTurnReplaced?: boolean },
) {
  const source = (index: number): LearningReviewSource => ({
    workspaceId: "default",
    sessionId,
    sessionIncarnationId: "incarnation",
    controllerGeneration: 1,
    parentRunId: `${idPrefix}parent-${index}`,
    postCommitGenerationId: `${idPrefix}generation-${index}`,
    sourceTurnId: `${idPrefix}turn-${index}`,
    effectExecutionId: `${idPrefix}effect-${index}`,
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
      sessionId,
      ...(sourceTurnId === sources[1]!.sourceTurnId && !firstTurnReplaced
        ? { parentTurnId: sources[0]!.sourceTurnId }
        : {}),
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
  return { jobId: queued!.jobId, sources, eligible };
}

/** Two turns, the second following the first, or replacing it when the first was retried or edited. */
export async function backgroundDraft(markdown = draftMarkdown(), options: { firstTurnReplaced?: boolean } = {}) {
  const f = await open();
  const { jobId, sources, eligible } = reviewedTurns(f, { sessionId: "chat", ...options });
  const draft = await new BackgroundSkillDraftService(f.deps).proposeBackgroundSkillDraft({
    jobId,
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

export const IMPROVEMENT_REASON = "You asked for totals first, so it now starts with them.";

/** Stages an improvement to the version in use, from two later turns in another chat. */
export async function stageImprovement(
  f: Pick<Awaited<ReturnType<typeof open>>, "storage" | "deps" | "root"> & { version: CandidateSkillVersionRecord },
  options: { sessionId?: string; change?: (markdown: string) => string; baseVersionId?: string } = {},
) {
  const { sessionId = "chat-2" } = options;
  const change =
    options.change ??
    ((markdown: string) => markdown.replace("## Instructions\n\n", "## Instructions\n\nStart with the totals.\n\n"));
  const versions = f.storage.candidateSkillVersions.listByCandidateId(f.version.candidateId, 50);
  const base = versions.find((item) => ["approved", "trusted"].includes(item.lifecycleState)) ?? f.version;
  const markdown = await fs.readFile(path.join(f.root, base.instructionArtifact.relPath), "utf8");
  const { jobId, sources } = reviewedTurns(f, { sessionId, idPrefix: `${sessionId}-` });
  const draft = await new BackgroundSkillDraftService(f.deps).proposeSkillImprovement({
    jobId,
    workspaceId: "default",
    sessionId,
    sources,
    markdown: change(markdown),
    improves: {
      candidateId: f.version.candidateId,
      versionId: options.baseVersionId ?? base.versionId,
      reason: IMPROVEMENT_REASON,
    },
  });
  return draft && { ...draft, version: f.storage.candidateSkillVersions.get(draft.versionId) };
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
