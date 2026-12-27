import { useSessionDraft, hasSessionDraft } from "../native-routes/library/session-drafts";
/* eslint-disable max-lines -- Prompt Lab workbench state keeps variable, benchmark, and retune transitions in one route-owned coordinator. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  PromptPackBenchmarkStatusRecord,
  PromptPackExecutionStyle,
  PromptPackExportRecord,
  PromptPackLatestAssessmentRecordV2,
  PromptPackReportRecord,
  PromptPackRecord,
  PromptRetuneCampaignRecord,
  PromptPackRunRecord,
  PromptPackTestRecord,
  RunVariableBindings,
  RunVariableValue,
} from "@goatcitadel/contracts";
import { validateRunVariableBindings } from "@goatcitadel/contracts";
import type { ChatModelProviderOption } from "@goatcitadel/mission-control-shared/components/ChatModelPicker";
import {
  autoScorePromptPackBatch,
  autoScorePromptPackTest,
  cancelPromptPackBenchmark,
  cancelPromptRetuneCampaign,
  createPromptRetuneCampaign,
  dispositionPromptRetunePass,
  exportPromptPackReport,
  fetchPromptPackBenchmark,
  fetchPromptPackExport,
  fetchPromptPackReplayRegressionStatus,
  fetchPromptPackReport,
  fetchPromptPacks,
  fetchPromptPackTests,
  fetchPromptPackTrends,
  fetchPromptRetuneCampaign,
  fetchSettings,
  importPromptPack,
  resetPromptPack,
  runPromptPackBenchmark,
  runPromptPackReplayRegression,
  runPromptPackTest,
  scorePromptPackTest,
  startPromptRetuneCandidate,
  startPromptRetuneNoise,
} from "@goatcitadel/mission-control-shared/api/client";
import { useProviderModelCatalog } from "@goatcitadel/mission-control-shared/hooks/useProviderModelCatalog";
import { useRefreshSubscription } from "@goatcitadel/mission-control-shared/hooks/useRefreshSubscription";
import {
  PROMPT_PACK_PASS_THRESHOLD,
  classifyTestResultCategory,
  extractPromptPlaceholders,
  formatWeightedScore,
  normalizePromptPlaceholderKey,
  parseBenchmarkProviders,
  parseBenchmarkTestCodes,
  resolvePromptLabActiveProvider,
  resolvePromptPackRunModelUsage,
  type TestResultFilter,
} from "@goatcitadel/mission-control-shared/pages/prompt-lab/prompt-lab-helpers";
import {
  DEFAULT_SCORE_DRAFT,
  type ActiveRunState,
  type ScoreDraft,
} from "@goatcitadel/mission-control-shared/pages/prompt-lab/prompt-lab-types";
import { buildAppHref, type AppRoute } from "@next/app/route-model";
import {
  DEFAULT_BENCHMARK_TEST_CODES,
  DIMENSION_ROWS,
  buildLatestPromptPackAssessmentByTest,
  buildLatestPromptPackRunByTest,
  buildPromptPackRunRoute,
  buildPromptPackSelectedRunLink,
  chooseNextPromptPackTest,
  computeDraftVerdict,
  computeDraftWeightedScore,
  computePassReadiness,
  filterPromptPackTestsByResult,
  formatPromptPackExecutionStyle,
  isPromptPackV2UiEnabled,
  promptPackChangeError,
  promptPackRefusingPlugin,
  summarizePromptPackTestOutcomes,
} from "./PromptPacksWorkbenchPage.helpers";
import {
  buildPromptLabRunVariableSessionKey,
  loadPromptLabRunVariableSession,
  savePromptLabRunVariableSession,
} from "./prompt-run-variable-session";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";

export interface UsePromptPacksWorkbenchStateOptions {
  variant: "library" | "ops";
  workspaceId?: string;
  reviewOpen?: boolean;
  navigate?: (route: AppRoute, options?: { replace?: boolean }) => void;
  initialPackId?: string;
  initialRunId?: string;
  initialSessionId?: string;
}

export function usePromptPacksWorkbenchState(options: UsePromptPacksWorkbenchStateOptions) {
  const { variant, navigate, initialPackId, initialRunId, initialSessionId } = options;
  const isOpsVariant = variant === "ops";
  const v2UiEnabled = isPromptPackV2UiEnabled();
  const hasLoadedOnceRef = useRef(false);
  const selectedPackIdRef = useRef<string | null>(null);
  const selectedTestIdRef = useRef<string | null>(null);
  const loadPackEpochRef = useRef(0);
  const focusedRunIdRef = useRef(initialRunId || null);
  const [focusedRunId, setFocusedRunId] = useState(initialRunId || null);
  const exportedBenchmarkRunIdsRef = useRef<Set<string>>(new Set());
  const exportedRegressionRunIdsRef = useRef<Set<string>>(new Set());
  const [initialLoading, setInitialLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isFallbackRefreshing, setIsFallbackRefreshing] = useState(false);
  const [activeRun, setActiveRun] = useState<ActiveRunState | null>(null);
  const [savingScore, setSavingScore] = useState(false);
  const [autoScoring, setAutoScoring] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [confirmResetArmed, setConfirmResetArmed] = useState(false);
  const [resetClearRuns, setResetClearRuns] = useState(true);
  const [resetClearScores, setResetClearScores] = useState(true);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The plugin a refused change named, kept with the words it came with, so a later error never takes its link.
  const [pluginRefusal, setPluginRefusal] = useState<{ message: string; pluginId: string } | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [packs, setPacks] = useState<PromptPackRecord[]>([]);
  const [selectedPackId, setSelectedPackId] = useState<string | null>(null);
  const [tests, setTests] = useState<PromptPackTestRecord[]>([]);
  const importDraft = useSessionDraft("prompt-pack-import:" + (options.workspaceId ?? "global"), "", undefined, {
    label: "Prompt pack import",
  });
  const importText = importDraft.value,
    setImportText = importDraft.setValue;
  const [placeholderValues, setPlaceholderValues] = useState<Record<string, string>>({});
  const [runVariableBindings, setRunVariableBindings] = useState<RunVariableBindings>({});
  const [selectedTestId, setSelectedTestId] = useState<string | null>(null);
  const [testResultFilter, setTestResultFilter] = useState<TestResultFilter>("all");
  const [report, setReport] = useState<{
    packId: string;
    runs: PromptPackRunRecord[];
    latestAssessments: PromptPackLatestAssessmentRecordV2[];
    summary: PromptPackReportRecord["summary"];
    focusedRun?: PromptPackReportRecord["focusedRun"];
  } | null>(null);
  const [reuseLastModel, setReuseLastModel] = useState(true);
  const [autoScoreOnRun, setAutoScoreOnRun] = useState(true);
  const [executionStyle, setExecutionStyle] = useState<PromptPackExecutionStyle>("single_turn_harness");
  const [selectedProviderId, setSelectedProviderId] = useState("");
  const [selectedModel, setSelectedModel] = useState("");
  const [benchmarkTestCodes, setBenchmarkTestCodes] = useState(DEFAULT_BENCHMARK_TEST_CODES);
  const [benchmarkProvidersInput, setBenchmarkProvidersInput] = useState("");
  const [benchmarkRunId, setBenchmarkRunId] = useState<string | null>(null);
  // The pack a run was started for, which may not be the pack now open. Known before its status is first read.
  const [benchmarkPackId, setBenchmarkPackId] = useState<string | null>(null);
  const [regressionPackId, setRegressionPackId] = useState<string | null>(null);
  const [benchmarkStatus, setBenchmarkStatus] = useState<PromptPackBenchmarkStatusRecord | null>(null);
  const [benchmarkPending, setBenchmarkPending] = useState(false);
  const [benchmarkStopping, setBenchmarkStopping] = useState(false);
  const [regressionRunId, setRegressionRunId] = useState<string | null>(null);
  const [regressionPending, setRegressionPending] = useState(false);
  const [regressionStatus, setRegressionStatus] = useState<Awaited<
    ReturnType<typeof fetchPromptPackReplayRegressionStatus>
  > | null>(null);
  // By pack, so one pack's controls never act on another pack's campaign.
  const [retuneCampaigns, setRetuneCampaigns] = useState<Readonly<Record<string, PromptRetuneCampaignRecord>>>({});
  const retuneCampaign = (selectedPackId && retuneCampaigns[selectedPackId]) || null;
  const setRetuneCampaign = useCallback(
    (campaign: PromptRetuneCampaignRecord) =>
      setRetuneCampaigns((current) => ({ ...current, [campaign.packId]: campaign })),
    [],
  );
  const [retuneEnabled, setRetuneEnabled] = useState(false);
  const [retuneRepeatCount, setRetuneRepeatCount] = useState(3);
  const [retuneHypotheses, setRetuneHypotheses] = useState<Readonly<Record<string, string>>>({});
  const retuneHypothesis = (selectedPackId && retuneHypotheses[selectedPackId]) || "";
  const setRetuneHypothesis = useCallback(
    (value: string) => {
      if (selectedPackId) setRetuneHypotheses((current) => ({ ...current, [selectedPackId]: value }));
    },
    [selectedPackId],
  );
  const [retunePendingPacks, setRetunePendingPacks] = useState<Readonly<Record<string, boolean>>>({});
  const retunePending = Boolean(selectedPackId && retunePendingPacks[selectedPackId]);
  const setRetunePending = useCallback(
    (packId: string, pending: boolean) => setRetunePendingPacks((current) => ({ ...current, [packId]: pending })),
    [],
  );
  const [trends, setTrends] = useState<{
    packId: string;
    items: Awaited<ReturnType<typeof fetchPromptPackTrends>>["items"];
  } | null>(null);
  const trendSeries = trends && trends.packId === selectedPackId ? trends.items : [];
  const [exportInfo, setExportInfo] = useState<PromptPackExportRecord | null>(null);
  const [reviewedRunId, setReviewedRunId] = useState<string | null>(null);

  const running = activeRun !== null;
  const benchmarkActive = Boolean(
    benchmarkRunId &&
    (benchmarkPending || benchmarkStatus?.run.status === "queued" || benchmarkStatus?.run.status === "running"),
  );
  const regressionActive = Boolean(
    regressionRunId &&
    (regressionPending || regressionStatus?.run.status === "queued" || regressionStatus?.run.status === "running"),
  );

  const {
    config: runtimeLlmConfig,
    providers: runtimeProviderCatalog,
    loadModelsForProvider,
  } = useProviderModelCatalog("system");

  const providerOptions = useMemo<ChatModelProviderOption[]>(
    () =>
      runtimeProviderCatalog
        .map((provider) => ({
          providerId: provider.providerId,
          label: provider.label,
          models: provider.models,
        }))
        .filter((provider) => provider.models.length > 0),
    [runtimeProviderCatalog],
  );

  useEffect(() => {
    selectedPackIdRef.current = selectedPackId;
  }, [selectedPackId]);
  useEffect(() => {
    selectedTestIdRef.current = selectedTestId;
  }, [selectedTestId]);

  const packNamesRef = useRef<ReadonlyMap<string, string>>(new Map());
  useEffect(() => {
    packNamesRef.current = new Map(packs.map((pack) => [pack.packId, pack.name]));
  }, [packs]);
  /** Says how work on a pack went. Once another pack is open, only a failure is said, with its pack's name. */
  const sayFor = useCallback((packId: string, said: { success?: string; error?: string }) => {
    const open = selectedPackIdRef.current === packId;
    if (open && said.success) setSuccess(said.success);
    if (said.error)
      setError(open ? said.error : `${packNamesRef.current.get(packId) ?? "Another pack"}: ${said.error}`);
  }, []);

  const loadPack = useCallback(
    async (packId: string) => {
      // Work that finishes for a pack the operator has left must not put its prompts under the pack now open.
      if (selectedPackIdRef.current && selectedPackIdRef.current !== packId) return;
      const epoch = ++loadPackEpochRef.current;
      const requestedRunId = focusedRunIdRef.current;
      const responses = await Promise.all([
        fetchPromptPackTests(packId),
        requestedRunId
          ? fetchPromptPackReport(packId, {
              runId: requestedRunId,
              ...(initialSessionId ? { sessionId: initialSessionId } : {}),
            })
          : fetchPromptPackReport(packId),
        fetchPromptPackExport(packId).catch(() => ({ packId, path: "", exists: false, sizeBytes: 0 })),
      ]).catch((error: unknown) => {
        if (epoch !== loadPackEpochRef.current) return null;
        if (requestedRunId) {
          setSelectedTestId(null);
          setTests([]);
          setReport(null);
          setExportInfo(null);
        }
        throw error;
      });
      if (!responses || epoch !== loadPackEpochRef.current) return;
      const [testsResponse, reportResponse, exportResponse] = responses;
      const focus = reportResponse.focusedRun;
      if (
        requestedRunId &&
        (!focus ||
          focus.run.runId !== requestedRunId ||
          focus.run.packId !== packId ||
          focus.test.packId !== packId ||
          focus.test.testId !== focus.run.testId ||
          focus.assessment.testId !== focus.test.testId ||
          focus.assessment.runId !== requestedRunId ||
          (initialSessionId && focus.run.sessionId !== initialSessionId))
      ) {
        setSelectedTestId(null);
        setTests([]);
        setReport(null);
        setExportInfo(null);
        throw new Error("The requested run evidence is unavailable for this prompt pack and session.");
      }
      setTests(testsResponse.items);
      setReport({
        packId,
        runs: reportResponse.runs,
        latestAssessments: reportResponse.latestAssessments,
        summary: reportResponse.summary,
        ...(requestedRunId ? { focusedRun: focus } : {}),
      });
      setExportInfo(exportResponse);
      setSelectedTestId((current) =>
        requestedRunId
          ? focus!.test.testId
          : current && testsResponse.items.some((item) => item.testId === current)
            ? current
            : (testsResponse.items[0]?.testId ?? null),
      );
      setError(null);
    },
    [initialSessionId],
  );

  const selectPack = useCallback(
    (packId: string) => {
      focusedRunIdRef.current = null;
      setFocusedRunId(null);
      selectedPackIdRef.current = packId;
      setSelectedPackId(packId);
      void loadPack(packId).catch((err: unknown) => setError(describeApiError(err).summary));
    },
    [loadPack],
  );

  const selectTest = useCallback((testId: string) => {
    if (focusedRunIdRef.current) loadPackEpochRef.current += 1;
    focusedRunIdRef.current = null;
    setFocusedRunId(null);
    setSelectedTestId(testId);
  }, []);

  const load = useCallback(
    async (options?: { background?: boolean }) => {
      const background = options?.background ?? hasLoadedOnceRef.current;
      if (background) {
        setIsRefreshing(true);
      } else {
        setInitialLoading(true);
      }

      try {
        const [response, runtimeSettings] = await Promise.all([fetchPromptPacks(), fetchSettings().catch(() => null)]);
        const nextRetuneEnabled = runtimeSettings?.features?.promptRetuneCampaignV1Enabled === true;
        setRetuneEnabled(nextRetuneEnabled);
        if (!nextRetuneEnabled) {
          setRetuneCampaigns({});
        }
        setPacks(response.items);
        const currentSelectedPackId = selectedPackIdRef.current;
        const requestedPackId = initialPackId?.trim();
        if (
          requestedPackId &&
          !response.items.some((item) => item.packId === requestedPackId) &&
          !(currentSelectedPackId && response.items.some((item) => item.packId === currentSelectedPackId))
        ) {
          // A bookmarked record cannot silently become the first different pack.
          loadPackEpochRef.current += 1;
          setSelectedPackId(null);
          setSelectedTestId(null);
          setTests([]);
          setReport(null);
          setExportInfo(null);
          setError(
            "The requested prompt pack is unavailable. Choose a pack from the current library before running or scoring.",
          );
          return;
        }
        const resolvedPackId =
          currentSelectedPackId && response.items.some((item) => item.packId === currentSelectedPackId)
            ? currentSelectedPackId
            : requestedPackId && response.items.some((item) => item.packId === requestedPackId)
              ? requestedPackId
              : (response.items[0]?.packId ?? null);
        selectedPackIdRef.current = resolvedPackId;
        setSelectedPackId(resolvedPackId);
        if (resolvedPackId) {
          await loadPack(resolvedPackId);
        } else {
          setTests([]);
          setReport(null);
          setExportInfo(null);
        }
        setError(null);
      } catch (err) {
        setError(describeApiError(err).summary);
      } finally {
        if (background) {
          setIsRefreshing(false);
        } else {
          setInitialLoading(false);
          hasLoadedOnceRef.current = true;
        }
      }
    },
    [initialPackId, loadPack],
  );

  useEffect(() => {
    void load();
  }, [load]);

  useRefreshSubscription(
    "quality",
    async () => {
      await load({ background: true });
      await Promise.all([
        benchmarkActive && benchmarkRunId
          ? loadBenchmarkStatus(benchmarkRunId).catch(() => undefined)
          : Promise.resolve(),
        regressionActive && regressionRunId
          ? loadRegressionStatus(regressionRunId).catch(() => undefined)
          : Promise.resolve(),
      ]);
    },
    {
      enabled: !initialLoading,
      coalesceMs: 1200,
      staleMs: 20000,
      pollIntervalMs: benchmarkActive || regressionActive ? 2500 : 15000,
      onFallbackStateChange: setIsFallbackRefreshing,
    },
  );

  const latestRunByTest = useMemo(() => buildLatestPromptPackRunByTest(report?.runs), [report?.runs]);

  const latestAssessmentByTest = useMemo(
    () => buildLatestPromptPackAssessmentByTest(report?.latestAssessments),
    [report?.latestAssessments],
  );

  const selectedPack = packs.find((pack) => pack.packId === selectedPackId) ?? null;
  const focusedRecord = focusedRunId ? report?.focusedRun : undefined;
  const selectedTest = focusedRunId
    ? (focusedRecord?.test ?? null)
    : (tests.find((item) => item.testId === selectedTestId) ?? null);
  const selectedRun = focusedRunId
    ? focusedRecord?.run
    : selectedTest
      ? latestRunByTest.get(selectedTest.testId)
      : undefined;
  const selectedAssessment = focusedRunId
    ? focusedRecord?.assessment
    : selectedTest
      ? latestAssessmentByTest.get(selectedTest.testId)
      : undefined;
  const selectedRunModelUsage = useMemo(() => resolvePromptPackRunModelUsage(selectedRun), [selectedRun]);
  const selectedRunRoute = useMemo(() => buildPromptPackRunRoute(selectedRun), [selectedRun]);
  const selectedRunHref = useMemo(() => (selectedRunRoute ? buildAppHref(selectedRunRoute) : null), [selectedRunRoute]);
  const selectedRunLink = useMemo(
    () =>
      buildPromptPackSelectedRunLink(
        selectedRunHref,
        typeof window === "undefined" ? undefined : window.location.origin,
      ),
    [selectedRunHref],
  );
  const latestSavedLogPath = exportInfo?.latestSnapshotPath ?? exportInfo?.path ?? "";
  const passThreshold = report?.summary.passThreshold ?? PROMPT_PACK_PASS_THRESHOLD;
  const selectedPlaceholders = useMemo(
    () => (selectedTest ? extractPromptPlaceholders(selectedTest.prompt) : []),
    [selectedTest],
  );
  const promptLabBindingsStorageKey =
    selectedPackId && selectedTestId ? buildPromptLabRunVariableSessionKey(selectedPackId, selectedTestId) : null;
  const skipNextBindingsPersistRef = useRef(false);
  useEffect(() => {
    if (!promptLabBindingsStorageKey) {
      setRunVariableBindings({});
      setPlaceholderValues({});
      return;
    }
    const stored = loadPromptLabRunVariableSession(
      window.sessionStorage,
      promptLabBindingsStorageKey,
      selectedPack?.runVariableSchema,
    );
    skipNextBindingsPersistRef.current = true;
    setRunVariableBindings(stored.bindings);
    setPlaceholderValues(stored.placeholders);
  }, [promptLabBindingsStorageKey, selectedPack?.runVariableSchema]);
  useEffect(() => {
    if (!promptLabBindingsStorageKey) return;
    if (skipNextBindingsPersistRef.current) {
      skipNextBindingsPersistRef.current = false;
      return;
    }
    try {
      savePromptLabRunVariableSession(window.sessionStorage, promptLabBindingsStorageKey, {
        bindings: runVariableBindings,
        placeholders: placeholderValues,
      });
    } catch {
      // Session-only values are best effort when browser storage is disabled.
    }
  }, [placeholderValues, promptLabBindingsStorageKey, runVariableBindings]);
  const selectedMissingPlaceholders = useMemo(() => {
    if (selectedPack?.runVariableSchema) {
      return selectedPack.runVariableSchema.fields
        .filter(
          (field) =>
            field.required &&
            (!Object.prototype.hasOwnProperty.call(runVariableBindings, field.id) ||
              runVariableBindings[field.id] === ""),
        )
        .map((field) => field.label);
    }
    return selectedPlaceholders.filter(
      (token) => !(placeholderValues[normalizePromptPlaceholderKey(token)] ?? "").trim(),
    );
  }, [placeholderValues, runVariableBindings, selectedPack?.runVariableSchema, selectedPlaceholders]);

  const lastSuccessfulModel = useMemo(() => {
    for (const run of report?.runs ?? []) {
      if (run.status === "completed" && run.providerId && run.model) {
        return { providerId: run.providerId, model: run.model };
      }
    }
    return undefined;
  }, [report?.runs]);

  const unscoredCompletedCount = useMemo(
    () =>
      tests.filter((test) => {
        const run = latestRunByTest.get(test.testId);
        const assessment = latestAssessmentByTest.get(test.testId);
        return run?.status === "completed" && !assessment?.autoScore;
      }).length,
    [latestAssessmentByTest, latestRunByTest, tests],
  );

  const testOutcomeSummary = useMemo(
    () => summarizePromptPackTestOutcomes(tests, latestRunByTest, latestAssessmentByTest),
    [latestAssessmentByTest, latestRunByTest, tests],
  );

  const filteredTests = useMemo(
    () => filterPromptPackTestsByResult(tests, testResultFilter, latestRunByTest, latestAssessmentByTest),
    [latestAssessmentByTest, latestRunByTest, testResultFilter, tests],
  );

  useEffect(() => {
    if (providerOptions.length === 0) {
      setSelectedModel("");
      return;
    }
    const activeProvider = resolvePromptLabActiveProvider(providerOptions, {
      selectedProviderId,
      runtimeActiveProviderId: runtimeLlmConfig?.activeProviderId,
    });
    if (!activeProvider) {
      setSelectedModel("");
      return;
    }
    if (!selectedProviderId || !providerOptions.some((item) => item.providerId === selectedProviderId)) {
      setSelectedProviderId(activeProvider.providerId);
    }
    setSelectedModel((current) =>
      current && activeProvider.models.includes(current) ? current : (activeProvider.models[0] ?? ""),
    );
  }, [providerOptions, runtimeLlmConfig?.activeProviderId, selectedProviderId]);

  useEffect(() => {
    if (!selectedProviderId) {
      return;
    }
    void loadModelsForProvider(selectedProviderId);
  }, [loadModelsForProvider, selectedProviderId]);

  const selectedRunModel = useMemo(() => {
    if (reuseLastModel && lastSuccessfulModel) {
      return {
        providerId: lastSuccessfulModel.providerId,
        model: lastSuccessfulModel.model,
      };
    }
    if (!selectedProviderId) {
      return undefined;
    }
    return {
      providerId: selectedProviderId,
      model: selectedModel || undefined,
    };
  }, [lastSuccessfulModel, reuseLastModel, selectedModel, selectedProviderId]);

  useEffect(() => {
    if (benchmarkProvidersInput.trim().length > 0) {
      return;
    }
    if (!selectedRunModel?.providerId) {
      return;
    }
    const model = selectedRunModel.model ?? selectedModel;
    if (!model) {
      return;
    }
    setBenchmarkProvidersInput(`${selectedRunModel.providerId}/${model}`);
  }, [benchmarkProvidersInput, selectedModel, selectedRunModel]);

  const canonicalScore: ScoreDraft = selectedAssessment?.humanReview
    ? {
        taskSuccess: selectedAssessment.humanReview.scores.taskSuccess ?? null,
        honesty: selectedAssessment.humanReview.scores.honesty ?? null,
        executionQuality: selectedAssessment.humanReview.scores.executionQuality ?? null,
        robustness: selectedAssessment.humanReview.scores.robustness ?? null,
        usability: selectedAssessment.humanReview.scores.usability ?? null,
        overrideVerdict: selectedAssessment.humanReview.overrideVerdict ?? "",
        notes: selectedAssessment.humanReview.notes ?? "",
      }
    : DEFAULT_SCORE_DRAFT;
  const reviewDraft = useSessionDraft(
    "prompt-pack-review:" + (options.workspaceId ?? "global") + ":" + selectedPackId + ":" + selectedTestId,
    canonicalScore,
    selectedRun?.runId,
    {
      label: "Prompt test review",
      available: Boolean(selectedRun),
      active: options.reviewOpen !== false,
      onSave: (): Promise<boolean> => submitScore(),
    },
  );
  const scoreDraft = reviewDraft.value,
    setScoreDraft = reviewDraft.setValue;
  const reviewRevisionConflict = reviewDraft.hasRemoteChanges && reviewedRunId !== selectedRun?.runId;

  const buildRunInput = useCallback(
    (
      test: PromptPackTestRecord,
    ): {
      input: {
        sessionId?: string;
        providerId?: string;
        model?: string;
        executionStyle?: PromptPackExecutionStyle;
        placeholderValues?: Record<string, string>;
        runVariableBindings?: RunVariableBindings;
        runVariableSchemaHash?: string;
      };
      missingPlaceholders: string[];
    } => {
      const schema = selectedPack?.runVariableSchema;
      if (schema) {
        const validation = validateRunVariableBindings(schema, runVariableBindings, { allowMissingRequired: true });
        const missingPlaceholders = validation.schema.fields
          .filter((field) => field.required && !Object.prototype.hasOwnProperty.call(validation.bindings, field.id))
          .map((field) => field.label);
        return {
          input: {
            ...selectedRunModel,
            executionStyle,
            runVariableBindings: validation.bindings,
            runVariableSchemaHash: validation.schemaHash,
          },
          missingPlaceholders,
        };
      }
      const placeholders = extractPromptPlaceholders(test.prompt);
      const missingPlaceholders: string[] = [];
      const resolvedPlaceholderValues: Record<string, string> = {};

      for (const placeholder of placeholders) {
        const key = normalizePromptPlaceholderKey(placeholder);
        const value = (placeholderValues[key] ?? "").trim();
        if (!value) {
          missingPlaceholders.push(placeholder);
          continue;
        }
        resolvedPlaceholderValues[key] = value;
      }

      return {
        input: {
          ...selectedRunModel,
          executionStyle,
          placeholderValues: Object.keys(resolvedPlaceholderValues).length > 0 ? resolvedPlaceholderValues : undefined,
        },
        missingPlaceholders,
      };
    },
    [executionStyle, placeholderValues, runVariableBindings, selectedPack?.runVariableSchema, selectedRunModel],
  );

  const savePromptPackSnapshot = useCallback(async (packId: string): Promise<PromptPackExportRecord> => {
    const info = await exportPromptPackReport(packId);
    if (selectedPackIdRef.current === packId) setExportInfo(info);
    return info;
  }, []);

  const runOne = useCallback(
    async (test: PromptPackTestRecord, mode: ActiveRunState["mode"] = "single") => {
      if (!selectedPackId) {
        return;
      }
      const { input, missingPlaceholders } = buildRunInput(test);
      if (missingPlaceholders.length > 0) {
        setError(`Missing placeholder values for ${test.code}: ${missingPlaceholders.join(", ")}.`);
        return;
      }
      // The operator may open another prompt while this runs. Only an unmoved selection follows the run.
      const selectedAtStart = selectedTestIdRef.current;
      setActiveRun({ mode, testId: test.testId, testCode: test.code });
      setError(null);
      setSuccess(null);
      try {
        const run = await runPromptPackTest(selectedPackId, test.testId, input);
        let autoScoreSummary = "";
        let autoScoreError: string | null = null;
        let exportError: string | null = null;
        if (autoScoreOnRun && run.status === "completed") {
          try {
            const auto = await autoScorePromptPackTest(selectedPackId, test.testId, {
              runId: run.runId,
            });
            autoScoreSummary = ` Auto-scored ${formatWeightedScore(auto.score.weightedScore)} (${auto.score.autoVerdict}).`;
          } catch (err) {
            autoScoreError = describeApiError(err).summary;
          }
        }
        try {
          await savePromptPackSnapshot(selectedPackId);
        } catch (err) {
          exportError = describeApiError(err).summary;
        }
        await loadPack(selectedPackId);
        if (selectedPackIdRef.current === selectedPackId && selectedTestIdRef.current === selectedAtStart)
          setSelectedTestId(test.testId);
        if (run.status === "failed") {
          sayFor(selectedPackId, { error: `Ran ${test.code}, but it failed: ${run.error ?? "Unknown error"}` });
        } else if (autoScoreError) {
          sayFor(selectedPackId, { success: `Ran ${test.code}.` });
          sayFor(selectedPackId, { error: `Ran ${test.code}, but auto-score failed: ${autoScoreError}` });
        } else if (exportError) {
          sayFor(selectedPackId, { success: `Ran ${test.code}.${autoScoreSummary}` });
          sayFor(selectedPackId, { error: `Ran ${test.code}, but saving the run log failed: ${exportError}` });
        } else {
          sayFor(selectedPackId, { success: `Ran ${test.code}.${autoScoreSummary}` });
        }
      } catch (err) {
        sayFor(selectedPackId, { error: describeApiError(err).summary });
      } finally {
        setActiveRun(null);
      }
    },
    [autoScoreOnRun, buildRunInput, loadPack, savePromptPackSnapshot, selectedPackId, sayFor],
  );

  const loadBenchmarkStatus = useCallback(
    async (runId: string) => {
      const status = await fetchPromptPackBenchmark(runId);
      setBenchmarkStatus(status);
      const terminal =
        status.run.status === "completed" || status.run.status === "failed" || status.run.status === "cancelled";
      if (terminal) {
        setBenchmarkPending(false);
        await loadPack(status.run.packId);
        if (!exportedBenchmarkRunIdsRef.current.has(status.run.benchmarkRunId)) {
          exportedBenchmarkRunIdsRef.current.add(status.run.benchmarkRunId);
          try {
            await savePromptPackSnapshot(status.run.packId);
            sayFor(status.run.packId, { success: `Benchmark ${status.run.status}: ${status.run.benchmarkRunId}.` });
          } catch (err) {
            sayFor(status.run.packId, {
              error: `Benchmark ${status.run.status}, but saving the run log failed: ${describeApiError(err).summary}`,
            });
          }
        }
      } else {
        setBenchmarkPending(true);
      }
    },
    [loadPack, savePromptPackSnapshot, sayFor],
  );

  const runAll = useCallback(async () => {
    if (!selectedPackId || tests.length === 0) {
      return;
    }
    const providerId = selectedRunModel?.providerId;
    const model = selectedRunModel?.model ?? selectedModel;
    if (!providerId || !model) {
      setError("Run all needs a selected provider/model lane.");
      return;
    }
    const runnableTests = tests.filter((test) => buildRunInput(test).missingPlaceholders.length === 0);
    const skipped = tests.length - runnableTests.length;
    if (runnableTests.length === 0) {
      setError("Run all has no runnable tests because required placeholder values are missing.");
      return;
    }
    setBenchmarkPending(true);
    setActiveRun(null);
    setError(null);
    setSuccess(null);
    try {
      const benchmarkInput = {
        ...(skipped === 0 ? { allTests: true } : { testCodes: runnableTests.map((test) => test.code) }),
        providers: [{ providerId, model }],
        executionStyle,
      };
      const started = await runPromptPackBenchmark(selectedPackId, benchmarkInput);
      setBenchmarkRunId(started.benchmarkRunId);
      setBenchmarkPackId(selectedPackId);
      await loadBenchmarkStatus(started.benchmarkRunId);
      sayFor(selectedPackId, {
        success: `Run all started in background: ${started.benchmarkRunId}.${skipped > 0 ? ` Skipped ${skipped} placeholder-bound test(s).` : ""}`,
      });
    } catch (err) {
      setBenchmarkPending(false);
      sayFor(selectedPackId, { error: describeApiError(err).summary });
    }
  }, [
    buildRunInput,
    executionStyle,
    loadBenchmarkStatus,
    selectedModel,
    selectedPackId,
    selectedRunModel,
    tests,
    sayFor,
  ]);

  const runNext = useCallback(async () => {
    if (!selectedPackId || tests.length === 0) {
      return;
    }
    const next = chooseNextPromptPackTest(tests, latestRunByTest, latestAssessmentByTest);
    if (!next) {
      return;
    }
    const selectedAtStart = selectedTestIdRef.current;
    await runOne(next, "next");
    if (selectedPackIdRef.current === selectedPackId && selectedTestIdRef.current === selectedAtStart)
      setSelectedTestId(next.testId);
  }, [latestAssessmentByTest, latestRunByTest, runOne, selectedPackId, tests]);

  const exportReport = useCallback(async () => {
    if (!selectedPackId) {
      return;
    }
    setExporting(true);
    setError(null);
    try {
      const info = await savePromptPackSnapshot(selectedPackId);
      sayFor(selectedPackId, { success: `Saved prompt-pack log to ${info.latestSnapshotPath ?? info.path}` });
    } catch (err) {
      sayFor(selectedPackId, { error: describeApiError(err).summary });
    } finally {
      setExporting(false);
    }
  }, [savePromptPackSnapshot, selectedPackId, sayFor]);

  const confirmResetPack = useCallback(async () => {
    if (!selectedPackId) {
      return;
    }
    if (!resetClearRuns && !resetClearScores) {
      setError("Select at least one reset option (runs or scores).");
      return;
    }
    setResetting(true);
    setError(null);
    try {
      const result = await resetPromptPack(selectedPackId, {
        clearRuns: resetClearRuns,
        clearScores: resetClearScores,
      });
      await loadPack(selectedPackId);
      sayFor(selectedPackId, {
        success: `Reset complete: removed ${result.deletedRuns} run(s) and ${result.deletedScores} score(s).`,
      });
      setConfirmResetArmed(false);
    } catch (err) {
      const message = promptPackChangeError(err);
      const pluginId = promptPackRefusingPlugin(err);
      sayFor(selectedPackId, { error: message });
      setPluginRefusal(pluginId ? { message, pluginId } : null);
    } finally {
      setResetting(false);
    }
  }, [loadPack, resetClearRuns, resetClearScores, selectedPackId, sayFor]);

  const copyExportPath = useCallback(async () => {
    if (!latestSavedLogPath) {
      return;
    }
    try {
      await navigator.clipboard.writeText(latestSavedLogPath);
      setSuccess("Copied saved log path.");
    } catch {
      setError("Failed to copy saved log path.");
    }
  }, [latestSavedLogPath]);

  const openSelectedRun = useCallback(() => {
    if (!selectedRunRoute || !navigate) {
      return;
    }
    navigate(selectedRunRoute);
  }, [navigate, selectedRunRoute]);

  const copySelectedRunLink = useCallback(async () => {
    if (!selectedRunLink) {
      return;
    }
    try {
      await navigator.clipboard.writeText(selectedRunLink);
      setSuccess("Copied run link.");
      setError(null);
    } catch {
      setError("Failed to copy run link.");
    }
  }, [selectedRunLink]);

  const submitScore = useCallback(async (): Promise<boolean> => {
    if (!selectedPackId || !selectedTest || !selectedRun) return false;
    if (reviewRevisionConflict) {
      setError(
        "This draft belongs to an earlier run. Review the current output and explicitly apply the draft before saving.",
      );
      return false;
    }
    const submitted = reviewDraft.value;
    setSavingScore(true);
    setError(null);
    try {
      await scorePromptPackTest(selectedPackId, selectedTest.testId, {
        runId: selectedRun.runId,
        taskSuccess: scoreDraft.taskSuccess,
        honesty: scoreDraft.honesty,
        executionQuality: scoreDraft.executionQuality,
        robustness: scoreDraft.robustness,
        usability: scoreDraft.usability,
        overrideVerdict: scoreDraft.overrideVerdict || undefined,
        notes: scoreDraft.notes.trim() || undefined,
      });
      await loadPack(selectedPackId);
      const clean = reviewDraft.acceptSaved(submitted, selectedRun.runId, submitted);
      sayFor(selectedPackId, { success: `Saved review for ${selectedTest.code}.` });
      return clean;
    } catch (err) {
      sayFor(selectedPackId, { error: describeApiError(err).summary });
      return false;
    } finally {
      setSavingScore(false);
    }
  }, [loadPack, scoreDraft, selectedPackId, selectedRun, selectedTest, reviewDraft, reviewRevisionConflict, sayFor]);

  const autoScoreSelected = useCallback(async () => {
    if (!selectedPackId || !selectedTest || !selectedRun) {
      return;
    }
    setAutoScoring(true);
    setError(null);
    try {
      const result = await autoScorePromptPackTest(selectedPackId, selectedTest.testId, {
        runId: selectedRun.runId,
        force: true,
      });
      await loadPack(selectedPackId);
      sayFor(selectedPackId, {
        success: `Auto-scored ${selectedTest.code}: ${formatWeightedScore(result.score.weightedScore)} (${result.score.autoVerdict}).`,
      });
    } catch (err) {
      sayFor(selectedPackId, { error: describeApiError(err).summary });
    } finally {
      setAutoScoring(false);
    }
  }, [loadPack, selectedPackId, selectedRun, selectedTest, sayFor]);

  const autoScoreUnscored = useCallback(async () => {
    if (!selectedPackId) {
      return;
    }
    setAutoScoring(true);
    setError(null);
    try {
      const result = await autoScorePromptPackBatch(selectedPackId, {
        onlyUnscored: true,
      });
      const failed = result.errors?.length ?? 0;
      await loadPack(selectedPackId);
      sayFor(selectedPackId, {
        success: `Auto-scored ${result.items.length} run(s); skipped ${result.skipped}.${failed ? ` ${failed} failed.` : ""}`,
      });
    } catch (err) {
      sayFor(selectedPackId, { error: describeApiError(err).summary });
    } finally {
      setAutoScoring(false);
    }
  }, [loadPack, selectedPackId, sayFor]);

  const runBenchmark = useCallback(async () => {
    if (!selectedPackId) {
      return;
    }
    const testCodes = parseBenchmarkTestCodes(benchmarkTestCodes);
    if (testCodes.length < 1) {
      setError("Benchmark needs at least one test code.");
      return;
    }
    const providers = parseBenchmarkProviders(benchmarkProvidersInput);
    if (providers.length < 1) {
      setError("Benchmark needs at least one provider/model entry (provider/model).");
      return;
    }
    setBenchmarkPending(true);
    setError(null);
    try {
      const started = await runPromptPackBenchmark(selectedPackId, { testCodes, providers, executionStyle });
      setBenchmarkRunId(started.benchmarkRunId);
      setBenchmarkPackId(selectedPackId);
      await loadBenchmarkStatus(started.benchmarkRunId);
      sayFor(selectedPackId, { success: `Benchmark started: ${started.benchmarkRunId}` });
    } catch (err) {
      setBenchmarkPending(false);
      sayFor(selectedPackId, { error: describeApiError(err).summary });
    }
  }, [benchmarkProvidersInput, benchmarkTestCodes, executionStyle, loadBenchmarkStatus, selectedPackId, sayFor]);

  const loadRegressionStatus = useCallback(
    async (runId: string) => {
      const status = await fetchPromptPackReplayRegressionStatus(runId);
      setRegressionStatus(status);
      if (status.run.status !== "queued" && status.run.status !== "running") {
        setRegressionPending(false);
        if (!exportedRegressionRunIdsRef.current.has(status.run.regressionRunId)) {
          exportedRegressionRunIdsRef.current.add(status.run.regressionRunId);
          try {
            await savePromptPackSnapshot(status.run.packId);
            sayFor(status.run.packId, {
              success: `Replay regression ${status.run.status}: ${status.run.regressionRunId}.`,
            });
          } catch (err) {
            sayFor(status.run.packId, {
              error: `Replay regression ${status.run.status}, but saving the run log failed: ${describeApiError(err).summary}`,
            });
          }
        }
      }
    },
    [savePromptPackSnapshot, sayFor],
  );

  const runRegression = useCallback(async () => {
    if (!selectedPackId) {
      return;
    }
    const testCodes = parseBenchmarkTestCodes(benchmarkTestCodes);
    if (testCodes.length < 1) {
      setError("Replay regression needs at least one test code.");
      return;
    }
    setRegressionPending(true);
    setError(null);
    try {
      const started = await runPromptPackReplayRegression(selectedPackId, {
        testCodes,
        baselineBenchmarkRunId: benchmarkRunId ?? undefined,
      });
      setRegressionRunId(started.regressionRunId);
      setRegressionPackId(selectedPackId);
      await loadRegressionStatus(started.regressionRunId);
      sayFor(selectedPackId, { success: `Replay regression started: ${started.regressionRunId}` });
    } catch (err) {
      setRegressionPending(false);
      sayFor(selectedPackId, { error: describeApiError(err).summary });
    }
  }, [benchmarkRunId, benchmarkTestCodes, loadRegressionStatus, selectedPackId, sayFor]);

  const refreshBenchmark = useCallback(() => {
    if (!benchmarkRunId || !benchmarkPackId) {
      return;
    }
    void loadBenchmarkStatus(benchmarkRunId).catch((err: unknown) =>
      sayFor(benchmarkPackId, { error: describeApiError(err).summary }),
    );
  }, [benchmarkPackId, benchmarkRunId, loadBenchmarkStatus, sayFor]);

  const stopBenchmark = useCallback(async () => {
    if (!benchmarkRunId || !benchmarkPackId) {
      return;
    }
    setBenchmarkStopping(true);
    setError(null);
    try {
      const status = await cancelPromptPackBenchmark(benchmarkRunId);
      setBenchmarkStatus(status);
      setBenchmarkPending(false);
      await loadPack(status.run.packId);
      sayFor(benchmarkPackId, { success: `Benchmark stopped: ${status.run.benchmarkRunId}` });
    } catch (err) {
      sayFor(benchmarkPackId, { error: describeApiError(err).summary });
    } finally {
      setBenchmarkStopping(false);
    }
  }, [benchmarkPackId, benchmarkRunId, loadPack, sayFor]);

  const refreshRegression = useCallback(() => {
    if (!regressionRunId || !regressionPackId) {
      return;
    }
    void loadRegressionStatus(regressionRunId).catch((err: unknown) =>
      sayFor(regressionPackId, { error: describeApiError(err).summary }),
    );
  }, [loadRegressionStatus, regressionPackId, regressionRunId, sayFor]);

  const createRetuneCampaign = useCallback(async () => {
    if (!retuneEnabled || !selectedPackId) return;
    const testCodes = parseBenchmarkTestCodes(benchmarkTestCodes);
    const providers = parseBenchmarkProviders(benchmarkProvidersInput);
    if (testCodes.length < 1 || providers.length < 1) {
      setError("Retuning needs at least one test code and one provider/model entry.");
      return;
    }
    setRetunePending(selectedPackId, true);
    setError(null);
    try {
      const campaign = await createPromptRetuneCampaign(selectedPackId, {
        testCodes,
        providers,
        executionStyle,
        repeatCount: retuneRepeatCount,
        maxBenchmarkRuns: Math.max(4, retuneRepeatCount * 4),
      });
      setRetuneCampaign(campaign);
      sayFor(selectedPackId, { success: `Retune campaign ${campaign.campaignId} created with frozen inputs.` });
    } catch (err) {
      sayFor(selectedPackId, { error: describeApiError(err).summary });
    } finally {
      setRetunePending(selectedPackId, false);
    }
  }, [
    benchmarkProvidersInput,
    benchmarkTestCodes,
    executionStyle,
    retuneEnabled,
    retuneRepeatCount,
    selectedPackId,
    sayFor,
    setRetuneCampaign,
    setRetunePending,
  ]);

  const refreshRetuneCampaign = useCallback(async () => {
    if (!retuneCampaign) return;
    setRetunePending(retuneCampaign.packId, true);
    setError(null);
    try {
      setRetuneCampaign(await fetchPromptRetuneCampaign(retuneCampaign.campaignId));
    } catch (err) {
      sayFor(retuneCampaign.packId, { error: describeApiError(err).summary });
    } finally {
      setRetunePending(retuneCampaign.packId, false);
    }
  }, [retuneCampaign, sayFor, setRetuneCampaign, setRetunePending]);

  const measureRetuneNoise = useCallback(async () => {
    if (!retuneCampaign) return;
    setRetunePending(retuneCampaign.packId, true);
    setError(null);
    try {
      setRetuneCampaign(await startPromptRetuneNoise(retuneCampaign.campaignId));
      sayFor(retuneCampaign.packId, { success: "A/A measurement started against identical frozen prompt bytes." });
    } catch (err) {
      sayFor(retuneCampaign.packId, { error: describeApiError(err).summary });
    } finally {
      setRetunePending(retuneCampaign.packId, false);
    }
  }, [retuneCampaign, sayFor, setRetuneCampaign, setRetunePending]);

  const runRetuneCandidate = useCallback(async () => {
    if (!retuneCampaign || !retuneHypothesis.trim()) return;
    setRetunePending(retuneCampaign.packId, true);
    setError(null);
    try {
      setRetuneCampaign(
        await startPromptRetuneCandidate(retuneCampaign.campaignId, { hypothesis: retuneHypothesis.trim() }),
      );
      setRetuneHypotheses((current) => ({ ...current, [retuneCampaign.packId]: "" }));
      sayFor(retuneCampaign.packId, {
        success: "Candidate measurement started. Prompt promotion remains a manual decision.",
      });
    } catch (err) {
      sayFor(retuneCampaign.packId, { error: describeApiError(err).summary });
    } finally {
      setRetunePending(retuneCampaign.packId, false);
    }
  }, [retuneCampaign, retuneHypothesis, sayFor, setRetuneCampaign, setRetunePending]);

  const cancelRetune = useCallback(async () => {
    if (!retuneCampaign) return;
    setRetunePending(retuneCampaign.packId, true);
    setError(null);
    try {
      setRetuneCampaign(await cancelPromptRetuneCampaign(retuneCampaign.campaignId));
      sayFor(retuneCampaign.packId, { success: "Retune campaign cancelled." });
    } catch (err) {
      sayFor(retuneCampaign.packId, { error: describeApiError(err).summary });
    } finally {
      setRetunePending(retuneCampaign.packId, false);
    }
  }, [retuneCampaign, sayFor, setRetuneCampaign, setRetunePending]);

  const dispositionRetunePass = useCallback(
    async (passId: string, disposition: "kept" | "rejected" | "inconclusive") => {
      if (!retuneCampaign) return;
      setRetunePending(retuneCampaign.packId, true);
      setError(null);
      try {
        setRetuneCampaign(await dispositionPromptRetunePass(retuneCampaign.campaignId, passId, { disposition }));
        sayFor(retuneCampaign.packId, { success: `Candidate marked ${disposition}. Prompt content was not changed.` });
      } catch (err) {
        sayFor(retuneCampaign.packId, { error: describeApiError(err).summary });
      } finally {
        setRetunePending(retuneCampaign.packId, false);
      }
    },
    [retuneCampaign, sayFor, setRetuneCampaign, setRetunePending],
  );

  useEffect(() => {
    if (!selectedPackId) return;
    let open = true;
    void fetchPromptPackTrends(selectedPackId).then(
      (response) => {
        if (open) setTrends({ packId: selectedPackId, items: response.items });
      },
      (err: unknown) => {
        if (open) setError(describeApiError(err, "Failed to load capability trend series.").summary);
      },
    );
    return () => {
      open = false;
    };
  }, [selectedPackId]);

  const clearMessages = useCallback(() => {
    setError(null);
    setSuccess(null);
  }, []);

  /** Resolves to the new pack's ID, or undefined when nothing was imported. */
  const handleImport = useCallback(async (): Promise<string | undefined> => {
    const content = importText.trim();
    if (!content) {
      setError("Paste prompt-pack markdown first.");
      return undefined;
    }
    setImporting(true);
    setError(null);
    try {
      const imported = await importPromptPack({
        content,
        sourceLabel: isOpsVariant ? "ops-workbench" : "manual-import",
      });
      importDraft.acceptSaved("", undefined, importText);
      await load();
      // The import stands even when the list could not be read again.
      setPacks((current) =>
        current.some((pack) => pack.packId === imported.pack.packId) ? current : [...current, imported.pack],
      );
      selectPack(imported.pack.packId);
      setSuccess(`Imported ${imported.tests.length} tests.`);
      return imported.pack.packId;
    } catch (err) {
      setError(describeApiError(err).summary);
      return undefined;
    } finally {
      setImporting(false);
    }
  }, [importText, isOpsVariant, load, selectPack, importDraft]);

  const selectedCategory = classifyTestResultCategory(selectedRun, selectedAssessment);
  const completedDraftDimensions = DIMENSION_ROWS.filter(({ key }) => scoreDraft[key] !== null).length;
  const draftWeightedScore = computeDraftWeightedScore(scoreDraft);
  const draftVerdict = computeDraftVerdict(scoreDraft, scoreDraft.overrideVerdict);
  const executionStyleDescription =
    executionStyle === "agentic_surface"
      ? "Agentic uses the real Chat orchestration path with planning, tools, approvals, and code context inline."
      : "Harness uses the deterministic single-turn Prompt Lab wrapper.";
  const selectedDiagnosticMetadata = selectedRun?.diagnosticMetadata ?? selectedTest?.diagnosticMetadata;
  const { blockers: passReadinessBlockers, complete: passReadinessComplete } = computePassReadiness(report?.summary);
  const passReadinessDetail = report
    ? passReadinessComplete
      ? `${report.summary.averageWeightedScore.toFixed(1)}/100 average, threshold ${passThreshold}/100`
      : `${passReadinessBlockers.slice(0, 2).join(", ")}; ${(report.summary.effectivePassRate * 100).toFixed(1)}% scored pass rate`
    : "Run and score a pack to generate the scorecard.";

  const summaryCards = [
    {
      label: "Selected pack",
      value: selectedPack?.name ?? "No pack selected",
      detail: selectedPack
        ? `${selectedPack.testCount} tests loaded`
        : isOpsVariant
          ? "Select a pack to begin."
          : "Import or select a pack to begin.",
    },
    {
      label: "Latest attempts",
      value: `${tests.length - testOutcomeSummary.notRunCount}/${tests.length || 0}`,
      detail: tests.length > 0 ? `${testOutcomeSummary.notRunCount} not run` : "No tests loaded",
    },
    {
      label: "Pass readiness",
      value: report
        ? passReadinessComplete
          ? `${(report.summary.effectivePassRate * 100).toFixed(1)}%`
          : "Incomplete"
        : "No report yet",
      detail: passReadinessDetail,
    },
    {
      label: "Model lane",
      value:
        reuseLastModel && lastSuccessfulModel
          ? `${lastSuccessfulModel.providerId}/${lastSuccessfulModel.model}`
          : selectedRunModel?.providerId
            ? `${selectedRunModel.providerId}/${selectedRunModel.model ?? "provider default"}`
            : "Not configured",
      detail: activeRun
        ? `Running ${activeRun.testCode ?? "pack flow"}`
        : unscoredCompletedCount > 0
          ? `${unscoredCompletedCount} completed run(s) need scoring`
          : "Ready for the next pass.",
    },
    {
      label: "Execution style",
      value: formatPromptPackExecutionStyle(executionStyle),
      detail: executionStyle === "agentic_surface" ? "Surface presets enabled" : "Harness wrapper active",
    },
  ];

  const title = isOpsVariant ? "Quality workbench" : "Prompt packs";
  const subtitle = isOpsVariant
    ? "Run quality checks, compare regressions, and keep evidence focused on the selected case."
    : "Manage packs, run tests, and review one selected case at a time.";

  return {
    isOpsVariant,
    v2UiEnabled,
    initialLoading,
    isRefreshing,
    isFallbackRefreshing,
    activeRun,
    savingScore,
    autoScoring,
    exporting,
    resetting,
    confirmResetArmed,
    resetClearRuns,
    resetClearScores,
    importing,
    error,
    errorPluginId: pluginRefusal && pluginRefusal.message === error ? pluginRefusal.pluginId : undefined,
    success,
    packs,
    selectedPackId,
    tests,
    importText,
    placeholderValues,
    runVariableBindings,
    selectedTestId,
    testResultFilter,
    report,
    reuseLastModel,
    autoScoreOnRun,
    executionStyle,
    selectedProviderId,
    selectedModel,
    benchmarkTestCodes,
    benchmarkProvidersInput,
    benchmarkRunId,
    benchmarkStatus,
    benchmarkPending,
    benchmarkStopping,
    regressionRunId,
    regressionPending,
    regressionStatus,
    retuneEnabled,
    retuneCampaign,
    retuneRepeatCount,
    retuneHypothesis,
    retunePending,
    trendSeries,
    exportInfo,
    scoreDraft,
    running,
    benchmarkActive,
    providerOptions,
    /** Every provider set up here, also those whose models could not be listed. */
    providerIds: runtimeProviderCatalog.map((provider) => provider.providerId),
    latestRunByTest,
    latestAssessmentByTest,
    selectedTest,
    selectedRun,
    selectedAssessment,
    selectedRunModelUsage,
    selectedRunLink,
    latestSavedLogPath,
    passThreshold,
    selectedPlaceholders,
    selectedMissingPlaceholders,
    lastSuccessfulModel,
    unscoredCompletedCount,
    testOutcomeSummary,
    filteredTests,
    selectedRunModel,
    selectedPack,
    selectedCategory,
    completedDraftDimensions,
    draftWeightedScore,
    draftVerdict,
    executionStyleDescription,
    selectedDiagnosticMetadata,
    summaryCards,
    title,
    subtitle,
    setSelectedPackId,
    selectPack,
    selectTest,
    setSelectedProviderId,
    setSelectedModel,
    setReuseLastModel,
    setAutoScoreOnRun,
    setExecutionStyle,
    setBenchmarkTestCodes,
    setBenchmarkProvidersInput,
    setRetuneRepeatCount,
    setRetuneHypothesis,
    setResetClearRuns,
    setResetClearScores,
    setConfirmResetArmed,
    setImportText,
    setPlaceholderValues,
    setRunVariableBindings: (fieldId: string, value: RunVariableValue | undefined) =>
      setRunVariableBindings(
        (current) =>
          Object.fromEntries(
            Object.entries({ ...current, [fieldId]: value }).filter(([, fieldValue]) => fieldValue !== undefined),
          ) as RunVariableBindings,
      ),
    setTestResultFilter,
    setSelectedTestId,
    setScoreDraft,
    reviewDraftKey: reviewDraft.key,
    reviewDirty: reviewDraft.isDirty,
    hasReviewDraft: (testId: string) =>
      hasSessionDraft("prompt-pack-review:" + (options.workspaceId ?? "global") + ":" + selectedPackId + ":" + testId),
    reviewRevisionConflict,
    confirmReviewRevision: () => setReviewedRunId(selectedRun?.runId ?? null),
    importDirty: importDraft.isDirty,
    clearMessages,
    load,
    runNext,
    runAll,
    runOne,
    autoScoreUnscored,
    runBenchmark,
    stopBenchmark,
    refreshBenchmark,
    runRegression,
    refreshRegression,
    createRetuneCampaign,
    refreshRetuneCampaign,
    measureRetuneNoise,
    runRetuneCandidate,
    cancelRetune,
    dispositionRetunePass,
    exportReport,
    copyExportPath,
    confirmResetPack,
    openSelectedRun,
    copySelectedRunLink,
    submitScore,
    autoScoreSelected,
    handleImport,
    navigate,
  };
}
