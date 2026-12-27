import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReviewFindingAction, ReviewFindingRecord, ReviewRunRecord } from "@goatcitadel/contracts";
import { MIGRATED_DATABASE_WARMUP_TIMEOUT_MS, warmMigratedDatabase } from "./migrated-database.test-support.js";
import { createRepository, writeFiles } from "./project-changes.test-support.js";
import { reviewedFilesOf } from "./project-code-review-findings.js";
import {
  checkerModel,
  createReviewFixture,
  modelFinding,
  readerModel,
  type ReviewFixture,
} from "./project-code-review.test-support.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
beforeAll(warmMigratedDatabase, MIGRATED_DATABASE_WARMUP_TIMEOUT_MS);

let fixture: ReviewFixture;
let run: ReviewRunRecord;
let finding: ReviewFindingRecord;

beforeEach(async () => {
  fixture = createReviewFixture();
  fixture.behaviour.answer = async () => ({
    findings: [modelFinding("Sent twice", { endLine: 1, suggestedFix: "Send the order's id." })],
  });
  run = await fixture.review();
  finding = run.findings[0]!;
});
afterEach(async () => {
  await fixture.dispose();
});

async function act(action: ReviewFindingAction, actorId?: string): Promise<ReviewFindingRecord> {
  return await fixture.service.changeFinding(fixture.scope, run.reviewRunId, finding.findingId, action, actorId);
}

/** A conversation in the project, as "Fix it" creates one. */
function addConversation(projectId = fixture.shop.projectId): string {
  const sessionId = `session-${projectId}`;
  const { sessions, chatSessionMeta, chatSessionProjects } = fixture.raw;
  sessions.upsert({
    sessionId,
    sessionKey: `mission:operator:${projectId}`,
    channel: "mission",
    account: "operator",
    kind: "dm",
    timestamp: new Date().toISOString(),
  });
  chatSessionMeta.ensure(sessionId, undefined, "default");
  chatSessionProjects.assign(sessionId, projectId);
  return sessionId;
}

const savedFinding = async () => await fixture.storage.structuredReviews.getFinding(finding.findingId);

describe("a finding that becomes a task", () => {
  it("is linked to a task in the project's workspace, once", async () => {
    const results = await Promise.allSettled([act({ kind: "accept" }), act({ kind: "accept" })]);

    expect(results.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
    const accepted = await savedFinding();
    expect(accepted).toMatchObject({ status: "accepted", linkedTaskId: expect.any(String) });
    expect(await fixture.storage.tasks.list({ workspaceId: "default", limit: 10 })).toMatchObject([
      { taskId: accepted?.linkedTaskId, title: "Sent twice", status: "inbox", priority: "high" },
    ]);
  });

  it("tells whoever takes the task what is wrong, where, and what might fix it", async () => {
    const { linkedTaskId } = await act({ kind: "accept" });
    const task = await fixture.storage.tasks.get(linkedTaskId!);

    expect(task.description).toBe(
      [
        "Sent twice.",
        "Where: refunds.ts, line 1",
        "Suggested fix: Send the order's id.",
        "From a code review of Shop website.",
      ].join("\n\n"),
    );
  });

  it("names all of its lines", async () => {
    fixture.behaviour.answer = async () => ({ findings: [modelFinding("Sent twice", { startLine: 2, endLine: 5 })] });
    run = await fixture.review();
    finding = run.findings[0]!;
    const { linkedTaskId } = await act({ kind: "accept" });

    expect((await fixture.storage.tasks.get(linkedTaskId!)).description).toContain("Where: refunds.ts, lines 2 to 5");
  });

  it("goes to the workspace that the project is in", async () => {
    const { workspaceId } = fixture.raw.workspaces.create({ name: "Another team" });
    const { projectId } = fixture.addProject("theirs", workspaceId);
    const folder = createRepository(path.join(fixture.workspaceFolder, "theirs"), {
      "refunds.ts": "const sent = 1;\n",
    });
    writeFiles(folder, { "refunds.ts": "const sent = 2;\n" });
    const scope = { projectId, workspaceId };
    const { reviewRunId, findings } = await fixture.review([readerModel], { scope });

    await fixture.service.changeFinding(scope, reviewRunId, findings[0]!.findingId, { kind: "accept" });

    expect(await fixture.storage.tasks.list({ workspaceId, limit: 10 })).toHaveLength(1);
    expect(await fixture.storage.tasks.list({ workspaceId: "default", limit: 10 })).toEqual([]);
  });

  it("does not count as open work of GoatCitadel's own release review", async () => {
    const { linkedTaskId } = await act({ kind: "accept" });
    const { createdBy, description } = await fixture.storage.tasks.get(linkedTaskId!);

    expect(createdBy).toBe("code-review");
    expect(description).not.toContain("Review finding:");
  });
});

describe("a finding that is not a problem", () => {
  it("can be put aside and brought back", async () => {
    await expect(act({ kind: "dismiss" })).resolves.toMatchObject({ status: "dismissed" });
    await expect(act({ kind: "dismiss" })).rejects.toMatchObject({ httpStatus: 409 });
    await expect(act({ kind: "reopen" })).resolves.toMatchObject({ status: "open" });
    await expect(act({ kind: "reopen" })).rejects.toMatchObject({ httpStatus: 409 });
  });

  it("can be brought back when it was another model that rejected it", async () => {
    fixture.behaviour.answer = async ({ model }) =>
      model === "reader"
        ? { findings: [modelFinding("Sent twice")] }
        : { checks: [{ id: "F1", verdict: "rejected", reason: "No." }], findings: [] };
    run = await fixture.review([readerModel, checkerModel]);
    finding = run.findings[0]!;

    await expect(act({ kind: "reopen" })).resolves.toMatchObject({
      status: "open",
      rejectedBy: { ...checkerModel, reason: "No." },
    });
  });
});

describe("a fix that is asked for", () => {
  it("links the conversation that holds the request", async () => {
    const sessionId = addConversation();

    await expect(act({ kind: "request-fix", sessionId })).resolves.toMatchObject({
      status: "fix_requested",
      fixSessionId: sessionId,
      fixRequestedAt: expect.any(String),
    });
    await expect(act({ kind: "request-fix", sessionId })).rejects.toMatchObject({ httpStatus: 409 });
  });

  it("can turn into a task instead", async () => {
    await act({ kind: "request-fix", sessionId: addConversation() });

    await expect(act({ kind: "accept" })).resolves.toMatchObject({ status: "accepted" });
  });

  it("is refused for a finding that was put aside", async () => {
    await act({ kind: "dismiss" });

    await expect(act({ kind: "request-fix", sessionId: addConversation() })).rejects.toMatchObject({ httpStatus: 409 });
  });

  it("refuses a conversation that is not in this project", async () => {
    const other = addConversation(fixture.addProject("other").projectId);

    for (const sessionId of [other, "no-such-conversation"]) {
      await expect(act({ kind: "request-fix", sessionId })).rejects.toMatchObject({ httpStatus: 400 });
    }
    expect((await savedFinding())?.status).toBe("open");
  });

  it("shows when one of its files was saved after that, and claims nothing before", async () => {
    await act({ kind: "request-fix", sessionId: addConversation() });
    const read = async () => (await fixture.service.get(fixture.scope, run.reviewRunId)).findings[0];
    expect((await read())?.savedSinceFixRequest).toBe(false);

    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(path.join(fixture.shopFolder, "refunds.ts"), later, later);
    expect((await read())?.savedSinceFixRequest).toBe(true);
    expect(await savedFinding()).not.toHaveProperty("savedSinceFixRequest");
  });

  it("goes back to being asked for when it is brought back", async () => {
    await act({ kind: "request-fix", sessionId: addConversation() });
    await act({ kind: "dismiss" });

    await expect(act({ kind: "reopen" })).resolves.toMatchObject({ status: "fix_requested" });
  });
});

describe("the files that show whether something was done about a finding", () => {
  it.each([
    [["a.ts"], ["a.ts"]],
    [[], ["a.ts", "b.ts"]],
    [["never-read.ts"], ["a.ts", "b.ts"]],
  ])("for one about %j are %j", (files, expected) => {
    expect(reviewedFilesOf({ ...finding, files }, ["a.ts", "b.ts"])).toEqual(expected);
  });
});

describe("closing a finding", () => {
  const close = (followUpReviewRunId: string) => act({ kind: "close", followUpReviewRunId });

  it("takes a later review of the same project that finished", async () => {
    const before = await fixture.review();
    await act({ kind: "request-fix", sessionId: addConversation() });
    fixture.behaviour.answer = async () => {
      throw new Error("fetch failed");
    };
    const failed = await fixture.review();
    fixture.behaviour.answer = async () => ({ findings: [] });
    const after = await fixture.review();

    for (const tooWeak of [run.reviewRunId, before.reviewRunId, failed.reviewRunId]) {
      await expect(close(tooWeak)).rejects.toMatchObject({ httpStatus: 409 });
    }
    const closed = await close(after.reviewRunId);
    expect(closed).toMatchObject({ status: "closed", followUpReviewRunId: after.reviewRunId });
    expect(closed.verificationEvidence).toBeUndefined();
    const reopened = await act({ kind: "reopen" });
    expect(reopened.status).toBe("fix_requested");
    expect(reopened.followUpReviewRunId).toBeUndefined();
  });

  it("needs a fix that was asked for", async () => {
    const after = await fixture.review();

    await expect(close(after.reviewRunId)).rejects.toMatchObject({ httpStatus: 409 });
    await expect(act({ kind: "close" })).rejects.toMatchObject({ httpStatus: 409 });
  });

  it("is up to the person when no review can follow, as after a commit, and then names none", async () => {
    await act({ kind: "request-fix", sessionId: addConversation() });

    const closed = await act({ kind: "close" });

    expect(closed.status).toBe("closed");
    expect(closed.followUpReviewRunId).toBeUndefined();
    await expect(act({ kind: "reopen" })).resolves.toMatchObject({ status: "fix_requested" });
  });

  it("does not take a review of another project", async () => {
    await act({ kind: "request-fix", sessionId: addConversation() });
    const other = fixture.raw.chatProjects.create({ name: "Same folder", workspacePath: "shop" });
    const elsewhere = await fixture.review([readerModel], { scope: { projectId: other.projectId } });

    await expect(close(elsewhere.reviewRunId)).rejects.toMatchObject({ httpStatus: 404 });
  });
});

describe("any change to a finding", () => {
  it("waits until the review has finished", async () => {
    let reached!: () => void;
    const working = new Promise<void>((resolve) => (reached = resolve));
    fixture.behaviour.answer = async ({ model, signal }) => {
      if (model === "reader") return { findings: [modelFinding("Sent twice")] };
      reached();
      return await new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    };
    const started = await fixture.service.start(fixture.scope, { models: [readerModel, checkerModel] });
    await working;
    run = await fixture.service.get(fixture.scope, started.reviewRunId);
    finding = run.findings[0]!;

    await expect(act({ kind: "dismiss" })).rejects.toThrow(/still running/u);
  });

  it("refuses a finding of another review", async () => {
    const other = await fixture.review();

    await expect(
      fixture.service.changeFinding(fixture.scope, other.reviewRunId, finding.findingId, { kind: "dismiss" }),
    ).rejects.toMatchObject({ httpStatus: 404 });
  });

  it("is recorded with who made it", async () => {
    await act({ kind: "dismiss" }, "ada");

    expect(fixture.appendAudit).toHaveBeenLastCalledWith("approvals", {
      event: "structured_review.finding_dismissed",
      reviewRunId: run.reviewRunId,
      findingId: finding.findingId,
      projectId: fixture.shop.projectId,
      actorId: "ada",
    });
  });
});
