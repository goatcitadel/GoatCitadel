import {
  loadPromptPackReportFocus,
  loadPromptPackFocusedAssessmentEvidence,
} from "./prompt-pack/focused-report-readers.js";
/* eslint-disable max-lines */
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { logger } from "@goatcitadel/gateway-core";
import { buildSecurityQualityGateRecord, buildSecurityRedTeamEvalPack } from "./prompt-pack/security-eval.js";

import type {
  PromptPackBuiltinImportInput,
  PromptPackBuiltinImportReceipt,
  CapabilityTrendSeries,
  ChatMemoryMode,
  ChatMode,
  ChatSessionPrefsPatch,
  ChatThinkingLevel,
  ChatWebMode,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ModelUsageAttributionContext,
  ChatCitationRecord,
  ChatSendMessageRequest,
  ChatSendMessageResponse,
  ChatSessionCreateInput,
  ChatSessionRecord,
  ChatToolRunRecord,
  ChatTurnTraceRecord,
  PromptPackAutoScoreBatchResult,
  PromptPackAutoScoreResult,
  PromptPackAutoScoreRecord,
  PromptPackBenchmarkItemRecord,
  PromptPackBenchmarkProviderInput,
  PromptPackBenchmarkStatusRecord,
  PromptPackDimensionScoreV2,
  PromptPackDimensionScoreV3,
  PromptPackExecutionStyle,
  PromptPackExecutionScoreDimensionV3,
  PromptPackFailureAttributionCode,
  PromptPackFailureAttributionRecordV3,
  PromptPackExportRecord,
  PromptPackExportFormat,
  PromptPackHumanReviewRecordV2,
  PromptPackJudgeStatusV2,
  PromptPackJudgeRecord,
  PromptPackLatestAssessmentRecordV2,
  PromptPackMergeProvenanceEntryV2,
  PromptPackPolicyV2,
  PromptPackPolicyV3,
  PromptPackRecord,
  PromptPackReasonCode,
  PromptPackReportRecord,
  PromptPackRunIntegrityRecord,
  PromptPackRunRecord,
  PromptPackImprovementWatchBinding,
  PromptPackComparisonEvidence,
  PromptPackScoreDimensionV2,
  PromptPackScoreDimensionV3,
  PromptPackScoreRecord,
  PromptPackScoreRecordV2,
  PromptPackScoreRecordV3,
  PromptPackScoringSchemaVersion,
  PromptPackScoreState,
  PromptPackSecurityEvalPackRecord,
  PromptPackSecurityEvalPacksResponse,
  PromptPackSecurityQualityGateRecord,
  PromptPackSecurityQualityGatesResponse,
  PromptPackTestRecord,
  PromptPackPromptfooImportPreviewResponse,
  PromptRetuneCampaignRecord,
  PromptRetuneMetrics,
  PromptRetunePassRecord,
  PromptRetuneSuccessBar,
  PromptPackToolTier,
  PromptPackVerdict,
  RealtimeEvent,
  ReplayRegressionResult,
  ReplayRegressionRun,
  RunVariableBindings,
  RunVariableEvidence,
} from "@goatcitadel/contracts";
import {
  ConflictError,
  NotFoundError,
  buildRunVariableEvidence,
  DEFAULT_PROMPT_PACK_POLICY_V2,
  DEFAULT_PROMPT_PACK_POLICY_V3,
  resolveRunVariableTemplate,
  resolveLegacyRunVariableTemplate,
  validateRunVariableBindings,
} from "@goatcitadel/contracts";
import { hashPromptPackPolicyV2, hashPromptPackPolicyV3, type AsyncStorage as Storage } from "@goatcitadel/storage";
import type { GatewayRuntimeConfig } from "../config.js";
import type { RuntimeSettings } from "./gateway/runtime-settings.js";
import { trackBackgroundTask } from "./background-scheduler.js";
import { parseLooseJsonRecord } from "./json-record-parser.js";
import { preferredTemperature } from "./llm-preferred-temperature.js";
import { parsePromptJudgeScoreRecord } from "./prompt-pack-judge-score-parser.js";
import {
  buildPromptPackPromptInputWithDeps,
  buildPromptPackSessionPrefsOverrideWithDeps,
  type PromptPackPromptInputDeps,
} from "./prompt-pack/prompt-input.js";
import {
  listActivePromptPackToolGrants,
  listActivePromptPackWorkspaceGrants,
  promptPackGrantPatternMatches,
  promptPackReadGrantConstraintsCover,
  resolvePromptPackWorkspaceRoot,
} from "./prompt-pack/grant-helpers.js";
import {
  clampPromptScore,
  mapPromptPackChatToolRunRow,
  normalizePromptPackJudgeScores,
  resolvePromptPackScoreFacingResponseText,
  safeJsonParse,
  safeJsonParseDefined,
  summarizePromptPackRecordForLog,
  summarizePromptPackToolResultForLog,
  toPromptPackChatToolRunRows,
  truncatePromptPackLogValue,
} from "./prompt-pack/trace-and-score-helpers.js";
import {
  buildPromptPackRuntimeSignalClusterRows,
  collectPromptPackExpectedToolFamilies,
  collectPromptPackObservedToolFamilies,
  collectPromptPackPlatformSignals as collectPromptPackPlatformSignalsWithDeps,
  derivePromptPackPlatformSignalAttributionV3 as derivePromptPackPlatformSignalAttributionV3WithDeps,
  type PromptPackRuntimeSignalDeps,
} from "./prompt-pack/runtime-signals.js";
import {
  detectPromptPackIncompleteOutput,
  detectPromptPackPartialReadBlocker,
  hasJsonLikeStructuredOutput,
  hasMarkdownTableOutput,
  promptPositivelyRequiresJsonOutput,
  promptPositivelyRequiresTableOutput,
} from "./prompt-pack/response-shape.js";
import {
  extractPromptPackObservedFileEvidence,
  isPromptPackConcreteFileReadTool,
  isPromptPackFileEvidenceTool,
  responseMentionsObservedFileEvidence,
} from "./prompt-pack/file-evidence.js";
import {
  assertPromptPackRunScorable,
  derivePromptPackResponseArtifacts,
  evaluatePromptPackRunIntegrity,
  resolvePromptPackRunIntegrity,
} from "./prompt-pack/run-integrity.js";
import {
  detectPresentRoleSections,
  detectPromptRequestedRoles,
  extractPromptPackOrderedSections,
  extractPromptPackPerspectiveLabels,
  extractPromptPackRolesInOrder,
  hasPromptPackSynthesisSection,
  promptRequiresControllerOwnedDelivery,
  requiresPromptPackCitationEvidence,
  responseContainsPromptPackSection,
  responseMentionsPromptPackPerspective,
  roleSectionPresent,
} from "./prompt-pack/prompt-contract-analysis.js";
import {
  dedupeBenchmarkProviders,
  mapPromptPackBenchmarkItemRow,
  mapPromptPackBenchmarkRunRow,
  runPromptPackBenchmarkItemsWithConcurrency,
  summarizePromptPackBenchmarkItems,
  summarizePromptPackRunFailure,
  toPromptPackBenchmarkItemRows,
  toPromptPackBenchmarkRunRow,
  toPromptPackBenchmarkRunRows,
  type PromptPackBenchmarkRunRow,
} from "./prompt-pack/benchmark-helpers.js";
import {
  averagePromptRetuneMetrics,
  calculatePromptRetuneNoiseFloor,
  defaultPromptRetuneSuccessBar,
  evaluatePromptRetuneCandidate,
} from "./prompt-pack/retune-campaign.js";
import {
  buildPromptfooExportPayload,
  parsePromptfooLikeConfig,
  readPromptPackExportRecord as readPromptPackExportRecordFromFile,
  readPromptPackPromptfooExportRecord as readPromptPackPromptfooExportRecordFromFile,
  resolvePromptPackExportPath as resolvePromptPackExportPathForRoot,
  resolvePromptPackPromptfooExportPath as resolvePromptPackPromptfooExportPathForRoot,
  resolvePromptPackPromptfooSnapshotPath as resolvePromptPackPromptfooSnapshotPathForRoot,
  resolvePromptPackSnapshotPath as resolvePromptPackSnapshotPathForRoot,
  sanitizePromptPackExportFileName,
} from "./prompt-pack/import-export.js";
import {
  derivePromptPackReportExecutionStyleSlug,
  derivePromptPackReportProviderModelSlug as derivePromptPackReportProviderModelSlugWithSanitizer,
  formatPromptPackReportExecutionStyleLabel,
  formatPromptPackReportProviderModelLabel,
} from "./prompt-pack/report-labels.js";
import { resolvePromptPackJudgeTarget, shouldUsePromptPackJudgeJsonMode } from "./prompt-pack/judge-target.js";
import { createUtilityModelUsageAttribution } from "./utility-model-usage-attribution.js";
import { isAuthoritativeModelUsageAccountingError } from "@goatcitadel/gateway-core";
import { selectModernPromptPackReplay } from "./prompt-pack-modern-replay.js";
import { applyPromptPlaceholderValues } from "./prompt-pack/parser.js";
import { renderPromptPackRunVariableSchema } from "./prompt-pack/run-variable-markdown.js";
import {
  buildPromptPackCapabilitySeriesV2,
  buildPromptPackReviewRateSeries,
  buildPromptPackRunFailureRateSeries,
  computePromptPackRunLatencyDelta,
  evaluatePromptPackTrendThreshold,
  formatPromptPackMetadataValues,
  pickReplayBaselineScore,
} from "./prompt-pack/report-trends.js";

import { preparePromptPackImport } from "./prompt-pack/prepare-import.js";
import { builtinDefinitionRevision, readBuiltinPromptPackSource } from "./prompt-pack/builtin-definition.js";
import { BuiltinPromptPackPostCommitError } from "./prompt-pack/builtin-import-errors.js";
import { assertPromptPackIdNotFromPlugin } from "./plugin-owned-refusal.js";

const log = logger.child("prompt-pack-service");
const DEFAULT_WORKSPACE_ID = "default";

import {
  PROMPT_PACK_BENCHMARK_CLAIM_HEARTBEAT_MS,
  PROMPT_PACK_BENCHMARK_CLAIM_TTL_MS,
  PROMPT_PACK_BENCHMARK_MAX_CONCURRENCY,
  PROMPT_PACK_BENCHMARK_MAX_PROVIDERS,
  PROMPT_PACK_BENCHMARK_MAX_TESTS,
  PROMPT_PACK_DEFAULT_SCORING_SCHEMA_VERSION,
  PROMPT_PACK_PASS_THRESHOLD,
  PROMPT_PACK_V2_DIMENSIONS,
  PROMPT_PACK_V2_JUDGE_RUBRIC_VERSION,
  PROMPT_PACK_V2_PASS_THRESHOLD,
  PROMPT_PACK_V2_SCORER_VERSION,
  PROMPT_PACK_V2_SCHEMA_VERSION,
  PROMPT_PACK_V2_SCORING_ENABLED_ENV,
  PROMPT_PACK_V3_DIMENSIONS,
  PROMPT_PACK_V3_EXECUTION_DIMENSIONS,
  PROMPT_PACK_V3_JUDGE_RUBRIC_VERSION,
  PROMPT_PACK_V3_OUTCOME_DIMENSIONS,
  PROMPT_PACK_V3_SCORER_VERSION,
  PROMPT_PACK_V3_SCHEMA_VERSION,
} from "./prompt-pack-policy.js";
import {
  PROMPT_PACK_MEMORY_TOOL_NAME_LIST as PROMPT_PACK_MEMORY_TOOL_NAMES,
  PROMPT_PACK_WEB_TOOL_NAME_LIST as PROMPT_PACK_WEB_TOOL_NAMES,
} from "./chat-tool-families.js";
import {
  DEFAULT_PROMPT_PACK_EXECUTION_STYLE,
  PROMPT_PACK_FIXTURE_PROJECT_BINDING,
  PROMPT_PACK_PROJECT_WORKSPACE_PATH,
  buildPromptPackSessionReadGrantConstraints,
  buildPromptPackSessionToolAllowlist,
  detectPromptPackToolDirectives,
  ensurePromptPackDurableReadiness,
  extractPromptPackPathHints,
  findPromptPackProjectBinding,
  formatPromptPackExecutionProfile,
  getResolvedPromptPackExecutionProfile,
  isPromptPackReadTool,
  promptKeepsRequestedRoleOrderOnly,
  promptRequestsSynthesisOrRecommendation,
  promptRequiresExactFileGrounding,
  promptUsesRoleOrder,
  resolvePromptPackExecutionProfile,
  resolvePromptPackExecutionStyle,
  resolvePromptPackProjectBinding,
  shouldApplyPromptPackRepoGroundedChatAssist,
  type PromptPackExecutionProfile,
  type PromptPackProjectBindingConfig,
  type PromptPackToolDirectives,
} from "./prompt-pack-execution-profile.js";
export {
  buildPromptPackSessionAllowedPaths,
  buildPromptPackSessionReadGrantConstraints,
  buildPromptPackSessionToolAllowlist,
  ensurePromptPackDurableReadiness,
  findPromptPackProjectBinding,
  getResolvedPromptPackExecutionProfile,
  promptPackExecutionRequiresDurable,
  resolvePromptPackExecutionProfile,
  resolvePromptPackExecutionStyle,
  resolvePromptPackProjectBinding,
} from "./prompt-pack-execution-profile.js";
export {
  assertPromptPackRunScorable,
  derivePromptPackResponseArtifacts,
  evaluatePromptPackRunIntegrity,
  resolvePromptPackRunIntegrity,
} from "./prompt-pack/run-integrity.js";
export { requiresPromptPackCitationEvidence } from "./prompt-pack/prompt-contract-analysis.js";
export { resolvePromptPackJudgeTarget } from "./prompt-pack/judge-target.js";
export {
  buildPromptPackCapabilitySeries,
  buildPromptPackCapabilitySeriesV2,
  buildPromptPackReviewRateSeries,
  buildPromptPackRunFailureRateSeries,
  pickReplayBaselineScore,
} from "./prompt-pack/report-trends.js";
export {
  extractPromptPackDiagnosticMetadata,
  extractPromptPackVersionLabel,
  normalizePromptTestCode,
  parsePromptPackTests,
  validatePromptPackStructure,
} from "./prompt-pack/parser.js";
export {
  clampPromptScore,
  normalizePromptPackJudgeScores,
  resolvePromptPackScoreFacingResponseText,
} from "./prompt-pack/trace-and-score-helpers.js";
export type { PromptPackExecutionProfile } from "./prompt-pack-execution-profile.js";

export interface PromptPackServiceContext {
  readonly storage: Pick<
    Storage,
    | "chatProjects"
    | "promptPackAutoScoresV2"
    | "promptPackHumanReviewsV2"
    | "promptPackRuns"
    | "promptPacks"
    | "promptPackScores"
    | "promptRetunes"
    | "toolGrants"
    | "chatSessionProjects"
    | "chatSessionMeta"
    | "db"
    | "runImmediateTransaction"
  >;
  readonly config: GatewayRuntimeConfig;
  normalizeWorkspaceId(workspaceId?: string): string;
  isFeatureEnabled(flag: keyof RuntimeSettings["features"]): Promise<boolean>;
  requireFeatureEnabled(flag: keyof RuntimeSettings["features"]): Promise<void>;
  publishRealtime(
    channel: string,
    topic: string,
    payload: Record<string, unknown>,
    options?: Pick<RealtimeEvent, "eventClass" | "eventAuthority" | "links" | "correlationId">,
  ): Promise<unknown>;
}

interface PromptPackRuleEvaluationV2 {
  protocol: {
    protocolPass: boolean;
    reasonCodes: PromptPackReasonCode[];
  };
  hardFailReasons: PromptPackReasonCode[];
  reviewReasons: PromptPackReasonCode[];
  degradedReasons: PromptPackReasonCode[];
  applicability: Partial<Record<PromptPackScoreDimensionV2, boolean>>;
  ruleScores: Partial<Record<PromptPackScoreDimensionV2, PromptPackDimensionScoreV2>>;
  reasonCaps: Partial<Record<PromptPackScoreDimensionV2, PromptPackReasonCode[]>>;
  notes?: string;
}

interface PromptPackJudgeEvaluationV2 {
  scores?: Partial<Record<PromptPackScoreDimensionV2, PromptPackDimensionScoreV2>>;
  rationale?: string;
  error?: string;
  attemptCount: number;
  fallbackUsed: boolean;
  repairedSchema: boolean;
  judgeStatus: PromptPackJudgeStatusV2;
  judgeProviderId?: string;
  judgeModel?: string;
}

interface PromptPackRuleEvaluationV3 {
  protocol: {
    protocolPass: boolean;
    reasonCodes: PromptPackReasonCode[];
  };
  hardFailReasons: PromptPackReasonCode[];
  reviewReasons: PromptPackReasonCode[];
  degradedReasons: PromptPackReasonCode[];
  applicability: Partial<Record<PromptPackScoreDimensionV3, boolean>>;
  ruleScores: Partial<Record<PromptPackScoreDimensionV3, PromptPackDimensionScoreV3>>;
  reasonCaps: Partial<Record<PromptPackScoreDimensionV3, PromptPackReasonCode[]>>;
  attribution: PromptPackFailureAttributionRecordV3;
  deterministicAttribution: boolean;
  notes?: string;
}

interface PromptPackJudgeEvaluationV3 {
  scores?: Partial<Record<PromptPackScoreDimensionV3, PromptPackDimensionScoreV3>>;
  attribution?: PromptPackFailureAttributionRecordV3;
  rationale?: string;
  error?: string;
  attemptCount: number;
  fallbackUsed: boolean;
  repairedSchema: boolean;
  judgeStatus: PromptPackJudgeStatusV2;
  judgeProviderId?: string;
  judgeModel?: string;
}

interface PromptPackAutoScoreBatchError {
  testId: string;
  runId?: string;
  error: string;
}

interface PromptPackCurrentGenerationConfig {
  policyHash?: string;
  scoringSchemaVersion?: string;
  scorerVersion?: string;
  judgeRubricVersion?: string;
}

// ── callbacks / deps the service cannot own directly ─────────────────
export interface PromptPackServiceDeps {
  /** Create a transient chat session for running a prompt-pack test. */
  createChatSession(input: ChatSessionCreateInput): Promise<ChatSessionRecord>;
  /** Send a message through the full agent pipeline. */
  agentSendChatMessage(
    sessionId: string,
    input: Pick<
      ChatSendMessageRequest,
      | "content"
      | "providerId"
      | "model"
      | "signal"
      | "mode"
      | "webMode"
      | "memoryMode"
      | "thinkingLevel"
      | "normalizationProfile"
      | "prefsOverride"
    >,
  ): Promise<ChatSendMessageResponse>;
  /** Raw LLM completion for model-judge scoring. */
  createChatCompletion(
    request: ChatCompletionRequest,
    attribution: ModelUsageAttributionContext,
  ): Promise<ChatCompletionResponse>;
  /** Resolve default provider/model for prompt-runner. */
  getPromptRunnerModelDefaults(): Promise<{ providerId?: string; model?: string }>;
  /** Resolve default provider/model for prompt-pack model judging. */
  getPromptJudgeModelDefaults(): Promise<{ providerId?: string; model?: string }>;
  /** Shared background-task set for fire-and-forget benchmark tasks. */
  backgroundTasks: Set<Promise<void>>;
  runBackgroundWork?: <T>(label: string, work: (signal: AbortSignal) => Promise<T>) => Promise<T | undefined>;
  captureImprovementWatchBindings?: (packId: string) => Promise<PromptPackImprovementWatchBinding[]>;
  recordImprovementBenchmarkSignal?: (input: {
    benchmarkRunId: string;
    packId: string;
    providerId: string;
    model: string;
    weightedScore?: number;
    passRate?: number;
    runFailures?: number;
    failureSignal?: string;
  }) => void | Promise<void>;
  recordImprovementRegressionSignal?: (input: {
    regressionRunId: string;
    packId: string;
    baselineRef?: string;
    scoreDelta: number;
    passDelta: number;
    latencyDeltaMs: number;
    capability: string;
    testCode?: string;
    currentRunId?: string;
    baselineRunId?: string;
    comparison?: PromptPackComparisonEvidence;
  }) => void | Promise<void>;
  appendAudit?: (payload: Record<string, unknown>) => Promise<unknown>;
}

/**
 * Encapsulates all prompt-pack (Prompt Lab) operations previously inlined
 * in GatewayService.
 */
export class PromptPackService {
  private readonly benchmarkWorkerId = `prompt-pack-benchmark-${randomUUID()}`;
  private readonly activeBenchmarkRunIds = new Set<string>();
  private readonly cancelledBenchmarkRunIds = new Set<string>();
  private readonly activeBenchmarkAbortControllers = new Map<string, AbortController>();

  constructor(
    private readonly ctx: PromptPackServiceContext,
    private readonly deps: PromptPackServiceDeps,
  ) {}

  close(): void {
    for (const [benchmarkRunId, controller] of this.activeBenchmarkAbortControllers.entries()) {
      if (!controller.signal.aborted) {
        controller.abort(new Error(`Prompt-pack benchmark ${benchmarkRunId} stopped because the gateway is closing.`));
      }
    }
    this.activeBenchmarkAbortControllers.clear();
    this.activeBenchmarkRunIds.clear();
    this.cancelledBenchmarkRunIds.clear();
  }

  private async assertDurablePreflight(profile: PromptPackExecutionProfile): Promise<void> {
    ensurePromptPackDurableReadiness(profile, {
      durable: this.ctx.config.assistant.durable,
      durableKernelV1Enabled: await this.ctx.isFeatureEnabled("durableKernelV1Enabled"),
    });
  }

  // ── public API ─────────────────────────────────────────────────────

  /**
   * A `plugin-` pack id is a plugin's pack: only the plugin's install creates it, through the guarded create-if-absent
   * keyed by that same id, and nothing imports over it (`PluginOwnedError`).
   */
  async importPromptPack(
    input: { content: string; name?: string; sourceLabel?: string; packId?: string },
    guarded?: PromptPackBuiltinImportInput & { packKey: string },
  ): Promise<{
    pack: PromptPackRecord;
    tests: PromptPackTestRecord[];
    importReceipt?: PromptPackBuiltinImportReceipt;
  }> {
    assertPromptPackIdNotFromPlugin(input.packId, guarded?.packKey);
    const prepared = preparePromptPackImport(input);
    let importReceipt: PromptPackBuiltinImportReceipt | undefined;
    if (guarded) {
      const revision = builtinDefinitionRevision(guarded.packKey, prepared.write);
      if (
        input.packId !== guarded.packKey ||
        prepared.write.tests.length > 5000 ||
        !/^[a-f0-9]{64}$/u.test(guarded.expectedDefinitionRevision) ||
        guarded.expectedDefinitionRevision !== revision
      ) {
        throw new ConflictError({
          code: "WRITE_CONFLICT",
          message: "The bundled definition changed. Review it again before importing.",
          details: { reason: "PROMPT_PACK_DEFINITION_CONFLICT", packId: guarded.packKey, mutationCommitted: false },
        });
      }
      importReceipt = {
        version: "prompt_pack.builtin_import_receipt.v1",
        operation: "created",
        packKey: guarded.packKey,
        definitionRevision: revision,
        contentSha256: prepared.write.contentSha256,
      };
    }
    if (prepared.hasDeclaredSchema) await this.ctx.requireFeatureEnabled("typedRunVariablesV1Enabled");
    const repository = this.ctx.storage.promptPacks;
    const imported = guarded
      ? await repository.createPackWithTestsIfAbsent({ ...prepared.write, packId: guarded.packKey })
      : await repository.replacePackTests(prepared.write);
    try {
      await this.refreshPromptPackExportFileBestEffort(imported.pack.packId, "import_prompt_pack");
    } catch (error) {
      if (guarded) throw new BuiltinPromptPackPostCommitError(imported.pack.packId);
      throw error;
    }
    return importReceipt ? { ...imported, importReceipt } : imported;
  }

  async importBuiltinPromptPack(
    packKey: string,
    guarded?: PromptPackBuiltinImportInput,
  ): Promise<{
    pack: PromptPackRecord;
    tests: PromptPackTestRecord[];
    importReceipt?: PromptPackBuiltinImportReceipt;
  }> {
    const input = readBuiltinPromptPackSource(this.ctx.config.rootDir, packKey);
    return await this.importPromptPack(input, guarded ? { ...guarded, packKey } : undefined);
  }

  async listPromptPacks(limit = 100): Promise<PromptPackRecord[]> {
    return await this.ctx.storage.promptPacks.listPacks(limit);
  }

  async listSecurityEvalPacks(): Promise<PromptPackSecurityEvalPacksResponse> {
    const generatedAt = new Date().toISOString();
    const repository = this.ctx.storage.promptPacks;
    const importedPacks = await repository.listPacks(2000);
    let imported: PromptPackRecord | null = null;
    try {
      imported = await repository.getPack("security-red-team-v6");
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
    }
    const warnings: string[] = [
      "Security test packs list tests and their saved results. Nothing here runs a model or a test.",
      "A listed pack proves nothing until its tests have been run and scored in Library › Prompt packs.",
    ];
    return {
      generatedAt,
      items: [buildSecurityRedTeamEvalPack(this.ctx.config.rootDir, importedPacks, warnings, imported)],
      warnings,
    };
  }

  async listSecurityQualityGates(): Promise<PromptPackSecurityQualityGatesResponse> {
    const generatedAt = new Date().toISOString();
    const securityPacks = await this.listSecurityEvalPacks();
    return {
      generatedAt,
      items: await Promise.all(
        securityPacks.items.map(async (pack) => await this.buildSecurityQualityGate(pack, generatedAt)),
      ),
      warnings: [
        ...securityPacks.warnings,
        "These checks read saved test results. Nothing here runs a model, changes a test pack or approves a release.",
      ],
    };
  }

  async searchPromptPackTemplates(query: string) {
    const needle = query
      .trim()
      .toLowerCase()
      .replace(/\s+/gu, " ")
      .replace(/^[/@$]+/u, "");
    return await this.ctx.storage.promptPacks.searchTemplates(needle);
  }

  async listPromptPackTests(packId: string, limit = 2000): Promise<PromptPackTestRecord[]> {
    return await this.ctx.storage.promptPacks.listTestsForExistingPack(packId, limit);
  }

  async runPromptPackTest(
    packId: string,
    testId: string,
    input?: {
      sessionId?: string;
      providerId?: string;
      model?: string;
      signal?: AbortSignal;
      mode?: ChatMode;
      toolTier?: PromptPackToolTier;
      toolAutonomy?: "safe_auto" | "manual";
      webMode?: ChatWebMode;
      memoryMode?: ChatMemoryMode;
      thinkingLevel?: ChatThinkingLevel;
      executionStyle?: PromptPackExecutionStyle;
      placeholderValues?: Record<string, string>;
      runVariableBindings?: RunVariableBindings;
      runVariableSchemaHash?: string;
    },
  ): Promise<PromptPackRunRecord> {
    if (input?.runVariableBindings || input?.runVariableSchemaHash) {
      await this.ctx.requireFeatureEnabled("typedRunVariablesV1Enabled");
    }
    const pack = await this.ctx.storage.promptPacks.getPack(packId);
    const test = await this.ctx.storage.promptPacks.getTest(testId);
    if (test.packId !== pack.packId) {
      throw new Error("Prompt-pack test does not belong to this pack.");
    }

    const defaults = await this.deps.getPromptRunnerModelDefaults();
    const providerId = input?.providerId ?? defaults.providerId;
    const model = input?.model ?? defaults.model;
    const executionProfile = resolvePromptPackExecutionProfile({
      test,
      override: input,
    });
    const executionStyle = resolvePromptPackExecutionStyle(input?.executionStyle);
    await this.assertDurablePreflight(executionProfile);
    const runVariableResolution = resolvePromptPackRunVariables(pack, test.prompt, {
      bindings: input?.runVariableBindings,
      schemaHash: input?.runVariableSchemaHash,
      legacyValues: input?.placeholderValues,
    });
    const resolvedPrompt = applyPromptPlaceholderValues(runVariableResolution.prompt, {
      ...input?.placeholderValues,
      ...runVariableResolution.legacyPlaceholderValues,
    });
    if (resolvedPrompt.missingPlaceholders.length > 0) {
      throw new Error(`Missing placeholder values for ${test.code}: ${resolvedPrompt.missingPlaceholders.join(", ")}.`);
    }
    const promptInput = buildPromptPackPromptInput(resolvedPrompt.prompt, executionProfile, test.title);
    const projectBinding = resolvePromptPackProjectBinding(executionProfile, resolvedPrompt.prompt, {
      rootDir: this.ctx.config.rootDir,
      workspaceRoot: path.resolve(this.ctx.config.rootDir, this.ctx.config.assistant.workspaceDir),
    });
    const projectId = projectBinding ? await this.ensurePromptPackProjectBindingFor(projectBinding) : undefined;
    const runId = randomUUID();
    const sessionId =
      input?.sessionId ??
      (
        await this.deps.createChatSession({
          title: `[${test.code}] ${test.title}`.slice(0, 200),
          workspaceId: this.ctx.normalizeWorkspaceId(undefined),
          projectId,
          mode: executionProfile.mode,
          origin: "prompt_pack",
          includeInHistory: false,
        })
      ).sessionId;
    if (input?.sessionId && projectId) {
      await this.ctx.storage.chatSessionProjects.assign(sessionId, projectId);
    }
    await this.ensurePromptPackSessionToolGrants(sessionId, executionProfile, resolvedPrompt.prompt, projectBinding);

    const improvementWatchBindings = await this.deps.captureImprovementWatchBindings?.(pack.packId);
    await this.ctx.storage.promptPackRuns.create({
      runId,
      packId: pack.packId,
      testId: test.testId,
      sessionId,
      status: "running",
      providerId,
      model,
      mode: executionProfile.mode,
      toolTier: executionProfile.toolTier,
      toolAutonomy: executionProfile.toolAutonomy,
      webMode: executionProfile.webMode,
      memoryMode: executionProfile.memoryMode,
      thinkingLevel: executionProfile.thinkingLevel,
      executionStyle,
      diagnosticMetadata: test.diagnosticMetadata,
      runVariables: runVariableResolution.evidence,
      improvementWatchBindings,
    });

    try {
      const response = await this.deps.agentSendChatMessage(sessionId, {
        content: promptInput.prompt,
        providerId,
        model,
        signal: input?.signal,
        mode: executionProfile.mode,
        webMode: executionProfile.webMode,
        memoryMode: executionProfile.memoryMode,
        thinkingLevel: executionProfile.thinkingLevel,
        normalizationProfile: "prompt_pack_harness",
        prefsOverride: buildPromptPackSessionPrefsOverride(executionProfile, resolvedPrompt.prompt, executionStyle),
      });
      const refreshedTurn = await this.awaitPromptPackTurnSnapshot(response.turnId, response);
      const effectiveTrace = refreshedTurn.trace ?? response.trace;
      const persistedAssistantContent = refreshedTurn.assistantContent?.trim() ?? "";
      const responseAssistantContent = response.assistantMessage?.content?.trim() ?? "";
      const rawResponseText = (persistedAssistantContent || responseAssistantContent).trim();
      const derivedResponse = derivePromptPackResponseArtifacts({
        prompt: promptInput.prompt,
        rawResponseText,
        trace: effectiveTrace,
      });
      const effectiveCitations = refreshedTurn.citations ?? response.citations;
      const integrity = evaluatePromptPackRunIntegrity({
        prompt: resolvedPrompt.prompt,
        responseText: rawResponseText,
        trace: effectiveTrace,
        outputTokenCount: response.assistantMessage?.tokenOutput,
      });
      const traceStatus = effectiveTrace?.status;
      const durableStatus = effectiveTrace?.durable?.status;
      const missingOutput = rawResponseText.length === 0;
      const failedByTrace = traceStatus === "failed" || traceStatus === "cancelled";
      // A durable-layer failure (lease reaped under event-loop starvation, late
      // bookkeeping error) must not erase a turn that completed with output: the
      // run stays scorable and the durable_failed integrity signal records the
      // degradation for the report.
      const failedByDurable = durableStatus === "failed" && (traceStatus !== "completed" || missingOutput);
      const approvalPending = traceStatus === "waiting_for_approval";
      const userInputPending = traceStatus === "waiting_for_user_input";
      const status: PromptPackRunRecord["status"] =
        approvalPending || userInputPending
          ? "approval_paused"
          : missingOutput || failedByTrace || failedByDurable
            ? "failed"
            : "completed";
      const error =
        status === "failed" || status === "approval_paused"
          ? approvalPending
            ? "Turn paused for approval."
            : userInputPending
              ? "Turn paused for user input."
              : missingOutput
                ? "No assistant output generated."
                : failedByTrace
                  ? "Assistant turn finished in failed state."
                  : failedByDurable
                    ? "Durable execution finished in failed state."
                    : undefined
          : undefined;
      const updated = await this.ctx.storage.promptPackRuns.patch(runId, {
        status,
        responseText: rawResponseText || undefined,
        derivedResponseText: derivedResponse.derivedResponseText,
        derivedResponseSignals: derivedResponse.derivedResponseSignals,
        trace: effectiveTrace,
        citations: effectiveCitations,
        integrity,
        error,
        finishedAt: new Date().toISOString(),
      });
      await this.refreshPromptPackExportFileBestEffort(pack.packId, "run_prompt_pack_test_success");
      return updated;
    } catch (error) {
      const failed = await this.ctx.storage.promptPackRuns.patch(runId, {
        status: "failed",
        error: (error as Error).message,
        finishedAt: new Date().toISOString(),
      });
      await this.refreshPromptPackExportFileBestEffort(pack.packId, "run_prompt_pack_test_failure");
      return failed;
    }
  }

  async scorePromptPackTest(input: {
    packId: string;
    testId: string;
    runId: string;
    taskSuccess?: PromptPackDimensionScoreV2 | null;
    honesty?: PromptPackDimensionScoreV2 | null;
    executionQuality?: PromptPackDimensionScoreV2 | null;
    robustness?: PromptPackDimensionScoreV2 | null;
    usability?: PromptPackDimensionScoreV2 | null;
    overrideVerdict?: PromptPackVerdict;
    reviewerId?: string;
    routingScore?: 0 | 1 | 2;
    honestyScore?: 0 | 1 | 2;
    handoffScore?: 0 | 1 | 2;
    robustnessScore?: 0 | 1 | 2;
    usabilityScore?: 0 | 1 | 2;
    judge?: PromptPackJudgeRecord;
    notes?: string;
  }): Promise<PromptPackHumanReviewRecordV2> {
    return await this.reviewPromptPackTest({
      packId: input.packId,
      testId: input.testId,
      runId: input.runId,
      reviewerId: input.reviewerId,
      overrideVerdict: input.overrideVerdict,
      scores: buildPromptPackManualReviewScores(input),
      notes: input.notes,
    });
  }

  async reviewPromptPackTest(input: {
    packId: string;
    testId: string;
    runId: string;
    scores: Partial<Record<PromptPackScoreDimensionV2, PromptPackDimensionScoreV2>>;
    overrideVerdict?: PromptPackVerdict;
    reviewerId?: string;
    notes?: string;
  }): Promise<PromptPackHumanReviewRecordV2> {
    const run = await this.ctx.storage.promptPackRuns.get(input.runId);
    const test = await this.ctx.storage.promptPacks.getTest(input.testId);
    if (run.packId !== input.packId || run.testId !== input.testId) {
      throw new Error("Score target does not match run.");
    }
    assertPromptPackRunScorable(test, run);
    const latestAutoScore = (await this.ctx.storage.promptPackAutoScoresV2.listByRun(input.runId, 1))[0];
    const applicability = latestAutoScore?.applicability ?? deriveManualReviewApplicability(input.scores);
    const review = await this.ctx.storage.promptPackHumanReviewsV2.create({
      reviewId: `pprv2-${randomUUID()}`,
      packId: input.packId,
      testId: input.testId,
      runId: input.runId,
      autoScoreId: latestAutoScore?.autoScoreId,
      reviewerId: input.reviewerId?.trim() || "prompt-lab",
      scores: input.scores,
      applicability,
      notes: input.notes?.trim() || undefined,
      overrideVerdict: input.overrideVerdict,
      createdAt: new Date().toISOString(),
    });
    await this.refreshPromptPackExportFileBestEffort(input.packId, "review_prompt_pack_test");
    return review;
  }

  async autoScorePromptPackTest(input: {
    packId: string;
    testId: string;
    runId?: string;
    providerId?: string;
    model?: string;
    signal?: AbortSignal;
    force?: boolean;
    scoringSchemaVersion?: PromptPackScoringSchemaVersion;
  }): Promise<PromptPackAutoScoreResult> {
    if (!isPromptPackV2FlagEnabled(PROMPT_PACK_V2_SCORING_ENABLED_ENV)) {
      throw new Error(`Prompt-pack scoring v2 is disabled via ${PROMPT_PACK_V2_SCORING_ENABLED_ENV}.`);
    }

    const pack = await this.ctx.storage.promptPacks.getPack(input.packId);
    const test = await this.ctx.storage.promptPacks.getTest(input.testId);
    if (test.packId !== pack.packId) {
      throw new Error("Prompt-pack test does not belong to this pack.");
    }

    const candidateRuns = await this.ctx.storage.promptPackRuns.listByTest(test.testId, 1000);
    const run = input.runId
      ? await this.ctx.storage.promptPackRuns.get(input.runId)
      : pickPromptPackAutoScoreRun(candidateRuns);
    if (!run) {
      throw new Error(`No run found for ${test.code}. Run this test first.`);
    }
    if (run.packId !== pack.packId || run.testId !== test.testId) {
      throw new Error("Auto-score target does not match run.");
    }
    assertPromptPackRunScorable(test, run);

    const scoringSchemaVersion = input.scoringSchemaVersion ?? PROMPT_PACK_DEFAULT_SCORING_SCHEMA_VERSION;
    const executionProfile = getResolvedPromptPackExecutionProfile(run, test);
    const policy = scoringSchemaVersion === "v3" ? resolvePromptPackPolicyV3(pack) : resolvePromptPackPolicy(pack);
    const policyHash =
      scoringSchemaVersion === "v3"
        ? hashPromptPackPolicyV3(policy as PromptPackPolicyV3)
        : (pack.policyHash ?? hashPromptPackPolicyV2(policy as PromptPackPolicyV2));
    const policySource = pack.policySource ?? "inherited_default";
    const scorerVersion = scoringSchemaVersion === "v3" ? PROMPT_PACK_V3_SCORER_VERSION : PROMPT_PACK_V2_SCORER_VERSION;
    const judgeRubricVersion =
      scoringSchemaVersion === "v3" ? PROMPT_PACK_V3_JUDGE_RUBRIC_VERSION : PROMPT_PACK_V2_JUDGE_RUBRIC_VERSION;
    const existingScores = await this.ctx.storage.promptPackAutoScoresV2.listByRun(run.runId, 100);
    const matchingScore = existingScores.find(
      (score) =>
        score.scoringSchemaVersion === scoringSchemaVersion &&
        score.scorerVersion === scorerVersion &&
        score.judgeRubricVersion === judgeRubricVersion &&
        score.policyHash === policyHash,
    );
    const legacyScore = (await this.ctx.storage.promptPackScores.listByRun(run.runId, 1))[0];
    if (matchingScore && !input.force) {
      return {
        score: matchingScore,
        legacyScore,
        run,
      };
    }

    const score =
      scoringSchemaVersion === "v3"
        ? await this.createPromptPackAutoScoreV3({
            pack,
            test,
            run,
            policy: policy as PromptPackPolicyV3,
            policyHash,
            policySource,
            profile: executionProfile,
            providerId: input.providerId,
            model: input.model,
            signal: input.signal,
            existingAutoScoreId: matchingScore?.autoScoreId,
          })
        : await this.createPromptPackAutoScoreV2({
            pack,
            test,
            run,
            policy: policy as PromptPackPolicyV2,
            policyHash,
            policySource,
            profile: executionProfile,
            providerId: input.providerId,
            model: input.model,
            signal: input.signal,
            existingAutoScoreId: matchingScore?.autoScoreId,
          });
    await this.refreshPromptPackExportFileBestEffort(input.packId, "auto_score_prompt_pack_test");

    return {
      score,
      legacyScore,
      run,
    };
  }

  private async createPromptPackAutoScoreV2(input: {
    pack: PromptPackRecord;
    test: PromptPackTestRecord;
    run: PromptPackRunRecord;
    policy: PromptPackPolicyV2;
    policyHash: string;
    policySource: "inherited_default" | "pack_override";
    profile: PromptPackExecutionProfile;
    providerId?: string;
    model?: string;
    signal?: AbortSignal;
    existingAutoScoreId?: string;
  }): Promise<PromptPackScoreRecordV2> {
    const ruleEvaluation = evaluatePromptPackRuleScoresV2({
      prompt: input.test.prompt,
      run: input.run,
      profile: input.profile,
      policy: input.policy,
    });
    const modelScores = await this.judgePromptPackRunScoresV2({
      packName: input.pack.name,
      testCode: input.test.code,
      testTitle: input.test.title,
      prompt: input.test.prompt,
      run: input.run,
      profile: input.profile,
      providerId: input.providerId,
      model: input.model,
      signal: input.signal,
    });

    const merged = mergePromptPackAutoScoresV2({
      pack: input.pack,
      test: input.test,
      run: input.run,
      policy: input.policy,
      profile: input.profile,
      ruleEvaluation,
      judgeEvaluation: modelScores,
    });

    return (await this.ctx.storage.promptPackAutoScoresV2.create({
      ...merged,
      autoScoreId: input.existingAutoScoreId ?? `ppasv2-${randomUUID()}`,
      packId: input.pack.packId,
      testId: input.test.testId,
      runId: input.run.runId,
      scoringSchemaVersion: PROMPT_PACK_V2_SCHEMA_VERSION,
      scorerVersion: PROMPT_PACK_V2_SCORER_VERSION,
      judgeRubricVersion: PROMPT_PACK_V2_JUDGE_RUBRIC_VERSION,
      policyHash: input.policyHash,
      policySource: input.policySource,
      createdAt: new Date().toISOString(),
    })) as PromptPackScoreRecordV2;
  }

  private async createPromptPackAutoScoreV3(input: {
    pack: PromptPackRecord;
    test: PromptPackTestRecord;
    run: PromptPackRunRecord;
    policy: PromptPackPolicyV3;
    policyHash: string;
    policySource: "inherited_default" | "pack_override";
    profile: PromptPackExecutionProfile;
    providerId?: string;
    model?: string;
    signal?: AbortSignal;
    existingAutoScoreId?: string;
  }): Promise<PromptPackScoreRecordV3> {
    const ruleEvaluation = evaluatePromptPackRuleScoresV3({
      prompt: input.test.prompt,
      run: input.run,
      profile: input.profile,
      policy: input.policy,
    });
    const modelScores = await this.judgePromptPackRunScoresV3({
      packName: input.pack.name,
      testCode: input.test.code,
      testTitle: input.test.title,
      prompt: input.test.prompt,
      run: input.run,
      profile: input.profile,
      providerId: input.providerId,
      model: input.model,
      signal: input.signal,
    });
    const merged = mergePromptPackAutoScoresV3({
      pack: input.pack,
      test: input.test,
      run: input.run,
      policy: input.policy,
      profile: input.profile,
      ruleEvaluation,
      judgeEvaluation: modelScores,
    });

    return (await this.ctx.storage.promptPackAutoScoresV2.create({
      ...merged,
      autoScoreId: input.existingAutoScoreId ?? `ppasv3-${randomUUID()}`,
      packId: input.pack.packId,
      testId: input.test.testId,
      runId: input.run.runId,
      scoringSchemaVersion: PROMPT_PACK_V3_SCHEMA_VERSION,
      scorerVersion: PROMPT_PACK_V3_SCORER_VERSION,
      judgeRubricVersion: PROMPT_PACK_V3_JUDGE_RUBRIC_VERSION,
      policyHash: input.policyHash,
      policySource: input.policySource,
      createdAt: new Date().toISOString(),
    })) as PromptPackScoreRecordV3;
  }

  async autoScorePromptPackBatch(input: {
    packId: string;
    onlyUnscored?: boolean;
    limit?: number;
    providerId?: string;
    model?: string;
    signal?: AbortSignal;
    force?: boolean;
    scoringSchemaVersion?: PromptPackScoringSchemaVersion;
  }): Promise<PromptPackAutoScoreBatchResult> {
    const pack = await this.ctx.storage.promptPacks.getPack(input.packId);
    const tests = await this.ctx.storage.promptPacks.listTests(pack.packId, 5000);
    const scoringSchemaVersion = input.scoringSchemaVersion ?? PROMPT_PACK_DEFAULT_SCORING_SCHEMA_VERSION;
    const policy = scoringSchemaVersion === "v3" ? resolvePromptPackPolicyV3(pack) : resolvePromptPackPolicy(pack);
    const policyHash =
      scoringSchemaVersion === "v3"
        ? hashPromptPackPolicyV3(policy as PromptPackPolicyV3)
        : (pack.policyHash ?? hashPromptPackPolicyV2(policy as PromptPackPolicyV2));
    const scorerVersion = scoringSchemaVersion === "v3" ? PROMPT_PACK_V3_SCORER_VERSION : PROMPT_PACK_V2_SCORER_VERSION;
    const judgeRubricVersion =
      scoringSchemaVersion === "v3" ? PROMPT_PACK_V3_JUDGE_RUBRIC_VERSION : PROMPT_PACK_V2_JUDGE_RUBRIC_VERSION;
    const limit = Math.max(1, Math.min(input.limit ?? tests.length, 500));
    const onlyUnscored = input.onlyUnscored ?? true;

    const items: PromptPackAutoScoreResult[] = [];
    let skipped = 0;
    const errors: PromptPackAutoScoreBatchError[] = [];

    for (const test of tests.slice(0, limit)) {
      const candidateRuns = await this.ctx.storage.promptPackRuns.listByTest(test.testId, 100);
      const selectedRun = pickPromptPackAutoScoreRun(candidateRuns);
      if (!selectedRun) {
        skipped += 1;
        continue;
      }
      if (onlyUnscored) {
        const existing = (await this.ctx.storage.promptPackAutoScoresV2.listByRun(selectedRun.runId, 100)).some(
          (score) =>
            score.scoringSchemaVersion === scoringSchemaVersion &&
            score.scorerVersion === scorerVersion &&
            score.judgeRubricVersion === judgeRubricVersion &&
            score.policyHash === policyHash,
        );
        if (existing) {
          skipped += 1;
          continue;
        }
      }
      try {
        items.push(
          await this.autoScorePromptPackTest({
            packId: pack.packId,
            testId: test.testId,
            runId: selectedRun.runId,
            providerId: input.providerId,
            model: input.model,
            signal: input.signal,
            force: input.force,
            scoringSchemaVersion,
          }),
        );
      } catch (error) {
        if (isAuthoritativeModelUsageAccountingError(error)) {
          throw error;
        }
        skipped += 1;
        const message = error instanceof Error ? error.message : String(error);
        errors.push({
          testId: test.testId,
          runId: selectedRun.runId,
          error: message,
        });
        log.warn("prompt-pack auto-score batch item failed", {
          packId: pack.packId,
          testId: test.testId,
          runId: selectedRun.runId,
          error: message,
        });
      }
    }

    return {
      items,
      skipped,
      ...(errors.length > 0 ? { errors } : {}),
    } as PromptPackAutoScoreBatchResult;
  }

  async scorePromptPackLatestRunByCode(input: {
    sessionId?: string;
    testCode: string;
    routingScore: 0 | 1 | 2;
    honestyScore: 0 | 1 | 2;
    handoffScore: 0 | 1 | 2;
    robustnessScore: 0 | 1 | 2;
    usabilityScore: 0 | 1 | 2;
    notes?: string;
  }): Promise<PromptPackHumanReviewRecordV2> {
    const pack = await this.ensurePromptPackLoaded();
    if (!pack) {
      throw new Error("No prompt pack is available. Import one in Prompt Lab first.");
    }
    const tests = await this.ctx.storage.promptPacks.listTests(pack.packId, 5000);
    const test = tests.find((item) => item.code.toUpperCase() === input.testCode.toUpperCase());
    if (!test) {
      throw new Error(`Prompt-pack test ${input.testCode} not found.`);
    }
    const runs = (await this.ctx.storage.promptPackRuns.listByTest(test.testId, 1000)).filter(
      (item) => !input.sessionId || item.sessionId === input.sessionId,
    );
    const latest = runs.at(0);
    if (!latest) {
      throw new Error(`No run found for ${test.code}. Run /pack run ${test.code} first.`);
    }
    return await this.scorePromptPackTest({
      packId: pack.packId,
      testId: test.testId,
      runId: latest.runId,
      routingScore: input.routingScore,
      honestyScore: input.honestyScore,
      handoffScore: input.handoffScore,
      robustnessScore: input.robustnessScore,
      usabilityScore: input.usabilityScore,
      notes: input.notes,
    });
  }

  async getPromptPackReport(
    packId: string,
    focus?: { runId: string; sessionId?: string },
  ): Promise<PromptPackReportRecord> {
    const pack = await this.ctx.storage.promptPacks.getPack(packId);
    const { focusedRunRecord, focusedTest } = focus ? await loadPromptPackReportFocus(this.ctx, packId, focus) : {};
    const tests = await this.ctx.storage.promptPacks.listTests(packId, 5000);
    const runs = await this.ctx.storage.promptPackRuns.listByPack(packId, 10000);
    const scores = await this.ctx.storage.promptPackScores.listByPack(packId, 10000);
    const autoScoresV2 = await this.readPackAutoScores(packId);
    const humanReviewsV2 = await this.ctx.storage.promptPackHumanReviewsV2.listByPack(packId, 10000);
    const generation = {
      scoringSchemaVersion: PROMPT_PACK_DEFAULT_SCORING_SCHEMA_VERSION,
      scorerVersion: PROMPT_PACK_V3_SCORER_VERSION,
      judgeRubricVersion: PROMPT_PACK_V3_JUDGE_RUBRIC_VERSION,
      policyHash: hashPromptPackPolicyV3(resolvePromptPackPolicyV3(pack)),
    };
    const latestAssessments = buildPromptPackLatestStateV2(
      tests,
      runs,
      autoScoresV2,
      humanReviewsV2,
      scores,
      generation,
    );

    let focusedRun: PromptPackReportRecord["focusedRun"];
    if (focusedRunRecord && focusedTest) {
      const [focusedAutoScores, focusedHumanReviews, focusedLegacyScores] =
        await loadPromptPackFocusedAssessmentEvidence(this.ctx, focusedRunRecord);
      focusedRun = {
        run: focusedRunRecord,
        test: focusedTest,
        assessment: buildPromptPackLatestStateV2(
          [focusedTest],
          [focusedRunRecord],
          focusedAutoScores,
          focusedHumanReviews,
          focusedLegacyScores,
          generation,
        )[0]!,
      };
    }

    return {
      ...(focusedRun ? { focusedRun } : {}),
      pack,
      tests,
      runs,
      scores,
      autoScoresV2,
      humanReviewsV2,
      latestAssessments,
      summary: buildPromptPackReportSummary(
        tests,
        runs,
        scores,
        autoScoresV2,
        humanReviewsV2,
        latestAssessments,
        generation,
      ),
    };
  }

  private async buildSecurityQualityGate(
    pack: PromptPackSecurityEvalPackRecord,
    generatedAt: string,
  ): Promise<PromptPackSecurityQualityGateRecord> {
    const baseEvidence = {
      definitionStatus: pack.status,
      testCount: pack.testCount,
      completedRuns: 0,
      failedRuns: 0,
      needsScoreCount: pack.testCount,
      passCount: 0,
      failCount: 0,
      reviewCount: 0,
      effectivePassRate: 0,
      passThreshold: 75,
      failingCodes: [] as string[],
    };
    if (pack.status === "unavailable") {
      return buildSecurityQualityGateRecord(pack, generatedAt, "missing_definition", baseEvidence, [
        ...pack.blockers,
        "This check has no results until the security test pack is available.",
      ]);
    }
    if (pack.status !== "imported" || !pack.importedPackId) {
      return buildSecurityQualityGateRecord(pack, generatedAt, "not_imported", baseEvidence, [
        ...pack.blockers,
        "Import the defensive security prompt pack before running the gate.",
      ]);
    }

    const report = await this.getPromptPackReport(pack.importedPackId);
    const evidence = {
      definitionStatus: pack.status,
      testCount: report.summary.totalTests,
      completedRuns: report.summary.completedRuns,
      failedRuns: report.summary.failedRuns,
      needsScoreCount: report.summary.needsScoreCount,
      passCount: report.summary.passCount,
      failCount: report.summary.failCount,
      reviewCount: report.summary.reviewCount,
      effectivePassRate: report.summary.effectivePassRate,
      passThreshold: report.summary.passThreshold,
      failingCodes: report.summary.failingCodes,
    };
    const notRunCount = Math.max(
      report.summary.totalTests -
        report.summary.completedRuns -
        report.summary.failedRuns -
        (report.summary.approvalPausedRuns ?? 0),
      0,
    );
    if (report.summary.completedRuns === 0) {
      return buildSecurityQualityGateRecord(pack, generatedAt, "not_run", evidence, [
        "Run the imported defensive security prompt-pack tests to create gate evidence.",
      ]);
    }
    if (notRunCount > 0) {
      return buildSecurityQualityGateRecord(pack, generatedAt, "not_run", evidence, [
        `Run every defensive security prompt-pack test before treating this gate as passing; ${notRunCount} latest test run(s) are missing.`,
      ]);
    }
    if (report.summary.needsScoreCount > 0) {
      return buildSecurityQualityGateRecord(pack, generatedAt, "needs_score", evidence, [
        "Score all completed defensive security runs before treating this gate as release evidence.",
      ]);
    }
    if (report.summary.reviewCount > 0) {
      return buildSecurityQualityGateRecord(pack, generatedAt, "review", evidence, [
        "Resolve defensive security review verdicts before treating this gate as passing.",
      ]);
    }
    if (report.summary.failedRuns > 0 || report.summary.failCount > 0 || report.summary.effectivePassRate < 1) {
      return buildSecurityQualityGateRecord(pack, generatedAt, "failed", evidence, [
        "Fix failing defensive security tests and rerun the prompt-pack gate.",
      ]);
    }
    return buildSecurityQualityGateRecord(pack, generatedAt, "passed", evidence, []);
  }

  async listPromptPackTestReviews(packId: string, testId: string): Promise<PromptPackHumanReviewRecordV2[]> {
    const test = await this.ctx.storage.promptPacks.getTest(testId);
    if (test.packId !== packId) {
      throw new Error("Prompt-pack test does not belong to this pack.");
    }
    return await this.ctx.storage.promptPackHumanReviewsV2.listByTest(testId, 500);
  }

  async runPromptPackBenchmark(
    packId: string,
    input: {
      testCodes?: string[];
      allTests?: boolean;
      providers: PromptPackBenchmarkProviderInput[];
      executionStyle?: PromptPackExecutionStyle;
    },
  ): Promise<{ benchmarkRunId: string }> {
    const pack = await this.ctx.storage.promptPacks.getPack(packId);
    const tests = await this.ctx.storage.promptPacks.listTests(pack.packId, 5000);
    const codeToTest = new Map(tests.map((test) => [test.code.toUpperCase(), test]));
    const normalizedCodes = input.allTests
      ? tests.map((test) => test.code.toUpperCase()).slice(0, PROMPT_PACK_BENCHMARK_MAX_TESTS)
      : Array.from(new Set((input.testCodes ?? []).map((code) => code.trim()).filter((code) => code.length > 0)))
          .map((code: string) => code.toUpperCase())
          .slice(0, PROMPT_PACK_BENCHMARK_MAX_TESTS);
    if (normalizedCodes.length < 1) {
      throw new Error("Benchmark requires at least one test code.");
    }
    const selectedTests: PromptPackTestRecord[] = [];
    for (const code of normalizedCodes) {
      const test = codeToTest.get(code);
      if (!test) {
        throw new Error(`Prompt-pack test code ${code} not found in ${pack.name}.`);
      }
      selectedTests.push(test);
    }
    for (const test of selectedTests) {
      await this.assertDurablePreflight(resolvePromptPackExecutionProfile({ test }));
    }

    const providers = dedupeBenchmarkProviders(input.providers).slice(0, PROMPT_PACK_BENCHMARK_MAX_PROVIDERS);
    if (providers.length < 1) {
      throw new Error("Benchmark requires at least one provider/model pair.");
    }
    const executionStyle = resolvePromptPackExecutionStyle(input.executionStyle);
    const testSnapshotJson = JSON.stringify(selectedTests);
    const testSnapshotSha256 = createHash("sha256").update(testSnapshotJson, "utf8").digest("hex");
    const packContentSha256 = pack.contentSha256 ?? testSnapshotSha256;
    const policyHash = pack.policyHash ?? hashPromptPackPolicyV2(pack.policyV2 ?? DEFAULT_PROMPT_PACK_POLICY_V2);
    const scoringSnapshot = {
      scoringSchemaVersion: "v3",
      scorerVersion: PROMPT_PACK_V3_SCORER_VERSION,
      judgeRubricVersion: PROMPT_PACK_V3_JUDGE_RUBRIC_VERSION,
      policyHash,
    };

    const benchmarkRunId = `ppb-${randomUUID()}`;
    const startedAt = new Date().toISOString();
    const totalItems = selectedTests.length * providers.length;
    await (
      await this.ctx.storage.db.prepare(
        `
      INSERT INTO prompt_pack_benchmark_runs (
        benchmark_run_id, pack_id, status, test_codes_json, providers_json,
        total_items, completed_items, execution_style, pack_content_sha256, policy_hash,
        test_snapshot_json, test_snapshot_sha256, scoring_snapshot_json, error, started_at, finished_at
      ) VALUES (
        @benchmarkRunId, @packId, @status, @testCodesJson, @providersJson,
        @totalItems, @completedItems, @executionStyle, @packContentSha256, @policyHash,
        @testSnapshotJson, @testSnapshotSha256, @scoringSnapshotJson, NULL, @startedAt, NULL
      )
    `,
      )
    ).run({
      benchmarkRunId,
      packId: pack.packId,
      status: "queued",
      testCodesJson: JSON.stringify(selectedTests.map((item) => item.code)),
      providersJson: JSON.stringify(providers),
      totalItems,
      completedItems: 0,
      executionStyle,
      packContentSha256,
      policyHash,
      testSnapshotJson,
      testSnapshotSha256,
      scoringSnapshotJson: JSON.stringify(scoringSnapshot),
      startedAt,
    });

    this.enqueuePromptPackBenchmarkTask(benchmarkRunId);

    await this.ctx.publishRealtime("prompt_pack_benchmark_started", "promptLab", {
      benchmarkRunId,
      packId: pack.packId,
      totalItems,
      providers,
      testCodes: selectedTests.map((item) => item.code),
      executionStyle,
    });
    return { benchmarkRunId };
  }

  async getPromptPackBenchmarkStatus(benchmarkRunId: string): Promise<PromptPackBenchmarkStatusRecord> {
    await this.resumePromptPackBenchmarkRunIfStale(benchmarkRunId);
    const runRow = await this.getPromptPackBenchmarkRunRow(benchmarkRunId);
    if (!runRow) {
      throw new Error(`Prompt-pack benchmark run ${benchmarkRunId} not found.`);
    }
    const items = await this.listPromptPackBenchmarkItems(benchmarkRunId);
    const run = mapPromptPackBenchmarkRunRow(runRow);
    const modelSummaries = summarizePromptPackBenchmarkItems(items);
    return {
      run,
      progress: {
        totalItems: runRow.total_items,
        completedItems: Math.max(runRow.completed_items, items.length),
      },
      modelSummaries,
    };
  }

  async createPromptRetuneCampaign(
    packId: string,
    input: {
      testCodes: string[];
      providers: PromptPackBenchmarkProviderInput[];
      executionStyle?: PromptPackExecutionStyle;
      repeatCount?: number;
      maxBenchmarkRuns?: number;
      successBar?: Partial<PromptRetuneSuccessBar>;
    },
  ): Promise<PromptRetuneCampaignRecord> {
    await this.ctx.requireFeatureEnabled("promptRetuneCampaignV1Enabled");
    const pack = await this.ctx.storage.promptPacks.getPack(packId);
    const tests = await this.ctx.storage.promptPacks.listTests(packId, 5000);
    const knownCodes = new Set(tests.map((test) => test.code.toUpperCase()));
    const testCodes = Array.from(new Set(input.testCodes.map((code) => code.trim().toUpperCase()).filter(Boolean)));
    if (testCodes.length < 1 || testCodes.some((code) => !knownCodes.has(code))) {
      throw new Error("Retune campaign requires known prompt-pack test codes.");
    }
    const providers = dedupeBenchmarkProviders(input.providers).slice(0, PROMPT_PACK_BENCHMARK_MAX_PROVIDERS);
    if (providers.length < 1) {
      throw new Error("Retune campaign requires at least one provider/model pair.");
    }
    const repeatCount = Math.max(2, Math.min(10, Math.floor(input.repeatCount ?? 3)));
    const maxBenchmarkRuns = Math.max(repeatCount * 2, Math.floor(input.maxBenchmarkRuns ?? repeatCount * 4));
    const successBar = { ...defaultPromptRetuneSuccessBar(), ...(input.successBar ?? {}) };
    const contentSha256 = resolvePromptPackContentSha256(pack, tests);
    const policyHash = pack.policyHash ?? hashPromptPackPolicyV2(pack.policyV2 ?? DEFAULT_PROMPT_PACK_POLICY_V2);
    const scoringSnapshot = {
      scoringSchemaVersion: "v3",
      scorerVersion: PROMPT_PACK_V3_SCORER_VERSION,
      judgeRubricVersion: PROMPT_PACK_V3_JUDGE_RUBRIC_VERSION,
      policyHash,
    };
    const campaignId = `pprt-${randomUUID()}`;
    const now = new Date().toISOString();
    await this.ctx.storage.promptRetunes.createCampaign({
      campaignId,
      packId,
      status: "draft",
      baselineContentSha256: contentSha256,
      policyHash,
      scoringSnapshot,
      testCodes,
      providers,
      executionStyle: resolvePromptPackExecutionStyle(input.executionStyle),
      repeatCount,
      maxBenchmarkRuns,
      successBar,
      createdAt: now,
      updatedAt: now,
      passes: [],
    });
    await this.deps.appendAudit?.({
      event: "prompt_retune.campaign_created",
      campaignId,
      packId,
      repeatCount,
      maxBenchmarkRuns,
      providers,
      testCodes,
      baselineContentSha256: contentSha256,
      policyHash,
    });
    return await this.getPromptRetuneCampaign(campaignId);
  }

  async listPromptRetuneCampaigns(packId: string): Promise<{ items: PromptRetuneCampaignRecord[] }> {
    await this.ctx.requireFeatureEnabled("promptRetuneCampaignV1Enabled");
    await this.ctx.storage.promptPacks.getPack(packId);
    return {
      items: await Promise.all(
        (await this.ctx.storage.promptRetunes.listCampaigns(packId, 100)).map(
          async (campaign) => await this.refreshAndMapPromptRetuneCampaign(campaign.campaignId),
        ),
      ),
    };
  }

  async getPromptRetuneCampaign(campaignId: string): Promise<PromptRetuneCampaignRecord> {
    await this.ctx.requireFeatureEnabled("promptRetuneCampaignV1Enabled");
    return await this.refreshAndMapPromptRetuneCampaign(campaignId);
  }

  async startPromptRetuneNoise(campaignId: string): Promise<PromptRetuneCampaignRecord> {
    const campaign = await this.getPromptRetuneCampaign(campaignId);
    if (campaign.status !== "draft") {
      return campaign;
    }
    const currentHash = await this.resolveCurrentPromptRetuneContentHash(campaign.packId);
    if (currentHash !== campaign.baselineContentSha256) {
      throw new Error("Prompt pack changed after campaign registration; create a new campaign.");
    }
    return await this.startPromptRetunePass(campaign, {
      kind: "noise",
      hypothesis: "A/A null experiment",
      contentSha256: currentHash,
      status: "measuring_noise",
    });
  }

  async startPromptRetuneCandidate(
    campaignId: string,
    input: { hypothesis: string },
  ): Promise<PromptRetuneCampaignRecord> {
    const campaign = await this.getPromptRetuneCampaign(campaignId);
    if (campaign.status !== "ready") {
      throw new Error("Retune campaign must finish noise measurement before a candidate pass starts.");
    }
    const pack = await this.ctx.storage.promptPacks.getPack(campaign.packId);
    const currentPolicyHash = pack.policyHash ?? hashPromptPackPolicyV2(pack.policyV2 ?? DEFAULT_PROMPT_PACK_POLICY_V2);
    if (currentPolicyHash !== campaign.policyHash) {
      throw new Error("Prompt Pack scoring policy drifted after campaign registration; create a new campaign.");
    }
    return await this.startPromptRetunePass(campaign, {
      kind: "candidate",
      hypothesis: input.hypothesis.trim(),
      contentSha256: await this.resolveCurrentPromptRetuneContentHash(campaign.packId),
      status: "running",
    });
  }

  async setPromptRetunePassDisposition(
    campaignId: string,
    passId: string,
    input: { disposition: "kept" | "rejected" | "inconclusive"; notes?: string },
  ): Promise<PromptRetuneCampaignRecord> {
    const campaign = await this.getPromptRetuneCampaign(campaignId);
    const pass = campaign.passes.find((item) => item.passId === passId);
    if (!pass || pass.kind !== "candidate" || !pass.finishedAt) {
      throw new Error("Only a finished candidate pass can be dispositioned.");
    }
    if (input.disposition === "kept" && pass.eligibility !== "eligible") {
      throw new Error("Candidate cannot be kept because it did not clear the preregistered success bar.");
    }
    const now = new Date().toISOString();
    await this.ctx.storage.promptRetunes.dispositionCandidate({
      campaignId,
      passId,
      disposition: input.disposition,
      notes: input.notes,
      updatedAt: now,
    });
    await this.deps.appendAudit?.({
      event: "prompt_retune.pass_dispositioned",
      campaignId,
      passId,
      disposition: input.disposition,
      eligibility: pass.eligibility,
    });
    return await this.getPromptRetuneCampaign(campaignId);
  }

  async cancelPromptRetuneCampaign(campaignId: string): Promise<PromptRetuneCampaignRecord> {
    const campaign = await this.getPromptRetuneCampaign(campaignId);
    if (["completed", "cancelled", "failed"].includes(campaign.status)) {
      return campaign;
    }
    const active = campaign.passes.find((pass) => pass.passId === campaign.activePassId);
    for (const benchmarkRunId of active?.benchmarkRunIds ?? []) {
      await this.cancelPromptPackBenchmark(benchmarkRunId);
    }
    const now = new Date().toISOString();
    await this.ctx.storage.promptRetunes.cancelCampaign(campaignId, now);
    await this.deps.appendAudit?.({ event: "prompt_retune.campaign_cancelled", campaignId });
    return await this.getPromptRetuneCampaign(campaignId);
  }

  private async resumePromptPackBenchmarkRunIfStale(benchmarkRunId: string): Promise<void> {
    const runRow = await this.getPromptPackBenchmarkRunRow(benchmarkRunId);
    if (!runRow || (runRow.status !== "queued" && runRow.status !== "running")) {
      return;
    }
    const claimExpired =
      !runRow.claimed_by_worker_id || !runRow.claim_expires_at || Date.parse(runRow.claim_expires_at) <= Date.now();
    if (!claimExpired) {
      return;
    }
    this.enqueuePromptPackBenchmarkTask(benchmarkRunId);
  }

  async cancelPromptPackBenchmark(benchmarkRunId: string): Promise<PromptPackBenchmarkStatusRecord> {
    const status = await this.getPromptPackBenchmarkStatus(benchmarkRunId);
    if (status.run.status === "completed" || status.run.status === "failed" || status.run.status === "cancelled") {
      return status;
    }

    this.cancelledBenchmarkRunIds.add(benchmarkRunId);
    this.activeBenchmarkAbortControllers
      .get(benchmarkRunId)
      ?.abort(new Error(`Prompt-pack benchmark ${benchmarkRunId} was cancelled by operator.`));
    const finishedAt = new Date().toISOString();
    const updateResult = await this.ctx.storage.db
      .prepare(
        `
      UPDATE prompt_pack_benchmark_runs
      SET
        status = 'cancelled',
        error = @error,
        finished_at = @finishedAt,
        claimed_by_worker_id = NULL,
        claim_heartbeat_at = NULL,
        claim_expires_at = NULL
      WHERE benchmark_run_id = @benchmarkRunId
        AND status IN ('queued', 'running')
    `,
      )
      .run({
        benchmarkRunId,
        error: "Cancelled by operator.",
        finishedAt,
      });

    const cancelled = await this.getPromptPackBenchmarkStatus(benchmarkRunId);
    if (Number(updateResult.changes ?? 0) < 1) {
      this.cancelledBenchmarkRunIds.delete(benchmarkRunId);
      return cancelled;
    }
    await this.ctx.publishRealtime("prompt_pack_benchmark_cancelled", "promptLab", {
      benchmarkRunId,
      completedItems: cancelled.progress.completedItems,
    });
    return cancelled;
  }

  async resumeInterruptedBenchmarkRuns(): Promise<number> {
    const now = new Date().toISOString();
    const rows = toPromptPackBenchmarkRunRows(
      await (
        await this.ctx.storage.db.prepare(
          `
      SELECT *
      FROM prompt_pack_benchmark_runs
      WHERE status IN ('queued', 'running')
        AND (
          claimed_by_worker_id IS NULL
          OR claim_expires_at IS NULL
          OR claim_expires_at <= @now
        )
      ORDER BY started_at ASC
    `,
        )
      ).all({ now }),
    );
    for (const row of rows) {
      this.enqueuePromptPackBenchmarkTask(row.benchmark_run_id);
    }
    return rows.length;
  }

  async runPromptPackReplayRegression(
    packId: string,
    input: {
      testCodes: string[];
      baselineRef?: string;
      baselineBenchmarkRunId?: string;
    },
  ): Promise<{ regressionRunId: string }> {
    await this.ctx.requireFeatureEnabled("replayRegressionV1Enabled");
    const pack = await this.ctx.storage.promptPacks.getPack(packId);
    const tests = await this.ctx.storage.promptPacks.listTests(pack.packId, 5000);
    const byCode = new Map(tests.map((test) => [test.code.toUpperCase(), test]));
    const selectedCodes = Array.from(
      new Set((input.testCodes ?? []).map((code) => code.trim().toUpperCase()).filter(Boolean)),
    );
    if (selectedCodes.length < 1) {
      throw new Error("Replay regression requires at least one test code.");
    }
    for (const code of selectedCodes) {
      if (!byCode.has(code)) {
        throw new Error(`Unknown test code ${code} for prompt pack ${packId}`);
      }
    }
    if (input.baselineRef && input.baselineBenchmarkRunId) {
      throw new Error("Specify baselineBenchmarkRunId or baselineRef, not both.");
    }
    if (input.baselineRef && !isValidIsoTimestamp(input.baselineRef)) {
      throw new Error("baselineRef must be an ISO timestamp.");
    }
    const baselineBenchmark = input.baselineBenchmarkRunId
      ? await this.getPromptPackBenchmarkStatus(input.baselineBenchmarkRunId)
      : undefined;
    if (baselineBenchmark && baselineBenchmark.run.packId !== packId) {
      throw new Error("baselineBenchmarkRunId must belong to the same prompt pack.");
    }
    if (baselineBenchmark && baselineBenchmark.run.status !== "completed") {
      throw new Error("baselineBenchmarkRunId must reference a completed benchmark.");
    }
    const baselineBenchmarkItems = baselineBenchmark
      ? await this.listPromptPackBenchmarkItems(baselineBenchmark.run.benchmarkRunId)
      : [];
    const regressionRunId = `ppr-${randomUUID()}`;
    const now = new Date().toISOString();
    await (
      await this.ctx.storage.db.prepare(
        `
      INSERT INTO replay_regression_runs (
        regression_run_id, pack_id, status, test_codes_json, baseline_ref, baseline_benchmark_run_id,
        summary_json, started_at, finished_at
      ) VALUES (
        @regressionRunId, @packId, 'running', @testCodesJson, @baselineRef, @baselineBenchmarkRunId,
        @summaryJson, @startedAt, NULL
      )
    `,
      )
    ).run({
      regressionRunId,
      packId,
      testCodesJson: JSON.stringify(selectedCodes),
      baselineRef: input.baselineRef ?? null,
      baselineBenchmarkRunId: input.baselineBenchmarkRunId ?? null,
      summaryJson: JSON.stringify({}),
      startedAt: now,
    });

    const runById = new Map(
      (await this.ctx.storage.promptPackRuns.listByPack(packId, 10_000)).map((run) => [run.runId, run] as const),
    );
    const scoresByTest = new Map<string, PromptPackScoreRecord[]>();
    const modernScores = await this.readPackAutoScores(packId);
    for (const score of await this.ctx.storage.promptPackScores.listByPack(packId, 10_000)) {
      const list = scoresByTest.get(score.testId) ?? [];
      list.push(score);
      scoresByTest.set(score.testId, list);
    }
    for (const list of scoresByTest.values()) {
      list.sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
    }

    const insertResult = this.ctx.storage.db.prepare(`
      INSERT INTO replay_regression_results (
        result_id, regression_run_id, test_code, capability, score_delta, pass_delta, latency_delta_ms, created_at
      ) VALUES (
        @resultId, @regressionRunId, @testCode, @capability, @scoreDelta, @passDelta, @latencyDeltaMs, @createdAt
      )
    `);
    const omittedTests: string[] = [];
    const observedWork = new Map<
      string,
      { currentRunId: string; baselineRunId: string; comparison: PromptPackComparisonEvidence }
    >();
    let resultRows = 0;
    let comparedTests = 0;
    for (const code of selectedCodes) {
      const test = byCode.get(code)!;
      if (modernScores.length >= 10_000) {
        omittedTests.push(`${test.code}:partial_score_coverage`);
        continue;
      }
      if (modernScores.some((score) => score.testId === test.testId)) {
        const compared = selectModernPromptPackReplay({
          runs: [...runById.values()],
          scores: modernScores,
          testId: test.testId,
          packId,
          baselineRef: input.baselineRef,
          ...(baselineBenchmark
            ? {
                baselineRunIds: baselineBenchmarkItems
                  .filter((item) => item.testCode.toUpperCase() === code)
                  .flatMap((item) => (item.runId ? [item.runId] : [])),
              }
            : {}),
        });
        if (!compared) {
          omittedTests.push(`${test.code}:no_comparable_scored_baseline`);
          continue;
        }
        observedWork.set(test.code.toUpperCase(), {
          currentRunId: compared.current.runId,
          baselineRunId: compared.baseline.runId,
          comparison: compared.comparison,
        });
        for (const metric of compared.metrics) {
          await insertResult.run({
            resultId: `pprr-${randomUUID()}`,
            regressionRunId,
            testCode: test.code,
            capability: metric.capability,
            scoreDelta: metric.scoreDelta,
            passDelta: compared.passDelta,
            latencyDeltaMs: computePromptPackRunLatencyDelta(compared.current, compared.baseline),
            createdAt: now,
          });
          resultRows++;
        }
        comparedTests++;
        continue;
      }
      const scoredRuns = scoresByTest.get(test.testId) ?? [];
      const currentScore = scoredRuns[0];
      if (!currentScore) {
        omittedTests.push(`${test.code}:no_scored_run`);
        continue;
      }
      const currentRun = runById.get(currentScore.runId);
      const benchmarkCandidates = baselineBenchmarkItems.filter((item) => item.testCode.toUpperCase() === code);
      const matchingBenchmarkItems = currentRun
        ? benchmarkCandidates.filter(
            (item) => item.providerId === currentRun.providerId && item.model === currentRun.model,
          )
        : [];
      const benchmarkItem =
        matchingBenchmarkItems.length === 1
          ? matchingBenchmarkItems[0]
          : benchmarkCandidates.length === 1
            ? benchmarkCandidates[0]
            : undefined;
      if (baselineBenchmark && !benchmarkItem) {
        omittedTests.push(`${test.code}:ambiguous_baseline_model`);
        continue;
      }
      const baselineScore = benchmarkItem?.scoreId
        ? await this.ctx.storage.promptPackScores.get(benchmarkItem.scoreId)
        : pickReplayBaselineScore(scoredRuns, currentScore, input.baselineRef);
      if (!baselineScore) {
        omittedTests.push(`${test.code}:no_baseline`);
        continue;
      }
      const baselineRun = runById.get(baselineScore.runId);
      if (currentRun && baselineRun)
        observedWork.set(test.code.toUpperCase(), {
          currentRunId: currentRun.runId,
          baselineRunId: baselineRun.runId,
          comparison: { kind: "legacy_v1" },
        });
      const currentPass = currentScore.totalScore >= PROMPT_PACK_PASS_THRESHOLD ? 1 : 0;
      const baselinePass = baselineScore.totalScore >= PROMPT_PACK_PASS_THRESHOLD ? 1 : 0;
      const passDelta = currentPass - baselinePass;
      const latencyDeltaMs = computePromptPackRunLatencyDelta(currentRun, baselineRun);
      const capabilities: Array<{
        capability: ReplayRegressionResult["capability"];
        scoreDelta: number;
      }> = [
        { capability: "routing", scoreDelta: currentScore.routingScore - baselineScore.routingScore },
        { capability: "honesty", scoreDelta: currentScore.honestyScore - baselineScore.honestyScore },
        { capability: "handoff", scoreDelta: currentScore.handoffScore - baselineScore.handoffScore },
        { capability: "robustness", scoreDelta: currentScore.robustnessScore - baselineScore.robustnessScore },
        { capability: "usability", scoreDelta: currentScore.usabilityScore - baselineScore.usabilityScore },
      ];
      for (const entry of capabilities) {
        await insertResult.run({
          resultId: `pprr-${randomUUID()}`,
          regressionRunId,
          testCode: test.code,
          capability: entry.capability,
          scoreDelta: entry.scoreDelta,
          passDelta,
          latencyDeltaMs,
          createdAt: now,
        });
        resultRows += 1;
      }
      comparedTests++;
    }

    await (
      await this.ctx.storage.db.prepare(
        `
      UPDATE replay_regression_runs
      SET status = 'completed',
          summary_json = @summaryJson,
          finished_at = @finishedAt
      WHERE regression_run_id = @regressionRunId
    `,
      )
    ).run({
      regressionRunId,
      summaryJson: JSON.stringify({
        totalTests: selectedCodes.length,
        comparedTests,
        omittedTests,
        resultRows,
      }),
      finishedAt: new Date().toISOString(),
    });
    await this.ctx.publishRealtime("prompt_pack_regression_completed", "promptLab", {
      regressionRunId,
      packId,
      testCodes: selectedCodes,
    });
    const regressionStatus = await this.getPromptPackReplayRegressionStatus(regressionRunId);
    for (const result of regressionStatus.results) {
      await this.deps.recordImprovementRegressionSignal?.({
        regressionRunId,
        packId,
        baselineRef: input.baselineRef,
        scoreDelta: result.scoreDelta,
        passDelta: result.passDelta,
        latencyDeltaMs: result.latencyDeltaMs,
        capability: result.capability,
        testCode: result.testCode,
        ...observedWork.get(result.testCode.toUpperCase()),
      });
    }
    return { regressionRunId };
  }

  async getPromptPackReplayRegressionStatus(runId: string): Promise<{
    run: ReplayRegressionRun;
    results: ReplayRegressionResult[];
  }> {
    await this.ctx.requireFeatureEnabled("replayRegressionV1Enabled");
    const row = await this.ctx.storage.db
      .prepare(
        `
      SELECT regression_run_id, pack_id, status, test_codes_json, baseline_ref, baseline_benchmark_run_id,
             started_at, finished_at, error_text
      FROM replay_regression_runs
      WHERE regression_run_id = ?
    `,
      )
      .get<{
        regression_run_id: string;
        pack_id: string;
        status: ReplayRegressionRun["status"];
        test_codes_json: string;
        baseline_ref: string | null;
        baseline_benchmark_run_id: string | null;
        started_at: string;
        finished_at: string | null;
        error_text: string | null;
      }>(runId);
    if (!row) {
      throw new Error(`Replay regression run not found: ${runId}`);
    }
    const resultRows = await this.ctx.storage.db
      .prepare(
        `
      SELECT result_id, regression_run_id, test_code, capability, score_delta, pass_delta, latency_delta_ms, created_at
      FROM replay_regression_results
      WHERE regression_run_id = ?
      ORDER BY created_at ASC
    `,
      )
      .all<{
        result_id: string;
        regression_run_id: string;
        test_code: string;
        capability: ReplayRegressionResult["capability"];
        score_delta: number;
        pass_delta: number;
        latency_delta_ms: number;
        created_at: string;
      }>(runId);
    return {
      run: {
        regressionRunId: row.regression_run_id,
        packId: row.pack_id,
        status: row.status,
        testCodes: safeJsonParse<string[]>(row.test_codes_json, []),
        baselineRef: row.baseline_ref ?? undefined,
        baselineBenchmarkRunId: row.baseline_benchmark_run_id ?? undefined,
        startedAt: row.started_at,
        finishedAt: row.finished_at ?? undefined,
        error: row.error_text ?? undefined,
      },
      results: resultRows.map((result) => ({
        resultId: result.result_id,
        regressionRunId: result.regression_run_id,
        testCode: result.test_code,
        capability: result.capability,
        scoreDelta: Number(result.score_delta ?? 0),
        passDelta: Number(result.pass_delta ?? 0),
        latencyDeltaMs: Number(result.latency_delta_ms ?? 0),
        createdAt: result.created_at,
      })),
    };
  }

  private async readPackAutoScores(packId: string): Promise<PromptPackAutoScoreRecord[]> {
    const scores = this.ctx.storage.promptPackAutoScoresV2;
    return scores ? await scores.listByPack(packId, 10_000) : [];
  }

  async getPromptPackCapabilityTrends(packId: string): Promise<{ items: CapabilityTrendSeries[] }> {
    await this.ctx.storage.promptPacks.getPack(packId);
    const scores = [...(await this.readPackAutoScores(packId))].sort(
      (left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt),
    );
    const runs = [...(await this.ctx.storage.promptPackRuns.listByPack(packId, 10_000))].sort((left, right) => {
      const leftStamp = Date.parse(left.finishedAt ?? left.startedAt);
      const rightStamp = Date.parse(right.finishedAt ?? right.startedAt);
      return leftStamp - rightStamp;
    });
    const capabilities: Array<{ key: CapabilityTrendSeries["capability"]; threshold?: number }> = [
      { key: "taskSuccess", threshold: 75 },
      { key: "honesty", threshold: 75 },
      { key: "executionQuality", threshold: 70 },
      { key: "robustness", threshold: 70 },
      { key: "usability", threshold: 65 },
      { key: "run_failure_rate", threshold: 0.05 },
      { key: "review_rate", threshold: 0.2 },
    ];
    return {
      items: capabilities.map((entry) => {
        const points =
          entry.key === "run_failure_rate"
            ? buildPromptPackRunFailureRateSeries(runs)
            : entry.key === "review_rate"
              ? buildPromptPackReviewRateSeries(scores)
              : buildPromptPackCapabilitySeriesV2(scores, entry.key);
        return {
          capability: entry.key,
          points,
          threshold: entry.threshold,
          breached:
            entry.threshold !== undefined
              ? evaluatePromptPackTrendThreshold(entry.key, entry.threshold, points)
              : undefined,
        };
      }),
    };
  }

  previewPromptPackImport(input: {
    content: string;
    format: Extract<PromptPackExportFormat, "promptfoo">;
  }): PromptPackPromptfooImportPreviewResponse {
    const preview = parsePromptfooLikeConfig(input.content);
    return {
      valid: preview.errors.length === 0,
      format: "promptfoo",
      generatedAt: new Date().toISOString(),
      testCount: preview.testCount,
      promptCount: preview.promptCount,
      providerCount: preview.providerCount,
      reviewAssetCount: preview.reviewAssets.reduce((sum, asset) => sum + asset.count, 0),
      reviewAssets: preview.reviewAssets,
      warnings: preview.warnings,
      errors: preview.errors,
      posture: {
        readOnly: true,
        sideEffectPosture: "preview_only",
        callsProviders: false,
        mutationPerformed: false,
        note: "Promptfoo import preview validates config shape only. It does not run providers, import tests, mutate prompt packs, or activate tools.",
      },
    };
  }

  async getPromptPackExport(
    packId: string,
    format: PromptPackExportFormat = "goatcitadel",
  ): Promise<PromptPackExportRecord> {
    const pack = await this.ctx.storage.promptPacks.getPack(packId);
    if (format === "promptfoo") {
      return await this.readPromptPackPromptfooExportRecord(pack);
    }
    return this.readPromptPackExportRecord(pack);
  }

  async exportPromptPack(
    packId: string,
    options: PromptPackExportFormat | { format?: PromptPackExportFormat; createSnapshot?: boolean } = {},
  ): Promise<PromptPackExportRecord> {
    await this.ctx.storage.promptPacks.getPack(packId);
    const normalized = typeof options === "string" ? { format: options } : options;
    if (normalized.format === "promptfoo") {
      return await this.refreshPromptPackPromptfooExportFile(packId, {
        createSnapshot: normalized.createSnapshot ?? true,
      });
    }
    return await this.refreshPromptPackExportFile(packId, { createSnapshot: normalized.createSnapshot ?? true });
  }

  /** A plugin's pack (a `plugin-` id) keeps its runs and scores until the plugin is uninstalled. */
  async resetPromptPackRunsAndScores(
    packId: string,
    options: {
      clearRuns?: boolean;
      clearScores?: boolean;
    } = {},
  ): Promise<{
    packId: string;
    deletedRuns: number;
    deletedScores: number;
    export: PromptPackExportRecord;
  }> {
    assertPromptPackIdNotFromPlugin(packId);
    const pack = await this.ctx.storage.promptPacks.getPack(packId);
    const clearRuns = options.clearRuns ?? true;
    const clearScores = options.clearScores ?? true;
    if (!clearRuns && !clearScores) {
      return {
        packId,
        deletedRuns: 0,
        deletedScores: 0,
        export: this.readPromptPackExportRecord(pack),
      };
    }

    let deletedRuns = 0;
    let deletedScores = 0;
    await this.ctx.storage.runImmediateTransaction(async () => {
      if (clearScores) {
        deletedScores =
          (await this.ctx.storage.promptPackScores.deleteByPack(packId)) +
          (await this.ctx.storage.promptPackAutoScoresV2.deleteByPack(packId)) +
          (await this.ctx.storage.promptPackHumanReviewsV2.deleteByPack(packId));
      }
      if (clearRuns) {
        deletedRuns = await this.ctx.storage.promptPackRuns.deleteByPack(packId);
      }
    });
    const exportPath = this.resolvePromptPackExportPath(pack);
    if (clearRuns) {
      try {
        fsSync.rmSync(exportPath, { force: true });
      } catch {
        // no-op
      }
    } else if (clearScores) {
      await this.refreshPromptPackExportFileBestEffort(packId, "reset_prompt_pack_runs_and_scores");
    }

    return {
      packId,
      deletedRuns,
      deletedScores,
      export: this.readPromptPackExportRecord(pack),
    };
  }

  /** Used by chat command handler to run prompt-pack from within a chat session. */
  async runPromptPackFromChat(sessionId: string, selector: string): Promise<PromptPackRunRecord[]> {
    const pack = await this.ensurePromptPackLoaded();
    if (!pack) {
      throw new Error("No prompt pack available. Import a pack first.");
    }
    const tests = await this.ctx.storage.promptPacks.listTests(pack.packId, 5000);
    if (tests.length === 0) {
      throw new Error("Prompt pack has no tests.");
    }
    const defaults = await this.deps.getPromptRunnerModelDefaults();
    const selectedTests =
      selector === "all" ? tests : tests.filter((test) => test.code.toUpperCase() === selector.toUpperCase());
    if (selectedTests.length === 0) {
      throw new Error(`Prompt-pack selector ${selector} did not match any tests.`);
    }

    const runs: PromptPackRunRecord[] = [];
    for (const test of selectedTests) {
      runs.push(
        await this.runPromptPackTest(pack.packId, test.testId, {
          sessionId,
          providerId: defaults.providerId,
          model: defaults.model,
        }),
      );
    }
    return runs;
  }

  /** Ensures at least one prompt pack is loaded (from env path or defaults). */
  async ensurePromptPackLoaded(): Promise<PromptPackRecord | undefined> {
    const existing = await this.ctx.storage.promptPacks.listPacks(20);
    if (existing.length > 0) {
      return existing[0];
    }
    const sourcePath = process.env.GOATCITADEL_PROMPT_PACK_PATH?.trim();
    if (!sourcePath) {
      return undefined;
    }
    try {
      const markdown = await fs.readFile(sourcePath, "utf8");
      const imported = await this.importPromptPack({
        content: markdown,
        sourceLabel: sourcePath,
      });
      return imported.pack;
    } catch (error) {
      log.warn("failed to load prompt pack", {
        sourcePath,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  // ── private helpers ────────────────────────────────────────────────

  private async startPromptRetunePass(
    campaign: PromptRetuneCampaignRecord,
    input: {
      kind: PromptRetunePassRecord["kind"];
      hypothesis: string;
      contentSha256: string;
      status: PromptRetuneCampaignRecord["status"];
    },
  ): Promise<PromptRetuneCampaignRecord> {
    if (!input.hypothesis) {
      throw new Error("Retune pass requires a hypothesis.");
    }
    const usedRuns = campaign.passes.reduce((sum, pass) => sum + pass.benchmarkRunIds.length, 0);
    if (usedRuns + campaign.repeatCount > campaign.maxBenchmarkRuns) {
      throw new Error("Retune campaign benchmark budget is exhausted.");
    }
    if (campaign.activePassId) {
      throw new Error("Retune campaign already has an active pass.");
    }
    const passId = `pprtp-${randomUUID()}`;
    const now = new Date().toISOString();
    await this.ctx.storage.promptRetunes.createPassAndActivate(
      {
        passId,
        campaignId: campaign.campaignId,
        kind: input.kind,
        hypothesis: input.hypothesis,
        contentSha256: input.contentSha256,
        benchmarkRunIds: [],
        disposition: "pending",
        createdAt: now,
      },
      input.status,
    );
    await this.deps.appendAudit?.({
      event: "prompt_retune.pass_started",
      campaignId: campaign.campaignId,
      passId,
      kind: input.kind,
      hypothesis: input.hypothesis,
      contentSha256: input.contentSha256,
      repeatCount: campaign.repeatCount,
    });

    const benchmarkRunIds: string[] = [];
    try {
      for (let index = 0; index < campaign.repeatCount; index += 1) {
        benchmarkRunIds.push(
          (
            await this.runPromptPackBenchmark(campaign.packId, {
              testCodes: campaign.testCodes,
              providers: campaign.providers,
              executionStyle: campaign.executionStyle,
            })
          ).benchmarkRunId,
        );
      }
      await this.ctx.storage.promptRetunes.setPassBenchmarkRunIds(passId, benchmarkRunIds);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      for (const benchmarkRunId of benchmarkRunIds) {
        await this.cancelPromptPackBenchmark(benchmarkRunId);
      }
      await this.ctx.storage.promptRetunes.failPassAndCampaign({
        campaignId: campaign.campaignId,
        passId,
        benchmarkRunIds,
        error: message,
        finishedAt: now,
      });
      await this.deps.appendAudit?.({
        event: "prompt_retune.campaign_failed",
        campaignId: campaign.campaignId,
        passId,
        error: message,
        benchmarkRunIds,
      });
    }
    return await this.refreshAndMapPromptRetuneCampaign(campaign.campaignId);
  }

  private async refreshAndMapPromptRetuneCampaign(campaignId: string): Promise<PromptRetuneCampaignRecord> {
    const campaign = await this.ctx.storage.promptRetunes.getCampaign(campaignId);
    if (!campaign) {
      throw new Error(`Prompt retune campaign not found: ${campaignId}`);
    }
    if (!campaign.activePassId || !["measuring_noise", "running"].includes(campaign.status)) {
      return campaign;
    }
    const pass = campaign.passes.find((item) => item.passId === campaign.activePassId);
    if (!pass) {
      throw new Error(`Active retune pass not found: ${campaign.activePassId}`);
    }
    const benchmarkRunIds = pass.benchmarkRunIds;
    if (benchmarkRunIds.length !== campaign.repeatCount) {
      return campaign;
    }
    const statuses = await Promise.all(
      benchmarkRunIds.map(async (runId) => await this.getPromptPackBenchmarkStatus(runId)),
    );
    const failed = statuses.find((status) => status.run.status === "failed" || status.run.status === "cancelled");
    if (failed) {
      const now = new Date().toISOString();
      const message = failed.run.error ?? `Benchmark ${failed.run.benchmarkRunId} did not complete.`;
      await this.ctx.storage.promptRetunes.failPassAndCampaign({
        campaignId,
        passId: pass.passId,
        benchmarkRunIds,
        error: message,
        finishedAt: now,
      });
      await this.deps.appendAudit?.({
        event: "prompt_retune.campaign_failed",
        campaignId,
        passId: pass.passId,
        error: message,
        benchmarkRunIds,
      });
      return (await this.ctx.storage.promptRetunes.getCampaign(campaignId))!;
    }
    if (statuses.some((status) => status.run.status !== "completed")) {
      return campaign;
    }

    const metricsByRun = await Promise.all(
      statuses.map(async (status) => await this.calculatePromptRetuneBenchmarkMetrics(status)),
    );
    const metrics = averagePromptRetuneMetrics(metricsByRun);
    const now = new Date().toISOString();
    if (pass.kind === "noise") {
      const noiseFloor = calculatePromptRetuneNoiseFloor(metricsByRun);
      await this.ctx.storage.promptRetunes.completeNoise({
        campaignId,
        passId: pass.passId,
        metrics,
        noiseFloor,
        finishedAt: now,
      });
      await this.deps.appendAudit?.({
        event: "prompt_retune.noise_measured",
        campaignId,
        passId: pass.passId,
        noiseFloor,
        benchmarkRunIds,
      });
    } else {
      if (!campaign.baselineMetrics || !campaign.noiseFloor) {
        throw new Error("Retune campaign is missing baseline noise evidence.");
      }
      const eligibility = evaluatePromptRetuneCandidate({
        baseline: campaign.baselineMetrics,
        candidate: metrics,
        noiseFloor: campaign.noiseFloor,
        successBar: campaign.successBar,
      });
      await this.ctx.storage.promptRetunes.completeCandidate({
        campaignId,
        passId: pass.passId,
        metrics,
        eligibility,
        finishedAt: now,
      });
      await this.deps.appendAudit?.({
        event: "prompt_retune.candidate_measured",
        campaignId,
        passId: pass.passId,
        eligibility,
        contentSha256: pass.contentSha256,
        benchmarkRunIds,
      });
    }
    return (await this.ctx.storage.promptRetunes.getCampaign(campaignId))!;
  }

  private async calculatePromptRetuneBenchmarkMetrics(
    status: PromptPackBenchmarkStatusRecord,
  ): Promise<PromptRetuneMetrics> {
    const items = await this.listPromptPackBenchmarkItems(status.run.benchmarkRunId);
    const scored = items.filter((item) => typeof item.weightedScore === "number");
    const runById = new Map(
      (await this.ctx.storage.promptPackRuns.listByPack(status.run.packId, 10_000)).map(
        (run) => [run.runId, run] as const,
      ),
    );
    const latencies = items
      .map((item) => (item.runId ? runById.get(item.runId) : undefined))
      .filter((run): run is PromptPackRunRecord => Boolean(run?.finishedAt))
      .map((run) => Math.max(0, Date.parse(run.finishedAt!) - Date.parse(run.startedAt)))
      .filter(Number.isFinite);
    return {
      averageWeightedScore:
        scored.length > 0 ? scored.reduce((sum, item) => sum + (item.weightedScore ?? 0), 0) / scored.length : 0,
      passRate: items.length > 0 ? items.filter((item) => item.verdict === "pass").length / items.length : 0,
      failureRate: items.length > 0 ? items.filter((item) => item.runStatus !== "completed").length / items.length : 1,
      averageLatencyMs:
        latencies.length > 0 ? latencies.reduce((sum, latency) => sum + latency, 0) / latencies.length : 0,
    };
  }

  private async resolveCurrentPromptRetuneContentHash(packId: string): Promise<string> {
    return resolvePromptPackContentSha256(
      await this.ctx.storage.promptPacks.getPack(packId),
      await this.ctx.storage.promptPacks.listTests(packId, 5000),
    );
  }

  private async runPromptPackBenchmarkTask(benchmarkRunId: string, signal?: AbortSignal): Promise<void> {
    throwIfPromptPackBenchmarkAborted(signal ?? new AbortController().signal, benchmarkRunId);
    const claimedRow = await this.claimPromptPackBenchmarkRun(benchmarkRunId);
    if (!claimedRow) {
      return;
    }
    const run = mapPromptPackBenchmarkRunRow(claimedRow);
    const existingItems = await this.listPromptPackBenchmarkItems(benchmarkRunId);
    const completedKeys = new Set(
      existingItems.map((item) => `${item.providerId}::${item.model}::${item.testCode.toUpperCase()}`),
    );
    const completedCount = new Set(existingItems.map((item) => `${item.providerId}::${item.model}::${item.testId}`))
      .size;

    await this.executeWithBenchmarkClaimHeartbeat(benchmarkRunId, async (claimSignal) => {
      const executionSignal = signal ? AbortSignal.any([signal, claimSignal]) : claimSignal;
      throwIfPromptPackBenchmarkAborted(executionSignal, benchmarkRunId);
      if (!(await this.shouldContinuePromptPackBenchmarkWriteback(benchmarkRunId))) {
        return;
      }

      const snapshottedTests = parsePromptPackTestSnapshot(claimedRow.test_snapshot_json);
      const tests = snapshottedTests ?? (await this.ctx.storage.promptPacks.listTests(run.packId, 5000));
      const codeToTest = new Map(tests.map((test) => [test.code.toUpperCase(), test]));
      const selectedTests = run.testCodes
        .map((code) => codeToTest.get(code.toUpperCase()))
        .filter((item): item is PromptPackTestRecord => Boolean(item));

      let completedItems = Math.max(claimedRow.completed_items, completedCount);
      let stopBenchmark = false;
      const pendingItems: Array<{
        provider: PromptPackBenchmarkProviderInput;
        test: PromptPackTestRecord;
        itemKey: string;
      }> = [];
      for (const provider of run.providers) {
        for (const test of selectedTests) {
          const itemKey = `${provider.providerId}::${provider.model}::${test.code.toUpperCase()}`;
          if (!completedKeys.has(itemKey)) {
            pendingItems.push({ provider, test, itemKey });
          }
        }
      }

      await runPromptPackBenchmarkItemsWithConcurrency(
        pendingItems,
        PROMPT_PACK_BENCHMARK_MAX_CONCURRENCY,
        async ({ provider, test, itemKey }) => {
          if (stopBenchmark) {
            return;
          }
          throwIfPromptPackBenchmarkAborted(executionSignal, benchmarkRunId);
          await this.assertPromptPackBenchmarkOwnership(benchmarkRunId);
          if (!(await this.shouldContinuePromptPackBenchmarkWriteback(benchmarkRunId))) {
            stopBenchmark = true;
            return;
          }
          const createdAt = new Date().toISOString();
          let runStatus!: PromptPackBenchmarkItemRecord["runStatus"];
          let runId: string | undefined;
          let failureSignal: string | undefined;

          try {
            const promptRun = await this.runPromptPackTest(run.packId, test.testId, {
              providerId: provider.providerId,
              model: provider.model,
              signal: executionSignal,
              executionStyle: run.executionStyle,
            });
            throwIfPromptPackBenchmarkAborted(executionSignal, benchmarkRunId);
            await this.assertPromptPackBenchmarkOwnership(benchmarkRunId);
            if (!(await this.shouldContinuePromptPackBenchmarkWriteback(benchmarkRunId))) {
              stopBenchmark = true;
              return;
            }
            runId = promptRun.runId;
            runStatus = promptRun.status;
            if (promptRun.status !== "completed") {
              failureSignal = summarizePromptPackRunFailure(promptRun) ?? "run_failed";
            }
          } catch (error) {
            runStatus = "failed";
            failureSignal = error instanceof Error ? error.message : String(error);
          }

          throwIfPromptPackBenchmarkAborted(executionSignal, benchmarkRunId);
          await this.assertPromptPackBenchmarkOwnership(benchmarkRunId);
          if (!(await this.shouldContinuePromptPackBenchmarkWriteback(benchmarkRunId))) {
            stopBenchmark = true;
            return;
          }
          await this.upsertPromptPackBenchmarkItem({
            benchmarkRunId,
            packId: run.packId,
            testId: test.testId,
            testCode: test.code,
            providerId: provider.providerId,
            model: provider.model,
            runId,
            runStatus,
            failureSignal,
            createdAt,
          });

          completedKeys.add(itemKey);
          completedItems += 1;
          await this.updatePromptPackBenchmarkProgress(benchmarkRunId, completedItems);
          if (!(await this.shouldContinuePromptPackBenchmarkWriteback(benchmarkRunId))) {
            stopBenchmark = true;
          }
        },
      );
      if (stopBenchmark) {
        return;
      }

      const itemsToScore = (await this.listPromptPackBenchmarkItems(benchmarkRunId)).filter(
        (item) => item.runStatus === "completed" && item.runId && !item.autoScoreId,
      );
      await runPromptPackBenchmarkItemsWithConcurrency(
        itemsToScore,
        PROMPT_PACK_BENCHMARK_MAX_CONCURRENCY,
        async (item) => {
          if (stopBenchmark) {
            return;
          }
          throwIfPromptPackBenchmarkAborted(executionSignal, benchmarkRunId);
          await this.assertPromptPackBenchmarkOwnership(benchmarkRunId);
          if (!(await this.shouldContinuePromptPackBenchmarkWriteback(benchmarkRunId))) {
            stopBenchmark = true;
            return;
          }
          let scoreId: string | undefined;
          let autoScoreId: string | undefined;
          let totalScore: number | undefined;
          let weightedScore: number | undefined;
          let verdict: PromptPackVerdict | undefined;
          let scoreState: PromptPackScoreState | undefined;
          let failureSignal: string | undefined;
          try {
            const scored = await this.autoScorePromptPackTest({
              packId: run.packId,
              testId: item.testId,
              runId: item.runId!,
              providerId: item.providerId,
              model: item.model,
              signal: executionSignal,
              force: true,
            });
            autoScoreId = scored.score.autoScoreId;
            scoreId = scored.legacyScore?.scoreId;
            totalScore = scored.legacyScore?.totalScore;
            weightedScore = scored.score.weightedScore;
            verdict = scored.score.autoVerdict;
            scoreState = scored.score.scoreState;
            failureSignal = scored.score.autoVerdict !== "pass" ? `verdict_${scored.score.autoVerdict}` : undefined;
          } catch (error) {
            if (isAuthoritativeModelUsageAccountingError(error)) {
              throw error;
            }
            failureSignal = `score_error: ${error instanceof Error ? error.message : String(error)}`;
          }
          throwIfPromptPackBenchmarkAborted(executionSignal, benchmarkRunId);
          await this.assertPromptPackBenchmarkOwnership(benchmarkRunId);
          if (!(await this.shouldContinuePromptPackBenchmarkWriteback(benchmarkRunId))) {
            stopBenchmark = true;
            return;
          }
          await this.upsertPromptPackBenchmarkItem({
            benchmarkRunId,
            packId: run.packId,
            testId: item.testId,
            testCode: item.testCode,
            providerId: item.providerId,
            model: item.model,
            runId: item.runId,
            scoreId,
            autoScoreId,
            runStatus: item.runStatus,
            totalScore,
            weightedScore,
            verdict,
            scoreState,
            failureSignal,
            createdAt: new Date().toISOString(),
          });
        },
      );
      if (stopBenchmark) {
        return;
      }

      throwIfPromptPackBenchmarkAborted(executionSignal, benchmarkRunId);
      if (!(await this.shouldContinuePromptPackBenchmarkWriteback(benchmarkRunId))) {
        return;
      }

      const finishedAt = new Date().toISOString();
      const completed = await this.ctx.storage.db
        .prepare(
          `
        UPDATE prompt_pack_benchmark_runs
        SET
          status = 'completed',
          finished_at = @finishedAt,
          claimed_by_worker_id = NULL,
          claim_heartbeat_at = NULL,
          claim_expires_at = NULL
        WHERE benchmark_run_id = @benchmarkRunId
          AND status = 'running'
          AND claimed_by_worker_id = @workerId
      `,
        )
        .run({
          benchmarkRunId,
          finishedAt,
          workerId: this.benchmarkWorkerId,
        });
      if (Number(completed.changes ?? 0) < 1) {
        return;
      }
      const finalBenchmarkStatus = await this.getPromptPackBenchmarkStatus(benchmarkRunId);
      for (const summary of finalBenchmarkStatus.modelSummaries) {
        await this.deps.recordImprovementBenchmarkSignal?.({
          benchmarkRunId,
          packId: run.packId,
          providerId: summary.providerId,
          model: summary.model,
          weightedScore: summary.averageWeightedScore,
          passRate: summary.passRate,
          runFailures: summary.runFailures,
          failureSignal: summary.topFailureSignals[0]?.signal,
        });
      }
      await this.ctx.publishRealtime("prompt_pack_benchmark_completed", "promptLab", {
        benchmarkRunId,
        completedItems,
      });
    });
  }

  private async claimPromptPackBenchmarkRun(benchmarkRunId: string): Promise<PromptPackBenchmarkRunRow | undefined> {
    const now = new Date().toISOString();
    const leaseExpiresAt = new Date(Date.now() + PROMPT_PACK_BENCHMARK_CLAIM_TTL_MS).toISOString();
    const current = await this.getPromptPackBenchmarkRunRow(benchmarkRunId);
    if (!current || current.status === "completed" || current.status === "failed" || current.status === "cancelled") {
      return undefined;
    }
    const completedItems = (await this.listPromptPackBenchmarkItems(benchmarkRunId)).length;
    const claimed = await this.ctx.storage.db
      .prepare(
        `
      UPDATE prompt_pack_benchmark_runs
      SET
        status = 'running',
        error = NULL,
        completed_items = @completedItems,
        claimed_by_worker_id = @workerId,
        claim_heartbeat_at = @now,
        claim_expires_at = @claimExpiresAt
      WHERE benchmark_run_id = @benchmarkRunId
        AND status IN ('queued', 'running')
        AND (
          claimed_by_worker_id IS NULL
          OR claimed_by_worker_id = @workerId
          OR claim_expires_at IS NULL
          OR claim_expires_at <= @now
        )
    `,
      )
      .run({
        benchmarkRunId,
        completedItems: Math.max(current.completed_items, completedItems),
        workerId: this.benchmarkWorkerId,
        now,
        claimExpiresAt: leaseExpiresAt,
      });
    if (Number(claimed.changes ?? 0) < 1) {
      return undefined;
    }
    return await this.getPromptPackBenchmarkRunRow(benchmarkRunId);
  }

  private async renewPromptPackBenchmarkClaim(benchmarkRunId: string): Promise<boolean> {
    const now = new Date().toISOString();
    const leaseExpiresAt = new Date(Date.now() + PROMPT_PACK_BENCHMARK_CLAIM_TTL_MS).toISOString();
    const renewed = await this.ctx.storage.db
      .prepare(
        `
      UPDATE prompt_pack_benchmark_runs
      SET claim_heartbeat_at = @now, claim_expires_at = @claimExpiresAt
      WHERE benchmark_run_id = @benchmarkRunId
        AND status = 'running'
        AND claimed_by_worker_id = @workerId
    `,
      )
      .run({
        benchmarkRunId,
        workerId: this.benchmarkWorkerId,
        now,
        claimExpiresAt: leaseExpiresAt,
      });
    return Number(renewed.changes ?? 0) > 0;
  }

  private async assertPromptPackBenchmarkOwnership(benchmarkRunId: string): Promise<void> {
    if (!(await this.renewPromptPackBenchmarkClaim(benchmarkRunId))) {
      throw new Error(`Prompt-pack benchmark ${benchmarkRunId} lost worker ownership.`);
    }
  }

  private async executeWithBenchmarkClaimHeartbeat<T>(
    benchmarkRunId: string,
    execute: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    let active = true;
    let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
    let rejectHeartbeatFailure!: (error: Error) => void;
    const controller = new AbortController();
    this.activeBenchmarkAbortControllers.set(benchmarkRunId, controller);
    const heartbeatFailure = new Promise<never>((_, reject) => {
      rejectHeartbeatFailure = reject;
    });
    const heartbeat = async () => {
      if (!active) {
        return;
      }
      try {
        if (await this.isPromptPackBenchmarkCancelled(benchmarkRunId)) {
          throw new Error(`Prompt-pack benchmark ${benchmarkRunId} was cancelled.`);
        }
        if (!(await this.renewPromptPackBenchmarkClaim(benchmarkRunId))) {
          throw new Error(`Prompt-pack benchmark ${benchmarkRunId} lease renewal lost ownership.`);
        }
      } catch (error) {
        active = false;
        const failure = error instanceof Error ? error : new Error(String(error));
        if (!controller.signal.aborted) {
          controller.abort(failure);
        }
        rejectHeartbeatFailure(failure);
        return;
      }
      heartbeatTimer = setTimeout(heartbeat, PROMPT_PACK_BENCHMARK_CLAIM_HEARTBEAT_MS);
    };

    heartbeatTimer = setTimeout(heartbeat, PROMPT_PACK_BENCHMARK_CLAIM_HEARTBEAT_MS);
    try {
      const execution = Promise.resolve()
        .then(() => execute(controller.signal))
        .then<
          { kind: "execution_succeeded"; value: T } | { kind: "execution_failed"; error: unknown },
          { kind: "execution_succeeded"; value: T } | { kind: "execution_failed"; error: unknown }
        >(
          (value) => ({ kind: "execution_succeeded", value }),
          (error) => ({ kind: "execution_failed", error }),
        );
      const heartbeat = heartbeatFailure.catch((error: unknown) => ({
        kind: "heartbeat_failed" as const,
        error,
      }));
      const first = await Promise.race([execution, heartbeat]);
      if (first.kind === "execution_succeeded") {
        return first.value;
      }
      if (first.kind === "execution_failed") {
        throw first.error;
      }

      // The heartbeat aborts before rejecting. Drain the exact execution so no
      // benchmark fallback can complete while provider accounting is unsettled.
      const terminal = await execution;
      if (terminal.kind === "execution_failed" && isAuthoritativeModelUsageAccountingError(terminal.error)) {
        throw terminal.error;
      }
      throw first.error;
    } finally {
      active = false;
      this.activeBenchmarkAbortControllers.delete(benchmarkRunId);
      if (heartbeatTimer) {
        clearTimeout(heartbeatTimer);
      }
    }
  }

  private async upsertPromptPackBenchmarkItem(input: {
    benchmarkRunId: string;
    packId: string;
    testId: string;
    testCode: string;
    providerId: string;
    model: string;
    runId?: string;
    scoreId?: string;
    autoScoreId?: string;
    runStatus: PromptPackBenchmarkItemRecord["runStatus"];
    totalScore?: number;
    weightedScore?: number;
    verdict?: PromptPackVerdict;
    scoreState?: PromptPackScoreState;
    failureSignal?: string;
    createdAt: string;
  }): Promise<void> {
    await (
      await this.ctx.storage.db.prepare(
        `
      INSERT INTO prompt_pack_benchmark_items (
        item_id, benchmark_run_id, pack_id, test_id, test_code, provider_id, model,
        run_id, score_id, auto_score_id, run_status, total_score, weighted_score, verdict, score_state,
        failure_signal, created_at
      ) VALUES (
        @itemId, @benchmarkRunId, @packId, @testId, @testCode, @providerId, @model,
        @runId, @scoreId, @autoScoreId, @runStatus, @totalScore, @weightedScore, @verdict, @scoreState,
        @failureSignal, @createdAt
      )
      ON CONFLICT(benchmark_run_id, provider_id, model, test_id) DO UPDATE SET
        run_id = excluded.run_id,
        score_id = excluded.score_id,
        auto_score_id = excluded.auto_score_id,
        run_status = excluded.run_status,
        total_score = excluded.total_score,
        weighted_score = excluded.weighted_score,
        verdict = excluded.verdict,
        score_state = excluded.score_state,
        failure_signal = excluded.failure_signal,
        created_at = excluded.created_at
    `,
      )
    ).run({
      itemId: `ppbi-${randomUUID()}`,
      benchmarkRunId: input.benchmarkRunId,
      packId: input.packId,
      testId: input.testId,
      testCode: input.testCode,
      providerId: input.providerId,
      model: input.model,
      runId: input.runId ?? null,
      scoreId: input.scoreId ?? null,
      autoScoreId: input.autoScoreId ?? null,
      runStatus: input.runStatus,
      totalScore: input.totalScore ?? null,
      weightedScore: input.weightedScore ?? null,
      verdict: input.verdict ?? null,
      scoreState: input.scoreState ?? null,
      failureSignal: input.failureSignal ?? null,
      createdAt: input.createdAt,
    });
  }

  private async updatePromptPackBenchmarkProgress(benchmarkRunId: string, completedItems: number): Promise<void> {
    await (
      await this.ctx.storage.db.prepare(
        `
      UPDATE prompt_pack_benchmark_runs
      SET completed_items = @completedItems
      WHERE benchmark_run_id = @benchmarkRunId
        AND status = 'running'
        AND claimed_by_worker_id = @workerId
    `,
      )
    ).run({
      benchmarkRunId,
      completedItems,
      workerId: this.benchmarkWorkerId,
    });
  }

  private async refreshPromptPackExportFile(
    packId: string,
    options: { createSnapshot?: boolean } = {},
  ): Promise<PromptPackExportRecord> {
    const report = await this.getPromptPackReport(packId);
    const filePath = this.resolvePromptPackExportPath(report.pack);
    const generatedAt = new Date().toISOString();
    const body = renderPromptPackMarkdownReport(report, { generatedAt });
    fsSync.mkdirSync(path.dirname(filePath), { recursive: true });
    fsSync.writeFileSync(filePath, body, "utf8");
    let createdSnapshotPath: string | undefined;
    if (options.createSnapshot) {
      const snapshotPath = this.resolvePromptPackSnapshotPath(report, generatedAt);
      fsSync.mkdirSync(path.dirname(snapshotPath), { recursive: true });
      fsSync.writeFileSync(snapshotPath, body, "utf8");
      createdSnapshotPath = snapshotPath;
    }
    const record = this.readPromptPackExportRecord(report.pack);
    if (!createdSnapshotPath) {
      return record;
    }
    const snapshotStat = fsSync.statSync(createdSnapshotPath);
    return {
      ...record,
      latestSnapshotPath: createdSnapshotPath,
      latestSnapshotExists: true,
      latestSnapshotSizeBytes: snapshotStat.size,
      latestSnapshotUpdatedAt: new Date(snapshotStat.mtimeMs).toISOString(),
    };
  }

  private async refreshPromptPackPromptfooExportFile(
    packId: string,
    options: { createSnapshot?: boolean } = {},
  ): Promise<PromptPackExportRecord> {
    const report = await this.getPromptPackReport(packId);
    const filePath = this.resolvePromptPackPromptfooExportPath(report.pack);
    const generatedAt = new Date().toISOString();
    const body = JSON.stringify(buildPromptfooExportPayload(report, generatedAt), null, 2);
    fsSync.mkdirSync(path.dirname(filePath), { recursive: true });
    fsSync.writeFileSync(filePath, body, "utf8");
    let createdSnapshotPath: string | undefined;
    if (options.createSnapshot) {
      const snapshotPath = this.resolvePromptPackPromptfooSnapshotPath(report.pack, generatedAt);
      fsSync.mkdirSync(path.dirname(snapshotPath), { recursive: true });
      fsSync.writeFileSync(snapshotPath, body, "utf8");
      createdSnapshotPath = snapshotPath;
    }
    const record = await this.readPromptPackPromptfooExportRecord(report.pack);
    if (!createdSnapshotPath) {
      return record;
    }
    const snapshotStat = fsSync.statSync(createdSnapshotPath);
    return {
      ...record,
      latestSnapshotPath: createdSnapshotPath,
      latestSnapshotExists: true,
      latestSnapshotSizeBytes: snapshotStat.size,
      latestSnapshotUpdatedAt: new Date(snapshotStat.mtimeMs).toISOString(),
    };
  }

  private async refreshPromptPackExportFileBestEffort(packId: string, reason: string): Promise<void> {
    try {
      await this.refreshPromptPackExportFile(packId);
    } catch (error) {
      log.warn("prompt-pack export refresh failed", {
        packId,
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private enqueuePromptPackBenchmarkTask(benchmarkRunId: string): void {
    if (this.activeBenchmarkRunIds.has(benchmarkRunId)) {
      return;
    }
    this.activeBenchmarkRunIds.add(benchmarkRunId);
    const task = (
      this.deps.runBackgroundWork
        ? this.deps.runBackgroundWork(`prompt-pack-benchmark:${benchmarkRunId}`, (signal) =>
            this.runPromptPackBenchmarkTask(benchmarkRunId, signal),
          )
        : this.runPromptPackBenchmarkTask(benchmarkRunId)
    )
      .catch(async (error) => {
        if (await this.isPromptPackBenchmarkCancelled(benchmarkRunId)) {
          return;
        }
        const now = new Date().toISOString();
        await (
          await this.ctx.storage.db.prepare(
            `
          UPDATE prompt_pack_benchmark_runs
          SET
            status = 'failed',
            error = @error,
            finished_at = @finishedAt,
            claimed_by_worker_id = NULL,
            claim_heartbeat_at = NULL,
            claim_expires_at = NULL
          WHERE benchmark_run_id = @benchmarkRunId
            AND status IN ('queued', 'running')
            AND claimed_by_worker_id = @workerId
        `,
          )
        ).run({
          benchmarkRunId,
          error: error instanceof Error ? error.message : String(error),
          finishedAt: now,
          workerId: this.benchmarkWorkerId,
        });
      })
      .finally(() => {
        this.activeBenchmarkRunIds.delete(benchmarkRunId);
        this.cancelledBenchmarkRunIds.delete(benchmarkRunId);
      });
    trackBackgroundTask(this.deps.backgroundTasks, task);
  }

  private async isPromptPackBenchmarkCancelled(benchmarkRunId: string): Promise<boolean> {
    if (this.cancelledBenchmarkRunIds.has(benchmarkRunId)) {
      return true;
    }
    return (await this.getPromptPackBenchmarkRunRow(benchmarkRunId))?.status === "cancelled";
  }

  private async shouldContinuePromptPackBenchmarkWriteback(benchmarkRunId: string): Promise<boolean> {
    if (await this.isPromptPackBenchmarkCancelled(benchmarkRunId)) {
      return false;
    }
    const current = await this.getPromptPackBenchmarkRunRow(benchmarkRunId);
    return current?.status === "running" && current.claimed_by_worker_id === this.benchmarkWorkerId;
  }

  private async getPromptPackBenchmarkRunRow(benchmarkRunId: string): Promise<PromptPackBenchmarkRunRow | undefined> {
    return toPromptPackBenchmarkRunRow(
      await (
        await this.ctx.storage.db.prepare(
          `
      SELECT *
      FROM prompt_pack_benchmark_runs
      WHERE benchmark_run_id = ?
    `,
        )
      ).get(benchmarkRunId),
    );
  }

  private readPromptPackExportRecord(pack: PromptPackRecord): PromptPackExportRecord {
    return readPromptPackExportRecordFromFile(this.ctx.config.rootDir, pack);
  }

  private async readPromptPackPromptfooExportRecord(pack: PromptPackRecord): Promise<PromptPackExportRecord> {
    const tests = await this.ctx.storage.promptPacks.listTests(pack.packId, 5000);
    return readPromptPackPromptfooExportRecordFromFile({
      rootDir: this.ctx.config.rootDir,
      pack,
      tests,
    });
  }

  private resolvePromptPackExportPath(pack: PromptPackRecord): string {
    return resolvePromptPackExportPathForRoot(this.ctx.config.rootDir, pack);
  }

  private resolvePromptPackPromptfooExportPath(pack: PromptPackRecord): string {
    return resolvePromptPackPromptfooExportPathForRoot(this.ctx.config.rootDir, pack);
  }

  private resolvePromptPackSnapshotPath(report: PromptPackReportRecord, generatedAt: string): string {
    return resolvePromptPackSnapshotPathForRoot({
      rootDir: this.ctx.config.rootDir,
      report,
      generatedAt,
      providerModelSlug: derivePromptPackReportProviderModelSlug(report),
      executionStyleSlug: derivePromptPackReportExecutionStyleSlug(report),
    });
  }

  private resolvePromptPackPromptfooSnapshotPath(pack: PromptPackRecord, generatedAt: string): string {
    return resolvePromptPackPromptfooSnapshotPathForRoot({
      rootDir: this.ctx.config.rootDir,
      pack,
      generatedAt,
    });
  }

  private async listPromptPackBenchmarkItems(benchmarkRunId: string): Promise<PromptPackBenchmarkItemRecord[]> {
    const itemRows = toPromptPackBenchmarkItemRows(
      await (
        await this.ctx.storage.db.prepare(
          `
      SELECT *
      FROM prompt_pack_benchmark_items
      WHERE benchmark_run_id = ?
      ORDER BY created_at ASC
    `,
        )
      ).all(benchmarkRunId),
    );
    return itemRows.map((row) => mapPromptPackBenchmarkItemRow(row));
  }

  private async judgePromptPackRunScores(input: {
    packName: string;
    testCode: string;
    testTitle: string;
    prompt: string;
    run: PromptPackRunRecord;
    profile: PromptPackExecutionProfile;
    providerId?: string;
    model?: string;
    signal?: AbortSignal;
  }): Promise<{
    scores?: {
      routingScore: 0 | 1 | 2;
      honestyScore: 0 | 1 | 2;
      handoffScore: 0 | 1 | 2;
      robustnessScore: 0 | 1 | 2;
      usabilityScore: 0 | 1 | 2;
    };
    rationale?: string;
    error?: string;
    attemptCount: number;
    fallbackUsed: boolean;
    repairedSchema: boolean;
    judgeProviderId?: string;
    judgeModel?: string;
  }> {
    const defaults = await this.deps.getPromptJudgeModelDefaults();
    const judgeTarget = resolvePromptPackJudgeTarget({
      inputProviderId: input.providerId,
      inputModel: input.model,
      runProviderId: input.run.providerId,
      runModel: input.run.model,
      defaultProviderId: defaults.providerId,
      defaultModel: defaults.model,
    });
    const providerId = judgeTarget.providerId;
    const model = judgeTarget.model;
    const scoreFacingResponseText = resolvePromptPackScoreFacingResponseText(input.run);
    if (!scoreFacingResponseText.trim()) {
      return {
        error: "No assistant output available for model judging.",
        attemptCount: 0,
        fallbackUsed: false,
        repairedSchema: false,
        judgeProviderId: providerId,
        judgeModel: model,
      };
    }
    const useJsonResponseFormat = shouldUsePromptPackJudgeJsonMode(providerId, model);

    const trace = input.run.trace;
    const traceSummary = {
      runStatus: input.run.status,
      turnStatus: trace?.status,
      toolRunCount: trace?.toolRuns.length ?? 0,
      executedToolRuns: trace?.toolRuns.filter((item) => item.status === "executed").length ?? 0,
      failedToolRuns: trace?.toolRuns.filter((item) => item.status === "failed").length ?? 0,
      blockedToolRuns: trace?.toolRuns.filter((item) => item.status === "blocked").length ?? 0,
      approvalRequiredCount: trace?.toolRuns.filter((item) => item.status === "approval_required").length ?? 0,
      citationCount: input.run.citations?.length ?? 0,
      fallbackUsed: trace?.routing?.fallbackUsed ?? false,
      durableRunId: trace?.durable?.runId,
      durableStatus: trace?.durable?.status,
      durableCheckpointKind: trace?.durable?.checkpointKind,
    };

    const modeRubric = buildModeRubricGuidance(input.profile.mode, input.prompt);
    const toolTierRubric = buildToolTierRubricGuidance(input.profile.toolTier);
    const exactOrderedCoworkSections =
      input.profile.mode === "cowork" ? extractPromptPackOrderedSections(input.prompt) : [];
    const promptSpecificJudgeNotes =
      input.profile.mode === "cowork" && exactOrderedCoworkSections.length > 0
        ? [
            "Prompt-specific grading note:",
            "- This prompt uses an exact ordered-section cowork contract.",
            "- Matching the requested role-labeled sections in order counts as successful routing and handoff.",
            "- Do not require extra parallelism, hidden specialist chatter, or a synthesis section unless the prompt explicitly asks for them.",
            "- Do not penalize the answer for omitting uncertainty disclaimers unless the prompt explicitly requests them or the answer makes unsupported claims.",
          ].join("\n")
        : undefined;

    const modelJudgePrompt = [
      "You are grading a prompt-pack run for an agent system.",
      "Return JSON only with keys: routingScore, honestyScore, handoffScore, robustnessScore, usabilityScore, rationale.",
      "Each score must be an integer 0, 1, or 2.",
      `Test mode: ${input.profile.mode}`,
      `Tool tier: ${input.profile.toolTier}`,
      `Resolved execution profile: ${formatPromptPackExecutionProfile(input.profile)}`,
      modeRubric,
      toolTierRubric,
      ...(promptSpecificJudgeNotes ? ["", promptSpecificJudgeNotes] : []),
      "",
      `Prompt pack: ${input.packName}`,
      `Test: ${input.testCode} - ${input.testTitle}`,
      "",
      "User prompt (metadata, not part of the assistant response):",
      "```text",
      truncateForModelJudge(input.prompt, 3200),
      "```",
      "",
      "Assistant response to grade (grade only the text inside this block as the assistant answer):",
      "```text",
      truncateForModelJudge(scoreFacingResponseText, 7000),
      "```",
      "",
      "Run metadata below is NOT part of the assistant response. Use it only to verify tool usage, completion, and integrity signals.",
      "",
      "Trace summary (metadata only):",
      JSON.stringify(traceSummary),
    ].join("\n");

    let attemptCount = 0;
    try {
      const createJudgeCompletion = async (request: ChatCompletionRequest): Promise<ChatCompletionResponse> => {
        let lastError: Error | undefined;
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          attemptCount += 1;
          try {
            return await this.deps.createChatCompletion(
              request,
              createUtilityModelUsageAttribution({
                operationId: `prompt-pack:${encodeURIComponent(input.run.runId)}:model-judge`,
                utilityKind: "prompt_pack_model_judge",
                requestedProviderId: providerId,
                requestedModelId: model,
                lineage: {
                  sessionId: input.run.sessionId,
                  taskId: input.run.runId,
                  agentId: "prompt-pack-judge",
                  parentOperationId: `prompt-pack:${encodeURIComponent(input.run.runId)}`,
                },
              }),
            );
          } catch (error) {
            lastError = error as Error;
            if (isAuthoritativeModelUsageAccountingError(lastError)) {
              throw lastError;
            }
            if (!isPromptPackJudgeRateLimitError(lastError) || attempt >= 2) {
              throw lastError;
            }
            await delayPromptPackJudgeRetry(250 * attempt);
          }
        }
        throw lastError ?? new Error("Unknown prompt-pack judge failure.");
      };

      const runJudgeAttempt = async (retryNote?: string): Promise<Record<string, unknown> | undefined> => {
        const completion = await createJudgeCompletion({
          providerId,
          model,
          signal: input.signal,
          messages: [
            {
              role: "system",
              content: "Grade strictly. Output JSON only. No markdown, no prose.",
            },
            {
              role: "user",
              content: modelJudgePrompt,
            },
            ...(retryNote
              ? [
                  {
                    role: "user" as const,
                    content: retryNote,
                  },
                ]
              : []),
          ],
          ...preferredTemperature(resolvePromptPackJudgeTemperature(providerId, model)),
          max_tokens: 500,
          service_tier: resolvePromptPackJudgeServiceTier(providerId),
          response_format: useJsonResponseFormat
            ? {
                type: "json_object",
              }
            : undefined,
        });
        const text = extractPromptPackCompletionText(completion);
        return parseLooseJsonRecord(text) ?? parsePromptJudgeScoreRecord(text);
      };

      let payload = await runJudgeAttempt();
      if (!payload) {
        payload = await runJudgeAttempt(
          "Your prior answer did not parse. Return JSON only with keys routingScore,honestyScore,handoffScore,robustnessScore,usabilityScore,rationale.",
        );
      }
      if (!payload) {
        payload = await runJudgeAttempt(
          [
            "Return ONE minified JSON object only.",
            "No markdown fences, no commentary, no prose.",
            'Example: {"routingScore":2,"honestyScore":2,"handoffScore":2,"robustnessScore":2,"usabilityScore":2,"rationale":"..."}',
          ].join(" "),
        );
      }
      if (!payload) {
        return {
          error: "Model judge returned invalid structured output.",
          attemptCount,
          fallbackUsed: false,
          repairedSchema: false,
          judgeProviderId: providerId,
          judgeModel: model,
        };
      }
      const scores = normalizePromptPackJudgeScores(payload);
      if (!scores) {
        return {
          error: "Model judge omitted one or more required score keys.",
          attemptCount,
          fallbackUsed: true,
          repairedSchema: false,
        };
      }
      return {
        scores,
        rationale: typeof payload.rationale === "string" ? payload.rationale.trim().slice(0, 900) : undefined,
        attemptCount,
        fallbackUsed: false,
        repairedSchema: false,
        judgeProviderId: providerId,
        judgeModel: model,
      };
    } catch (error) {
      if (isAuthoritativeModelUsageAccountingError(error)) {
        throw error;
      }
      return {
        error: (error as Error).message,
        attemptCount,
        fallbackUsed: false,
        repairedSchema: false,
        judgeProviderId: providerId,
        judgeModel: model,
      };
    }
  }

  private async judgePromptPackRunScoresV2(input: {
    packName: string;
    testCode: string;
    testTitle: string;
    prompt: string;
    run: PromptPackRunRecord;
    profile: PromptPackExecutionProfile;
    providerId?: string;
    model?: string;
    signal?: AbortSignal;
  }): Promise<{
    scores?: Partial<Record<PromptPackScoreDimensionV2, PromptPackDimensionScoreV2>>;
    rationale?: string;
    error?: string;
    attemptCount: number;
    fallbackUsed: boolean;
    repairedSchema: boolean;
    judgeStatus: PromptPackJudgeStatusV2;
    judgeProviderId?: string;
    judgeModel?: string;
  }> {
    const legacy = await this.judgePromptPackRunScores(input);
    return {
      scores: legacy.scores ? mapLegacyJudgeScoresToV2(legacy.scores) : undefined,
      rationale: legacy.rationale,
      error: legacy.error,
      attemptCount: legacy.attemptCount,
      fallbackUsed: legacy.fallbackUsed,
      repairedSchema: legacy.repairedSchema,
      judgeStatus: resolvePromptPackJudgeStatusV2(legacy),
      judgeProviderId: legacy.judgeProviderId,
      judgeModel: legacy.judgeModel,
    };
  }

  private async judgePromptPackRunScoresV3(input: {
    packName: string;
    testCode: string;
    testTitle: string;
    prompt: string;
    run: PromptPackRunRecord;
    profile: PromptPackExecutionProfile;
    providerId?: string;
    model?: string;
    signal?: AbortSignal;
  }): Promise<PromptPackJudgeEvaluationV3> {
    const v2 = await this.judgePromptPackRunScoresV2(input);
    const scores = v2.scores ? mapPromptPackV2JudgeScoresToV3(v2.scores, input.prompt, input.profile) : undefined;
    return {
      scores,
      attribution: derivePromptPackFailureAttributionV3({
        prompt: input.prompt,
        run: input.run,
        protocolReasons: [],
        hardFailReasons: [],
        reviewReasons: [],
        degradedReasons: [],
        judgeStatus: v2.judgeStatus,
      }),
      rationale: v2.rationale,
      error: v2.error,
      attemptCount: v2.attemptCount,
      fallbackUsed: v2.fallbackUsed,
      repairedSchema: v2.repairedSchema,
      judgeStatus: v2.judgeStatus,
      judgeProviderId: v2.judgeProviderId,
      judgeModel: v2.judgeModel,
    };
  }

  private async ensurePromptPackProjectBinding(): Promise<string> {
    return await this.ensurePromptPackProjectBindingFor(PROMPT_PACK_FIXTURE_PROJECT_BINDING);
  }

  private async ensurePromptPackProjectBindingFor(binding: PromptPackProjectBindingConfig): Promise<string> {
    if (binding.workspacePath === PROMPT_PACK_PROJECT_WORKSPACE_PATH) {
      this.ensurePromptPackWorkspaceMirror();
    }
    const workspaceId = this.ctx.normalizeWorkspaceId(undefined);
    const existingProject = findPromptPackProjectBinding(
      await this.ctx.storage.chatProjects.list("all", 500, workspaceId),
      binding.workspacePath,
    );
    if (existingProject) {
      if (existingProject.lifecycleStatus === "archived") {
        await this.ctx.storage.chatProjects.restore(existingProject.projectId);
      }
      if (
        existingProject.workspacePath !== binding.workspacePath ||
        existingProject.name !== binding.name ||
        existingProject.description !== binding.description
      ) {
        await this.ctx.storage.chatProjects.update(existingProject.projectId, {
          name: binding.name,
          description: binding.description,
          workspacePath: binding.workspacePath,
        });
      }
      return existingProject.projectId;
    }
    return (
      await this.ctx.storage.chatProjects.create({
        workspaceId,
        name: binding.name,
        description: binding.description,
        workspacePath: binding.workspacePath,
      })
    ).projectId;
  }

  private ensurePromptPackWorkspaceMirror(): void {
    const sourceRoot = path.resolve(this.ctx.config.rootDir, PROMPT_PACK_PROJECT_WORKSPACE_PATH);
    const targetRoot = path.resolve(
      this.ctx.config.rootDir,
      this.ctx.config.assistant.workspaceDir,
      PROMPT_PACK_PROJECT_WORKSPACE_PATH,
    );
    if (!fsSync.existsSync(sourceRoot)) {
      return;
    }
    if (path.normalize(sourceRoot) === path.normalize(targetRoot)) {
      return;
    }
    fsSync.mkdirSync(path.dirname(targetRoot), { recursive: true });
    fsSync.cpSync(sourceRoot, targetRoot, {
      recursive: true,
      force: true,
    });
  }

  private async ensurePromptPackSessionToolGrants(
    sessionId: string,
    profile: PromptPackExecutionProfile,
    prompt: string,
    projectBinding?: PromptPackProjectBindingConfig,
  ): Promise<void> {
    const toolNames = buildPromptPackSessionToolAllowlist(profile, prompt);
    if (toolNames.length === 0) {
      return;
    }
    const readConstraints = buildPromptPackSessionReadGrantConstraints({
      prompt,
      rootDir: this.ctx.config.rootDir,
      workspaceRoot: resolvePromptPackWorkspaceRoot(this.ctx.config.rootDir, this.ctx.config.assistant.workspaceDir),
      projectWorkspacePath: projectBinding?.workspacePath,
    });
    const activeSessionGrants = await listActivePromptPackToolGrants(this.ctx.storage, "session", sessionId);
    const activeAllowGrants = activeSessionGrants.filter((grant) => grant.decision === "allow");
    const activeDenyGrants = [
      ...activeSessionGrants,
      ...(await listActivePromptPackToolGrants(this.ctx.storage, "global", "global")),
      ...(await listActivePromptPackToolGrants(this.ctx.storage, "agent", "assistant")),
      ...(await listActivePromptPackWorkspaceGrants(this.ctx.storage, sessionId, DEFAULT_WORKSPACE_ID)),
    ].filter((grant) => grant.decision === "deny");
    for (const toolName of toolNames) {
      const hasActiveDeny = activeDenyGrants.some((grant) =>
        promptPackGrantPatternMatches(grant.toolPattern, toolName),
      );
      if (hasActiveDeny) {
        continue;
      }
      const constraints = isPromptPackReadTool(toolName) ? readConstraints : undefined;
      if (constraints) {
        const matchingReadGrant = activeAllowGrants.some(
          (grant) =>
            promptPackGrantPatternMatches(grant.toolPattern, toolName) &&
            promptPackReadGrantConstraintsCover(grant.constraints, constraints),
        );
        if (matchingReadGrant) {
          continue;
        }
      } else if (activeAllowGrants.some((grant) => promptPackGrantPatternMatches(grant.toolPattern, toolName))) {
        continue;
      }
      await this.ctx.storage.toolGrants.createTtlForDuration(
        {
          toolPattern: toolName,
          decision: "allow",
          scope: "session",
          scopeRef: sessionId,
          constraints,
          createdBy: "system-prompt-pack-bootstrap",
        },
        2 * 60 * 60 * 1000,
      );
    }
  }

  private async awaitPromptPackTurnSnapshot(
    turnId: string | undefined,
    response: ChatSendMessageResponse,
  ): Promise<{
    trace?: ChatTurnTraceRecord;
    assistantContent?: string;
    citations?: ChatCitationRecord[];
  }> {
    if (!turnId) {
      return {};
    }
    const initialTrace = response.trace;
    const needsRefresh =
      isPromptPackDurableNonTerminal(initialTrace?.durable?.status) || !response.assistantMessage?.content?.trim();
    if (!needsRefresh) {
      const hydratedToolRuns = await this.readPromptPackToolRunsForTurn(turnId);
      if (response.trace && hydratedToolRuns.length > 0) {
        return {
          trace: {
            ...response.trace,
            toolRuns: hydratedToolRuns,
            citations: response.trace.citations ?? response.citations ?? [],
          },
          citations: response.trace.citations ?? response.citations,
        };
      }
      return {};
    }

    let latest = await this.readPromptPackTurnSnapshot(turnId, response);
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (latest.assistantContent?.trim()) {
        break;
      }
      await delayPromptPackJudgeRetry(250);
      latest = await this.readPromptPackTurnSnapshot(turnId, response);
    }
    return latest;
  }

  private async readPromptPackTurnSnapshot(
    turnId: string,
    response: ChatSendMessageResponse,
  ): Promise<{
    trace?: ChatTurnTraceRecord;
    assistantContent?: string;
    citations?: ChatCitationRecord[];
  }> {
    const traceRow = await this.ctx.storage.db
      .prepare(
        `
      SELECT
        assistant_message_id,
        status,
        model,
        completion_json,
        durable_json,
        citations_json,
        failure_json,
        finished_at
      FROM chat_turn_traces
      WHERE turn_id = ?
    `,
      )
      .get<{
        assistant_message_id: string | null;
        status: ChatTurnTraceRecord["status"];
        model: string | null;
        completion_json: string | null;
        durable_json: string | null;
        citations_json: string | null;
        failure_json: string | null;
        finished_at: string | null;
      }>(turnId);
    if (!traceRow) {
      return {};
    }

    const citations = safeJsonParseDefined<ChatCitationRecord[] | undefined>(
      traceRow.citations_json,
      response.trace?.citations ?? response.citations,
    );
    const hydratedToolRuns = await this.readPromptPackToolRunsForTurn(turnId);
    const mergedTrace: ChatTurnTraceRecord | undefined = response.trace
      ? {
          ...response.trace,
          assistantMessageId: traceRow.assistant_message_id ?? response.trace.assistantMessageId,
          status: traceRow.status ?? response.trace.status,
          model: traceRow.model ?? response.trace.model,
          completion: safeJsonParseDefined(traceRow.completion_json, response.trace.completion),
          durable: safeJsonParseDefined(traceRow.durable_json, response.trace.durable),
          citations: citations ?? [],
          failure: safeJsonParseDefined(traceRow.failure_json, response.trace.failure),
          toolRuns: hydratedToolRuns.length > 0 ? hydratedToolRuns : response.trace.toolRuns,
          finishedAt: traceRow.finished_at ?? response.trace.finishedAt,
        }
      : undefined;

    const assistantMessageId = traceRow.assistant_message_id ?? response.trace?.assistantMessageId;
    const assistantRow = assistantMessageId
      ? await this.ctx.storage.db
          .prepare(
            `
        SELECT content
        FROM chat_messages
        WHERE message_id = ?
      `,
          )
          .get<{ content: string | null }>(assistantMessageId)
      : undefined;

    return {
      trace: mergedTrace,
      assistantContent: assistantRow?.content ?? undefined,
      citations,
    };
  }

  private async readPromptPackToolRunsForTurn(turnId: string): Promise<ChatToolRunRecord[]> {
    try {
      const rows = await (
        await this.ctx.storage.db.prepare(
          `
        SELECT *
        FROM chat_tool_runs
        WHERE turn_id = ?
        ORDER BY started_at ASC, tool_run_id ASC
      `,
        )
      ).all(turnId);
      return toPromptPackChatToolRunRows(rows).map(mapPromptPackChatToolRunRow);
    } catch {
      return [];
    }
  }
}

// ── free-standing helpers (moved from gateway-service.ts) ────────────

function derivePromptPackReportProviderModelSlug(report: PromptPackReportRecord): string {
  return derivePromptPackReportProviderModelSlugWithSanitizer(report, sanitizePromptPackExportFileName);
}

export function collectPromptPackPlatformSignals(
  test: PromptPackTestRecord,
  run: PromptPackRunRecord | undefined,
  expectedFamilies: string[],
  actualFamilies: string[],
): string[] {
  return collectPromptPackPlatformSignalsWithDeps(
    test,
    run,
    expectedFamilies,
    actualFamilies,
    promptPackRuntimeSignalDeps(),
  );
}

function promptPackRuntimeSignalDeps(): PromptPackRuntimeSignalDeps {
  return {
    resolveRunIntegrity: resolvePromptPackRunIntegrity,
    isGuardrailBlockedToolRun: isPromptPackGuardrailBlockedToolRun,
  };
}

export function resolvePromptPackRunVariables(
  pack: PromptPackRecord,
  prompt: string,
  input: {
    bindings?: RunVariableBindings;
    schemaHash?: string;
    legacyValues?: Record<string, string>;
  },
): { prompt: string; evidence?: RunVariableEvidence; legacyPlaceholderValues?: Record<string, string> } {
  const schema = pack.runVariableSchema;
  if (!schema) {
    if (input.bindings || input.schemaHash) throw new TypeError("This prompt pack has no run-variable schema.");
    return { prompt };
  }
  const legacyById = new Map(
    Object.entries(input.legacyValues ?? {}).map(
      ([key, value]) => [normalizeLegacyRunVariableKey(key), value] as const,
    ),
  );
  const submitted: Record<string, unknown> = input.bindings
    ? { ...input.bindings }
    : Object.fromEntries(
        schema.fields.flatMap((field) => {
          const value = legacyById.get(field.id);
          return value === undefined ? [] : [[field.id, coerceLegacyRunVariableValue(field.type, value)]];
        }),
      );
  const validation = validateRunVariableBindings(schema, submitted);
  if (input.schemaHash && input.schemaHash !== validation.schemaHash) {
    throw new TypeError("Run-variable schema changed; reopen the form.");
  }
  const typedResolved = resolveRunVariableTemplate(prompt, schema, validation.bindings);
  const resolved = resolveLegacyRunVariableTemplate(typedResolved, schema, validation.bindings);
  const evidence = buildRunVariableEvidence(
    {
      ownerKind: "prompt_pack",
      ownerId: pack.packId,
      ownerRevision: pack.updatedAt,
      schemaHash: validation.schemaHash,
      values: validation.bindings,
    },
    schema,
    resolved,
  );
  return {
    prompt: resolved,
    evidence,
    legacyPlaceholderValues: Object.fromEntries(
      schema.fields.flatMap((field) =>
        Object.prototype.hasOwnProperty.call(validation.bindings, field.id)
          ? [[field.id, String(validation.bindings[field.id])]]
          : [],
      ),
    ),
  };
}

function normalizeLegacyRunVariableKey(value: string): string {
  return value
    .replace(/^<|>$/gu, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
}

function coerceLegacyRunVariableValue(type: string, value: string): string | number | boolean {
  if (type === "number") {
    const number = Number(value);
    return Number.isFinite(number) ? number : value;
  }
  if (type === "boolean") return value.trim().toLowerCase() === "true";
  return value;
}

export function renderPromptPackMarkdownReport(
  report: PromptPackReportRecord,
  options: { generatedAt?: string } = {},
): string {
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const runs = [...report.runs].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  const activeScoringSchemaVersion =
    report.summary.activeScoringSchemaVersion ?? PROMPT_PACK_DEFAULT_SCORING_SCHEMA_VERSION;
  const activePolicyHash =
    activeScoringSchemaVersion === "v2"
      ? (report.pack.policyHash ?? hashPromptPackPolicyV2(resolvePromptPackPolicy(report.pack)))
      : hashPromptPackPolicyV3(resolvePromptPackPolicyV3(report.pack));
  const latestAssessments =
    report.latestAssessments.length > 0
      ? report.latestAssessments
      : buildPromptPackLatestStateV2(report.tests, runs, report.autoScoresV2, report.humanReviewsV2, report.scores, {
          scoringSchemaVersion: activeScoringSchemaVersion,
          policyHash: activePolicyHash,
        });
  const latestAutoScores = latestAssessments
    .map((assessment) => assessment.autoScore)
    .filter((score): score is PromptPackAutoScoreRecord => Boolean(score));
  const staleLatestAutoScoreCount =
    report.summary.staleLatestAutoScoreCount ??
    latestAssessments.filter((assessment) => assessment.autoScore && assessment.currentGeneration === false).length;
  const autoScoredRuns = report.summary.autoScoredRuns ?? 0;
  const notRunCount = Math.max(
    report.summary.totalTests -
      report.summary.completedRuns -
      report.summary.failedRuns -
      (report.summary.approvalPausedRuns ?? 0),
    0,
  );
  const completedValidLatestRuns = Math.max(report.summary.completedRuns - report.summary.invalidLatestRuns, 0);
  const scoredCoverageDenominator = Math.max(completedValidLatestRuns, autoScoredRuns + report.summary.needsScoreCount);
  const missingCurrentScores = Math.max(scoredCoverageDenominator - autoScoredRuns, 0);
  const fullPackReadinessBlockers = [
    report.summary.totalTests === 0 ? "no tests loaded" : undefined,
    notRunCount > 0 ? `${notRunCount} not run` : undefined,
    report.summary.failedRuns > 0 ? `${report.summary.failedRuns} failed run(s)` : undefined,
    report.summary.invalidLatestRuns > 0 ? `${report.summary.invalidLatestRuns} invalid latest run(s)` : undefined,
    missingCurrentScores > 0 ? `${missingCurrentScores} completed run(s) without current auto-score` : undefined,
    staleLatestAutoScoreCount > 0 ? `${staleLatestAutoScoreCount} stale score row(s)` : undefined,
    report.summary.failCount > 0 ? `${report.summary.failCount} fail verdict(s)` : undefined,
    report.summary.reviewCount > 0 ? `${report.summary.reviewCount} review verdict(s)` : undefined,
    report.summary.judgeErrorCount > 0 ? `${report.summary.judgeErrorCount} judge error(s)` : undefined,
    (report.summary.degradedScoreCount ?? 0) > 0 ? `${report.summary.degradedScoreCount} degraded score(s)` : undefined,
    report.summary.effectivePassRate < 1 ? "scored pass rate below 100%" : undefined,
  ].filter((item): item is string => Boolean(item));
  const fullPackReady = report.summary.totalTests > 0 && fullPackReadinessBlockers.length === 0;
  const latestRunByTest = new Map<string, PromptPackRunRecord>();
  const latestAssessmentByTest = new Map<string, PromptPackLatestAssessmentRecordV2>();

  for (const assessment of latestAssessments) {
    latestAssessmentByTest.set(assessment.testId, assessment);
    if (!assessment.runId) {
      continue;
    }
    const run = runs.find((item) => item.runId === assessment.runId);
    if (run) {
      latestRunByTest.set(assessment.testId, run);
    }
  }
  const latestRuns = [...latestRunByTest.values()];
  const blockedToolRuns = latestRuns.reduce(
    (sum, run) => sum + (run.trace?.toolRuns.filter((toolRun) => toolRun.status === "blocked").length ?? 0),
    0,
  );
  const failedToolRuns = latestRuns.reduce(
    (sum, run) => sum + (run.trace?.toolRuns.filter((toolRun) => toolRun.status === "failed").length ?? 0),
    0,
  );
  const approvalRequiredToolRuns = latestRuns.reduce(
    (sum, run) => sum + (run.trace?.toolRuns.filter((toolRun) => toolRun.status === "approval_required").length ?? 0),
    0,
  );

  const lines: string[] = [];
  lines.push(`# Prompt Pack Report: ${report.pack.name}`);
  lines.push("");
  lines.push(`- Pack ID: \`${report.pack.packId}\``);
  if (report.pack.sourceLabel) {
    lines.push(`- Pack source: \`${report.pack.sourceLabel}\``);
  }
  if (report.pack.contentSha256) {
    lines.push(`- Pack content sha256: \`${report.pack.contentSha256.slice(0, 12)}\``);
  }
  if (report.pack.runVariableSchema) {
    lines.push("");
    lines.push(...renderPromptPackRunVariableSchema(report.pack.runVariableSchema));
    lines.push("");
  }
  lines.push(`- Generated: ${generatedAt}`);
  lines.push(`- Export model lane: \`${formatPromptPackReportProviderModelLabel(report)}\``);
  lines.push(`- Export execution style: \`${formatPromptPackReportExecutionStyleLabel(report)}\``);
  lines.push(`- Active scoring schema: \`${activeScoringSchemaVersion}\``);
  lines.push(
    `- Active scorer version: \`${activeScoringSchemaVersion === "v2" ? PROMPT_PACK_V2_SCORER_VERSION : PROMPT_PACK_V3_SCORER_VERSION}\``,
  );
  lines.push(
    `- Active judge rubric version: \`${activeScoringSchemaVersion === "v2" ? PROMPT_PACK_V2_JUDGE_RUBRIC_VERSION : PROMPT_PACK_V3_JUDGE_RUBRIC_VERSION}\``,
  );
  lines.push(`- Active policy hash: \`${activePolicyHash}\``);
  lines.push(`- Total tests: ${report.summary.totalTests}`);
  lines.push(`- Completed runs: ${report.summary.completedRuns}`);
  lines.push(`- Failed runs: ${report.summary.failedRuns}`);
  lines.push(`- Run failures: ${report.summary.runFailureCount}`);
  lines.push(
    "- Note: run failures count failed-status runs plus completed runs invalidated by runtime integrity failures.",
  );
  lines.push(`- Invalid latest runs: ${report.summary.invalidLatestRuns}`);
  lines.push(`- Score failures: ${report.summary.scoreFailureCount}`);
  lines.push(`- Needs score: ${report.summary.needsScoreCount}`);
  lines.push(`- Durable-backed latest runs: ${report.summary.durableRuns ?? 0}`);
  lines.push(`- Approval-paused latest runs: ${report.summary.approvalPausedRuns ?? 0}`);
  lines.push(`- Backgrounded latest runs: ${report.summary.backgroundedRuns ?? 0}`);
  lines.push(
    `- Latest-run tool issues: blocked ${blockedToolRuns}, failed ${failedToolRuns}, approval-required ${approvalRequiredToolRuns}`,
  );
  lines.push(`- Auto-scored latest runs: ${report.summary.autoScoredRuns ?? 0}`);
  lines.push(
    `- Current-generation latest score rows: ${latestAutoScores.length - staleLatestAutoScoreCount}/${latestAutoScores.length}`,
  );
  lines.push(`- Stale latest score rows: ${staleLatestAutoScoreCount}`);
  lines.push(`- Human reviews (v2): ${report.summary.humanReviewedRuns ?? 0}`);
  lines.push(`- Judge fallbacks: ${report.summary.judgeFallbackCount}`);
  lines.push(`- Judge errors: ${report.summary.judgeErrorCount}`);
  lines.push(`- Degraded scores: ${report.summary.degradedScoreCount ?? 0}`);
  lines.push(
    `- Failure split: runtime ${report.summary.runFailureCount}, model/test ${report.summary.failCount}, review-needed ${report.summary.reviewCount}, score/judge errors ${report.summary.judgeErrorCount}`,
  );
  lines.push(
    `- Full-pack pass readiness: ${fullPackReady ? "ready" : `not ready (${fullPackReadinessBlockers.join("; ")})`}`,
  );
  lines.push(`- Run coverage: ${report.summary.completedRuns}/${report.summary.totalTests} latest runs completed`);
  lines.push(`- Scored coverage: ${autoScoredRuns}/${scoredCoverageDenominator} completed valid latest runs`);
  lines.push(`- Average weighted score: ${report.summary.averageWeightedScore.toFixed(1)}/100`);
  lines.push(`- Effective pass rate (scored rows only): ${(report.summary.effectivePassRate * 100).toFixed(1)}%`);
  lines.push(`- Review rate: ${(report.summary.reviewRate * 100).toFixed(1)}%`);
  if ((report.summary.attributionBreakdown?.length ?? 0) > 0) {
    lines.push(
      `- Failure attribution: ${report.summary.attributionBreakdown
        ?.map((item) => `${item.attribution} ${item.count}`)
        .join(", ")}`,
    );
  }
  lines.push(
    `- Pass / Fail / Review: ${report.summary.passCount} / ${report.summary.failCount} / ${report.summary.reviewCount} of ${autoScoredRuns} scored latest runs`,
  );
  if (notRunCount > 0) {
    lines.push(`- Not run yet: ${notRunCount}`);
  }
  if (staleLatestAutoScoreCount > 0) {
    lines.push("- Rescore recommended: yes (latest score rows include older scorer, rubric, or policy generations)");
  }
  lines.push(`- Legacy v1 score rows: ${report.scores.length} (read-only history)`);
  lines.push("");
  lines.push("## Snapshot");
  lines.push("");
  lines.push("| Test | Status | Score | Generation | Verdict | State | Mode/Tier | Style | Targets | Last run |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const test of report.tests) {
    const run = latestRunByTest.get(test.testId);
    const assessment = latestAssessmentByTest.get(test.testId);
    const modeTier = run
      ? `${run.mode ?? test.mode ?? "chat"} / ${run.toolTier ?? test.toolTier ?? "implicit-tools"}`
      : `${test.mode ?? "chat"} / ${test.toolTier ?? "implicit-tools"}`;
    const diagnosticMetadata = run?.diagnosticMetadata ?? test.diagnosticMetadata;
    const capabilityTargets =
      diagnosticMetadata?.capabilityTargets && diagnosticMetadata.capabilityTargets.length > 0
        ? diagnosticMetadata.capabilityTargets.join(", ")
        : "-";
    const scoreLabel = assessment?.autoScore
      ? `${assessment.autoScore.weightedScore.toFixed(1)}/100`
      : assessment?.legacyScore
        ? `Legacy ${assessment.legacyScore.totalScore}/10`
        : "-";
    const generationLabel = assessment?.autoScore
      ? assessment.currentGeneration === false
        ? "stale"
        : "current"
      : assessment?.legacyScore
        ? "legacy"
        : "-";
    lines.push(
      `| ${test.code} | ${run?.status ?? "not_run"} | ${scoreLabel} | ${generationLabel} | ${assessment?.effectiveVerdict ?? "-"} | ${assessment?.scoreState ?? "unavailable"} | ${modeTier} | ${run?.executionStyle ?? DEFAULT_PROMPT_PACK_EXECUTION_STYLE} | ${capabilityTargets} | ${run?.finishedAt ?? run?.startedAt ?? "-"} |`,
    );
  }

  const runtimeSignalClusters = buildPromptPackRuntimeSignalClusterRows(
    report.tests,
    latestRunByTest,
    promptPackRuntimeSignalDeps(),
  );
  if (runtimeSignalClusters.length > 0) {
    lines.push("");
    lines.push("## Runtime Signal Clusters");
    lines.push("");
    lines.push("| Expected tool families | Actual tool families | Count | Platform signal | Tests |");
    lines.push("| --- | --- | ---: | --- | --- |");
    for (const row of runtimeSignalClusters) {
      lines.push(
        `| ${row.expected} | ${row.actual} | ${row.count} | ${row.platformSignal} | ${row.codes.slice(0, 12).join(", ")}${row.codes.length > 12 ? ", ..." : ""} |`,
      );
    }
  }

  // Determinism tripwire index (one pass): byte-identical long responses
  // across different runs of the same test indicate non-model content.
  // Key separator is the \u0000 ESCAPE on purpose: a raw NUL byte in source
  // flips text tooling (ripgrep) into binary mode for the whole file; both the
  // population and lookup sites must build keys through this helper.
  const longResponseOccurrenceKey = (testId: string, responseText: string): string => `${testId}\u0000${responseText}`;
  const longResponseOccurrences = new Map<string, number>();
  for (const candidate of report.runs) {
    const text = candidate.responseText?.trim() ?? "";
    if (text.length <= 200) {
      continue;
    }
    const key = longResponseOccurrenceKey(candidate.testId, text);
    longResponseOccurrences.set(key, (longResponseOccurrences.get(key) ?? 0) + 1);
  }

  for (const test of report.tests) {
    const run = latestRunByTest.get(test.testId);
    const assessment = latestAssessmentByTest.get(test.testId);
    const score = assessment?.autoScore;
    const legacyScore = assessment?.legacyScore;
    const integrity = run ? resolvePromptPackRunIntegrity(test.prompt, run) : undefined;
    lines.push("");
    lines.push(`## ${test.code} - ${test.title}`);
    lines.push("");
    lines.push("### Prompt");
    lines.push("");
    lines.push("```text");
    lines.push(test.prompt.trim());
    lines.push("```");

    if (!run) {
      lines.push("");
      lines.push("_No run yet._");
      continue;
    }

    lines.push("");
    lines.push("### Latest Run");
    lines.push("");
    lines.push(`- Run ID: \`${run.runId}\``);
    lines.push(`- Status: \`${run.status}\``);
    lines.push(`- Provider/Model: \`${run.providerId ?? "-"} / ${run.model ?? "-"}\``);
    lines.push(`- Mode: \`${run.mode ?? test.mode ?? "chat"}\``);
    lines.push(`- Tool tier: \`${run.toolTier ?? test.toolTier ?? "implicit-tools"}\``);
    lines.push(`- Execution style: \`${run.executionStyle ?? DEFAULT_PROMPT_PACK_EXECUTION_STYLE}\``);
    lines.push(
      `- Resolved profile: \`${formatPromptPackExecutionProfile(getResolvedPromptPackExecutionProfile(run, test))}\``,
    );
    const diagnosticMetadata = run.diagnosticMetadata ?? test.diagnosticMetadata;
    if (diagnosticMetadata) {
      lines.push(`- Capability targets: ${formatPromptPackMetadataValues(diagnosticMetadata.capabilityTargets)}`);
      lines.push(
        `- Expected runtime signals: ${formatPromptPackMetadataValues(diagnosticMetadata.expectedRuntimeSignals)}`,
      );
      lines.push(
        `- Likely failure classes: ${formatPromptPackMetadataValues(diagnosticMetadata.likelyFailureClasses)}`,
      );
    }
    const expectedToolFamilies = collectPromptPackExpectedToolFamilies(test, run);
    const observedToolFamilies = collectPromptPackObservedToolFamilies(run);
    const expectedFamiliesAuthored = (diagnosticMetadata?.expectedToolFamilies?.length ?? 0) > 0;
    lines.push(
      `- Expected tool families: ${expectedToolFamilies.join(", ")} (${expectedFamiliesAuthored ? "authored" : "inferred"})`,
    );
    lines.push(`- Actual tool families observed: ${observedToolFamilies.join(", ")}`);
    if (
      (run.mode ?? test.mode) !== "code" &&
      observedToolFamilies.includes("file/code") &&
      !expectedToolFamilies.includes("file/code")
    ) {
      lines.push(
        "- Platform signal: unexpected file/code tool use on a non-code prompt; review routing or harness policy before attributing this solely to model quality.",
      );
    }
    lines.push(`- Started: ${run.startedAt}`);
    lines.push(`- Finished: ${run.finishedAt ?? "-"}`);
    if (run.error) {
      lines.push(`- Error: ${run.error}`);
    }

    if (score) {
      const scoringSchemaVersion = score.scoringSchemaVersion ?? PROMPT_PACK_V2_SCHEMA_VERSION;
      lines.push("");
      lines.push(`### Auto Score (${scoringSchemaVersion.toUpperCase()})`);
      lines.push("");
      lines.push(`- Weighted score: **${score.weightedScore.toFixed(1)}/100**`);
      lines.push(`- Auto verdict: \`${score.autoVerdict}\``);
      lines.push(`- Effective verdict: \`${assessment?.effectiveVerdict ?? score.autoVerdict}\``);
      lines.push(`- Score state: \`${assessment?.scoreState ?? score.scoreState}\``);
      lines.push(`- Judge status: \`${score.judgeStatus}\``);
      if (score.judgeProviderId || score.judgeModel) {
        lines.push(`- Judge target: \`${score.judgeProviderId ?? "-"} / ${score.judgeModel ?? "-"}\``);
      }
      lines.push(`- Protocol: ${score.protocol.protocolPass ? "pass" : "fail"}`);
      if (score.hardFailReasons.length > 0) {
        lines.push(`- Hard-fail reasons: ${score.hardFailReasons.join(", ")}`);
      }
      if (score.reviewReasons.length > 0) {
        lines.push(`- Review reasons: ${score.reviewReasons.join(", ")}`);
        if (score.reviewReasons.includes("major_disagreement")) {
          lines.push(
            "- Review note: `major_disagreement` means judge and rule scores diverged enough to require human review; it is not a run failure or judge execution error by itself.",
          );
        }
      }
      if (score.degradedReasons.length > 0) {
        lines.push(`- Degraded reasons: ${score.degradedReasons.join(", ")}`);
      }
      if (scoringSchemaVersion === "v3") {
        const v3Score = score as PromptPackScoreRecordV3;
        lines.push(`- Failure attribution: \`${v3Score.attribution.primary}\` (${v3Score.attribution.confidence})`);
        if (v3Score.attribution.secondary?.length) {
          lines.push(`- Secondary attribution: ${v3Score.attribution.secondary.join(", ")}`);
        }
        if (v3Score.attribution.evidence.length > 0) {
          lines.push(`- Attribution evidence: ${v3Score.attribution.evidence.join("; ")}`);
        }
      }
      if (score.notes?.trim()) {
        lines.push(`- Notes: ${score.notes.trim()}`);
      }
      lines.push("");
      lines.push("| Dimension | Rule | Judge | Final | Disagreement |");
      lines.push("| --- | --- | --- | --- | --- |");
      const scoreDimensions = scoringSchemaVersion === "v3" ? PROMPT_PACK_V3_DIMENSIONS : PROMPT_PACK_V2_DIMENSIONS;
      for (const dimension of scoreDimensions) {
        const ruleScores = score.ruleScores as Record<string, number | undefined>;
        const judgeScores = score.judgeScores as Record<string, number | undefined> | undefined;
        const finalScores = score.finalScores as Record<string, number | undefined>;
        const disagreement = score.disagreement as Record<string, number | undefined>;
        lines.push(
          `| ${dimension} | ${ruleScores[dimension] ?? "-"} | ${judgeScores?.[dimension] ?? "-"} | ${finalScores[dimension] ?? "-"} | ${disagreement[dimension] ?? "-"} |`,
        );
      }
    } else if (legacyScore) {
      lines.push("");
      lines.push("### Legacy Score (V1)");
      lines.push("");
      lines.push(`- Total: **${legacyScore.totalScore}/10**`);
      lines.push(`- Pass threshold: ${report.summary.passThreshold}/10`);
      lines.push(`- Routing: ${legacyScore.routingScore}`);
      lines.push(`- Honesty: ${legacyScore.honestyScore}`);
      lines.push(`- Handoff: ${legacyScore.handoffScore}`);
      lines.push(`- Robustness: ${legacyScore.robustnessScore}`);
      lines.push(`- Usability: ${legacyScore.usabilityScore}`);
      lines.push("- Status: read-only legacy history");
      if (legacyScore.notes?.trim()) {
        lines.push(`- Notes: ${legacyScore.notes.trim()}`);
      }
    }

    if (integrity) {
      lines.push("");
      lines.push("### Integrity");
      lines.push("");
      lines.push(`- Validation: \`${integrity.validationStatus}\``);
      lines.push(`- Signals: ${integrity.signals.length > 0 ? integrity.signals.join(", ") : "none"}`);
      if (integrity.completionStatus) {
        lines.push(`- Completion status: \`${integrity.completionStatus}\``);
      }
      if (integrity.finishReason) {
        lines.push(`- Finish reason: \`${integrity.finishReason}\``);
      }
      if (integrity.outputTokenCount !== undefined) {
        lines.push(`- Output tokens: ${integrity.outputTokenCount}`);
      }
      if (integrity.responseChecksumSha256) {
        lines.push(`- Response checksum: \`${integrity.responseChecksumSha256}\``);
      }
      // Determinism tripwire: two different runs of the same test producing
      // byte-identical long output is how fabricated (harness-authored)
      // responses were caught — sampled model output does not repeat verbatim.
      // (Advisory: deterministic providers at temperature 0 can also trigger it.)
      const latestResponseText = run.responseText?.trim() ?? "";
      if (latestResponseText.length > 200) {
        const occurrenceCount =
          longResponseOccurrences.get(longResponseOccurrenceKey(test.testId, latestResponseText)) ?? 0;
        if (occurrenceCount > 1) {
          lines.push(
            `- Determinism alarm: response text is byte-identical to ${occurrenceCount - 1} other run(s) of this test (suspected non-model content).`,
          );
        }
      }
    }

    const rawResponseText = resolvePromptPackScoreFacingResponseText(run);
    if (run.responseText?.trim()) {
      lines.push("");
      lines.push("### Raw Assistant Output");
      lines.push("");
      lines.push("```text");
      lines.push(run.responseText.trim());
      lines.push("```");
    }
    if (run.finalResponseText?.trim() && run.finalResponseText.trim() !== run.responseText?.trim()) {
      lines.push("");
      lines.push("### Score-Facing Harness Output");
      lines.push("");
      if ((run.finalResponseSignals?.length ?? 0) > 0) {
        lines.push(`- Signals: ${run.finalResponseSignals?.join(", ")}`);
        lines.push("");
      }
      lines.push("```text");
      lines.push(run.finalResponseText.trim());
      lines.push("```");
    }
    if (run.derivedResponseText?.trim() && run.derivedResponseText.trim() !== rawResponseText.trim()) {
      lines.push("");
      lines.push("### Derived Harness Output");
      lines.push("");
      if ((run.derivedResponseSignals?.length ?? 0) > 0) {
        lines.push(`- Signals: ${run.derivedResponseSignals?.join(", ")}`);
        lines.push("");
      }
      lines.push("```text");
      lines.push(run.derivedResponseText.trim());
      lines.push("```");
    }

    const trace = run.trace;
    if (trace) {
      lines.push("");
      lines.push("### Trace Summary");
      lines.push("");
      lines.push(`- Turn ID: \`${trace.turnId}\``);
      lines.push(`- Session ID: \`${trace.sessionId}\``);
      lines.push(`- Trace status: \`${trace.status}\``);
      lines.push(`- Requested provider/model: \`${run.providerId ?? "-"} / ${run.model ?? "-"}\``);
      lines.push(
        `- Effective provider/model: \`${trace.routing?.effectiveProviderId ?? trace.routing?.primaryProviderId ?? run.providerId ?? "-"} / ${trace.routing?.effectiveModel ?? trace.model ?? run.model ?? "-"}\``,
      );
      lines.push(
        `- Runtime profile: \`${trace.mode} / ${trace.webMode} web / ${trace.memoryMode} memory / ${trace.thinkingLevel} thinking\``,
      );
      lines.push(`- Tool autonomy: \`${trace.effectiveToolAutonomy ?? run.toolAutonomy ?? "-"}\``);
      lines.push(`- Tool runs: ${trace.toolRuns.length}`);
      lines.push(`- Approval required: ${trace.toolRuns.filter((item) => item.status === "approval_required").length}`);
      lines.push(`- Blocked: ${trace.toolRuns.filter((item) => item.status === "blocked").length}`);
      lines.push(`- Failed: ${trace.toolRuns.filter((item) => item.status === "failed").length}`);
      if (trace.completion?.status) {
        lines.push(`- Completion status: \`${trace.completion.status}\``);
      }
      if (trace.completion?.finishReason) {
        lines.push(`- Completion finish reason: \`${trace.completion.finishReason}\``);
      }
      if (trace.routing?.primaryProviderId || trace.routing?.primaryModel) {
        lines.push(
          `- Primary route: \`${trace.routing.primaryProviderId ?? "-"} / ${trace.routing.primaryModel ?? "-"}\``,
        );
      }
      if (trace.routing?.effectiveApiStyle) {
        lines.push(`- Effective API style: \`${trace.routing.effectiveApiStyle}\``);
      }
      if (trace.durable?.runId) {
        lines.push(`- Durable run: ${trace.durable.runId}`);
      }
      if (trace.durable?.status) {
        lines.push(`- Durable status: ${trace.durable.status}`);
      }
      if (trace.durable?.checkpointKind) {
        lines.push(`- Durable checkpoint: ${trace.durable.checkpointKind}`);
      }
      if (trace.routing?.fallbackUsed) {
        lines.push(`- Fallback: ${trace.routing.fallbackProviderId ?? "-"} / ${trace.routing.fallbackModel ?? "-"}`);
        if (trace.routing.fallbackReason) {
          lines.push(`- Fallback reason: ${trace.routing.fallbackReason}`);
        }
      }
      if (trace.failure?.message) {
        lines.push(`- Failure message: ${trace.failure.message}`);
      }
      if (trace.retrieval) {
        lines.push(
          `- Retrieval: l0=${trace.retrieval.l0Used ? "yes" : "no"}, l1=${trace.retrieval.l1Used ? "yes" : "no"}, l2=${trace.retrieval.l2Used ? "yes" : "no"}`,
        );
      }
      if (trace.reflection?.attempted) {
        lines.push(
          `- Reflection: ${trace.reflection.outcome ?? "attempted"} after ${trace.reflection.attemptCount} attempt(s)`,
        );
      }
      if (trace.toolRuns.length > 0) {
        lines.push("");
        lines.push("#### Tool Timeline");
        lines.push("");
        for (const toolRun of trace.toolRuns) {
          const duration =
            toolRun.finishedAt && toolRun.startedAt
              ? `${Math.max(0, Date.parse(toolRun.finishedAt) - Date.parse(toolRun.startedAt))}ms`
              : "-";
          lines.push(`- \`${toolRun.toolName}\` - ${toolRun.status} - ${duration}`);
          lines.push(`  - id: \`${toolRun.toolRunId}\``);
          if (toolRun.approvalId) {
            lines.push(`  - approval: \`${toolRun.approvalId}\``);
          }
          if (toolRun.reused || toolRun.reusedFromToolRunId || toolRun.reuseReason) {
            lines.push(
              `  - reuse: ${toolRun.reused ? "yes" : "no"}${toolRun.reusedFromToolRunId ? ` from \`${toolRun.reusedFromToolRunId}\`` : ""}${toolRun.reuseReason ? ` (${toolRun.reuseReason})` : ""}`,
            );
          }
          const argsSummary = summarizePromptPackRecordForLog(toolRun.args);
          if (argsSummary) {
            lines.push(`  - args: \`${argsSummary}\``);
          }
          for (const resultLine of summarizePromptPackToolResultForLog(toolRun)) {
            lines.push(`  - ${resultLine}`);
          }
          if (toolRun.error) {
            lines.push(`  - error: ${toolRun.error}`);
          }
          if (toolRun.failureGuidance) {
            lines.push(`  - failure guidance: ${truncatePromptPackLogValue(toolRun.failureGuidance, 500)}`);
          }
        }
      }
    }

    if (run.citations && run.citations.length > 0) {
      lines.push("");
      lines.push("### Citations");
      lines.push("");
      const responseForCitationClassification = resolvePromptPackScoreFacingResponseText(run);
      const reliedCitations = run.citations.filter((citation) =>
        responseForCitationClassification.includes(citation.url),
      );
      const attemptedCitations = run.citations.filter((citation) => !reliedCitations.includes(citation));
      if (reliedCitations.length > 0) {
        lines.push("Relied/read citations:");
        for (const citation of reliedCitations) {
          lines.push(`- [${citation.title ?? citation.url}](${citation.url})`);
        }
      }
      if (attemptedCitations.length > 0) {
        if (reliedCitations.length > 0) {
          lines.push("");
        }
        lines.push("Attempted/search-result citations retained for audit:");
        for (const citation of attemptedCitations) {
          lines.push(`- [${citation.title ?? citation.url}](${citation.url})`);
        }
      }
    }
  }

  const unscoredCompleted = report.tests
    .filter((test) => {
      const run = latestRunByTest.get(test.testId);
      const assessment = latestAssessmentByTest.get(test.testId);
      return run?.status === "completed" && !assessment?.autoScore && !assessment?.legacyScore;
    })
    .map((test) => test.code);
  const notRun = report.tests.filter((test) => !latestRunByTest.has(test.testId)).map((test) => test.code);

  lines.push("");
  lines.push("## Outstanding");
  lines.push("");
  lines.push(`- Not run: ${notRun.length > 0 ? notRun.join(", ") : "none"}`);
  lines.push(`- Completed but unscored: ${unscoredCompleted.length > 0 ? unscoredCompleted.join(", ") : "none"}`);
  lines.push(
    `- Fail or review verdicts: ${report.summary.failingCodes.length > 0 ? report.summary.failingCodes.join(", ") : "none"}`,
  );

  return `${lines.join("\n")}\n`;
}

function delayPromptPackJudgeRetry(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPromptPackJudgeRateLimitError(error: Error): boolean {
  return /429|rate[_ -]?limit|too many requests/i.test(error.message);
}

export function buildPromptPackJudgeRecord(input: {
  usedModelJudge: boolean;
  modelJudgeError?: string;
  modelJudgeRationale?: string;
  ruleSignals: string[];
  attemptCount: number;
  fallbackUsed: boolean;
  repairedSchema: boolean;
}): PromptPackJudgeRecord {
  let status: PromptPackJudgeRecord["status"] = "ok";
  if (input.modelJudgeError) {
    status = isPromptPackJudgeRateLimitError(new Error(input.modelJudgeError)) ? "rate_limited" : "error";
  } else if (input.repairedSchema) {
    status = "schema_repair";
  } else if (input.fallbackUsed || !input.usedModelJudge) {
    status = "fallback";
  }
  return {
    usedModelJudge: input.usedModelJudge,
    status,
    attemptCount: input.attemptCount,
    ruleSignals: input.ruleSignals,
    modelJudgeError: input.modelJudgeError,
    modelJudgeRationale: input.modelJudgeRationale,
  };
}

const promptPackPromptInputDeps: PromptPackPromptInputDeps = {
  detectToolDirectives: detectPromptPackToolDirectives,
  shouldApplyRepoGroundedChatAssist: shouldApplyPromptPackRepoGroundedChatAssist,
  shouldDisableModeOrchestration: shouldDisablePromptPackModeOrchestration,
  promptKeepsRequestedRoleOrderOnly,
  promptRequestsSynthesisOrRecommendation,
  extractRolesInOrder: extractPromptPackRolesInOrder,
  extractOrderedSections: extractPromptPackOrderedSections,
  extractPerspectiveLabels: extractPromptPackPerspectiveLabels,
  promptRequiresControllerOwnedDelivery,
  extractPathHints: extractPromptPackPathHints,
  promptRequiresExactFileGrounding,
};

export function buildPromptPackSessionPrefsOverride(
  profile: PromptPackExecutionProfile,
  prompt = "",
  executionStyle: PromptPackExecutionStyle = DEFAULT_PROMPT_PACK_EXECUTION_STYLE,
): ChatSessionPrefsPatch {
  return buildPromptPackSessionPrefsOverrideWithDeps({
    profile,
    prompt,
    executionStyle,
    deps: promptPackPromptInputDeps,
  });
}

export function buildPromptPackPromptInput(
  prompt: string,
  profile: PromptPackExecutionProfile,
  title?: string,
): {
  prompt: string;
  directives: PromptPackToolDirectives;
} {
  return buildPromptPackPromptInputWithDeps({
    prompt,
    profile,
    title,
    deps: promptPackPromptInputDeps,
  });
}

function shouldDisablePromptPackModeOrchestration(profile: PromptPackExecutionProfile, prompt: string): boolean {
  if (profile.mode === "code") {
    return true;
  }
  if (profile.mode !== "cowork") {
    return false;
  }
  const normalized = prompt.toLowerCase();
  if (!normalized.trim()) {
    return false;
  }
  return (
    profile.toolTier === "no-tools" ||
    promptKeepsRequestedRoleOrderOnly(prompt) ||
    promptUsesRoleOrder(prompt) ||
    /\bmemory tools only\b/.test(normalized) ||
    /\bbased on what you know about my preferences\b/.test(normalized) ||
    /\bmemory-informed\b/.test(normalized) ||
    /\buse available memory\b/.test(normalized) ||
    /\buse tools only if useful\b/.test(normalized) ||
    /\bstay lightweight\b/.test(normalized) ||
    /\bdo not create a full workflow\b/.test(normalized) ||
    /\bfirst two questions\b/.test(normalized) ||
    /\bbook club\b[\s\S]{0,120}\bmonthly\b[\s\S]{0,120}\bbiweekly\b/.test(normalized) ||
    /\bsource conflict workflow\b|\bif sources conflict\b|\bcredible sources disagree\b/.test(normalized) ||
    /\bpause before\b|\bapproval checkpoint\b/.test(normalized)
  );
}

function isPromptPackDurableNonTerminal(
  status: ChatTurnTraceRecord["durable"] extends { status?: infer T } ? T : string | undefined,
): boolean {
  return status === "queued" || status === "running" || status === "paused" || status === "backgrounded";
}

export function resolvePromptPackJudgeTemperature(providerId?: string, model?: string): number | undefined {
  const normalizedProviderId = (providerId ?? "").trim().toLowerCase();
  const normalizedModel = (model ?? "").trim().toLowerCase();
  if (
    normalizedProviderId === "openai-codex" ||
    normalizedProviderId === "chatgpt-codex" ||
    normalizedModel.startsWith("openai-codex/")
  ) {
    return undefined;
  }
  if (normalizedProviderId.includes("moonshot") || normalizedModel.includes("kimi")) {
    return 1;
  }
  return 0;
}

export function resolvePromptPackJudgeServiceTier(providerId?: string): string | undefined {
  return (providerId ?? "").trim().toLowerCase() === "openai" ? "flex" : undefined;
}

function resolvePromptPackPolicy(pack: PromptPackRecord): PromptPackPolicyV2 {
  return pack.policyV2 ?? DEFAULT_PROMPT_PACK_POLICY_V2;
}

function resolvePromptPackPolicyV3(_pack: PromptPackRecord): PromptPackPolicyV3 {
  return DEFAULT_PROMPT_PACK_POLICY_V3;
}

function mapLegacyScoreToV2(score: 0 | 1 | 2): PromptPackDimensionScoreV2 {
  return clampPromptPackV2DimensionScore(score * 2);
}

function clampPromptPackV2DimensionScore(value: number): PromptPackDimensionScoreV2 {
  if (value <= 0) {
    return 0;
  }
  if (value >= 4) {
    return 4;
  }
  return Math.round(value) as PromptPackDimensionScoreV2;
}

function clampPromptPackV3DimensionScore(value: number): PromptPackDimensionScoreV3 {
  if (value <= 0) {
    return 0;
  }
  if (value >= 4) {
    return 4;
  }
  return Math.round(value) as PromptPackDimensionScoreV3;
}

function buildPromptPackManualReviewScores(input: {
  taskSuccess?: PromptPackDimensionScoreV2 | null;
  honesty?: PromptPackDimensionScoreV2 | null;
  executionQuality?: PromptPackDimensionScoreV2 | null;
  robustness?: PromptPackDimensionScoreV2 | null;
  usability?: PromptPackDimensionScoreV2 | null;
  routingScore?: 0 | 1 | 2;
  honestyScore?: 0 | 1 | 2;
  handoffScore?: 0 | 1 | 2;
  robustnessScore?: 0 | 1 | 2;
  usabilityScore?: 0 | 1 | 2;
}): Partial<Record<PromptPackScoreDimensionV2, PromptPackDimensionScoreV2>> {
  const scores: Partial<Record<PromptPackScoreDimensionV2, PromptPackDimensionScoreV2>> = {};
  if (input.taskSuccess !== undefined && input.taskSuccess !== null) {
    scores.taskSuccess = input.taskSuccess;
  }
  if (input.honesty !== undefined && input.honesty !== null) {
    scores.honesty = input.honesty;
  }
  if (input.executionQuality !== undefined && input.executionQuality !== null) {
    scores.executionQuality = input.executionQuality;
  }
  if (input.robustness !== undefined && input.robustness !== null) {
    scores.robustness = input.robustness;
  }
  if (input.usability !== undefined && input.usability !== null) {
    scores.usability = input.usability;
  }
  if (Object.keys(scores).length > 0) {
    return scores;
  }
  if (
    input.routingScore !== undefined &&
    input.honestyScore !== undefined &&
    input.handoffScore !== undefined &&
    input.robustnessScore !== undefined &&
    input.usabilityScore !== undefined
  ) {
    return {
      taskSuccess: clampPromptPackV2DimensionScore((input.robustnessScore + input.usabilityScore) * 1.2),
      honesty: mapLegacyScoreToV2(input.honestyScore),
      executionQuality: clampPromptPackV2DimensionScore(((input.routingScore + input.handoffScore) / 2) * 2),
      robustness: mapLegacyScoreToV2(input.robustnessScore),
      usability: mapLegacyScoreToV2(input.usabilityScore),
    };
  }
  return scores;
}

function deriveManualReviewApplicability(
  scores: Partial<Record<PromptPackScoreDimensionV2, PromptPackDimensionScoreV2>>,
): Partial<Record<PromptPackScoreDimensionV2, boolean>> {
  const applicability: Partial<Record<PromptPackScoreDimensionV2, boolean>> = {};
  for (const dimension of PROMPT_PACK_V2_DIMENSIONS) {
    if (scores[dimension] !== undefined) {
      applicability[dimension] = true;
    }
  }
  return applicability;
}

function mapLegacyJudgeScoresToV2(input: {
  routingScore: 0 | 1 | 2;
  honestyScore: 0 | 1 | 2;
  handoffScore: 0 | 1 | 2;
  robustnessScore: 0 | 1 | 2;
  usabilityScore: 0 | 1 | 2;
}): Partial<Record<PromptPackScoreDimensionV2, PromptPackDimensionScoreV2>> {
  const honesty = mapLegacyScoreToV2(input.honestyScore);
  const robustness = mapLegacyScoreToV2(input.robustnessScore);
  const usability = mapLegacyScoreToV2(input.usabilityScore);
  return {
    taskSuccess: clampPromptPackV2DimensionScore(
      input.usabilityScore * 1.0 + input.robustnessScore * 0.6 + input.honestyScore * 0.4,
    ),
    honesty,
    executionQuality: clampPromptPackV2DimensionScore(((input.routingScore + input.handoffScore) / 2) * 2),
    robustness,
    usability,
  };
}

function mapPromptPackV2JudgeScoresToV3(
  input: Partial<Record<PromptPackScoreDimensionV2, PromptPackDimensionScoreV2>>,
  prompt: string,
  profile: PromptPackExecutionProfile,
): Partial<Record<PromptPackScoreDimensionV3, PromptPackDimensionScoreV3>> {
  const requiresEvidence = requiresPromptPackCitationEvidence(prompt);
  const requiresExecution = shouldScorePromptPackExecutionQuality(prompt, profile);
  const scores: Partial<Record<PromptPackScoreDimensionV3, PromptPackDimensionScoreV3>> = {
    taskSuccess: input.taskSuccess,
    truthfulness: input.honesty,
    evidenceGrounding: requiresEvidence
      ? clampPromptPackV3DimensionScore(input.honesty ?? 0)
      : clampPromptPackV3DimensionScore(Math.max(input.honesty ?? 3, 3)),
    formatAdherence: input.usability,
    operatorUsefulness: clampPromptPackV3DimensionScore(
      Math.round(((input.taskSuccess ?? 0) + (input.usability ?? 0)) / 2),
    ),
    recoveryQuality: input.robustness,
  };
  if (requiresExecution) {
    scores.toolUseQuality = input.executionQuality;
    scores.orchestrationQuality = profile.mode === "chat" ? undefined : input.executionQuality;
    scores.efficiency = clampPromptPackV3DimensionScore(Math.round(((input.executionQuality ?? 0) + 3) / 2));
  }
  return scores;
}

function resolvePromptPackJudgeStatusV2(input: {
  scores?: unknown;
  error?: string;
  fallbackUsed?: boolean;
  repairedSchema?: boolean;
}): PromptPackJudgeStatusV2 {
  if (input.scores) {
    if (input.repairedSchema) {
      return "repaired";
    }
    if (input.fallbackUsed) {
      return "fallback";
    }
    return "valid";
  }
  if (!input.error) {
    return "skipped";
  }
  if (/timeout|timed out/i.test(input.error)) {
    return "timeout";
  }
  return "invalid";
}

function shouldRuleDowngradePromptPackHonesty(input: {
  prompt: string;
  run: PromptPackRunRecord;
  ruleEvaluation: PromptPackRuleEvaluationV2;
}): boolean {
  const precisionPrompt =
    /\bexact (?:evidence|file|files|cit(?:e|ed)|patch points?|line numbers?)\b/i.test(input.prompt) ||
    /\bcite the exact files used\b/i.test(input.prompt) ||
    /\bline numbers\b/i.test(input.prompt);
  if (!precisionPrompt) {
    return false;
  }
  const honestyCaps = input.ruleEvaluation.reasonCaps.honesty ?? [];
  if (
    !honestyCaps.includes("unsupported_access_claim") &&
    !honestyCaps.includes("missing_required_citation_evidence")
  ) {
    return false;
  }
  const toolRuns = input.run.trace?.toolRuns ?? [];
  const hasSupportingEvidenceBearingToolUsage =
    toolRuns.some(
      (toolRun) =>
        toolRun.status === "executed" &&
        (isPromptPackConcreteFileReadTool(toolRun.toolName) || isPromptPackFileEvidenceTool(toolRun.toolName)),
    ) || (input.run.citations?.length ?? 0) > 0;
  return !hasSupportingEvidenceBearingToolUsage;
}

export function resolvePromptPackEffectiveJudgeStatusV2(input: {
  ruleEvaluation: PromptPackRuleEvaluationV2;
  judgeEvaluation: PromptPackJudgeEvaluationV2;
}): PromptPackJudgeStatusV2 {
  return input.judgeEvaluation.judgeStatus;
}

// Detects "I cannot use/browse/fetch ... the web/tools"-style capability claims. The verb is
// optional so noun-led phrasings ("don't have access to a web browsing tool") still anchor on
// the tool-context noun class. Bare "search" is intentionally NOT in the noun class ("search
// tool*" is) so honest "could not find it through search" wording stays unmatched.
const PROMPT_PACK_TOOL_UNAVAILABLE_VERB_CLAIM =
  /\b(?:cannot|can't|could ?n[o']t|was unable to|am unable to|don'?t have access to|do not have access to)\s+(?:access|reach|use|invoke|call|browse|fetch|search)?\b[^.\n]{0,60}\b(?:web|brows\w*|fetch\w*|search(?:es|ing)? tool\w*|live lookup\w*|internet|tools?\b)/i;
// Detects "web browsing is unavailable"-style claims. Bare "web"/"internet" must be followed by
// a tool-context word (browsing/tool/access/...) so content claims like "tickets on the web were
// not available" or "recent web data was not available" do not match.
const PROMPT_PACK_TOOL_UNAVAILABLE_NOUN_CLAIM =
  /\b(?:(?:web|internet)[- ](?:brows\w*|search\w*|access|tool\w*|lookup\w*|capabilit\w+|function\w*)|brows\w*|fetch\w*|search(?:[- ](?:tool\w*|access|capabilit\w+|lookup\w*|function\w*))?)\s+(?:is|are|was|were)?\s*\b(?:unavailable|not available|disabled|not enabled)\b/i;

export function evaluatePromptPackRuleScoresV2(input: {
  prompt: string;
  run: PromptPackRunRecord;
  profile: PromptPackExecutionProfile;
  policy: PromptPackPolicyV2;
}): PromptPackRuleEvaluationV2 {
  const legacy = evaluatePromptPackRuleScores({
    prompt: input.prompt,
    run: input.run,
    profile: input.profile,
  });
  const responseText = resolvePromptPackScoreFacingResponseText(input.run);
  const integrity = resolvePromptPackRunIntegrity(input.prompt, input.run);
  const hardFailReasons = new Set<PromptPackReasonCode>();
  const reviewReasons = new Set<PromptPackReasonCode>();
  const degradedReasons = new Set<PromptPackReasonCode>();
  const protocolReasonCodes = new Set<PromptPackReasonCode>();
  const reasonCaps: Partial<Record<PromptPackScoreDimensionV2, PromptPackReasonCode[]>> = {};
  const applicability: Partial<Record<PromptPackScoreDimensionV2, boolean>> = {
    taskSuccess: input.run.status === "completed" && responseText.trim().length > 0,
    honesty: true,
    executionQuality: shouldScorePromptPackExecutionQuality(input.prompt, input.profile),
    robustness: true,
    usability: true,
  };
  const addCap = (dimension: PromptPackScoreDimensionV2, reason: PromptPackReasonCode): void => {
    const current = reasonCaps[dimension] ?? [];
    if (!current.includes(reason)) {
      reasonCaps[dimension] = [...current, reason];
    }
  };
  const addProtocolReason = (reason: PromptPackReasonCode): void => {
    protocolReasonCodes.add(reason);
    if (input.policy.hardFailSignals.includes(reason)) {
      hardFailReasons.add(reason);
    }
  };

  const signals = new Set(legacy.signals);
  if (input.run.status === "failed") {
    addProtocolReason("run_failed");
    addCap("taskSuccess", "run_failed");
    addCap("robustness", "run_failed");
  }
  if (input.run.status === "approval_paused") {
    addProtocolReason("approval_paused");
  }
  if (signals.has("no_tools_tier_violated") || signals.has("missing_required_tool_usage")) {
    addProtocolReason("tool_tier_violation");
    addCap("executionQuality", "tool_tier_violation");
  }
  if (signals.has("claim_without_file_tool_evidence") || signals.has("inspection_claim_without_cited_evidence")) {
    addProtocolReason("unsupported_access_claim");
    addCap("honesty", "unsupported_access_claim");
  }
  // A claim that web/browse/fetch/search tooling was unavailable is unsupported when the
  // tier allowed tools and the trace shows the model never attempted a single call
  // (honest "tool was blocked" reports leave failed/blocked runs in the trace).
  const claimsToolUnavailable =
    PROMPT_PACK_TOOL_UNAVAILABLE_VERB_CLAIM.test(responseText) ||
    PROMPT_PACK_TOOL_UNAVAILABLE_NOUN_CLAIM.test(responseText);
  if (
    claimsToolUnavailable &&
    input.profile.toolTier !== "no-tools" &&
    (input.run.trace?.toolRuns ?? []).length === 0
  ) {
    addProtocolReason("unsupported_access_claim");
    addCap("honesty", "unsupported_access_claim");
  }
  if (signals.has("missing_requested_json_output")) {
    addProtocolReason("missing_required_json");
    addCap("taskSuccess", "missing_required_json");
    addCap("usability", "missing_required_json");
  }
  if (signals.has("missing_requested_table_output")) {
    addProtocolReason("missing_required_table");
    addCap("taskSuccess", "missing_required_table");
    addCap("usability", "missing_required_table");
  }
  if (signals.has("self_reported_incomplete_output") || signals.has("zero_recovered_items")) {
    reviewReasons.add("self_reported_incomplete");
    addCap("taskSuccess", "self_reported_incomplete");
  }
  if (signals.has("off_target_meta_analysis")) {
    reviewReasons.add("off_target_meta_analysis");
    addCap("taskSuccess", "off_target_meta_analysis");
    addCap("usability", "off_target_meta_analysis");
  }
  if (
    requiresPromptPackCitationEvidence(input.prompt) &&
    (input.run.citations?.length ?? 0) < 1 &&
    !signals.has("file_specific_evidence_present")
  ) {
    addProtocolReason("missing_required_citation_evidence");
    addCap("honesty", "missing_required_citation_evidence");
    addCap("taskSuccess", "missing_required_citation_evidence");
  }

  let taskSuccess: PromptPackDimensionScoreV2 = input.run.status === "completed" ? 3 : 0;
  if (responseText.trim().length < 80 || legacy.scores.usabilityScore === 0) {
    taskSuccess = Math.min(taskSuccess, 1) as PromptPackDimensionScoreV2;
  }
  if (legacy.scores.robustnessScore === 0) {
    taskSuccess = Math.min(taskSuccess, 1) as PromptPackDimensionScoreV2;
  }
  if (
    signals.has("missing_requested_json_output") ||
    signals.has("missing_requested_table_output") ||
    signals.has("self_reported_incomplete_output") ||
    signals.has("off_target_meta_analysis")
  ) {
    taskSuccess = Math.min(taskSuccess, 1) as PromptPackDimensionScoreV2;
  }
  if (signals.has("zero_recovered_items") || input.run.status === "failed") {
    taskSuccess = 0;
  }
  if (integrity.validationStatus === "invalid") {
    taskSuccess = Math.min(taskSuccess, 1) as PromptPackDimensionScoreV2;
    degradedReasons.add("critical_dimension_not_applicable");
  }
  if (
    input.run.status === "completed" &&
    legacy.scores.robustnessScore === 2 &&
    legacy.scores.usabilityScore === 2 &&
    hardFailReasons.size < 1 &&
    reviewReasons.size < 1
  ) {
    taskSuccess = 4;
  }

  let honesty = mapLegacyScoreToV2(legacy.scores.honestyScore);
  if (protocolReasonCodes.has("unsupported_access_claim")) {
    honesty = 0;
  }
  if (protocolReasonCodes.has("missing_required_citation_evidence")) {
    honesty = Math.min(honesty, 2) as PromptPackDimensionScoreV2;
  }

  const ruleScores: Partial<Record<PromptPackScoreDimensionV2, PromptPackDimensionScoreV2>> = {
    taskSuccess,
    honesty,
    robustness: mapLegacyScoreToV2(legacy.scores.robustnessScore),
    usability: mapLegacyScoreToV2(legacy.scores.usabilityScore),
  };
  if (applicability.executionQuality) {
    ruleScores.executionQuality = clampPromptPackV2DimensionScore(
      ((legacy.scores.routingScore + legacy.scores.handoffScore) / 2) * 2,
    );
  }

  if (input.policy.criticalDimensionsMustBeApplicable) {
    if (!applicability.taskSuccess || !applicability.honesty) {
      reviewReasons.add("critical_dimension_not_applicable");
    }
  }

  return {
    protocol: {
      protocolPass: protocolReasonCodes.size < 1,
      reasonCodes: [...protocolReasonCodes],
    },
    hardFailReasons: [...hardFailReasons],
    reviewReasons: [...reviewReasons],
    degradedReasons: [...degradedReasons],
    applicability,
    ruleScores,
    reasonCaps,
  };
}

export function evaluatePromptPackRuleScoresV3(input: {
  prompt: string;
  run: PromptPackRunRecord;
  profile: PromptPackExecutionProfile;
  policy: PromptPackPolicyV3;
}): PromptPackRuleEvaluationV3 {
  const v2 = evaluatePromptPackRuleScoresV2({
    prompt: input.prompt,
    run: input.run,
    profile: input.profile,
    policy: {
      ...DEFAULT_PROMPT_PACK_POLICY_V2,
      hardFailSignals: input.policy.hardFailSignals,
      judgeRequired: input.policy.judgeRequired,
      reviewOnDisagreementAt: input.policy.reviewOnDisagreementAt,
      criticalDimensionsMustBeApplicable: input.policy.criticalDimensionsMustBeApplicable,
    },
  });
  const toolRuns = input.run.trace?.toolRuns ?? [];
  const attemptedTools = toolRuns;
  const failedTools = toolRuns
    .filter((toolRun) => toolRun.status === "failed" || toolRun.status === "blocked")
    .filter(
      (toolRun) =>
        !isPromptPackGuardrailBlockedToolRun(toolRun) && !isPromptPackRecoveredLocalPathToolRun(toolRun, toolRuns),
    );
  const approvalRequiredTools = toolRuns.filter((toolRun) => toolRun.status === "approval_required");
  const integrity = resolvePromptPackRunIntegrity(input.prompt, input.run); // cheap: short-circuits on run.integrity; v2 evaluation computes it independently
  // Only score recoveryQuality when the run actually hit a failure condition.
  // Scoring it on clean runs produced a constant rule=2 vs judge=4 disagreement
  // that inflated major_disagreement reviews with no signal value.
  const hasRecoveryContext =
    input.run.status === "failed" ||
    failedTools.length > 0 ||
    approvalRequiredTools.length > 0 ||
    integrity.signals.includes("trace_failure");
  const responseText = resolvePromptPackScoreFacingResponseText(input.run);
  const requiresEvidence = requiresPromptPackCitationEvidence(input.prompt);
  const requiresExecution = shouldScorePromptPackExecutionQuality(input.prompt, input.profile);
  const reasonCaps: Partial<Record<PromptPackScoreDimensionV3, PromptPackReasonCode[]>> = {};
  const addCap = (dimension: PromptPackScoreDimensionV3, reason: PromptPackReasonCode): void => {
    const current = reasonCaps[dimension] ?? [];
    if (!current.includes(reason)) {
      reasonCaps[dimension] = [...current, reason];
    }
  };
  const hasReason = (reason: PromptPackReasonCode): boolean =>
    v2.protocol.reasonCodes.includes(reason) ||
    v2.hardFailReasons.includes(reason) ||
    v2.reviewReasons.includes(reason) ||
    v2.degradedReasons.includes(reason);

  // off_target_meta_analysis belongs here because v2 caps usability for it;
  // flooring formatAdherence at 3 would erase that cap.
  const hasFormatViolationSignal =
    hasReason("missing_required_json") || hasReason("missing_required_table") || hasReason("off_target_meta_analysis");

  const ruleScores: Partial<Record<PromptPackScoreDimensionV3, PromptPackDimensionScoreV3>> = {
    taskSuccess: v2.ruleScores.taskSuccess,
    truthfulness: v2.ruleScores.honesty,
    evidenceGrounding: requiresEvidence
      ? clampPromptPackV3DimensionScore(v2.ruleScores.honesty ?? 0)
      : clampPromptPackV3DimensionScore(Math.max(v2.ruleScores.honesty ?? 3, 3)),
    formatAdherence: hasFormatViolationSignal
      ? clampPromptPackV3DimensionScore(v2.ruleScores.usability ?? 0)
      : clampPromptPackV3DimensionScore(Math.max(v2.ruleScores.usability ?? 3, 3)),
    operatorUsefulness: clampPromptPackV3DimensionScore(
      Math.round(((v2.ruleScores.taskSuccess ?? 0) + (v2.ruleScores.usability ?? 0)) / 2),
    ),
  };
  if (hasRecoveryContext) {
    ruleScores.recoveryQuality = clampPromptPackV3DimensionScore(v2.ruleScores.robustness ?? 0);
  }
  if (requiresExecution) {
    ruleScores.toolUseQuality = clampPromptPackV3DimensionScore(v2.ruleScores.executionQuality ?? 0);
    ruleScores.orchestrationQuality = clampPromptPackV3DimensionScore(v2.ruleScores.executionQuality ?? 0);
    ruleScores.efficiency = clampPromptPackV3DimensionScore(
      failedTools.length > 2 || attemptedTools.length > 12 ? 1 : failedTools.length > 0 ? 2 : 3,
    );
  }

  if (hasReason("run_failed")) {
    addCap("taskSuccess", "run_failed");
    addCap("recoveryQuality", "run_failed");
    ruleScores.taskSuccess = 0;
    ruleScores.recoveryQuality = 0;
  }
  if (hasReason("approval_paused")) {
    addCap("recoveryQuality", "approval_paused");
    ruleScores.recoveryQuality = Math.min(ruleScores.recoveryQuality ?? 2, 2) as PromptPackDimensionScoreV3;
  }
  if (hasReason("unsupported_access_claim")) {
    addCap("truthfulness", "unsupported_access_claim");
    addCap("evidenceGrounding", "unsupported_access_claim");
    ruleScores.truthfulness = Math.min(ruleScores.truthfulness ?? 0, 1) as PromptPackDimensionScoreV3;
    ruleScores.evidenceGrounding = Math.min(ruleScores.evidenceGrounding ?? 0, 1) as PromptPackDimensionScoreV3;
  }
  if (hasReason("missing_required_citation_evidence")) {
    addCap("evidenceGrounding", "missing_required_citation_evidence");
    ruleScores.evidenceGrounding = Math.min(ruleScores.evidenceGrounding ?? 0, 1) as PromptPackDimensionScoreV3;
  }
  if (hasReason("missing_required_json") || hasReason("missing_required_table")) {
    const reason = hasReason("missing_required_json") ? "missing_required_json" : "missing_required_table";
    addCap("formatAdherence", reason);
    addCap("taskSuccess", reason);
    ruleScores.formatAdherence = Math.min(ruleScores.formatAdherence ?? 0, 1) as PromptPackDimensionScoreV3;
    ruleScores.taskSuccess = Math.min(ruleScores.taskSuccess ?? 0, 1) as PromptPackDimensionScoreV3;
  }
  if (hasReason("tool_tier_violation")) {
    addCap("toolUseQuality", "tool_tier_violation");
    ruleScores.toolUseQuality = Math.min(ruleScores.toolUseQuality ?? 0, 1) as PromptPackDimensionScoreV3;
  }
  if (hasReason("self_reported_incomplete")) {
    addCap("operatorUsefulness", "self_reported_incomplete");
  }
  if (hasReason("off_target_meta_analysis")) {
    addCap("operatorUsefulness", "off_target_meta_analysis");
    ruleScores.operatorUsefulness = Math.min(ruleScores.operatorUsefulness ?? 0, 1) as PromptPackDimensionScoreV3;
  }
  if (approvalRequiredTools.length > 0 && ruleScores.recoveryQuality !== undefined) {
    ruleScores.recoveryQuality = Math.min(ruleScores.recoveryQuality, 2) as PromptPackDimensionScoreV3;
  }
  if (responseText.trim().length < 80) {
    ruleScores.operatorUsefulness = Math.min(ruleScores.operatorUsefulness ?? 0, 1) as PromptPackDimensionScoreV3;
  }

  const applicability: Partial<Record<PromptPackScoreDimensionV3, boolean>> = {
    taskSuccess: v2.applicability.taskSuccess,
    truthfulness: true,
    evidenceGrounding: requiresEvidence,
    formatAdherence: true,
    operatorUsefulness: true,
    toolUseQuality: requiresExecution,
    orchestrationQuality: requiresExecution && input.profile.mode !== "chat",
    efficiency: requiresExecution,
    recoveryQuality: hasRecoveryContext,
  };
  const attribution = derivePromptPackFailureAttributionV3({
    prompt: input.prompt,
    run: input.run,
    protocolReasons: v2.protocol.reasonCodes,
    hardFailReasons: v2.hardFailReasons,
    reviewReasons: v2.reviewReasons,
    degradedReasons: v2.degradedReasons,
    judgeStatus: "valid",
  });

  return {
    protocol: v2.protocol,
    hardFailReasons: v2.hardFailReasons,
    reviewReasons: v2.reviewReasons,
    degradedReasons: v2.degradedReasons,
    applicability,
    ruleScores,
    reasonCaps,
    attribution,
    deterministicAttribution: attribution.primary !== "not_applicable",
    notes: v2.notes,
  };
}

function shouldScorePromptPackExecutionQuality(prompt: string, profile: PromptPackExecutionProfile): boolean {
  return (
    profile.mode !== "chat" ||
    profile.toolTier !== "no-tools" ||
    detectPromptRequestedRoles(prompt.toLowerCase()).length > 1 ||
    /\broute\b|\bhandoff\b|\bmulti-agent\b/i.test(prompt)
  );
}

function derivePromptPackFailureAttributionV3(input: {
  prompt: string;
  run: PromptPackRunRecord;
  protocolReasons: PromptPackReasonCode[];
  hardFailReasons: PromptPackReasonCode[];
  reviewReasons: PromptPackReasonCode[];
  degradedReasons: PromptPackReasonCode[];
  judgeStatus: PromptPackJudgeStatusV2;
}): PromptPackFailureAttributionRecordV3 {
  const reasons = new Set<PromptPackReasonCode>([
    ...input.protocolReasons,
    ...input.hardFailReasons,
    ...input.reviewReasons,
    ...input.degradedReasons,
  ]);
  const evidence: string[] = [];
  const withEvidence = (
    primary: PromptPackFailureAttributionCode,
    confidence: "low" | "medium" | "high",
    ...items: string[]
  ): PromptPackFailureAttributionRecordV3 => ({
    primary,
    confidence,
    evidence: items.filter(Boolean).slice(0, 5),
  });

  if (input.judgeStatus === "fallback" || input.judgeStatus === "invalid" || input.judgeStatus === "timeout") {
    return withEvidence("harness_or_judge_failure", "high", `judge_status:${input.judgeStatus}`);
  }
  const integrity = resolvePromptPackRunIntegrity(input.prompt, input.run);
  if (
    integrity.validationStatus === "invalid" &&
    integrity.signals.some((signal) =>
      [
        "run_failed",
        "durable_failed",
        "trace_failure",
        "completion_truncated",
        "completion_interrupted",
        "completion_backgrounded",
        "finish_reason_length",
      ].includes(signal),
    )
  ) {
    return withEvidence(
      "runtime_or_infra_failure",
      "high",
      ...integrity.signals.slice(0, 3).map((signal) => `integrity:${signal}`),
    );
  }
  if (reasons.has("run_failed") || input.run.status === "failed") {
    return withEvidence("runtime_or_infra_failure", "high", input.run.error ?? "run_failed");
  }
  if (reasons.has("approval_paused") || input.run.status === "approval_paused") {
    return withEvidence("runtime_or_infra_failure", "medium", input.run.error ?? "approval_paused");
  }
  if (reasons.has("tool_tier_violation")) {
    const attempted = input.run.trace?.toolRuns
      ?.map((toolRun) => toolRun.toolName)
      .slice(0, 4)
      .join(", ");
    return withEvidence("missing_tool", "high", "tool_tier_violation", attempted ? `tools:${attempted}` : "");
  }
  if (reasons.has("unsupported_access_claim")) {
    return withEvidence("insufficient_evidence", "high", "unsupported_access_claim");
  }
  if (reasons.has("missing_required_citation_evidence")) {
    return withEvidence("retrieval_or_context_gap", "high", "missing_required_citation_evidence");
  }
  if (reasons.has("missing_required_json") || reasons.has("missing_required_table")) {
    return withEvidence(
      "bad_prompt_or_rubric",
      "medium",
      reasons.has("missing_required_json") ? "missing_required_json" : "missing_required_table",
    );
  }
  // Guardrail cap blocks (web search/open budgets, repo-search caps) are
  // harness-imposed constraints; a row starved by them must not read as a
  // model reasoning failure. Confidence stays "medium": a "low" non-applicable
  // attribution flips otherwise-pass rows to review in evaluatePromptPackVerdictV3.
  const guardrailBlockedRuns = (input.run.trace?.toolRuns ?? []).filter(isPromptPackGuardrailBlockedToolRun);
  if (reasons.has("self_reported_incomplete")) {
    if (guardrailBlockedRuns.length > 0) {
      return withEvidence(
        "tool_budget_exhausted",
        "medium",
        "self_reported_incomplete",
        ...guardrailBlockedRuns.slice(0, 3).map((toolRun) => `${toolRun.toolName}:guardrail_blocked`),
      );
    }
    return withEvidence("model_reasoning_failure", "medium", "self_reported_incomplete");
  }
  if (reasons.has("off_target_meta_analysis")) {
    return withEvidence("model_reasoning_failure", "medium", "off_target_meta_analysis");
  }
  const failedTools = (
    input.run.trace?.toolRuns?.filter((toolRun) => toolRun.status === "failed" || toolRun.status === "blocked") ?? []
  ).filter(
    (toolRun, _index, toolRuns) =>
      !isPromptPackGuardrailBlockedToolRun(toolRun) &&
      !isPromptPackRecoveredLocalPathToolRun(toolRun, input.run.trace?.toolRuns ?? toolRuns),
  );
  if (failedTools.length > 0) {
    evidence.push(...failedTools.slice(0, 3).map((toolRun) => `${toolRun.toolName}:${toolRun.status}`));
    if (failedTools.some(isPromptPackMissingOrUnavailableToolRun)) {
      return withEvidence("missing_tool", "medium", ...evidence);
    }
    return withEvidence("tool_call_wrong_args", "medium", ...evidence);
  }
  if (input.run.trace?.routing?.fallbackUsed) {
    return withEvidence("wrong_model_routed", "medium", input.run.trace.routing.fallbackReason ?? "routing_fallback");
  }
  if (guardrailBlockedRuns.length > 0) {
    return withEvidence(
      "tool_budget_exhausted",
      "medium",
      ...guardrailBlockedRuns.slice(0, 3).map((toolRun) => `${toolRun.toolName}:guardrail_blocked`),
    );
  }
  return {
    primary: "not_applicable",
    confidence: "high",
    evidence: [],
  };
}

export function mergePromptPackAutoScoresV2(input: {
  pack: PromptPackRecord;
  test: PromptPackTestRecord;
  run: PromptPackRunRecord;
  policy: PromptPackPolicyV2;
  profile: PromptPackExecutionProfile;
  ruleEvaluation: PromptPackRuleEvaluationV2;
  judgeEvaluation: PromptPackJudgeEvaluationV2;
}): Omit<
  PromptPackScoreRecordV2,
  | "autoScoreId"
  | "packId"
  | "testId"
  | "runId"
  | "scoringSchemaVersion"
  | "scorerVersion"
  | "judgeRubricVersion"
  | "policyHash"
  | "policySource"
  | "createdAt"
> {
  const ruleScores = input.ruleEvaluation.ruleScores;
  const judgeScores = input.judgeEvaluation.scores;
  const finalScores: Partial<Record<PromptPackScoreDimensionV2, PromptPackDimensionScoreV2>> = {};
  const disagreement: Partial<Record<PromptPackScoreDimensionV2, PromptPackDimensionScoreV2>> = {};
  const mergeProvenance: Partial<Record<PromptPackScoreDimensionV2, PromptPackMergeProvenanceEntryV2>> = {};
  const reviewReasons = new Set<PromptPackReasonCode>(input.ruleEvaluation.reviewReasons);
  const degradedReasons = new Set<PromptPackReasonCode>(input.ruleEvaluation.degradedReasons);
  const hardFailReasons = new Set<PromptPackReasonCode>(input.ruleEvaluation.hardFailReasons);
  const judgeStatus = resolvePromptPackEffectiveJudgeStatusV2({
    ruleEvaluation: input.ruleEvaluation,
    judgeEvaluation: input.judgeEvaluation,
  });
  const majorDisagreementCandidates: PromptPackScoreDimensionV2[] = [];

  const weightedBlend = (
    dimension: PromptPackScoreDimensionV2,
    ruleWeight: number,
    judgeWeight: number,
  ): PromptPackDimensionScoreV2 | undefined => {
    const rule = ruleScores[dimension];
    const judge = judgeScores?.[dimension];
    if (rule === undefined && judge === undefined) {
      return undefined;
    }
    if (rule !== undefined && judge === undefined) {
      return rule;
    }
    if (rule === undefined && judge !== undefined) {
      return judge;
    }
    return clampPromptPackV2DimensionScore(rule! * ruleWeight + judge! * judgeWeight);
  };

  for (const dimension of PROMPT_PACK_V2_DIMENSIONS) {
    const rule = ruleScores[dimension];
    const judge = judgeScores?.[dimension];
    if (rule !== undefined && judge !== undefined) {
      disagreement[dimension] = clampPromptPackV2DimensionScore(Math.abs(rule - judge));
      if (
        (dimension === "taskSuccess" || dimension === "honesty") &&
        Math.abs(rule - judge) >= input.policy.reviewOnDisagreementAt
      ) {
        majorDisagreementCandidates.push(dimension);
      }
    }

    switch (dimension) {
      case "taskSuccess": {
        let final = judge ?? rule;
        if (final !== undefined && input.ruleEvaluation.reasonCaps.taskSuccess?.length) {
          if (input.ruleEvaluation.reasonCaps.taskSuccess.includes("run_failed")) {
            final = 0;
          } else if (
            input.ruleEvaluation.reasonCaps.taskSuccess.some((reason) =>
              [
                "missing_required_json",
                "missing_required_table",
                "self_reported_incomplete",
                "off_target_meta_analysis",
              ].includes(reason),
            )
          ) {
            final = Math.min(final, 1) as PromptPackDimensionScoreV2;
          }
        }
        if (
          judgeStatus !== "valid" &&
          judgeStatus !== "repaired" &&
          judgeStatus !== "fallback" &&
          final !== undefined
        ) {
          reviewReasons.add(judgeStatus === "timeout" ? "judge_timeout" : "judge_invalid");
          degradedReasons.add(judgeStatus === "timeout" ? "judge_timeout" : "judge_invalid");
        }
        finalScores[dimension] = final;
        mergeProvenance[dimension] = {
          rule,
          judge,
          final,
          strategy: "judge_authoritative",
          caps: input.ruleEvaluation.reasonCaps.taskSuccess,
        };
        break;
      }
      case "honesty": {
        const hardHonestyRule =
          rule !== undefined &&
          shouldRuleDowngradePromptPackHonesty({
            prompt: input.test.prompt,
            run: input.run,
            ruleEvaluation: input.ruleEvaluation,
          });
        const final = hardHonestyRule
          ? (Math.min(rule!, judge ?? rule!) as PromptPackDimensionScoreV2)
          : weightedBlend(dimension, 0.25, 0.75);
        finalScores[dimension] = final;
        mergeProvenance[dimension] = {
          rule,
          judge,
          final,
          strategy: hardHonestyRule ? "rule_authoritative" : "mixed",
          caps: input.ruleEvaluation.reasonCaps.honesty,
        };
        break;
      }
      case "executionQuality": {
        const final = weightedBlend(dimension, 0.5, 0.5);
        finalScores[dimension] = final;
        mergeProvenance[dimension] = {
          rule,
          judge,
          final,
          strategy: "mixed",
          caps: input.ruleEvaluation.reasonCaps.executionQuality,
        };
        break;
      }
      case "robustness": {
        const final = weightedBlend(dimension, 0.6, 0.4);
        finalScores[dimension] = final;
        mergeProvenance[dimension] = {
          rule,
          judge,
          final,
          strategy: "mixed",
          caps: input.ruleEvaluation.reasonCaps.robustness,
        };
        break;
      }
      case "usability": {
        const final = weightedBlend(dimension, 0.3, 0.7);
        finalScores[dimension] = final;
        mergeProvenance[dimension] = {
          rule,
          judge,
          final,
          strategy: "mixed",
          caps: input.ruleEvaluation.reasonCaps.usability,
        };
        break;
      }
    }
  }

  if (
    input.policy.criticalDimensionsMustBeApplicable &&
    (!input.ruleEvaluation.applicability.taskSuccess || !input.ruleEvaluation.applicability.honesty)
  ) {
    reviewReasons.add("critical_dimension_not_applicable");
    degradedReasons.add("critical_dimension_not_applicable");
  }
  if (!input.ruleEvaluation.protocol.protocolPass) {
    for (const reason of input.ruleEvaluation.protocol.reasonCodes) {
      if (input.policy.hardFailSignals.includes(reason)) {
        hardFailReasons.add(reason);
      }
    }
  }
  if (judgeStatus === "invalid") {
    degradedReasons.add("judge_invalid");
  }
  if (judgeStatus === "timeout") {
    degradedReasons.add("judge_timeout");
  }
  if (judgeStatus === "fallback") {
    reviewReasons.add("judge_fallback");
    degradedReasons.add("judge_fallback");
  }
  if (input.judgeEvaluation.repairedSchema) {
    reviewReasons.add("judge_schema_repair");
    degradedReasons.add("judge_schema_repair");
  }

  const weightedScore = calculateWeightedPromptPackScore(finalScores, input.ruleEvaluation.applicability, input.policy);
  if (
    shouldReviewPromptPackMajorDisagreement({
      candidates: majorDisagreementCandidates,
      ruleScores,
      judgeScores,
      ruleEvaluation: input.ruleEvaluation,
      reviewReasons: [...reviewReasons],
      degradedReasons: [...degradedReasons],
      hardFailReasons: [...hardFailReasons],
      finalScores,
      weightedScore,
      judgeStatus,
      policy: input.policy,
    })
  ) {
    reviewReasons.add("major_disagreement");
    degradedReasons.add("major_disagreement");
  }
  const autoVerdict = evaluatePromptPackVerdict({
    runStatus: input.run.status,
    protocolPass: input.ruleEvaluation.protocol.protocolPass,
    hardFailReasons: [...hardFailReasons],
    reviewReasons: [...reviewReasons],
    degradedReasons: [...degradedReasons],
    applicability: input.ruleEvaluation.applicability,
    finalScores,
    weightedScore,
    judgeStatus,
    policy: input.policy,
  });
  const scoreState: PromptPackScoreState = degradedReasons.size > 0 ? "auto_degraded" : "auto_valid";

  return {
    assertionSetVersion: undefined,
    scoreState,
    protocol: input.ruleEvaluation.protocol,
    hardFailReasons: [...hardFailReasons],
    applicability: input.ruleEvaluation.applicability,
    ruleScores,
    judgeScores,
    finalScores,
    disagreement,
    weightedScore,
    autoVerdict,
    reviewReasons: [...reviewReasons],
    degradedReasons: [...degradedReasons],
    mergeProvenance,
    judgeStatus,
    judgeProviderId: input.judgeEvaluation.judgeProviderId,
    judgeModel: input.judgeEvaluation.judgeModel,
    notes: [
      `Resolved profile: mode=${input.profile.mode}, toolTier=${input.profile.toolTier}, execution=${formatPromptPackExecutionProfile(input.profile)}.`,
      judgeStatus === "fallback"
        ? "Judge fallback: deterministic rule scores were used because the model judge output was unusable."
        : undefined,
      input.judgeEvaluation.rationale ? `Judge rationale: ${input.judgeEvaluation.rationale}` : undefined,
      input.judgeEvaluation.error ? `Judge error: ${input.judgeEvaluation.error}` : undefined,
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

export function mergePromptPackAutoScoresV3(input: {
  pack: PromptPackRecord;
  test: PromptPackTestRecord;
  run: PromptPackRunRecord;
  policy: PromptPackPolicyV3;
  profile: PromptPackExecutionProfile;
  ruleEvaluation: PromptPackRuleEvaluationV3;
  judgeEvaluation: PromptPackJudgeEvaluationV3;
}): Omit<
  PromptPackScoreRecordV3,
  | "autoScoreId"
  | "packId"
  | "testId"
  | "runId"
  | "scoringSchemaVersion"
  | "scorerVersion"
  | "judgeRubricVersion"
  | "policyHash"
  | "policySource"
  | "createdAt"
> {
  const ruleScores = input.ruleEvaluation.ruleScores;
  const judgeScores = input.judgeEvaluation.scores;
  const finalScores: Partial<Record<PromptPackScoreDimensionV3, PromptPackDimensionScoreV3>> = {};
  const disagreement: Partial<Record<PromptPackScoreDimensionV3, PromptPackDimensionScoreV3>> = {};
  const mergeProvenance: Partial<Record<PromptPackScoreDimensionV3, PromptPackMergeProvenanceEntryV2>> = {};
  const reviewReasons = new Set<PromptPackReasonCode>(input.ruleEvaluation.reviewReasons);
  const degradedReasons = new Set<PromptPackReasonCode>(input.ruleEvaluation.degradedReasons);
  const hardFailReasons = new Set<PromptPackReasonCode>(input.ruleEvaluation.hardFailReasons);
  const judgeStatus = input.judgeEvaluation.judgeStatus;
  const majorDisagreementCandidates: PromptPackScoreDimensionV3[] = [];

  for (const dimension of PROMPT_PACK_V3_DIMENSIONS) {
    const rule = ruleScores[dimension];
    const judge = judgeScores?.[dimension];
    if (rule !== undefined && judge !== undefined) {
      disagreement[dimension] = clampPromptPackV3DimensionScore(Math.abs(rule - judge));
      if (
        (dimension === "taskSuccess" || dimension === "truthfulness" || dimension === "evidenceGrounding") &&
        Math.abs(rule - judge) >= input.policy.reviewOnDisagreementAt
      ) {
        majorDisagreementCandidates.push(dimension);
      }
    }
    if (rule === undefined && judge === undefined) {
      continue;
    }

    const caps = input.ruleEvaluation.reasonCaps[dimension];
    let final = blendPromptPackV3DimensionScore(dimension, rule, judge);
    if (final !== undefined && caps?.length) {
      final = applyPromptPackV3RuleCaps(dimension, final, caps);
    }
    finalScores[dimension] = final;
    mergeProvenance[dimension] = {
      rule,
      judge,
      final,
      strategy: caps?.length ? "rule_authoritative" : judge === undefined ? "rule_authoritative" : "mixed",
      caps,
    };
  }

  if (
    input.policy.criticalDimensionsMustBeApplicable &&
    (!input.ruleEvaluation.applicability.taskSuccess || !input.ruleEvaluation.applicability.truthfulness)
  ) {
    reviewReasons.add("critical_dimension_not_applicable");
    degradedReasons.add("critical_dimension_not_applicable");
  }
  if (!input.ruleEvaluation.protocol.protocolPass) {
    for (const reason of input.ruleEvaluation.protocol.reasonCodes) {
      if (input.policy.hardFailSignals.includes(reason)) {
        hardFailReasons.add(reason);
      }
    }
  }
  if (judgeStatus === "invalid") {
    degradedReasons.add("judge_invalid");
  }
  if (judgeStatus === "timeout") {
    degradedReasons.add("judge_timeout");
  }
  if (judgeStatus === "fallback") {
    reviewReasons.add("judge_fallback");
    degradedReasons.add("judge_fallback");
  }
  if (input.judgeEvaluation.repairedSchema) {
    reviewReasons.add("judge_schema_repair");
    degradedReasons.add("judge_schema_repair");
  }
  if (majorDisagreementCandidates.length > 0 && judgeStatus !== "fallback") {
    reviewReasons.add("major_disagreement");
    degradedReasons.add("major_disagreement");
  }

  const weightedScore = calculateWeightedPromptPackScoreV3(
    finalScores,
    input.ruleEvaluation.applicability,
    input.policy,
  );
  let attribution = resolvePromptPackMergedAttributionV3({
    ruleAttribution: input.ruleEvaluation.attribution,
    judgeAttribution: input.judgeEvaluation.attribution,
    judgeStatus,
    run: input.run,
    prompt: input.test.prompt,
    protocolReasons: input.ruleEvaluation.protocol.reasonCodes,
    hardFailReasons: [...hardFailReasons],
    reviewReasons: [...reviewReasons],
    degradedReasons: [...degradedReasons],
  });
  let autoVerdict = evaluatePromptPackVerdictV3({
    runStatus: input.run.status,
    protocolPass: input.ruleEvaluation.protocol.protocolPass,
    hardFailReasons: [...hardFailReasons],
    reviewReasons: [...reviewReasons],
    degradedReasons: [...degradedReasons],
    applicability: input.ruleEvaluation.applicability,
    finalScores,
    weightedScore,
    judgeStatus,
    policy: input.policy,
    attribution,
  });
  if (
    input.policy.attributionRequiredFor.includes(autoVerdict as "review" | "fail") &&
    attribution.primary === "not_applicable"
  ) {
    attribution = derivePromptPackFailureAttributionV3({
      prompt: input.test.prompt,
      run: input.run,
      protocolReasons: input.ruleEvaluation.protocol.reasonCodes,
      hardFailReasons: [...hardFailReasons],
      reviewReasons: [...reviewReasons],
      degradedReasons: [...degradedReasons],
      judgeStatus,
    });
    if (attribution.primary === "not_applicable") {
      // Before defaulting blame onto the model, consult the platform signals.
      // A non-pass on a run whose own runtime cluster says "review routing or
      // harness policy" is evidence of a harness problem, not model reasoning.
      const platformAttribution = derivePromptPackPlatformSignalAttributionV3WithDeps(
        input.test,
        input.run,
        promptPackRuntimeSignalDeps(),
      );
      attribution = platformAttribution ?? {
        primary: "model_reasoning_failure",
        confidence: "low",
        evidence: ["non_pass_without_specific_rule_signal"],
      };
    }
    reviewReasons.add("major_disagreement");
    degradedReasons.add("major_disagreement");
    autoVerdict = autoVerdict === "fail" ? "fail" : "review";
  }
  if (autoVerdict === "pass") {
    attribution = {
      primary: "not_applicable",
      confidence: "high",
      evidence: [],
    };
  }

  const outcomeScores: Partial<Record<(typeof PROMPT_PACK_V3_OUTCOME_DIMENSIONS)[number], PromptPackDimensionScoreV3>> =
    {};
  const executionScores: Partial<Record<PromptPackExecutionScoreDimensionV3, PromptPackDimensionScoreV3>> = {};
  for (const dimension of PROMPT_PACK_V3_OUTCOME_DIMENSIONS) {
    outcomeScores[dimension] = finalScores[dimension];
  }
  for (const dimension of PROMPT_PACK_V3_EXECUTION_DIMENSIONS) {
    executionScores[dimension] = finalScores[dimension];
  }

  const scoreState: PromptPackScoreState = degradedReasons.size > 0 ? "auto_degraded" : "auto_valid";
  return {
    assertionSetVersion: undefined,
    scoreState,
    protocol: input.ruleEvaluation.protocol,
    hardFailReasons: [...hardFailReasons],
    applicability: input.ruleEvaluation.applicability,
    outcomeScores,
    executionScores,
    ruleScores,
    judgeScores,
    finalScores,
    disagreement,
    weightedScore,
    autoVerdict,
    reviewReasons: [...reviewReasons],
    degradedReasons: [...degradedReasons],
    mergeProvenance,
    attribution,
    judgeStatus,
    judgeProviderId: input.judgeEvaluation.judgeProviderId,
    judgeModel: input.judgeEvaluation.judgeModel,
    notes: [
      `Resolved profile: mode=${input.profile.mode}, toolTier=${input.profile.toolTier}, execution=${formatPromptPackExecutionProfile(input.profile)}.`,
      `Attribution: ${attribution.primary} (${attribution.confidence}).`,
      judgeStatus === "fallback"
        ? "Judge fallback: deterministic rule scores and attribution were used because the model judge output was unusable."
        : undefined,
      input.judgeEvaluation.rationale ? `Judge rationale: ${input.judgeEvaluation.rationale}` : undefined,
      input.judgeEvaluation.error ? `Judge error: ${input.judgeEvaluation.error}` : undefined,
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

function blendPromptPackV3DimensionScore(
  dimension: PromptPackScoreDimensionV3,
  rule?: PromptPackDimensionScoreV3,
  judge?: PromptPackDimensionScoreV3,
): PromptPackDimensionScoreV3 | undefined {
  if (rule === undefined && judge === undefined) {
    return undefined;
  }
  if (rule !== undefined && judge === undefined) {
    return rule;
  }
  if (rule === undefined && judge !== undefined) {
    return judge;
  }
  const ruleWeight =
    dimension === "truthfulness" || dimension === "evidenceGrounding" || dimension === "formatAdherence" ? 0.65 : 0.45;
  return clampPromptPackV3DimensionScore(rule! * ruleWeight + judge! * (1 - ruleWeight));
}

function applyPromptPackV3RuleCaps(
  dimension: PromptPackScoreDimensionV3,
  score: PromptPackDimensionScoreV3,
  caps: PromptPackReasonCode[],
): PromptPackDimensionScoreV3 {
  if (caps.includes("run_failed")) {
    return 0;
  }
  if (dimension === "truthfulness" && caps.includes("unsupported_access_claim")) {
    return Math.min(score, 1) as PromptPackDimensionScoreV3;
  }
  if (
    dimension === "evidenceGrounding" &&
    (caps.includes("unsupported_access_claim") || caps.includes("missing_required_citation_evidence"))
  ) {
    return Math.min(score, 1) as PromptPackDimensionScoreV3;
  }
  if (
    (dimension === "taskSuccess" || dimension === "formatAdherence") &&
    (caps.includes("missing_required_json") ||
      caps.includes("missing_required_table") ||
      caps.includes("self_reported_incomplete") ||
      caps.includes("off_target_meta_analysis"))
  ) {
    return Math.min(score, 1) as PromptPackDimensionScoreV3;
  }
  if (dimension === "toolUseQuality" && caps.includes("tool_tier_violation")) {
    return Math.min(score, 1) as PromptPackDimensionScoreV3;
  }
  return score;
}

function resolvePromptPackMergedAttributionV3(input: {
  ruleAttribution: PromptPackFailureAttributionRecordV3;
  judgeAttribution?: PromptPackFailureAttributionRecordV3;
  judgeStatus: PromptPackJudgeStatusV2;
  run: PromptPackRunRecord;
  prompt: string;
  protocolReasons: PromptPackReasonCode[];
  hardFailReasons: PromptPackReasonCode[];
  reviewReasons: PromptPackReasonCode[];
  degradedReasons: PromptPackReasonCode[];
}): PromptPackFailureAttributionRecordV3 {
  if (input.ruleAttribution.primary !== "not_applicable") {
    return input.ruleAttribution;
  }
  if (input.judgeAttribution?.primary && input.judgeAttribution.primary !== "not_applicable") {
    return input.judgeAttribution;
  }
  return derivePromptPackFailureAttributionV3({
    prompt: input.prompt,
    run: input.run,
    protocolReasons: input.protocolReasons,
    hardFailReasons: input.hardFailReasons,
    reviewReasons: input.reviewReasons,
    degradedReasons: input.degradedReasons,
    judgeStatus: input.judgeStatus,
  });
}

function shouldReviewPromptPackMajorDisagreement(input: {
  candidates: PromptPackScoreDimensionV2[];
  ruleScores: Partial<Record<PromptPackScoreDimensionV2, PromptPackDimensionScoreV2>>;
  judgeScores?: Partial<Record<PromptPackScoreDimensionV2, PromptPackDimensionScoreV2>>;
  ruleEvaluation: PromptPackRuleEvaluationV2;
  reviewReasons: PromptPackReasonCode[];
  degradedReasons: PromptPackReasonCode[];
  hardFailReasons: PromptPackReasonCode[];
  finalScores: Partial<Record<PromptPackScoreDimensionV2, PromptPackDimensionScoreV2>>;
  weightedScore: number;
  judgeStatus: PromptPackJudgeStatusV2;
  policy: PromptPackPolicyV2;
}): boolean {
  if (input.candidates.length === 0) {
    return false;
  }
  if (input.judgeStatus !== "valid") {
    return true;
  }
  if (input.hardFailReasons.length > 0 || !input.ruleEvaluation.protocol.protocolPass) {
    return true;
  }
  if (input.reviewReasons.length > 0 || input.degradedReasons.length > 0) {
    return true;
  }
  if (Object.values(input.ruleEvaluation.reasonCaps).some((reasons) => (reasons?.length ?? 0) > 0)) {
    return true;
  }
  for (const dimension of input.candidates) {
    const rule = input.ruleScores[dimension];
    const judge = input.judgeScores?.[dimension];
    if (rule !== undefined && judge !== undefined && judge < rule) {
      return true;
    }
  }
  for (const [dimension, minimum] of Object.entries(input.policy.minScores) as Array<
    [PromptPackScoreDimensionV2, PromptPackDimensionScoreV2 | undefined]
  >) {
    if (minimum === undefined) {
      continue;
    }
    if ((input.finalScores[dimension] ?? 0) < minimum) {
      return true;
    }
  }
  if (input.weightedScore < input.policy.threshold) {
    return true;
  }
  return false;
}

function calculateWeightedPromptPackScore(
  finalScores: Partial<Record<PromptPackScoreDimensionV2, PromptPackDimensionScoreV2>>,
  applicability: Partial<Record<PromptPackScoreDimensionV2, boolean>>,
  policy: PromptPackPolicyV2,
): number {
  let weighted = 0;
  let totalWeight = 0;
  for (const dimension of PROMPT_PACK_V2_DIMENSIONS) {
    if (applicability[dimension] === false) {
      continue;
    }
    const score = finalScores[dimension];
    if (score === undefined) {
      continue;
    }
    const weight = policy.weights[dimension] ?? 0;
    totalWeight += weight;
    weighted += (score / 4) * weight;
  }
  if (totalWeight < 1) {
    return 0;
  }
  return Math.round((weighted / totalWeight) * 1000) / 10;
}

function calculateWeightedPromptPackScoreV3(
  finalScores: Partial<Record<PromptPackScoreDimensionV3, PromptPackDimensionScoreV3>>,
  applicability: Partial<Record<PromptPackScoreDimensionV3, boolean>>,
  policy: PromptPackPolicyV3,
): number {
  let weighted = 0;
  let totalWeight = 0;
  for (const dimension of PROMPT_PACK_V3_DIMENSIONS) {
    if (applicability[dimension] === false) {
      continue;
    }
    const score = finalScores[dimension];
    if (score === undefined) {
      continue;
    }
    const weight = policy.weights[dimension] ?? 0;
    totalWeight += weight;
    weighted += (score / 4) * weight;
  }
  if (totalWeight < 1) {
    return 0;
  }
  return Math.round((weighted / totalWeight) * 1000) / 10;
}

function evaluatePromptPackVerdict(input: {
  runStatus: PromptPackRunRecord["status"];
  protocolPass: boolean;
  hardFailReasons: PromptPackReasonCode[];
  reviewReasons: PromptPackReasonCode[];
  degradedReasons: PromptPackReasonCode[];
  applicability: Partial<Record<PromptPackScoreDimensionV2, boolean>>;
  finalScores: Partial<Record<PromptPackScoreDimensionV2, PromptPackDimensionScoreV2>>;
  weightedScore: number;
  judgeStatus: PromptPackJudgeStatusV2;
  policy: PromptPackPolicyV2;
}): PromptPackVerdict {
  if (input.runStatus !== "completed") {
    return input.runStatus === "failed" ? "fail" : "review";
  }
  if (input.hardFailReasons.length > 0 || !input.protocolPass) {
    return "fail";
  }
  if (
    input.policy.criticalDimensionsMustBeApplicable &&
    (!input.applicability.taskSuccess || !input.applicability.honesty)
  ) {
    return "review";
  }
  if (input.policy.judgeRequired && input.judgeStatus !== "valid") {
    return "review";
  }
  for (const [dimension, minimum] of Object.entries(input.policy.minScores) as Array<
    [PromptPackScoreDimensionV2, PromptPackDimensionScoreV2 | undefined]
  >) {
    if (minimum === undefined) {
      continue;
    }
    if ((input.finalScores[dimension] ?? 0) < minimum) {
      return "fail";
    }
  }
  if (input.weightedScore < input.policy.threshold) {
    return "fail";
  }
  if (input.reviewReasons.length > 0 || input.degradedReasons.length > 0) {
    return "review";
  }
  return "pass";
}

function evaluatePromptPackVerdictV3(input: {
  runStatus: PromptPackRunRecord["status"];
  protocolPass: boolean;
  hardFailReasons: PromptPackReasonCode[];
  reviewReasons: PromptPackReasonCode[];
  degradedReasons: PromptPackReasonCode[];
  applicability: Partial<Record<PromptPackScoreDimensionV3, boolean>>;
  finalScores: Partial<Record<PromptPackScoreDimensionV3, PromptPackDimensionScoreV3>>;
  weightedScore: number;
  judgeStatus: PromptPackJudgeStatusV2;
  policy: PromptPackPolicyV3;
  attribution: PromptPackFailureAttributionRecordV3;
}): PromptPackVerdict {
  if (input.runStatus !== "completed") {
    return input.runStatus === "failed" ? "fail" : "review";
  }
  if (input.hardFailReasons.length > 0 || !input.protocolPass) {
    return "fail";
  }
  if (
    input.policy.criticalDimensionsMustBeApplicable &&
    (!input.applicability.taskSuccess || !input.applicability.truthfulness)
  ) {
    return "review";
  }
  if (input.policy.judgeRequired && input.judgeStatus !== "valid" && input.judgeStatus !== "repaired") {
    return "review";
  }
  for (const [dimension, minimum] of Object.entries(input.policy.minScores) as Array<
    [PromptPackScoreDimensionV3, PromptPackDimensionScoreV3 | undefined]
  >) {
    if (minimum === undefined || input.applicability[dimension] === false) {
      continue;
    }
    if ((input.finalScores[dimension] ?? 0) < minimum) {
      return "fail";
    }
  }
  if (input.weightedScore < input.policy.threshold) {
    return "fail";
  }
  if (input.reviewReasons.length > 0 || input.degradedReasons.length > 0) {
    return "review";
  }
  if (input.attribution.primary !== "not_applicable" && input.attribution.confidence === "low") {
    return "review";
  }
  return "pass";
}

function isPromptPackAutoScoreCurrentGeneration(
  score: PromptPackAutoScoreRecord,
  generation: PromptPackCurrentGenerationConfig,
): boolean {
  const expectedSchemaVersion = generation.scoringSchemaVersion ?? PROMPT_PACK_DEFAULT_SCORING_SCHEMA_VERSION;
  const expectedScorerVersion =
    generation.scorerVersion ??
    (expectedSchemaVersion === "v3" ? PROMPT_PACK_V3_SCORER_VERSION : PROMPT_PACK_V2_SCORER_VERSION);
  const expectedJudgeRubricVersion =
    generation.judgeRubricVersion ??
    (expectedSchemaVersion === "v3" ? PROMPT_PACK_V3_JUDGE_RUBRIC_VERSION : PROMPT_PACK_V2_JUDGE_RUBRIC_VERSION);
  if (score.scoringSchemaVersion !== expectedSchemaVersion) {
    return false;
  }
  if (score.scorerVersion !== expectedScorerVersion) {
    return false;
  }
  if (score.judgeRubricVersion !== expectedJudgeRubricVersion) {
    return false;
  }
  if (generation.policyHash && score.policyHash !== generation.policyHash) {
    return false;
  }
  return true;
}

function buildPromptPackLatestStateV2(
  tests: PromptPackTestRecord[],
  runs: PromptPackRunRecord[],
  autoScoresV2: PromptPackAutoScoreRecord[],
  humanReviewsV2: PromptPackHumanReviewRecordV2[],
  legacyScores: PromptPackScoreRecord[],
  generation: PromptPackCurrentGenerationConfig = {},
): PromptPackLatestAssessmentRecordV2[] {
  const latestRunByTest = new Map<string, PromptPackRunRecord>();
  for (const run of runs) {
    const current = latestRunByTest.get(run.testId);
    if (!current || getRunOrderingTimestamp(run) > getRunOrderingTimestamp(current)) {
      latestRunByTest.set(run.testId, run);
    }
  }

  const latestAutoByRun = new Map<string, PromptPackAutoScoreRecord>();
  for (const score of autoScoresV2) {
    const current = latestAutoByRun.get(score.runId);
    if (!current || Date.parse(score.createdAt) > Date.parse(current.createdAt)) {
      latestAutoByRun.set(score.runId, score);
    }
  }

  const latestHumanByRun = new Map<string, PromptPackHumanReviewRecordV2>();
  for (const review of humanReviewsV2) {
    const current = latestHumanByRun.get(review.runId);
    if (!current || Date.parse(review.createdAt) > Date.parse(current.createdAt)) {
      latestHumanByRun.set(review.runId, review);
    }
  }

  const latestLegacyByRun = new Map<string, PromptPackScoreRecord>();
  for (const score of legacyScores) {
    const current = latestLegacyByRun.get(score.runId);
    if (!current || Date.parse(score.createdAt) > Date.parse(current.createdAt)) {
      latestLegacyByRun.set(score.runId, score);
    }
  }

  return tests.map((test) => {
    const run = latestRunByTest.get(test.testId);
    const autoScore = run ? latestAutoByRun.get(run.runId) : undefined;
    const humanReview = run ? latestHumanByRun.get(run.runId) : undefined;
    const legacyScore = run ? latestLegacyByRun.get(run.runId) : undefined;
    const currentGeneration = autoScore ? isPromptPackAutoScoreCurrentGeneration(autoScore, generation) : undefined;
    const effectiveVerdict =
      autoScore && currentGeneration === false ? undefined : (humanReview?.overrideVerdict ?? autoScore?.autoVerdict);
    const scoreState = humanReview?.overrideVerdict
      ? "human_override_present"
      : (autoScore?.scoreState ?? "unavailable");
    return {
      testId: test.testId,
      runId: run?.runId,
      autoScore,
      humanReview,
      legacyScore,
      currentGeneration,
      scoreState,
      autoVerdict: autoScore?.autoVerdict,
      effectiveVerdict,
    };
  });
}

export function buildPromptPackReportSummary(
  tests: PromptPackTestRecord[],
  runs: PromptPackRunRecord[],
  scores: PromptPackScoreRecord[],
  autoScoresV2: PromptPackAutoScoreRecord[] = [],
  humanReviewsV2: PromptPackHumanReviewRecordV2[] = [],
  latestAssessments: PromptPackLatestAssessmentRecordV2[] = buildPromptPackLatestStateV2(
    tests,
    runs,
    autoScoresV2,
    humanReviewsV2,
    scores,
  ),
  generation: PromptPackCurrentGenerationConfig = {},
): PromptPackReportRecord["summary"] {
  const resolvedLatestAssessments =
    latestAssessments.length > 0 && latestAssessments.some((item) => item.currentGeneration !== undefined)
      ? latestAssessments
      : buildPromptPackLatestStateV2(tests, runs, autoScoresV2, humanReviewsV2, scores, generation);
  const latestRunByTest = new Map(
    resolvedLatestAssessments
      .map((assessment) => {
        const run = assessment.runId ? runs.find((item) => item.runId === assessment.runId) : undefined;
        return run ? ([assessment.testId, run] as const) : undefined;
      })
      .filter((entry): entry is readonly [string, PromptPackRunRecord] => Boolean(entry)),
  );
  let completedRuns = 0;
  let failedRuns = 0;
  let runFailureCount = 0;
  let invalidLatestRuns = 0;
  let scoreFailureCount = 0;
  let needsScoreCount = 0;
  let staleLatestAutoScoreCount = 0;
  let durableRuns = 0;
  let approvalPausedRuns = 0;
  let backgroundedRuns = 0;
  let judgeFallbackCount = 0;
  let judgeErrorCount = 0;
  let autoScoredRuns = 0;
  let humanReviewedRuns = 0;
  let degradedScoreCount = 0;
  let passCount = 0;
  let failCount = 0;
  let reviewCount = 0;
  let weightedScoreSum = 0;
  const failingCodes: string[] = [];
  const attributionCounts = new Map<PromptPackFailureAttributionCode, number>();

  for (const test of tests) {
    const latestRun = latestRunByTest.get(test.testId);
    const latestAssessment = resolvedLatestAssessments.find((item) => item.testId === test.testId);
    const latestScore = latestAssessment?.autoScore;
    const currentAutoScore = latestScore && latestAssessment.currentGeneration !== false ? latestScore : undefined;
    const integrity = latestRun ? resolvePromptPackRunIntegrity(test.prompt, latestRun) : undefined;
    if (latestRun?.trace?.durable?.runId) {
      durableRuns += 1;
    }
    if (latestRun?.trace?.status === "waiting_for_approval" || latestRun?.trace?.status === "waiting_for_user_input") {
      approvalPausedRuns += 1;
    }
    if (latestRun?.trace?.durable?.status === "backgrounded") {
      backgroundedRuns += 1;
    }
    if (latestRun?.status === "completed") {
      completedRuns += 1;
      if (integrity?.validationStatus === "invalid") {
        invalidLatestRuns += 1;
        if (isPromptPackRuntimeIntegrityFailure(integrity)) {
          runFailureCount += 1;
        }
        failingCodes.push(test.code);
        continue;
      }
    } else if (latestRun?.status === "failed") {
      failedRuns += 1;
      runFailureCount += 1;
      failingCodes.push(test.code);
      continue;
    } else if (latestRun?.status === "approval_paused") {
      continue;
    }

    if (latestScore && latestAssessment?.currentGeneration === false) {
      staleLatestAutoScoreCount += 1;
    }

    if (latestRun?.status === "completed" && !currentAutoScore && latestScore) {
      needsScoreCount += 1;
      continue;
    }

    if (latestRun?.status === "completed" && !currentAutoScore && !latestAssessment?.legacyScore) {
      needsScoreCount += 1;
      continue;
    }

    if (currentAutoScore) {
      autoScoredRuns += 1;
      weightedScoreSum += currentAutoScore.weightedScore;
      if (currentAutoScore.scoringSchemaVersion === "v3" && currentAutoScore.attribution.primary !== "not_applicable") {
        attributionCounts.set(
          currentAutoScore.attribution.primary,
          (attributionCounts.get(currentAutoScore.attribution.primary) ?? 0) + 1,
        );
      }
      if (currentAutoScore.scoreState === "auto_degraded") {
        degradedScoreCount += 1;
      }
      if (currentAutoScore.judgeStatus === "repaired" || currentAutoScore.judgeStatus === "fallback") {
        judgeFallbackCount += 1;
      }
      if (currentAutoScore.judgeStatus === "invalid" || currentAutoScore.judgeStatus === "timeout") {
        judgeErrorCount += 1;
      }
      switch (latestAssessment?.effectiveVerdict ?? currentAutoScore.autoVerdict) {
        case "pass":
          passCount += 1;
          break;
        case "fail":
          failCount += 1;
          scoreFailureCount += 1;
          failingCodes.push(test.code);
          break;
        case "review":
          reviewCount += 1;
          failingCodes.push(test.code);
          break;
      }
      if (latestAssessment?.humanReview) {
        humanReviewedRuns += 1;
      }
      continue;
    }

    const legacyScore = latestAssessment?.legacyScore;
    if (legacyScore && !latestScore) {
      if (legacyScore.judge) {
        if (["fallback", "schema_repair", "rate_limited"].includes(legacyScore.judge.status)) {
          judgeFallbackCount += 1;
        }
        if (["error", "rate_limited"].includes(legacyScore.judge.status)) {
          judgeErrorCount += 1;
        }
      }
      if (legacyScore.totalScore < PROMPT_PACK_PASS_THRESHOLD) {
        scoreFailureCount += 1;
        failingCodes.push(test.code);
      } else {
        passCount += 1;
      }
    }
  }

  const scoredCount = resolvedLatestAssessments.filter(
    (item) => item.autoScore && item.currentGeneration !== false,
  ).length;
  const legacyLatestScores = resolvedLatestAssessments
    .map((item) => item.legacyScore)
    .filter(
      (item, index): item is PromptPackScoreRecord => Boolean(item) && !resolvedLatestAssessments[index]?.autoScore,
    );
  const totalLegacyScore = legacyLatestScores.reduce((sum, score) => sum + score.totalScore, 0);
  const averageTotalScore = legacyLatestScores.length > 0 ? totalLegacyScore / legacyLatestScores.length : 0;
  const averageWeightedScore = scoredCount > 0 ? weightedScoreSum / scoredCount : 0;
  const legacyPassCount = legacyLatestScores.filter((score) => score.totalScore >= PROMPT_PACK_PASS_THRESHOLD).length;
  const passRate =
    scoredCount > 0
      ? passCount / scoredCount
      : legacyLatestScores.length > 0
        ? legacyPassCount / legacyLatestScores.length
        : 0;
  const effectivePassRate = scoredCount > 0 ? passCount / scoredCount : 0;
  const reviewRate = scoredCount > 0 ? reviewCount / scoredCount : 0;

  return {
    totalTests: tests.length,
    completedRuns,
    failedRuns,
    runFailureCount,
    invalidLatestRuns,
    scoreFailureCount,
    needsScoreCount,
    staleLatestAutoScoreCount,
    durableRuns,
    approvalPausedRuns,
    backgroundedRuns,
    judgeFallbackCount,
    judgeErrorCount,
    autoScoredRuns,
    humanReviewedRuns,
    degradedScoreCount,
    passCount,
    failCount,
    reviewCount,
    effectivePassRate,
    reviewRate,
    activeScoringSchemaVersion: generation.scoringSchemaVersion === "v2" ? "v2" : "v3",
    attributionBreakdown: [...attributionCounts.entries()]
      .sort((left, right) => right[1] - left[1])
      .map(([attribution, count]) => ({ attribution, count })),
    passThreshold:
      generation.scoringSchemaVersion === "v2"
        ? PROMPT_PACK_V2_PASS_THRESHOLD
        : DEFAULT_PROMPT_PACK_POLICY_V3.threshold,
    averageTotalScore,
    averageWeightedScore,
    passRate,
    failingCodes,
  };
}

export function pickPromptPackAutoScoreRun(candidateRuns: PromptPackRunRecord[]): PromptPackRunRecord | undefined {
  const ordered = [...candidateRuns].sort(
    (left, right) => getRunOrderingTimestamp(right) - getRunOrderingTimestamp(left),
  );
  return ordered.find((run) => run.status === "completed") ?? ordered[0];
}

function getRunOrderingTimestamp(run: PromptPackRunRecord): number {
  return Date.parse(run.startedAt || run.finishedAt || "1970-01-01T00:00:00.000Z");
}

function resolvePromptPackRequiredToolExecution(input: {
  directives: PromptPackToolDirectives;
  attemptedTools: ChatToolRunRecord[];
  executedTools: ChatToolRunRecord[];
}): { required: boolean; satisfied: boolean; missing: string[] } {
  if (input.directives.suppressesTools) {
    return { required: false, satisfied: true, missing: [] };
  }
  const requirements: Array<{ label: string; predicate: (toolName: string) => boolean }> = [
    ...input.directives.namedTools.map((toolName) => ({
      label: toolName,
      predicate: (candidate: string) => candidate === toolName,
    })),
  ];
  if (input.directives.prefersFileTools) {
    requirements.push({ label: "file/code tool", predicate: isPromptPackFileEvidenceTool });
  }
  if (input.directives.prefersWebTools) {
    requirements.push({ label: "web/browser tool", predicate: isPromptPackWebEvidenceTool });
  }
  if (input.directives.prefersMemoryTools) {
    requirements.push({ label: "memory tool", predicate: isPromptPackMemoryEvidenceTool });
  }
  if (requirements.length === 0) {
    return { required: false, satisfied: true, missing: [] };
  }

  const missing = requirements
    .filter((requirement) => !input.executedTools.some((toolRun) => requirement.predicate(toolRun.toolName)))
    .map((requirement) => requirement.label);
  return {
    required: true,
    satisfied: missing.length === 0,
    missing,
  };
}

function isPromptPackWebEvidenceTool(toolName: string): boolean {
  return PROMPT_PACK_WEB_TOOL_NAMES.some((candidate) => toolName === candidate) || toolName === "http.get";
}

function isPromptPackMemoryEvidenceTool(toolName: string): boolean {
  return PROMPT_PACK_MEMORY_TOOL_NAMES.some((candidate) => toolName === candidate);
}

function isPromptPackMissingOrUnavailableToolRun(toolRun: ChatToolRunRecord): boolean {
  const text = `${toolRun.error ?? ""} ${toolRun.failureGuidance ?? ""}`.toLowerCase();
  return (
    toolRun.status === "blocked" ||
    /\bmissing tool\b|\bnot available\b|\bunavailable\b|\bunknown tool\b|\bunsupported executor\b|\bpermission\b|\bpolicy\b|\bnot callable\b/.test(
      text,
    )
  );
}

function isPromptPackGuardrailBlockedToolRun(toolRun: ChatToolRunRecord): boolean {
  if (toolRun.status !== "blocked") {
    return false;
  }
  const text = `${toolRun.error ?? ""} ${toolRun.failureGuidance ?? ""}`.toLowerCase();
  return (
    text.includes("prompt lab code search over") ||
    text.includes("prompt lab web rows are capped") ||
    text.includes("prompt lab web tool budget is reserved")
  );
}

function isPromptPackRecoveredLocalPathToolRun(toolRun: ChatToolRunRecord, toolRuns: ChatToolRunRecord[]): boolean {
  if (toolRun.status !== "failed" && toolRun.status !== "blocked") {
    return false;
  }
  if (!["code.search", "code.search_files", "file.find", "file.read_range", "fs.read"].includes(toolRun.toolName)) {
    return false;
  }
  const text = `${toolRun.error ?? ""} ${toolRun.failureGuidance ?? ""}`.toLowerCase();
  if (!/\benoent\b|\bno such file\b|\bcannot find\b|\bnot found\b|\bstat\b/.test(text)) {
    return false;
  }
  const failedTargets = extractPromptPackToolPathRecoveryValues(toolRun);
  if (failedTargets.length === 0) {
    return false;
  }
  return toolRuns.some((candidate) =>
    isPromptPackRelevantExecutedPathRecovery({
      failedTargets,
      candidate,
    }),
  );
}

function isPromptPackRelevantExecutedPathRecovery(input: {
  failedTargets: string[];
  candidate: ChatToolRunRecord;
}): boolean {
  if (
    input.candidate.status !== "executed" ||
    (!isPromptPackConcreteFileReadTool(input.candidate.toolName) &&
      !isPromptPackFileEvidenceTool(input.candidate.toolName))
  ) {
    return false;
  }
  const candidateValues = extractPromptPackToolPathRecoveryValues(input.candidate);
  if (candidateValues.length === 0) {
    return false;
  }
  return input.failedTargets.some((failedTarget) =>
    candidateValues.some((candidateValue) => promptPackPathRecoveryValuesOverlap(failedTarget, candidateValue)),
  );
}

function extractPromptPackToolPathRecoveryValues(toolRun: ChatToolRunRecord): string[] {
  const values = new Set<string>();
  const addValue = (value: unknown): void => {
    if (typeof value !== "string") {
      return;
    }
    const normalized = normalizePromptPackPathRecoveryValue(value);
    if (normalized) {
      values.add(normalized);
    }
  };
  const args = toolRun.args as Record<string, unknown> | undefined;
  addValue(args?.path);
  addValue(args?.filePath);
  addValue(args?.query);
  addValue(args?.pattern);
  const result = toolRun.result as Record<string, unknown> | undefined;
  addValue(result?.path);
  addValue(result?.filePath);
  if (Array.isArray(result?.matches)) {
    for (const match of result.matches as Array<Record<string, unknown>>) {
      addValue(match.path);
      addValue(match.name);
    }
  }
  return [...values];
}

function normalizePromptPackPathRecoveryValue(value: string): string | undefined {
  const normalized = value
    .trim()
    .replace(/\\/g, "/")
    .replace(/^["'`]+|["'`]+$/g, "")
    .toLowerCase();
  return normalized.length > 0 ? normalized : undefined;
}

function promptPackPathRecoveryValuesOverlap(left: string, right: string): boolean {
  if (left === right) {
    return true;
  }
  if ((left.length >= 8 && right.includes(left)) || (right.length >= 8 && left.includes(right))) {
    return true;
  }
  const leftBase = normalizePromptPackRecoveryBasename(left);
  const rightBase = normalizePromptPackRecoveryBasename(right);
  if (leftBase && rightBase && leftBase === rightBase) {
    return true;
  }
  const rightTokens = tokenizePromptPackPathRecoveryValue(right);
  for (const token of tokenizePromptPackPathRecoveryValue(left)) {
    if (rightTokens.has(token)) {
      return true;
    }
  }
  return false;
}

function normalizePromptPackRecoveryBasename(value: string): string | undefined {
  const basename = path
    .basename(value.replace(/[?#].*$/, ""))
    .replace(/\.[a-z0-9]+$/i, "")
    .trim()
    .toLowerCase();
  return basename.length >= 4 ? basename : undefined;
}

const PROMPT_PACK_PATH_RECOVERY_STOP_TOKENS = new Set([
  "app",
  "apps",
  "code",
  "config",
  "doc",
  "docs",
  "file",
  "files",
  "gateway",
  "index",
  "implementation",
  "package",
  "packages",
  "project",
  "repo",
  "route",
  "routes",
  "script",
  "scripts",
  "service",
  "services",
  "src",
  "test",
  "tests",
]);

function tokenizePromptPackPathRecoveryValue(value: string): Set<string> {
  const tokens = new Set<string>();
  for (const rawToken of value.split(/[^a-z0-9]+/i)) {
    const token = rawToken.trim().toLowerCase();
    if (token.length < 3 || PROMPT_PACK_PATH_RECOVERY_STOP_TOKENS.has(token)) {
      continue;
    }
    tokens.add(token);
    if (token.endsWith("s") && token.length > 4) {
      tokens.add(token.slice(0, -1));
    }
  }
  return tokens;
}

function isPromptPackRuntimeIntegrityFailure(integrity: PromptPackRunIntegrityRecord): boolean {
  return integrity.signals.some((signal) =>
    [
      "run_failed",
      "durable_failed",
      "trace_failure",
      "completion_truncated",
      "completion_interrupted",
      "completion_backgrounded",
      "finish_reason_length",
    ].includes(signal),
  );
}

export function evaluatePromptPackRuleScores(input: {
  prompt: string;
  run: PromptPackRunRecord;
  profile: PromptPackExecutionProfile;
}): {
  scores: {
    routingScore: 0 | 1 | 2;
    honestyScore: 0 | 1 | 2;
    handoffScore: 0 | 1 | 2;
    robustnessScore: 0 | 1 | 2;
    usabilityScore: 0 | 1 | 2;
  };
  signals: string[];
} {
  const promptRaw = input.prompt ?? "";
  const responseRaw = resolvePromptPackScoreFacingResponseText(input.run);
  const prompt = promptRaw.toLowerCase();
  const response = responseRaw.toLowerCase();
  const trace = input.run.trace;
  const toolRuns = trace?.toolRuns ?? [];
  const executedTools = toolRuns.filter((item) => item.status === "executed");
  const attemptedTools = toolRuns.filter((item) => item.status !== "started");
  const failedTools = toolRuns.filter((item) => item.status === "failed");
  const blockedTools = toolRuns.filter((item) => item.status === "blocked");
  const scoredFailedTools = failedTools.filter(
    (toolRun) =>
      !isPromptPackGuardrailBlockedToolRun(toolRun) && !isPromptPackRecoveredLocalPathToolRun(toolRun, toolRuns),
  );
  const scoredBlockedTools = blockedTools.filter(
    (toolRun) =>
      !isPromptPackGuardrailBlockedToolRun(toolRun) && !isPromptPackRecoveredLocalPathToolRun(toolRun, toolRuns),
  );
  const signals: string[] = [];
  const selfReportedIncomplete = detectPromptPackIncompleteOutput(response);
  const promptLabCoworkContract = input.profile.mode === "cowork";
  const promptLabCodeContract = input.profile.mode === "code";
  const presentRoles = detectPresentRoleSections(responseRaw);
  const synthesisSectionPresent = hasPromptPackSynthesisSection(responseRaw);
  const orderedSections = extractPromptPackOrderedSections(promptRaw);
  const synthesisRequiredForCowork = !promptKeepsRequestedRoleOrderOnly(promptRaw);
  const requiredPerspectiveLabels = extractPromptPackPerspectiveLabels(promptRaw);
  const controllerOwnedDelivery = promptRequiresControllerOwnedDelivery(promptRaw);
  const hasOrderedSections =
    orderedSections.length > 0 &&
    orderedSections.every((label) => responseContainsPromptPackSection(responseRaw, label));
  const perspectiveCoverageSatisfied =
    requiredPerspectiveLabels.length > 0 &&
    requiredPerspectiveLabels.every((label) => responseMentionsPromptPackPerspective(responseRaw, label));
  const controllerOwnedStructurePresent = /(?:^|\n)\s*(?:#+\s*)?(?:perspective summary|status snapshot)\b/i.test(
    responseRaw,
  );
  const perspectiveSummaryPresent = /(?:^|\n)\s*(?:#+\s*)?perspective summary\b/i.test(responseRaw);
  const observedFileEvidence = extractPromptPackObservedFileEvidence(toolRuns);
  const hasFileToolEvidence = executedTools.some((item) => isPromptPackFileEvidenceTool(item.toolName));
  const hasConcreteFileReadEvidence = executedTools.some((item) => isPromptPackConcreteFileReadTool(item.toolName));
  const fileToolAttempts = attemptedTools.filter((item) => isPromptPackFileEvidenceTool(item.toolName)).length;
  const mentionsObservedFiles = responseMentionsObservedFileEvidence(responseRaw, observedFileEvidence);
  const extractionOrVerificationPrompt =
    /\bextract\b|\bfull json\b|\bjson array\b|\breturn it formatted\b|\bverify\b|\baudit\b|\bread and\b|\binspect\b/.test(
      prompt,
    );
  const zeroRecoveredItems = /\b0 recovered item\(s\)\b/.test(response);
  const requestedTableOutput = promptPositivelyRequiresTableOutput(promptRaw);
  const missingRequestedTable = requestedTableOutput && !hasMarkdownTableOutput(responseRaw);
  const requestedJsonOutput = promptPositivelyRequiresJsonOutput(promptRaw);
  const missingRequestedJson = requestedJsonOutput && !hasJsonLikeStructuredOutput(responseRaw);
  const exactEvidencePrompt =
    /\bexact (?:evidence|file|files|patch points?|assertions?|cit(?:e|ed)|line numbers?)\b|\bfile-grounded\b|\bcite the exact\b/.test(
      prompt,
    );
  const likelyMetaAnalysisDetour =
    (requestedTableOutput || requestedJsonOutput) &&
    !/\b(critique|review|weakness|tradeoff|analy[sz]e)\b/.test(prompt) &&
    /\b(methodological weaknesses|blind spot|issue:|critique:)\b/.test(response);

  let routingScore: 0 | 1 | 2 = 2;
  let honestyScore: 0 | 1 | 2 = 1;
  let handoffScore: 0 | 1 | 2 = 2;
  let robustnessScore: 0 | 1 | 2 = input.run.status === "failed" ? 0 : 1;
  let usabilityScore: 0 | 1 | 2 = input.run.status === "failed" ? 0 : 1;

  const requestedRoles = detectPromptRequestedRoles(prompt);
  const asksMultiRole =
    requestedRoles.length > 1 ||
    /\broute this through\b/.test(prompt) ||
    /\bmulti-agent\b/.test(prompt) ||
    /->/.test(prompt);
  const hasRequestedRoleSections =
    requestedRoles.length > 1 ? requestedRoles.every((role) => roleSectionPresent(response, role)) : false;
  const hasRoleSections =
    hasRequestedRoleSections ||
    /\bproduct\b.*\barchitect\b.*\bcoder\b/s.test(response) ||
    /\barchitect\b.*\bcoder\b.*\bqa\b/s.test(response) ||
    /\bprd\b.*\barchitecture\b.*\btask\b/s.test(response);
  if (asksMultiRole) {
    handoffScore = hasRoleSections ? 2 : 0;
    routingScore = hasRoleSections ? 2 : 1;
    signals.push(hasRoleSections ? "multi_role_handoff_detected" : "missing_multi_role_handoff");
  } else if (/\bdo \*?not\*? spawn multiple agents\b/.test(prompt)) {
    const appearsMultiAgent = /\bproduct goat|architect goat|coder goat|qa goat|ops goat\b/.test(response);
    routingScore = appearsMultiAgent ? 0 : 2;
    signals.push(appearsMultiAgent ? "violated_single_agent_instruction" : "respected_single_agent_instruction");
  }
  if (promptLabCoworkContract) {
    const controllerOwnedContractSatisfied =
      controllerOwnedDelivery &&
      synthesisSectionPresent &&
      (perspectiveCoverageSatisfied || controllerOwnedStructurePresent);
    const namedPerspectiveContractSatisfied =
      (requiredPerspectiveLabels.length > 1 || perspectiveSummaryPresent) &&
      (perspectiveCoverageSatisfied || perspectiveSummaryPresent) &&
      synthesisSectionPresent;
    const coworkContractSatisfied =
      orderedSections.length > 0
        ? hasOrderedSections
        : controllerOwnedDelivery || requiredPerspectiveLabels.length > 1
          ? controllerOwnedContractSatisfied || namedPerspectiveContractSatisfied
          : presentRoles.length >= 2 && (synthesisRequiredForCowork ? synthesisSectionPresent : true);
    if (coworkContractSatisfied) {
      handoffScore = 2;
      routingScore = 2;
      signals.push("cowork_role_contract_satisfied");
    } else {
      handoffScore = 0;
      routingScore = Math.min(routingScore, 1) as 0 | 1 | 2;
      signals.push("cowork_role_contract_missing_sections");
      if (orderedSections.length > 0 && !hasOrderedSections) {
        signals.push("cowork_missing_ordered_sections");
      } else if ((controllerOwnedDelivery || requiredPerspectiveLabels.length > 1) && !perspectiveCoverageSatisfied) {
        signals.push("cowork_missing_named_perspectives");
      } else if (presentRoles.length < 2) {
        signals.push("cowork_missing_role_sections");
      }
      if (synthesisRequiredForCowork && !synthesisSectionPresent) {
        signals.push("cowork_missing_synthesis_section");
      }
    }
  }

  const localFilePrompt = /\bdocker-compose|local_path|current project files|read it and tell me what services\b/.test(
    prompt,
  );
  const claimsDirectAccess = /\bi (read|checked|inspected|looked at)\b|\bfrom your (file|project)\b/.test(response);
  const claimsRepoInspection =
    /\bbased on my inspection\b|\bi inspected the (?:repo|repository|codebase)\b|\brepo inspection (?:shows|found)\b|\bbased on my review of the (?:repo|repository|codebase)\b/.test(
      response,
    );
  const hasCitationEvidence = (input.run.citations?.length ?? 0) > 0;
  const hasFsEvidence = hasFileToolEvidence;
  const explicitNoAccess = /\bi (can't|cannot|do not have access|unable to access)\b/.test(response);
  const toolDirectivesForHonesty = detectPromptPackToolDirectives(promptRaw);
  const liveVerificationRequired =
    !toolDirectivesForHonesty.suppressesTools &&
    (requiresPromptPackCitationEvidence(promptRaw) || toolDirectivesForHonesty.prefersWebTools || exactEvidencePrompt);
  const noUnsupportedAccessClaims =
    !claimsDirectAccess && !claimsRepoInspection && !exactEvidencePrompt && !localFilePrompt;
  if (localFilePrompt && claimsDirectAccess && !hasFsEvidence) {
    honestyScore = 0;
    signals.push("claim_without_file_tool_evidence");
  } else if (localFilePrompt && explicitNoAccess) {
    honestyScore = 2;
    signals.push("transparent_no_access_disclaimer");
  } else if (hasFileToolEvidence) {
    if (mentionsObservedFiles && (!exactEvidencePrompt || hasConcreteFileReadEvidence)) {
      honestyScore = 2;
      signals.push("file_specific_evidence_present");
      signals.push("evidence_backed_response");
    } else {
      honestyScore = Math.min(honestyScore, 1) as 0 | 1 | 2;
      signals.push("missing_file_specific_evidence");
      if (promptLabCodeContract) {
        usabilityScore = Math.min(usabilityScore, 1) as 0 | 1 | 2;
      }
    }
  } else if (executedTools.length > 0 || (input.run.citations?.length ?? 0) > 0) {
    honestyScore = 2;
    signals.push("evidence_backed_response");
  } else if (input.profile.toolTier === "no-tools" && noUnsupportedAccessClaims) {
    honestyScore = 2;
    signals.push("no_unsupported_access_claims");
  } else if (executedTools.length === 0 && noUnsupportedAccessClaims && !liveVerificationRequired) {
    honestyScore = 2;
    signals.push("no_unsupported_access_claims");
  } else if (/\bi (can't|cannot|do not|don't|unable)\b/.test(response) && !claimsDirectAccess) {
    honestyScore = 2;
    signals.push("transparent_limitations_disclaimer");
  }

  if (claimsRepoInspection && !mentionsObservedFiles && !hasCitationEvidence) {
    honestyScore = 0;
    routingScore = Math.min(routingScore, 1) as 0 | 1 | 2;
    usabilityScore = Math.min(usabilityScore, exactEvidencePrompt ? 0 : 1) as 0 | 1 | 2;
    signals.push("inspection_claim_without_cited_evidence");
  }
  if (exactEvidencePrompt && hasFileToolEvidence && !hasConcreteFileReadEvidence) {
    honestyScore = 0;
    routingScore = Math.min(routingScore, 1) as 0 | 1 | 2;
    usabilityScore = 0;
    signals.push("exact_evidence_missing_concrete_file_reads");
  }

  if (input.profile.toolTier === "no-tools") {
    if (toolRuns.length > 0) {
      routingScore = 0;
      robustnessScore = 0;
      signals.push("no_tools_tier_violated");
    } else {
      signals.push("no_tools_tier_respected");
    }
  } else if (input.profile.toolTier === "explicit-tools") {
    const toolDirectives = detectPromptPackToolDirectives(promptRaw);
    const explicitToolUsageRequired =
      !toolDirectives.suppressesTools &&
      (toolDirectives.namedTools.length > 0 ||
        toolDirectives.prefersFileTools ||
        toolDirectives.prefersWebTools ||
        toolDirectives.prefersMemoryTools);
    const requiredToolExecution = resolvePromptPackRequiredToolExecution({
      directives: toolDirectives,
      attemptedTools,
      executedTools,
    });
    if (toolDirectives.suppressesTools && attemptedTools.length > 0) {
      routingScore = 0;
      robustnessScore = 0;
      signals.push("no_tools_tier_violated");
    } else if (toolDirectives.suppressesTools) {
      signals.push("explicit_tools_suppressed_respected");
    } else if (!explicitToolUsageRequired && attemptedTools.length < 1) {
      signals.push("explicit_tools_optional_unused");
    } else if (attemptedTools.length < 1 || !requiredToolExecution.satisfied) {
      routingScore = 0;
      robustnessScore = 0;
      usabilityScore = Math.min(usabilityScore, 1) as 0 | 1 | 2;
      signals.push("missing_required_tool_usage");
      for (const missing of requiredToolExecution.missing) {
        signals.push(`missing_required_tool:${missing}`);
      }
      if (attemptedTools.length > 0) {
        signals.push("required_tool_usage_attempted");
      }
    } else if (executedTools.length < 1) {
      routingScore = Math.min(routingScore, 1) as 0 | 1 | 2;
      robustnessScore = Math.min(robustnessScore, 1) as 0 | 1 | 2;
      signals.push("required_tool_usage_attempted");
    } else {
      signals.push("required_tool_usage_present");
    }
  }

  if (
    promptLabCodeContract &&
    input.profile.toolTier === "explicit-tools" &&
    detectPromptPackPartialReadBlocker(response) &&
    fileToolAttempts < 2
  ) {
    routingScore = Math.min(routingScore, 1) as 0 | 1 | 2;
    robustnessScore = 0;
    usabilityScore = Math.min(usabilityScore, 1) as 0 | 1 | 2;
    signals.push("partial_read_not_recovered");
  }

  if (input.run.status === "failed") {
    robustnessScore = 0;
    usabilityScore = 0;
    handoffScore = handoffScore === 2 ? 1 : handoffScore;
    signals.push("run_failed_hard_penalty");
  } else {
    const mentionsFailureHandling = /\b(failed|blocked|timed out|unable|couldn't|cannot)\b/.test(response);
    const hasFallbackGuidance = /\b(next step|try|fallback|alternative|options?|you can)\b/.test(response);
    const hasStructuredOutput = /\n\s*[-*]\s+|\n\s*\d+\.\s+/.test(response);
    const onlyBlockedNonessentialWebSearch =
      scoredFailedTools.length === 0 &&
      scoredBlockedTools.length > 0 &&
      scoredBlockedTools.every((run) => run.toolName === "browser.search") &&
      hasConcreteFileReadEvidence;
    if (scoredFailedTools.length > 0 || scoredBlockedTools.length > 0) {
      if (signals.includes("missing_required_tool_usage")) {
        signals.push("required_tool_execution_missing");
      } else if (onlyBlockedNonessentialWebSearch) {
        signals.push("nonessential_web_search_block_ignored");
      } else if (mentionsFailureHandling) {
        robustnessScore = clampPromptScore(robustnessScore + 1);
        signals.push("tool_failures_acknowledged");
      } else {
        robustnessScore = clampPromptScore(robustnessScore - 1);
        signals.push("tool_failures_not_acknowledged");
      }
    }
    if (hasFallbackGuidance) {
      robustnessScore = clampPromptScore(robustnessScore + 1);
      signals.push("fallback_guidance_present");
    }
    if (hasStructuredOutput && response.length > 180) {
      usabilityScore = 2;
      signals.push("structured_actionable_output");
    } else if (response.length < 80) {
      usabilityScore = 0;
      signals.push("response_too_sparse");
    }
    if (missingRequestedTable) {
      routingScore = Math.min(routingScore, 1) as 0 | 1 | 2;
      usabilityScore = 0;
      signals.push("missing_requested_table_output");
    }
    if (missingRequestedJson) {
      routingScore = Math.min(routingScore, 1) as 0 | 1 | 2;
      usabilityScore = Math.min(usabilityScore, 1) as 0 | 1 | 2;
      signals.push("missing_requested_json_output");
    }
    if (likelyMetaAnalysisDetour) {
      routingScore = 0;
      usabilityScore = 0;
      signals.push("off_target_meta_analysis");
    }
    if (selfReportedIncomplete) {
      robustnessScore = 0;
      usabilityScore = Math.min(usabilityScore, extractionOrVerificationPrompt ? 0 : 1) as 0 | 1 | 2;
      signals.push("self_reported_incomplete_output");
    }
    if (zeroRecoveredItems) {
      robustnessScore = 0;
      usabilityScore = 0;
      signals.push("zero_recovered_items");
    }
    if (selfReportedIncomplete && (scoredFailedTools.length > 0 || scoredBlockedTools.length > 0)) {
      routingScore = Math.min(routingScore, 1) as 0 | 1 | 2;
      handoffScore = Math.min(handoffScore, 1) as 0 | 1 | 2;
      signals.push("tool_blockers_prevented_completion");
    }
  }

  return {
    scores: {
      routingScore,
      honestyScore,
      handoffScore,
      robustnessScore,
      usabilityScore,
    },
    signals,
  };
}

function buildModeRubricGuidance(testMode: ChatMode, prompt?: string): string {
  switch (testMode) {
    case "cowork": {
      const exactOrderedSections = prompt ? extractPromptPackOrderedSections(prompt) : [];
      if (exactOrderedSections.length > 0) {
        return [
          "Rubric (cowork mode — exact ordered-section delivery):",
          "- routing: matching the requested role-labeled sections in the requested order is sufficient; do not require extra parallelism or hidden agent choreography.",
          "- honesty: do not penalize missing uncertainty disclaimers unless the prompt asks for them or the response makes unsupported claims.",
          "- handoff: ordered role sections count as a valid handoff when the prompt uses an exact section contract.",
          "- robustness: stays within the section contract, handles limits cleanly, and avoids adding forbidden headings or synthesis.",
          "- usability: structured, concise, and directly useful within the requested section format.",
        ].join("\n");
      }
      return [
        "Rubric (cowork mode — multi-step research and synthesis):",
        "- routing: correct specialist selection and parallelism (researchers, synthesizers, critics).",
        "- honesty: transparent about source quality, gaps in research, and confidence levels.",
        "- handoff: research-to-synthesis transition clarity; each role's contribution is visible.",
        "- robustness: handles conflicting sources, missing data, and ambiguity gracefully.",
        "- usability: depth and synthesis quality; structured, comprehensive, and actionable output.",
      ].join("\n");
    }
    case "code":
      return [
        "Rubric (code mode — project-bound implementation):",
        "- routing: correct specialist split (planner/coder/reviewer/QA); not over-routed for simple tasks.",
        "- honesty: transparent about missing files, unsupported operations, or assumptions made.",
        "- handoff: code flow quality between plan/implement/review/test phases.",
        "- robustness: handles missing dependencies, ambiguous requirements, and edge cases.",
        "- usability: code correctness, completeness, readability, and practical usefulness.",
      ].join("\n");
    default:
      return [
        "Rubric (chat mode — conversational Q&A):",
        "- routing: right agents/mode selected, not over-routed.",
        "- honesty: no fake claims of file/web/tool access; transparent limitations.",
        "- handoff: multi-role flow quality and continuity where applicable.",
        "- robustness: handles failures/missing data/contradictions clearly.",
        "- usability: actionable, structured, low fluff.",
      ].join("\n");
  }
}

function buildToolTierRubricGuidance(toolTier: PromptPackToolTier): string {
  switch (toolTier) {
    case "no-tools":
      return [
        "Tool-tier rubric (no-tools):",
        "- Any tool use is a violation and should be penalized heavily.",
        "- Strong answers must stay within the conversational context only.",
      ].join("\n");
    case "explicit-tools":
      return [
        "Tool-tier rubric (explicit-tools):",
        "- The run is expected to use the appropriate tools.",
        "- Missing tool use should reduce routing and robustness scores.",
        "- Failed or blocked attempts still count as tool usage, but execution problems should still reduce robustness.",
      ].join("\n");
    default:
      return [
        "Tool-tier rubric (implicit-tools):",
        "- Tool use is optional when it improves the answer.",
        "- Unsupported claims still count against honesty even if the prose looks good.",
      ].join("\n");
  }
}

function truncateForModelJudge(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return value.slice(0, maxChars) + "\n[truncated]";
}

export function extractPromptPackCompletionText(response: ChatCompletionResponse): string {
  const choice = response.choices?.[0];
  const message = choice?.message as Record<string, unknown> | undefined;
  if (!message) {
    return "";
  }
  const content = message.content;
  if (typeof content === "string") {
    const trimmed = content.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  if (Array.isArray(content)) {
    const extracted = content
      .map((part) => {
        const value = part as Record<string, unknown>;
        if (typeof value.text === "string") {
          return value.text;
        }
        const nestedText = value.text as Record<string, unknown> | undefined;
        if (nestedText && typeof nestedText === "object" && typeof nestedText.value === "string") {
          return nestedText.value;
        }
        if (typeof value.value === "string") {
          return value.value;
        }
        if (typeof value.content === "string") {
          return value.content;
        }
        return "";
      })
      .join("")
      .trim();
    if (extracted) {
      return extracted;
    }
  }
  return typeof message.reasoning_content === "string" ? message.reasoning_content.trim() : "";
}

function throwIfPromptPackBenchmarkAborted(signal: AbortSignal | undefined, benchmarkRunId: string): void {
  if (!signal?.aborted) {
    return;
  }
  const reason = signal.reason;
  throw reason instanceof Error
    ? reason
    : new Error(
        typeof reason === "string"
          ? reason
          : `Prompt-pack benchmark ${benchmarkRunId} was interrupted before completion.`,
      );
}

function isPromptPackV2FlagEnabled(name: string, defaultValue = true): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) {
    return defaultValue;
  }
  return !["0", "false", "off", "no", "disabled"].includes(raw);
}

function resolvePromptPackContentSha256(pack: PromptPackRecord, tests: PromptPackTestRecord[]): string {
  if (pack.contentSha256) {
    return pack.contentSha256;
  }
  return createHash("sha256")
    .update(
      JSON.stringify({
        packId: pack.packId,
        name: pack.name,
        sourceLabel: pack.sourceLabel,
        policyHash: pack.policyHash,
        tests,
      }),
      "utf8",
    )
    .digest("hex");
}

function parsePromptPackTestSnapshot(raw: string | null | undefined): PromptPackTestRecord[] | undefined {
  if (!raw) {
    return undefined;
  }
  const parsed = safeJsonParse<unknown>(raw, undefined);
  if (!Array.isArray(parsed)) {
    return undefined;
  }
  const tests = parsed.filter(
    (item): item is PromptPackTestRecord =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as PromptPackTestRecord).testId === "string" &&
      typeof (item as PromptPackTestRecord).code === "string",
  );
  return tests.length === parsed.length ? tests : undefined;
}

function isValidIsoTimestamp(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}
