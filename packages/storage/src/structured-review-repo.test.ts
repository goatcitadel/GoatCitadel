import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { ConflictError, NotFoundError } from "@goatcitadel/contracts";
import { ChatProjectRepository } from "./chat-project-repo.js";
import { StructuredReviewRepository } from "./structured-review-repo.js";
import { LATER, projectReview, reviewFinding } from "./structured-review.test-support.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";

const tempDbs = new TempSqliteFiles();
/** Two clients of one database file, as two processes have them. */
let here: ReturnType<typeof openClient>;
let there: ReturnType<typeof openClient>;
let projectId: string;

function openClient(dbPath: string) {
  const db = tempDbs.open({ dbPath });
  return { db, reviews: new StructuredReviewRepository(db), projects: new ChatProjectRepository(db) };
}

before(() => {
  const dbPath = tempDbs.path("goatcitadel-structured-review");
  here = openClient(dbPath);
  there = openClient(dbPath);
});
beforeEach(() => {
  for (const table of ["structured_review_findings", "structured_review_runs", "chat_projects"]) {
    here.db.exec(`DELETE FROM ${table}`);
  }
  projectId = here.projects.create({ name: "Shop", workspacePath: "projects/shop" }).projectId;
});
after(() => tempDbs.cleanup());

const reader = { role: "reads", providerId: "acme", model: "reader", runId: "assembly-1" };
const checker = { providerId: "acme", model: "checker", reason: "Sent once." };

function startRunning(reviewRunId: string, ofProject = projectId): void {
  assert.equal(here.reviews.createProjectRun(projectReview(reviewRunId, ofProject)), true);
  assert.equal(here.reviews.saveProgress(reviewRunId, [{ ...reader, progress: "working" }]), true);
}

describe("a project's reviews", () => {
  it("has one unfinished review of each project at most, whichever client asks", () => {
    const other = here.projects.create({ name: "Site", workspacePath: "projects/site" });

    assert.equal(here.reviews.createProjectRun(projectReview("first", projectId)), true);
    assert.equal(there.reviews.createProjectRun(projectReview("second", projectId)), false);
    assert.equal(there.reviews.createProjectRun(projectReview("elsewhere", other.projectId)), true);
    here.reviews.saveProgress("first", []);
    assert.equal(there.reviews.createProjectRun(projectReview("second", projectId)), false);
    assert.deepEqual(
      there.reviews.listUnfinishedProjectRuns(projectId).map((run) => run.reviewRunId),
      ["first"],
    );

    here.reviews.endRun("first", { status: "completed", finishedAt: LATER });
    assert.equal(there.reviews.createProjectRun(projectReview("second", projectId)), true);
    assert.deepEqual(
      here.reviews.listProjectRuns(projectId).map(({ reviewRunId, status }) => [reviewRunId, status]),
      [
        ["first", "completed"],
        ["second", "queued"],
      ],
    );
  });

  it("finds the unfinished one also behind many newer ones", () => {
    here.reviews.createProjectRun(projectReview("left", projectId, { createdAt: "2026-12-01T00:00:00.000Z" }));
    for (let index = 0; index < 60; index += 1) {
      here.reviews.createRun(projectReview(`finished-${index}`, projectId, { status: "completed" }));
    }

    assert.equal(
      here.reviews.listProjectRuns(projectId).some((run) => run.reviewRunId === "left"),
      false,
    );
    assert.equal(there.reviews.createProjectRun(projectReview("next", projectId)), false);
    assert.deepEqual(
      there.reviews.listUnfinishedProjectRuns(projectId).map((run) => run.reviewRunId),
      ["left"],
    );
  });

  it("takes no review of a project that is gone", () => {
    there.projects.hardDelete(projectId);

    assert.throws(() => here.reviews.createProjectRun(projectReview("late", projectId)), NotFoundError);
    assert.equal(here.reviews.getRun("late"), undefined);
  });

  it("ends once: a later ending and later progress change nothing", () => {
    startRunning("review");
    assert.equal(there.reviews.endRun("review", { status: "cancelled", finishedAt: LATER }), true);
    const ended = here.reviews.getRun("review");
    assert.equal(ended?.status, "cancelled");
    assert.equal(ended?.finishedAt, LATER);
    assert.deepEqual(ended?.modelReceipts, [{ ...reader, progress: "working" }]);

    assert.equal(here.reviews.saveProgress("review", [{ ...reader, progress: "done" }]), false);
    const failure = { status: "failed", error: "Broke off.", finishedAt: "2026-12-27T10:00:00.000Z" } as const;
    assert.equal(here.reviews.endRun("review", failure), false);
    assert.deepEqual(here.reviews.getRun("review"), ended);
    assert.equal(here.reviews.endRun("unknown", failure), false);
  });

  it("saves what a model found only while the review runs", () => {
    here.reviews.createProjectRun(projectReview("review", projectId));
    const add = (findingId: string) =>
      here.reviews.addFindings("review", [reviewFinding(findingId, "review")]) &&
      here.reviews.getFinding(findingId) !== undefined;
    assert.equal(add("too-early"), false);
    here.reviews.saveProgress("review", [reader]);
    assert.equal(add("in-time"), true);
    assert.equal(here.reviews.addFindings("review", []), true);
    there.reviews.endRun("review", { status: "cancelled", finishedAt: LATER });
    assert.equal(add("too-late"), false);
    assert.equal(here.reviews.addFindings("review", []), false);
    assert.equal(here.reviews.addFindings("unknown", [reviewFinding("stray", "unknown")]), false);

    assert.deepEqual(
      there.reviews.listFindings("review").map((finding) => finding.findingId),
      ["in-time"],
    );
  });

  it("saves all that a model found or nothing", () => {
    startRunning("review");
    here.reviews.addFindings("review", [reviewFinding("known", "review")]);

    assert.throws(() =>
      here.reviews.addFindings("review", [reviewFinding("new", "review"), reviewFinding("known", "review")]),
    );
    assert.deepEqual(
      there.reviews.listFindings("review").map((finding) => finding.findingId),
      ["known"],
    );
    assert.equal(here.reviews.addFindings("review", [reviewFinding("new", "review")]), true);
  });

  it("lets a checking model reject a finding of its own review, and only while that runs", () => {
    startRunning("review");
    here.reviews.addFindings("review", [reviewFinding("wrong", "review"), reviewFinding("right", "review")]);
    const other = here.projects.create({ name: "Site", workspacePath: "projects/site" });
    startRunning("elsewhere", other.projectId);
    const untouched = here.reviews.getFinding("right");
    assert.equal(untouched?.status, "open");

    assert.throws(() => here.reviews.rejectFinding("elsewhere", "right", checker, LATER), NotFoundError);
    assert.equal(here.reviews.rejectFinding("review", "wrong", checker, LATER), true);
    there.reviews.endRun("review", { status: "cancelled", finishedAt: LATER });
    assert.equal(here.reviews.rejectFinding("review", "right", checker, LATER), false);

    const { status, rejectedBy, updatedAt } = there.reviews.getFinding("wrong")!;
    assert.deepEqual({ status, rejectedBy, updatedAt }, { status: "dismissed", rejectedBy: checker, updatedAt: LATER });
    assert.deepEqual(there.reviews.getFinding("right"), untouched);
  });

  it("ends with its project, which leaves finished reviews and those of other projects alone", () => {
    here.reviews.createRun(projectReview("finished", projectId, { status: "completed", finishedAt: LATER }));
    startRunning("running");
    const other = here.projects.create({ name: "Site", workspacePath: "projects/site" });
    startRunning("elsewhere", other.projectId);
    const { revision = 0 } = there.projects.get(projectId);

    assert.throws(() => there.projects.hardDeleteWithRevision(projectId, revision + 1), ConflictError);
    assert.equal(here.reviews.getRun("running")?.status, "running");
    assert.equal(there.projects.hardDeleteWithRevision(projectId, revision), true);

    assert.equal(here.reviews.addFindings("running", [reviewFinding("late", "running")]), false);
    const ended = here.reviews.getRun("running");
    assert.equal(ended?.status, "cancelled");
    assert.ok(Date.parse(ended?.finishedAt ?? "") > Date.now() - 60_000);
    assert.equal(here.reviews.getRun("finished")?.finishedAt, LATER);
    assert.equal(here.reviews.getRun("elsewhere")?.status, "running");
  });
});
