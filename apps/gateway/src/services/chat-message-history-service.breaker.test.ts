import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { ChatMessageRecord, ChatTurnTraceRecord } from "@goatcitadel/contracts";
import { buildChatCompactionAttemptId, ChatConversationSummaryRepository, createDatabase } from "@goatcitadel/storage";
import { COMPACTION_REQUEST_DIMENSION_HASH, buildCompactionRequest } from "./chat-compaction-request.js";
import { estimateLocalChatInput } from "./chat-agent-prompt-budget-receipt.js";
import type { LocalChatCompaction } from "./chat-compaction-thresholds.js";
import { openOnMigratedFile } from "./migrated-snapshot.test-support.js";
import { MIGRATED_STORAGE_WARMUP_TIMEOUT_MS, warmMigratedStorage } from "./migrated-storage.test-support.js";
import {
  buildLlmMessagesFromBranchPath,
  type ChatCompactionDimension,
  type ChatMessageHistoryDependencies,
} from "./chat-message-history-service.js";

const DIMENSION_A: ChatCompactionDimension = {
  dimensionHash: "breaker-dimension-a",
  providerId: "openai",
  model: "gpt-4.1",
  profileFingerprint: "profile-a",
  persistState: true,
};
const createdFiles: string[] = [];
beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);

afterEach(() => {
  for (const file of createdFiles.splice(0)) {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

describe("local chat history pressure", () => {
  const dimension = { ...DIMENSION_A, providerId: "llamacpp", model: "Qwen", dimensionHash: "local-qwen" };
  const local = { contextWindow: 65_536, outputTokenLimit: 4096, percent: 80 };

  it.each([
    [52_427, 80, false, false],
    [52_428, 80, false, true],
    [39_321, 60, false, true],
    [46_952, 80, true, true],
  ] as const)("checks %i tokens, %i percent and tool work %s", async (tokens, percent, tools, expected) => {
    const fixture = createFixture();
    try {
      const ids = turnIds(6);
      // Pressure includes the newest answer, which the previous input receipt did not count.
      const reply = { role: "assistant" as const, content: "assistant 6 Keep the constraint." };
      const replyTokens = estimateLocalChatInput({ messages: [reply] }) - estimateLocalChatInput({ messages: [] });
      const state = createState(ids, usage("turn-6", tokens - replyTokens, dimension), "Keep the constraint.");
      if (tools) state.tracesById.get("turn-6")!.toolRuns = [{ toolName: "file.read" } as never];
      const onCompaction = vi.fn(async () => undefined);
      const messages = await build(
        fixture.repo,
        state,
        ids,
        dimension,
        {
          ...local,
          percent,
          outputTokenLimit: 16_384,
        },
        undefined,
        undefined,
        onCompaction,
      );
      if (expected) {
        expect(onCompaction).toHaveBeenCalledWith(
          expect.objectContaining({ local: true, phase: "before", turnIds: turnIds(2) }),
        );
      } else {
        expect(onCompaction).not.toHaveBeenCalled();
      }
      expect(messages[0]?.role === "system").toBe(expected);
      expect(messages.some((entry) => entry.content === "assistant 6 Keep the constraint.")).toBe(true);
      expect(
        fixture.repo.listCompactionStates("session-1", dimension.dimensionHash).map((s) => s.boundaryTurnIds),
      ).toEqual(expected ? [turnIds(4)] : []);
    } finally {
      fixture.db.close();
    }
  });

  it("counts the next message on top of reported usage including previously added context", async () => {
    const fixture = createFixture();
    try {
      const ids = turnIds(6);
      const state = createState(ids, usage("turn-6", 51_000, dimension), "Keep the constraint.");
      const next = message("new", "user", "word ".repeat(2000));
      const result = await build(fixture.repo, state, ids, dimension, local, next);
      expect(result[0]?.role).toBe("system");
      expect(result.at(-1)?.content).toBe(next.content);
    } finally {
      fixture.db.close();
    }
  });

  it.each([true, false])("keeps room for tools and memory when deciding where to stop (reported %s)", async (exact) => {
    const fixture = createFixture();
    try {
      const ids = turnIds(10);
      const state = createState(ids, usage("turn-10", 54_000, { ...dimension, exact }), "Keep the record.");
      // About 41k of the last prompt was transcript. Four turns would get
      // history below the target but leave the full prompt above rearm.
      for (const id of ids.slice(0, -1)) {
        state.messagesById.get(`assistant-${id}`)!.content = "word ".repeat(4600);
      }
      const result = await build(fixture.repo, state, ids, dimension, local);
      expect(result.filter((m) => m.role === "assistant")).toHaveLength(4);
      expect(fixture.repo.listCompactionStates("session-1", dimension.dimensionHash)[0]?.boundaryTurnIds).toEqual(
        turnIds(6),
      );
      const pending = fixture.repo.getCompactionBreaker("session-1", dimension.dimensionHash);
      expect(pending?.status).toBe("awaiting_evidence");
      const more = createState(
        turnIds(11),
        usage("turn-11", 20_000, { ...dimension, exact: false }),
        "Keep the record.",
      );
      for (const [id, record] of state.messagesById) more.messagesById.set(id, record);
      await build(fixture.repo, more, turnIds(11), dimension, local);
      expect(fixture.repo.listCompactionStates("session-1", dimension.dimensionHash)[0]?.armed).toBe(false);
      expect(fixture.repo.getCompactionBreaker("session-1", dimension.dimensionHash)).toEqual(pending);
    } finally {
      fixture.db.close();
    }
  });

  it("ignores mismatched, failed or malformed estimates when checking initial local pressure", async () => {
    const fixture = createFixture();
    try {
      const ids = turnIds(6);
      for (const issue of ["route", "fingerprint", "failed", "missing", "malformed"]) {
        const state = createState(ids, usage("turn-6", 54_000, { ...dimension, exact: false }), "Keep this.");
        const trace = state.tracesById.get("turn-6")!;
        const receipt = trace.completion!.firstProviderRequestUsage!;
        if (issue === "route") receipt.model = "other";
        if (issue === "fingerprint") receipt.compactionDimensionHash = "other";
        if (issue === "failed") trace.status = "failed";
        if (issue === "missing") receipt.unavailableReason = "request_failed_before_usage";
        if (issue === "malformed") receipt.effectiveInputTokens = 54_000.5;
        await build(fixture.repo, state, ids, dimension, local);
        expect(fixture.repo.listCompactionStates("session-1", dimension.dimensionHash), issue).toEqual([]);
      }
    } finally {
      fixture.db.close();
    }
  });

  it("counts new input, trims toward 45%, then only rearms from newer reported usage", async () => {
    const fixture = createFixture();
    try {
      const ids = turnIds(10);
      const state = createState(ids, usage("turn-10", 10_000, dimension), "Keep the record.");
      for (const record of state.messagesById.values()) {
        if (record.role === "assistant") record.content = "detail ".repeat(3000);
      }
      const next = message("new", "user", "Continue. " + "detail ".repeat(800));
      const result = await build(fixture.repo, state, ids, dimension, local, next);
      expect(result[0]?.role).toBe("system");
      expect(result.at(-1)?.content).toBe(next.content);
      expect(result.filter((m) => m.role === "assistant")).toHaveLength(4);
      expect(state.messagesById.size).toBe(20);
      const saved = () => fixture.repo.listCompactionStates("session-1", dimension.dimensionHash)[0];
      expect(saved()).toMatchObject({ boundaryTurnIds: turnIds(6), armed: false });

      const more = createState(turnIds(11), usage("turn-11", 20_000, dimension), "Keep the record.");
      for (const [id, record] of state.messagesById) more.messagesById.set(id, record);
      await build(fixture.repo, more, turnIds(11), dimension, local);
      expect(saved()).toMatchObject({ boundaryTurnIds: turnIds(6), armed: true, baselineInputTokens: 20_000 });
    } finally {
      fixture.db.close();
    }
  });

  it.each([
    [41_000, 7500, 6],
    [53_000, 250, 6],
    [40_000, 250, 0],
  ] as const)(
    "keeps the latest exchange while compacting repeated rows at %i tokens and %i new lines",
    async (tokens, lines, boundary) => {
      const fixture = createFixture();
      try {
        const ids = turnIds(7);
        const state = createState(ids, usage("turn-7", tokens, dimension), "Keep the rule.");
        const prior = state.messagesById.get("user-turn-6")!;
        prior.content =
          Array.from(
            { length: 1600 },
            (_, i) => `Record ${i} | common category | waiting | message received | action completed normally`,
          ).join("\n") + "\nPreserve event ordering.";
        const next = message("new", "user", "More incoming rows. ".repeat(lines));
        const result = await build(fixture.repo, state, ids, dimension, local, next);
        if (!boundary) {
          expect(fixture.repo.listCompactionStates("session-1", dimension.dimensionHash)).toEqual([]);
          expect(result.some((entry) => entry.content === prior.content)).toBe(true);
          return;
        }
        expect(result[0]?.content).toContain("Preserve event ordering");
        expect(result.at(-1)?.content).toBe(next.content);
        expect(result.at(-2)?.content).toBe(state.messagesById.get("assistant-turn-7")?.content);
        expect(state.messagesById.get("user-turn-6")!.content).toContain("Record 1599");
        expect(fixture.repo.listCompactionStates("session-1", dimension.dimensionHash)[0]?.boundaryTurnIds).toEqual(
          turnIds(6),
        );
      } finally {
        fixture.db.close();
      }
    },
  );

  it.each(["source", "protected", "ordinary"] as const)(
    "reserves space below the normal threshold for a recent %s paste without losing the latest exchange",
    async (kind) => {
      const fixture = createFixture();
      try {
        const ids = turnIds(7);
        const state = createState(ids, usage("turn-7", 49_000, dimension), "Keep the rule.");
        const prior = state.messagesById.get("user-turn-6")!;
        const body = Array.from({ length: 2600 }, (_, i) => `export const value${i} = ${i};`).join("\n");
        prior.content =
          "limits.ts\n```" + (kind === "ordinary" ? "text" : "ts") + "\n" + body + "\n```\nKeep decimals.";
        const protectedIds = kind === "protected" ? ["turn-6"] : [];
        const next = message("new", "user", "Continue.");
        const result = await build(fixture.repo, state, ids, dimension, local, next, protectedIds);
        const states = fixture.repo.listCompactionStates("session-1", dimension.dimensionHash);
        if (kind === "source") {
          expect(states[0]?.boundaryTurnIds).toEqual(turnIds(6));
          expect(result[0]?.content).toContain("limits.ts");
          expect(result[0]?.content).toContain("Keep decimals.");
          expect(result.some((entry) => entry.content === prior.content)).toBe(false);
        } else {
          if (kind === "ordinary") expect(states).toHaveLength(0);
          expect(result.some((entry) => entry.content === prior.content)).toBe(true);
        }
        expect(result.at(-2)?.content).toBe(state.messagesById.get("assistant-turn-7")?.content);
        expect(result.at(-1)?.content).toBe(next.content);
        expect(state.messagesById.get("user-turn-6")!.content).toContain("value2599");
      } finally {
        fixture.db.close();
      }
    },
  );

  it.each(["protected", "code", "small"] as const)(
    "leaves a %s penultimate paste in the recent transcript at normal pressure",
    async (kind) => {
      const fixture = createFixture();
      try {
        const ids = turnIds(7);
        const state = createState(ids, usage("turn-7", 53_000, dimension), "Keep the rule.");
        const prior = state.messagesById.get("user-turn-6")!;
        const rows = Array.from(
          { length: kind === "small" ? 80 : 1600 },
          (_, i) => `Record ${i} | common category | waiting | message received | action completed normally`,
        ).join("\n");
        prior.content = kind === "code" ? "~~~text\n" + rows + "\n~~~" : rows;
        const protectedIds = kind === "protected" ? ["turn-6"] : [];
        const result = await build(fixture.repo, state, ids, dimension, local, undefined, protectedIds);
        expect(result.some((entry) => entry.content === prior.content)).toBe(true);
        expect(fixture.repo.listCompactionStates("session-1", dimension.dimensionHash)[0]?.boundaryTurnIds).toEqual(
          turnIds(4),
        );
      } finally {
        fixture.db.close();
      }
    },
  );

  it.each([true, false])(
    "checks the immediate post-compaction receipt across a change in skills (matching %s)",
    async (matching) => {
      const fixture = createFixture();
      try {
        const records = usage("turn-9", 44_000, matching ? dimension : { ...dimension, dimensionHash: "other-skills" });
        const state = createState(turnIds(11), records, "Keep the rule.");
        for (const i of [6, 8, 10]) {
          state.messagesById.get(`user-turn-${i}`)!.content =
            Array.from(
              { length: 1900 },
              (_, row) => `Record ${row} | common category | waiting | message received | action completed normally`,
            ).join("\n") + `\nPreserve the row order from ${i}.`;
        }
        const current = message("new", "user", "Continue.");
        const boundary = () =>
          fixture.repo.listCompactionStates("session-1", dimension.dimensionHash)[0]?.boundaryTurnIds;
        await build(fixture.repo, state, turnIds(8), dimension, local, current);
        expect(boundary()).toEqual(turnIds(6));
        const pending = fixture.repo.getCompactionBreaker("session-1", dimension.dimensionHash);
        expect(pending?.status).toBe("awaiting_evidence");
        const result = await build(fixture.repo, state, turnIds(11), dimension, local, current);
        if (matching) {
          expect(boundary()?.length).toBeGreaterThanOrEqual(8);
          expect(result[0]?.content).toContain("Preserve the row order from 8");
          expect(result.at(-2)?.content).toBe(state.messagesById.get("assistant-turn-11")!.content);
        } else {
          expect(boundary()).toEqual(turnIds(6));
          expect(fixture.repo.getCompactionBreaker("session-1", dimension.dimensionHash)).toEqual(pending);
        }
      } finally {
        fixture.db.close();
      }
    },
  );

  it("does not cross rich or protected turns even under local pressure", async () => {
    const fixture = createFixture();
    try {
      const ids = turnIds(6);
      const state = createState(ids, usage("turn-6", 56_000, dimension), "Keep this.");
      const blocked = await build(fixture.repo, state, ids, dimension, local, undefined, ["turn-2"]);
      expect(blocked).toHaveLength(12);
      state.messagesById.get("user-turn-1")!.attachments = [
        { attachmentId: "a", fileName: "a.txt", mimeType: "text/plain", sizeBytes: 1 },
      ];
      expect(await build(fixture.repo, state, ids, dimension, local)).toHaveLength(12);
      expect(fixture.repo.getCompactionBreaker("session-1", dimension.dimensionHash)).toBeUndefined();
    } finally {
      fixture.db.close();
    }
  });
});

describe("chat branch persistent compaction breaker", () => {
  it("commits pending truth and closes it only from exact newer provider evidence", async () => {
    const fixture = createFixture();
    try {
      await build(fixture.repo, createState(turnIds(14), usage("turn-14", 2_400)), turnIds(14));
      expect(fixture.repo.getCompactionBreaker("session-1", DIMENSION_A.dimensionHash)).toMatchObject({
        status: "awaiting_evidence",
        pendingBranchHeadTurnId: "turn-14",
        pendingObservedTurnCount: 14,
        lastOutcome: "unverified",
      });

      await build(fixture.repo, createState(turnIds(15), usage("turn-15", 1_200)), turnIds(15));
      expect(fixture.repo.getCompactionBreaker("session-1", DIMENSION_A.dimensionHash)).toMatchObject({
        status: "closed",
        fallbackStreak: 0,
        ineffectiveStreak: 0,
        lastEvidenceTurnId: "turn-15",
        lastEvidenceInputTokens: 1_200,
        lastOutcome: "healthy",
      });
      expect(fixture.repo.listCompactionStates("session-1", DIMENSION_A.dimensionHash)[0]).toMatchObject({
        armed: true,
        baselineInputTokens: 1_200,
        observedTurnCount: 15,
      });
    } finally {
      fixture.db.close();
    }
  });

  it("ignores deterministic, mismatched, stale, and failed-turn evidence", async () => {
    const fixture = createFixture();
    try {
      await build(fixture.repo, createState(turnIds(14), usage("turn-14", 2_400)), turnIds(14));
      const initial = fixture.repo.getCompactionBreaker("session-1", DIMENSION_A.dimensionHash)!;

      const estimated = createState(turnIds(15), usage("turn-15", 1_000, { exact: false }));
      await build(fixture.repo, estimated, turnIds(15));
      const switched = createState(turnIds(16), usage("turn-16", 1_000, { providerId: "anthropic" }));
      await build(fixture.repo, switched, turnIds(16));
      const failed = createState(turnIds(17), usage("turn-17", 1_000));
      failed.tracesById.get("turn-17")!.status = "failed";
      await build(fixture.repo, failed, turnIds(17));

      expect(fixture.repo.getCompactionBreaker("session-1", DIMENSION_A.dimensionHash)).toEqual(initial);
    } finally {
      fixture.db.close();
    }
  });

  it("trips after two ineffective structured boundaries and preserves the aggregate across a rearm turn", async () => {
    const fixture = createFixture();
    try {
      await build(fixture.repo, createState(turnIds(14), usage("turn-14", 2_400)), turnIds(14));
      await build(fixture.repo, createState(turnIds(15), usage("turn-15", 2_300)), turnIds(15));
      expect(fixture.repo.getCompactionBreaker("session-1", DIMENSION_A.dimensionHash)).toMatchObject({
        status: "closed",
        ineffectiveStreak: 1,
      });

      await build(fixture.repo, createState(turnIds(16), usage("turn-16", 1_200)), turnIds(16));
      expect(fixture.repo.getCompactionBreaker("session-1", DIMENSION_A.dimensionHash)?.ineffectiveStreak).toBe(1);
      await build(fixture.repo, createState(turnIds(22), usage("turn-22", 2_400)), turnIds(22));
      expect(fixture.repo.getCompactionBreaker("session-1", DIMENSION_A.dimensionHash)?.status).toBe(
        "awaiting_evidence",
      );
      await build(fixture.repo, createState(turnIds(23), usage("turn-23", 2_500)), turnIds(23));
      expect(fixture.repo.getCompactionBreaker("session-1", DIMENSION_A.dimensionHash)).toMatchObject({
        status: "tripped",
        ineffectiveStreak: 2,
        lastOutcome: "ineffective",
      });
    } finally {
      fixture.db.close();
    }
  });

  it("honors an operator's compact request while waiting for usage the provider may never report", async () => {
    const fixture = createFixture();
    try {
      await build(fixture.repo, createState(turnIds(14), usage("turn-14", 2_400)), turnIds(14));
      const pending = fixture.repo.getCompactionBreaker("session-1", DIMENSION_A.dimensionHash);
      expect(pending?.status).toBe("awaiting_evidence");

      const state = createState(turnIds(22));
      fixture.repo.upsertCompactionState(buildCompactionRequest(state, "session-1", turnIds(22), [])!);
      await build(fixture.repo, state, turnIds(22));
      expect(
        fixture.repo
          .listCompactionStates("session-1", DIMENSION_A.dimensionHash)
          .map((entry) => entry.boundaryTurnIds.length),
      ).toContain(16);
      expect(fixture.repo.getCompactionBreaker("session-1", DIMENSION_A.dimensionHash)).toEqual(pending);
      const [request] = fixture.repo.listCompactionStates("session-1", COMPACTION_REQUEST_DIMENSION_HASH);
      expect(request?.armed).toBe(false);
    } finally {
      fixture.db.close();
    }
  });

  it("does not let a fork or dimension switch erase pending breaker truth", async () => {
    const fixture = createFixture();
    try {
      await build(fixture.repo, createState(turnIds(14), usage("turn-14", 2_400)), turnIds(14));
      const pending = fixture.repo.getCompactionBreaker("session-1", DIMENSION_A.dimensionHash)!;
      const forkPath = [...turnIds(8), ...Array.from({ length: 7 }, (_, index) => `fork-${index + 9}`)];
      const forkMessages = await build(fixture.repo, createState(forkPath, usage(forkPath.at(-1)!, 1_000)), forkPath);
      expect(forkMessages[0]).toMatchObject({ role: "system" });
      expect(fixture.repo.getCompactionBreaker("session-1", DIMENSION_A.dimensionHash)).toEqual(pending);

      const dimensionB = {
        ...DIMENSION_A,
        dimensionHash: "breaker-dimension-b",
        model: "gpt-5",
        profileFingerprint: "profile-b",
      };
      await build(
        fixture.repo,
        createState(turnIds(14), usage("turn-14", 2_400, { model: "gpt-5", dimensionHash: dimensionB.dimensionHash })),
        turnIds(14),
        dimensionB,
      );
      expect(fixture.repo.getCompactionBreaker("session-1", dimensionB.dimensionHash)?.status).toBe(
        "awaiting_evidence",
      );
      expect(fixture.repo.getCompactionBreaker("session-1", DIMENSION_A.dimensionHash)).toEqual(pending);
    } finally {
      fixture.db.close();
    }
  });

  it("records a genuinely eligible no-progress attempt once, while rich and provisional skips remain clean", async () => {
    const fixture = createFixture();
    try {
      const blank = createState(turnIds(14), usage("turn-14", 2_400), " ".repeat(800));
      for (const [messageId, record] of blank.messagesById) {
        blank.messagesById.set(messageId, { ...record, content: " ".repeat(800) });
      }
      await build(fixture.repo, blank, turnIds(14));
      const first = fixture.repo.getCompactionBreaker("session-1", DIMENSION_A.dimensionHash)!;
      expect(first).toMatchObject({ status: "closed", ineffectiveStreak: 1, lastOutcome: "no_progress" });
      await build(fixture.repo, blank, turnIds(14));
      expect(fixture.repo.getCompactionBreaker("session-1", DIMENSION_A.dimensionHash)).toEqual(first);

      const richDimension = { ...DIMENSION_A, dimensionHash: "rich-dimension", profileFingerprint: "rich-profile" };
      const rich = createState(turnIds(14), usage("turn-14", 2_400, { dimensionHash: richDimension.dimensionHash }));
      rich.messagesById.set("user-turn-3", {
        ...rich.messagesById.get("user-turn-3")!,
        attachments: [{ attachmentId: "a", fileName: "a.txt", mimeType: "text/plain", sizeBytes: 1 }],
      });
      await build(fixture.repo, rich, turnIds(14), richDimension);
      expect(fixture.repo.getCompactionBreaker("session-1", richDimension.dimensionHash)).toBeUndefined();

      const provisional = { ...DIMENSION_A, dimensionHash: "provisional", persistState: false };
      await build(fixture.repo, createState(turnIds(14), usage("turn-14", 2_400)), turnIds(14), provisional);
      expect(fixture.repo.getCompactionBreaker("session-1", provisional.dimensionHash)).toBeUndefined();
    } finally {
      fixture.db.close();
    }
  });

  it("records one no-progress strike when an eligible boundary cannot commit", async () => {
    const fixture = createFixture();
    try {
      vi.spyOn(fixture.repo, "commitCompactionBoundary").mockImplementationOnce(() => {
        throw new Error("simulated boundary commit failure");
      });

      const messages = await build(fixture.repo, createState(turnIds(14), usage("turn-14", 2_400)), turnIds(14));

      expect(messages).toHaveLength(28);
      expect(messages.some((message) => message.role === "system")).toBe(false);
      expect(fixture.repo.getCompactionBreaker("session-1", DIMENSION_A.dimensionHash)).toMatchObject({
        status: "closed",
        ineffectiveStreak: 1,
        lastOutcome: "no_progress",
      });
    } finally {
      fixture.db.close();
    }
  });

  it("uses an actor-bound action once after dimension seal and consumes only a structured boundary", async () => {
    const fixture = createFixture();
    try {
      const tripped = tripBreaker(fixture.repo, "session-1", DIMENSION_A);
      const forceAction = createForceAction(fixture.repo, tripped.revision);
      const dimension = {
        ...DIMENSION_A,
        forceAction: { actionId: forceAction.actionId, actorHash: forceAction.actorHash },
      };

      const messages = await build(
        fixture.repo,
        createState(turnIds(14), usage("turn-14", 500)),
        turnIds(14),
        dimension,
      );

      expect(messages[0]).toMatchObject({ role: "system" });
      expect(fixture.repo.getCompactionBreakerAction(forceAction.actionId)).toMatchObject({
        status: "consumed",
        resultingBreakerRevision: tripped.revision + 1,
      });
      expect(fixture.repo.getCompactionBreaker("session-1", DIMENSION_A.dimensionHash)?.status).toBe(
        "awaiting_evidence",
      );
    } finally {
      fixture.db.close();
    }
  });

  it("shortens the message an approved retry waits for with other tools too, and the ones after it", async () => {
    const fixture = createFixture();
    try {
      const tripped = tripBreaker(fixture.repo, "session-1", DIMENSION_A);
      const state = createState(turnIds(14), usage("turn-14", 500), "detail ".repeat(20));
      const shortened = async (tools: string, retry: Pick<ChatCompactionDimension, "operatorRetry"> = {}) =>
        (await build(fixture.repo, state, turnIds(14), { ...DIMENSION_A, dimensionHash: tools, ...retry }))[0]!.role ===
        "system";

      expect(await shortened("other-tools")).toBe(false);
      expect(await shortened("other-tools", { operatorRetry: true })).toBe(true);
      // From then on it counts as "Compact now", and nothing waits any more.
      expect(await shortened("third-tools")).toBe(true);
      expect(fixture.repo.listCompactionStates("session-1", COMPACTION_REQUEST_DIMENSION_HASH)).toMatchObject([
        { armed: false, observedTurnCount: 14 },
      ]);
      expect(fixture.repo.getCompactionBreaker("session-1", DIMENSION_A.dimensionHash)).toEqual(tripped);
    } finally {
      fixture.db.close();
    }
  });

  it("asks for nothing more after an approved retry that didn't help", async () => {
    const fixture = createFixture();
    try {
      const tripped = tripBreaker(fixture.repo, "session-1", DIMENSION_A);
      const { actionId, actorHash } = createForceAction(fixture.repo, tripped.revision);
      const blank = createState(turnIds(14), usage("turn-14", 500), " ".repeat(800));
      for (const [messageId, record] of blank.messagesById) {
        blank.messagesById.set(messageId, { ...record, content: " ".repeat(800) });
      }
      const retry = { operatorRetry: true as const, forceAction: { actionId, actorHash } };
      expect(await build(fixture.repo, blank, turnIds(14), { ...DIMENSION_A, ...retry })).toHaveLength(28);
      expect(fixture.repo.getCompactionBreakerAction(actionId).status).toBe("rejected");
      expect(fixture.repo.listCompactionStates("session-1", COMPACTION_REQUEST_DIMENSION_HASH)).toEqual([]);
    } finally {
      fixture.db.close();
    }
  });

  it("fails closed on a mismatched action actor and leaves the one-shot action pending", async () => {
    const fixture = createFixture();
    try {
      const tripped = tripBreaker(fixture.repo, "session-1", DIMENSION_A);
      const forceAction = createForceAction(fixture.repo, tripped.revision);
      const messages = await build(fixture.repo, createState(turnIds(14), usage("turn-14", 500)), turnIds(14), {
        ...DIMENSION_A,
        forceAction: { actionId: forceAction.actionId, actorHash: "sha256:wrong-actor" },
      });
      expect(messages).toHaveLength(28);
      expect(messages.some((message) => message.role === "system")).toBe(false);
      expect(fixture.repo.getCompactionBreakerAction(forceAction.actionId).status).toBe("pending");
      expect(fixture.repo.getCompactionBreaker("session-1", DIMENSION_A.dimensionHash)?.status).toBe("tripped");
    } finally {
      fixture.db.close();
    }
  });

  it("fails closed and returns the full prompt when a pending boundary becomes corrupt", async () => {
    const fixture = createFixture();
    try {
      await build(fixture.repo, createState(turnIds(14), usage("turn-14", 2_400)), turnIds(14));
      const pending = fixture.repo.getCompactionBreaker("session-1", DIMENSION_A.dimensionHash)!;
      fixture.db
        .prepare("UPDATE chat_compaction_states SET boundary_turn_ids_json = '{bad' WHERE state_key = ?")
        .run(pending.pendingStateKey);
      const path15 = turnIds(15);
      const messages = await build(fixture.repo, createState(path15, usage("turn-15", 1_000)), path15);
      expect(messages).toHaveLength(30);
      expect(messages.some((message) => message.role === "system")).toBe(false);
      expect(fixture.repo.getCompactionBreaker("session-1", DIMENSION_A.dimensionHash)?.status).toBe("blocked_corrupt");
    } finally {
      fixture.db.close();
    }
  });
});

function createFixture() {
  const dbPath = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-gateway-compaction-breaker-")),
    "test.db",
  );
  createdFiles.push(dbPath);
  const db = openOnMigratedFile(dbPath, () => createDatabase({ dbPath }));
  return { db, repo: new ChatConversationSummaryRepository(db) };
}

function tripBreaker(repo: ChatConversationSummaryRepository, sessionId: string, dimension: ChatCompactionDimension) {
  const identity = {
    sessionId,
    dimensionHash: dimension.dimensionHash,
    providerId: dimension.providerId,
    model: dimension.model,
    profileFingerprint: dimension.profileFingerprint,
  };
  const firstSource = "runtime-trip-source-1";
  const first = repo.recordCompactionNoProgress({
    ...identity,
    attemptId: buildChatCompactionAttemptId({
      ...identity,
      branchHeadTurnId: "turn-14",
      observedTurnCount: 14,
      boundarySourceHash: firstSource,
      disposition: "no_progress",
    }),
    branchHeadTurnId: "turn-14",
    observedTurnCount: 14,
    attemptedBoundarySourceHash: firstSource,
  });
  const secondSource = "runtime-trip-source-2";
  return repo.recordCompactionNoProgress({
    ...identity,
    attemptId: buildChatCompactionAttemptId({
      ...identity,
      branchHeadTurnId: "turn-22",
      observedTurnCount: 22,
      boundarySourceHash: secondSource,
      disposition: "no_progress",
    }),
    branchHeadTurnId: "turn-22",
    observedTurnCount: 22,
    attemptedBoundarySourceHash: secondSource,
    expectedBreakerRevision: first.revision,
  });
}

function createForceAction(repo: ChatConversationSummaryRepository, expectedBreakerRevision: number) {
  const createdAt = new Date().toISOString();
  return repo.createCompactionBreakerAction({
    actionId: randomUUID(),
    sessionId: "session-1",
    dimensionHash: DIMENSION_A.dimensionHash,
    actionKind: "force",
    expectedBreakerRevision,
    actorHash: "sha256:operator-a",
    requestEvidenceHash: "sha256:request-a",
    policyDecisionHash: "sha256:policy-a",
    auditEvidenceHash: "sha256:audit-a",
    approvalId: "approval-a",
    reason: "Reviewed exact compaction evidence",
    status: "pending",
    createdAt,
    expiresAt: new Date(Date.parse(createdAt) + 5 * 60_000).toISOString(),
  });
}

async function build(
  repo: ChatConversationSummaryRepository,
  state: ReturnType<typeof createState>,
  pathTurnIds: string[],
  dimension: ChatCompactionDimension = DIMENSION_A,
  local?: LocalChatCompaction,
  current?: ChatMessageRecord,
  protectedTurnIds?: string[],
  onCompaction?: ChatMessageHistoryDependencies["onCompaction"],
) {
  const deps = {
    onCompaction,
    storage: { chatConversationSummaries: repo },
    llmService: {
      getLocalChatCompaction: () => local,
      getModelContextWindow: () => local?.contextWindow,
      getModelOutputTokenLimit: () => local?.outputTokenLimit,
      getRuntimeConfig: () => ({
        activeProviderId: dimension.providerId,
        activeModel: dimension.model,
        providers: [
          {
            providerId: dimension.providerId,
            defaultModel: dimension.model,
            capabilities: { vision: true },
          },
        ],
      }),
    },
    readTranscriptOrEmpty: vi.fn(async () => []),
    loadChatTurnSessionState: vi.fn(async () => state),
    buildUserMessageContent: vi.fn(async (record: ChatMessageRecord) => record.content),
  } as unknown as ChatMessageHistoryDependencies;
  return buildLlmMessagesFromBranchPath(
    deps,
    "session-1",
    pathTurnIds,
    current,
    { providerId: dimension.providerId, model: dimension.model, compactionDimension: dimension, protectedTurnIds },
    state,
  );
}

function usage(
  turnId: string,
  inputTokens: number,
  options: {
    exact?: boolean;
    providerId?: string;
    model?: string;
    dimensionHash?: string;
  } = {},
) {
  return new Map([
    [
      turnId,
      {
        inputTokens,
        exact: options.exact ?? true,
        providerId: options.providerId ?? DIMENSION_A.providerId!,
        model: options.model ?? DIMENSION_A.model!,
        dimensionHash: options.dimensionHash ?? DIMENSION_A.dimensionHash,
      },
    ],
  ]);
}

function createState(
  pathTurnIds: string[],
  usageByTurn = new Map<
    string,
    { inputTokens: number; exact: boolean; providerId: string; model: string; dimensionHash: string }
  >(),
  content = "detail ".repeat(180),
) {
  const tracesById = new Map<string, ChatTurnTraceRecord>();
  const messagesById = new Map<string, ChatMessageRecord>();
  pathTurnIds.forEach((turnId, index) => {
    const userMessageId = `user-${turnId}`;
    const assistantMessageId = `assistant-${turnId}`;
    const observed = usageByTurn.get(turnId);
    tracesById.set(turnId, {
      turnId,
      sessionId: "session-1",
      userMessageId,
      assistantMessageId,
      status: "completed",
      mode: "chat",
      webMode: "off",
      memoryMode: "off",
      thinkingLevel: "standard",
      routing: {},
      retrieval: { query: "", sources: [], used: false },
      startedAt: "2026-07-14T03:00:00.000Z",
      branchKind: "append",
      completion: observed
        ? {
            status: "complete",
            repaired: false,
            firstProviderRequestUsage: {
              ...(observed.exact ? { reportedInputTokens: observed.inputTokens } : {}),
              effectiveInputTokens: observed.inputTokens,
              source: observed.exact ? "provider_reported" : "deterministic_estimate",
              availability: observed.exact ? "reported" : "unavailable",
              ...(!observed.exact ? { unavailableReason: "provider_usage_missing" as const } : {}),
              providerId: observed.providerId,
              model: observed.model,
              compactionDimensionHash: observed.dimensionHash,
            },
          }
        : { status: "complete", repaired: false },
    } as ChatTurnTraceRecord);
    messagesById.set(userMessageId, message(userMessageId, "user", `user ${index + 1} ${content}`));
    messagesById.set(assistantMessageId, message(assistantMessageId, "assistant", `assistant ${index + 1} ${content}`));
  });
  return {
    traces: [...tracesById.values()],
    tracesById,
    turnLineageById: new Map(),
    messages: [...messagesById.values()],
    messagesById,
    childrenByTurnId: new Map(),
    activeLeafTurnId: pathTurnIds.at(-1),
  };
}

function message(messageId: string, role: ChatMessageRecord["role"], content: string): ChatMessageRecord {
  return {
    messageId,
    sessionId: "session-1",
    role,
    actorType: role === "assistant" ? "agent" : "user",
    actorId: role === "assistant" ? "assistant" : "operator",
    sourceAuthority: role === "assistant" ? "agent_proposed" : "operator",
    content,
    timestamp: "2026-07-14T03:00:00.000Z",
  };
}

function turnIds(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `turn-${index + 1}`);
}
