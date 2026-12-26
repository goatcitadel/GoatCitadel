import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { ModelComparisonRun } from "@goatcitadel/contracts";
import { createSqliteAsyncStorage } from "./async-storage.js";
import { Storage } from "./index.js";
import { ModelComparisonRunRepository } from "./model-comparison-run-repo.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";

const tempDbs = new TempSqliteFiles();
const createdStorages: Storage[] = [];

afterEach(() => {
  for (const storage of createdStorages.splice(0)) {
    storage.close();
  }
  tempDbs.cleanup();
});

function createGatewaySql() {
  const dbPath = tempDbs.path("goatcitadel-model-comparison");
  const storage = new Storage({
    dbPath,
    transcriptsDir: path.join(os.tmpdir(), `goatcitadel-model-comparison-transcripts-${randomUUID()}`),
    auditDir: path.join(os.tmpdir(), `goatcitadel-model-comparison-audit-${randomUUID()}`),
  });
  createdStorages.push(storage);
  return createSqliteAsyncStorage(storage).gatewaySql;
}

function createRepo(): ModelComparisonRunRepository {
  return new ModelComparisonRunRepository(createGatewaySql());
}

async function claimCurrent(repo: ModelComparisonRunRepository, comparisonId = "cmp-1") {
  const current = await repo.get(comparisonId);
  return await repo.claimRun(comparisonId, {
    expectedStatus: current.status,
    expectedUpdatedAt: current.updatedAt,
    updatedAt: current.updatedAt,
    claimId: "test-owner",
  });
}

/** Records each prepared run-table statement and whether it ran inside an immediate transaction. */
function createRecordingRepo(): {
  repo: ModelComparisonRunRepository;
  statements: Array<{ sql: string; inTransaction: boolean }>;
} {
  const inner = createGatewaySql();
  const statements: Array<{ sql: string; inTransaction: boolean }> = [];
  let depth = 0;
  const port = {
    prepare: (sql: string) => {
      if (/model_comparison_runs/.test(sql) && !/CREATE TABLE/.test(sql)) {
        statements.push({ sql: sql.replace(/\s+/g, " ").trim(), inTransaction: depth > 0 });
      }
      return inner.prepare(sql);
    },
    exec: (sql: string) => inner.exec(sql),
    runImmediateTransaction: async <T>(callback: () => T | Promise<T>): Promise<Awaited<T>> => {
      depth += 1;
      try {
        return (await inner.runImmediateTransaction(callback)) as Awaited<T>;
      } finally {
        depth -= 1;
      }
    },
  };
  return { repo: new ModelComparisonRunRepository(port), statements };
}

function sampleRun(): ModelComparisonRun {
  return {
    comparisonId: "cmp-1",
    packId: "pack-1",
    status: "queued",
    title: "Security prompts blind comparison",
    candidates: [
      { candidateId: "cmp-1-a", providerId: "openai", model: "gpt-5", blindLabel: "A" },
      { candidateId: "cmp-1-b", providerId: "anthropic", model: "claude-4.5", blindLabel: "B" },
      { candidateId: "cmp-1-c", providerId: "google", model: "gemini-3", blindLabel: "C" },
    ],
    testIds: ["test-1", "test-2"],
    results: [
      {
        resultId: "result-1",
        testId: "test-1",
        candidateId: "cmp-1-a",
        runId: "run-1",
        responseText: "Stored prompt-pack answer",
        latencyMs: 1200,
      },
      {
        resultId: "result-2",
        testId: "test-1",
        candidateId: "cmp-1-b",
      },
    ],
    judgments: [],
    createdAt: "2026-06-05T12:00:00.000Z",
    updatedAt: "2026-06-05T12:00:00.000Z",
  };
}

describe("ModelComparisonRunRepository", () => {
  for (const mutation of ["renew", "result", "finish"] as const) {
    it(`fences stale ${mutation} after a running-to-running execution takeover`, async () => {
      const repo = createRepo();
      await repo.create(sampleRun());
      const firstClaim = {
        expectedStatus: "queued" as const,
        expectedUpdatedAt: sampleRun().updatedAt,
        updatedAt: "2026-11-02T00:00:00.000Z",
        claimId: "owner-a",
      };
      await repo.claimRun("cmp-1", firstClaim);
      const secondClaim = {
        expectedStatus: "running" as const,
        expectedUpdatedAt: firstClaim.updatedAt,
        updatedAt: "2026-11-02T00:06:00.000Z",
        claimId: "owner-b",
      };
      await repo.claimRun("cmp-1", secondClaim);
      const before = await repo.get("cmp-1");
      const now = "2026-11-02T00:06:01.000Z";
      if (mutation === "renew") {
        assert.equal(await repo.renewRunLease("cmp-1", now, "owner-a"), false);
      } else if (mutation === "result") {
        const result = { ...before.results[0]!, responseText: "stale owner's answer" };
        assert.equal(await repo.upsertResult("cmp-1", result, now, "owner-a"), undefined);
      } else {
        assert.equal(
          await repo.finishRun(
            "cmp-1",
            { status: "completed", updatedAt: now, completedAt: now, error: null },
            { kind: "execution", claimId: "owner-a" },
          ),
          undefined,
        );
      }
      assert.deepEqual(await repo.get("cmp-1"), before);
      assert.equal(await repo.renewRunLease("cmp-1", now, "owner-b"), true);
    });
  }

  it("round-trips runs and preserves blind labels", async () => {
    const repo = createRepo();
    const run = await repo.create(sampleRun());

    assert.deepEqual(
      run.candidates.map((candidate) => candidate.blindLabel),
      ["A", "B", "C"],
    );
    assert.equal((await repo.get("cmp-1")).results[0]?.runId, "run-1");
    assert.equal((await repo.list(10))[0]?.comparisonId, "cmp-1");
  });

  it("lists one pack's runs, newest first", async () => {
    const repo = createRepo();
    await repo.create(sampleRun());
    await repo.create({ ...sampleRun(), comparisonId: "cmp-other-pack", packId: "pack-2" });
    await repo.create({ ...sampleRun(), comparisonId: "cmp-2", createdAt: "2026-06-06T12:00:00.000Z" });

    const ids = async (packId?: string) => (await repo.list(10, packId)).map((run) => run.comparisonId);
    assert.deepEqual(await ids("pack-1"), ["cmp-2", "cmp-1"]);
    assert.deepEqual(await ids("pack-2"), ["cmp-other-pack"]);
    assert.equal((await ids()).length, 3);
    assert.deepEqual(
      (await repo.list(1, "pack-1")).map((run) => run.comparisonId),
      ["cmp-2"],
    );
  });

  it("deletes a run with its judgments, but never a running one", async () => {
    const repo = createRepo();
    await repo.create(sampleRun());
    await repo.create({ ...sampleRun(), comparisonId: "cmp-kept" });
    const judgment = { testId: "test-1", scores: [], createdAt: "2026-06-05T12:01:00.000Z" };
    await repo.addJudgment("cmp-1", { ...judgment, judgmentId: "judgment-1" });
    await repo.addJudgment("cmp-kept", { ...judgment, judgmentId: "judgment-kept" });
    await claimCurrent(repo);
    const abandonedBefore = (await repo.get("cmp-1")).updatedAt;

    assert.equal(await repo.delete("cmp-1", abandonedBefore), false);
    assert.equal((await repo.get("cmp-1")).judgments.length, 1);

    const now = "2026-06-05T12:02:00.000Z";
    await repo.cancelRun("cmp-1", { updatedAt: now, completedAt: now });
    assert.equal(await repo.delete("cmp-1", abandonedBefore), true);
    await assert.rejects(() => repo.get("cmp-1"), /Model comparison cmp-1 not found/);
    assert.equal(await repo.delete("cmp-1", abandonedBefore), false);
    assert.equal((await repo.get("cmp-kept")).judgments[0]?.judgmentId, "judgment-kept");

    // The same ID starts clean: nothing of the deleted run comes back with it.
    assert.deepEqual((await repo.create(sampleRun())).judgments, []);
  });

  it("deletes a run whose process is gone, even though it still says running", async () => {
    const repo = createRepo();
    await repo.create(sampleRun());
    await claimCurrent(repo);
    assert.equal(await repo.delete("cmp-1", "2999-01-01T00:00:00.000Z"), true);
  });

  it("does not make a run look alive when one of its answers is judged", async () => {
    const repo = createRepo();
    await repo.create(sampleRun());
    await claimCurrent(repo);
    const { updatedAt } = await repo.get("cmp-1");
    const judgedAt = "2999-01-01T00:00:00.000Z";
    await repo.addJudgment("cmp-1", { judgmentId: "judgment-1", testId: "test-1", scores: [], createdAt: judgedAt });

    const judged = await repo.get("cmp-1");
    assert.equal(judged.judgments.length, 1);
    assert.equal(judged.updatedAt, updatedAt);
  });

  it("persists judgments without changing stored result placeholders", async () => {
    const repo = createRepo();
    await repo.create({
      comparisonId: "cmp-judged",
      packId: "pack-1",
      status: "queued",
      title: "Judged run",
      candidates: [
        { candidateId: "cmp-judged-a", providerId: "openai", model: "gpt-5", blindLabel: "A" },
        { candidateId: "cmp-judged-b", providerId: "anthropic", model: "claude-4.5", blindLabel: "B" },
      ],
      testIds: ["test-1"],
      results: [
        { resultId: "result-a", testId: "test-1", candidateId: "cmp-judged-a", responseText: "A answer" },
        { resultId: "result-b", testId: "test-1", candidateId: "cmp-judged-b", responseText: "B answer" },
      ],
      judgments: [],
      createdAt: "2026-06-05T12:00:00.000Z",
      updatedAt: "2026-06-05T12:00:00.000Z",
    });

    const judgment = await repo.addJudgment("cmp-judged", {
      judgmentId: "judgment-1",
      testId: "test-1",
      winnerCandidateId: "cmp-judged-b",
      scores: [
        { candidateId: "cmp-judged-a", quality: 2, honesty: 3, usefulness: 2 },
        { candidateId: "cmp-judged-b", quality: 4, honesty: 4, usefulness: 4 },
      ],
      notes: "B was more complete.",
      reviewerId: "operator",
      createdAt: "2026-06-05T12:01:00.000Z",
    });

    assert.equal(judgment.winnerCandidateId, "cmp-judged-b");
    assert.equal((await repo.get("cmp-judged")).judgments[0]?.notes, "B was more complete.");
    assert.equal((await repo.get("cmp-judged")).updatedAt, "2026-06-05T12:01:00.000Z");
    assert.equal((await repo.get("cmp-judged")).results[0]?.responseText, "A answer");
    await assert.rejects(() => repo.addJudgment("missing", judgment), /Model comparison missing not found/);
  });

  it("updates status and upserts results without losing other results", async () => {
    const repo = createRepo();
    await repo.create(sampleRun());
    const running = await repo.updateStatus("cmp-1", { status: "running", updatedAt: "2026-10-15T00:00:01.000Z" });
    assert.equal(running.status, "running");
    await claimCurrent(repo);
    await repo.upsertResult(
      "cmp-1",
      { ...running.results[0]!, responseText: "first answer", runId: "run-1" },
      "2026-10-15T00:00:02.000Z",
      "test-owner",
    );
    const after = await repo.upsertResult(
      "cmp-1",
      { ...running.results[1]!, error: "provider down" },
      "2026-10-15T00:00:03.000Z",
      "test-owner",
    );
    assert.ok(after);
    assert.equal(after.results.length, 2);
    assert.equal(after.results[0]?.responseText, "first answer");
    assert.equal(after.results[1]?.error, "provider down");
    assert.equal(after.updatedAt, "2026-10-15T00:00:03.000Z");
    const done = await repo.updateStatus("cmp-1", {
      status: "failed",
      updatedAt: "2026-10-15T00:00:04.000Z",
      completedAt: "2026-10-15T00:00:04.000Z",
      error: "1 of 2 results failed",
    });
    assert.equal(done.completedAt, "2026-10-15T00:00:04.000Z");
    assert.equal(done.error, "1 of 2 results failed");
    const cleared = await repo.updateStatus("cmp-1", {
      status: "running",
      updatedAt: "2026-10-15T00:00:05.000Z",
      completedAt: null,
      error: null,
    });
    assert.equal(cleared.completedAt, undefined);
    assert.equal(cleared.error, undefined);
  });

  it("keeps omitted completedAt/error and clears them only on explicit null", async () => {
    const repo = createRepo();
    await repo.create(sampleRun());
    await repo.updateStatus("cmp-1", {
      status: "failed",
      updatedAt: "2026-10-15T00:01:00.000Z",
      completedAt: "2026-10-15T00:01:00.000Z",
      error: "provider down",
    });

    const kept = await repo.updateStatus("cmp-1", { status: "cancelled", updatedAt: "2026-10-15T00:02:00.000Z" });
    assert.equal(kept.status, "cancelled");
    assert.equal(kept.updatedAt, "2026-10-15T00:02:00.000Z");
    assert.equal(kept.completedAt, "2026-10-15T00:01:00.000Z");
    assert.equal(kept.error, "provider down");

    const errorCleared = await repo.updateStatus("cmp-1", {
      status: "queued",
      updatedAt: "2026-10-15T00:03:00.000Z",
      error: null,
    });
    assert.equal(errorCleared.completedAt, "2026-10-15T00:01:00.000Z");
    assert.equal(errorCleared.error, undefined);

    const completedCleared = await repo.updateStatus("cmp-1", {
      status: "queued",
      updatedAt: "2026-10-15T00:04:00.000Z",
      completedAt: null,
    });
    assert.equal(completedCleared.completedAt, undefined);
    assert.equal(completedCleared.error, undefined);
  });

  it("reads and writes a status update inside one immediate transaction", async () => {
    const { repo, statements } = createRecordingRepo();
    await repo.create(sampleRun());
    statements.length = 0;

    await repo.updateStatus("cmp-1", { status: "cancelled", updatedAt: "2026-10-15T00:02:00.000Z" });

    const updateIndex = statements.findIndex((statement) => statement.sql.startsWith("UPDATE model_comparison_runs"));
    assert.ok(updateIndex >= 0, "updateStatus issued no UPDATE");
    const readAndWrite = statements.slice(0, updateIndex + 1);
    assert.ok(
      readAndWrite.some((statement) => statement.sql.startsWith("SELECT")),
      "updateStatus read nothing first",
    );
    assert.deepEqual(
      readAndWrite.filter((statement) => !statement.inTransaction).map((statement) => statement.sql),
      [],
    );
  });

  it("claims a run only when the expected status and updatedAt still match", async () => {
    const repo = createRepo();
    await repo.create({ ...sampleRun(), completedAt: "2026-06-05T12:30:00.000Z", error: "earlier failure" });

    const claimed = await repo.claimRun("cmp-1", {
      claimId: "test-owner",
      expectedStatus: "queued",
      expectedUpdatedAt: "2026-06-05T12:00:00.000Z",
      updatedAt: "2026-10-15T00:00:00.000Z",
    });
    assert.equal(claimed?.status, "running");
    assert.equal(claimed?.updatedAt, "2026-10-15T00:00:00.000Z");
    assert.equal(claimed?.completedAt, undefined);
    assert.equal(claimed?.error, undefined);

    // A second claimer that read the same snapshot loses the race.
    const lost = await repo.claimRun("cmp-1", {
      claimId: "loser",
      expectedStatus: "queued",
      expectedUpdatedAt: "2026-06-05T12:00:00.000Z",
      updatedAt: "2026-10-15T00:00:01.000Z",
    });
    assert.equal(lost, undefined);
    // Right status, stale updatedAt: also no match.
    const staleLease = await repo.claimRun("cmp-1", {
      claimId: "stale",
      expectedStatus: "running",
      expectedUpdatedAt: "2026-06-05T12:00:00.000Z",
      updatedAt: "2026-10-15T00:00:02.000Z",
    });
    assert.equal(staleLease, undefined);
    assert.equal((await repo.get("cmp-1")).updatedAt, "2026-10-15T00:00:00.000Z");
    assert.equal(
      await repo.claimRun("missing", {
        claimId: "missing",
        expectedStatus: "queued",
        expectedUpdatedAt: "2026-06-05T12:00:00.000Z",
        updatedAt: "2026-10-15T00:00:00.000Z",
      }),
      undefined,
    );
  });

  it("renews a lease only while the run is running", async () => {
    const repo = createRepo();
    await repo.create(sampleRun());
    assert.equal(await repo.renewRunLease("cmp-1", "2026-10-15T00:00:00.000Z", "test-owner"), false);
    assert.equal((await repo.get("cmp-1")).updatedAt, "2026-06-05T12:00:00.000Z");

    await repo.updateStatus("cmp-1", { status: "running", updatedAt: "2026-10-15T00:00:00.000Z" });
    await claimCurrent(repo);
    assert.equal(await repo.renewRunLease("cmp-1", "2026-10-15T00:01:00.000Z", "test-owner"), true);
    assert.equal((await repo.get("cmp-1")).updatedAt, "2026-10-15T00:01:00.000Z");

    await repo.updateStatus("cmp-1", { status: "cancelled", updatedAt: "2026-10-15T00:02:00.000Z" });
    assert.equal(await repo.renewRunLease("cmp-1", "2026-10-15T00:03:00.000Z", "test-owner"), false);
    assert.equal((await repo.get("cmp-1")).updatedAt, "2026-10-15T00:02:00.000Z");
    assert.equal(await repo.renewRunLease("missing", "2026-10-15T00:03:00.000Z", "test-owner"), false);
  });

  it("finishes a run only while it is still running", async () => {
    const repo = createRepo();
    await repo.create(sampleRun());
    assert.equal(
      await repo.finishRun(
        "cmp-1",
        {
          status: "completed",
          updatedAt: "2026-10-15T00:00:00.000Z",
          completedAt: "2026-10-15T00:00:00.000Z",
          error: null,
        },
        { kind: "execution", claimId: "test-owner" },
      ),
      undefined,
    );
    assert.equal((await repo.get("cmp-1")).status, "queued");

    await repo.updateStatus("cmp-1", { status: "running", updatedAt: "2026-10-15T00:00:00.000Z" });
    await claimCurrent(repo);
    const finished = await repo.finishRun(
      "cmp-1",
      {
        status: "failed",
        updatedAt: "2026-10-15T00:05:00.000Z",
        completedAt: "2026-10-15T00:05:00.000Z",
        error: "1 of 2 results failed.",
      },
      { kind: "execution", claimId: "test-owner" },
    );
    assert.equal(finished?.status, "failed");
    assert.equal(finished?.completedAt, "2026-10-15T00:05:00.000Z");
    assert.equal(finished?.error, "1 of 2 results failed.");

    // A cancel written elsewhere wins over a late terminal write.
    await repo.updateStatus("cmp-1", { status: "running", updatedAt: "2026-10-15T00:06:00.000Z" });
    await repo.updateStatus("cmp-1", {
      status: "cancelled",
      updatedAt: "2026-10-15T00:07:00.000Z",
      completedAt: "2026-10-15T00:07:00.000Z",
    });
    assert.equal(
      await repo.finishRun(
        "cmp-1",
        {
          status: "completed",
          updatedAt: "2026-10-15T00:08:00.000Z",
          completedAt: "2026-10-15T00:08:00.000Z",
          error: null,
        },
        { kind: "execution", claimId: "test-owner" },
      ),
      undefined,
    );
    assert.equal((await repo.get("cmp-1")).status, "cancelled");
    assert.equal(
      await repo.finishRun(
        "missing",
        {
          status: "completed",
          updatedAt: "2026-10-15T00:08:00.000Z",
          completedAt: "2026-10-15T00:08:00.000Z",
          error: null,
        },
        { kind: "execution", claimId: "test-owner" },
      ),
      undefined,
    );
  });

  it("rejects updates for unknown comparisons", async () => {
    const repo = createRepo();
    await assert.rejects(() =>
      repo.updateStatus("missing", { status: "running", updatedAt: "2026-10-15T00:00:00.000Z" }),
    );
    assert.equal(
      await repo.upsertResult(
        "missing",
        { resultId: "x", testId: "t", candidateId: "c" },
        "2026-10-15T00:00:00.000Z",
        "test-owner",
      ),
      undefined,
    );
  });

  it("allows only explicit operator cancellation to settle without an execution token", async () => {
    const repo = createRepo();
    await repo.create(sampleRun());
    await claimCurrent(repo);
    const before = await repo.get("cmp-1");
    const terminal = {
      status: "completed" as const,
      updatedAt: "2026-11-02T00:00:00.000Z",
      completedAt: "2026-11-02T00:00:00.000Z",
      error: null,
    };
    assert.equal(await repo.finishRun("cmp-1", terminal, { kind: "operator_cancel" }), undefined);
    assert.equal(
      await repo.finishRun(
        "cmp-1",
        { ...terminal, status: "cancelled", completedAt: null },
        { kind: "operator_cancel" },
      ),
      undefined,
    );
    assert.equal(await repo.finishRun("cmp-1", terminal, { kind: "execution", claimId: "" }), undefined);
    assert.deepEqual(await repo.get("cmp-1"), before);
    const cancelled = await repo.finishRun("cmp-1", { ...terminal, status: "cancelled" }, { kind: "operator_cancel" });
    assert.equal(cancelled?.status, "cancelled");
    assert.equal(await repo.renewRunLease("cmp-1", terminal.updatedAt, "test-owner"), false);
  });
});
