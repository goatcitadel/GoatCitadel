import { verifyDurableAdmittedExplicitContextSnapshot } from "./chat-explicit-context-admission.js";
import type { BackgroundLearningQueueService } from "./background-learning-queue-service.js";
import { createDurableLearningReviewWorkflowExecutor } from "./durable-learning-review-workflow.js";
import {
  loadDurableChatWorkerContext,
  injectDurableChatWorkerContext,
  resolveDurableChatWorkerExecution,
} from "./durable-chat-worker-adapter.js";
/* eslint-disable max-lines -- Durable execution helpers and workflow registry stay co-located so lease, recovery, and step replay stay traceable together. */
/**
 * Durable execution helpers and workflow registry.
 *
 * Durable run state stays with DurableRunService; workflow-specific execution
 * enters here through typed executor hosts.
 */

import {
  CHAT_TURN_ACTIVE_STATUSES,
  CHAT_ROUTED_CONTEXT_ADMISSION_SNAPSHOT_VERSION,
  type ChannelSendInput,
  type ChannelActivityInput,
  type ChannelActivityResult,
  type ChannelReplyInput,
  type ChannelReactInput,
  type ChannelTypingInput,
  type ChannelTypingResult,
  type ChannelUnsendInput,
  ConflictError,
  canonicalJsonString,
  GOVERNED_REMEDIATION_RESUME_TEXT,
  readGovernedRemediationResumeReference,
  type ConnectorRecord,
  type McpInvokeRequest,
  type McpInvokeResponse,
  NotFoundError,
  type ApprovalWaitWorkflowPayload,
  type ChatSendMessageRequest,
  type ChatRoutedContextSnapshotRecord,
  type ChatToolRunRecord,
  type ChatTurnTraceRecord,
  type ChatTurnFailureRecord,
  type ConnectorDeliveryWorkflowPayload,
  type CuratorTickWorkflowPayload,
  type DurableRunRecord,
  type DurableRunTimelineEvent,
  type ExternalSideEffectReplayWorkflowPayload,
  type ExternalSideEffectRunRecord,
  type HookTrigger,
  type OrchestrationPlanWorkflowPayload,
  type ProactiveTickWorkflowPayload,
  type ProactiveRunRecord,
  type RealtimeEvent,
  type ToolInvokeResult,
  isChatTurnTerminalStatus,
  isDurableRunTerminal,
  readDurableChatTurnExecutionPayloadAuthority,
  redactStructuredSecrets,
} from "@goatcitadel/contracts";
import {
  sealChatTurnCapabilityProfile,
  verifyChatRoutedContextSnapshot,
  verifyChatTurnCapabilityCatalogBinding,
  verifyChatTurnCapabilitySkillBindings,
  type PostCommitChildAdmissionIdentity,
  type PostCommitEligibility,
  type AsyncStorage as Storage,
} from "@goatcitadel/storage";
import type { ApprovalRemoteTokenSecretService } from "./approval-remote-token-secret.js";
import { hydrateBrowserApprovalRemoteTokenConnectorDeliveryPayload } from "./approval-connector-delivery.js";
import { dispatchConnectorDelivery } from "./connector-delivery.js";
import { OWN_DELIVERY, type OwnDeliveryOption } from "./comms-service.js";
import type { ChatProactiveService } from "./chat-proactive-service.js";
import * as chatTurnDispatchService from "./chat-turn-dispatch-service.js";
import { isGoalStepRun } from "./chat-goal-run-messages.js";
import { claimAnswerFromResults } from "./chat-finished-work-recovery.js";
import { readChatTurnControl } from "./chat-turn-control.js";
import { hasConfirmedDelegationWaitingEvidence } from "./chat-confirmed-delegation-service.js";
import { hasDurableFanoutWaitingEvidence } from "./chat-fanout-wait-evidence.js";
import {
  hasAutonomousChatPostCommitPending,
  persistPreparedChatCapabilityAdmission,
  readGeneralChatPostCommitPendingMarker,
  type GeneralChatPostCommitDurableEffectInput,
  type GeneralChatPostCommitDurableEffectExecutionInput,
  type GeneralChatPostCommitEffectWorkflowPayload,
  type GeneralChatPostCommitEffect,
  type GeneralChatPostCommitProgress,
} from "./chat-durable-run-service.js";
import {
  upsertChatCapabilityProfileSystemInstruction,
  type PreparedAgentChatTurn,
  type SystemHeartbeatTurnPrepPosture,
} from "./chat-turn-prep-service.js";
import {
  HEARTBEAT_DECISION_RAW_OUTPUT_METADATA_KEY,
  HEARTBEAT_DECISION_RECEIPT_METADATA_KEY,
  buildHeartbeatDecisionReceipt,
  hasChatTurnTerminalOutputEvidence,
  verifyCheckpointAnchoredChatTurnRuntimeAuthority,
  type ExactHeartbeatDecision,
  type HeartbeatDecisionReceipt,
} from "./chat-durable-runtime-authority.js";
import { buildChatTurnRealtimeOptions } from "./chat-turn-realtime.js";
import { reconcileInterruptedDurableChatTurn } from "./chat-turn-interruption-recovery-service.js";
import { enqueueAgentEndHook } from "./chat-turn-stream-events.js";
import type {
  ActiveTurnAdmission,
  DurableChatTurnExecutionPayload,
  DurableChatTurnUserInputResumeRecord,
} from "./chat-turn-types.js";
import { reconstructAdmittedChatTurnRequest } from "./session-control-service.js";
import type { CuratorService } from "./curator-service.js";
import type { ChatPostCommitEffectAuthorityContext } from "./chat-post-commit-effect-receipt.js";
import { parseOrchestrationWorkflowPayload as parseOrchestrationLifecycleWorkflowPayload } from "./orchestration-lifecycle-state-helpers.js";
import { DurableWorkerInterruptionError, type DurableRunService } from "./durable-run-service.js";
import type { HooksService } from "./hooks-service.js";
import { IDEMPOTENT_REALTIME_ENVELOPE_KEY } from "./realtime-event-service.js";
import type { MemoryLifecycleService } from "./memory-lifecycle-service.js";
import { isAutonomousTurnRequest } from "./gateway/autonomous-turn-policy.js";
import {
  type IdempotentExternalSideEffectRunInput,
  type ExternalSideEffectReplayWorkerResult,
  runIdempotentExternalSideEffect,
  readExternalSideEffectProviderMessageId,
  runReplaySafeExternalSideEffectWorker,
} from "./external-side-effect-runner-service.js";

type DurableExecutionStorage = chatTurnDispatchService.ChatTurnDispatchHost["storage"] &
  Pick<
    Storage,
    | "approvals"
    | "audit"
    | "agentNotes"
    | "agentProfiles"
    | "chatMessages"
    | "chatDelegationRuns"
    | "chatExecutionPlacements"
    | "chatSessionBranchState"
    | "chatSessionMeta"
    | "chatSessionPrefs"
    | "chatSideChats"
    | "chatStreamEvents"
    | "chatTurnCapabilityProfiles"
    | "chatTurnRecovery"
    | "capabilityCatalogSnapshots"
    | "externalSideEffectRuns"
    | "mutationIdempotency"
    | "remoteActionTokens"
    | "routedContextSnapshots"
    | "remoteWorkerChatContexts"
    | "runImmediateTransaction"
    | "sessions"
    | "skillLifecycle"
    | "transcriptOutbox"
  >;

/** Channel routing recorded on an autonomous turn's `metadata.autonomous`. */
export interface AutonomousTurnDeliveryChannel {
  channelKey: string;
  target?: string;
}

/**
 * The `metadata.autonomous` block written by the gateway when it enqueues an
 * autonomous (cron/heartbeat/proactive) `chat.turn.execute` run. Drives the
 * post-turn channel delivery.
 */
export interface AutonomousTurnMetadata {
  kind: string;
  systemActorId?: string;
  reason?: string;
  deliverMode?: "always" | "on_notify";
  deliveryChannel?: AutonomousTurnDeliveryChannel;
  commitmentId?: string;
}

/** Request passed to the gateway-backed autonomous channel delivery enqueue. */
export interface AutonomousChannelDeliveryRequest {
  runId: string;
  sessionId: string;
  turnId?: string;
  assistantText: string;
  deliveryChannel: AutonomousTurnDeliveryChannel;
  systemActorId?: string;
  reason?: string;
  commitmentId?: string;
  /** The turn's cron admission identity (server-written run metadata); the delivery's owner reads its source. */
  cronAdmission?: unknown;
}

/** Request passed to the gateway-backed silent-heartbeat transcript cleanup. */
export interface SilentHeartbeatCleanupRequest {
  sessionId: string;
  turnId: string;
  userMessageId: string;
  assistantMessageId: string;
  /** Active leaf to revert to (the leaf before the heartbeat seed turn). */
  parentTurnId?: string;
}

export type SilentHeartbeatCleanupResult =
  | { status: "completed" | "already_completed" | "not_required" }
  | { status: "manual_reconciliation" | "retryable_failure"; reason: string };

export interface DurableExecutionHost extends chatTurnDispatchService.ChatTurnDispatchHost {
  readonly storage: DurableExecutionStorage;
  readonly gatewaySql: Storage["gatewaySql"];
  readonly durableRunService: Pick<
    DurableRunService,
    "retryDurableRun" | "scheduleRunningWorkflowRetry" | "requestRunProcessing"
  >;
  readonly hooksService: Pick<
    HooksService,
    "runInlineHooks" | "enqueueAfterHooks" | "executeHookDelivery" | "markHookRunDeadLettered"
  >;
  readonly memoryLifecycleService: Pick<
    MemoryLifecycleService,
    "parseMaintenanceWorkflowPayload" | "syncMaintenanceFromDurableRun" | "executeMaintenanceDurableRun"
  >;
  readonly chatProactiveService: Pick<ChatProactiveService, "executeDurableProactiveTickRun">;
  executeDurableOrchestrationRun(
    run: DurableRunRecord,
    context?: DurableWorkflowExecutionContext,
  ): Promise<{ outcome: "paused" | "completed" | "failed" | "cancelled"; checkpointState: Record<string, unknown> }>;
  prepareAgentChatTurn(
    sessionId: string,
    input: ChatSendMessageRequest,
    options?: {
      branchKind?: PreparedAgentChatTurn["branchKind"];
      sourceTurnId?: string;
      parentTurnId?: string;
      existingUserMessage?: PreparedAgentChatTurn["userMessage"];
      ingestUserMessage?: boolean;
      userMessageId?: string;
      turnId?: string;
      assistantMessageId?: string;
      capabilityProfileId?: string;
      capabilityProfileHash?: string;
      featureReferenceSha256?: string;
      capabilityProfileContent?: string;
      skipProviderPreparation?: boolean;
      turnAdmission?: import("./chat-turn-types.js").ActiveTurnAdmission;
      serverOnlyPosture?: SystemHeartbeatTurnPrepPosture;
    },
  ): Promise<PreparedAgentChatTurn>;
  revalidateChatRoutedContextSnapshot?(snapshot: ChatRoutedContextSnapshotRecord): Promise<void>;
  requireConnectorRecord(connectorId: string): Promise<ConnectorRecord>;
  /**
   * Enqueue a `connector.delivery` durable run that routes an autonomous turn's
   * assistant reply to a channel. Implemented by the gateway (which can resolve
   * a connector from a channel key and call `createDurableRun`). Returns the
   * delivery run id, or undefined when no connector/channel could be resolved.
   */
  enqueueAutonomousChannelDelivery?(input: AutonomousChannelDeliveryRequest): Promise<string | undefined>;
  /**
   * Remove a silent heartbeat turn (seed user message + `{notify:false}`
   * assistant message + its trace) from the human transcript, reverting the
   * active branch leaf. Implemented by the gateway (which owns branch-state +
   * transactional storage). Called only when a `kind:"heartbeat"` turn does not
   * notify, so heartbeats stay invisible unless they surface to the user.
   */
  cleanupSilentHeartbeatTurn?(input: SilentHeartbeatCleanupRequest): Promise<SilentHeartbeatCleanupResult>;
  notifyHeartbeatAttention?(input: {
    workspaceId: string;
    sessionId: string;
    turnId: string;
    occurrenceId: string;
  }): Promise<Record<string, unknown>>;
  reconcileAutonomousChatPostCommit?(runId: string): Promise<boolean>;
  reconcileGeneralChatPostCommit?(runId: string): Promise<boolean>;
  executeGeneralChatPostCommitDurableEffect(
    input: GeneralChatPostCommitDurableEffectExecutionInput,
    context: GeneralChatPostCommitEffectExecutionContext,
  ): Promise<Record<string, unknown> | void>;
  /** `options` marks GoatCitadel's own delivery (readConnectorDeliveryOwnership); unset is subject to the switch. */
  commsSend(input: ChannelSendInput, options?: OwnDeliveryOption): Promise<ToolInvokeResult | Record<string, unknown>>;
  commsReply(
    input: ChannelReplyInput,
    options?: OwnDeliveryOption,
  ): Promise<ToolInvokeResult | Record<string, unknown>>;
  commsReact(input: ChannelReactInput): Promise<ToolInvokeResult | Record<string, unknown>>;
  commsUnsend(input: ChannelUnsendInput): Promise<ToolInvokeResult | Record<string, unknown>>;
  commsTyping(input: ChannelTypingInput): Promise<ChannelTypingResult | Record<string, unknown>>;
  commsActivity(input: ChannelActivityInput): Promise<ChannelActivityResult | Record<string, unknown>>;
  invokeMcpTool(input: McpInvokeRequest): Promise<McpInvokeResponse>;
  readonly approvalRemoteTokenSecrets: Pick<ApprovalRemoteTokenSecretService, "resolve" | "delete">;
  computeDurableRetryDelayMs(current: DurableRunRecord, attemptNo: number): number;
  resolveDurableRunHookWorkspaceId(run: DurableRunRecord): Promise<string>;
  listChatSessionProactiveRuns(sessionId: string, limit?: number): Promise<ProactiveRunRecord[]>;
  recordDurableTimelineEvent(
    runId: string,
    eventType: DurableRunTimelineEvent["eventType"],
    payload?: Record<string, unknown>,
  ): Promise<void>;
  recordImprovementDurableRunCompletion?(
    run: DurableRunRecord,
    checkpointState: Record<string, unknown>,
  ): Promise<void>;
  /** Best-effort presentation cleanup after the connector send and terminal checkpoint have committed. */
  onConnectorDeliveryCompleted?(
    run: DurableRunRecord,
    payload: ConnectorDeliveryWorkflowPayload,
    checkpointState: Record<string, unknown>,
  ): Promise<void>;
}

type HookDeliveryWorkflowPayload = {
  version: "hook.delivery.v1";
  hookRunId: string;
  hookId: string;
  workspaceId: string;
  trigger: HookTrigger;
  entityType: string;
  entityId: string;
};

type DurableWorkflowRecoverability = {
  recoverable: boolean;
  reason?: string;
  /** Canonical output or tool evidence prevents replay; unrelated authority errors omit this hint. */
  interrupted?: true;
  /** Lets the takeover of a dead worker, and nothing else, lift this refusal once by saving it as the run's metadata. */
  resumeOnceWith?: Record<string, unknown>;
};

export interface DurableWorkflowExecutionContext {
  signal?: AbortSignal;
}

export interface GeneralChatPostCommitEffectExecutionContext extends DurableWorkflowExecutionContext {
  effectRunId: string;
  parentRunId: string;
  generationId: string;
  leaseOwnerId: string;
  postCommitAuthority: ChatPostCommitEffectAuthorityContext;
}

export interface DurableWorkflowFinalizationContext {
  finalizationId: string;
  signal: AbortSignal;
  /** Diagnostic provenance from the verified dead-owner failure checkpoint. */
  interruptedByRestart?: true;
}

export interface DurableWorkflowExecutor {
  isReadyToClaim?(run: DurableRunRecord): Promise<boolean>;
  execute(run: DurableRunRecord, context?: DurableWorkflowExecutionContext): Promise<void>;
  isRecoverable?(run: DurableRunRecord): Promise<DurableWorkflowRecoverability> | DurableWorkflowRecoverability;
  markUnrecoverable?(
    run: DurableRunRecord,
    reason: string,
    context?: DurableWorkflowFinalizationContext,
  ): Promise<void> | void;
}

export interface DurableWorkflowExecutorRegistry {
  isWorkflowReadyToClaim?(run: DurableRunRecord): Promise<boolean>;
  executeWorkflow(run: DurableRunRecord, context?: DurableWorkflowExecutionContext): Promise<void>;
  isWorkflowRecoverable(run: DurableRunRecord): Promise<DurableWorkflowRecoverability>;
  markWorkflowUnrecoverable(
    run: DurableRunRecord,
    reason: string,
    context?: DurableWorkflowFinalizationContext,
  ): Promise<void>;
}

export type DurableWorkflowCompletionHost = Pick<
  DurableExecutionHost,
  "storage" | "publishRealtime" | "recordDurableTimelineEvent" | "recordImprovementDurableRunCompletion"
>;

type DurableMemoryMaintenanceWorkflowHost = DurableWorkflowCompletionHost &
  Pick<DurableExecutionHost, "memoryLifecycleService">;

export type DurableChatTurnWorkflowHost = chatTurnDispatchService.ChatTurnDispatchHost &
  Pick<
    DurableExecutionHost,
    | "storage"
    | "durableRunService"
    | "prepareAgentChatTurn"
    | "revalidateChatRoutedContextSnapshot"
    | "registerActiveChatTurnStream"
    | "persistChatStreamChunk"
    | "enqueueAutonomousChannelDelivery"
    | "cleanupSilentHeartbeatTurn"
    | "notifyHeartbeatAttention"
    | "reconcileAutonomousChatPostCommit"
    | "reconcileGeneralChatPostCommit"
  > & {
    captureNaturalChatMemoryIntent?: MemoryLifecycleService["captureNaturalChatMemoryIntent"];
    runInChatApprovalScope?<T>(run: DurableRunRecord, work: () => Promise<T>): Promise<T>;
    runAutomaticHeartbeat?<T>(sessionId: string, work: () => Promise<T>): Promise<T>;
    resolveRemoteWorkerChatExecution?(
      run: DurableRunRecord,
      prepared: PreparedAgentChatTurn,
    ): Promise<import("./remote-worker-chat-execution-service.js").RemoteWorkerChatExecution | undefined>;
  };

export type DurableChatPostCommitEffectWorkflowPort = DurableWorkflowCompletionHost &
  Pick<DurableExecutionHost, "storage" | "executeGeneralChatPostCommitDurableEffect">;

type DurableProactiveTickWorkflowHost = Pick<
  DurableExecutionHost,
  "chatProactiveService" | "gatewaySql" | "isFeatureEnabled" | "listChatSessionProactiveRuns" | "publishRealtime"
>;

type DurableApprovalWaitWorkflowHost = DurableWorkflowCompletionHost & Pick<DurableExecutionHost, "storage">;

type DurableConnectorDeliveryWorkflowHost = DurableWorkflowCompletionHost &
  Pick<
    DurableExecutionHost,
    | "requireConnectorRecord"
    | "commsSend"
    | "commsReply"
    | "commsReact"
    | "commsUnsend"
    | "commsTyping"
    | "commsActivity"
    | "isFeatureEnabled"
    | "invokeMcpTool"
    | "approvalRemoteTokenSecrets"
    | "publishRealtime"
    | "resolveDurableRunHookWorkspaceId"
    | "onConnectorDeliveryCompleted"
  >;

type DurableHookDeliveryWorkflowHost = DurableWorkflowCompletionHost &
  Pick<DurableExecutionHost, "hooksService" | "durableRunService" | "computeDurableRetryDelayMs">;

type DurableOrchestrationWorkflowHost = DurableWorkflowCompletionHost &
  Pick<DurableExecutionHost, "executeDurableOrchestrationRun" | "durableRunService">;

type DurableExternalSideEffectReplayWorkflowHost = DurableWorkflowCompletionHost & {
  storage: Pick<Storage, "durableRuns" | "externalSideEffectRuns">;
  buildExternalSideEffectReplayJob?(
    run: ExternalSideEffectRunRecord,
    payload: ExternalSideEffectReplayWorkflowPayload,
  ): Promise<IdempotentExternalSideEffectRunInput<Record<string, unknown>> | undefined>;
};

type DurableCuratorTickWorkflowHost = DurableWorkflowCompletionHost & {
  curatorService: Pick<CuratorService, "executeDurableCuratorTickRun">;
};

export interface DurableWorkflowExecutorHosts {
  learningReview?: DurableWorkflowCompletionHost & {
    backgroundLearningQueue: Pick<BackgroundLearningQueueService, "process" | "isReadyToClaim" | "releaseForRetry">;
  };
  memoryMaintenance: DurableMemoryMaintenanceWorkflowHost;
  chatTurn: DurableChatTurnWorkflowHost;
  chatPostCommitEffect: DurableWorkflowExecutor;
  proactiveTick: DurableProactiveTickWorkflowHost;
  approvalWait: DurableApprovalWaitWorkflowHost;
  connectorDelivery: DurableConnectorDeliveryWorkflowHost;
  hookDelivery: DurableHookDeliveryWorkflowHost;
  orchestration: DurableOrchestrationWorkflowHost;
  externalSideEffectReplay: DurableExternalSideEffectReplayWorkflowHost;
  curatorTick: DurableCuratorTickWorkflowHost;
}

function buildConnectorDeliveryRealtimeLinks(input: {
  runId: string;
  connectorId: string;
  payload?: Record<string, unknown>;
}): NonNullable<RealtimeEvent["links"]> {
  const payload = input.payload ?? {};
  const nestedPayload =
    payload.payload && typeof payload.payload === "object" && !Array.isArray(payload.payload)
      ? (payload.payload as Record<string, unknown>)
      : {};
  const readString = (key: keyof NonNullable<RealtimeEvent["links"]>) => {
    const value = nestedPayload[key] ?? payload[key];
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
  };
  const sessionId = readString("sessionId");
  const turnId = readString("turnId");
  const proactiveRunId = readString("proactiveRunId");
  const approvalId = readString("approvalId") ?? readOptionalString(payload.correlationId);
  const taskId = readString("taskId");
  const workspaceId = readString("workspaceId");
  const messageId = readString("messageId");
  return {
    runId: input.runId,
    connectorId: input.connectorId,
    ...(sessionId ? { sessionId } : {}),
    ...(turnId ? { turnId } : {}),
    ...(proactiveRunId ? { proactiveRunId } : {}),
    ...(approvalId ? { approvalId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(messageId ? { messageId } : {}),
  };
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

async function isAutonomyKillSwitchEnabled(host: {
  isFeatureEnabled?(feature: string): Promise<boolean>;
}): Promise<boolean> {
  return (await host.isFeatureEnabled?.("autonomyV1Disabled")) === true;
}

function isAutonomousDurableRun(run: DurableRunRecord): boolean {
  if (run.workflowKey === "proactive.tick" || isGoalStepRun(run)) {
    return true;
  }
  const metadata = run.metadata as Record<string, unknown> | undefined;
  const autonomous = metadata?.autonomous;
  return (
    autonomous === true ||
    (typeof autonomous === "object" && autonomous !== null) ||
    metadata?.deliveryKind === "autonomous.assistant_message"
  );
}

/**
 * A connector delivery is GoatCitadel's own, so it keeps working while Messaging is switched off, only when the Gateway
 * enqueued it as an approval prompt to the operator, or as an autonomous chat reply it marked as own at enqueue time
 * (P2-R19: an operator-made schedule or a commitment follow-up to the session's bound channel). Anything else,
 * including a `schedule.manage` schedule's reply, stays subject to the switch.
 */
export function readConnectorDeliveryOwnership(run: Pick<DurableRunRecord, "metadata">): OwnDeliveryOption | undefined {
  const metadata = run.metadata as Record<string, unknown> | undefined;
  const own =
    metadata?.deliveryKind === "approval.remote_token" ||
    (metadata?.deliveryKind === "autonomous.assistant_message" && metadata.ownDelivery === true);
  return own ? OWN_DELIVERY : undefined;
}

async function assertAutonomousDurableRunAllowed(
  host: { isFeatureEnabled?(feature: string): Promise<boolean> },
  run: DurableRunRecord,
): Promise<void> {
  if (!isAutonomousDurableRun(run) || !(await isAutonomyKillSwitchEnabled(host))) {
    return;
  }
  const error = new Error(
    `Autonomous durable workflow ${run.workflowKey} (${run.runId}) is blocked while the autonomy kill switch is engaged (autonomyV1Disabled).`,
  );
  error.name = "AutonomousDurableRunDisabledError";
  throw error;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim().length > 0);
}

function buildDurableRealtimeOptions(input: {
  runId: string;
  approvalId?: string;
  connectorId?: string;
  proactiveRunId?: string;
  sessionId?: string;
  taskId?: string;
}): Pick<RealtimeEvent, "eventClass" | "eventAuthority" | "links"> {
  return {
    eventClass: "domain_fact",
    eventAuthority: "retained_stream",
    links: {
      runId: input.runId,
      approvalId: input.approvalId,
      connectorId: input.connectorId,
      proactiveRunId: input.proactiveRunId,
      sessionId: input.sessionId,
      taskId: input.taskId,
    },
  };
}

// ---------- Pure payload parsers ----------

export type DurableChatTurnPayload = DurableChatTurnExecutionPayload & {
  routedContextSnapshotId?: string;
  routedContextSnapshotHash?: string;
};

interface ExactSystemHeartbeatExecutionIdentity {
  occurrenceId: string;
  claimSha256: string;
}

interface ExactSystemHeartbeatExecutionDecision {
  rawOutput: string;
  decision: ExactHeartbeatDecision;
  receipt: HeartbeatDecisionReceipt;
}

function readExactSystemHeartbeatExecutionIdentity(
  run: DurableRunRecord,
  payload: DurableChatTurnPayload,
): ExactSystemHeartbeatExecutionIdentity | undefined {
  const heartbeatPayload = payload as DurableChatTurnPayload & {
    heartbeatOccurrenceId?: unknown;
    heartbeatClaimSha256?: unknown;
    heartbeatEvaluatedPolicySha256?: unknown;
    heartbeatFrozenObjectiveSha256?: unknown;
  };
  const fields = [
    heartbeatPayload.heartbeatOccurrenceId,
    heartbeatPayload.heartbeatClaimSha256,
    heartbeatPayload.heartbeatEvaluatedPolicySha256,
    heartbeatPayload.heartbeatFrozenObjectiveSha256,
  ];
  if (fields.every((value) => value === undefined)) {
    if (
      run.metadata?.[HEARTBEAT_DECISION_RECEIPT_METADATA_KEY] !== undefined ||
      run.metadata?.[HEARTBEAT_DECISION_RAW_OUTPUT_METADATA_KEY] !== undefined
    ) {
      throw new Error(`Non-heartbeat Chat run ${run.runId} contains heartbeat decision evidence.`);
    }
    return undefined;
  }
  const autonomous = run.metadata?.autonomous;
  if (
    typeof heartbeatPayload.heartbeatOccurrenceId !== "string" ||
    !heartbeatPayload.heartbeatOccurrenceId.trim() ||
    typeof heartbeatPayload.heartbeatClaimSha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(heartbeatPayload.heartbeatClaimSha256) ||
    typeof heartbeatPayload.heartbeatEvaluatedPolicySha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(heartbeatPayload.heartbeatEvaluatedPolicySha256) ||
    typeof heartbeatPayload.heartbeatFrozenObjectiveSha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(heartbeatPayload.heartbeatFrozenObjectiveSha256) ||
    payload.requestActor.actorKind !== "system" ||
    payload.requestActor.actorId !== "system-heartbeat" ||
    !autonomous ||
    typeof autonomous !== "object" ||
    Array.isArray(autonomous) ||
    (autonomous as Record<string, unknown>).kind !== "heartbeat" ||
    (autonomous as Record<string, unknown>).systemActorId !== "system-heartbeat"
  ) {
    throw new Error(`Durable Chat run ${run.runId} has malformed system-heartbeat execution identity.`);
  }
  return {
    occurrenceId: heartbeatPayload.heartbeatOccurrenceId,
    claimSha256: heartbeatPayload.heartbeatClaimSha256,
  };
}

function readExactSystemHeartbeatExecutionDecision(
  run: DurableRunRecord,
  identity: ExactSystemHeartbeatExecutionIdentity,
): ExactSystemHeartbeatExecutionDecision | undefined {
  const rawOutput = run.metadata?.[HEARTBEAT_DECISION_RAW_OUTPUT_METADATA_KEY];
  const observedReceipt = run.metadata?.[HEARTBEAT_DECISION_RECEIPT_METADATA_KEY];
  if (rawOutput === undefined && observedReceipt === undefined) return undefined;
  if (typeof rawOutput !== "string" || observedReceipt === undefined) {
    throw new Error(`System heartbeat ${run.runId} has incomplete decision evidence.`);
  }
  const expected = buildHeartbeatDecisionReceipt({
    occurrenceId: identity.occurrenceId,
    claimSha256: identity.claimSha256,
    rawOutput,
  });
  if (canonicalJsonString(observedReceipt) !== canonicalJsonString(expected.receipt)) {
    throw new Error(`System heartbeat ${run.runId} decision receipt drifted from its raw output.`);
  }
  return { rawOutput, ...expected };
}

export function parseDurableChatTurnPayload(run: DurableRunRecord): DurableChatTurnPayload | undefined {
  const authority = readDurableChatTurnExecutionPayloadAuthority({
    workflowKey: run.workflowKey,
    durableRunId: run.runId,
    payload: run.payload,
  });
  if (!authority) return undefined;
  const parsed = authority as unknown as DurableChatTurnPayload;
  try {
    readExactSystemHeartbeatExecutionIdentity(run, parsed);
  } catch {
    return undefined;
  }
  return parsed;
}

/**
 * Legacy v1 Chat runs predate immutable session-incarnation admission. They
 * are detected explicitly so recovery can terminalize/manual-reconcile them;
 * they are never upgraded by looking up the session's current incarnation.
 */
export function isLegacyUnadmittedDurableChatTurnPayload(run: DurableRunRecord): boolean {
  const payload = run.payload as { version?: unknown } | undefined;
  return payload?.version === "chat.turn.execute.v1";
}

export function parseGeneralChatPostCommitEffectWorkflowPayload(
  run: DurableRunRecord,
): GeneralChatPostCommitEffectWorkflowPayload | undefined {
  const payload = run.payload as Partial<GeneralChatPostCommitEffectWorkflowPayload> | undefined;
  if (
    !payload ||
    Object.keys(payload as Record<string, unknown>)
      .sort()
      .join(",") !==
      "childAdmission,effect,input,parentRunId,postCommitEligibility,postCommitGenerationId,traceStatus,version" ||
    payload.version !== "chat.post_commit.effect.v2" ||
    typeof payload.parentRunId !== "string" ||
    !payload.parentRunId.trim() ||
    typeof payload.postCommitGenerationId !== "string" ||
    !payload.postCommitGenerationId.trim() ||
    typeof payload.traceStatus !== "string" ||
    !payload.input ||
    typeof payload.input !== "object" ||
    !isGeneralChatPostCommitDurableEffectInput(payload.input) ||
    payload.effect !== payload.input.effect ||
    !isPostCommitChildAdmissionIdentity(payload.childAdmission) ||
    !isPostCommitEligibility(payload.postCommitEligibility)
  ) {
    return undefined;
  }
  return payload as GeneralChatPostCommitEffectWorkflowPayload;
}

function isGeneralChatPostCommitDurableEffectInput(
  input: Record<string, unknown>,
): input is GeneralChatPostCommitDurableEffectInput {
  if (
    !readRequiredString(input.sessionId) ||
    !readRequiredString(input.workspaceId) ||
    !readRequiredString(input.turnId)
  ) {
    return false;
  }
  if (input.effect === "memory_maintenance") {
    return (
      Object.keys(input).sort().join(",") === "delegatedChild,effect,sessionId,turnId,workspaceId" &&
      typeof input.delegatedChild === "boolean"
    );
  }
  if (
    (input.effect !== "commitments" && input.effect !== "background_review") ||
    typeof input.autonomous !== "boolean"
  ) {
    return false;
  }
  if (input.effect === "commitments") {
    return Object.keys(input).sort().join(",") === "autonomous,effect,sessionId,turnId,workspaceId";
  }
  return (
    Object.keys(input).sort().join(",") === "autonomous,delegatedChild,effect,sessionId,turnId,workspaceId" &&
    typeof input.delegatedChild === "boolean"
  );
}

function isPostCommitChildAdmissionIdentity(value: unknown): value is PostCommitChildAdmissionIdentity {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const admission = value as Partial<PostCommitChildAdmissionIdentity>;
  return (
    Object.keys(value as Record<string, unknown>)
      .sort()
      .join(",") ===
      "actorId,actorKind,admissionId,aggregateRevision,controllerGeneration,materialSha256,operation,sessionId,sessionIncarnationId,workspaceId" &&
    Boolean(readRequiredString(admission.admissionId)) &&
    Boolean(readRequiredString(admission.sessionIncarnationId)) &&
    Boolean(readRequiredString(admission.workspaceId)) &&
    Boolean(readRequiredString(admission.sessionId)) &&
    Number.isSafeInteger(admission.aggregateRevision) &&
    Number(admission.aggregateRevision) > 0 &&
    Number.isSafeInteger(admission.controllerGeneration) &&
    Number(admission.controllerGeneration) > 0 &&
    (admission.actorKind === "operator" ||
      admission.actorKind === "external_companion" ||
      admission.actorKind === "system") &&
    Boolean(readRequiredString(admission.actorId)) &&
    admission.operation === "chat_post_commit_child" &&
    typeof admission.materialSha256 === "string" &&
    /^[a-f0-9]{64}$/u.test(admission.materialSha256)
  );
}

function isPostCommitEligibility(value: unknown): value is PostCommitEligibility {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const eligibility = value as Partial<PostCommitEligibility>;
  return (
    Object.keys(value as Record<string, unknown>)
      .sort()
      .join(",") === "autonomyEnabledAtParentSettlement,evalIntegrityTurn,humanSession,version" &&
    eligibility.version === 1 &&
    typeof eligibility.autonomyEnabledAtParentSettlement === "boolean" &&
    typeof eligibility.evalIntegrityTurn === "boolean" &&
    typeof eligibility.humanSession === "boolean"
  );
}

function readRequiredString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function buildDurableChatTurnResumeContent(
  baseContent: string,
  responses?: DurableChatTurnUserInputResumeRecord[],
): string {
  const normalizedBase = baseContent.trim();
  // Secure setup is a server outcome, not part of the operator's answer.
  // Appending its receipt here breaks short clarification answers such as ZIPs.
  const operatorResponses = responses?.filter((response) => response.runtimeConfigurationReceipt === undefined);
  if (!operatorResponses || operatorResponses.length === 0) {
    return normalizedBase;
  }
  const entries = operatorResponses.map((response, index) => formatDurableChatTurnResumeEntry(response, index + 1));
  return `${normalizedBase}\n\nResume context from answered blocking prompts:\n${entries.join("\n\n")}`;
}

function injectDurableChatRuntimeConfigurationContext(
  prepared: PreparedAgentChatTurn,
  responses?: DurableChatTurnUserInputResumeRecord[],
): void {
  const receipts = responses?.flatMap((response) =>
    response.runtimeConfigurationReceipt ? [response.runtimeConfigurationReceipt] : [],
  );
  if (!receipts?.length) {
    return;
  }
  const insertionIndex = prepared.history.findIndex((message) => message.role !== "system");
  prepared.history.splice(insertionIndex < 0 ? prepared.history.length : insertionIndex, 0, {
    role: "system",
    content: [
      "Runtime configuration verification (server-recorded).",
      "The Gateway completed secure setup and live verification for these targets before resuming this turn:",
      ...receipts.map((receipt) => `${receipt.targetId} (${receipt.provider})`),
      "Credentials remain in the OS keychain. Continue the original user request with available tools.",
      "Existing tool policy and approval requirements still apply.",
    ].join("\n"),
  });
}

export function parseApprovalWaitWorkflowPayload(run: DurableRunRecord): ApprovalWaitWorkflowPayload | undefined {
  const payload = run.payload as Partial<ApprovalWaitWorkflowPayload> | undefined;
  if (!payload || payload.version !== "approval.wait.v1") {
    return undefined;
  }
  if (
    typeof payload.approvalId !== "string" ||
    typeof payload.approvalKind !== "string" ||
    typeof payload.createdAt !== "string"
  ) {
    return undefined;
  }
  return payload as ApprovalWaitWorkflowPayload;
}

export function parseProactiveTickWorkflowPayload(run: DurableRunRecord): ProactiveTickWorkflowPayload | undefined {
  const payload = run.payload as Partial<ProactiveTickWorkflowPayload> | undefined;
  if (!payload || payload.version !== "proactive.tick.v1") {
    return undefined;
  }
  if (
    typeof payload.sessionId !== "string" ||
    typeof payload.proactiveRunId !== "string" ||
    typeof payload.originSurface !== "string" ||
    typeof payload.triggerSource !== "string" ||
    typeof payload.requestedAt !== "string" ||
    !payload.policySnapshot ||
    typeof payload.policySnapshot !== "object"
  ) {
    return undefined;
  }
  return payload as ProactiveTickWorkflowPayload;
}

export function parseCuratorTickWorkflowPayload(run: DurableRunRecord): CuratorTickWorkflowPayload | undefined {
  const payload = run.payload as Partial<CuratorTickWorkflowPayload> | undefined;
  if (!payload || payload.version !== "curator.tick.v1") {
    return undefined;
  }
  if (typeof payload.runId !== "string" || payload.runId.length === 0) {
    return undefined;
  }
  if (payload.triggerMode !== "scheduled" && payload.triggerMode !== "manual") {
    return undefined;
  }
  if (typeof payload.cycleDays !== "number") {
    return undefined;
  }
  if (typeof payload.requestedAt !== "string") {
    return undefined;
  }
  return payload as CuratorTickWorkflowPayload;
}

export function parseConnectorDeliveryWorkflowPayload(
  run: DurableRunRecord,
): ConnectorDeliveryWorkflowPayload | undefined {
  const payload = run.payload as Partial<ConnectorDeliveryWorkflowPayload> | undefined;
  if (!payload || payload.version !== "connector.delivery.v1") {
    return undefined;
  }
  if (typeof payload.connectorId !== "string" || typeof payload.action !== "string") {
    return undefined;
  }
  if (payload.payload !== undefined && (typeof payload.payload !== "object" || Array.isArray(payload.payload))) {
    return undefined;
  }
  if (payload.approvalAction !== undefined) {
    const approvalAction = payload.approvalAction;
    if (
      !approvalAction ||
      typeof approvalAction !== "object" ||
      typeof approvalAction.tokenId !== "string" ||
      !approvalAction.tokenId.trim() ||
      typeof approvalAction.expiresAt !== "string" ||
      !Number.isFinite(Date.parse(approvalAction.expiresAt))
    ) {
      return undefined;
    }
  }
  return payload as ConnectorDeliveryWorkflowPayload;
}

export function parseHookDeliveryWorkflowPayload(run: DurableRunRecord): HookDeliveryWorkflowPayload | undefined {
  const payload = run.payload as Partial<HookDeliveryWorkflowPayload> | undefined;
  if (!payload || payload.version !== "hook.delivery.v1") {
    return undefined;
  }
  if (
    typeof payload.hookRunId !== "string" ||
    typeof payload.hookId !== "string" ||
    typeof payload.workspaceId !== "string" ||
    typeof payload.trigger !== "string" ||
    typeof payload.entityType !== "string" ||
    typeof payload.entityId !== "string"
  ) {
    return undefined;
  }
  return payload as HookDeliveryWorkflowPayload;
}

export function parseOrchestrationWorkflowPayload(run: DurableRunRecord): OrchestrationPlanWorkflowPayload | undefined {
  return parseOrchestrationLifecycleWorkflowPayload(run);
}

export function parseExternalSideEffectReplayWorkflowPayload(
  run: DurableRunRecord,
): ExternalSideEffectReplayWorkflowPayload | undefined {
  const payload = run.payload as Partial<ExternalSideEffectReplayWorkflowPayload> | undefined;
  if (!payload || payload.version !== "external_side_effect.replay.v1") {
    return undefined;
  }
  if (
    typeof payload.workspaceId !== "string" ||
    typeof payload.requestedBy !== "string" ||
    typeof payload.requestedAt !== "string"
  ) {
    return undefined;
  }
  if (payload.runIds !== undefined && !isStringArray(payload.runIds)) {
    return undefined;
  }
  if (payload.connectionId !== undefined && typeof payload.connectionId !== "string") {
    return undefined;
  }
  if (payload.limit !== undefined && (!Number.isInteger(payload.limit) || payload.limit <= 0)) {
    return undefined;
  }
  if (
    payload.staleClaimedNotSentAfterMs !== undefined &&
    (!Number.isInteger(payload.staleClaimedNotSentAfterMs) || payload.staleClaimedNotSentAfterMs < 0)
  ) {
    return undefined;
  }
  return payload as ExternalSideEffectReplayWorkflowPayload;
}

export function createDurableWorkflowExecutorRegistry(
  executors: Record<string, DurableWorkflowExecutor>,
): DurableWorkflowExecutorRegistry {
  const getExecutor = (run: DurableRunRecord): DurableWorkflowExecutor | undefined => executors[run.workflowKey];

  return {
    async isWorkflowReadyToClaim(run: DurableRunRecord): Promise<boolean> {
      return (await getExecutor(run)?.isReadyToClaim?.(run)) ?? true;
    },
    async executeWorkflow(run: DurableRunRecord, context?: DurableWorkflowExecutionContext): Promise<void> {
      const executor = getExecutor(run);
      if (!executor) {
        throw new Error(`Unsupported durable workflow: ${run.workflowKey}`);
      }
      await executor.execute(run, context);
    },

    async isWorkflowRecoverable(run: DurableRunRecord): Promise<DurableWorkflowRecoverability> {
      const executor = getExecutor(run);
      if (!executor) {
        return { recoverable: false, reason: `Unsupported durable workflow: ${run.workflowKey}` };
      }
      return (await executor.isRecoverable?.(run)) ?? { recoverable: true };
    },

    async markWorkflowUnrecoverable(
      run: DurableRunRecord,
      reason: string,
      context?: DurableWorkflowFinalizationContext,
    ): Promise<void> {
      const executor = getExecutor(run);
      if (!executor) {
        return;
      }
      await executor.markUnrecoverable?.(run, reason, context);
    },
  };
}

export function createDeferredDurableWorkflowExecutorRegistry(
  resolveRegistry: () => DurableWorkflowExecutorRegistry,
): DurableWorkflowExecutorRegistry {
  return {
    isWorkflowReadyToClaim: async (run) => (await resolveRegistry().isWorkflowReadyToClaim?.(run)) ?? true,
    executeWorkflow: (run, context) => resolveRegistry().executeWorkflow(run, context),
    isWorkflowRecoverable: (run) => resolveRegistry().isWorkflowRecoverable(run),
    markWorkflowUnrecoverable: (run, reason, context) =>
      resolveRegistry().markWorkflowUnrecoverable(run, reason, context),
  };
}

export function buildDurableWorkflowExecutors(
  hosts: DurableWorkflowExecutorHosts,
): Record<string, DurableWorkflowExecutor> {
  const learningReview = hosts.learningReview;
  return {
    ...(learningReview
      ? {
          "learning.review": createDurableLearningReviewWorkflowExecutor({
            queue: learningReview.backgroundLearningQueue,
            complete: (run, result) => completeDurableWorkflowRun(learningReview, run, result),
            assertActive: throwIfDurableWorkflowAborted,
          }),
        }
      : {}),
    "memory.maintenance": {
      execute: async (run, context) => {
        throwIfDurableWorkflowAborted(context);
        await completeDurableWorkflowRun(
          hosts.memoryMaintenance,
          run,
          await hosts.memoryMaintenance.memoryLifecycleService.executeMaintenanceDurableRun(run, context),
        );
      },
      isRecoverable: (run) =>
        hosts.memoryMaintenance.memoryLifecycleService.parseMaintenanceWorkflowPayload(run)
          ? { recoverable: true }
          : { recoverable: false, reason: "Durable memory maintenance payload is invalid or incomplete." },
      markUnrecoverable: async (run, reason, context) => {
        throwIfDurableWorkflowAborted(context);
        await hosts.memoryMaintenance.memoryLifecycleService.syncMaintenanceFromDurableRun(run);
        publishUnrecoverableProjectionSafely(hosts.memoryMaintenance, run, reason, { runId: run.runId }, context);
      },
    },
    "chat.turn.execute": {
      execute: (run, context) => executeDurableChatTurnRun(hosts.chatTurn, run, context),
      isRecoverable: (run) => isDurableChatTurnRecoverable(hosts.chatTurn, run),
      markUnrecoverable: (run, reason, context) =>
        markDurableChatTurnUnrecoverable(hosts.chatTurn, run, reason, context),
    },
    "chat.post_commit.effect": hosts.chatPostCommitEffect,
    "proactive.tick": {
      execute: async (run, context) => {
        await assertAutonomousDurableRunAllowed(hosts.proactiveTick, run);
        return hosts.proactiveTick.chatProactiveService.executeDurableProactiveTickRun(run, context);
      },
      isRecoverable: (run) =>
        parseProactiveTickWorkflowPayload(run)
          ? { recoverable: true }
          : { recoverable: false, reason: "Durable proactive tick payload is invalid or incomplete." },
      markUnrecoverable: (run, reason, context) =>
        markDurableProactiveTickUnrecoverable(hosts.proactiveTick, run, reason, context),
    },
    "curator.tick": {
      execute: async (run, context) => {
        await hosts.curatorTick.curatorService.executeDurableCuratorTickRun(run, context);
        await completeDurableWorkflowRun(hosts.curatorTick, run, {
          workflow: "curator.tick",
          status: "completed",
          completedAt: new Date().toISOString(),
        });
      },
      isRecoverable: (run) =>
        parseCuratorTickWorkflowPayload(run)
          ? { recoverable: true }
          : { recoverable: false, reason: "Durable curator tick payload is invalid or incomplete." },
      markUnrecoverable: async (run, reason, context) => {
        throwIfDurableWorkflowAborted(context);
        publishUnrecoverableProjectionSafely(hosts.curatorTick, run, reason, { runId: run.runId }, context);
      },
    },
    "approval.wait": {
      execute: (run, context) => executeDurableApprovalWaitRun(hosts.approvalWait, run, context),
      isRecoverable: (run) =>
        parseApprovalWaitWorkflowPayload(run)
          ? { recoverable: true }
          : { recoverable: false, reason: "Durable approval wait payload is invalid or incomplete." },
      markUnrecoverable: async (run, reason, context) => {
        throwIfDurableWorkflowAborted(context);
        publishUnrecoverableProjectionSafely(
          hosts.approvalWait,
          run,
          reason,
          {
            runId: run.runId,
            approvalId: parseApprovalWaitWorkflowPayload(run)?.approvalId,
          },
          context,
        );
      },
    },
    "connector.delivery": {
      execute: (run, context) => executeDurableConnectorDeliveryRun(hosts.connectorDelivery, run, context),
      isRecoverable: (run) => isDurableConnectorDeliveryRecoverable(hosts.connectorDelivery, run),
      markUnrecoverable: (run, reason, context) =>
        markDurableConnectorDeliveryUnrecoverable(hosts.connectorDelivery, run, reason, context),
    },
    "hook.delivery": {
      execute: (run, context) => executeDurableHookDeliveryRun(hosts.hookDelivery, run, context),
      isRecoverable: (run) =>
        parseHookDeliveryWorkflowPayload(run)
          ? { recoverable: true }
          : { recoverable: false, reason: "Durable hook delivery payload is invalid or incomplete." },
      markUnrecoverable: (run, reason, context) =>
        markDurableHookDeliveryUnrecoverable(hosts.hookDelivery, run, reason, context),
    },
    "external_side_effect.replay": {
      execute: (run, context) =>
        executeDurableExternalSideEffectReplayRun(hosts.externalSideEffectReplay, run, context),
      isRecoverable: (run) =>
        parseExternalSideEffectReplayWorkflowPayload(run)
          ? { recoverable: true }
          : { recoverable: false, reason: "Durable external side-effect replay payload is invalid or incomplete." },
      markUnrecoverable: async (run, reason, context) => {
        throwIfDurableWorkflowAborted(context);
        publishUnrecoverableProjectionSafely(
          hosts.externalSideEffectReplay,
          run,
          reason,
          { runId: run.runId },
          context,
        );
      },
    },
    "orchestration.plan.execute": {
      execute: async (run, context) => {
        const result = await hosts.orchestration.executeDurableOrchestrationRun(run, context);
        if (result.outcome === "failed") {
          await failDurableWorkflowRun(hosts.orchestration, run, result.checkpointState);
          return;
        }
        if (result.outcome === "paused" || result.outcome === "cancelled") {
          return;
        }
        await completeDurableWorkflowRun(hosts.orchestration, run, result.checkpointState);
      },
      isRecoverable: (run) =>
        parseOrchestrationWorkflowPayload(run)
          ? { recoverable: true }
          : { recoverable: false, reason: "Durable orchestration payload is invalid or incomplete." },
      markUnrecoverable: async (run, reason, context) => {
        throwIfDurableWorkflowAborted(context);
        publishUnrecoverableProjectionSafely(hosts.orchestration, run, reason, { runId: run.runId }, context);
      },
    },
  };
}

function buildDurableWorkflowExecutorsFromExecutionHost(
  host: DurableExecutionHost,
): Record<string, DurableWorkflowExecutor> {
  return buildDurableWorkflowExecutors({
    memoryMaintenance: host,
    chatTurn: host,
    chatPostCommitEffect: createDurableChatPostCommitEffectWorkflowExecutor(host),
    proactiveTick: host,
    approvalWait: host,
    connectorDelivery: host,
    hookDelivery: host,
    orchestration: host,
    externalSideEffectReplay: host,
    curatorTick: {
      storage: host.storage,
      recordDurableTimelineEvent: (runId, eventType, payload) =>
        host.recordDurableTimelineEvent(runId, eventType, payload),
      recordImprovementDurableRunCompletion: async (run, checkpointState) => {
        await host.recordImprovementDurableRunCompletion?.(run, checkpointState);
      },
      curatorService: {
        executeDurableCuratorTickRun: async () => {
          throw new Error("curator.tick not supported in this execution context");
        },
      },
      publishRealtime: async () => undefined,
    },
  });
}

// ---------- Workflow execution helpers ----------

export async function completeDurableWorkflowRun(
  host: DurableWorkflowCompletionHost,
  run: DurableRunRecord,
  checkpointState: Record<string, unknown>,
): Promise<DurableRunRecord | undefined> {
  const now = new Date().toISOString();
  const safeCheckpointState = redactStructuredSecrets(checkpointState).value;
  let completed: DurableRunRecord | undefined;
  await runDurableCompletionTransaction(host, async () => {
    const current = await lockExpectedFreshExecutionLease(host, run);
    if (!current) {
      return;
    }
    completed = await host.storage.durableRuns.updateRun({
      runId: run.runId,
      status: "completed",
      updatedAt: now,
      finishedAt: now,
      clearLease: true,
      clearLastError: true,
      expectedVersion: current.version,
    });
    await host.storage.durableRuns.createCheckpoint({
      runId: run.runId,
      checkpointKind: "run_completed",
      state: safeCheckpointState,
      createdAt: now,
    });
    await host.recordDurableTimelineEvent(run.runId, "run_completed", safeCheckpointState);
  });
  if (!completed) {
    return undefined;
  }
  publishDurableWorkflowProjectionSafely(host, run.runId, {
    type: "durable_run_completed",
    runId: run.runId,
    checkpoint: safeCheckpointState,
  });
  try {
    await host.recordImprovementDurableRunCompletion?.(completed, safeCheckpointState);
  } catch {
    // Improvement analytics are downstream of the canonical terminal commit.
    return completed;
  }
  return completed;
}

export async function failDurableWorkflowRun(
  host: DurableWorkflowCompletionHost,
  run: DurableRunRecord,
  checkpointState: Record<string, unknown>,
): Promise<void> {
  const now = new Date().toISOString();
  const safeCheckpointState = redactStructuredSecrets(checkpointState).value;
  const lastError =
    typeof safeCheckpointState.error === "string"
      ? safeCheckpointState.error
      : typeof safeCheckpointState.lastError === "string"
        ? safeCheckpointState.lastError
        : "Durable workflow failed.";
  let failed = false;
  await runDurableCompletionTransaction(host, async () => {
    const current = await lockExpectedFreshExecutionLease(host, run);
    if (!current) {
      return;
    }
    await host.storage.durableRuns.updateRun({
      runId: run.runId,
      status: "failed",
      updatedAt: now,
      finishedAt: now,
      clearLease: true,
      lastError,
      expectedVersion: current.version,
    });
    await host.storage.durableRuns.createCheckpoint({
      runId: run.runId,
      checkpointKind: "run_failed",
      state: safeCheckpointState,
      createdAt: now,
    });
    await host.recordDurableTimelineEvent(run.runId, "run_failed", safeCheckpointState);
    failed = true;
  });
  if (!failed) {
    return;
  }
  publishDurableWorkflowProjectionSafely(host, run.runId, {
    type: "durable_run_failed",
    runId: run.runId,
    checkpoint: safeCheckpointState,
    error: lastError,
  });
}

export async function lockExpectedFreshExecutionLease(
  host: DurableWorkflowCompletionHost,
  claimed: DurableRunRecord,
): Promise<DurableRunRecord | undefined> {
  const expectedLeaseOwnerId = claimed.leaseOwnerId?.trim();
  if (!expectedLeaseOwnerId) {
    return undefined;
  }
  const durableRuns = host.storage.durableRuns;
  const lockFreshActiveLeaseForUpdate = durableRuns.lockFreshActiveLeaseForUpdate;
  if (typeof lockFreshActiveLeaseForUpdate === "function") {
    return await lockFreshActiveLeaseForUpdate.call(durableRuns, claimed.runId, expectedLeaseOwnerId);
  }
  if (process.env.NODE_ENV === "test") {
    const current = await durableRuns.getRun(claimed.runId);
    return current.status === "running" && current.leaseOwnerId === expectedLeaseOwnerId ? current : undefined;
  }
  throw new Error("Durable completion repository is missing the database-clock lease fence");
}

function publishDurableWorkflowProjectionSafely(
  host: Pick<DurableWorkflowCompletionHost, "publishRealtime">,
  runId: string,
  payload: Record<string, unknown>,
): void {
  void Promise.resolve(
    host.publishRealtime("system", "durable", payload, buildDurableRealtimeOptions({ runId })),
  ).catch((publishError) => {
    void publishError;
    // Retained realtime is downstream of the atomic terminal transition.
  });
}

export async function runDurableCompletionTransaction<T>(
  host: DurableWorkflowCompletionHost,
  callback: () => T | Promise<T>,
): Promise<Awaited<T>> {
  const transactionOwner = host.storage as {
    runImmediateTransaction?: <R>(work: () => R | Promise<R>) => Promise<Awaited<R>>;
  };
  if (transactionOwner.runImmediateTransaction) {
    return await transactionOwner.runImmediateTransaction(callback);
  }
  if (process.env.NODE_ENV === "test") {
    return await callback();
  }
  throw new Error("Durable completion host is missing immediate transaction ownership");
}

export async function executeDurableExternalSideEffectReplayRun(
  host: DurableExternalSideEffectReplayWorkflowHost,
  run: DurableRunRecord,
  context?: DurableWorkflowExecutionContext,
): Promise<void> {
  throwIfDurableWorkflowAborted(context);
  const payload = parseExternalSideEffectReplayWorkflowPayload(run);
  if (!payload) {
    throw new Error("Durable external side-effect replay payload is invalid or incomplete.");
  }
  const checkedAt = new Date().toISOString();
  const replayCollection = await collectExternalSideEffectReplayRuns(host, payload);
  const results = await runReplaySafeExternalSideEffectWorker<Record<string, unknown>>({
    runs: replayCollection.runs,
    checkedAt,
    limit: payload.limit,
    staleClaimedNotSentAfterMs: payload.staleClaimedNotSentAfterMs,
    buildJob: async (candidate) => host.buildExternalSideEffectReplayJob?.(candidate, payload),
  });
  const replayAuditResults = [...replayCollection.auditResults, ...results.map(mapExternalSideEffectReplayResult)];
  const checkpointState = {
    workflow: "external_side_effect.replay",
    version: payload.version,
    workspaceId: payload.workspaceId,
    requestedBy: payload.requestedBy,
    checkedAt,
    requestedRunIds: replayCollection.requestedRunIds,
    candidates: replayCollection.runs.length,
    found: replayCollection.runs.length,
    missing: replayCollection.missingRunIds.length,
    missingRunIds: replayCollection.missingRunIds,
    skippedRunIds: replayCollection.skippedRunIds,
    executed: replayAuditResults.filter((item) => item.status === "executed").length,
    replayed: replayAuditResults.filter((item) => item.status === "executed").length,
    blocked: replayAuditResults.filter((item) => item.status === "blocked").length,
    failed: replayAuditResults.filter((item) => item.status === "failed").length,
    reconciled: replayAuditResults.filter((item) => item.status === "reconciled").length,
    skipped: replayAuditResults.filter((item) => item.status === "skipped").length,
    replayAuditResults,
    results: replayAuditResults,
  };
  await completeDurableWorkflowRun(host, run, checkpointState);
}

type ExternalSideEffectReplayAuditResult = {
  runId: string;
  status: "not_found" | "skipped" | "blocked" | "failed" | "executed" | "reconciled";
  reason?: string;
  message?: string;
  replayOutcome?: string;
  replayAttempt?: string;
  resumeState?: string;
};

type ExternalSideEffectReplayRunCollection = {
  requestedRunIds: string[];
  runs: ExternalSideEffectRunRecord[];
  missingRunIds: string[];
  skippedRunIds: string[];
  auditResults: ExternalSideEffectReplayAuditResult[];
};

async function collectExternalSideEffectReplayRuns(
  host: DurableExternalSideEffectReplayWorkflowHost,
  payload: ExternalSideEffectReplayWorkflowPayload,
): Promise<ExternalSideEffectReplayRunCollection> {
  const limit = clampExternalSideEffectReplayLimit(payload.limit);
  const requestedRunIds = [...(payload.runIds ?? [])];
  const auditResults: ExternalSideEffectReplayAuditResult[] = [];
  const missingRunIds: string[] = [];
  const skippedRunIds: string[] = [];
  if (requestedRunIds.length > 0) {
    const uniqueRequestedRunIds: string[] = [];
    const seenRequestedRunIds = new Set<string>();
    for (const runId of requestedRunIds) {
      if (seenRequestedRunIds.has(runId)) {
        skippedRunIds.push(runId);
        auditResults.push({
          runId,
          status: "skipped",
          reason: "duplicate_requested_run",
          message: "Requested external side-effect run was already included in this replay workflow.",
        });
        continue;
      }
      seenRequestedRunIds.add(runId);
      uniqueRequestedRunIds.push(runId);
    }
    const scopedRuns: ExternalSideEffectRunRecord[] = [];
    for (const runId of uniqueRequestedRunIds) {
      const run = await readExternalSideEffectRunMaybe(host, runId);
      if (!run) {
        missingRunIds.push(runId);
        auditResults.push({
          runId,
          status: "not_found",
          reason: "requested_run_missing",
          message: "Requested external side-effect run was not found.",
        });
        continue;
      }
      if (
        run.workspaceId !== payload.workspaceId ||
        (payload.connectionId && run.connectionId !== payload.connectionId)
      ) {
        skippedRunIds.push(runId);
        auditResults.push({
          runId,
          status: "skipped",
          reason: "out_of_scope",
          message: "Requested external side-effect run did not match replay scope.",
        });
        continue;
      }
      scopedRuns.push(run);
    }
    const runs = scopedRuns.slice(0, limit);
    for (const skipped of scopedRuns.slice(limit)) {
      skippedRunIds.push(skipped.runId);
      auditResults.push({
        runId: skipped.runId,
        status: "skipped",
        reason: "limit_exceeded",
        message: "Requested external side-effect run was beyond the replay limit.",
      });
    }
    return { requestedRunIds, runs, missingRunIds, skippedRunIds, auditResults };
  }
  const runs = payload.connectionId
    ? await host.storage.externalSideEffectRuns.listByConnection(payload.connectionId, {
        workspaceId: payload.workspaceId,
        limit,
      })
    : await host.storage.externalSideEffectRuns.listByWorkspace(payload.workspaceId, limit);
  return {
    requestedRunIds,
    runs: runs
      .filter((item) => item.workspaceId === payload.workspaceId)
      .filter((item) => !payload.connectionId || item.connectionId === payload.connectionId)
      .slice(0, limit),
    missingRunIds,
    skippedRunIds,
    auditResults,
  };
}

function mapExternalSideEffectReplayResult(
  item: ExternalSideEffectReplayWorkerResult<Record<string, unknown>>,
): ExternalSideEffectReplayAuditResult {
  if (item.status === "skipped") {
    return {
      runId: item.run.runId,
      status: "skipped",
      reason: item.reason,
      message: item.message,
    };
  }
  if (item.status === "reconciled") {
    return {
      runId: item.run.runId,
      status: "reconciled",
      message: item.message,
      replayOutcome: item.run.replayOutcome,
      resumeState: item.run.resumeState,
    };
  }
  return {
    runId: item.run.runId,
    status: item.status,
    replayOutcome: item.result.claim.replayOutcome,
    replayAttempt: item.result.claim.replayAttempt,
    resumeState: item.result.claim.resumeState,
    ...(item.status === "blocked" ? { reason: item.result.blockedReason, message: item.result.message } : {}),
    ...(item.status === "failed" ? { message: item.result.error.message } : {}),
  };
}

async function readExternalSideEffectRunMaybe(
  host: DurableExternalSideEffectReplayWorkflowHost,
  runId: string,
): Promise<ExternalSideEffectRunRecord | undefined> {
  try {
    return await host.storage.externalSideEffectRuns.get(runId);
  } catch {
    return undefined;
  }
}

function clampExternalSideEffectReplayLimit(limit: number | undefined): number {
  if (!Number.isInteger(limit) || !limit || limit < 1) {
    return 50;
  }
  return Math.min(200, limit);
}

export async function executeDurableApprovalWaitRun(
  host: DurableApprovalWaitWorkflowHost,
  run: DurableRunRecord,
  context?: DurableWorkflowExecutionContext,
): Promise<void> {
  throwIfDurableWorkflowAborted(context);
  const payload = parseApprovalWaitWorkflowPayload(run);
  if (!payload) {
    throw new Error("Durable approval wait payload is invalid or incomplete.");
  }
  const approval = await host.storage.approvals.get(payload.approvalId);
  if (approval.status === "pending") {
    throw new ConflictError({
      message: `Approval ${payload.approvalId} is still pending and cannot complete its durable wait workflow.`,
    });
  }
  const checkpointState = {
    approvalId: approval.approvalId,
    approvalKind: approval.kind,
    status: approval.status,
    resolvedAt: approval.resolvedAt,
    resolvedBy: approval.resolvedBy,
  };
  await host.storage.audit.append("approvals", {
    event: "durable.approval_wait.complete",
    runId: run.runId,
    workflowKey: run.workflowKey,
    ...checkpointState,
  });
  await completeDurableWorkflowRun(host, run, checkpointState);
}

export async function executeDurableConnectorDeliveryRun(
  host: DurableConnectorDeliveryWorkflowHost,
  run: DurableRunRecord,
  context?: DurableWorkflowExecutionContext,
): Promise<void> {
  throwIfDurableWorkflowAborted(context);
  await assertAutonomousDurableRunAllowed(host, run);
  const { approvalRemoteTokenSecrets, storage } = host;
  const payload = parseConnectorDeliveryWorkflowPayload(run);
  if (!payload) {
    throw new Error("Durable connector delivery payload is invalid or incomplete.");
  }
  const approvalActionTokenRef = payload.secretRefs?.approvalActionToken;
  const approvalAction = payload.approvalAction;
  if (
    approvalAction &&
    process.env.NODE_ENV === "test" &&
    typeof storage.remoteActionTokens?.findPendingFresh !== "function"
  ) {
    try {
      await assertApprovalActionFreshForDelivery(host, payload, approvalActionTokenRef);
    } catch (error) {
      if (!(error instanceof ApprovalActionDeliveryUnavailableError)) {
        throw error;
      }
      await failApprovalActionConnectorDelivery(host, run, payload, error);
      return;
    }
  }
  const connector = await host.requireConnectorRecord(payload.connectorId);
  if (payload.simulateFailureReason?.trim()) {
    throw new Error(payload.simulateFailureReason.trim());
  }
  const operatorId = payload.operatorId ?? payload.authActorId ?? "system-durable";
  const hydratesBrowserApprovalBearer = connector.connectorType === "browser" && Boolean(approvalActionTokenRef);
  const deliveryEffectId = `connector-delivery:${run.runId}`;
  const own = readConnectorDeliveryOwnership(run);
  const workspaceId = payload.workspaceId ?? (await host.resolveDurableRunHookWorkspaceId(run));
  const sideEffect = await runIdempotentExternalSideEffect({
    mutationStore: storage.mutationIdempotency,
    sideEffectRunStore: storage.externalSideEffectRuns,
    runClaimTransaction: (work) => storage.runImmediateTransaction(work),
    workspaceId,
    boundary: "durable_connector_delivery",
    catalogId: `connector.${connector.connectorType}`,
    connectionId: connector.connectorId,
    actionId: payload.action,
    actorScope: workspaceId,
    idempotencyKey: `durable-connector:${run.runId}`,
    checkedAt: new Date().toISOString(),
    payload,
    label: `Durable connector delivery ${run.runId}`,
    output: { durableRunId: run.runId, connectorId: connector.connectorId, action: payload.action },
    requireDurableBoundaryRecord: true,
    isExternalCallProvenNotDispatched: isConnectorDeliveryExternalCallProvenNotDispatched,
    execute: async (claim) => {
      const assertApprovalActionFresh = async () =>
        assertApprovalActionFreshForDelivery(host, payload, approvalActionTokenRef);
      await assertApprovalActionFresh();
      const markExternalCallStarted = async () => {
        await assertApprovalActionFresh();
        await claim.markExternalCallStarted();
      };
      const dispatchPayload =
        hydratesBrowserApprovalBearer && approvalActionTokenRef
          ? hydrateBrowserApprovalRemoteTokenConnectorDeliveryPayload(
              payload,
              approvalRemoteTokenSecrets.resolve(approvalActionTokenRef),
            )
          : payload;
      return await dispatchConnectorDelivery(connector, dispatchPayload, {
        commsSend: (input) => invokeConnectorDeliveryTransport(() => host.commsSend(input, own)),
        commsReply: (input) => invokeConnectorDeliveryTransport(() => host.commsReply(input, own)),
        commsReact: (input) => invokeConnectorDeliveryTransport(() => host.commsReact(input)),
        commsUnsend: (input) => invokeConnectorDeliveryTransport(() => host.commsUnsend(input)),
        commsTyping: (input) => invokeConnectorDeliveryTransport(() => host.commsTyping(input)),
        commsActivity: (input) => invokeConnectorDeliveryTransport(() => host.commsActivity(input)),
        invokeMcpTool: (input) => host.invokeMcpTool({ ...input, signal: context?.signal }),
        mcpInvokeContext: {
          workspaceId,
          taskId: payload.taskId,
          runId: payload.runId ?? run.runId,
          permissionProfileId: payload.permissionProfileId,
          localOperatorOverrideId: payload.localOperatorOverrideId,
          surface: normalizeDurableConnectorSurface(payload.originSurface) ?? "mcp",
          policyContext: {
            operatorId,
            authActorId: payload.authActorId,
            authActorSource: payload.authActorSource,
            workspaceId,
            sessionId: payload.sessionId,
            taskId: payload.taskId,
            runId: payload.runId ?? run.runId,
            surface: normalizeDurableConnectorSurface(payload.originSurface) ?? "mcp",
            permissionProfileId: payload.permissionProfileId,
            localOperatorOverrideId: payload.localOperatorOverrideId,
          },
          consentContext: {
            operatorId,
            source: "agent",
            reason: `durable connector delivery:${run.runId}`,
          },
        },
        publishRealtime: async (eventType, source, eventPayload, options) =>
          await host.publishRealtime(eventType, source, eventPayload, options),
        markExternalCallStarted,
        deliveryEffectId,
        signal: context?.signal,
      });
    },
  });
  if (sideEffect.status === "failed") {
    if (sideEffect.error instanceof ApprovalActionDeliveryUnavailableError) {
      await failApprovalActionConnectorDelivery(host, run, payload, sideEffect.error);
      return;
    }
    throw sideEffect.error;
  }
  if (sideEffect.status === "blocked") {
    const recorded = sideEffect.claim.sideEffectRunId
      ? await storage.externalSideEffectRuns.get(sideEffect.claim.sideEffectRunId)
      : undefined;
    if (sideEffect.claim.replayOutcome !== "duplicate" && recorded?.status !== "completed") {
      throw new Error(sideEffect.message);
    }
    const providerMessageId = readExternalSideEffectProviderMessageId(recorded?.responsePayload);
    const checkpointState = {
      connectorId: connector.connectorId,
      connectorType: connector.connectorType,
      action: payload.action,
      deliveryStatus: "already_committed",
      sideEffectRunId: sideEffect.claim.sideEffectRunId,
      externalReferenceId: recorded?.externalReferenceId,
      ...(providerMessageId ? { result: { providerMessageId } } : {}),
    };
    const completed = await completeDurableWorkflowRun(host, run, checkpointState);
    if (completed) await notifyConnectorDeliveryCompletedSafely(host, completed, payload, checkpointState);
    if (completed && hydratesBrowserApprovalBearer && approvalActionTokenRef) {
      try {
        approvalRemoteTokenSecrets.delete(approvalActionTokenRef);
      } catch {
        // Canonical delivery and terminal state are already committed.
      }
    }
    publishConnectorDeliveryCompletedSafely(host, run, connector, payload, checkpointState);
    return;
  }
  const dispatch = sideEffect.value;
  const checkpointState = {
    connectorId: connector.connectorId,
    connectorType: connector.connectorType,
    action: payload.action,
    capabilityId: dispatch.capabilityId,
    dispatchKind: dispatch.dispatchKind,
    result: dispatch.result ?? null,
    sideEffectRunId: sideEffect.claim.sideEffectRunId,
  };
  const completed = await completeDurableWorkflowRun(host, run, checkpointState);
  if (completed) await notifyConnectorDeliveryCompletedSafely(host, completed, payload, checkpointState);
  if (completed && hydratesBrowserApprovalBearer && approvalActionTokenRef) {
    try {
      approvalRemoteTokenSecrets.delete(approvalActionTokenRef);
    } catch {
      // The protected-token delivery and durable terminal state already committed.
    }
  }
  publishConnectorDeliveryCompletedSafely(host, run, connector, payload, checkpointState);
}

async function notifyConnectorDeliveryCompletedSafely(
  host: Pick<DurableConnectorDeliveryWorkflowHost, "onConnectorDeliveryCompleted">,
  run: DurableRunRecord,
  payload: ConnectorDeliveryWorkflowPayload,
  checkpointState: Record<string, unknown>,
): Promise<void> {
  try {
    await host.onConnectorDeliveryCompleted?.(run, payload, redactStructuredSecrets(checkpointState).value);
  } catch (error) {
    // eslint-disable-next-line no-console -- presentation cleanup cannot reopen a committed provider send.
    console.warn("[goatcitadel] connector delivery completion cleanup failed", {
      runId: run.runId,
      detail: "Connector delivery completion cleanup failed.",
      errorType: error instanceof TypeError ? "TypeError" : error instanceof Error ? "Error" : "unknown",
    });
  }
}

class ConnectorDeliveryDispatchFailureError extends Error {
  public constructor(
    message: string,
    public readonly deliveryStatus: string | undefined,
    public readonly providerMessageId: string | undefined,
    public readonly provenNotDispatched: boolean,
  ) {
    super(message);
    this.name = "ConnectorDeliveryDispatchFailureError";
  }
}

async function invokeConnectorDeliveryTransport<TValue>(invoke: () => Promise<TValue>): Promise<TValue> {
  const result = await invoke();
  const failure = readConnectorDeliveryTransportFailure(result);
  if (!failure) {
    return result;
  }
  throw new ConnectorDeliveryDispatchFailureError(
    failure.message,
    failure.deliveryStatus,
    failure.providerMessageId,
    failure.provenNotDispatched,
  );
}

function readConnectorDeliveryTransportFailure(value: unknown):
  | {
      message: string;
      deliveryStatus?: string;
      providerMessageId?: string;
      provenNotDispatched: boolean;
    }
  | undefined {
  const record = readUnknownRecord(value);
  if (!record) {
    return undefined;
  }
  const outcome = readTrimmedString(record.outcome);
  if (outcome && outcome !== "executed") {
    return {
      message: readTrimmedString(record.policyReason) ?? `Connector delivery returned ${outcome} before dispatch.`,
      deliveryStatus: "blocked",
      provenNotDispatched: true,
    };
  }
  if (outcome === "executed") {
    return readConnectorDeliveryTransportFailure(record.result);
  }
  if (readTrimmedString(record.status)?.toLowerCase() !== "failed") {
    return undefined;
  }
  const deliveryStatus = readTrimmedString(record.deliveryStatus)?.toLowerCase();
  const providerMessageId = readTrimmedString(record.providerMessageId);
  return {
    message:
      readTrimmedString(record.error) ?? readTrimmedString(record.fallbackReason) ?? "Connector delivery failed.",
    deliveryStatus,
    providerMessageId,
    provenNotDispatched: !providerMessageId && (deliveryStatus === "blocked" || deliveryStatus === "not_available"),
  };
}

function isConnectorDeliveryExternalCallProvenNotDispatched(error: unknown): boolean {
  if (error instanceof ConnectorDeliveryDispatchFailureError) {
    return error.provenNotDispatched;
  }
  const record = readUnknownRecord(error);
  if (!record || readTrimmedString(record.providerMessageId)) {
    return false;
  }
  const deliveryStatus = readTrimmedString(record.deliveryStatus)?.toLowerCase();
  return deliveryStatus === "blocked" || deliveryStatus === "not_available";
}

function readUnknownRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function readTrimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

class ApprovalActionDeliveryUnavailableError extends Error {
  public constructor(
    public readonly deliveryStatus: "expired" | "unavailable",
    public readonly secretCleanupPending: boolean,
    message: string,
  ) {
    super(message);
    this.name = "ApprovalActionDeliveryUnavailableError";
  }
}

async function assertApprovalActionFreshForDelivery(
  host: DurableConnectorDeliveryWorkflowHost,
  payload: ConnectorDeliveryWorkflowPayload,
  tokenRef: string | undefined,
): Promise<void> {
  const approvalAction = payload.approvalAction;
  if (!approvalAction) {
    return;
  }
  const tokens = host.storage.remoteActionTokens;
  if (typeof tokens?.findPendingFresh !== "function") {
    if (process.env.NODE_ENV !== "test") {
      throw new Error("Remote action token repository is missing the database-clock freshness fence");
    }
    if (Date.parse(approvalAction.expiresAt) > Date.now()) {
      return;
    }
    let secretCleanupPending = false;
    if (tokenRef) {
      try {
        host.approvalRemoteTokenSecrets.delete(tokenRef);
      } catch {
        secretCleanupPending = true;
      }
    }
    if (!secretCleanupPending) {
      try {
        await tokens?.expirePendingAtOrBefore(approvalAction.tokenId, new Date().toISOString());
      } catch (error) {
        if (!(error instanceof NotFoundError)) {
          throw error;
        }
      }
    }
    throw new ApprovalActionDeliveryUnavailableError(
      "expired",
      secretCleanupPending,
      "Approval remote-action delivery expired before dispatch.",
    );
  }

  const fresh = await tokens.findPendingFresh(approvalAction.tokenId);
  if (fresh) {
    if (fresh.connectorId !== payload.connectorId) {
      throw new ApprovalActionDeliveryUnavailableError(
        "unavailable",
        false,
        "Approval remote-action delivery token is bound to a different connector.",
      );
    }
    return;
  }

  let current;
  try {
    current = await tokens.get(approvalAction.tokenId);
  } catch (error) {
    if (error instanceof NotFoundError) {
      throw new ApprovalActionDeliveryUnavailableError(
        "unavailable",
        false,
        "Approval remote-action delivery token is unavailable before dispatch.",
      );
    }
    throw error;
  }
  let secretCleanupPending = false;
  if ((current.state === "pending" || current.state === "expired") && tokenRef) {
    try {
      host.approvalRemoteTokenSecrets.delete(tokenRef);
    } catch {
      secretCleanupPending = true;
    }
  }
  if (current.state === "pending" && !secretCleanupPending) {
    current = await tokens.expirePendingIfExpired(current.tokenId);
  }
  const deliveryStatus = current.state === "expired" ? "expired" : "unavailable";
  throw new ApprovalActionDeliveryUnavailableError(
    deliveryStatus,
    secretCleanupPending,
    deliveryStatus === "expired"
      ? "Approval remote-action delivery expired before dispatch."
      : "Approval remote-action delivery token is no longer pending before dispatch.",
  );
}

async function failApprovalActionConnectorDelivery(
  host: DurableConnectorDeliveryWorkflowHost,
  run: DurableRunRecord,
  payload: ConnectorDeliveryWorkflowPayload,
  error: ApprovalActionDeliveryUnavailableError,
): Promise<void> {
  const checkpointState = {
    connectorId: payload.connectorId,
    connectorType: payload.connectorType,
    action: payload.action,
    tokenId: payload.approvalAction?.tokenId,
    expiresAt: payload.approvalAction?.expiresAt,
    deliveryStatus: error.deliveryStatus,
    secretCleanupPending: error.secretCleanupPending,
    error: error.message,
  };
  await failDurableWorkflowRun(host, run, checkpointState);
  try {
    await host.publishRealtime(
      error.deliveryStatus === "expired" ? "connector_delivery_expired" : "connector_delivery_blocked",
      "connectors",
      { runId: run.runId, ...checkpointState },
      {
        eventClass: "operational_signal",
        eventAuthority: "retained_stream",
        links: buildConnectorDeliveryRealtimeLinks({
          runId: run.runId,
          connectorId: payload.connectorId,
          payload: payload as unknown as Record<string, unknown>,
        }),
      },
    );
  } catch {
    // The durable failure/checkpoint is canonical; retained realtime is best-effort.
  }
}

function publishConnectorDeliveryCompletedSafely(
  host: Pick<DurableConnectorDeliveryWorkflowHost, "publishRealtime">,
  run: DurableRunRecord,
  connector: ConnectorRecord,
  payload: ConnectorDeliveryWorkflowPayload,
  checkpointState: Record<string, unknown>,
): void {
  void Promise.resolve(
    host.publishRealtime(
      "connector_delivery_completed",
      "connectors",
      {
        runId: run.runId,
        ...checkpointState,
      },
      {
        eventClass: "operational_signal",
        eventAuthority: "retained_stream",
        links: buildConnectorDeliveryRealtimeLinks({
          runId: run.runId,
          connectorId: connector.connectorId,
          payload: payload as unknown as Record<string, unknown>,
        }),
      },
    ),
  ).catch((publishError) => {
    void publishError;
    // The side-effect ledger and durable terminal state are authoritative.
  });
}

export async function executeDurableHookDeliveryRun(
  host: DurableHookDeliveryWorkflowHost,
  run: DurableRunRecord,
  context?: DurableWorkflowExecutionContext,
): Promise<void> {
  throwIfDurableWorkflowAborted(context);
  const payload = parseHookDeliveryWorkflowPayload(run);
  if (!payload) {
    throw new Error("Durable hook delivery payload is invalid or incomplete.");
  }
  try {
    const delivered = await host.hooksService.executeHookDelivery(payload.hookRunId, run.attemptCount + 1, {
      signal: context?.signal,
    });
    await completeDurableWorkflowRun(host, run, {
      hookRunId: delivered.runId,
      hookId: delivered.hookId,
      status: delivered.status,
      trigger: delivered.trigger,
    });
  } catch (error) {
    if (isDurableWorkflowAbortError(error, context)) {
      throw error;
    }
    const retry = await host.durableRunService.scheduleRunningWorkflowRetry(
      run.runId,
      error instanceof Error ? error.message : "hook delivery failed",
      "hooks",
      run.leaseOwnerId,
    );
    if (retry.status === "queued") {
      const nextDelayMs = host.computeDurableRetryDelayMs(retry, retry.attemptCount);
      setTimeout(() => {
        host.durableRunService.requestRunProcessing(run.runId);
      }, nextDelayMs);
      return;
    }
    await host.hooksService.markHookRunDeadLettered(
      payload.hookRunId,
      error instanceof Error ? error.message : "hook delivery failed",
    );
  }
}

export async function executeDurableChatTurnRun(
  host: DurableChatTurnWorkflowHost,
  run: DurableRunRecord,
  context?: DurableWorkflowExecutionContext,
): Promise<void> {
  throwIfDurableWorkflowAborted(context);
  await assertAutonomousDurableRunAllowed(host, run);
  const payload = parseDurableChatTurnPayload(run);
  if (!payload) {
    if (isLegacyUnadmittedDurableChatTurnPayload(run)) {
      const legacyError = new Error(
        `Legacy durable Chat run ${run.runId} has no immutable session-incarnation admission and requires manual reconciliation.`,
      );
      legacyError.name = "LegacyDurableChatAdmissionRequiredError";
      throw legacyError;
    }
    throw new Error("Durable chat run payload is invalid or incomplete.");
  }
  const leaseOwnerId = run.leaseOwnerId?.trim();
  if (run.status !== "running" || !leaseOwnerId || !Number.isSafeInteger(run.attemptCount)) {
    throw new Error(`Durable Chat run ${run.runId} has no fresh running execution claim.`);
  }
  const heartbeatIdentity = readExactSystemHeartbeatExecutionIdentity(run, payload);
  const turnAdmission = host.sessionControlRuntimeOwner.withDurableClaim(
    {
      admissionId: payload.admissionId,
      sessionIncarnationId: payload.sessionIncarnationId,
      workspaceId: payload.workspaceId,
      sessionId: payload.sessionId,
      turnId: payload.turnId,
      aggregateRevision: payload.admissionAggregateRevision,
      controllerGeneration: payload.admissionControllerGeneration,
      materialSha256: payload.admissionMaterialSha256,
    },
    reconstructAdmittedChatTurnRequest(payload.request, payload.surfaceDerivation),
    payload.requestActor,
    { durableRunId: run.runId, leaseOwnerId, attemptCount: run.attemptCount },
    heartbeatIdentity
      ? {
          kind: "system_heartbeat_occurrence",
          operation: "chat_system_heartbeat",
          occurrenceId: heartbeatIdentity.occurrenceId,
          correlationId: heartbeatIdentity.occurrenceId,
          claimSha256: heartbeatIdentity.claimSha256,
          durableRunId: run.runId,
        }
      : undefined,
    payload.chatApprovalAuthority,
  );
  await host.sessionControlRuntimeOwner.assertActiveTurnWrite(turnAdmission);
  const storage = host.storage;
  const userMessage = await storage.chatMessages.get(payload.userMessageId);
  if (heartbeatIdentity) {
    if (userMessage) {
      throw new Error(`System heartbeat ${run.runId} cannot execute with a persisted input message.`);
    }
    if ((payload.userInputResponses?.length ?? 0) > 0) {
      throw new Error(`System heartbeat ${run.runId} cannot resume operator input.`);
    }
  } else {
    if (!userMessage) {
      throw new NotFoundError({ entity: "Chat message", id: payload.userMessageId });
    }
    const userMessageError = validateDurableChatLinkedUserMessage(userMessage, payload);
    if (userMessageError) {
      throw new Error(userMessageError);
    }
  }
  const routedContextSnapshot = await loadAndVerifyDurableChatRoutedContextSnapshot(host, run, payload);
  const remoteContext = await loadDurableChatWorkerContext(host, run);
  const recoveryTrace = await validateCommittedDurableChatTurnRecoveryTrace(
    host,
    payload,
    run.runId,
    userMessage,
    run,
    { resumeSettledFanout: true },
  );
  if (recoveryTrace.outcome === "invalid") {
    throw new Error(recoveryTrace.reason);
  }
  const committedRecoveryTrace = recoveryTrace.outcome === "valid" ? recoveryTrace.trace : undefined;
  const resumedContent = heartbeatIdentity
    ? payload.request.content
    : buildDurableChatTurnResumeContent(userMessage!.content, payload.userInputResponses);
  const resumedUserMessage = heartbeatIdentity
    ? undefined
    : resumedContent === userMessage!.content
      ? userMessage
      : { ...userMessage!, content: resumedContent };
  const { actorId: _admissionActorId, actorKind: _admissionActorKind, ...requestActor } = payload.requestActor;
  const request = {
    ...payload.request,
    ...(heartbeatIdentity
      ? {
          operatorId: "system-heartbeat",
          authActorId: "system-heartbeat",
          authActorSource: "none" as const,
        }
      : requestActor),
    content: resumedContent,
    policyRunId: payload.request.policyRunId ?? payload.policyRunIdDerivation?.runId,
    signal: context?.signal,
  };
  const capabilityProfileStore = storage.chatTurnCapabilityProfiles;
  if (payload.capabilityProfileId && !capabilityProfileStore) {
    throw new Error(`Durable Chat run ${run.runId} cannot load its bound capability profile.`);
  }
  const existingCapabilityProfile = payload.capabilityProfileId
    ? undefined
    : await capabilityProfileStore?.findByTurn(payload.turnId);
  const prepared = await host.prepareAgentChatTurn(payload.sessionId, request, {
    skipProviderPreparation: Boolean(
      (await readChatTurnControl(storage, payload.sessionId, payload.turnId)).toolClosure,
    ),
    branchKind: payload.branchKind,
    sourceTurnId: payload.sourceTurnId,
    parentTurnId: payload.parentTurnId,
    ...(resumedUserMessage ? { existingUserMessage: resumedUserMessage } : {}),
    ingestUserMessage: false,
    ...(heartbeatIdentity ? { userMessageId: payload.userMessageId } : {}),
    turnId: payload.turnId,
    assistantMessageId: payload.assistantMessageId,
    capabilityProfileId: payload.capabilityProfileId ?? existingCapabilityProfile?.profileId,
    capabilityProfileHash: payload.capabilityProfileHash ?? existingCapabilityProfile?.hashes.profileHash,
    featureReferenceSha256: payload.featureReferenceSha256,
    capabilityProfileContent: heartbeatIdentity ? payload.request.content : userMessage!.content,
    turnAdmission,
    ...(heartbeatIdentity
      ? {
          serverOnlyPosture: {
            kind: "system_heartbeat" as const,
            actorId: "system-heartbeat" as const,
            operation: "chat_system_heartbeat" as const,
            occurrenceId: heartbeatIdentity.occurrenceId,
            claimSha256: heartbeatIdentity.claimSha256,
            durableRunId: run.runId,
          },
        }
      : {}),
  });
  await host.sessionControlRuntimeOwner.assertActiveTurnWrite(turnAdmission);
  assertDurableChatCapabilityProfileBinding(run.runId, payload, prepared);
  if (routedContextSnapshot) {
    injectFrozenDurableChatRoutedContext(prepared, routedContextSnapshot);
  }
  if (remoteContext) {
    injectDurableChatWorkerContext(prepared, remoteContext, run, payload.request.content, resumedContent);
  }
  injectDurableChatRuntimeConfigurationContext(prepared, payload.userInputResponses);
  // Preserve the historical backfill path for runs that already have a stored
  // profile. New profile-free runs do not enter this branch.
  if (prepared.capabilityProfile && !existingCapabilityProfile && !payload.capabilityProfileId) {
    if (!capabilityProfileStore || !host.storage.capabilityCatalogSnapshots) {
      throw new Error(`Durable Chat run ${run.runId} cannot persist its legacy capability profile backfill.`);
    }
    const { hashes: _hashes, ...draft } = prepared.capabilityProfile;
    const durableProfile = sealChatTurnCapabilityProfile({
      ...draft,
      identity: {
        ...draft.identity,
        durableRunId: run.runId,
      },
    });
    prepared.history = upsertChatCapabilityProfileSystemInstruction(prepared.history, durableProfile, {
      advisoryPlanning: prepared.prefs?.planningMode === "advisory",
    });
    if (!prepared.capabilityCatalogSnapshot) {
      throw new Error(`Durable Chat run ${run.runId} cannot bind its legacy profile without a catalog snapshot.`);
    }
    const catalogSnapshot = prepared.capabilityCatalogSnapshot;
    verifyChatTurnCapabilityCatalogBinding(durableProfile, catalogSnapshot);
    verifyChatTurnCapabilitySkillBindings(durableProfile, await host.storage.skillLifecycle.list());
    await host.storage.runImmediateTransaction(async () => {
      await host.sessionControlRuntimeOwner.assertActiveTurnWrite(turnAdmission);
      prepared.capabilityProfile = durableProfile;
      await persistPreparedChatCapabilityAdmission(host.storage, prepared);
      await host.storage.chatTurnTraces.patch(payload.turnId, {
        capabilitySnapshotId: durableProfile.catalog.snapshotId,
        capabilityProfileId: durableProfile.profileId,
        capabilityProfileHash: durableProfile.hashes.profileHash,
      });
      await host.sessionControlRuntimeOwner.assertActiveTurnWrite(turnAdmission);
    });
  }
  throwIfDurableWorkflowAborted(context);
  if (committedRecoveryTrace) {
    await host.finalizeDurableChatRun(run.runId, prepared, committedRecoveryTrace, run.leaseOwnerId);
    const finalizedRun = await host.storage.durableRuns.getRun(run.runId);
    const finalizedAsExpected = isDurableChatWaitingStatus(committedRecoveryTrace.status)
      ? finalizedRun.status === "waiting"
      : isDurableRunTerminal(finalizedRun.status);
    if (!finalizedAsExpected) {
      throw new DurableWorkerInterruptionError(
        "lease_lost",
        `Durable Chat recovery for ${run.runId} could not commit ${committedRecoveryTrace.status} state under lease ${run.leaseOwnerId ?? "unknown"}.`,
      );
    }
    await reconcileDurableChatPostCommit(host, finalizedRun, payload);
    return;
  }
  const continuation = isDurableChatStreamContinuation(run, payload);
  // Placement is chosen before either runner starts and retained across retries.
  // Existing worker ownership always wins over a new local execution attempt.
  const remoteWorkerExecution = await resolveDurableChatWorkerExecution(host, run, prepared);
  const dispatchHost = heartbeatIdentity
    ? createSystemHeartbeatDispatchHost(host, run, payload, heartbeatIdentity, turnAdmission)
    : host;
  const dispatch = async () => {
    const streamRegistration = await host.registerActiveChatTurnStream(
      payload.sessionId,
      payload.turnId,
      run.runId,
      continuation ? { continuation: true } : undefined,
    );
    await chatTurnDispatchService.executePreparedAgentChatTurnBackground(
      dispatchHost,
      payload.sessionId,
      request,
      prepared,
      payload.threadEventType,
      run.runId,
      undefined,
      {
        streamRegistration,
        skipMessageStart: true,
        durableLeaseOwnerId: run.leaseOwnerId,
        ...(remoteWorkerExecution ? { remoteWorkerExecution } : {}),
        ...(context?.signal ? { abortSignal: context.signal } : {}),
      },
    );
  };
  const runAutomaticHeartbeat = host.runAutomaticHeartbeat?.bind(host);
  const dispatchWithBudget =
    heartbeatIdentity && runAutomaticHeartbeat ? () => runAutomaticHeartbeat(payload.sessionId, dispatch) : dispatch;
  const runInApprovalScope = host.runInChatApprovalScope?.bind(host);
  if (runInApprovalScope) await runInApprovalScope(run, dispatchWithBudget);
  else await dispatchWithBudget();
  await reconcileDurableChatPostCommit(host, run, payload);
}

function createSystemHeartbeatDispatchHost(
  host: DurableChatTurnWorkflowHost,
  run: DurableRunRecord,
  payload: DurableChatTurnPayload,
  heartbeatIdentity: ExactSystemHeartbeatExecutionIdentity,
  turnAdmission: ActiveTurnAdmission,
): DurableChatTurnWorkflowHost {
  const maxRawCodeUnits = 65_536;
  const maxDeltaChunks = 8_192;
  let rawOutput = "";
  let rawDeltaChunkCount = 0;
  const retryWithoutDecisionEvidence = async (reason: string): Promise<never> => {
    try {
      const scheduled = await host.durableRunService.scheduleRunningWorkflowRetry(
        run.runId,
        reason,
        "system-heartbeat",
        run.leaseOwnerId,
      );
      if (scheduled.status === "queued") {
        host.durableRunService.requestRunProcessing(run.runId);
      }
    } catch (recoveryError) {
      void recoveryError;
      // A superseding operator admission or lost durable lease owns recovery.
    }
    throw new DurableWorkerInterruptionError(
      "heartbeat_unavailable",
      "System heartbeat decision requires bounded durable recovery.",
    );
  };
  const persistDecision = async (
    decisionContext: ExactSystemHeartbeatExecutionDecision,
    commitCompletedTrace: (() => void) | undefined,
  ): Promise<void> => {
    await host.storage.runImmediateTransaction(async () => {
      try {
        await host.sessionControlRuntimeOwner.assertActiveTurnWrite(turnAdmission);
      } catch {
        throw new DurableWorkerInterruptionError("lease_lost", "System heartbeat write authority was superseded.");
      }
      const current = await host.storage.durableRuns.lockFreshActiveLeaseForUpdate(run.runId, run.leaseOwnerId!);
      if (!current) {
        throw new DurableWorkerInterruptionError("lease_lost", "System heartbeat durable lease was superseded.");
      }
      const currentIdentity = readExactSystemHeartbeatExecutionIdentity(current, payload);
      if (
        !currentIdentity ||
        currentIdentity.occurrenceId !== heartbeatIdentity.occurrenceId ||
        currentIdentity.claimSha256 !== heartbeatIdentity.claimSha256
      ) {
        throw new Error(`System heartbeat ${run.runId} execution identity drifted before decision commit.`);
      }
      if (await host.storage.chatMessages.get(payload.userMessageId)) {
        throw new Error(`System heartbeat ${run.runId} cannot persist decision evidence beside an input message.`);
      }
      const existingDecision = readExactSystemHeartbeatExecutionDecision(current, currentIdentity);
      if (
        existingDecision &&
        (existingDecision.rawOutput !== decisionContext.rawOutput ||
          canonicalJsonString(existingDecision.receipt) !== canonicalJsonString(decisionContext.receipt))
      ) {
        throw new Error(`System heartbeat ${run.runId} decision evidence changed within one occurrence.`);
      }
      await commitCompletedTrace?.();
      const completedTrace = await host.storage.chatTurnTraces.get(payload.turnId);
      if (completedTrace.status !== "completed" || !isExactSystemHeartbeatCompletion(completedTrace.completion)) {
        const incomplete = new Error("System heartbeat completion callback did not commit an exact completed trace.");
        incomplete.name = "SystemHeartbeatDecisionIncompleteError";
        throw incomplete;
      }
      if (!existingDecision) {
        await host.storage.durableRuns.updateRun({
          runId: run.runId,
          status: "running",
          metadata: {
            ...(current.metadata ?? {}),
            [HEARTBEAT_DECISION_RECEIPT_METADATA_KEY]: decisionContext.receipt,
            [HEARTBEAT_DECISION_RAW_OUTPUT_METADATA_KEY]: decisionContext.rawOutput,
          },
          updatedAt: new Date().toISOString(),
          expectedVersion: current.version,
        });
      }
      const existingAssistant = await host.storage.chatMessages.get(payload.assistantMessageId);
      if (!decisionContext.decision.notify) {
        if (existingAssistant) {
          throw new Error(`Silent system heartbeat ${run.runId} already has visible assistant output.`);
        }
      } else {
        const normalizedMessage = decisionContext.decision.normalizedMessage;
        if (
          existingAssistant &&
          (existingAssistant.sessionId !== payload.sessionId ||
            existingAssistant.role !== "assistant" ||
            existingAssistant.actorType !== "system" ||
            existingAssistant.actorId !== "system-heartbeat" ||
            existingAssistant.content !== normalizedMessage)
        ) {
          throw new Error(`System heartbeat ${run.runId} assistant output conflicts with its decision receipt.`);
        }
        if (!existingAssistant) {
          await host.storage.chatMessages.upsert({
            messageId: payload.assistantMessageId,
            sessionId: payload.sessionId,
            role: "assistant",
            actorType: "system",
            actorId: "system-heartbeat",
            sourceAuthority: "trusted_lifecycle",
            content: normalizedMessage,
            timestamp: new Date().toISOString(),
          });
        }
      }
      try {
        await host.sessionControlRuntimeOwner.assertActiveTurnWrite(turnAdmission);
      } catch {
        throw new DurableWorkerInterruptionError("lease_lost", "System heartbeat write authority was superseded.");
      }
    });
  };
  const ingestEvent: DurableChatTurnWorkflowHost["ingestEvent"] = async (_idempotencyKey, event, options) => {
    if (
      event.eventId !== payload.assistantMessageId ||
      event.message?.role !== "assistant" ||
      typeof event.message.content !== "string" ||
      event.message.content !== rawOutput
    ) {
      return retryWithoutDecisionEvidence("heartbeat_decision_stream_mismatch");
    }
    let decisionContext: ExactSystemHeartbeatExecutionDecision;
    try {
      decisionContext = {
        rawOutput,
        ...buildHeartbeatDecisionReceipt({
          occurrenceId: heartbeatIdentity.occurrenceId,
          claimSha256: heartbeatIdentity.claimSha256,
          rawOutput,
        }),
      };
    } catch {
      return retryWithoutDecisionEvidence("heartbeat_decision_invalid");
    }
    try {
      await persistDecision(decisionContext, options?.onCommit);
    } catch (error) {
      if (error instanceof DurableWorkerInterruptionError) {
        throw error;
      }
      return retryWithoutDecisionEvidence(
        error instanceof Error && error.name === "SystemHeartbeatDecisionIncompleteError"
          ? "heartbeat_decision_incomplete"
          : "heartbeat_decision_commit_failed",
      );
    }
    return undefined;
  };
  const persistChatStreamChunk: DurableChatTurnWorkflowHost["persistChatStreamChunk"] = async (chunk) => {
    if (chunk.type === "delta") {
      rawDeltaChunkCount += 1;
      if (rawDeltaChunkCount > maxDeltaChunks || rawOutput.length + chunk.delta.length > maxRawCodeUnits) {
        return retryWithoutDecisionEvidence("heartbeat_decision_stream_oversized");
      }
      rawOutput += chunk.delta;
      return;
    }
    if (chunk.type === "approval_required") {
      const blocked = new Error("System heartbeat tool execution cannot enter approval waiting.");
      blocked.name = "SystemHeartbeatApprovalRequiredError";
      throw blocked;
    }
  };
  const steerService = new Proxy(host.steerService, {
    get(target, property) {
      if (property === "drainPending") return () => [];
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const hooksService = new Proxy(host.hooksService, {
    get(target, property) {
      if (property === "runInlineHooks") return async () => ({ runs: [] });
      if (property === "enqueueAfterHooks") return () => undefined;
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const overrides = new Map<PropertyKey, unknown>([
    ["ingestEvent", ingestEvent],
    ["persistChatStreamChunk", persistChatStreamChunk],
    ["publishRealtime", async () => undefined],
    ["updateActiveLeafOrThrow", () => undefined],
    ["recordDevDiagnostic", () => undefined],
    ["recordRuntimeDecision", () => undefined],
    ["recordCapabilityGapFromTrace", () => undefined],
    ["collectCapabilityUpgradeSuggestions", async () => []],
    ["collectSpecialistCandidateSuggestions", () => []],
    ["steerService", steerService],
    ["hooksService", hooksService],
  ]);
  return new Proxy(host, {
    get(target, property) {
      if (overrides.has(property)) return overrides.get(property);
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export async function loadAndVerifyDurableChatRoutedContextSnapshot(
  host: Pick<DurableChatTurnWorkflowHost, "storage" | "revalidateChatRoutedContextSnapshot">,
  run: DurableRunRecord,
  payload: DurableChatTurnPayload,
): Promise<ChatRoutedContextSnapshotRecord | undefined> {
  if (!payload.routedContextSnapshotId || !payload.routedContextSnapshotHash) {
    return undefined;
  }
  const snapshotStore = host.storage.routedContextSnapshots;
  const profileStore = host.storage.chatTurnCapabilityProfiles;
  if (!snapshotStore) {
    throw new Error(`Durable Chat run ${run.runId} cannot load its frozen routed-context binding.`);
  }
  const snapshot = await snapshotStore.get(payload.routedContextSnapshotId);
  verifyChatRoutedContextSnapshot(snapshot);
  if (snapshot.schemaVersion === CHAT_ROUTED_CONTEXT_ADMISSION_SNAPSHOT_VERSION) {
    await verifyDurableAdmittedExplicitContextSnapshot(host, run, payload, snapshot);
    return snapshot;
  }
  if (!profileStore || !payload.capabilityProfileId || !payload.capabilityProfileHash) {
    throw new Error(`Durable Chat run ${run.runId} cannot load its historical routed-context binding.`);
  }
  const profile = await profileStore.get(payload.capabilityProfileId);
  const trace = await host.storage.chatTurnTraces.get(payload.turnId);
  const traceBinding = trace?.routing?.routedContext;
  if (
    snapshot.snapshotId !== payload.routedContextSnapshotId ||
    snapshot.snapshotHash !== payload.routedContextSnapshotHash ||
    snapshot.turnId !== payload.turnId ||
    snapshot.sessionId !== payload.sessionId ||
    snapshot.capabilityProfileId !== payload.capabilityProfileId ||
    snapshot.capabilityProfileHash !== payload.capabilityProfileHash ||
    profile.profileId !== payload.capabilityProfileId ||
    profile.hashes.profileHash !== payload.capabilityProfileHash ||
    profile.identity.turnId !== payload.turnId ||
    profile.identity.sessionId !== payload.sessionId ||
    profile.identity.workspaceId !== snapshot.workspaceId ||
    profile.identity.durableRunId !== run.runId ||
    profile.selection.effectiveProviderId !== snapshot.budget.effectiveProviderId ||
    profile.selection.effectiveModel !== snapshot.budget.effectiveModel ||
    trace?.turnId !== payload.turnId ||
    trace.sessionId !== payload.sessionId ||
    trace.capabilityProfileId !== payload.capabilityProfileId ||
    trace.capabilityProfileHash !== payload.capabilityProfileHash ||
    trace.durable?.runId !== run.runId ||
    traceBinding?.snapshotId !== snapshot.snapshotId ||
    traceBinding.snapshotHash !== snapshot.snapshotHash ||
    traceBinding.sourceRequestHash !== snapshot.sourceRequestHash ||
    traceBinding.contentHash !== snapshot.contentHash
  ) {
    throw new Error(`Durable Chat run ${run.runId} has a mismatched frozen routed-context snapshot.`);
  }
  return snapshot;
}

export function injectFrozenDurableChatRoutedContext(
  prepared: PreparedAgentChatTurn,
  snapshot: ChatRoutedContextSnapshotRecord,
): void {
  verifyChatRoutedContextSnapshot(snapshot);
  if (
    prepared.routedContextSnapshot &&
    (prepared.routedContextSnapshot.snapshotId !== snapshot.snapshotId ||
      prepared.routedContextSnapshot.snapshotHash !== snapshot.snapshotHash)
  ) {
    throw new Error(`Durable Chat turn ${prepared.turnId} has a conflicting routed-context snapshot attachment.`);
  }
  prepared.routedContextSnapshot = snapshot;
  if (!snapshot.contextText) {
    return;
  }
  const marker = "Routed context snapshot (immutable).";
  const existing = prepared.history.filter(
    (message) => message.role === "system" && typeof message.content === "string" && message.content.startsWith(marker),
  );
  if (existing.length > 1 || (existing.length === 1 && existing[0]?.content !== snapshot.contextText)) {
    throw new Error(`Durable Chat turn ${prepared.turnId} has conflicting routed-context prompt state.`);
  }
  if (existing.length === 1) {
    return;
  }
  const insertionIndex = prepared.history.findIndex((message) => message.role !== "system");
  prepared.history.splice(insertionIndex < 0 ? prepared.history.length : insertionIndex, 0, {
    role: "system",
    content: snapshot.contextText,
  });
}

export function assertDurableChatCapabilityProfileBinding(
  runId: string,
  payload: { capabilityProfileId?: string; capabilityProfileHash?: string },
  prepared: Pick<PreparedAgentChatTurn, "capabilityProfile">,
): void {
  if (!payload.capabilityProfileId) {
    return;
  }
  if (
    !prepared.capabilityProfile ||
    prepared.capabilityProfile.profileId !== payload.capabilityProfileId ||
    prepared.capabilityProfile.hashes.profileHash !== payload.capabilityProfileHash ||
    prepared.capabilityProfile.identity.durableRunId !== runId
  ) {
    throw new Error(`Durable Chat run ${runId} has a malformed or missing bound capability profile.`);
  }
}

async function reconcileDurableChatPostCommit(
  host: DurableChatTurnWorkflowHost,
  run: DurableRunRecord,
  payload: DurableChatTurnExecutionPayload,
): Promise<void> {
  const reconcileAutonomous = host.reconcileAutonomousChatPostCommit?.bind(host);
  await reconcileAutonomous?.(run.runId);
  await host.reconcileGeneralChatPostCommit?.(run.runId);
  if (reconcileAutonomous) return;
  // Compatibility fallback for narrow hosts. Shipped Gateway hosts use the
  // durable marker reconciler so a crash cannot lose or duplicate delivery.
  await maybeEnqueueAutonomousDelivery(host, run, payload);
  await maybeCleanupSilentHeartbeatTurn(host, run, payload);
}

export function createDurableChatPostCommitEffectWorkflowExecutor(
  port: DurableChatPostCommitEffectWorkflowPort,
): DurableWorkflowExecutor {
  return {
    execute: (run, context) => executeGeneralChatPostCommitEffectRun(port, run, context),
    isRecoverable: (run) =>
      parseGeneralChatPostCommitEffectWorkflowPayload(run)
        ? { recoverable: true }
        : { recoverable: false, reason: "Durable Chat post-commit effect payload is invalid or incomplete." },
    markUnrecoverable: async (run, reason, context) => {
      throwIfDurableWorkflowAborted(context);
      const payload = parseGeneralChatPostCommitEffectWorkflowPayload(run);
      publishUnrecoverableProjectionSafely(
        port,
        run,
        reason,
        { runId: run.runId, sessionId: payload?.input.sessionId },
        context,
      );
    },
  };
}

async function executeGeneralChatPostCommitEffectRun(
  port: DurableChatPostCommitEffectWorkflowPort,
  run: DurableRunRecord,
  context?: DurableWorkflowExecutionContext,
): Promise<void> {
  throwIfDurableWorkflowAborted(context);
  const payload = parseGeneralChatPostCommitEffectWorkflowPayload(run);
  if (!payload) {
    throw new Error(`Durable Chat post-commit effect payload is invalid for run ${run.runId}.`);
  }
  if (!run.leaseOwnerId) {
    throw new Error(`Durable Chat post-commit effect ${run.runId} is missing its claimed lease owner.`);
  }
  const provenance = await assertGeneralChatPostCommitEffectProvenance(port, run, payload);
  const executionInput = await hydrateGeneralChatPostCommitEffectInput(port, payload.input, provenance);
  const result = await port.executeGeneralChatPostCommitDurableEffect(executionInput, {
    effectRunId: run.runId,
    parentRunId: payload.parentRunId,
    generationId: payload.postCommitGenerationId,
    leaseOwnerId: run.leaseOwnerId,
    postCommitAuthority: provenance.authority,
    ...(context?.signal ? { signal: context.signal } : {}),
  });
  throwIfDurableWorkflowAborted(context);
  await completeDurableWorkflowRun(port, run, {
    ...(result ?? {}),
    workflow: "chat.post_commit.effect",
    status: "completed",
    parentRunId: payload.parentRunId,
    postCommitGenerationId: payload.postCommitGenerationId,
    effect: payload.input.effect,
    workspaceId: payload.input.workspaceId,
    sessionId: payload.input.sessionId,
    turnId: payload.input.turnId,
    deliverySemantics: "at_least_once",
  });
}

async function assertGeneralChatPostCommitEffectProvenance(
  port: DurableChatPostCommitEffectWorkflowPort,
  run: DurableRunRecord,
  payload: GeneralChatPostCommitEffectWorkflowPayload,
): Promise<{
  parentPayload: DurableChatTurnExecutionPayload;
  trace: ChatTurnTraceRecord;
  authority: ChatPostCommitEffectAuthorityContext;
}> {
  const parent = await port.storage.durableRuns.getRun(payload.parentRunId);
  const parentPayload = parseDurableChatTurnPayload(parent);
  if (
    !parentPayload ||
    parentPayload.sessionId !== payload.input.sessionId ||
    parentPayload.turnId !== payload.input.turnId
  ) {
    throw new Error(`Durable Chat post-commit effect ${run.runId} does not match its parent Chat provenance.`);
  }
  const pending = readGeneralChatPostCommitPendingMarker(parent);
  const completed = parent.metadata?.generalChatPostCommit as
    | {
        generationId?: unknown;
        durableEffectRunIds?: Record<string, unknown>;
      }
    | undefined;
  const linkedRunId =
    pending?.generationId === payload.postCommitGenerationId
      ? pending.durableEffectRunIds[payload.input.effect]
      : completed?.generationId === payload.postCommitGenerationId
        ? completed.durableEffectRunIds?.[payload.input.effect]
        : undefined;
  if (linkedRunId !== run.runId) {
    throw new Error(`Durable Chat post-commit effect ${run.runId} is not linked from its parent generation.`);
  }
  const trace = await port.storage.chatTurnTraces.get(payload.input.turnId);
  const traceWorkspaceId = trace.guidance?.workspaceId?.trim() || "default";
  const metadataChildAdmission = run.metadata?.childAdmission;
  const metadataEligibility = run.metadata?.postCommitEligibility;
  if (
    trace.sessionId !== payload.input.sessionId ||
    traceWorkspaceId !== payload.input.workspaceId ||
    run.metadata?.parentRunId !== payload.parentRunId ||
    run.metadata?.postCommitGenerationId !== payload.postCommitGenerationId ||
    run.metadata?.effect !== payload.input.effect ||
    run.metadata?.workspaceId !== payload.input.workspaceId ||
    run.metadata?.sessionId !== payload.input.sessionId ||
    run.metadata?.turnId !== payload.input.turnId ||
    !isPostCommitChildAdmissionIdentity(metadataChildAdmission) ||
    !samePostCommitChildAdmission(metadataChildAdmission, payload.childAdmission) ||
    !isPostCommitEligibility(metadataEligibility) ||
    !samePostCommitEligibility(metadataEligibility, payload.postCommitEligibility)
  ) {
    throw new Error(`Durable Chat post-commit effect ${run.runId} has inconsistent workspace/session/turn provenance.`);
  }
  return {
    parentPayload,
    trace,
    authority: {
      parent: {
        admissionId: parentPayload.admissionId,
        sessionIncarnationId: parentPayload.sessionIncarnationId,
        workspaceId: parentPayload.workspaceId,
        sessionId: parentPayload.sessionId,
        turnId: parentPayload.turnId,
        aggregateRevision: parentPayload.admissionAggregateRevision,
        controllerGeneration: parentPayload.admissionControllerGeneration,
        materialSha256: parentPayload.admissionMaterialSha256,
      },
      child: payload.childAdmission,
      childDurableClaim: {
        durableRunId: run.runId,
        leaseOwnerId: run.leaseOwnerId!,
        attemptCount: run.attemptCount,
      },
      postCommitEligibility: payload.postCommitEligibility,
    },
  };
}

async function hydrateGeneralChatPostCommitEffectInput(
  port: DurableChatPostCommitEffectWorkflowPort,
  input: GeneralChatPostCommitDurableEffectInput,
  provenance: {
    parentPayload: DurableChatTurnExecutionPayload;
    trace: ChatTurnTraceRecord;
    authority: ChatPostCommitEffectAuthorityContext;
  },
): Promise<GeneralChatPostCommitDurableEffectExecutionInput> {
  if (input.effect === "memory_maintenance") {
    return { ...input, postCommitEligibility: provenance.authority.postCommitEligibility };
  }
  const userMessage = await port.storage.chatMessages.get(provenance.parentPayload.userMessageId);
  const assistantMessage = provenance.trace.assistantMessageId
    ? await port.storage.chatMessages.get(provenance.trace.assistantMessageId)
    : undefined;
  if (
    userMessage?.role !== "user" ||
    userMessage.sessionId !== input.sessionId ||
    assistantMessage?.role !== "assistant" ||
    assistantMessage.sessionId !== input.sessionId ||
    !assistantMessage.content.trim()
  ) {
    throw new Error(`Durable Chat post-commit ${input.effect} cannot hydrate its canonical user/assistant transcript.`);
  }
  return {
    ...input,
    userText: userMessage.content,
    assistantText: assistantMessage.content,
    postCommitEligibility: provenance.authority.postCommitEligibility,
  };
}

function samePostCommitChildAdmission(
  left: PostCommitChildAdmissionIdentity,
  right: PostCommitChildAdmissionIdentity,
): boolean {
  return (
    left.admissionId === right.admissionId &&
    left.sessionIncarnationId === right.sessionIncarnationId &&
    left.workspaceId === right.workspaceId &&
    left.sessionId === right.sessionId &&
    left.aggregateRevision === right.aggregateRevision &&
    left.controllerGeneration === right.controllerGeneration &&
    left.actorKind === right.actorKind &&
    left.actorId === right.actorId &&
    left.operation === right.operation &&
    left.materialSha256 === right.materialSha256
  );
}

function samePostCommitEligibility(left: PostCommitEligibility, right: PostCommitEligibility): boolean {
  return (
    left.version === right.version &&
    left.autonomyEnabledAtParentSettlement === right.autonomyEnabledAtParentSettlement &&
    left.evalIntegrityTurn === right.evalIntegrityTurn &&
    left.humanSession === right.humanSession
  );
}

export async function executeGeneralChatPostCommit(
  host: DurableChatTurnWorkflowHost,
  run: DurableRunRecord,
  progress?: GeneralChatPostCommitProgress,
): Promise<Record<string, unknown>> {
  const payload = parseDurableChatTurnPayload(run);
  if (!payload) {
    throw new Error("Durable chat run payload is invalid or incomplete.");
  }
  const heartbeatIdentity = readExactSystemHeartbeatExecutionIdentity(run, payload);
  const userMessage = await host.storage.chatMessages.get(payload.userMessageId);
  if (heartbeatIdentity && userMessage) {
    throw new Error(`System heartbeat ${run.runId} post-commit found a persisted input message.`);
  }
  if (heartbeatIdentity) {
    await repairIncompleteSystemHeartbeatFailedTrace(host, run, payload);
  }
  const recoveryTrace = await validateCommittedDurableChatTurnRecoveryTrace(
    host,
    payload,
    run.runId,
    userMessage,
    run,
    {
      allowFailedPartialWithoutOutput: true,
    },
  );
  if (recoveryTrace.outcome !== "valid") {
    throw new Error(
      recoveryTrace.outcome === "invalid"
        ? recoveryTrace.reason
        : `Durable Chat post-commit requires a committed resting trace ${payload.turnId}.`,
    );
  }
  const trace = recoveryTrace.trace;
  const heartbeatDecision = heartbeatIdentity
    ? readExactSystemHeartbeatExecutionDecision(run, heartbeatIdentity)
    : undefined;
  if (heartbeatIdentity && trace.status === "completed" && !heartbeatDecision) {
    throw new Error(`System heartbeat ${run.runId} post-commit is missing its exact decision evidence.`);
  }
  if (progress && trace.status !== progress.targetTraceStatus) {
    throw new Error(
      `Durable Chat post-commit generation ${progress.generationId} targets ${progress.targetTraceStatus}, but the canonical trace is ${trace.status}.`,
    );
  }
  const assistantMessageId = trace.assistantMessageId;
  const assistantMessage = assistantMessageId ? await host.storage.chatMessages.get(assistantMessageId) : undefined;
  const toolRuns = await host.storage.chatToolRuns.listByTurn(payload.turnId);
  const hydratedTrace: ChatTurnTraceRecord = { ...trace, toolRuns };
  const workspaceId = trace.guidance?.workspaceId?.trim() || "default";
  const autonomous = isAutonomousTurnRequest(payload.request);
  const hasTranscript = Boolean(
    !heartbeatIdentity &&
    isChatTurnTerminalStatus(trace.status) &&
    userMessage?.role === "user" &&
    assistantMessage?.role === "assistant" &&
    assistantMessage.content.trim().length > 0,
  );
  const delegatedChild = Boolean(!heartbeatIdentity && userMessage?.parentDelegationStepId);
  const completed = trace.status === "completed";
  const transcriptCompleted = hasTranscript && completed;
  if (transcriptCompleted && !progress) {
    throw new Error("Completed Chat post-commit effects require the canonical durable progress owner.");
  }
  const runEffect = async (
    effect: GeneralChatPostCommitEffect,
    applicable: boolean,
    callback: () => void | Promise<void>,
  ): Promise<"reconciled" | "already_reconciled" | "not_applicable"> => {
    if (!applicable) {
      if (progress) {
        await progress.runEffect(effect, () => undefined);
      }
      return "not_applicable";
    }
    if (!progress) {
      throw new Error(`Chat post-commit effect ${effect} requires the canonical durable progress owner.`);
    }
    return (await progress.runEffect(effect, callback)) ? "reconciled" : "already_reconciled";
  };
  const enqueueDurableEffect = async (
    input: GeneralChatPostCommitDurableEffectInput,
    applicable: boolean,
  ): Promise<"durably_enqueued" | "already_enqueued" | "not_applicable"> => {
    if (!applicable) {
      if (progress) {
        await progress.runEffect(input.effect, () => undefined);
      }
      return "not_applicable";
    }
    if (!progress) {
      throw new Error(`Chat post-commit effect ${input.effect} requires the canonical durable progress owner.`);
    }
    return (await progress.enqueueDurableEffect(input)) ? "durably_enqueued" : "already_enqueued";
  };

  const capabilityGap = await runEffect(
    "capability_gap",
    !heartbeatIdentity && (hasTranscript || trace.status === "waiting_for_approval"),
    async () => {
      await host.recordCapabilityGapFromTrace({
        sessionId: payload.sessionId,
        turnId: payload.turnId,
        content: userMessage!.content,
        trace: hydratedTrace,
      });
    },
  );
  const captureNaturalChatMemoryIntent = host.captureNaturalChatMemoryIntent?.bind(host);
  const learnedMemoryUser = await runEffect(
    "learned_memory_user",
    transcriptCompleted &&
      !delegatedChild &&
      !autonomous &&
      userMessage?.sourceAuthority === "operator" &&
      userMessage.actorType === "user" &&
      Boolean(trace.guidance?.workspaceId?.trim()) &&
      Boolean(captureNaturalChatMemoryIntent),
    async () => {
      await captureNaturalChatMemoryIntent!({
        workspaceId: trace.guidance!.workspaceId!,
        sessionId: payload.sessionId,
        turnId: payload.turnId,
        messageId: userMessage!.messageId,
        content: userMessage!.content,
      });
    },
  );
  await progress?.runEffect("learned_memory_assistant", () => undefined);
  const learnedMemoryAssistant = "not_applicable" as const;
  const commitmentsInput: GeneralChatPostCommitDurableEffectInput = {
    effect: "commitments",
    sessionId: payload.sessionId,
    workspaceId,
    turnId: payload.turnId,
    autonomous,
  };
  const commitments = await enqueueDurableEffect(commitmentsInput, transcriptCompleted);
  const backgroundReviewInput: GeneralChatPostCommitDurableEffectInput = {
    effect: "background_review",
    sessionId: payload.sessionId,
    workspaceId,
    turnId: payload.turnId,
    delegatedChild,
    autonomous,
  };
  const backgroundReview = await enqueueDurableEffect(backgroundReviewInput, transcriptCompleted);
  const memoryMaintenanceInput: GeneralChatPostCommitDurableEffectInput = {
    effect: "memory_maintenance",
    sessionId: payload.sessionId,
    workspaceId,
    turnId: payload.turnId,
    delegatedChild,
  };
  const memoryMaintenance = await enqueueDurableEffect(memoryMaintenanceInput, transcriptCompleted);
  await progress?.runEffect("memory_prewarm", () => undefined);
  const memoryPrewarm = "not_applicable" as const;
  const realtimeApplicable = heartbeatIdentity
    ? trace.status === "completed" && heartbeatDecision?.decision.notify === true
    : hasTranscript || isDurableChatWaitingStatus(trace.status);
  const publishThreadUpdate = async (): Promise<void> => {
    if (heartbeatIdentity) {
      if (
        !heartbeatDecision?.decision.notify ||
        !assistantMessage ||
        assistantMessage.messageId !== payload.assistantMessageId
      ) {
        throw new Error(`System heartbeat ${run.runId} cannot publish an unbound message invalidation.`);
      }
      await host.publishRealtime(
        "chat_heartbeat_message_committed",
        "chat",
        {
          type: "chat_heartbeat_message_committed",
          sessionId: payload.sessionId,
          turnId: payload.turnId,
          assistantMessageId: payload.assistantMessageId,
          occurrenceId: heartbeatIdentity.occurrenceId,
          ...(progress
            ? {
                [IDEMPOTENT_REALTIME_ENVELOPE_KEY]: {
                  deliveryId: `${run.runId}:${progress.generationId}:heartbeat-message:${payload.assistantMessageId}`,
                  occurredAt: progress.requestedAt,
                },
              }
            : {}),
        },
        buildChatTurnRealtimeOptions({
          sessionId: payload.sessionId,
          turnId: payload.turnId,
          runId: run.runId,
        }),
      );
      return;
    }
    await host.publishRealtime(
      "chat_thread_updated",
      "chat",
      {
        type: payload.threadEventType,
        sessionId: payload.sessionId,
        turnId: payload.turnId,
        activeLeafTurnId: payload.turnId,
        ...(progress
          ? {
              [IDEMPOTENT_REALTIME_ENVELOPE_KEY]: {
                deliveryId: `${run.runId}:${progress.generationId}:chat-thread-updated`,
                occurredAt: progress.requestedAt,
              },
            }
          : {}),
      },
      buildChatTurnRealtimeOptions({ sessionId: payload.sessionId, turnId: payload.turnId }),
    );
  };
  let realtime: "reconciled" | "already_reconciled" | "not_applicable";
  if (!realtimeApplicable) {
    await progress?.runEffect("realtime", () => undefined);
    realtime = "not_applicable";
  } else if (!progress) {
    throw new Error("Chat post-commit realtime delivery requires the canonical durable progress owner.");
  } else {
    realtime = (await progress.publishEffect("realtime", publishThreadUpdate)) ? "reconciled" : "already_reconciled";
  }
  const agentEnd = await runEffect("agent_end", !heartbeatIdentity, async () => {
    await enqueueAgentEndHook(host, {
      workspaceId,
      sessionId: payload.sessionId,
      turnId: payload.turnId,
      status: trace.status,
      toolRunCount: toolRuns.length,
      stream: true,
      repaired: Boolean(trace.completion?.repaired),
      runId: run.runId,
      taskId: trace.orchestration ? `chat-orchestration:${payload.turnId}` : undefined,
      approvalId: toolRuns.find((toolRun) => toolRun.approvalId)?.approvalId,
      providerId: trace.routing?.effectiveProviderId ?? trace.routing?.primaryProviderId,
      model: trace.routing?.effectiveModel ?? trace.model,
    });
  });

  return {
    turnId: payload.turnId,
    status: trace.status,
    agentEnd,
    learnedMemory: {
      user: learnedMemoryUser,
      assistant: learnedMemoryAssistant,
    },
    capabilityGap,
    realtime,
    commitments,
    memoryMaintenance,
    memoryPrewarm,
    backgroundReview,
  };
}

function isExactSystemHeartbeatCompletion(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const completion = value as Record<string, unknown>;
  return (
    Object.keys(completion).sort().join(",") === "repaired,status" &&
    completion.status === "complete" &&
    completion.repaired === false
  );
}

function isDurableChatStreamContinuation(run: DurableRunRecord, payload: DurableChatTurnExecutionPayload): boolean {
  if ((payload.userInputResponses?.length ?? 0) > 0 || run.attemptCount > 0) {
    return true;
  }
  // A fresh first claim writes startedAt and leaseHeartbeatAt from the same
  // timestamp. Resume, wake, and lease takeover retain the original startedAt
  // while installing a new lease heartbeat, giving us durable continuation
  // truth even after retained stream events have expired.
  return Boolean(run.startedAt && run.leaseHeartbeatAt && run.startedAt !== run.leaseHeartbeatAt);
}

/** Read the persisted assistant text for a completed durable chat turn, if any. */
async function readDurableChatTurnAssistantText(
  host: DurableChatTurnWorkflowHost,
  payload: DurableChatTurnExecutionPayload,
): Promise<string | undefined> {
  return (await readDurableChatTurnAssistantOutput(host, payload)).assistantText;
}

async function readAutonomousChatAssistantText(
  host: DurableChatTurnWorkflowHost,
  run: DurableRunRecord,
  payload: DurableChatTurnExecutionPayload,
): Promise<string | undefined> {
  const durableOutput = typeof run.metadata?.outputText === "string" ? run.metadata.outputText.trim() : "";
  return durableOutput || (await readDurableChatTurnAssistantText(host, payload));
}

async function readDurableChatTurnAssistantOutput(
  host: DurableChatTurnWorkflowHost,
  payload: DurableChatTurnExecutionPayload,
): Promise<{ assistantText?: string; trace?: ChatTurnTraceRecord }> {
  const trace = await readDurableChatTurnTrace(host, payload.turnId);
  const assistantMessageId = trace?.assistantMessageId ?? payload.assistantMessageId;
  if (!assistantMessageId) {
    return { trace };
  }
  const content = (await host.storage.chatMessages.get(assistantMessageId))?.content?.trim();
  return { assistantText: content ? content : undefined, trace };
}

async function readDurableChatTurnTrace(
  host: DurableChatTurnWorkflowHost,
  turnId: string,
): Promise<ChatTurnTraceRecord | undefined> {
  try {
    return await host.storage.chatTurnTraces.get(turnId);
  } catch (error) {
    if (!(error instanceof NotFoundError)) {
      throw error;
    }
    return undefined;
  }
}

type DurableChatRecoveryTraceValidation =
  | { outcome: "not_resting"; trace?: ChatTurnTraceRecord }
  | { outcome: "valid"; trace: ChatTurnTraceRecord }
  | { outcome: "invalid"; reason: string };

async function validateCommittedDurableChatTurnRecoveryTrace(
  host: DurableChatTurnWorkflowHost,
  payload: DurableChatTurnExecutionPayload,
  expectedRunId: string,
  observedUserMessage?: { role?: unknown; sessionId?: unknown },
  observedRun?: DurableRunRecord,
  options: { allowFailedPartialWithoutOutput?: boolean; resumeSettledFanout?: boolean } = {},
): Promise<DurableChatRecoveryTraceValidation> {
  const storage = host.storage;
  let heartbeatIdentity: ExactSystemHeartbeatExecutionIdentity | undefined;
  let durableRun: DurableRunRecord;
  try {
    durableRun = observedRun ?? (await storage.durableRuns.getRun(expectedRunId));
    heartbeatIdentity = readExactSystemHeartbeatExecutionIdentity(durableRun, payload as DurableChatTurnPayload);
  } catch {
    return { outcome: "invalid", reason: "Durable Chat recovery has malformed execution identity evidence." };
  }
  const trace = await readDurableChatTurnTrace(host, payload.turnId);
  const userMessage = observedUserMessage ?? (await storage.chatMessages.get(payload.userMessageId));
  if (heartbeatIdentity) {
    if (userMessage) {
      return { outcome: "invalid", reason: "System heartbeat recovery cannot contain a persisted input message." };
    }
  } else {
    const userMessageError = validateDurableChatLinkedUserMessage(userMessage, payload);
    if (userMessageError) {
      return { outcome: "invalid", reason: userMessageError };
    }
  }
  if (!trace) {
    return { outcome: "not_resting" };
  }
  if (trace.durable?.runId && trace.durable.runId !== expectedRunId) {
    return {
      outcome: "invalid",
      reason: "Persisted Chat trace does not match the current durable run linkage.",
    };
  }
  if (trace.sessionId !== payload.sessionId || trace.userMessageId !== payload.userMessageId) {
    return {
      outcome: "invalid",
      reason: "Persisted Chat resting trace does not match the durable run session/user linkage.",
    };
  }
  if (!isChatTurnTerminalStatus(trace.status) && !isDurableChatWaitingStatus(trace.status)) {
    return { outcome: "not_resting", trace };
  }
  if (trace.assistantMessageId && trace.assistantMessageId !== payload.assistantMessageId) {
    return {
      outcome: "invalid",
      reason: "Persisted assistant output does not match the durable Chat run linkage.",
    };
  }
  const assistantMessage = trace.assistantMessageId
    ? await storage.chatMessages.get(trace.assistantMessageId)
    : undefined;
  if (heartbeatIdentity) {
    let heartbeatDecision: ExactSystemHeartbeatExecutionDecision | undefined;
    try {
      heartbeatDecision = readExactSystemHeartbeatExecutionDecision(durableRun, heartbeatIdentity);
    } catch {
      return { outcome: "invalid", reason: "System heartbeat recovery has invalid decision evidence." };
    }
    if (trace.status === "completed") {
      if (!heartbeatDecision) {
        // A legacy/crashed producer may have committed the trace before its
        // receipt. Re-enter the provider under the bounded durable retry path;
        // never finalize an unreconstructable completed heartbeat.
        return { outcome: "not_resting", trace };
      }
      if (!isExactSystemHeartbeatCompletion(trace.completion)) {
        return { outcome: "not_resting", trace };
      }
      if (!heartbeatDecision.decision.notify) {
        if (assistantMessage) {
          return { outcome: "invalid", reason: "Silent system heartbeat recovery contains visible output." };
        }
      } else if (
        !assistantMessage ||
        assistantMessage.sessionId !== payload.sessionId ||
        assistantMessage.role !== "assistant" ||
        assistantMessage.actorType !== "system" ||
        assistantMessage.actorId !== "system-heartbeat" ||
        assistantMessage.content !== heartbeatDecision.decision.normalizedMessage
      ) {
        return { outcome: "invalid", reason: "System heartbeat recovery output conflicts with its decision." };
      }
      return { outcome: "valid", trace };
    }
    if (heartbeatDecision) {
      return { outcome: "invalid", reason: "Non-completed system heartbeat recovery contains decision evidence." };
    }
    if (assistantMessage) {
      return { outcome: "invalid", reason: "Non-completed system heartbeat recovery contains visible output." };
    }
    if (
      trace.status === "partial" ||
      trace.status === "waiting_for_tool" ||
      trace.status === "waiting_for_user_input"
    ) {
      return { outcome: "not_resting", trace };
    }
    if (trace.status === "waiting_for_approval") {
      const toolRuns = await storage.chatToolRuns.listByTurn(payload.turnId);
      if (!hasDurableChatWaitingEvidence(trace, toolRuns)) {
        return {
          outcome: "invalid",
          reason: `Durable Chat trace ${payload.turnId} lacks canonical evidence for ${trace.status}.`,
        };
      }
    }
    return { outcome: "valid", trace };
  }
  if (assistantMessage && (assistantMessage.role !== "assistant" || assistantMessage.sessionId !== payload.sessionId)) {
    return {
      outcome: "invalid",
      reason: "Persisted assistant output does not match the durable Chat run linkage.",
    };
  }
  if (
    (trace.status === "completed" || trace.status === "partial") &&
    (!assistantMessage || trace.assistantMessageId !== payload.assistantMessageId)
  ) {
    // Older partial-turn failures could commit the trace without an answer.
    // Only the general finalizer may settle that exact no-output failure; the
    // execution and autonomous recovery paths still require assistant output.
    const noOutputFailure =
      options.allowFailedPartialWithoutOutput &&
      trace.status === "partial" &&
      !assistantMessage &&
      trace.assistantMessageId === payload.assistantMessageId &&
      trace.durable?.runId === durableRun.runId &&
      (await isCheckpointAnchoredFailedPartialWithoutOutput(host, payload, durableRun));
    if (!noOutputFailure) {
      return {
        outcome: "invalid",
        reason: "Completed durable Chat trace is missing its linked assistant output.",
      };
    }
  }
  if (isDurableChatWaitingStatus(trace.status)) {
    const toolRuns = await storage.chatToolRuns.listByTurn(payload.turnId);
    // An exact child wake resumes the original parent/tool. The runner refreshes
    // its retained aggregate output before synthesis under the fresh live claim.
    // General recovery/post-commit validation still treats this trace as resting.
    if (
      options.resumeSettledFanout &&
      trace.status === "waiting_for_tool" &&
      (await hasDurableFanoutWaitingEvidence(storage, durableRun, trace, toolRuns, { requireSettled: true }))
    ) {
      return { outcome: "not_resting", trace };
    }
    const hasEvidence =
      trace.status === "waiting_for_tool" && trace.routing?.confirmedDelegation
        ? await hasConfirmedDelegationWaitingEvidence(storage, durableRun, trace)
        : hasDurableChatWaitingEvidence(trace, toolRuns) ||
          (trace.status === "waiting_for_tool" &&
            (await hasDurableFanoutWaitingEvidence(storage, durableRun, trace, toolRuns)));
    if (!hasEvidence) {
      return {
        outcome: "invalid",
        reason: `Durable Chat trace ${payload.turnId} lacks canonical evidence for ${trace.status}.`,
      };
    }
  }
  return { outcome: "valid", trace };
}

async function isCheckpointAnchoredFailedPartialWithoutOutput(
  host: DurableChatTurnWorkflowHost,
  payload: DurableChatTurnExecutionPayload,
  run: DurableRunRecord,
): Promise<boolean> {
  const storage = host.storage;
  if (payload.version !== "chat.turn.execute.v2" || run.status !== "failed") return false;
  const checkpoint = await storage.durableRuns.getLatestCheckpointByKind(run.runId, "run_failed");
  if (
    !checkpoint ||
    checkpoint.runId !== run.runId ||
    checkpoint.checkpointKind !== "run_failed" ||
    hasChatTurnTerminalOutputEvidence(run.metadata, checkpoint.state) ||
    (await storage.chatMessages.get(payload.assistantMessageId))
  ) {
    return false;
  }
  try {
    const { material } = verifyCheckpointAnchoredChatTurnRuntimeAuthority(run.metadata, checkpoint.state);
    return (
      material.runId === run.runId &&
      material.turnId === payload.turnId &&
      material.transitionKind === "terminal" &&
      material.durableStatus === "failed" &&
      material.traceStatus === "partial" &&
      material.terminalOutput === null
    );
  } catch {
    return false;
  }
}

function validateDurableChatLinkedUserMessage(
  userMessage: { role?: unknown; sessionId?: unknown } | undefined,
  payload: DurableChatTurnExecutionPayload,
): string | undefined {
  if (!userMessage) {
    return "Durable Chat recovery is missing its linked user message.";
  }
  if (userMessage.role !== "user" || userMessage.sessionId !== payload.sessionId) {
    return "Durable Chat recovery linked user message is not a user message in the payload session.";
  }
  return undefined;
}

function isDurableChatWaitingStatus(
  status: ChatTurnTraceRecord["status"],
): status is "waiting_for_approval" | "waiting_for_user_input" | "waiting_for_tool" {
  return status === "waiting_for_approval" || status === "waiting_for_user_input" || status === "waiting_for_tool";
}

/** Tool-run states an approval-gated run reaches once its approval has been answered and acted on. */
const APPROVAL_RESOLVED_TOOL_RUN_STATUSES: ReadonlySet<string> = new Set(["executed", "failed", "blocked"]);

function hasDurableChatWaitingEvidence(trace: ChatTurnTraceRecord, toolRuns: ChatTurnTraceRecord["toolRuns"]): boolean {
  if (trace.status === "waiting_for_user_input") {
    return Boolean(
      trace.pendingUserInput?.promptId?.trim() &&
      trace.pendingUserInput.turnId === trace.turnId &&
      trace.pendingUserInput.question?.trim(),
    );
  }
  if (trace.status === "waiting_for_approval") {
    const linked = toolRuns.filter((toolRun) => isDurableChatWaitToolRunLinked(toolRun, trace));
    if (linked.some((toolRun) => toolRun.status === "approval_required" && Boolean(toolRun.approvalId?.trim()))) {
      return true;
    }
    // An approval answered before the wait committed has already executed (or failed) its action,
    // so the run the turn parked on, its latest, is no longer approval_required. It is still the
    // approval this turn waits on, and the linked Chat wake resumes it.
    const parkedOn = linked.reduce<(typeof linked)[number] | undefined>(
      (latest, toolRun) => (!latest || toolRun.startedAt > latest.startedAt ? toolRun : latest),
      undefined,
    );
    return Boolean(parkedOn?.approvalId?.trim() && APPROVAL_RESOLVED_TOOL_RUN_STATUSES.has(parkedOn.status));
  }
  return toolRuns.some(
    (toolRun) => isDurableChatWaitToolRunLinked(toolRun, trace) && toolRun.status === "started" && !toolRun.finishedAt,
  );
}

function isDurableChatWaitToolRunLinked(
  toolRun: ChatTurnTraceRecord["toolRuns"][number],
  trace: ChatTurnTraceRecord,
): boolean {
  return toolRun.turnId === trace.turnId && toolRun.sessionId === trace.sessionId;
}

/**
 * Detect a structured `{ notify: boolean }` signal in an autonomous turn's
 * assistant output. Used by `deliverMode:"on_notify"` (cron) and — per the
 * shared convention — the heartbeat path: a turn is "silent" unless it opts in
 * by emitting `notify: true`. Absent/unparseable ⇒ no notify.
 *
 * Parsing is deliberately strict to avoid false-positive delivery from the word
 * "notify" appearing in prose or tool-call arguments:
 *  1. Parse the (trimmed) assistant text as JSON; honor only a top-level
 *     `notify === true` on an object.
 *  2. If that fails (the model wrapped the JSON in prose), fall back to a strict
 *     *quoted-key* match `"notify": true` — the JSON object shape, not bare
 *     `notify: true` / `notify=true` in prose.
 * The previous broad `\bnotify\s*[:=]\s*true` prose fallback is intentionally
 * dropped: it matched arbitrary prose and tool args and could mis-trigger
 * delivery of a silent turn.
 */
export function parseAutonomousNotifySignal(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return (parsed as Record<string, unknown>).notify === true;
    }
  } catch {
    // Not pure JSON — fall through to the strict quoted-key fallback below.
  }
  return /"notify"\s*:\s*true\b/.test(trimmed);
}

/**
 * After an autonomous (`metadata.autonomous`) chat turn completes, route its
 * assistant reply to the configured channel via a durable `connector.delivery`
 * run. Honors `deliverMode:"on_notify"` (deliver only when the output signals
 * `notify`). No-op for non-autonomous turns, missing channels, or empty output.
 */
export async function maybeEnqueueAutonomousDelivery(
  host: DurableChatTurnWorkflowHost,
  run: DurableRunRecord,
  payload: DurableChatTurnExecutionPayload,
): Promise<string | undefined> {
  if (!run.metadata?.autonomous) {
    return undefined;
  }
  const currentRun = await readCurrentDurableRun(host, run);
  if (currentRun.status !== "completed" || !hasAutonomousChatPostCommitPending(currentRun)) {
    return undefined;
  }
  const heartbeatIdentity = readExactSystemHeartbeatExecutionIdentity(currentRun, payload as DurableChatTurnPayload);
  if (heartbeatIdentity) {
    if (!readExactSystemHeartbeatExecutionDecision(currentRun, heartbeatIdentity)) {
      throw new Error(`System heartbeat ${currentRun.runId} is missing its exact decision evidence.`);
    }
    return undefined;
  }
  const autonomous = (currentRun.metadata as { autonomous?: AutonomousTurnMetadata } | undefined)?.autonomous;
  if (!autonomous || typeof autonomous !== "object") {
    return undefined;
  }
  const deliveryChannel = autonomous.deliveryChannel;
  if (!deliveryChannel?.channelKey || typeof host.enqueueAutonomousChannelDelivery !== "function") {
    return undefined;
  }
  const assistantText = await readAutonomousChatAssistantText(host, currentRun, payload);
  if (!assistantText) {
    return undefined;
  }
  if (autonomous.deliverMode === "on_notify" && !parseAutonomousNotifySignal(assistantText)) {
    return undefined;
  }
  return host.enqueueAutonomousChannelDelivery({
    runId: currentRun.runId,
    sessionId: payload.sessionId,
    turnId: payload.turnId,
    assistantText,
    deliveryChannel,
    systemActorId: autonomous.systemActorId,
    reason: autonomous.reason,
    commitmentId: autonomous.commitmentId,
    ...(currentRun.metadata?.cronAdmission ? { cronAdmission: currentRun.metadata.cronAdmission } : {}),
  });
}

async function readCurrentDurableRun(
  host: DurableChatTurnWorkflowHost,
  run: DurableRunRecord,
): Promise<DurableRunRecord> {
  try {
    return await host.storage.durableRuns.getRun(run.runId);
  } catch (error) {
    if (!(error instanceof NotFoundError)) {
      throw error;
    }
  }
  return run;
}

/**
 * Compatibility cleanup for pre-occurrence heartbeat turns that persisted seed
 * transcript rows. Exact occurrence heartbeats never enter this path: their
 * producer atomically omits silent output and persists notifying output as a
 * system-authored assistant message without creating a user row or branch leaf.
 */
export async function maybeCleanupSilentHeartbeatTurn(
  host: DurableChatTurnWorkflowHost,
  run: DurableRunRecord,
  payload: DurableChatTurnExecutionPayload,
): Promise<SilentHeartbeatCleanupResult> {
  if (!run.metadata?.autonomous) {
    return { status: "not_required" };
  }
  const currentRun = await readCurrentDurableRun(host, run);
  if (currentRun.status !== "completed" || !hasAutonomousChatPostCommitPending(currentRun)) {
    return { status: "not_required" };
  }
  const heartbeatIdentity = readExactSystemHeartbeatExecutionIdentity(currentRun, payload as DurableChatTurnPayload);
  if (heartbeatIdentity) {
    if (!readExactSystemHeartbeatExecutionDecision(currentRun, heartbeatIdentity)) {
      throw new Error(`System heartbeat ${currentRun.runId} is missing its exact decision evidence.`);
    }
    return { status: "not_required" };
  }
  const autonomous = (currentRun.metadata as { autonomous?: AutonomousTurnMetadata } | undefined)?.autonomous;
  if (autonomous?.kind !== "heartbeat" || typeof host.cleanupSilentHeartbeatTurn !== "function") {
    return { status: "not_required" };
  }
  const assistantText = await readAutonomousChatAssistantText(host, currentRun, payload);
  // Notifying heartbeats stay visible (the user is meant to see them). Only a
  // silent (no-notify / empty) heartbeat is pruned.
  if (assistantText && parseAutonomousNotifySignal(assistantText)) {
    return { status: "not_required" };
  }
  return host.cleanupSilentHeartbeatTurn({
    sessionId: payload.sessionId,
    turnId: payload.turnId,
    userMessageId: payload.userMessageId,
    assistantMessageId: payload.assistantMessageId,
    ...(payload.parentTurnId ? { parentTurnId: payload.parentTurnId } : {}),
  });
}

export async function executeAutonomousChatPostCommit(
  host: DurableChatTurnWorkflowHost,
  run: DurableRunRecord,
  context?: DurableWorkflowExecutionContext,
): Promise<Record<string, unknown>> {
  throwIfDurableWorkflowAborted(context);
  const payload = parseDurableChatTurnPayload(run);
  if (!payload) {
    throw new Error(`Autonomous Chat post-commit recovery payload is invalid for run ${run.runId}.`);
  }
  const currentRun = await readCurrentDurableRun(host, run);
  throwIfDurableWorkflowAborted(context);
  if (currentRun.status !== "completed" || !hasAutonomousChatPostCommitPending(currentRun)) {
    return {
      delivery: { status: "skipped", reason: "parent_not_pending" },
      heartbeatCleanup: { status: "not_required" },
    };
  }
  const heartbeatIdentity = readExactSystemHeartbeatExecutionIdentity(currentRun, payload);
  if (heartbeatIdentity) {
    const evidence = readExactSystemHeartbeatExecutionDecision(currentRun, heartbeatIdentity);
    if (!evidence) {
      throw new Error(`System heartbeat ${currentRun.runId} is missing its exact decision evidence.`);
    }
    const notifyAttention = host.notifyHeartbeatAttention?.bind(host);
    const delivery =
      evidence.decision.notify && notifyAttention
        ? await notifyAttention({
            workspaceId: payload.workspaceId,
            sessionId: payload.sessionId,
            turnId: payload.turnId,
            occurrenceId: heartbeatIdentity.occurrenceId,
          })
        : { status: "skipped", reason: "system_heartbeat_inline_output" };
    return {
      delivery,
      heartbeatCleanup: { status: "not_required" },
    };
  }
  const autonomous = (currentRun.metadata as { autonomous?: AutonomousTurnMetadata } | undefined)?.autonomous;
  const assistantText = await readAutonomousChatAssistantText(host, currentRun, payload);
  const hasDeliveryChannel = Boolean(autonomous?.deliveryChannel?.channelKey?.trim());
  const notifyRequested = Boolean(assistantText && parseAutonomousNotifySignal(assistantText));
  const deliveryIntended = Boolean(
    autonomous && hasDeliveryChannel && assistantText && (autonomous.deliverMode !== "on_notify" || notifyRequested),
  );
  throwIfDurableWorkflowAborted(context);
  const deliveryRunId = await maybeEnqueueAutonomousDelivery(host, currentRun, payload);
  if (deliveryIntended && !deliveryRunId) {
    throw new Error(`Autonomous Chat delivery could not be durably enqueued for run ${run.runId}.`);
  }
  const cleanupRequired = autonomous?.kind === "heartbeat" && !notifyRequested;
  if (cleanupRequired && typeof host.cleanupSilentHeartbeatTurn !== "function") {
    throw new Error(`Silent heartbeat cleanup host is unavailable for run ${run.runId}.`);
  }
  throwIfDurableWorkflowAborted(context);
  const cleanup = await maybeCleanupSilentHeartbeatTurn(host, run, payload);
  if (cleanup.status === "retryable_failure") {
    throw new Error(`Silent heartbeat cleanup did not commit for run ${run.runId}.`);
  }
  const skippedReason = !autonomous
    ? "not_autonomous"
    : !hasDeliveryChannel
      ? "delivery_not_configured"
      : !assistantText
        ? "empty_output"
        : "notify_not_requested";
  return {
    delivery: deliveryRunId
      ? { status: "enqueued", runId: deliveryRunId }
      : { status: "skipped", reason: skippedReason },
    heartbeatCleanup: cleanupRequired ? cleanup : { status: "not_required" },
  };
}

async function isDurableChatTurnRecoverable(
  host: DurableChatTurnWorkflowHost,
  run: DurableRunRecord,
): Promise<DurableWorkflowRecoverability> {
  const payload = parseDurableChatTurnPayload(run);
  if (!payload) {
    return {
      recoverable: false,
      reason: isLegacyUnadmittedDurableChatTurnPayload(run)
        ? "Legacy durable Chat run lacks immutable session-incarnation admission and requires manual reconciliation."
        : "Durable chat run payload is invalid or incomplete.",
    };
  }
  const recoveryTrace = await validateCommittedDurableChatTurnRecoveryTrace(host, payload, run.runId, undefined, run);
  if (recoveryTrace.outcome === "valid") {
    return { recoverable: true };
  }
  if (recoveryTrace.outcome === "invalid") {
    return { recoverable: false, reason: recoveryTrace.reason };
  }
  const trace = recoveryTrace.trace;
  if (await hasRetainedDurableChatOutput(host, payload, run.runId)) {
    return {
      recoverable: false,
      reason: "Durable Chat output was emitted before interruption and cannot be safely replayed.",
      interrupted: true,
      ...(await claimAnswerFromResults(host, run, payload, trace)),
    };
  }
  if (!trace) {
    return { recoverable: true };
  }
  const assistantMessage = trace.assistantMessageId
    ? await host.storage.chatMessages.get(trace.assistantMessageId)
    : undefined;
  if (assistantMessage?.role === "assistant") {
    if (
      trace.sessionId !== payload.sessionId ||
      trace.userMessageId !== payload.userMessageId ||
      trace.assistantMessageId !== payload.assistantMessageId ||
      assistantMessage.sessionId !== payload.sessionId
    ) {
      return {
        recoverable: false,
        reason: "Persisted assistant output does not match the durable Chat run linkage.",
      };
    }
    if (isChatTurnTerminalStatus(trace.status)) {
      return { recoverable: true };
    }
    return {
      recoverable: false,
      reason: "Assistant output was persisted while the Chat turn trace was still active.",
      interrupted: true,
    };
  }
  const toolRuns = await host.storage.chatToolRuns.listByTurn(payload.turnId);
  if (toolRuns.length > 0) {
    if (isReplaySafeUserInputContinuation(payload, trace, toolRuns)) {
      return { recoverable: true };
    }
    return {
      recoverable: false,
      reason: "Durable chat run was interrupted after tool execution began and cannot be safely replayed.",
      interrupted: true,
      ...(await claimAnswerFromResults(host, run, payload, trace)),
    };
  }
  return { recoverable: true };
}

function isReplaySafeUserInputContinuation(
  payload: DurableChatTurnExecutionPayload,
  trace: ChatTurnTraceRecord,
  toolRuns: ChatToolRunRecord[],
): boolean {
  if ((payload.userInputResponses?.length ?? 0) === 0 || trace.pendingUserInput !== undefined) {
    return false;
  }
  return toolRuns.every((toolRun) => {
    if (!toolRun.finishedAt || !["executed", "blocked", "failed"].includes(toolRun.status)) {
      return false;
    }
    if (toolRun.effectOutcomeKind === "none" && toolRun.effectDisposition !== "unknown") {
      return true;
    }
    return isExactNoEffectRuntimeConfigurationToolRun(toolRun);
  });
}

function isExactNoEffectRuntimeConfigurationToolRun(toolRun: ChatToolRunRecord): boolean {
  if (toolRun.status !== "executed") return false;
  const result = readUnknownRecord(toolRun.result);
  if (!result) return false;
  const normalizedToolName = toolRun.toolName.replace(/_/gu, ".");
  if (normalizedToolName === "runtime.configure") {
    return (
      result.status === "configuration_required" &&
      result.configurationRequired === true &&
      (result.targetId === "search.brave" || result.targetId === "search.parallel")
    );
  }
  if (normalizedToolName !== "browser.search") return false;
  const accounting = readUnknownRecord(result.accounting);
  const execution = readUnknownRecord(result.execution);
  const attempts = Array.isArray(result.providerAttempts) ? result.providerAttempts : [];
  return (
    execution?.executableTool === "browser.search" &&
    execution.requiredBackend === "official" &&
    Array.isArray(accounting?.outboundRequests) &&
    accounting.outboundRequests.length === 0 &&
    attempts.length > 0 &&
    attempts.every((attempt) => {
      const record = readUnknownRecord(attempt);
      return (
        record?.status === "unavailable" &&
        typeof record.message === "string" &&
        record.message.includes("credential is not configured")
      );
    })
  );
}

async function hasRetainedDurableChatOutput(
  host: DurableChatTurnWorkflowHost,
  payload: DurableChatTurnExecutionPayload,
  runId: string,
): Promise<boolean> {
  const streamEvents = host.storage.chatStreamEvents;
  if (!streamEvents || typeof streamEvents.listByTurn !== "function") {
    return false;
  }
  let afterSequence = 0;
  while (true) {
    const page = await streamEvents.listByTurn(payload.turnId, afterSequence, 5_000);
    if (page.length === 0) {
      return false;
    }
    for (const event of page) {
      if (event.sessionId !== payload.sessionId || (event.runId !== undefined && event.runId !== runId)) {
        continue;
      }
      const eventType = typeof event.payload.type === "string" ? event.payload.type : event.chunkType;
      if (
        (eventType === "delta" || eventType === "thinking_delta") &&
        typeof event.payload.delta === "string" &&
        event.payload.delta.length > 0
      ) {
        return true;
      }
      if (
        eventType === "message_done" &&
        typeof event.payload.content === "string" &&
        event.payload.content.length > 0
      ) {
        return true;
      }
    }
    const nextSequence = page.at(-1)?.sequence ?? afterSequence;
    if (nextSequence <= afterSequence || page.length < 5_000) {
      return false;
    }
    afterSequence = nextSequence;
  }
}

async function isDurableConnectorDeliveryRecoverable(
  host: DurableConnectorDeliveryWorkflowHost,
  run: DurableRunRecord,
): Promise<DurableWorkflowRecoverability> {
  const payload = parseConnectorDeliveryWorkflowPayload(run);
  if (!payload) {
    return { recoverable: false, reason: "Durable connector delivery payload is invalid or incomplete." };
  }

  let sideEffect: ExternalSideEffectRunRecord | undefined;
  try {
    sideEffect = await readDurableConnectorDeliverySideEffect(host, run, payload);
  } catch {
    return {
      recoverable: false,
      reason:
        "Connector delivery recovery could not establish external side-effect boundary truth; automatic replay is blocked pending manual reconciliation.",
    };
  }

  if (!sideEffect) {
    return { recoverable: true };
  }
  if (sideEffect.resumeState === "manual_review_unknown_external_outcome") {
    return connectorDeliveryManualReconciliationRequired(sideEffect);
  }
  switch (sideEffect.status) {
    case "claimed_not_sent":
    case "failed_before_boundary":
    case "completed":
    case "blocked_duplicate":
      return { recoverable: true };
    case "external_call_started":
    case "unknown_external_outcome":
      return connectorDeliveryManualReconciliationRequired(sideEffect);
    case "payload_mismatch":
      return {
        recoverable: false,
        reason: "Connector delivery external side-effect identity no longer matches; automatic replay is blocked.",
      };
    case "idempotency_unavailable":
      return {
        recoverable: false,
        reason: "Connector delivery lacked replay-safe idempotency; automatic replay is blocked.",
      };
  }
}

async function readDurableConnectorDeliverySideEffect(
  host: DurableConnectorDeliveryWorkflowHost,
  run: DurableRunRecord,
  payload: ConnectorDeliveryWorkflowPayload,
): Promise<ExternalSideEffectRunRecord | undefined> {
  const workspaceId = payload.workspaceId ?? (await host.resolveDurableRunHookWorkspaceId(run));
  const connector = await host.requireConnectorRecord(payload.connectorId);
  const connectorTypes = new Set(
    [connector.connectorType, payload.connectorType?.trim()].filter((candidate): candidate is string =>
      Boolean(candidate),
    ),
  );
  for (const connectorType of connectorTypes) {
    const routePath = [
      "external_side_effect",
      "durable_connector_delivery",
      `connector.${connectorType}`,
      connector.connectorId,
      payload.action,
    ].join(":");
    const sideEffect = await host.storage.externalSideEffectRuns.findByIdempotency(
      routePath,
      `durable-connector:${run.runId}`,
      workspaceId,
    );
    if (sideEffect) {
      return sideEffect;
    }
  }
  return undefined;
}

function connectorDeliveryManualReconciliationRequired(
  sideEffect: ExternalSideEffectRunRecord,
): DurableWorkflowRecoverability {
  return {
    recoverable: false,
    reason: `Connector delivery external side-effect ${sideEffect.runId} may have crossed the provider boundary; automatic replay is blocked and manual reconciliation is required.`,
  };
}

async function markDurableConnectorDeliveryUnrecoverable(
  host: DurableConnectorDeliveryWorkflowHost,
  run: DurableRunRecord,
  reason: string,
  context?: DurableWorkflowFinalizationContext,
): Promise<void> {
  throwIfDurableWorkflowAborted(context);
  const payload = parseConnectorDeliveryWorkflowPayload(run);
  if (payload) {
    try {
      const sideEffect = await readDurableConnectorDeliverySideEffect(host, run, payload);
      if (sideEffect?.status === "external_call_started") {
        await host.storage.externalSideEffectRuns.markFailureIfStatus(
          sideEffect.runId,
          "external_call_started",
          {
            status: "unknown_external_outcome",
            errorText: reason,
          },
          new Date().toISOString(),
        );
      }
    } catch (error) {
      void error;
      // Durable terminalization still proceeds. A failed effect-ledger CAS can
      // only make recovery more conservative; it never authorizes replay.
    }
  }
  publishUnrecoverableProjectionSafely(
    host,
    run,
    reason,
    {
      runId: run.runId,
      connectorId: payload?.connectorId,
    },
    context,
  );
}

async function markDurableProactiveTickUnrecoverable(
  host: DurableProactiveTickWorkflowHost,
  run: DurableRunRecord,
  reason: string,
  context?: DurableWorkflowFinalizationContext,
): Promise<void> {
  throwIfDurableWorkflowAborted(context);
  const payload = parseProactiveTickWorkflowPayload(run);
  if (payload) {
    const proactiveRun = (await host.listChatSessionProactiveRuns(payload.sessionId, 100)).find(
      (candidate) => candidate.runId === payload.proactiveRunId,
    );
    if (proactiveRun) {
      const statement = await host.gatewaySql.prepare(
        `
        UPDATE proactive_runs
        SET
          status = 'failed',
          stop_reason = 'terminal_failure',
          error = @reason,
          finished_at = @finishedAt
        WHERE run_id = @runId
      `,
      );
      await statement.run({
        runId: proactiveRun.runId,
        reason,
        finishedAt: new Date().toISOString(),
      });
    }
  }
  publishUnrecoverableProjectionSafely(
    host,
    run,
    reason,
    {
      runId: run.runId,
      proactiveRunId: payload?.proactiveRunId,
      sessionId: payload?.sessionId,
      taskId: payload?.taskId,
    },
    context,
  );
}

async function markDurableHookDeliveryUnrecoverable(
  host: DurableHookDeliveryWorkflowHost,
  run: DurableRunRecord,
  reason: string,
  context?: DurableWorkflowFinalizationContext,
): Promise<void> {
  throwIfDurableWorkflowAborted(context);
  const payload = parseHookDeliveryWorkflowPayload(run);
  if (payload) {
    await host.hooksService.markHookRunDeadLettered(payload.hookRunId, reason);
  }
  publishUnrecoverableProjectionSafely(host, run, reason, { runId: run.runId }, context);
}

async function markDurableChatTurnUnrecoverable(
  host: DurableChatTurnWorkflowHost,
  run: DurableRunRecord,
  reason: string,
  context?: DurableWorkflowFinalizationContext,
): Promise<void> {
  throwIfDurableWorkflowAborted(context);
  const payload = parseDurableChatTurnPayload(run);
  if (!payload) {
    return;
  }
  const systemHeartbeat = Boolean(readExactSystemHeartbeatExecutionIdentity(run, payload));
  const executionFailure: ChatTurnFailureRecord = {
    failureClass: context?.interruptedByRestart ? "interrupted_by_restart" : "unknown",
    message: redactStructuredSecrets(reason).value.slice(0, 2000),
    retryable: Boolean(context?.interruptedByRestart),
    ...(context?.interruptedByRestart ? { recommendedAction: "retry" as const } : {}),
  };
  const durableFailure = {
    runId: run.runId,
    status: "failed" as const,
    checkpointKind: "run_failed",
  };
  if (!systemHeartbeat) {
    await reconcileInterruptedDurableChatTurn(
      {
        storage: host.storage,
        publishRealtime: (eventType, source, payload, options) =>
          host.publishRealtime(eventType, source, payload, options),
        recordDevDiagnostic: (input) => host.recordDevDiagnostic(input),
      },
      {
        runId: run.runId,
        turnId: payload.turnId,
        // Prefix recovery chooses continue_from_partial for a confirmed dead
        // owner. A known execution failure keeps its original classification.
        ...(context?.interruptedByRestart ? {} : { failure: executionFailure }),
      },
    );
  }
  await host.storage.runImmediateTransaction(async () => {
    let trace: ChatTurnTraceRecord;
    try {
      trace = await host.storage.chatTurnTraces.getForUpdate(payload.turnId);
    } catch (error) {
      if (error instanceof NotFoundError) {
        return;
      }
      throw error;
    }
    if (!matchesDurableChatTraceLink(trace, payload, run.runId)) {
      return;
    }
    const repairIncompleteHeartbeatCompletion =
      systemHeartbeat &&
      trace.status === "completed" &&
      !(await host.storage.chatMessages.get(payload.userMessageId)) &&
      !(await host.storage.chatMessages.get(payload.assistantMessageId)) &&
      run.metadata?.[HEARTBEAT_DECISION_RECEIPT_METADATA_KEY] === undefined &&
      run.metadata?.[HEARTBEAT_DECISION_RAW_OUTPUT_METADATA_KEY] === undefined;
    if (
      !repairIncompleteHeartbeatCompletion &&
      !CHAT_TURN_ACTIVE_STATUSES.includes(trace.status as (typeof CHAT_TURN_ACTIVE_STATUSES)[number])
    ) {
      const needsTerminalChunk =
        !systemHeartbeat && trace.status === "failed" && trace.durable?.checkpointKind !== "run_failed";
      await host.storage.chatTurnTraces.patchIfStatus(payload.turnId, [trace.status], {
        durable: durableFailure,
      });
      if (needsTerminalChunk) {
        await host.persistChatStreamChunk(
          {
            type: "error",
            sessionId: payload.sessionId,
            turnId: payload.turnId,
            error: trace.failure?.message ?? executionFailure.message,
          },
          run.runId,
        );
      }
      return;
    }
    const failureOwnerStatuses = repairIncompleteHeartbeatCompletion
      ? (["completed"] as const)
      : CHAT_TURN_ACTIVE_STATUSES;
    const failedTrace = await host.storage.chatTurnTraces.patchIfStatus(payload.turnId, failureOwnerStatuses, {
      status: "failed",
      finishedAt: new Date().toISOString(),
      failure: executionFailure,
      completion: {
        finishReason: trace.completion?.finishReason,
        status: "interrupted",
        repaired: Boolean(trace.completion?.repaired),
      },
      durable: durableFailure,
    });
    if (!failedTrace) {
      const latestTrace = await host.storage.chatTurnTraces.getForUpdate(payload.turnId);
      if (!matchesDurableChatTraceLink(latestTrace, payload, run.runId)) {
        return;
      }
      if (!CHAT_TURN_ACTIVE_STATUSES.includes(latestTrace.status as (typeof CHAT_TURN_ACTIVE_STATUSES)[number])) {
        await host.storage.chatTurnTraces.patchIfStatus(payload.turnId, [latestTrace.status], {
          durable: durableFailure,
        });
      }
      return;
    }
    if (!systemHeartbeat) {
      await host.persistChatStreamChunk(
        {
          type: "error",
          sessionId: payload.sessionId,
          turnId: payload.turnId,
          error: executionFailure.message,
        },
        run.runId,
      );
    }
  });
}

async function repairIncompleteSystemHeartbeatFailedTrace(
  host: DurableChatTurnWorkflowHost,
  run: DurableRunRecord,
  payload: DurableChatTurnExecutionPayload,
): Promise<void> {
  if (
    run.status !== "failed" ||
    run.metadata?.[HEARTBEAT_DECISION_RECEIPT_METADATA_KEY] !== undefined ||
    run.metadata?.[HEARTBEAT_DECISION_RAW_OUTPUT_METADATA_KEY] !== undefined ||
    (await host.storage.chatMessages.get(payload.userMessageId)) ||
    (await host.storage.chatMessages.get(payload.assistantMessageId))
  ) {
    return;
  }
  const observedTrace = await host.storage.chatTurnTraces.get(payload.turnId);
  if (observedTrace.status !== "completed" && run.metadata?.waitForEvent !== null) {
    return;
  }
  await host.storage.runImmediateTransaction(async () => {
    const trace = await host.storage.chatTurnTraces.getForUpdate(payload.turnId);
    if (!matchesDurableChatTraceLink(trace, payload, run.runId)) {
      return;
    }
    if (trace.status === "completed") {
      await host.storage.chatTurnTraces.patchIfStatus(payload.turnId, ["completed"], {
        status: "failed",
        finishedAt: run.finishedAt ?? new Date().toISOString(),
        failure: {
          failureClass: "unknown",
          message: run.lastError ?? "System heartbeat decision did not commit.",
          retryable: false,
        },
        completion: {
          finishReason: trace.completion?.finishReason,
          status: "interrupted",
          repaired: Boolean(trace.completion?.repaired),
        },
        durable: {
          runId: run.runId,
          status: "failed",
          checkpointKind: "run_failed",
        },
      });
    }
    const currentRun = await host.storage.durableRuns.getRunForUpdate(run.runId);
    if (currentRun.status === "failed" && currentRun.metadata?.waitForEvent === null) {
      const metadata = { ...(currentRun.metadata ?? {}) };
      delete metadata.waitForEvent;
      await host.storage.durableRuns.updateRun({
        runId: currentRun.runId,
        status: "failed",
        metadata,
        updatedAt: new Date().toISOString(),
        expectedVersion: currentRun.version,
      });
    }
  });
}

function matchesDurableChatTraceLink(
  trace: ChatTurnTraceRecord,
  payload: DurableChatTurnExecutionPayload,
  durableRunId: string,
): boolean {
  return (
    trace.turnId === payload.turnId &&
    trace.sessionId === payload.sessionId &&
    trace.userMessageId === payload.userMessageId &&
    (!trace.assistantMessageId || trace.assistantMessageId === payload.assistantMessageId) &&
    trace.durable?.runId === durableRunId
  );
}

function publishUnrecoverableProjectionSafely(
  host: Pick<DurableExecutionHost, "publishRealtime">,
  run: DurableRunRecord,
  reason: string,
  links: Parameters<typeof buildDurableRealtimeOptions>[0],
  context?: DurableWorkflowFinalizationContext,
): void {
  void Promise.resolve(
    host.publishRealtime(
      "system",
      "durable",
      {
        type: "durable_workflow_unrecoverable",
        runId: run.runId,
        workflowKey: run.workflowKey,
        reason,
        ...(context ? { finalizationId: context.finalizationId } : {}),
      },
      buildDurableRealtimeOptions(links),
    ),
  ).catch((publishError) => {
    void publishError;
    // Linked canonical state is authoritative; retained realtime is best-effort.
  });
}

function formatDurableChatTurnResumeEntry(response: DurableChatTurnUserInputResumeRecord, index: number): string {
  if (response.runtimeRemediationReceipt !== undefined) {
    const receipt = readGovernedRemediationResumeReference(response.runtimeRemediationReceipt);
    return receipt && response.response.kind === "text" && response.response.text === GOVERNED_REMEDIATION_RESUME_TEXT
      ? `${index}. Runtime repair verification\n${GOVERNED_REMEDIATION_RESUME_TEXT}\nThis is a server-recorded outcome, not an operator-authored answer.`
      : `${index}. Invalid runtime repair evidence was excluded from resume context.`;
  }
  const lines = [
    `${index}. ${response.title?.trim() || response.question.trim()}`,
    `Question: ${response.question.trim()}`,
  ];
  if (response.response.kind === "single_select") {
    lines.push(`Answer: ${response.selectedOption?.label ?? response.response.optionId}`);
    if (response.selectedOption?.description?.trim()) {
      lines.push(`Option detail: ${response.selectedOption.description.trim()}`);
    }
  } else if (response.response.kind === "text") {
    lines.push(`Answer: ${response.response.text.trim()}`);
  } else {
    // Defense in depth: the route owner must transform secure configuration
    // into a non-secret text receipt before durable admission. Never render a
    // raw secure response if malformed or legacy data reaches this formatter.
    lines.push("Answer: Secure configuration response was excluded from durable Chat context.");
  }
  return lines.join("\n");
}

export async function executeDurableWorkflowRun(host: DurableExecutionHost, run: DurableRunRecord): Promise<void> {
  const registry = createDurableWorkflowExecutorRegistry(buildDurableWorkflowExecutorsFromExecutionHost(host));
  await registry.executeWorkflow(run);
}

export async function isDurableWorkflowRecoverable(
  host: DurableExecutionHost,
  run: DurableRunRecord,
): Promise<DurableWorkflowRecoverability> {
  const registry = createDurableWorkflowExecutorRegistry(buildDurableWorkflowExecutorsFromExecutionHost(host));
  return await registry.isWorkflowRecoverable(run);
}

export async function markDurableWorkflowUnrecoverable(
  host: DurableExecutionHost,
  run: DurableRunRecord,
  reason: string,
  context?: DurableWorkflowFinalizationContext,
): Promise<void> {
  const registry = createDurableWorkflowExecutorRegistry(buildDurableWorkflowExecutorsFromExecutionHost(host));
  await registry.markWorkflowUnrecoverable(run, reason, context);
}

function throwIfDurableWorkflowAborted(context?: DurableWorkflowExecutionContext): void {
  if (!context?.signal?.aborted) {
    return;
  }
  const reason = context.signal.reason;
  throw reason instanceof Error ? reason : new Error(typeof reason === "string" ? reason : "Durable workflow aborted.");
}

function isDurableWorkflowAbortError(error: unknown, context?: DurableWorkflowExecutionContext): boolean {
  const signal = context?.signal;
  if (!signal?.aborted) {
    return false;
  }
  return (
    error === signal.reason || (error instanceof Error && (error.name === "AbortError" || /abort/i.test(error.message)))
  );
}

function normalizeDurableConnectorSurface(value: string | undefined): McpInvokeRequest["surface"] | undefined {
  return value === "chat" ||
    value === "cowork" ||
    value === "code" ||
    value === "tools" ||
    value === "mcp" ||
    value === "all"
    ? value
    : undefined;
}
