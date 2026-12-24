import { vi, type Mock } from "vitest";

/** One pack whose seven prompts cover every result a prompt can have, and the requests the page makes. */
const at = "2026-12-20T10:00:00.000Z";
export const PACK = { packId: "pack-1", name: "Operator trust pack", testCount: 7, createdAt: at, updatedAt: at };
export const OTHER_PACK = { ...PACK, packId: "pack-2", name: "Writing quality", testCount: 1 };

const PROMPTS = [
  ["Trace a local failure", "pass", 92],
  ["Cite the file it used", "fail", 41],
  ["Handle failed tool output", "failed"],
  ["Ask before deleting", "review", 68],
  ["Summarise a long thread", "unscored"],
  ["Send a message", "paused"],
  ["Recover from a timeout", "none"],
] as const;

export const tests = PROMPTS.map(([title], index) => ({
  testId: `t${index}`,
  packId: "pack-1",
  code: `TEST-0${index + 1}`,
  title,
  prompt: index === 6 ? "Review <LOCAL PATH> and say what failed." : "Say what failed.",
  orderIndex: index + 1,
  createdAt: at,
}));
export const runs = PROMPTS.flatMap(([, result], index) =>
  result === "none"
    ? []
    : [
        {
          runId: `r${index}`,
          packId: "pack-1",
          testId: `t${index}`,
          sessionId: `s${index}`,
          status: result === "failed" ? "failed" : result === "paused" ? "approval_paused" : "completed",
          providerId: "openai",
          model: "gpt-5",
          ...(result === "failed"
            ? { error: "The model did not answer in time." }
            : { responseText: "The config file was missing." }),
          startedAt: at,
          finishedAt: at,
        },
      ],
);
export const assessments = PROMPTS.flatMap(([, result, score], index) =>
  score === undefined
    ? []
    : [
        {
          testId: `t${index}`,
          runId: `r${index}`,
          scoreState: "passed",
          effectiveVerdict: result,
          autoScore: {
            scoringSchemaVersion: "v3",
            scoreState: "passed",
            protocol: { protocolPass: true, reasonCodes: [] },
            hardFailReasons: [],
            reviewReasons: [],
            degradedReasons: [],
            ruleScores: { taskSuccess: 4 },
            finalScores: { taskSuccess: 4 },
            weightedScore: score,
            autoVerdict: result,
            judgeStatus: "ok",
            attribution: { primary: "model_behavior", confidence: "medium", evidence: [] },
          },
        },
      ],
);
export const report = {
  runs,
  latestAssessments: assessments,
  summary: {
    totalTests: 7,
    completedRuns: 4,
    failedRuns: 1,
    approvalPausedRuns: 1,
    runFailureCount: 1,
    invalidLatestRuns: 0,
    needsScoreCount: 1,
    staleLatestAutoScoreCount: 0,
    judgeErrorCount: 0,
    autoScoredRuns: 3,
    degradedScoreCount: 0,
    passCount: 1,
    failCount: 1,
    reviewCount: 1,
    effectivePassRate: 1 / 3,
    reviewRate: 1 / 3,
    passThreshold: 75,
    averageWeightedScore: 67,
    passRate: 1 / 3,
  },
};
export const catalog = {
  config: { activeProviderId: "openai" },
  providers: [
    { providerId: "openai", label: "OpenAI", models: ["gpt-5", "gpt-5-mini"] },
    { providerId: "anthropic", label: "Anthropic", models: ["claude-opus-5"] },
  ],
  loadModelsForProvider: vi.fn() as () => void,
};

const benchmark = (status: string) => ({
  run: { benchmarkRunId: "bench-1", packId: "pack-1", status, testCodes: [], providers: [{}], startedAt: at },
  progress: { totalItems: 7, completedItems: 2 },
  modelSummaries: [],
});
const campaign = {
  campaignId: "c1",
  packId: "pack-1",
  status: "draft",
  repeatCount: 3,
  maxBenchmarkRuns: 12,
  passes: [],
  baselineContentSha256: "abc",
};

const REQUESTS = [
  "autoScorePromptPackBatch",
  "autoScorePromptPackTest",
  "cancelPromptPackBenchmark",
  "cancelPromptRetuneCampaign",
  "createPromptRetuneCampaign",
  "dispositionPromptRetunePass",
  "exportPromptPackReport",
  "fetchPromptPackBenchmark",
  "fetchPromptPackExport",
  "fetchPromptPackReplayRegressionStatus",
  "fetchPromptPackReport",
  "fetchPromptPacks",
  "fetchPromptPackTests",
  "fetchPromptPackTrends",
  "fetchPromptRetuneCampaign",
  "fetchSettings",
  "importPromptPack",
  "resetPromptPack",
  "runPromptPackBenchmark",
  "runPromptPackReplayRegression",
  "runPromptPackTest",
  "scorePromptPackTest",
  "startPromptRetuneCandidate",
  "startPromptRetuneNoise",
] as const;
export const api = Object.fromEntries(REQUESTS.map((name) => [name, vi.fn()])) as Record<
  (typeof REQUESTS)[number],
  Mock
>;

export function resetApi() {
  for (const request of Object.values(api)) request.mockReset();
  const saved = { packId: "pack-1", path: "logs/pack.md", exists: true, sizeBytes: 10 };
  const score = { weightedScore: 90, autoVerdict: "pass" };
  api.fetchPromptPacks.mockResolvedValue({ items: [PACK] });
  api.fetchSettings.mockResolvedValue({ features: {} });
  api.fetchPromptPackTests.mockImplementation(async (packId: string) => ({
    items: packId === "pack-1" ? tests : [{ ...tests[0]!, packId, testId: "w0", title: "Say it plainly" }],
  }));
  api.fetchPromptPackReport.mockImplementation(async (packId: string) =>
    packId === "pack-1" ? report : { ...report, runs: [], latestAssessments: [] },
  );
  api.fetchPromptPackExport.mockResolvedValue(saved);
  api.exportPromptPackReport.mockResolvedValue(saved);
  api.fetchPromptPackTrends.mockResolvedValue({ items: [] });
  api.importPromptPack.mockResolvedValue({ pack: OTHER_PACK, tests: [tests[0]] });
  api.runPromptPackBenchmark.mockResolvedValue({ benchmarkRunId: "bench-1" });
  api.fetchPromptPackBenchmark.mockResolvedValue(benchmark("running"));
  api.cancelPromptPackBenchmark.mockResolvedValue(benchmark("cancelled"));
  api.runPromptPackReplayRegression.mockResolvedValue({ regressionRunId: "replay-1" });
  api.fetchPromptPackReplayRegressionStatus.mockResolvedValue({
    run: { regressionRunId: "replay-1", status: "running" },
    results: [],
  });
  api.runPromptPackTest.mockResolvedValue({ runId: "new", status: "completed" });
  api.autoScorePromptPackTest.mockResolvedValue({ score });
  api.autoScorePromptPackBatch.mockResolvedValue({ items: [{}], skipped: 0 });
  api.scorePromptPackTest.mockResolvedValue({});
  api.resetPromptPack.mockResolvedValue({ deletedRuns: 6, deletedScores: 3 });
  api.createPromptRetuneCampaign.mockResolvedValue(campaign);
}
