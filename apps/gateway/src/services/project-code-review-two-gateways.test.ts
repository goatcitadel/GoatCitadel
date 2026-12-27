import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReviewRunRecord } from "@goatcitadel/contracts";
import { MIGRATED_DATABASE_WARMUP_TIMEOUT_MS, warmMigratedDatabase } from "./migrated-database.test-support.js";
import {
  checkerModel,
  createReviewFixture,
  modelFinding,
  readerModel,
  type ReviewFixture,
} from "./project-code-review.test-support.js";
import type { ProjectCodeReviewService } from "./project-code-review-service.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
beforeAll(warmMigratedDatabase, MIGRATED_DATABASE_WARMUP_TIMEOUT_MS);

const thirdModel = { providerId: "acme", model: "third" };
const RUNNING = "A review of this project is already running. Wait until it has finished, or stop it.";

let fixture: ReviewFixture;
/** The other Gateway: it shares the database, and nothing that either one holds in memory. */
let other: ProjectCodeReviewService;
let endOfTest: AbortController;
beforeEach(() => {
  fixture = createReviewFixture();
  other = fixture.createService();
  endOfTest = new AbortController();
});
afterEach(async () => {
  endOfTest.abort();
  await fixture.dispose();
});

const start = (gateway: ProjectCodeReviewService, models = [readerModel]) => gateway.start(fixture.scope, { models });
const saved = async (reviewRunId: string) => (await fixture.storage.structuredReviews.getRun(reviewRunId))!;
const assemblyStatus = async (review: ReviewRunRecord) =>
  (await fixture.storage.assembly.getRun(review.assemblyRunId!)).status;

/** A review as a Gateway that is gone since yesterday left it, and as many newer ones that have finished. */
async function leaveUnfinished(reviewRunId: string, newer = 0): Promise<void> {
  const finished = await fixture.review();
  const { assembly, structuredReviews } = fixture.storage;
  const at = (minute: number) => new Date(Date.now() - 86_400_000 + minute * 60_000).toISOString();
  const left = { ...finished, reviewRunId, status: "running" as const, finishedAt: undefined };
  await structuredReviews.createRun({ ...left, createdAt: at(0) });
  await assembly.updateRun(finished.assemblyRunId!, { status: "running", leaseExpiresAt: at(1) });
  for (let minute = 1; minute <= newer; minute += 1) {
    await structuredReviews.createRun({ ...finished, reviewRunId: `finished-${minute}`, createdAt: at(minute) });
  }
}

/** Answers for every model at once except the named one, which waits until it is let go. */
function hold(held: { model: string }, answers: Record<string, object>) {
  let ask!: () => void;
  let letGo!: () => void;
  const asked = new Promise<void>((resolve) => (ask = resolve));
  const free = new Promise<void>((resolve) => (letGo = resolve));
  endOfTest.signal.addEventListener("abort", letGo);
  fixture.behaviour.answer = async ({ model }) => {
    if (model === held.model) {
      ask();
      await free;
    }
    return answers[model!] ?? { findings: [] };
  };
  return { asked, letGo };
}

/** A Gateway on the same database. `around` runs what it does to the saved reviews, and sees with what. */
function gatewayWith(around: (work: () => Promise<unknown>, given: unknown[]) => Promise<unknown>) {
  const structuredReviews = new Proxy(fixture.storage.structuredReviews, {
    get: (reviews, name) => {
      const method = Reflect.get(reviews, name) as (...given: unknown[]) => Promise<unknown>;
      return async (...given: unknown[]) => await around(async () => await method(...given), given);
    },
  });
  return fixture.createService({
    storage: Object.create(fixture.storage, { structuredReviews: { value: structuredReviews } }),
  });
}

const savesNewReview = ([given]: unknown[]) => (given as ReviewRunRecord | undefined)?.status === "queued";
const savesEnding = (status: string) => (given: unknown[]) =>
  (given[1] as Partial<ReviewRunRecord> | undefined)?.status === status;

describe("one review of a project at a time, whichever Gateway is asked", () => {
  it("refuses one of two that start at once", async () => {
    const { letGo } = hold(readerModel, {});

    const starts = await Promise.allSettled([start(fixture.service), start(other)]);

    expect(starts.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(starts.find(({ status }) => status === "rejected")).toMatchObject({
      reason: { httpStatus: 422, message: RUNNING },
    });
    letGo();
    await fixture.assembly.close();
    expect((await other.list(fixture.scope)).items).toMatchObject([{ status: "completed" }]);
    expect(fixture.requests).toHaveLength(1);
  });

  it("lets reviews of two projects start at once", async () => {
    const site = fixture.raw.chatProjects.create({ name: "Site", workspacePath: "shop" });

    const starts = await Promise.all([
      start(fixture.service),
      other.start({ projectId: site.projectId }, { models: [readerModel] }),
    ]);

    expect(new Set(starts.map(({ reviewRunId }) => reviewRunId)).size).toBe(2);
    await fixture.assembly.close();
  });

  it("starts the next one as soon as the one before has ended", async () => {
    const { asked, letGo } = hold(readerModel, {});
    const { reviewRunId } = await start(fixture.service);
    await asked;
    await expect(start(other)).rejects.toMatchObject({ httpStatus: 422, message: RUNNING });
    await other.stop(fixture.scope, reviewRunId);

    const next = await start(other);
    letGo();
    await fixture.assembly.close();
    expect((await other.list(fixture.scope)).items).toMatchObject([
      { reviewRunId: next.reviewRunId, status: "completed" },
      { reviewRunId, status: "cancelled" },
    ]);
  });

  it.each([
    ["is the newest", 0],
    ["is older than all that the project's page lists", 50],
  ])("lets one start take the place of a review whose Gateway is gone, when that review %s", async (_case, newer) => {
    await leaveUnfinished("left", newer);
    const { letGo } = hold(readerModel, {});

    const starts = await Promise.allSettled([start(fixture.service), start(other)]);
    letGo();
    await fixture.assembly.close();

    expect(starts.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await saved("left")).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/GoatCitadel stopped/u),
      finishedAt: expect.any(String),
    });
  });

  it("takes no place when the new review can't be saved", async () => {
    const failing = gatewayWith(async (work, given) => {
      if (savesNewReview(given)) throw new Error("disk full");
      return await work();
    });

    await expect(start(failing)).rejects.toThrow(/disk full/u);
    expect((await other.list(fixture.scope)).items).toEqual([]);
    await expect(start(other)).resolves.toBeDefined();
    await fixture.assembly.close();
    expect(fixture.requests).toHaveLength(1);
  });

  it("gives the place back when the new review was saved but the answer to that got lost", async () => {
    const losing = gatewayWith(async (work, given) => {
      const result = await work();
      if (savesNewReview(given)) throw new Error("connection lost");
      return result;
    });

    await expect(start(losing)).rejects.toThrow(/connection lost/u);
    expect((await other.list(fixture.scope)).items).toMatchObject([
      { status: "failed", error: "GoatCitadel couldn't start this review. Try again.", modelReceipts: [] },
    ]);
    await expect(start(other)).resolves.toBeDefined();
    await fixture.assembly.close();
    expect(fixture.requests).toHaveLength(1);
  });
});

describe("a review that another Gateway stops while a model works", () => {
  const models = [readerModel, checkerModel, thirdModel];

  it.each([
    [
      "what a model found",
      readerModel,
      { reader: { findings: [modelFinding("Sent twice"), modelFinding("Never closed")] } },
      [],
    ],
    [
      "what a model thinks of the findings before it",
      checkerModel,
      {
        reader: { findings: [modelFinding("Sent twice"), modelFinding("Never closed")] },
        checker: {
          checks: [
            { id: "F1", verdict: "rejected", reason: "Sent once." },
            { id: "F2", verdict: "confirmed" },
          ],
          findings: [modelFinding("Wrong sum")],
        },
      },
      ["Sent twice", "Never closed"],
    ],
  ])("doesn't save %s afterwards, and asks no further model", async (_case, held, answers, found) => {
    const { asked, letGo } = hold(held, answers);
    const { reviewRunId } = await start(fixture.service, models);
    await asked;
    const requests = fixture.requests.length;

    const stopped = await other.stop(fixture.scope, reviewRunId);
    expect(stopped.status).toBe("cancelled");
    expect(stopped.findings.map(({ title, status }) => [title, status]).sort()).toEqual(
      found.map((title) => [title, "open"]).sort(),
    );
    letGo();
    await fixture.assembly.close();

    await expect(fixture.service.get(fixture.scope, reviewRunId)).resolves.toEqual(stopped);
    expect(await assemblyStatus(stopped)).toBe("stopped");
    expect(fixture.requests).toHaveLength(requests);
  });

  it("ends the call that is under way soon", async () => {
    let call: AbortSignal | undefined;
    fixture.behaviour.answer = async ({ signal }) => {
      call = signal;
      return await new Promise((_resolve, reject) =>
        signal?.addEventListener("abort", () => reject(new Error("aborted"))),
      );
    };
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { reviewRunId } = await start(fixture.service, models);
      await vi.waitFor(() => expect(call).toBeDefined());
      await other.stop(fixture.scope, reviewRunId);
      await vi.advanceTimersByTimeAsync(20_000);

      await vi.waitFor(() => expect(call?.aborted).toBe(true));
      await fixture.assembly.close();
      expect(await saved(reviewRunId)).toMatchObject({ status: "cancelled" });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["goes on when the stop couldn't be saved", false, "completed", ["Sent twice"]],
    ["stays stopped when the stop was saved but the answer to that got lost", true, "cancelled", []],
  ])("%s", async (_case, isSaved, status, found) => {
    const { asked, letGo } = hold(readerModel, { reader: { findings: [modelFinding("Sent twice")] } });
    const { reviewRunId } = await start(fixture.service);
    await asked;
    const isStop = savesEnding("cancelled");
    const failing = gatewayWith(async (work, given) => {
      if (!isStop(given)) return await work();
      if (isSaved) await work();
      throw new Error("connection lost");
    });

    await expect(failing.stop(fixture.scope, reviewRunId)).rejects.toThrow(/connection lost/u);
    letGo();
    await fixture.assembly.close();

    const ended = await saved(reviewRunId);
    expect([ended.status, ended.findings.map(({ title }) => title)]).toEqual([status, found]);
    expect(await assemblyStatus(ended)).toBe(status === "completed" ? "completed" : "stopped");
  });

  it("stays stopped when its last model had just finished", async () => {
    let stopped: ReviewRunRecord | undefined;
    const isCompleted = savesEnding("completed");
    const gateway = gatewayWith(async (work, given) => {
      if (isCompleted(given)) stopped = await other.stop(fixture.scope, given[0] as string);
      return await work();
    });

    const { reviewRunId } = await start(gateway);
    await fixture.assembly.close();

    expect(stopped?.status).toBe("cancelled");
    await expect(other.get(fixture.scope, reviewRunId)).resolves.toEqual(stopped);
    expect(await assemblyStatus(stopped!)).toBe("stopped");
  });

  it("stays completed when it finished before the other Gateway could stop it", async () => {
    const { asked, letGo } = hold(readerModel, { reader: { findings: [modelFinding("Sent twice")] } });
    const { reviewRunId } = await start(fixture.service);
    await asked;
    const isStop = savesEnding("cancelled");
    let finished = false;
    const late = gatewayWith(async (work, given) => {
      const result = await work();
      // Once it has read that the review still runs, or right before it saves the stop.
      if (!finished && (isStop(given) || given[0] === reviewRunId)) {
        finished = true;
        letGo();
        await fixture.assembly.close();
      }
      return result;
    });

    await expect(late.stop(fixture.scope, reviewRunId)).resolves.toMatchObject({
      status: "completed",
      findings: [{ title: "Sent twice", status: "open" }],
    });
    expect(await assemblyStatus(await saved(reviewRunId))).toBe("completed");
    const events = fixture.appendAudit.mock.calls.map(([, { event }]) => event);
    expect(events).toEqual(["structured_review.started"]);
  });

  it("stays completed when it finished right before the other Gateway gave it up", async () => {
    await leaveUnfinished("left");
    const givesUp = savesEnding("failed");
    const late = gatewayWith(async (work, given) => {
      const completed = { status: "completed", finishedAt: new Date().toISOString() } as const;
      if (givesUp(given)) await fixture.storage.structuredReviews.endRun("left", completed);
      return await work();
    });

    const shown = await late.get(fixture.scope, "left");

    expect([shown.status, shown.error]).toEqual(["completed", undefined]);
    expect((await saved("left")).status).toBe("completed");
  });
});

describe("what a model found, when saving it fails", () => {
  const reader = { findings: [modelFinding("Sent twice"), modelFinding("Never closed")] };
  const models = [readerModel, checkerModel];

  it("saves none of it when one part can't be saved, and says that the review broke off", async () => {
    fixture.behaviour.answer = async () => reader;
    const { structuredReviews } = fixture.raw;
    const createFinding = structuredReviews.createFinding.bind(structuredReviews);
    vi.spyOn(structuredReviews, "createFinding")
      .mockImplementationOnce(createFinding)
      .mockImplementationOnce(() => {
        throw new Error("disk full");
      });

    await expect(fixture.review(models)).resolves.toMatchObject({
      status: "failed",
      error: "GoatCitadel couldn't finish this review. Try again.",
      findings: [],
    });
    expect(fixture.requests).toHaveLength(1);
  });

  it("keeps it once when it was saved but the answer to that got lost", async () => {
    fixture.behaviour.answer = async () => reader;
    const losing = gatewayWith(async (work, given) => {
      const result = await work();
      if (JSON.stringify(given).includes("Never closed")) throw new Error("connection lost");
      return result;
    });

    const { reviewRunId } = await start(losing, models);
    await fixture.assembly.close();

    const review = await other.get(fixture.scope, reviewRunId);
    expect(review).toMatchObject({ status: "failed", error: expect.stringMatching(/couldn't finish/u) });
    expect(review.findings.map(({ title }) => title).sort()).toEqual(["Never closed", "Sent twice"]);
    expect(fixture.requests).toHaveLength(1);
  });
});

describe("a project that is deleted by another Gateway", () => {
  const deleteProject = () => fixture.raw.chatProjects.hardDelete(fixture.shop.projectId);

  it("takes its running review along: nothing is saved in it afterwards", async () => {
    const { asked, letGo } = hold(readerModel, { reader: { findings: [modelFinding("Sent twice")] } });
    const { reviewRunId } = await start(fixture.service, [readerModel, checkerModel]);
    await asked;

    deleteProject();
    const ended = await saved(reviewRunId);
    expect(ended).toMatchObject({ status: "cancelled", findings: [], finishedAt: expect.any(String) });
    letGo();
    await fixture.assembly.close();

    expect(await saved(reviewRunId)).toEqual(ended);
    expect(await assemblyStatus(ended)).toBe("stopped");
    expect(fixture.requests).toHaveLength(1);
  });

  it("gets no review when that happens while the changes are read", async () => {
    const gateway = fixture.createService({
      projectFolder: () => {
        deleteProject();
        return { folder: fixture.shopFolder, allowedRoots: [fixture.workspaceFolder] };
      },
    });

    await expect(start(gateway)).rejects.toMatchObject({ httpStatus: 404 });
    expect(await fixture.storage.structuredReviews.listRuns()).toEqual([]);
    expect(fixture.requests).toEqual([]);
  });
});
