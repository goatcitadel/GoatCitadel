import type {
  ChatCompletionRequest,
  ChatMode,
  ChatNormalizationProfile,
  ChatPlanningMode,
  ChatRetrievalMode,
  ChatSpeedMode,
  ChatSubagentPolicy,
  ChatStreamChunkDraft,
  ChatThinkingLevel,
  ChatTurnCapabilityProfileRecord,
  ChatTurnExecutionProfile,
  ChatTurnBranchKind,
  ChatTurnTraceRecord,
  ChatWebMode,
  ToolPolicyActorContext,
} from "@goatcitadel/contracts";

export interface TurnRuntimeRequest {
  sessionId: string;
  /** Canonical workspace scope for policy when a new turn has no frozen profile. */
  workspaceId?: string;
  turnId: string;
  userMessageId: string;
  /** Canonical persisted delegation step for a server-created worker turn. */
  parentDelegationStepId?: string;
  parentTurnId?: string;
  branchKind?: ChatTurnBranchKind;
  sourceTurnId?: string;
  /** The turn this one tries again by itself. Both count as one run of an agent. */
  reflectsOnTurnId?: string;
  content: string;
  mode: ChatMode;
  model?: string;
  providerId?: string;
  webMode: ChatWebMode;
  memoryMode: "auto" | "on" | "off" | "read_only";
  /** Server-derived narrowing for preference-only lifecycle review; grants no tools. */
  naturalMemoryReviewOnly?: boolean;
  retrievalMode: ChatRetrievalMode;
  thinkingLevel: ChatThinkingLevel;
  speedMode?: ChatSpeedMode;
  subagentPolicy?: ChatSubagentPolicy;
  toolAutonomy: "safe_auto" | "manual";
  /** Plan first: the model writes the plan with no tools (the Gateway also forces manual autonomy). */
  planningMode?: ChatPlanningMode;
  normalizationProfile?: ChatNormalizationProfile;
  executionProfile?: ChatTurnExecutionProfile;
  operatorId?: string;
  authActorId?: string;
  authActorSource?: ToolPolicyActorContext["authActorSource"];
  permissionProfileId?: string;
  policyContext?: ToolPolicyActorContext;
  localOperatorOverrideId?: string;
  policyRunId?: string;
  policyTaskId?: string;
  fullWebAccess?: boolean;
  historyMessages: ChatCompletionRequest["messages"];
  /** Server-owned signal for recall evidence already included in the prepared prompt. */
  hasPreparedRecallEvidence?: boolean;
  outputMessageId?: string;
  modelRouter?: ChatTurnTraceRecord["routing"]["modelRouter"];
  /** Which setting chose the model, from the verified route decision; absent when no decision is in scope. */
  selectionSource?: ChatTurnTraceRecord["routing"]["selectionSource"];
  signal?: AbortSignal;
  canonicalWriteFence?: <T>(work: () => T | Promise<T>) => Promise<Awaited<T>>;
  /** Immutable server-owned capability upper bound for this admitted Chat turn. */
  capabilityProfile?: ChatTurnCapabilityProfileRecord;
  featureAdmission?: {
    references: import("@goatcitadel/contracts").ChatTurnFeatureReferences;
    referenceSha256: string;
  };
  /** Original admitted content when a durable continuation adds answered-prompt context. */
  capabilityProfileContent?: string;
  /** Stable provider/model/capability-selection dimension used by compaction hysteresis. */
  compactionDimensionHash?: string;
  /** Citadel Ward `model.chat.*` actions that governed this turn's route; the dispatch backstop re-checks them. */
  routeWardActions?: readonly string[];
}

export interface TurnRuntimeResult {
  turnTrace: ChatTurnTraceRecord;
  assistantContent: string;
  assistantModel?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cachedInputTokens?: number;
    costUsd?: number;
  };
  modelUsageEventIds?: string[];
  requiresApproval?: {
    approvalId: string;
    toolName?: string;
    reason?: string;
    expiresAt?: string;
  };
}

export interface TurnRuntime {
  run(input: TurnRuntimeRequest): Promise<TurnRuntimeResult>;
  runStream(input: TurnRuntimeRequest): AsyncGenerator<ChatStreamChunkDraft>;
}
