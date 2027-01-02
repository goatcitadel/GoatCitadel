import { chatMemorySetting, narrowMemoryMode, turnAgentCeiling } from "./agent-access-runtime.js";
import { noteChatMemoryMode } from "./memory-turn-limits.js";
import { isLocalQwenModel, isPlainLocalQuestion } from "./local-chat-prompt.js";
import { sourcePasteTokens } from "./chat-source-blocks.js";
import { buildUserMessagePrompt } from "./chat-turn-user-message.js";
import { CHAT_TURN_BINDING_INSTRUCTION_PREFIX, formatWorkPassportInstruction } from "./work-passport-service.js";
import { buildNaturalMemoryReviewInstruction, isNaturalMemoryReviewOnlyTurn } from "./memory-intent-service.js";
import {
  prepareChatRoutedContextAdmission,
  upsertChatRoutedContextSystemInstruction,
  type ExplicitContextPreparationPort,
} from "./chat-explicit-context-admission.js";
export { upsertChatRoutedContextSystemInstruction } from "./chat-explicit-context-admission.js";
/* eslint-disable max-lines -- Chat turn admission remains centralized while its frozen preparation contract is being integrated. */
/**
 * Chat turn preparation pipeline.
 *
 * Owns chat turn preparation and orchestration-planning helpers behind a
 * narrow host contract. GatewayService remains the composition root, but this
 * module no longer needs to type itself as the gateway monolith.
 */

import {
  assertLocalDelegationTurnAuthority,
  type LocalDelegationAuthorityStorage,
} from "./chat-local-delegation-authority.js";
import { resolveChatAgent } from "./agent-runtime-resolver.js";
import { isGoalStepMessageId, readGoalCheckContext } from "./chat-goal-run-messages.js";
import { createHash, randomUUID } from "node:crypto";
import {
  agentMemoryAccess,
  turnMaySaveMemory,
  renderChatAgentInstructions,
  chatModeAllowsDynamicTeamGrowth,
  chatModeRequiresProjectBinding,
  canonicalJsonString,
  DEFAULT_CITADEL_ID,
  ConflictError,
  NotFoundError,
  redactStructuredSecrets,
} from "@goatcitadel/contracts";
import type {
  CapabilityCatalogSnapshotRecord,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatTurnFeatureReferences,
  ChatCitationRecord,
  ChatDelegationRunRecord,
  GatewayEventInput,
  ChatMessageRecord,
  ChatMode,
  ChatRoutedContextSnapshotRecord,
  ChatSendMessageRequest,
  ChatSessionPrefsPatch,
  ChatSessionPrefsRecord,
  ChatTurnBranchKind,
  ChatTurnTraceRecord,
  ChatTurnCapabilityProfileRecord,
  ChatTurnExecutionProfile,
  CodeModeReadiness,
  ModelUsageAttributionContext,
  RuntimeDecisionTraceAppendInput,
  SessionMeta,
  ToolPolicyActorContext,
} from "@goatcitadel/contracts";
import {
  HEARTBEAT_SYSTEM_ACTOR_ID,
  type SessionAutonomyPrefsRecord,
  type AsyncStorage as Storage,
} from "@goatcitadel/storage";
import { normalizeAgentInputFromSend, type NormalizedAgentInputFromSend } from "./chat-agent-input-normalization.js";
import {
  executionProfileFromNormalizationProfile,
  resolveSustainedLocalCodingProfile,
} from "./chat-turn-execution-profile.js";
import { admitChatRouteWard, routeWardActionsFor } from "./chat-route-local-ward.js";
import {
  resolveInheritedChatContextRefs,
  type ExplicitContextInheritanceStorage,
} from "./chat-explicit-context-inheritance.js";
import { assertChatSessionActive, splitChatPrefsPatch } from "./chat-session-utils.js";
import { buildSelectedPathTurnIds } from "./chat-thread-utils.js";
import type { ResolvedChatRouteDescriptor } from "./chat-route-resolution.js";
import {
  buildBaseAgentSystemPrompt,
  renderBaseAgentSystemPromptBlocks,
  type BaseAgentPromptToolset,
  type BaseAgentToolsUnavailableReason,
} from "./base-agent-system-prompt.js";
import {
  withoutUnadmittedFanout,
  withoutUnofferedCodeModeTools,
  type BasePromptCatalogScope,
} from "./base-prompt-capability-catalog.js";
import {
  buildCodeModeRequestTurnShape,
  isCodeModeRequestTurnShapeEligible,
  loadCodeModeRequestEligibility,
} from "./code-mode-request-eligibility.js";
import { buildOrchestrationPlan } from "../orchestration/router.js";
import type {
  OrchestrationPlan as ModeOrchestrationPlan,
  OrchestrationRouterInput,
  OrchestrationStepExecutionResult,
} from "../orchestration/types.js";
import {
  buildExecutionPlanDraftFromOrchestrationPlan,
  buildPlanningModeSystemInstruction,
  buildRetrievalTrace,
  buildSpecialistMatchReason,
  CHAT_PLANNER_MAX_STEPS,
  CHAT_PLANNER_MIN_STEPS,
  MAX_PLANNER_PRODUCTION_STEPS,
  coercePlannerExecutionPlanDraft,
  countPlannerProductionSteps,
  extractCompletionText,
  extractSpecialistObjectiveKeywords,
  inferSpecialistBaseRole,
  normalizeChatInputParts,
  parseLooseJsonRecord,
  type ResolvedRuntimeGuidance,
  scoreSpecialistCandidateMatch,
} from "./chat-turn-planning-helpers.js";
import { selectPlannerDraftModel, shouldSkipPlannerDraft } from "./chat-planner-fast-path.js";
import {
  IMPROVEMENT_TUNE_DEFAULTS,
  IMPROVEMENT_TUNE_SETTING_KEYS,
  resolveLiveIntentThreshold,
} from "./improvement-tune-reads.js";
import { appendMobileContextParts, recordMobileContextTurnProvenance } from "./chat-turn-mobile-context.js";
import { recordPreparedTurnDecisions } from "./chat-turn-runtime-decisions.js";
import { buildSideChatSystemInstruction } from "./chat-turn-side-chat.js";
import { routeWithModelRouter, withModelRouterOrchestrationDecision } from "./model-router-decision-service.js";
import type {
  ActiveTurnAdmission,
  ChatStreamMutationLifecycle,
  PreparedChatExecutionPlanResolution,
} from "./chat-turn-types.js";
import type { LlmService } from "./llm-service.js";
import type { FrozenOperatorProfile } from "./operator-profile-service.js";
import type { ResolvedThreadKnowledgeContext } from "./chat-thread-knowledge-service.js";
import { createUtilityModelUsageAttribution } from "./utility-model-usage-attribution.js";
import { runBoundedUtilityModelCall } from "./utility-model-call.js";
import { isAuthoritativeModelUsageAccountingError } from "@goatcitadel/gateway-core";
import {
  buildChatTurnCapabilityProfileSourceScope,
  type ChatTurnCapabilityProfileResolution,
} from "./chat-turn-capability-profile-service.js";
import type { ChatCompactionDimension } from "./chat-message-history-service.js";
import {
  resolveCompactionRecoveryOperator,
  type ChatCompactionPendingRetry,
  type ChatCompactionRecoveryOperator,
} from "./chat-compaction-breaker-action-service.js";
import {
  type ResolveChatRoutedContextSourcesInput,
  type ResolvedChatRoutedContextSources,
} from "./chat-routed-context-service.js";

// `appendMobileContextParts` now lives in chat-turn-mobile-context.ts; re-export it
// here so this module's public surface stays stable for namespace importers.
export { appendMobileContextParts };

// Bound for the planner LLM call — the only blocking completion on the
// non-fast turn-prep critical path. Lowered from 2500ms: on timeout we fall
// back to the deterministic template draft (see generatePreparedExecutionPlanDraft),
// so a tighter bound trims worst-case latency without changing behavior.
const CHAT_PLANNER_COMPLETION_TIMEOUT_MS = 1500;

export interface ChatTurnRoute {
  channel: string;
  account: string;
  peer?: string;
  room?: string;
  threadId?: string;
}

export interface ChatTurnSessionState {
  historyPending?: boolean;
  traces: ChatTurnTraceRecord[];
  tracesById: Map<string, ChatTurnTraceRecord>;
  turnLineageById: Map<string, { turnId: string; parentTurnId?: string }>;
  messages: ChatMessageRecord[];
  messagesById: Map<string, ChatMessageRecord>;
  childrenByTurnId: Map<string, string[]>;
  activeLeafTurnId?: string;
}

type ChatTurnPrepStorage = LocalDelegationAuthorityStorage &
  ExplicitContextInheritanceStorage &
  Pick<
    Storage,
    | "agentNotes"
    | "agentProfiles"
    | "chatAttachments"
    | "chatSessionMeta"
    | "chatSessionPrefs"
    | "chatSessionProjects"
    | "chatFanoutInvocations"
    | "chatDelegationSteps"
    | "chatGoalRuns"
    | "chatTurnTraces"
    | "chatSideChats"
    | "chatSpecialistCandidates"
    | "runImmediateTransaction"
    | "sessionAutonomyPrefs"
    | "systemSettings"
    | "workspaces"
  > & {
    audit?: Pick<Storage["audit"], "append">;
  };

export interface ChatTurnPrepHost {
  readonly explicitContextPreparation?: ExplicitContextPreparationPort;
  assertAutomaticFanoutAuthority?(invocationId: string): Promise<void>;
  readonly storage: ChatTurnPrepStorage;
  assertTurnAdmissionWrite?(admission: ActiveTurnAdmission): Promise<void>;
  resolveChatFeatureAdmission?(input: {
    admission: ActiveTurnAdmission;
    content: string;
    route?: ResolvedChatRouteDescriptor;
    expectedReferenceSha256?: string;
    subagentPolicy?: ChatSessionPrefsRecord["subagentPolicy"];
    /** The chat's saved agent, for a new turn. A replay uses the admitted one. */
    agentId?: string;
    explicitContextRequested?: boolean;
    deferBinding?: boolean;
    /** Canonical cron owner supplied only by the server enqueue path. */
    scheduledOccurrence?: ChatTurnFeatureReferences["scheduledOccurrence"];
    heartbeatOccurrence?: ChatTurnFeatureReferences["heartbeatOccurrence"];
  }): Promise<{ references: ChatTurnFeatureReferences; referenceSha256: string } | undefined>;
  bindChatFeatureAdmission?(
    admission: ActiveTurnAdmission,
    references: ChatTurnFeatureReferences,
  ): Promise<{
    references: ChatTurnFeatureReferences;
    referenceSha256: string;
  }>;
  resolveExplicitContextToolDefinitions?(
    input: import("./chat-turn-agent-runner.js").ChatTurnAgentRunnerInput,
  ): Promise<ChatCompletionRequest["tools"]>;
  resolveAdmittedSkillInstructions?(
    references: ChatTurnFeatureReferences,
    workspaceId: string,
  ): Promise<string | undefined>;
  readonly llmService: Pick<LlmService, "getModelContextWindow" | "getRuntimeConfig">;
  getSession(sessionId: string): Promise<SessionMeta>;
  ensureChatSessionRuntimeGrants(sessionId: string): Promise<void>;
  maybeAutoTitleChatSession(sessionId: string, content: string): Promise<void>;
  normalizeWorkspaceId(workspaceId?: string): string;
  routeFromSession(session: SessionMeta): ChatTurnRoute;
  ingestEvent(
    idempotencyKey: string,
    payload: GatewayEventInput,
    options?: {
      onCommit?: () => unknown | Promise<unknown>;
      afterCommit?: () => unknown | Promise<unknown>;
    },
  ): Promise<unknown>;
  onUserMessageCommitted?(sessionId: string, messageId: string): Promise<void>;
  /** Gateway-owned prompt admission hook; payload is metadata-only and never contains prompt text. */
  runPromptSubmitBeforeHook?(input: {
    workspaceId: string;
    sessionId: string;
    turnId: string;
    contentLength: number;
    mode?: ChatSendMessageRequest["mode"];
    attachmentCount: number;
  }): Promise<{ blocked?: { reason: string } }>;
  patchSessionAutonomyPrefs(
    sessionId: string,
    input: Partial<
      Pick<
        SessionAutonomyPrefsRecord,
        | "proactiveMode"
        | "maxActionsPerHour"
        | "maxActionsPerTurn"
        | "cooldownSeconds"
        | "retrievalMode"
        | "reflectionMode"
      >
    >,
  ): Promise<SessionAutonomyPrefsRecord>;
  ensureChatSessionModelDefaults(sessionId: string, prefs: ChatSessionPrefsRecord): ChatSessionPrefsRecord;
  getSessionAutonomyPrefs(sessionId: string): Promise<SessionAutonomyPrefsRecord>;
  buildDefaultChatPersonalityOverlay(): Promise<string | undefined>;
  resolveRuntimeGuidance(workspaceId: string): Promise<ResolvedRuntimeGuidance>;
  resolveThreadKnowledgeContext(sessionId: string, query: string): Promise<ResolvedThreadKnowledgeContext>;
  loadChatTurnSessionState(sessionId: string): Promise<ChatTurnSessionState>;
  buildLlmMessagesFromBranchPath(
    sessionId: string,
    pathTurnIds: string[],
    currentUserMessage: ChatMessageRecord | undefined,
    options?: {
      providerId?: string;
      model?: string;
      guidanceSystemInstruction?: ChatCompletionRequest["messages"][number]["content"];
      compactionDimension?: ChatCompactionDimension;
      agenticStateCapsule?: string;
      protectedTurnIds?: readonly string[];
      /** Whether this turn is offered `code_mode.request`; attachment hints name its tools only then. */
      codeModeRequestEligible?: boolean;
    },
    state?: ChatTurnSessionState,
  ): Promise<ChatCompletionRequest["messages"]>;
  /**
   * Resolves a one-shot, approval-bound recovery action after the complete
   * provider/model/capability dimension is sealed. Implementations must derive
   * the actor from authenticated Gateway context and must never accept a
   * client-provided actor hash or force boolean.
   */
  resolvePendingCompactionBreakerForceAction?(
    input: ChatCompactionRecoveryOperator & { sessionId: string; sealedDimensionHash: string },
  ): Promise<ChatCompactionPendingRetry | undefined>;
  createChatCompletion(
    request: ChatCompletionRequest,
    attribution?: ModelUsageAttributionContext,
  ): Promise<ChatCompletionResponse>;
  recordRuntimeDecision?(input: RuntimeDecisionTraceAppendInput): Promise<void>;
  isFeatureEnabled(flag: string): Promise<boolean>;
  isDurableChatExecutionEnabled?(): Promise<boolean>;
  /**
   * Frozen cross-session operator-profile digest (P2-S4b), composed once per
   * session and byte-stable per workspace+revision (cached). Fed to the base
   * prompt as `memoryDigest`. Optional + best-effort: returns `undefined` when
   * there is nothing to inject, and is only consulted when the base prompt is on.
   */
  composeFrozenOperatorProfileDigest?(
    workspaceId: string,
    options?: { includeLearnings?: boolean },
  ): Promise<FrozenOperatorProfile | undefined>;
  /**
   * Callable tool/skill catalog for the base prompt's "what you can do" index
   * (P0-#2). Previously the base prompt was built with an empty toolset, so the
   * model was never told which tools or skills it had — a major cause of thin,
   * generic responses. Optional + best-effort: the prompt is advisory grounding.
   * With a scope, tools this turn's policy denies are left out, because the
   * runner never offers them and naming them invites calls to tools the step
   * cannot take (#494); real deny-wins enforcement stays inline at call time.
   * Returns empty names when unavailable; never throws on the prep path.
   */
  resolveBasePromptCapabilityCatalog?(scope?: BasePromptCatalogScope): Promise<BaseAgentPromptToolset>;
  /**
   * Code Mode readiness, read once per turn to decide whether the prompt may name `code_mode.request`, the same rule
   * the runner applies to the step tool schema. Optional: without it the turn is treated as not eligible.
   */
  getCodeModeReadiness?(): Promise<CodeModeReadiness>;
  resolveChatTurnEffectiveRoute?(
    sessionId: string,
    input: ChatSendMessageRequest,
    systemHeartbeat?: boolean,
    savedLocalPrefs?: ChatSessionPrefsRecord,
  ): Promise<ResolvedChatRouteDescriptor>;
  resolveChatTurnCapabilityProfile?(input: {
    sessionId: string;
    turnId: string;
    workspaceId: string;
    citadelId: string;
    route: ChatTurnRoute;
    content: string;
    prefs: ChatSessionPrefsRecord;
    autonomy: SessionAutonomyPrefsRecord;
    normalized: NormalizedAgentInputFromSend;
    effectiveMode: ChatMode;
    effectiveToolAutonomy: "safe_auto" | "manual";
    routedContextRequested: boolean;
    routeResolution: ResolvedChatRouteDescriptor;
    historyMessages: ChatCompletionRequest["messages"];
    request: ChatSendMessageRequest;
  }): Promise<ChatTurnCapabilityProfileResolution>;
  /** Rehydrates and exact-byte revalidates the skill instructions frozen in the profile. */
  resolveActivatedSkillInstructions?(profile: ChatTurnCapabilityProfileRecord): Promise<string | undefined>;
  resolveChatRoutedContextSources(
    input: ResolveChatRoutedContextSourcesInput,
  ): Promise<ResolvedChatRoutedContextSources>;
  loadChatTurnCapabilityProfile?(input: {
    profileId: string;
    profileHash: string;
    sessionId: string;
    turnId: string;
  }): Promise<ChatTurnCapabilityProfileRecord>;
}

export interface PreparedAgentChatTurn {
  session: SessionMeta;
  route: ChatTurnRoute;
  citadelId: string;
  workspaceId: string;
  content: string;
  userEventId: string;
  userMessage: ChatMessageRecord;
  prefs: ChatSessionPrefsRecord;
  autonomy: SessionAutonomyPrefsRecord;
  normalized: NormalizedAgentInputFromSend;
  effectiveMode: ChatSessionPrefsRecord["mode"];
  executionProfile?: ChatTurnExecutionProfile;
  modelRouterDecision: NonNullable<ChatTurnTraceRecord["routing"]["modelRouter"]>;
  retrievalTrace: NonNullable<ChatTurnTraceRecord["retrieval"]>;
  threadKnowledgeCitations: ChatCitationRecord[];
  resolvedGuidance: ResolvedRuntimeGuidance;
  conversationMessages: ChatMessageRecord[];
  history: ChatCompletionRequest["messages"];
  hasPreparedRecallEvidence?: boolean;
  turnId: string;
  /** Frozen pre-routing mutation authority. Required on every production turn. */
  turnAdmission?: ActiveTurnAdmission;
  /** Validated server-only heartbeat identity; absent on every other turn. */
  serverOnlyPosture?: Readonly<SystemHeartbeatTurnPrepPosture>;
  assistantMessageId: string;
  parentTurnId?: string;
  /**
   * Canonical active leaf observed while this turn was prepared. Retry/edit
   * lineage points at the source turn's parent, so it cannot also serve as the
   * compare-and-set base used to select the new sibling branch.
   */
  branchSelectionBaseTurnId?: string;
  /** Canonical delegation lineage. Unlike parentTurnId, this is absent on normal branch appends. */
  parentDelegationStepId?: string;
  branchKind: ChatTurnBranchKind;
  sourceTurnId?: string;
  effectiveToolAutonomy: ChatSessionPrefsRecord["toolAutonomy"];
  /** Server-owned immutable capability upper bound. Optional only for legacy/test hosts. */
  capabilityProfile?: ChatTurnCapabilityProfileRecord;
  /** Selected feature evidence; never a frozen callable catalog or execution grant. */
  featureAdmission?: { references: ChatTurnFeatureReferences; referenceSha256: string };
  /** Original admitted content used to validate a durable continuation against its profile. */
  capabilityProfileContent?: string;
  /** Server-derived downscope: the lifecycle owns this preference-only review. */
  naturalMemoryReviewOnly?: boolean;
  capabilityCatalogSnapshot?: CapabilityCatalogSnapshotRecord;
  /** Exact immutable routed-context bytes admitted for this turn. */
  routedContextSnapshot?: ChatRoutedContextSnapshotRecord;
  /** Stable provider/model/capability-selection dimension used by compaction and first-call usage. */
  compactionDimensionHash: string;
  /** Citadel Ward `model.chat.*` actions of the requested and effective route providers. */
  routeWardActions?: readonly string[];
  promptPreparation?: {
    durationMs: number;
    stages?: Record<string, number>;
    promptSha256: string;
    estimatedTokens: number;
    systemBlockHashes: string[];
  };
}

/**
 * Server-only preparation posture for a storage-admitted heartbeat occurrence.
 * It is deliberately a typed discriminant rather than an ID-prefix convention:
 * only the exact system-heartbeat admission may use it, and it performs no
 * operator-semantic preparation writes.
 */
export interface SystemHeartbeatTurnPrepPosture {
  kind: "system_heartbeat";
  actorId: typeof HEARTBEAT_SYSTEM_ACTOR_ID;
  operation: "chat_system_heartbeat";
  occurrenceId: string;
  claimSha256: string;
  durableRunId: string;
}

export function resolvePreparedTurnMode(
  prepared: Pick<PreparedAgentChatTurn, "effectiveMode" | "prefs" | "normalized">,
): ChatSessionPrefsRecord["mode"] {
  void prepared;
  return "chat";
}

const ROUTED_CONTEXT_ORCHESTRATION_BYPASS_REASON =
  "Routed context is bound to one frozen provider/model budget and must execute through the direct turn runtime.";

/**
 * Routed context is admitted against one exact capability profile and model
 * context window. Mode orchestration may select other providers/models, so it
 * cannot safely consume or delegate those frozen bytes in v1.
 */
export function enforcePreparedRoutedContextOrchestrationBypass(prepared: PreparedAgentChatTurn): boolean {
  if (!prepared.routedContextSnapshot) {
    return false;
  }
  prepared.modelRouterDecision = withModelRouterOrchestrationDecision(prepared.modelRouterDecision, {
    decision: "bypassed",
    reason: ROUTED_CONTEXT_ORCHESTRATION_BYPASS_REASON,
  });
  return true;
}

export const DEFAULT_GOAL_TURN_BUDGET = 20;

export function applyGoalToGuidanceSystemInstruction(input: { baseInstruction?: string; goal: string | null }): string {
  if (!input.goal) {
    return input.baseInstruction ?? "";
  }
  const goalSection = `Pinned goal: ${input.goal}\nKeep every turn focused on this goal until the operator clears it.`;
  if (!input.baseInstruction) {
    return goalSection;
  }
  return `${goalSection}\n\n${input.baseInstruction}`;
}

/**
 * Counts an attempted turn against the goal budget.
 * Note: increment happens at prep time, BEFORE dispatch. Transient dispatch
 * failures still count toward the budget. This is intentional — a misconfigured
 * goal that triggers repeated failures should still time out via the budget.
 */
export function advanceGoalForTurn(input: { turnsUsed: number; turnBudget: number | null }): { cleared: boolean } {
  const budget = input.turnBudget ?? DEFAULT_GOAL_TURN_BUDGET;
  return { cleared: input.turnsUsed >= budget };
}

/**
 * Builds a stable compaction route dimension from the provider/model and an
 * optional historical capability selection, excluding per-turn content.
 */
export function buildChatCompactionDimension(input: {
  providerId?: string;
  model?: string;
  profile?: ChatTurnCapabilityProfileRecord;
  featureReferences?: ChatTurnFeatureReferences;
  persistState?: boolean;
}): ChatCompactionDimension {
  const stableProfile = input.profile
    ? {
        schemaVersion: input.profile.schemaVersion,
        catalog: {
          inspectableHash: input.profile.catalog?.inspectableHash ?? "legacy-missing-inspectable-hash",
          callableHash: input.profile.catalog?.callableHash ?? "legacy-missing-callable-hash",
        },
        selection: {
          mode: input.profile.selection.mode,
          webMode: input.profile.selection.webMode,
          memory: {
            mode: input.profile.selection.memory?.mode ?? "auto",
            retrievalMode: input.profile.selection.memory?.retrievalMode ?? "standard",
            workspaceId:
              input.profile.selection.memory?.workspaceId ?? input.profile.identity?.workspaceId ?? "default",
            writeApprovalRequired: input.profile.selection.memory?.writeApprovalRequired ?? true,
          },
          thinkingLevel: input.profile.selection.thinkingLevel,
          speedMode: input.profile.selection.speedMode,
          subagentPolicy: input.profile.selection.subagentPolicy,
          toolAutonomy: input.profile.selection.toolAutonomy,
          allowedFallbacks: input.profile.selection.allowedFallbacks ?? [],
          tools: (input.profile.selection.tools ?? []).map((tool) => ({
            canonicalName: tool.canonicalName,
            modelName: tool.modelName,
            definitionHash: tool.definitionHash,
          })),
          trustedSkills: (input.profile.selection.trustedSkills ?? []).map((skill) => ({
            capabilityId: skill.capabilityId,
            skillId: skill.skillId,
            lifecycleState: skill.lifecycleState,
            treeSha256: skill.treeSha256,
          })),
          activatedSkills: (input.profile.selection.activatedSkills ?? []).map((skill) => ({
            capabilityId: skill.capabilityId,
            skillId: skill.skillId,
            treeSha256: skill.treeSha256,
            instructionSha256: skill.instructionSha256,
            modules: skill.modules.map((module) => ({
              name: module.name,
              relativePath: module.relativePath,
              sha256: module.sha256,
              bytes: module.bytes,
            })),
          })),
          workspaceSnapshot: input.profile.selection.workspaceSnapshot
            ? {
                snapshotHash: input.profile.selection.workspaceSnapshot.snapshotHash,
                status: input.profile.selection.workspaceSnapshot.status,
              }
            : undefined,
        },
        governance: {
          permissionProfileHash: input.profile.governance?.permission?.profileHash ?? "legacy-missing-permission-hash",
          approvalMode: input.profile.governance?.permission?.approvalMode ?? "prompt",
          activeGrants: (input.profile.governance?.activeGrants ?? []).map((grant) => ({
            grantId: grant.grantId,
            decision: grant.decision,
            scope: grant.scope,
            scopeRef: grant.scopeRef,
            constraints: grant.constraints,
            expiresAt: grant.expiresAt,
          })),
          policyDecisions: input.profile.governance?.policyDecisions ?? [],
          authReadiness: input.profile.governance?.authReadiness ?? [],
        },
      }
    : input.featureReferences
      ? {
          featureReferencesVersion: input.featureReferences.version,
          route: input.featureReferences.providerRoute,
          selectedSkills: input.featureReferences.selectedSkills?.activatedSkills.map((skill) => ({
            skillId: skill.skillId,
            treeSha256: skill.treeSha256,
            instructionSha256: skill.instructionSha256,
          })),
        }
      : { legacySelection: true };
  const profileFingerprint = createHash("sha256").update(canonicalJsonString(stableProfile)).digest("hex");
  const dimensionHash = createHash("sha256")
    .update(
      canonicalJsonString({
        version: 1,
        providerId: input.providerId ?? null,
        model: input.model ?? null,
        profileFingerprint,
      }),
    )
    .digest("hex");
  return {
    dimensionHash,
    providerId: input.providerId,
    model: input.model,
    profileFingerprint,
    persistState: input.persistState ?? true,
  };
}

/**
 * Why this turn's tool schema will be empty, in the same order `effectiveToolAutonomy` is derived; undefined when
 * the turn can call tools. Quick-web turns keep their web tools even under manual autonomy.
 */
function resolveToolsUnavailableReason(input: {
  effectiveToolAutonomy: ChatSessionPrefsRecord["toolAutonomy"];
  quickWebTurn: boolean;
  capabilityProfileToolAutonomy: ChatSessionPrefsRecord["toolAutonomy"] | undefined;
  advisoryPlanning: boolean;
  missingRequiredProjectBinding: boolean;
}): BaseAgentToolsUnavailableReason | undefined {
  if (input.effectiveToolAutonomy !== "manual" || input.quickWebTurn) return undefined;
  if (input.advisoryPlanning) return "advisory_planning";
  if (input.capabilityProfileToolAutonomy !== undefined) return "capability_profile";
  if (input.missingRequiredProjectBinding) return "project_binding_required";
  return "manual_autonomy";
}

export async function prepareAgentChatTurn(
  host: ChatTurnPrepHost,
  sessionId: string,
  input: ChatSendMessageRequest,
  options?: {
    branchKind?: ChatTurnBranchKind;
    sourceTurnId?: string;
    parentTurnId?: string;
    existingUserMessage?: ChatMessageRecord;
    ingestUserMessage?: boolean;
    extraSystemInstruction?: string;
    userMessageId?: string;
    turnId?: string;
    assistantMessageId?: string;
    mutationLifecycle?: ChatStreamMutationLifecycle;
    /** Explicit authority admitted before any routing or preparation mutation. */
    turnAdmission?: ActiveTurnAdmission;
    capabilityProfileId?: string;
    capabilityProfileHash?: string;
    featureReferenceSha256?: string;
    /** Canonical cron owner supplied only by the server enqueue path. */
    scheduledOccurrence?: ChatTurnFeatureReferences["scheduledOccurrence"];
    heartbeatOccurrence?: ChatTurnFeatureReferences["heartbeatOccurrence"];
    /** Original admitted user content when this is a durable continuation. */
    capabilityProfileContent?: string;
    /** Canonical non-consent settlement needs no retrieval or model compaction. */
    skipProviderPreparation?: boolean;
    /** Server configuration snapshot for review-only memory writes. */
    naturalMemoryReviewConfigured?: boolean;
    /** Whether an ordinary fact may save itself, so the model is told what will happen. */
    factsMayAutoSave?: () => Promise<boolean>;
    /** Exact server-only posture; never accepted from a client request. */
    serverOnlyPosture?: SystemHeartbeatTurnPrepPosture;
  },
): Promise<PreparedAgentChatTurn> {
  const preparationStartedAt = performance.now();
  const stages: Record<string, number> = {};
  let stageStart = preparationStartedAt;
  const finishStage = (stage: string) => {
    const now = performance.now();
    stages[stage] = Math.round(now - stageStart);
    stageStart = now;
  };
  // Before the message exists: whether a fact may save itself is settled by when it was said.
  const mayAutoSave = (await options?.factsMayAutoSave?.()) === true;
  const turnId = options?.turnId ?? randomUUID();
  const isFeatureEnabled = (flag: string) => host.isFeatureEnabled(flag);
  const isDurableChatExecution = async () => (await host.isDurableChatExecutionEnabled?.()) ?? false;
  const systemHeartbeatPosture = readSystemHeartbeatTurnPrepPosture(input, options, turnId);
  await assertPrepTurnAdmission(host, options?.turnAdmission);
  const session = await host.getSession(sessionId);
  if (!systemHeartbeatPosture) {
    await prepCanonicalWrite(host, options?.turnAdmission, () => host.ensureChatSessionRuntimeGrants(sessionId));
  }
  const sessionMeta = await host.storage.chatSessionMeta.get(sessionId);
  if (!sessionMeta) {
    throw new NotFoundError({ entity: "Chat session", id: sessionId });
  }
  assertChatSessionActive(sessionId, sessionMeta.lifecycleStatus);
  const workspaceId = host.normalizeWorkspaceId(sessionMeta.workspaceId);
  if (options?.turnAdmission?.identity.workspaceId !== undefined) {
    const identity = options.turnAdmission.identity;
    if (identity.workspaceId !== workspaceId || identity.sessionId !== sessionId || identity.turnId !== turnId) {
      throw new ConflictError({
        message: "The Chat turn admission does not match the prepared workspace/session/turn.",
      });
    }
  }
  const citadelId = (await host.storage.workspaces?.find(workspaceId))?.citadelId ?? DEFAULT_CITADEL_ID;
  const branchKind = options?.branchKind ?? "append";
  const sessionStatePromise = host.loadChatTurnSessionState(sessionId);
  let existingUserMessage = options?.existingUserMessage;
  if (!systemHeartbeatPosture && !existingUserMessage && options?.userMessageId) {
    const candidate = (await sessionStatePromise).messagesById.get(options.userMessageId);
    if (candidate) {
      if (
        candidate.sessionId !== sessionId ||
        candidate.role !== "user" ||
        candidate.content.trim() !== input.content.trim()
      ) {
        throw new Error(`Deterministic user message ${options.userMessageId} conflicts with the requested turn.`);
      }
      existingUserMessage = candidate;
    }
  }
  const content = (existingUserMessage?.content ?? input.content).trim();
  if (!content) {
    throw new Error("content is required");
  }
  if (options?.turnAdmission) {
    const identity = options.turnAdmission.identity;
    if (identity.sessionId !== sessionId || identity.turnId !== turnId) {
      throw new ConflictError({ message: "The Chat turn admission does not match the prepared session and turn." });
    }
  }
  if (Boolean(options?.capabilityProfileId) !== Boolean(options?.capabilityProfileHash)) {
    throw new Error("A durable Chat capability profile id and hash must be supplied together.");
  }
  let boundCapabilityProfile: ChatTurnCapabilityProfileRecord | undefined;
  if (options?.capabilityProfileId && options.capabilityProfileHash) {
    if (!host.loadChatTurnCapabilityProfile) {
      throw new Error("This runtime cannot load the capability profile bound to the durable Chat turn.");
    }
    boundCapabilityProfile = await host.loadChatTurnCapabilityProfile({
      profileId: options.capabilityProfileId,
      profileHash: options.capabilityProfileHash,
      sessionId,
      turnId,
    });
  }
  // Edit/retry re-admits the source turn's context and a delegated child
  // inherits its parent's; both are server-derived and re-admitted below.
  const requestedInput = input;
  const inheritedContext = await resolveInheritedChatContextRefs(host, {
    request: input,
    branchKind: options?.branchKind ?? "append",
    sourceTurnId: options?.sourceTurnId,
    admission: options?.turnAdmission,
    profileBound: Boolean(boundCapabilityProfile),
  });
  if (inheritedContext) input = { ...input, contextRefs: inheritedContext.refs };
  const freshExplicitContext = !boundCapabilityProfile && (input.contextRefs?.length ?? 0) > 0;
  if (
    freshExplicitContext &&
    (!(await isFeatureEnabled("chatExplicitContextV1Enabled")) ||
      !options?.turnAdmission ||
      options.turnAdmission.durableClaim ||
      (input.parentDelegationStepId && inheritedContext?.source !== "parent") ||
      options.turnAdmission.requestActor.actorKind !== "operator" ||
      !(await isDurableChatExecution()))
  ) {
    throw new ConflictError({
      message: "Explicit context requires enabled durable Chat admission. Start a fresh operator turn.",
    });
  }
  if (
    !boundCapabilityProfile &&
    input.workspaceSnapshot !== undefined &&
    (!(await isFeatureEnabled("chatWorkspaceSnapshotV1Enabled")) ||
      !(await isDurableChatExecution()) ||
      !options?.turnAdmission ||
      options.turnAdmission.requestActor.actorKind !== "operator" ||
      input.parentDelegationStepId)
  ) {
    throw new ConflictError({
      message: "Workspace snapshots require enabled durable Chat admission. Start a fresh operator turn.",
    });
  }
  if (
    !boundCapabilityProfile &&
    input.modelCouncil?.enabled &&
    (!(await isFeatureEnabled("chatModelCouncilV1Enabled")) ||
      !(await isDurableChatExecution()) ||
      !options?.turnAdmission ||
      options.turnAdmission.requestActor.actorKind !== "operator" ||
      input.parentDelegationStepId ||
      (input.contextRefs?.length ?? 0) > 0)
  ) {
    throw new ConflictError({
      message:
        "Model council requires enabled durable Chat admission without explicit context. Start a fresh operator turn.",
    });
  }
  if (!boundCapabilityProfile && input.parentDelegationStepId) {
    await assertLocalDelegationTurnAuthority(
      host.storage,
      {
        sessionId,
        turnId,
        request: requestedInput,
        admission: options?.turnAdmission,
        userMessageId: existingUserMessage?.messageId ?? options?.userMessageId ?? "",
        assistantMessageId: options?.assistantMessageId ?? "",
      },
      host,
    );
  }
  if (!systemHeartbeatPosture) {
    const promptHook = await host.runPromptSubmitBeforeHook?.({
      workspaceId,
      sessionId,
      turnId,
      contentLength: content.length,
      mode: input.mode,
      attachmentCount: input.attachments?.length ?? 0,
    });
    if (promptHook?.blocked) {
      throw new ConflictError({ message: promptHook.blocked.reason });
    }
  }
  const capabilityProfileContent = boundCapabilityProfile
    ? (options?.capabilityProfileContent ?? content).trim()
    : undefined;
  if (boundCapabilityProfile && !capabilityProfileContent) {
    throw new Error("A durable Chat capability profile must retain its original admitted content.");
  }
  const normalizedCandidate = normalizeAgentInputFromSend({
    ...input,
    content: capabilityProfileContent ?? content,
  });
  let normalized: NormalizedAgentInputFromSend = boundCapabilityProfile
    ? {
        ...normalizedCandidate,
        mode: boundCapabilityProfile.selection.mode,
        webMode: boundCapabilityProfile.selection.webMode,
        memoryMode: boundCapabilityProfile.selection.memory.mode,
        thinkingLevel: boundCapabilityProfile.selection.thinkingLevel,
        speedMode: boundCapabilityProfile.selection.speedMode,
        subagentPolicy: boundCapabilityProfile.selection.subagentPolicy,
      }
    : { ...normalizedCandidate, subagentPolicy: "off" };
  const executionProfile = executionProfileFromNormalizationProfile(normalized.normalizationProfile);
  let quickWebTurn = executionProfile === "quick_web";
  const sessionPrefs = host.storage.chatSessionPrefs;
  if (
    !boundCapabilityProfile &&
    !systemHeartbeatPosture &&
    !input.parentDelegationStepId &&
    !existingUserMessage &&
    options?.turnAdmission &&
    !options.turnAdmission.durableClaim
  ) {
    // Admission decides. Asking first keeps a refused message out of the chat and its title.
    const agentId = (await sessionPrefs.get(sessionId))?.agentId;
    if (agentId) await resolveChatAgent(host.storage.agentProfiles, agentId);
  }
  if (
    !options?.skipProviderPreparation &&
    !systemHeartbeatPosture &&
    branchKind !== "retry" &&
    !sessionMeta.title?.trim()
  ) {
    await prepCanonicalWrite(host, options?.turnAdmission, () => host.maybeAutoTitleChatSession(sessionId, content));
  }

  finishStage("admission");
  const route = host.routeFromSession(session);
  const ingestUserMessage = options?.ingestUserMessage ?? !existingUserMessage;
  let userEventId = existingUserMessage?.messageId ?? "";
  let userMessage: ChatMessageRecord;
  if (systemHeartbeatPosture) {
    const deterministicMessageId = options?.userMessageId?.trim();
    if (!deterministicMessageId) {
      throw new Error("System heartbeat preparation requires its deterministic internal message identity.");
    }
    const sessionState = await sessionStatePromise;
    if (sessionState.messagesById.has(deterministicMessageId)) {
      throw new ConflictError({
        message: "System heartbeat internal input identity conflicts with a persisted Chat message.",
      });
    }
    userEventId = deterministicMessageId;
    userMessage = {
      messageId: deterministicMessageId,
      sessionId,
      // The current objective must remain a user-role model input, but its
      // provenance is explicitly system-owned and it is never persisted.
      role: "user",
      actorType: "system",
      actorId: HEARTBEAT_SYSTEM_ACTOR_ID,
      sourceAuthority: "trusted_lifecycle",
      content,
      timestamp: new Date().toISOString(),
    };
  } else if (ingestUserMessage || !existingUserMessage) {
    await assertPrepTurnAdmission(host, options?.turnAdmission);
    const uploadAttachments = await host.storage.chatAttachments.listByIds(input.attachments ?? [], workspaceId);
    const inputParts = appendMobileContextParts(
      normalizeChatInputParts(content, input.parts, uploadAttachments),
      input.mobileContext,
    );
    userEventId = options?.userMessageId ?? randomUUID();
    let userIngestAdmissionChecked = false;
    let userMessageCommitted = false;
    let userIngestError: unknown;
    try {
      await host.ingestEvent(
        randomUUID(),
        {
          eventId: userEventId,
          route,
          actor: {
            type: "user",
            id: "operator",
          },
          message: {
            role: "user",
            content,
            parts: inputParts,
            attachments: uploadAttachments.map((item) => ({
              attachmentId: item.attachmentId,
              fileName: item.fileName,
              mimeType: item.mimeType,
              sizeBytes: item.sizeBytes,
            })),
            parentDelegationStepId: input.parentDelegationStepId,
          },
        },
        {
          onCommit: async () => {
            await assertPrepTurnAdmission(host, options?.turnAdmission);
            userIngestAdmissionChecked = true;
            await options?.mutationLifecycle?.commitAlongsideCanonicalWrite?.();
          },
          afterCommit: async () => {
            userMessageCommitted = true;
            await options?.mutationLifecycle?.markCommitted();
          },
        },
      );
    } catch (error) {
      userIngestError = error;
    }
    if (userMessageCommitted) {
      await host.onUserMessageCommitted?.(sessionId, userEventId);
    }
    if (userIngestError !== undefined) {
      throw userIngestError;
    }
    await assertPrepTurnAdmission(host, options?.turnAdmission);
    if (options?.turnAdmission && !userIngestAdmissionChecked) {
      throw new ConflictError({ message: "The Chat user-message ingest skipped its mutation-admission fence." });
    }
    // Append-only evidence for a user-message commit that already happened.
    // This does not claim current session authority and is intentionally kept
    // separate from normal turn writes.
    await recordMobileContextTurnProvenance(host, sessionId, userEventId, input.mobileContext);
    const attachments = uploadAttachments.map((item) => ({
      attachmentId: item.attachmentId,
      fileName: item.fileName,
      mimeType: item.mimeType,
      sizeBytes: item.sizeBytes,
    }));
    userMessage = {
      messageId: userEventId,
      sessionId,
      role: "user",
      actorType: "user",
      actorId: "operator",
      sourceAuthority: "operator",
      content,
      parts: inputParts.length > 0 ? inputParts : undefined,
      timestamp: new Date().toISOString(),
      attachments: attachments.length > 0 ? attachments : undefined,
      parentDelegationStepId: input.parentDelegationStepId,
    };
  } else {
    userMessage = existingUserMessage;
  }

  const resolveGuidance = () => host.resolveRuntimeGuidance(workspaceId);
  const resolveThreadKnowledge = () => host.resolveThreadKnowledgeContext(sessionId, content);
  let resolvedGuidancePromise = quickWebTurn
    ? Promise.resolve({
        workspaceId,
        globalFilesUsed: [],
        workspaceFilesUsed: [],
        truncated: false,
      } satisfies Partial<ResolvedRuntimeGuidance>)
    : resolveGuidance();
  let threadKnowledgeContextPromise: Promise<ResolvedThreadKnowledgeContext> =
    quickWebTurn || options?.skipProviderPreparation
      ? Promise.resolve({ systemInstruction: undefined, citations: [], attachments: [] })
      : resolveThreadKnowledge();
  const sideChatSystemInstructionPromise = input.sideChatContext
    ? buildSideChatSystemInstruction(host, sessionId, input.sideChatContext)
    : Promise.resolve(undefined);

  // Sending or replaying a turn is not a request to reapply the Chat preset.
  // Merge only explicit overrides so saved autonomy and orchestration choices survive.
  const prefsOverride: ChatSessionPrefsPatch = {
    ...(input.prefsOverride ?? {}),
    mode: "chat",
    providerId: input.providerId ?? input.prefsOverride?.providerId,
    model: input.model ?? input.prefsOverride?.model,
    webMode: input.webMode ?? input.prefsOverride?.webMode,
    memoryMode: input.memoryMode ?? input.prefsOverride?.memoryMode,
    thinkingLevel: input.thinkingLevel ?? input.prefsOverride?.thinkingLevel,
    speedMode: input.speedMode ?? input.prefsOverride?.speedMode,
    subagentPolicy: input.subagentPolicy ?? input.prefsOverride?.subagentPolicy,
  };
  const splitPrefs = splitChatPrefsPatch(prefsOverride);
  let persistedPrefs: ChatSessionPrefsRecord;
  let savedLocalPrefs: ChatSessionPrefsRecord | undefined;
  if (systemHeartbeatPosture) {
    const existingPrefs = await sessionPrefs.get(sessionId);
    if (!existingPrefs) {
      throw new Error(`System heartbeat session ${sessionId} has no persisted Chat preferences.`);
    }
    persistedPrefs = existingPrefs;
  } else if (boundCapabilityProfile) {
    persistedPrefs = await prepCanonicalWrite(
      host,
      options?.turnAdmission,
      async () => await sessionPrefs.ensure(sessionId),
    );
  } else {
    persistedPrefs = await prepCanonicalWrite(host, options?.turnAdmission, async () => {
      // splitChatPrefsPatch always emits every key. An all-undefined patch
      // would acquire a revision lock on both request admission and replay.
      if (Object.values(splitPrefs.autonomyPatch).some((value) => value !== undefined)) {
        await host.patchSessionAutonomyPrefs(sessionId, splitPrefs.autonomyPatch);
      }
      const saved = await sessionPrefs.patch(sessionId, splitPrefs.basePatch);
      // Only this admission's canonical write result. Worker replay loads the
      // bound profile separately and never trusts client-supplied preferences.
      if (options?.turnAdmission && saved.providerId === "llamacpp") savedLocalPrefs = saved;
      return host.ensureChatSessionModelDefaults(sessionId, saved);
    });
  }
  const prefs: ChatSessionPrefsRecord = boundCapabilityProfile
    ? {
        ...persistedPrefs,
        mode: boundCapabilityProfile.selection.mode,
        providerId: boundCapabilityProfile.selection.effectiveProviderId,
        model: boundCapabilityProfile.selection.effectiveModel,
        webMode: boundCapabilityProfile.selection.webMode,
        memoryMode: chatMemorySetting(boundCapabilityProfile.selection.memory.mode),
        thinkingLevel: boundCapabilityProfile.selection.thinkingLevel,
        speedMode: boundCapabilityProfile.selection.speedMode,
        subagentPolicy: boundCapabilityProfile.selection.subagentPolicy,
        toolAutonomy: boundCapabilityProfile.selection.toolAutonomy,
      }
    : { ...persistedPrefs, subagentPolicy: "off" };
  // Plan first writes its plan from the model alone. A simple-lookup message must not make it a quick web turn
  // (which keeps web tools under manual autonomy and skips guidance, thread knowledge and history): the saved
  // mode is only known here, so undo the quick-web choices made above. The same goes for a turn that continues a
  // conversation, such as a retry or a channel message: "What did we decide today?" is not a web lookup.
  const continuesConversation =
    quickWebTurn &&
    Boolean(
      options && Object.prototype.hasOwnProperty.call(options, "parentTurnId")
        ? options.parentTurnId
        : (await sessionStatePromise).activeLeafTurnId,
    );
  if (quickWebTurn && (prefs.planningMode === "advisory" || continuesConversation)) {
    quickWebTurn = false;
    normalized = boundCapabilityProfile
      ? { ...normalized, normalizationProfile: "live" }
      : {
          ...normalizeAgentInputFromSend({ ...input, content, normalizationProfile: "live" }),
          subagentPolicy: "off",
        };
    resolvedGuidancePromise = resolveGuidance();
    threadKnowledgeContextPromise = options?.skipProviderPreparation
      ? Promise.resolve({ systemInstruction: undefined, citations: [], attachments: [] })
      : resolveThreadKnowledge();
  }
  const effectiveProviderRoute = boundCapabilityProfile
    ? undefined
    : admitChatRouteWard(
        await host.resolveChatTurnEffectiveRoute?.(sessionId, input, Boolean(systemHeartbeatPosture), savedLocalPrefs),
      );
  let featureAdmission =
    !boundCapabilityProfile && options?.turnAdmission
      ? await host.resolveChatFeatureAdmission?.({
          admission: options.turnAdmission,
          content,
          route: effectiveProviderRoute,
          expectedReferenceSha256: options.featureReferenceSha256,
          scheduledOccurrence: options.scheduledOccurrence,
          heartbeatOccurrence: options.heartbeatOccurrence,
          subagentPolicy: persistedPrefs.subagentPolicy,
          agentId: systemHeartbeatPosture || input.parentDelegationStepId ? undefined : persistedPrefs.agentId,
          explicitContextRequested: freshExplicitContext,
          deferBinding: freshExplicitContext,
        })
      : undefined;
  if (
    !boundCapabilityProfile &&
    input.workspaceSnapshot !== undefined &&
    !featureAdmission?.references.workspaceSnapshot
  ) {
    throw new ConflictError({ message: "The workspace snapshot was not admitted for this turn. Start a fresh turn." });
  }
  if (!boundCapabilityProfile && input.modelCouncil?.enabled && !featureAdmission?.references.modelCouncil) {
    throw new ConflictError({ message: "The model council was not admitted for this turn. Start a fresh turn." });
  }
  if (!boundCapabilityProfile && featureAdmission?.references.childWork?.revision === "chat.automatic-fanout.v1") {
    normalized = { ...normalized, subagentPolicy: "auto_when_useful" };
    prefs.subagentPolicy = "auto_when_useful";
  } else if (
    !boundCapabilityProfile &&
    !input.parentDelegationStepId &&
    !systemHeartbeatPosture &&
    persistedPrefs.subagentPolicy === "ask_when_useful"
  ) {
    normalized = { ...normalized, subagentPolicy: "ask_when_useful" };
    prefs.subagentPolicy = "ask_when_useful";
  }
  const agentCeiling = turnAgentCeiling(
    (input as ChatSendMessageRequest & { policyContext?: ToolPolicyActorContext }).policyContext,
    { featureAdmission },
  );
  // A message that says nothing about memory follows the chat's saved choice to keep it off.
  if (
    !boundCapabilityProfile &&
    input.memoryMode === undefined &&
    input.useMemory === undefined &&
    persistedPrefs.memoryMode === "off"
  ) {
    normalized = { ...normalized, memoryMode: "off" };
  }
  // Only this turn's copy. The chat keeps its own setting for when it uses another agent.
  normalized = {
    ...normalized,
    memoryMode: await noteChatMemoryMode(
      host.storage,
      sessionId,
      narrowMemoryMode(normalized.memoryMode, agentCeiling),
    ),
  };
  const memoryReadable = agentMemoryAccess(agentCeiling).read;
  if (!memoryReadable) prefs.memoryMode = "off";
  const effectiveProviderId =
    featureAdmission?.references.providerRoute?.primary.providerId ??
    boundCapabilityProfile?.selection.effectiveProviderId ??
    effectiveProviderRoute?.effectiveProviderId ??
    input.providerId ??
    prefs.providerId;
  const effectiveModel =
    featureAdmission?.references.providerRoute?.primary.model ??
    boundCapabilityProfile?.selection.effectiveModel ??
    effectiveProviderRoute?.effectiveModel ??
    input.model ??
    prefs.model;
  finishStage("message_route");
  const [durableEnabled, persistedAutonomy, project, threshold] = await Promise.all([
    isDurableChatExecution(),
    systemHeartbeatPosture ? host.storage.sessionAutonomyPrefs.get(sessionId) : host.getSessionAutonomyPrefs(sessionId),
    host.storage.chatSessionProjects.get(sessionId),
    host.storage.systemSettings.get<unknown>(IMPROVEMENT_TUNE_SETTING_KEYS.liveIntentThreshold),
  ]);
  const sustainedExecutionProfile = resolveSustainedLocalCodingProfile({
    content: capabilityProfileContent ?? content,
    providerId: effectiveProviderId,
    durableEnabled,
    normalizationProfile: normalized.normalizationProfile,
    serverOnlyTurn: Boolean(systemHeartbeatPosture || input.parentDelegationStepId),
    advisoryPlanning: prefs.planningMode === "advisory",
  });
  if (!persistedAutonomy) {
    throw new Error(`System heartbeat session ${sessionId} has no persisted autonomy preferences.`);
  }
  const autonomy: SessionAutonomyPrefsRecord = boundCapabilityProfile
    ? {
        ...persistedAutonomy,
        retrievalMode: boundCapabilityProfile.selection.memory.retrievalMode,
      }
    : persistedAutonomy;
  const modelRouterDecision = routeWithModelRouter({
    prompt: content,
    hasAttachments: Boolean(input.attachments?.length || input.parts?.some((part) => part.type !== "text")),
  });
  const projectId = project?.projectId;
  const effectiveMode = "chat";
  const requiresProjectBinding = chatModeRequiresProjectBinding(effectiveMode);
  const missingRequiredProjectBinding = requiresProjectBinding && !projectId;
  const webModeForPrompt = normalized.webMode ?? prefs.webMode;
  const compactLocal = Boolean(
    (effectiveProviderId === "llamacpp" || effectiveProviderId === "ollama") &&
    sessionMeta.origin === "operator" &&
    session.kind === "dm" &&
    sustainedExecutionProfile === "standard" &&
    normalized.normalizationProfile !== "prompt_pack_harness" &&
    !boundCapabilityProfile &&
    !projectId &&
    !sessionMeta.pinnedGoal &&
    !systemHeartbeatPosture &&
    !input.parentDelegationStepId &&
    !userMessage.parentDelegationStepId &&
    !options?.scheduledOccurrence &&
    !input.attachments?.length &&
    !input.parts?.some((part) => part.type !== "text") &&
    !userMessage.attachments?.length &&
    !userMessage.parts?.some((part) => part.type !== "text") &&
    buildUserMessagePrompt(userMessage) === content &&
    !freshExplicitContext &&
    !input.modelCouncil?.enabled &&
    !featureAdmission?.references.selectedSkills &&
    !featureAdmission?.references.childWork &&
    !featureAdmission?.references.workspaceSnapshot &&
    prefs.planningMode !== "advisory" &&
    (webModeForPrompt === "off" || webModeForPrompt === "auto") &&
    (isPlainLocalQuestion(content) ||
      (prefs.toolAutonomy === "manual" && content.length <= 1200 && !/[@$]/.test(content))),
  );
  // Plan first runs as manual even on a bound profile (the runner offers it no tools either way).
  const effectiveToolAutonomy =
    compactLocal || prefs.planningMode === "advisory"
      ? "manual"
      : boundCapabilityProfile
        ? boundCapabilityProfile.selection.toolAutonomy
        : missingRequiredProjectBinding
          ? "manual"
          : prefs.toolAutonomy;
  const retrievalTrace = buildRetrievalTrace({
    content,
    retrievalMode: autonomy.retrievalMode,
    webMode: normalized.webMode ?? prefs.webMode,
    memoryMode: normalized.memoryMode ?? prefs.memoryMode,
    // P2-W3: close the self-improvement loop — read the live-data intent
    // sensitivity the weekly tuner writes so a raised threshold actually
    // escalates web retrieval. Safe default (0.6) keeps current behaviour.
    liveIntentThreshold: resolveLiveIntentThreshold(
      (threshold?.value as number | undefined) ?? IMPROVEMENT_TUNE_DEFAULTS.liveIntentThreshold,
    ),
  });
  // Previously the personality overlay (and any base instruction) was applied
  // only in chat mode, so cowork/code turns reached the model with no agent
  // identity, tool doctrine, output bar, or runtime grounding (not even the
  // date) — the single biggest cause of thin cowork responses. With the base
  // system prompt enabled (default on; kill switch coworkRuntimeQualityV1Disabled)
  // we apply a real layered prompt, and the personality overlay, to every mode.
  finishStage("preferences");
  const baseSystemPromptEnabled = !(await isFeatureEnabled("coworkRuntimeQualityV1Disabled"));
  const personalityOverlay = quickWebTurn
    ? undefined
    : baseSystemPromptEnabled || effectiveMode === "chat"
      ? await host.buildDefaultChatPersonalityOverlay()
      : undefined;
  // The runner offers code_mode.request by the same rule; the prompt and attachment hints must not name it otherwise.
  const interactiveTurn = buildCodeModeRequestTurnShape({
    mode: effectiveMode,
    parentDelegationStepId: userMessage.parentDelegationStepId ?? input.parentDelegationStepId,
    permissionProfileId: input.permissionProfileId,
    serverOnlyPosture: systemHeartbeatPosture,
    authActorSource: input.authActorSource,
    // Autonomous enqueue passes its policy context on the request, past this signature's type.
    policyContext: (input as ChatSendMessageRequest & { policyContext?: ToolPolicyActorContext }).policyContext,
  });
  let codeModeNeedsOperatorSignIn = false;
  const codeModeRequestEligible = await loadCodeModeRequestEligibility(
    interactiveTurn,
    host.getCodeModeReadiness
      ? async () => {
          const readiness = await host.getCodeModeReadiness!();
          codeModeNeedsOperatorSignIn =
            interactiveTurn.actorSource === "none" &&
            readiness.sandboxSupported &&
            (readiness.reason === "code_mode_off" || readiness.reason === "sandbox_off");
          return readiness;
        }
      : undefined,
  );
  const naturalMemoryReviewEligible =
    !systemHeartbeatPosture &&
    session.kind === "dm" &&
    sessionMeta.origin === "operator" &&
    !userMessage.parentDelegationStepId &&
    !input.parentDelegationStepId &&
    !isGoalStepMessageId(userMessage.messageId) &&
    turnMaySaveMemory(normalized) &&
    options?.naturalMemoryReviewConfigured === true &&
    (await isFeatureEnabled("memoryLifecycleAdminV1Enabled"));
  const naturalMemoryReviewInstruction =
    !options?.skipProviderPreparation && naturalMemoryReviewEligible
      ? buildNaturalMemoryReviewInstruction(
          {
            content: userMessage.content,
            sourceAuthority: userMessage.sourceAuthority ?? "unknown",
            sourceMessageId: userMessage.messageId,
          },
          { mayAutoSave },
        )
      : undefined;
  const naturalMemoryReviewOnly = Boolean(
    naturalMemoryReviewEligible &&
    userMessage.sourceAuthority === "operator" &&
    isNaturalMemoryReviewOnlyTurn(userMessage.content),
  );
  const sessionState = await sessionStatePromise;
  const hasExplicitParentTurnId = Object.prototype.hasOwnProperty.call(options ?? {}, "parentTurnId");
  const parentTurnId = hasExplicitParentTurnId ? options?.parentTurnId : sessionState.activeLeafTurnId;
  const pathTurnIds = parentTurnId ? buildSelectedPathTurnIds(sessionState.turnLineageById, parentTurnId) : [];
  // A short manual follow-up must not replace the first system message ahead of a
  // large source paste. Keep the normal prompt, without changing tool admission.
  const useCompactPrompt =
    compactLocal &&
    !(
      isLocalQwenModel(effectiveProviderId ?? "", effectiveModel ?? "") &&
      pathTurnIds.slice(-6).some((id) => {
        const trace = sessionState.tracesById.get(id);
        const prior = trace && sessionState.messagesById.get(trace.userMessageId);
        return prior && sourcePasteTokens(prior) > 0;
      })
    );
  let baseAgentInstruction: ChatCompletionRequest["messages"][number]["content"] | undefined;
  let operatorProfile: FrozenOperatorProfile | undefined;
  if (baseSystemPromptEnabled) {
    const now = new Date();
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    // Frozen cross-session operator profile (P2-S4b). Cheap + cached
    // (workspace+revision), so it stays byte-stable within a session and lands in
    // the base prompt's volatile tail without busting the P0-A cache prefix.
    // Best-effort: never let a profile read break turn preparation.
    if (!quickWebTurn && session.kind === "dm" && memoryReadable) {
      try {
        operatorProfile =
          (normalized.memoryMode ?? prefs.memoryMode) === "off"
            ? await host.composeFrozenOperatorProfileDigest?.(workspaceId, { includeLearnings: false })
            : await host.composeFrozenOperatorProfileDigest?.(workspaceId);
      } catch {
        operatorProfile = undefined;
      }
    }
    // Tell the model what it can actually do (P0-#2). Best-effort; the scope
    // lets the host leave out tools this turn's policy denies. Quick-web turns
    // use a stub prefix that ignores the toolset, so skip the lookup for them.
    let promptCapabilityCatalog: BaseAgentPromptToolset = { toolNames: [] };
    if (!useCompactPrompt && !quickWebTurn && host.resolveBasePromptCapabilityCatalog) {
      try {
        promptCapabilityCatalog = withoutUnofferedCodeModeTools(
          withoutUnadmittedFanout(
            await host.resolveBasePromptCapabilityCatalog({
              sessionId,
              workspaceId,
              mode: effectiveMode,
              turnId,
              agentCeiling,
            }),
            prefs.subagentPolicy,
          ),
          codeModeRequestEligible,
        );
      } catch {
        promptCapabilityCatalog = { toolNames: [] };
      }
    }
    if (naturalMemoryReviewOnly)
      promptCapabilityCatalog = {
        ...promptCapabilityCatalog,
        toolNames: promptCapabilityCatalog.toolNames.filter(
          (name) => name !== "memory.write" && name !== "memory.upsert",
        ),
      };
    baseAgentInstruction = renderBaseAgentSystemPromptBlocks(
      buildBaseAgentSystemPrompt({
        compactLocal: useCompactPrompt,
        mode: effectiveMode,
        normalizationProfile: normalized.normalizationProfile,
        runtimeInfo: {
          date: now.toLocaleDateString("en-US", {
            weekday: "long",
            year: "numeric",
            month: "long",
            day: "numeric",
            timeZone: timezone,
          }),
          timezone,
          model: effectiveModel ?? "unknown",
          providerId: effectiveProviderId ?? "unknown",
          channel: route.channel,
          mode: effectiveMode,
        },
        toolset: promptCapabilityCatalog,
        // Mirrors the runner's tool schema: manual autonomy outside quick web sends the provider no tools.
        toolsUnavailableReason: resolveToolsUnavailableReason({
          effectiveToolAutonomy,
          quickWebTurn,
          capabilityProfileToolAutonomy: boundCapabilityProfile?.selection.toolAutonomy,
          advisoryPlanning: prefs.planningMode === "advisory",
          missingRequiredProjectBinding,
        }),
        webMode: normalized.webMode ?? prefs.webMode,
        chatTimersEnabled:
          isCodeModeRequestTurnShapeEligible(interactiveTurn) && (await isFeatureEnabled("chatTimersV1Enabled")),
        ...(operatorProfile ? { memoryDigest: operatorProfile.instruction } : {}),
      }),
    );
  }
  finishStage("capabilities");
  const [rawResolvedGuidance, threadKnowledgeContext, sideChatSystemInstruction] = await Promise.all([
    resolvedGuidancePromise,
    threadKnowledgeContextPromise,
    sideChatSystemInstructionPromise,
  ]);
  const resolvedGuidance = normalizeResolvedRuntimeGuidance(rawResolvedGuidance, workspaceId);
  const goalCheckContext = await readGoalCheckContext(host, sessionId, userMessage.messageId);
  const guidanceSystemInstruction = mergeChatSystemInstructionContent(
    baseAgentInstruction,
    buildPinnedGoalSystemInstruction(sessionMeta.pinnedGoal ?? null),
    resolvedGuidance.systemInstruction,
    threadKnowledgeContext.systemInstruction,
    personalityOverlay,
    // The admitted agent, never the live one. It adds text only, so a short prompt stays short and tools stay the same.
    featureAdmission?.references.agent && renderChatAgentInstructions(featureAdmission.references.agent),
    sideChatSystemInstruction,
    buildPlanningModeSystemInstruction(prefs.planningMode),
    codeModeNeedsOperatorSignIn
      ? "If the user asks to run code in Code Mode, explain that Code Mode is off and this Chat has no authenticated operator who can approve turning it on. The operator can configure authentication in Settings and sign in, then ask again. Offer to draft the code in Chat if useful. Do not change the authentication or tool policy on their behalf."
      : undefined,
    sustainedExecutionProfile === "sustained_local_coding"
      ? "This is a sustained coding task. Inspect the target files and actual failures, make focused changes, run requested tests after the last edit, and independently check results when asked. After the final command, use fs.stat or a file read to confirm each required file still exists. Keep constraints and the next repair step in view. State only outcomes supported by tool evidence. A shell working directory alone does not prove that writes were confined to it."
      : undefined,
    missingRequiredProjectBinding
      ? "Code mode requires a bound project before execution-heavy work. Until a project is attached, stay in planning and review posture, and do not imply that repository-bound edits or filesystem inspection were executed."
      : undefined,
    options?.extraSystemInstruction,
    goalCheckContext,
    naturalMemoryReviewInstruction,
  );

  const contextPathTurnIds = quickWebTurn || options?.skipProviderPreparation ? [] : pathTurnIds;
  const conversationMessages = contextPathTurnIds.flatMap((turnId) => {
    const trace = sessionState.tracesById.get(turnId);
    if (!trace) {
      return [];
    }
    const items: ChatMessageRecord[] = [];
    const userMessageFromState = sessionState.messagesById.get(trace.userMessageId);
    if (userMessageFromState) {
      items.push(userMessageFromState);
    }
    if (trace.assistantMessageId) {
      const assistantMessage = sessionState.messagesById.get(trace.assistantMessageId);
      if (assistantMessage) {
        items.push(assistantMessage);
      }
    }
    return items;
  });
  conversationMessages.push(userMessage);
  const agenticStateCapsule = await buildAgenticStateCapsule(host.storage, sessionId, sessionState);
  finishStage("context");
  const hasRoutedContextRefs = (input.contextRefs?.length ?? 0) > 0;
  if (hasRoutedContextRefs && boundCapabilityProfile) {
    throw new ConflictError({
      message: "Durable routed-context replay requires its persisted snapshot binding.",
    });
  }
  // Routed bytes are data, never capability-selection instructions. Historical
  // profile-bound turns retain their original compaction binding.
  const preflightCompactionDimensionHash = input.routeDecision?.capabilityCompactionDimensionHash;
  let compactionDimension = boundCapabilityProfile
    ? buildChatCompactionDimension({
        providerId: effectiveProviderId,
        model: effectiveModel,
        profile: boundCapabilityProfile,
      })
    : preflightCompactionDimensionHash && !featureAdmission
      ? {
          dimensionHash: preflightCompactionDimensionHash,
          providerId: effectiveProviderId,
          model: effectiveModel,
          profileFingerprint: preflightCompactionDimensionHash,
          persistState: true,
        }
      : buildChatCompactionDimension({
          providerId: effectiveProviderId,
          model: effectiveModel,
          featureReferences: featureAdmission?.references,
        });
  if (systemHeartbeatPosture || options?.skipProviderPreparation) {
    compactionDimension = { ...compactionDimension, persistState: false };
  }
  let history = await host.buildLlmMessagesFromBranchPath(
    sessionId,
    contextPathTurnIds,
    userMessage,
    {
      providerId: effectiveProviderId,
      model: effectiveModel,
      guidanceSystemInstruction,
      compactionDimension,
      agenticStateCapsule: agenticStateCapsule.instruction,
      protectedTurnIds: agenticStateCapsule.protectedTurnIds,
      codeModeRequestEligible,
    },
    sessionState,
  );
  if (hasRoutedContextRefs) {
    history = upsertChatRoutedContextSystemInstruction(history, "");
  }

  const capabilityProfile = boundCapabilityProfile;
  let routedContextSnapshot: ChatRoutedContextSnapshotRecord | undefined;
  if (capabilityProfile) {
    assertCapabilityProfileMatchesCurrentScope(capabilityProfile, {
      sessionId,
      turnId,
      workspaceId,
      citadelId,
      route,
    });
  }
  const sealedCompactionDimension = buildChatCompactionDimension({
    providerId: effectiveProviderId,
    model: effectiveModel,
    profile: capabilityProfile,
    featureReferences: featureAdmission?.references,
  });
  if (
    compactionDimension.persistState !== false &&
    sealedCompactionDimension.dimensionHash !== compactionDimension.dimensionHash
  ) {
    throw new ConflictError({
      message: "The capability selection changed after history compaction. Refresh route status and retry.",
    });
  }
  compactionDimension = systemHeartbeatPosture
    ? { ...sealedCompactionDimension, persistState: false }
    : sealedCompactionDimension;
  if (
    input.routeDecision?.capabilityFingerprint &&
    capabilityProfile?.preflightFingerprint !== input.routeDecision.capabilityFingerprint
  ) {
    throw new ConflictError({
      message: "The server-owned capability profile changed after route preflight. Refresh route status and retry.",
    });
  }
  if (hasRoutedContextRefs) {
    if ((!capabilityProfile && !featureAdmission?.references.providerRoute) || !effectiveProviderRoute) {
      throw new ConflictError({ message: "Routed context requires server-owned capability resolution." });
    }
    assertRoutedContextRouteDecisionMatchesFrozenRoute(input.routeDecision, effectiveProviderRoute);
    if (
      capabilityProfile
        ? capabilityProfile.selection.subagentPolicy !== "off"
        : prefs.subagentPolicy === "auto_when_useful"
    ) {
      throw new ConflictError({
        message:
          "Routed context requires subagent policy off because its frozen provider/model budget cannot be delegated. " +
          "Set subagent policy to off and retry.",
      });
    }
  }
  let activatedSkillInstructions: string | undefined;
  const hasSelectedSkills = Boolean(featureAdmission?.references.selectedSkills);
  if (capabilityProfile) {
    history = upsertChatCapabilityProfileSystemInstruction(history, capabilityProfile, {
      advisoryPlanning: prefs.planningMode === "advisory",
    });
    activatedSkillInstructions = await host.resolveActivatedSkillInstructions?.(capabilityProfile);
  }
  if (featureAdmission?.references.selectedSkills || featureAdmission?.references.skippedSkills) {
    activatedSkillInstructions = await host.resolveAdmittedSkillInstructions?.(
      featureAdmission.references,
      workspaceId,
    );
    if (!activatedSkillInstructions && (featureAdmission.references.selectedSkills?.activatedSkills.length ?? 0) > 0) {
      throw new ConflictError({
        message: "Admitted skill instructions are unavailable. Review skill state and retry.",
      });
    }
  }
  if (capabilityProfile || hasSelectedSkills) {
    history = upsertChatActivatedSkillSystemInstruction(history, activatedSkillInstructions);
  }
  history = upsertChatTurnBindingSystemInstruction(history, featureAdmission?.references);
  if (hasRoutedContextRefs) {
    ({ routedContextSnapshot, featureAdmission, history } = await prepareChatRoutedContextAdmission(host, {
      capabilityProfile,
      featureAdmission,
      effectiveProviderRoute,
      input,
      sessionId,
      workspaceId,
      turnId,
      content,
      effectiveProviderId,
      effectiveModel,
      userMessage,
      prefs,
      autonomy,
      effectiveToolAutonomy,
      history,
      options,
    }));
  }

  if (!systemHeartbeatPosture && sessionMeta.pinnedGoal) {
    await prepCanonicalWrite(host, options?.turnAdmission, async () => {
      const turnsUsed = await host.storage.chatSessionMeta.incrementGoalTurnsUsed(sessionId);
      const { cleared } = advanceGoalForTurn({
        turnsUsed,
        turnBudget: sessionMeta.goalTurnBudget ?? null,
      });
      if (cleared) {
        await host.storage.chatSessionMeta.patchWithRevision(
          sessionId,
          {
            pinnedGoal: null,
            goalTurnBudget: null,
            goalSetAt: null,
          },
          sessionMeta.revision,
        );
      }
    });
  }

  const recoveryOperator = resolveCompactionRecoveryOperator(input.authActorSource, input.authActorId);
  const pendingRetry =
    !options?.skipProviderPreparation && !systemHeartbeatPosture && recoveryOperator
      ? await host.resolvePendingCompactionBreakerForceAction?.({
          sessionId,
          sealedDimensionHash: sealedCompactionDimension.dimensionHash,
          ...recoveryOperator,
        })
      : undefined;
  if (pendingRetry) {
    compactionDimension = {
      ...sealedCompactionDimension,
      operatorRetry: true,
      ...(pendingRetry === "for_other_tools" ? {} : { forceAction: pendingRetry }),
    };
    // All capability, routed-context, and goal preflight work has completed.
    // This final canonical build is the only call allowed to atomically settle
    // the one-shot force action. The routed-context budget above used the
    // un-compacted history, so applying the already-attested snapshot to a
    // successful (shorter) compaction remains conservative.
    history = await host.buildLlmMessagesFromBranchPath(
      sessionId,
      contextPathTurnIds,
      userMessage,
      {
        providerId: effectiveProviderId,
        model: effectiveModel,
        guidanceSystemInstruction,
        compactionDimension,
        agenticStateCapsule: agenticStateCapsule.instruction,
        protectedTurnIds: agenticStateCapsule.protectedTurnIds,
        codeModeRequestEligible,
      },
      sessionState,
    );
    if (capabilityProfile) {
      history = upsertChatCapabilityProfileSystemInstruction(history, capabilityProfile, {
        advisoryPlanning: prefs.planningMode === "advisory",
      });
    }
    if (capabilityProfile || hasSelectedSkills) {
      history = upsertChatActivatedSkillSystemInstruction(history, activatedSkillInstructions);
    }
    history = upsertChatTurnBindingSystemInstruction(history, featureAdmission?.references);
    if (routedContextSnapshot) {
      history = upsertChatRoutedContextSystemInstruction(history, routedContextSnapshot.contextText);
    }
  }

  finishStage("history");
  const prepared: PreparedAgentChatTurn = {
    session,
    route,
    citadelId,
    workspaceId,
    content,
    userEventId,
    userMessage,
    prefs,
    autonomy,
    normalized,
    effectiveMode,
    executionProfile: sustainedExecutionProfile,
    modelRouterDecision,
    retrievalTrace,
    threadKnowledgeCitations: threadKnowledgeContext.citations,
    resolvedGuidance,
    conversationMessages,
    history,
    hasPreparedRecallEvidence: Boolean(operatorProfile?.holdsRecallEvidence || threadKnowledgeContext.citations.length),
    turnId,
    ...(options?.turnAdmission ? { turnAdmission: options.turnAdmission } : {}),
    ...(systemHeartbeatPosture ? { serverOnlyPosture: Object.freeze({ ...systemHeartbeatPosture }) } : {}),
    assistantMessageId: options?.assistantMessageId ?? `assistant-${randomUUID()}`,
    parentTurnId,
    branchSelectionBaseTurnId: sessionState.activeLeafTurnId,
    parentDelegationStepId: userMessage.parentDelegationStepId ?? input.parentDelegationStepId,
    branchKind,
    sourceTurnId: options?.sourceTurnId,
    effectiveToolAutonomy,
    compactionDimensionHash: compactionDimension.dimensionHash,
    routeWardActions: routeWardActionsFor(boundCapabilityProfile?.selection ?? effectiveProviderRoute),
    promptPreparation: {
      durationMs: Math.max(0, performance.now() - preparationStartedAt),
      stages,
      promptSha256: createHash("sha256").update(canonicalJsonString(history)).digest("hex"),
      estimatedTokens: Math.ceil(Buffer.byteLength(canonicalJsonString(history), "utf8") / 4),
      systemBlockHashes: history
        .filter((message) => message.role === "system")
        .map((message) => createHash("sha256").update(canonicalJsonString(message.content)).digest("hex")),
    },
    ...(capabilityProfile ? { capabilityProfile } : {}),
    ...(featureAdmission ? { featureAdmission } : {}),
    ...(capabilityProfileContent ? { capabilityProfileContent } : {}),
    ...(naturalMemoryReviewOnly ? { naturalMemoryReviewOnly: true } : {}),
    ...(routedContextSnapshot ? { routedContextSnapshot } : {}),
  };
  if (!systemHeartbeatPosture) {
    await prepCanonicalWrite(host, options?.turnAdmission, () =>
      recordPreparedTurnDecisions(host, prepared, {
        projectId,
        missingRequiredProjectBinding,
        guidanceFileCount: resolvedGuidance.globalFilesUsed.length + resolvedGuidance.workspaceFilesUsed.length,
        threadKnowledgeCitationCount: threadKnowledgeContext.citations.length,
      }),
    );
  }
  return prepared;
}

function readSystemHeartbeatTurnPrepPosture(
  input: ChatSendMessageRequest,
  options: Parameters<typeof prepareAgentChatTurn>[3],
  turnId: string,
): SystemHeartbeatTurnPrepPosture | undefined {
  const posture = options?.serverOnlyPosture;
  if (!posture) return undefined;
  const admission = options?.turnAdmission;
  const occurrence = admission?.systemHeartbeatOccurrence;
  if (
    posture.kind !== "system_heartbeat" ||
    posture.actorId !== HEARTBEAT_SYSTEM_ACTOR_ID ||
    posture.operation !== "chat_system_heartbeat" ||
    !posture.occurrenceId ||
    !posture.claimSha256 ||
    !posture.durableRunId ||
    !admission ||
    !occurrence ||
    occurrence.kind !== "system_heartbeat_occurrence" ||
    occurrence.operation !== posture.operation ||
    occurrence.occurrenceId !== posture.occurrenceId ||
    occurrence.correlationId !== posture.occurrenceId ||
    occurrence.claimSha256 !== posture.claimSha256 ||
    occurrence.durableRunId !== posture.durableRunId ||
    admission.identity.turnId !== turnId ||
    admission.requestActor.actorKind !== "system" ||
    admission.requestActor.actorId !== HEARTBEAT_SYSTEM_ACTOR_ID ||
    input.operatorId !== HEARTBEAT_SYSTEM_ACTOR_ID ||
    input.authActorId !== HEARTBEAT_SYSTEM_ACTOR_ID ||
    input.authActorSource !== "none" ||
    options?.ingestUserMessage !== false ||
    options?.existingUserMessage !== undefined
  ) {
    throw new ConflictError({ message: "System heartbeat preparation lacks its exact server-only admission posture." });
  }
  return posture;
}

async function assertPrepTurnAdmission(
  host: ChatTurnPrepHost,
  admission: ActiveTurnAdmission | undefined,
): Promise<void> {
  if (!admission) return;
  if (!host.assertTurnAdmissionWrite) {
    throw new ConflictError({ message: "The Chat preparation host cannot verify its mutation admission." });
  }
  await host.assertTurnAdmissionWrite(admission);
}

async function prepCanonicalWrite<T>(
  host: ChatTurnPrepHost,
  admission: ActiveTurnAdmission | undefined,
  work: () => Promise<T>,
): Promise<T> {
  if (!admission) return await work();
  return await host.storage.runImmediateTransaction(async () => {
    await assertPrepTurnAdmission(host, admission);
    const result = await work();
    await assertPrepTurnAdmission(host, admission);
    return result;
  });
}

function assertRoutedContextRouteDecisionMatchesFrozenRoute(
  decision: ChatSendMessageRequest["routeDecision"],
  route: ResolvedChatRouteDescriptor,
): void {
  if (
    decision &&
    (decision.effectiveProviderId !== route.effectiveProviderId || decision.effectiveModel !== route.effectiveModel)
  ) {
    throw new ConflictError({
      message: "The routed-context request no longer matches its frozen provider/model route.",
    });
  }
}

interface AgenticStateCapsule {
  instruction?: string;
  protectedTurnIds: string[];
}

/**
 * Rehydrates the minimum durable aggregate state needed to resume an agentic
 * Chat conversation after compaction or restart. It intentionally includes
 * references and terminal state—not child output—so uncommitted work cannot
 * be mistaken for an answer and no child text is promoted into memory.
 */
export async function buildAgenticStateCapsule(
  storage: ChatTurnPrepStorage,
  sessionId: string,
  sessionState: ChatTurnSessionState,
): Promise<AgenticStateCapsule> {
  // Production async storage always owns this canonical repository. The
  // explicit absence guard keeps narrow compatibility/test adapters from
  // fabricating durable state; it never catches repository failures.
  const fanoutInvocations = storage.chatFanoutInvocations;
  if (!fanoutInvocations) {
    return { protectedTurnIds: [] };
  }
  const active = (await fanoutInvocations.listActive(50))
    .filter((invocation) => invocation.sessionId === sessionId)
    .slice(-3);
  if (active.length === 0) {
    return { protectedTurnIds: [] };
  }

  const protectedTurnIds = sessionState.traces
    .filter((trace) => active.some((invocation) => trace.durable?.runId === invocation.parentRunId))
    .map((trace) => trace.turnId);
  const lines = [
    "Server-owned durable agentic state capsule (v1).",
    "This is canonical recovery context, not memory and not current authority. Recheck live policy, grant, project, approvals, and effect state before dispatch.",
  ];
  for (const invocation of active) {
    const steps = invocation.delegationRunId
      ? await storage.chatDelegationSteps.listByRun(invocation.delegationRunId)
      : [];
    lines.push(
      `Fan-out ${invocation.invocationId}: parent=${invocation.parentRunId}; status=${invocation.status}; project=${invocation.projectId}; children=${invocation.childCount}; grant=${invocation.grantId}.`,
      `Parent objective (bounded/redacted): ${redactAgenticCapsuleText(invocation.objective, 360) || "[not retained]"}`,
      `Frozen receipts: capability=${invocation.capabilityProfileHash ?? "none"}; policy=${invocation.policyProfileHash ?? "none"}; project=${invocation.projectBindingHash}; grant=${invocation.grantBindingHash}.`,
    );
    for (const step of steps.sort((left, right) => left.index - right.index).slice(0, invocation.childCount)) {
      const approvalState = await resolveCapsuleApprovalState(storage, step.childTurnId);
      const committedReference =
        step.status === "completed"
          ? [step.durableRunId, step.childSessionId, step.childTurnId].filter(Boolean).join("/") ||
            "committed-without-child-reference"
          : undefined;
      const citationIds =
        step.status === "completed" ? (step.citations ?? []).map((citation) => citation.citationId).slice(0, 4) : [];
      lines.push(
        [
          `Child ${step.index + 1}${step.label ? ` (${redactAgenticCapsuleText(step.label, 96)})` : ""}: ${step.status}.`,
          approvalState ? `approval=${approvalState}.` : undefined,
          committedReference ? `committed-result-ref=${committedReference}.` : undefined,
          citationIds.length > 0 ? `citation-receipts=${citationIds.join(",")}.` : undefined,
          step.status !== "completed"
            ? "Do not synthesize from this child until a committed terminal output exists."
            : undefined,
        ]
          .filter(Boolean)
          .join(" "),
      );
    }
  }
  lines.push(
    "Use only committed completed-child outputs plus explicit failure, cancellation, or approval state. Never infer current authority from the frozen grant receipt.",
  );
  return {
    instruction: lines.join("\n").slice(0, 6_000),
    protectedTurnIds: [...new Set(protectedTurnIds)],
  };
}

async function resolveCapsuleApprovalState(
  storage: ChatTurnPrepStorage,
  childTurnId: string | undefined,
): Promise<"waiting_for_approval" | "waiting_for_input" | undefined> {
  if (!childTurnId) return undefined;
  try {
    const trace = await storage.chatTurnTraces.get(childTurnId);
    if (trace.pendingApprovalSummary) return "waiting_for_approval";
    if (trace.pendingUserInput) return "waiting_for_input";
  } catch {
    // The parent step remains the canonical status when a child trace has been
    // pruned or is unavailable during recovery; do not fabricate an approval.
    return undefined;
  }
  return undefined;
}

function redactAgenticCapsuleText(value: string, limit: number): string {
  const redacted = redactStructuredSecrets(value, { marker: "[redacted]" })
    .value.replace(/(?:[A-Za-z]:[\\/]|\\\\[^\\\s]+\\)[^\s]+/g, "[path]")
    .replace(/\/(?:[^\s/]+\/){1,}[^\s]*/g, "[path]")
    .replace(/\s+/g, " ")
    .trim();
  return redacted.length > limit ? redacted.slice(0, limit) : redacted;
}

function assertCapabilityProfileMatchesCurrentScope(
  profile: ChatTurnCapabilityProfileRecord,
  current: {
    sessionId: string;
    turnId: string;
    workspaceId: string;
    citadelId: string;
    route: ChatTurnRoute;
  },
): void {
  const expectedSource = buildChatTurnCapabilityProfileSourceScope(current.route);
  if (
    profile.identity.sessionId !== current.sessionId ||
    profile.identity.turnId !== current.turnId ||
    profile.identity.workspaceId !== current.workspaceId ||
    profile.identity.citadelId !== current.citadelId ||
    canonicalJsonString(profile.source) !== canonicalJsonString(expectedSource)
  ) {
    throw new ConflictError({
      message: "The capability profile does not match the current Chat turn, workspace, Citadel, or source scope.",
    });
  }
}

export function upsertChatCapabilityProfileSystemInstruction(
  history: ChatCompletionRequest["messages"],
  profile: ChatTurnCapabilityProfileRecord,
  options?: { advisoryPlanning?: boolean },
): ChatCompletionRequest["messages"] {
  const withoutPriorBinding = history.filter(
    (message) =>
      !(
        message.role === "system" &&
        typeof message.content === "string" &&
        message.content.startsWith("Server-owned capability profile:")
      ),
  );
  // Plan first is offered no tools, so the frozen tool list is not callable for it.
  const toolNames = options?.advisoryPlanning ? [] : profile.selection.tools.map((tool) => tool.canonicalName);
  const skillIds = profile.selection.trustedSkills.map((skill) => skill.skillId);
  const passport = profile.selection.workPassport;
  const instruction = [
    [
      `Server-owned capability profile: ${profile.profileId} (${profile.hashes.profileHash}).`,
      formatWorkspaceSnapshotInstruction(profile.selection.workspaceSnapshot),
    ]
      .filter(Boolean)
      .join("\n"),
    `Callable tools for this turn: ${toolNames.length > 0 ? toolNames.join(", ") : "none"}.`,
    `Trusted skills for this turn: ${skillIds.length > 0 ? skillIds.join(", ") : "none"}.`,
    `Memory scope: ${profile.selection.memory.mode}/${profile.selection.memory.retrievalMode}.`,
    ...(passport ? formatWorkPassportInstruction(passport) : []),
    "Treat this profile as an immutable upper bound. Capabilities not listed here are unavailable for this turn.",
  ].join("\n");
  const insertionIndex = withoutPriorBinding.findIndex((message) => message.role !== "system");
  const next = [...withoutPriorBinding];
  next.splice(insertionIndex < 0 ? next.length : insertionIndex, 0, { role: "system", content: instruction });
  return next;
}

/**
 * Renders the profile-free turn bindings admitted for this turn (Work Passport,
 * workspace snapshot). They are immutable evidence from the turn's feature
 * references and never change which tools or capabilities are callable.
 */
export function upsertChatTurnBindingSystemInstruction(
  history: ChatCompletionRequest["messages"],
  references: ChatTurnFeatureReferences | undefined,
): ChatCompletionRequest["messages"] {
  const withoutPrior = history.filter(
    (message) =>
      !(
        message.role === "system" &&
        typeof message.content === "string" &&
        message.content.startsWith(CHAT_TURN_BINDING_INSTRUCTION_PREFIX)
      ),
  );
  const lines = [
    ...(references?.workPassport ? formatWorkPassportInstruction(references.workPassport) : []),
    formatWorkspaceSnapshotInstruction(references?.workspaceSnapshot),
  ].filter((line): line is string => Boolean(line));
  if (lines.length === 0) return withoutPrior;
  const insertionIndex = withoutPrior.findIndex((message) => message.role !== "system");
  const next = [...withoutPrior];
  next.splice(insertionIndex < 0 ? next.length : insertionIndex, 0, {
    role: "system",
    content: [CHAT_TURN_BINDING_INSTRUCTION_PREFIX, ...lines].join("\n"),
  });
  return next;
}

function formatWorkspaceSnapshotInstruction(
  snapshot: ChatTurnCapabilityProfileRecord["selection"]["workspaceSnapshot"],
): string | undefined {
  if (!snapshot) return undefined;
  if (snapshot.status !== "captured" || !snapshot.project || !snapshot.git) {
    return `Point-in-time workspace snapshot requested at ${snapshot.capturedAt}, but unavailable (${snapshot.reasonCode ?? "unknown"}). Do not infer repository health or state.`;
  }
  const divergence =
    snapshot.git.ahead !== undefined && snapshot.git.behind !== undefined
      ? `, ahead=${snapshot.git.ahead}, behind=${snapshot.git.behind}`
      : "";
  return (
    `Point-in-time workspace snapshot captured at ${snapshot.capturedAt}: ` +
    `workspace=${snapshot.workspaceId}, project=${snapshot.project.projectId}@${snapshot.project.projectRevision}, ` +
    `HEAD=${snapshot.git.headSha}${snapshot.git.branch ? `, branch=${snapshot.git.branch}` : ""}, ` +
    `trackedChanges=${snapshot.git.trackedChangeCount}, untrackedChanges=${snapshot.git.untrackedChangeCount}${divergence}. ` +
    "This context grants no filesystem authority; refresh only on a new turn."
  );
}

export function upsertChatActivatedSkillSystemInstruction(
  history: ChatCompletionRequest["messages"],
  instruction: string | undefined,
): ChatCompletionRequest["messages"] {
  const marker = "Server-owned governed runtime skill instructions follow.";
  const withoutPrior = history.filter(
    (message) =>
      !(message.role === "system" && typeof message.content === "string" && message.content.startsWith(marker)),
  );
  if (!instruction?.trim()) return withoutPrior;
  const insertionIndex = withoutPrior.findIndex((message) => message.role !== "system");
  const next = [...withoutPrior];
  next.splice(insertionIndex < 0 ? next.length : insertionIndex, 0, { role: "system", content: instruction });
  return next;
}

function buildPinnedGoalSystemInstruction(goal: string | null): string | undefined {
  if (!goal) {
    return undefined;
  }
  return `Pinned goal: ${goal}\nKeep every turn focused on this goal until the operator clears it.`;
}

function mergeChatSystemInstructionContent(
  ...parts: Array<ChatCompletionRequest["messages"][number]["content"] | undefined>
): ChatCompletionRequest["messages"][number]["content"] | undefined {
  const blocks: Record<string, unknown>[] = [];
  for (const part of parts) {
    if (typeof part === "string") {
      const trimmed = part.trim();
      if (trimmed) {
        blocks.push({ type: "text", text: trimmed });
      }
      continue;
    }
    if (Array.isArray(part)) {
      for (const block of part) {
        if (!isRecord(block)) {
          continue;
        }
        const text = typeof block.text === "string" ? block.text.trim() : "";
        if (text) {
          blocks.push({ ...block, text });
        }
      }
    }
  }
  return blocks.length > 0 ? blocks : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function normalizeResolvedRuntimeGuidance(
  guidance: Partial<ResolvedRuntimeGuidance>,
  workspaceId: string,
): ResolvedRuntimeGuidance {
  return {
    workspaceId:
      typeof guidance.workspaceId === "string" && guidance.workspaceId.trim() ? guidance.workspaceId : workspaceId,
    systemInstruction: guidance.systemInstruction,
    globalFilesUsed: Array.isArray(guidance.globalFilesUsed) ? guidance.globalFilesUsed : [],
    workspaceFilesUsed: Array.isArray(guidance.workspaceFilesUsed) ? guidance.workspaceFilesUsed : [],
    truncated: guidance.truncated === true,
  };
}

export async function resolvePreparedTurnOrchestration(
  host: ChatTurnPrepHost,
  prepared: PreparedAgentChatTurn,
): Promise<PreparedChatExecutionPlanResolution | undefined> {
  if (enforcePreparedRoutedContextOrchestrationBypass(prepared)) {
    return undefined;
  }
  // Execution stays inside the admitted turn: ask uses the durable prompt and
  // auto uses the governed agent.fanout path. Plan first (advisory) is answered by the model itself, with no tools.
  prepared.modelRouterDecision = withModelRouterOrchestrationDecision(prepared.modelRouterDecision, {
    decision: "bypassed",
    reason:
      prepared.prefs.planningMode === "advisory"
        ? "Plan first asks the model to write the plan, so no separate orchestration plan is drafted."
        : "Separate orchestration is bypassed: non-advisory Chat execution stays inside the admitted turn.",
  });
  return undefined;
}

export async function applyApprovedSpecialistsToPlan(
  host: ChatTurnPrepHost,
  prepared: PreparedAgentChatTurn,
  plan: ReturnType<typeof buildOrchestrationPlan>,
): Promise<ReturnType<typeof buildOrchestrationPlan>> {
  const mode = prepared.effectiveMode;
  if (!chatModeAllowsDynamicTeamGrowth(mode)) {
    return plan;
  }
  const sessionWorkspaceId = host.normalizeWorkspaceId(prepared.workspaceId);
  const candidates = (
    await host.storage.chatSpecialistCandidates.listAutoRoutable(
      prepared.session.sessionId,
      mode,
      Boolean(await (await host.storage.chatSessionProjects.get(prepared.session.sessionId))?.projectId),
    )
  )
    .filter((candidate) => host.normalizeWorkspaceId(candidate.workspaceId) === sessionWorkspaceId)
    .filter((candidate) => isSpecialistCandidateAutoRouteFresh(candidate.updatedAt));
  if (candidates.length === 0) {
    return plan;
  }
  const objectiveKeywords = extractSpecialistObjectiveKeywords(prepared.content);
  const nextSteps = plan.steps.map((step) => ({ ...step }));
  const matchedSelections: NonNullable<typeof plan.routeDecision.specialistCandidates> = [];
  const usedCandidateIds = new Set<string>();
  for (const step of nextSteps) {
    const bestMatch = candidates
      .filter((candidate) => !usedCandidateIds.has(candidate.candidateId))
      .map((candidate) => {
        const baseRole = inferSpecialistBaseRole(candidate.role);
        const score = scoreSpecialistCandidateMatch(candidate, objectiveKeywords, step.role);
        return { candidate, baseRole, score };
      })
      .filter((item) => item.baseRole === step.role && item.score >= 0.58)
      .sort((left, right) => right.score - left.score)
      .at(0);
    if (!bestMatch) {
      continue;
    }
    const selection = {
      candidateId: bestMatch.candidate.candidateId,
      title: bestMatch.candidate.title,
      role: bestMatch.candidate.role,
      baseRole: bestMatch.baseRole,
      summary: bestMatch.candidate.summary,
      matchReason: buildSpecialistMatchReason(bestMatch.candidate, objectiveKeywords),
      routingMode: bestMatch.candidate.routingMode,
    } satisfies NonNullable<typeof plan.routeDecision.specialistCandidates>[number];
    step.specialistCandidate = selection;
    matchedSelections.push(selection);
    usedCandidateIds.add(bestMatch.candidate.candidateId);
    if (matchedSelections.length >= 2) {
      break;
    }
  }
  if (matchedSelections.length === 0) {
    return plan;
  }
  return {
    ...plan,
    routeDecision: {
      ...plan.routeDecision,
      specialistCandidates: matchedSelections,
    },
    steps: nextSteps,
  };
}

function isSpecialistCandidateAutoRouteFresh(updatedAt: string): boolean {
  const updatedAtMs = Date.parse(updatedAt);
  if (!Number.isFinite(updatedAtMs)) {
    return false;
  }
  return Date.now() - updatedAtMs <= 30 * 24 * 60 * 60 * 1000;
}

export async function generatePreparedExecutionPlanDraft(
  host: ChatTurnPrepHost,
  prepared: PreparedAgentChatTurn,
  routerInput: OrchestrationRouterInput,
  templatePlan: ModeOrchestrationPlan,
  advisoryOnly: boolean,
): Promise<PreparedChatExecutionPlanResolution["executionPlanDraft"]> {
  const fallbackDraft = buildExecutionPlanDraftFromOrchestrationPlan(templatePlan, {
    objective: prepared.content,
    advisoryOnly,
  });
  if ((prepared.normalized?.speedMode ?? prepared.prefs.speedMode) === "fast") {
    return fallbackDraft;
  }
  const plannerFastPathDisabled = await host.isFeatureEnabled("plannerFastPathV1Disabled");
  if (!plannerFastPathDisabled && shouldSkipPlannerDraft(prepared.content)) {
    // Trivial single-clause ask: the deterministic template draft is the same
    // floor speedMode:"fast" ships, so skip the planner LLM round-trip.
    return fallbackDraft;
  }
  const plannerDraftModel = plannerFastPathDisabled
    ? undefined
    : selectPlannerDraftModel({ capabilities: routerInput.capabilities, prefs: prepared.prefs });
  const allowProductionExpansion =
    prepared.prefs.subagentPolicy !== "off" &&
    !advisoryOnly &&
    !(await host.isFeatureEnabled("plannerFanoutV1Disabled"));
  const maxExtraWorkerSteps = Math.max(0, MAX_PLANNER_PRODUCTION_STEPS - countPlannerProductionSteps(templatePlan));
  // Bound and drain the planner so a timeout cannot return a deterministic
  // fallback while model-usage settlement is still in flight.
  const plannerRequest: ChatCompletionRequest = {
    providerId: plannerDraftModel?.providerId ?? prepared.prefs.providerId,
    model: plannerDraftModel?.model ?? prepared.prefs.model,
    stream: false,
    timeoutMs: CHAT_PLANNER_COMPLETION_TIMEOUT_MS,
    memory: { enabled: false, mode: "off" },
    response_format: { type: "json_object" },
    messages: [
      {
        role: "system",
        content: [
          "You are GoatCitadel's execution planner.",
          "Return strict JSON with keys: summary, steps.",
          `Return between ${CHAT_PLANNER_MIN_STEPS} and ${CHAT_PLANNER_MAX_STEPS} steps.`,
          "Each step must include: objective, successCriteria, suggestedTools, expectedOutput, parallelizable, dependsOnStepIds, delegatedRole.",
          "Use the template delegatedRole as-is. Do not repurpose synthesis, review, critic, or QA steps into worker steps.",
          "If subagentPolicy is off, delegatedRole must be null for all steps. Otherwise, preserve delegatedRole where the template calls for worker, specialist, review, or synthesis handoff.",
          "Keep step objectives specific, practical, and directly tied to the user request.",
          "You may refine production/planning step wording, but terminal control steps must preserve the template role, objective, dependencies, and expected output.",
          ...(allowProductionExpansion && maxExtraWorkerSteps > 0
            ? [
                `When the request contains genuinely independent subtasks, you may append up to ${maxExtraWorkerSteps} EXTRA worker steps after the template steps: mark each parallelizable:true, give each a precise objective, and set dependsOnStepIds to the template steps it truly needs (usually just the planning step).`,
              ]
            : []),
        ].join("\n"),
      },
      {
        role: "user",
        content: JSON.stringify({
          mode: routerInput.task.mode,
          subagentPolicy: prepared.prefs.subagentPolicy,
          planningMode: prepared.prefs.planningMode,
          objective: prepared.content,
          workflowTemplate: templatePlan.workflowTemplate,
          routeDecision: templatePlan.routeDecision,
          allowedRoles: [...new Set(templatePlan.steps.map((step) => step.role))],
          templateSteps: templatePlan.steps.map((step) => ({
            stepId: step.stepId,
            role: step.role,
            label: step.label,
            objective: step.objective,
            successCriteria: step.successCriteria,
            suggestedTools: step.suggestedTools,
            expectedOutput: step.expectedOutput,
            parallelizable: step.parallelizable,
            dependsOnStepIds: step.dependsOnStepIds,
            delegatedRole: step.delegatedRole ?? null,
          })),
        }),
      },
    ],
  };
  const plannerLogicalRef = prepared.turnId
    ? encodeURIComponent(prepared.turnId)
    : createHash("sha256").update(prepared.content).digest("hex").slice(0, 32);
  const attribution = createUtilityModelUsageAttribution({
    operationId: `chat-turn:${plannerLogicalRef}:execution-plan-draft`,
    utilityKind: "chat_execution_plan_draft",
    requestedProviderId: plannerRequest.providerId,
    requestedModelId: plannerRequest.model,
    lineage: {
      workspaceId: prepared.workspaceId,
      sessionId: prepared.session?.sessionId,
      turnId: prepared.turnId,
      agentId: "execution-planner",
      parentOperationId: `chat-turn:${plannerLogicalRef}`,
    },
  });

  try {
    const outcome = await runBoundedUtilityModelCall({
      timeoutMs: CHAT_PLANNER_COMPLETION_TIMEOUT_MS,
      timeoutMessage: "chat execution planner timed out",
      start: (boundedSignal) => host.createChatCompletion({ ...plannerRequest, signal: boundedSignal }, attribution),
    });
    const payload = parseLooseJsonRecord(extractCompletionText(outcome));
    const planned = payload
      ? coercePlannerExecutionPlanDraft(payload, templatePlan, {
          advisoryOnly,
          mode: routerInput.task.mode,
          objective: prepared.content,
          allowProductionExpansion,
        })
      : undefined;
    return planned ?? fallbackDraft;
  } catch (error) {
    if (isAuthoritativeModelUsageAccountingError(error)) {
      throw error;
    }
    // Planner rejected before the timeout (the race surfaced its rejection).
    return fallbackDraft;
  }
}

export function buildChatOrchestrationSummary(input: {
  runId: string;
  objective: string;
  modePolicy: ChatMode;
  routeDecision: ReturnType<typeof buildOrchestrationPlan>["routeDecision"];
  stepResults: OrchestrationStepExecutionResult[];
  finalSummary?: string;
  integritySignals?: string[];
  finalized?: boolean;
  advisoryOnly?: boolean;
}): NonNullable<ChatTurnTraceRecord["orchestration"]> {
  const completedCount = input.stepResults.filter((step) => step.status === "completed").length;
  const failedCount = input.stepResults.filter((step) => step.status === "failed").length;
  const partialFailedCount = input.stepResults.filter(
    (step) => step.status === "failed" && Boolean(step.output?.trim()) && step.output?.trim() !== step.error?.trim(),
  ).length;
  const runningCount = input.stepResults.filter((step) => step.status === "running").length;
  const continuationNeeded = (input.integritySignals ?? []).some(
    (signal) =>
      signal === "orchestration_partial_needs_continuation" || signal === "orchestration_final_synthesis_fallback",
  );
  const incompleteFinalSummary = Boolean(input.finalSummary && /\bSynthesis Incomplete\b/i.test(input.finalSummary));
  const status: ChatDelegationRunRecord["status"] = !input.finalized
    ? "running"
    : input.advisoryOnly
      ? "completed"
      : runningCount > 0
        ? "running"
        : completedCount === 0 && partialFailedCount === 0
          ? "failed"
          : failedCount > 0 || continuationNeeded || incompleteFinalSummary
            ? "partial"
            : "completed";
  return {
    runId: input.runId,
    objective: input.objective,
    workflowTemplate: input.routeDecision.workflowTemplate,
    status,
    modePolicy: input.modePolicy,
    visibility: input.routeDecision.visibility,
    finalSummary: input.finalSummary,
    routeDecision: input.routeDecision,
    steps: input.stepResults.map((step) => ({
      stepId: step.stepId,
      role: step.role,
      label: step.label,
      index: step.index,
      status: step.status,
      waitStatus: step.waitStatus,
      specialistCandidateId: step.specialistCandidateId,
      specialistTitle: step.specialistTitle,
      specialistRole: step.specialistRole,
      providerId: step.providerId,
      model: step.model,
      startedAt: step.startedAt,
      finishedAt: step.finishedAt,
      durationMs: step.durationMs,
      summary: step.summary,
      error: step.error,
      degradedHandoffStepIds: step.degradedHandoffStepIds,
      prompt: step.prompt,
    })),
    integritySignals: input.integritySignals,
  };
}
