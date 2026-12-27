import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MIGRATED_DATABASE_WARMUP_TIMEOUT_MS, warmMigratedDatabase } from "./migrated-database.test-support.js";
import {
  createReviewFixture,
  modelFinding,
  readerModel,
  type ReviewFixture,
} from "./project-code-review.test-support.js";
import {
  buildStructuredReviewRoster,
  ReviewReadinessService,
  validateStructuredFinding,
} from "./review-readiness-service.js";

describe("structured review v2", () => {
  it("builds a risk-shaped reviewer roster from the frozen inventory", () => {
    const roster = buildStructuredReviewRoster([
      "apps/gateway/src/auth/policy.ts",
      "packages/storage/src/postgres/migrations.ts",
      "apps/mission-control-next/src/Route.tsx",
      "apps/gateway/src/services/chat-delegation-service.ts",
      ".github/workflows/release.yml",
    ]);
    expect(roster).toEqual(
      expect.arrayContaining([
        "general_correctness",
        "test_coverage",
        "security",
        "storage",
        "ui_accessibility",
        "agentic_runtime",
        "ops_release",
      ]),
    );
  });

  it("requires concrete evidence for high-confidence and high-severity findings", () => {
    expect(
      validateStructuredFinding({
        source: "reviewer",
        component: "gateway",
        title: "Unsupported claim",
        files: ["apps/gateway/src/app.ts"],
        severity: "p2",
        confidence: 75,
      }),
    ).toBe(false);
    expect(
      validateStructuredFinding({
        source: "reviewer",
        component: "gateway",
        title: "Approval bypass",
        files: ["apps/gateway/src/app.ts"],
        severity: "p1",
        confidence: 100,
        whyItMatters: "A mutation could occur without operator approval.",
        requiresVerification: true,
        evidence: [{ path: "apps/gateway/src/app.ts", startLine: 10, quote: "mutate();" }],
      }),
    ).toBe(true);
  });
});

describe("a project's code review on the review routes that name no project", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
  beforeAll(warmMigratedDatabase, MIGRATED_DATABASE_WARMUP_TIMEOUT_MS);

  let fixture: ReviewFixture;
  beforeEach(() => {
    fixture = createReviewFixture();
  });
  afterEach(async () => {
    await fixture.dispose();
  });

  function createReadinessService() {
    const createCodeModeRun = vi.fn();
    const createTask = vi.fn();
    const getAssemblyRunDetail = vi.fn(async (runId: string) => await fixture.assembly.getRunDetail(runId));
    const service = new ReviewReadinessService({
      rootDir: fixture.root,
      gitRunner: () => "",
      structuredReviews: fixture.storage.structuredReviews as never,
      createCodeModeRun,
      getAssemblyRunDetail,
      taskLifecycleService: { listTasks: vi.fn(() => []), createTask } as never,
    });
    return { service, createCodeModeRun, createTask, getAssemblyRunDetail };
  }

  it("can be read, but its findings change on the project's own page only", async () => {
    fixture.behaviour.answer = async () => ({ findings: [modelFinding("Sent twice")] });
    const review = await fixture.review();
    const { findingId } = review.findings[0]!;
    const { service, createCodeModeRun, createTask } = createReadinessService();

    await expect(service.getStructuredReviewRun(review.reviewRunId)).resolves.toMatchObject({
      project: { projectId: fixture.shop.projectId },
    });
    const evidence = { verificationEvidence: ["checked"], followUpReviewRunId: review.reviewRunId };
    for (const change of [
      () => service.requestStructuredReviewFix(findingId),
      () => service.acceptStructuredReviewFinding(findingId),
      () => service.dismissStructuredReviewFinding(findingId),
      () => service.closeStructuredReviewFinding(findingId, evidence),
    ]) {
      await expect(change()).rejects.toMatchObject({ httpStatus: 409, message: expect.stringMatching(/project/u) });
    }

    expect(createCodeModeRun).not.toHaveBeenCalled();
    expect(createTask).not.toHaveBeenCalled();
    await expect(fixture.storage.structuredReviews.getFinding(findingId)).resolves.toMatchObject({ status: "open" });
  });

  it("is left to the service that runs it while it runs", async () => {
    let list: unknown;
    fixture.behaviour.answer = async () => {
      list = await service.listStructuredReviewRuns();
      return { findings: [] };
    };
    const { service, getAssemblyRunDetail } = createReadinessService();

    await expect(fixture.review([readerModel])).resolves.toMatchObject({ status: "completed", findings: [] });
    expect(list).toMatchObject({ items: [{ status: "running" }] });
    expect(getAssemblyRunDetail).not.toHaveBeenCalled();
  });
});
