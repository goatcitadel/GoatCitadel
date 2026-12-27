import assert from "node:assert/strict";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { NotFoundError } from "@goatcitadel/contracts";
import { createPostgresRemoteStorage, type PostgresRemoteStorage } from "./postgres/remote-storage.js";
import { createRemoteWorkerPostgresTestScope } from "./remote-worker-test-fixtures.js";
import { LATER, projectReview, reviewFinding } from "./structured-review.test-support.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";

const connectionString = process.env.GOATCITADEL_TEST_POSTGRES_URL?.trim() ?? "";

const ROUNDS = 12;
const reader = { role: "reads", providerId: "acme", model: "reader", runId: "assembly-1" };
const checker = { providerId: "acme", model: "checker" };
const stopped = { status: "cancelled", finishedAt: LATER } as const;
const completed = { status: "completed", finishedAt: LATER } as const;

const files = new TempSqliteFiles();
let scope: Awaited<ReturnType<typeof createRemoteWorkerPostgresTestScope>>;
/** Two storage workers on one schema, as two Gateways have them. */
let a: PostgresRemoteStorage;
let b: PostgresRemoteStorage;

function connect(): PostgresRemoteStorage {
  const url = new URL(connectionString);
  url.searchParams.set("options", `-csearch_path=${scope.schemaName}`);
  const dir = path.dirname(files.path("gc-structured-review-pg"));
  return createPostgresRemoteStorage({
    connection: { connectionString: url.toString(), database: url.pathname.slice(1) },
    migrationsTable: "schema_migrations",
    transcriptsDir: dir,
    auditDir: dir,
    startupWaitTimeoutMs: 60_000,
  });
}

const addProject = async (name: string) =>
  (await a.chatProjects.create({ name, workspacePath: `projects/${name}` })).projectId;
const start = async (gateway: PostgresRemoteStorage, reviewRunId: string, projectId: string) =>
  await gateway.structuredReviews.createProjectRun(projectReview(reviewRunId, projectId));
const statusOf = async (reviewRunId: string) => (await a.structuredReviews.getRun(reviewRunId))?.status;

/**
 * Has `second` begin while the transaction of `first` is open, checks that it waits for it, and settles that
 * transaction. Resolves with what `second` came to.
 */
async function overlap<T>(
  holder: PostgresRemoteStorage,
  first: () => Promise<unknown>,
  second: () => Promise<T>,
  { rollBack = false } = {},
): Promise<PromiseSettledResult<T>> {
  let outcome: Promise<PromiseSettledResult<T>> | undefined;
  const transaction = holder.runImmediateTransaction(async () => {
    await first();
    outcome = Promise.allSettled([second()]).then(([settled]) => settled!);
    assert.equal(await Promise.race([outcome.then(() => "went ahead"), delay(400, "waits")]), "waits");
    if (rollBack) throw new Error("rolled back");
  });
  if (rollBack) await assert.rejects(transaction, /rolled back/u);
  else await transaction;
  return await outcome!;
}

function value<T>(settled: PromiseSettledResult<T>): T {
  if (settled.status === "rejected") throw settled.reason;
  return settled.value;
}

describe("a project's reviews in PostgreSQL", { skip: !connectionString, timeout: 300_000 }, () => {
  before(async () => {
    scope = await createRemoteWorkerPostgresTestScope(connectionString, "structured_review");
    a = connect();
    b = connect();
    await Promise.all([a.waitUntilReady(), b.waitUntilReady()]);
  });
  after(async () => {
    await Promise.allSettled([a?.close(), b?.close()]);
    await scope?.teardown();
    files.cleanup();
  });

  it("has one unfinished review of a project when two Gateways start one at once", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const projectId = await addProject(`start-${round}`);
      const starts = await Promise.all([
        start(a, `start-a-${round}`, projectId),
        start(b, `start-b-${round}`, projectId),
      ]);
      assert.equal(starts.filter(Boolean).length, 1);
      const saved = await a.structuredReviews.listProjectRuns(projectId);
      assert.deepEqual(
        saved.map((run) => run.reviewRunId),
        [`start-${starts[0] ? "a" : "b"}-${round}`],
      );
    }
  });

  it("has a start wait for one that is being saved, and refuses it only if that one was saved", async () => {
    const projectId = await addProject("overlap");
    const afterRollback = await overlap(
      a,
      () => start(a, "undone", projectId),
      () => start(b, "first", projectId),
      { rollBack: true },
    );
    assert.equal(value(afterRollback), true);
    assert.equal(await start(a, "refused", projectId), false);

    await b.structuredReviews.endRun("first", completed);
    const afterCommit = await overlap(
      a,
      () => start(a, "second", projectId),
      () => start(b, "third", projectId),
    );
    assert.equal(value(afterCommit), false);

    const other = await addProject("other");
    await a.runImmediateTransaction(async () => {
      await a.structuredReviews.endRun("second", completed);
      assert.equal(await start(a, "fourth", projectId), true);
      assert.equal(await start(b, "elsewhere", other), true);
    });
    const unfinished = await b.structuredReviews.listUnfinishedProjectRuns(projectId);
    assert.deepEqual(
      unfinished.map((run) => run.reviewRunId),
      ["fourth"],
    );
  });

  /** A running review in which a model has found one thing. */
  async function startRunning(id: string): Promise<void> {
    assert.equal(await start(a, id, await addProject(id)), true);
    assert.equal(await a.structuredReviews.saveProgress(id, [reader]), true);
    assert.equal(await a.structuredReviews.addFindings(id, [reviewFinding(`${id}-known`, id)]), true);
  }
  const findings = async (gateway: PostgresRemoteStorage, id: string) =>
    (await gateway.structuredReviews.listFindings(id)).map(({ findingId, status }) => [findingId, status]).sort();

  it("saves nothing in a review once another Gateway has ended it", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const id = `write-${round}`;
      await startRunning(id);
      const [added, rejected, seen] = await Promise.all([
        a.structuredReviews.addFindings(id, [reviewFinding(`${id}-new`, id)]),
        a.structuredReviews.rejectFinding(id, `${id}-known`, checker, LATER),
        b.structuredReviews.endRun(id, stopped).then(async (ended) => {
          assert.equal(ended, true);
          return await findings(b, id);
        }),
      ]);
      assert.deepEqual(await findings(a, id), seen);
      assert.deepEqual(seen, [
        [`${id}-known`, rejected ? "dismissed" : "open"],
        ...(added ? [[`${id}-new`, "open"]] : []),
      ]);
    }
  });

  it("ends a review once when two Gateways end it at once", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const id = `end-${round}`;
      await startRunning(id);
      const endings = await Promise.all([
        a.structuredReviews.endRun(id, completed),
        b.structuredReviews.endRun(id, stopped),
      ]);
      assert.equal(endings.filter(Boolean).length, 1);
      assert.equal(await statusOf(id), endings[0] ? "completed" : "cancelled");
    }
  });

  const writes: Record<string, (id: string) => Promise<boolean>> = {
    finding: (id) => a.structuredReviews.addFindings(id, [reviewFinding(`${id}-new`, id)]),
    rejection: (id) => a.structuredReviews.rejectFinding(id, `${id}-known`, checker, LATER),
    receipt: (id) => a.structuredReviews.saveProgress(id, [{ ...reader, progress: "done" }]),
    completion: (id) => a.structuredReviews.endRun(id, completed),
  };
  for (const [name, write] of Object.entries(writes)) {
    it(`has a ${name} wait for a stop that is being saved, and refuses it only if that was saved`, async () => {
      const stop = async (id: string) => await b.structuredReviews.endRun(id, stopped);
      const duringStop = async (id: string, options?: { rollBack: boolean }) => {
        await startRunning(id);
        return value(
          await overlap(
            b,
            () => stop(id),
            () => write(id),
            options,
          ),
        );
      };
      const refused = `${name}-refused`;
      assert.equal(await duringStop(refused), false);
      assert.equal(await statusOf(refused), "cancelled");
      assert.deepEqual(await findings(a, refused), [[`${refused}-known`, "open"]]);
      assert.equal(await duringStop(`${name}-goes-ahead`, { rollBack: true }), true);

      // The other way round the stop waits, so whoever stopped the review sees all that will ever be in it.
      const first = `${name}-first`;
      await startRunning(first);
      const ended = await overlap(
        a,
        () => write(first),
        () => stop(first),
      );
      assert.equal(value(ended), name !== "completion");
    });
  }

  it("leaves no unfinished review behind when another Gateway deletes the project", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const projectId = await addProject(`delete-${round}`);
      const id = `delete-${round}`;
      const [started, deleted] = await Promise.allSettled([
        start(a, id, projectId),
        b.chatProjects.hardDelete(projectId),
      ]);
      assert.equal(value(deleted), true);
      if (started.status === "rejected") assert.ok(started.reason instanceof NotFoundError);
      assert.equal(await statusOf(id), started.status === "rejected" ? undefined : "cancelled");
    }

    const gone = await addProject("gone");
    const late = await overlap(
      b,
      () => b.chatProjects.hardDelete(gone),
      () => start(a, "late", gone),
    );
    assert.ok(late.status === "rejected" && late.reason instanceof NotFoundError);
    assert.equal(await statusOf("late"), undefined);

    const leaving = await addProject("leaving");
    const deletion = await overlap(
      a,
      () => start(a, "early", leaving),
      () => b.chatProjects.hardDelete(leaving),
    );
    assert.equal(value(deletion), true);
    assert.equal(await statusOf("early"), "cancelled");
  });
});
