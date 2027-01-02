import path from "node:path";
import { readHelperResultTurnId } from "./chat-background-helper-message.js";
import type {
  ChatMessageRecord,
  ChatThreadSystemNoticeRecord,
  ChatTimerRecord,
  ChatTurnTraceRecord,
  ChatThreadResponse,
  ChatUserInputPromptAnswerResponse,
  ChatUserInputPromptResponse,
  ContextManifestDetail,
  DurableRunRecord,
  RealtimeEvent,
} from "@goatcitadel/contracts";
import {
  canonicalJsonString,
  ConflictError,
  isChatTurnActiveStatus,
  NotFoundError,
  ValidationError,
} from "@goatcitadel/contracts";
import type {
  DurableChatRuntimeConfigurationReceipt,
  DurableChatUserInputAdmissionIdentity,
  DurableChatUserInputResponderAuthSource,
  ReserveDurableChatSecureConfigurationOutcome,
  AsyncStorage as Storage,
} from "@goatcitadel/storage";
import { buildChatThreadResponse, resolveNewestLeafTurnId } from "./chat-thread-utils.js";
import { hydrateChatTurnTraces } from "./chat-turn-trace-hydration.js";
import type { ChatTurnSessionState } from "./chat-turn-prep-service.js";
import type { DurableRunService } from "./durable-run-service.js";
import { parseDurableChatTurnPayload } from "./durable-execution-service.js";
import {
  CHAT_TURN_RUNTIME_AUTHORITY_METADATA_KEY,
  HEARTBEAT_DECISION_RAW_OUTPUT_METADATA_KEY,
  HEARTBEAT_DECISION_RECEIPT_METADATA_KEY,
  buildHeartbeatDecisionReceipt,
  hashChatTurnRuntimeAuthorityValue,
  hashHeartbeatDecisionUtf8,
  readChatTurnRuntimeAuthoritySeal,
  verifyAutonomousChatAdmissionRunMetadata,
  verifyCheckpointAnchoredChatTurnRuntimeAuthority,
} from "./chat-durable-runtime-authority.js";
import * as chatGeneratedArtifactService from "./chat-generated-artifact-service.js";
import { projectChatMessageForPublic, projectChatTurnTraceForPublic } from "./chat-secret-projection.js";
import { projectHistoricalGoogleReadApproval } from "./chat-google-read-approval-projection.js";
import { projectAssistantWorkspaceFileDownloads } from "./chat-artifact-result-projection.js";

export interface ChatThreadLoadOptions {
  initialWindow?: boolean;
  includeDecisionTrace?: boolean;
  /** Internal only: keeps retained system runs out of Chat branch hydration. */
  isConversationTrace?: (trace: ChatTurnTraceRecord) => boolean;
}

export interface ChatMessageRouteRuntimeHost {
  chatAsyncClarificationV1Enabled?: () => boolean | Promise<boolean>;
  readonly config?: {
    rootDir: string;
    assistant: { workspaceDir: string };
  };
  readonly storage: Storage;
  readonly durableRunService: Pick<
    DurableRunService,
    "getDurableRun" | "requestRunProcessing" | "awaitTerminalChatAdmissionRelease"
  >;
  getSession(sessionId: string): unknown | Promise<unknown>;
  loadChatTurnSessionState(sessionId: string, options?: ChatThreadLoadOptions): Promise<ChatTurnSessionState>;
  publishRealtime(
    eventType: string,
    source: string,
    payload: Record<string, unknown>,
    options?: Pick<RealtimeEvent, "eventClass" | "eventAuthority" | "links" | "correlationId">,
  ): Promise<unknown>;
  recordDevDiagnostic(input: {
    level: "info" | "warn" | "error";
    category: string;
    event: string;
    message: string;
    sessionId?: string;
    turnId?: string;
    context?: Record<string, unknown>;
  }): void;
  configureRuntimeTarget?(input: {
    targetId: string;
    secret: string;
    requestId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    actorId: string;
    expiresAt: string;
    operatorId?: string;
    authActorSource?: ChatUserInputPromptResponder["authActorSource"];
    runId?: string;
    taskId?: string;
    permissionProfileId?: string;
    localOperatorOverrideId?: string;
    approvedAction?: {
      approvalId: string;
      toolRunId: string;
      promptId: string;
    };
  }): Promise<{
    targetId: string;
    provider: string;
    revision: string;
    scopeRef: string;
  }>;
  getRuntimeConfigurationScopeRef?(targetId: string): string;
  finalizeRuntimeConfiguration?(requestId: string): void | Promise<void>;
  rollbackRuntimeConfiguration?(requestId: string): Promise<void>;
}

export interface ChatUserInputPromptResponder {
  actorId: string;
  authActorSource: DurableChatUserInputResponderAuthSource;
}

export async function getChatThread(
  runtime: ChatMessageRouteRuntimeHost,
  sessionId: string,
  options: ChatThreadLoadOptions = {},
): Promise<ChatThreadResponse> {
  await runtime.getSession(sessionId);
  const state = await runtime.loadChatTurnSessionState(sessionId, {
    includeDecisionTrace: options.includeDecisionTrace === true,
    ...(options.initialWindow ? { initialWindow: true } : {}),
  });
  const thread = await buildChatThreadFromState(runtime, sessionId, state, options);
  if (!state.historyPending) return thread;
  // Missing messages or hidden system turns can break the apparent recent path.
  if (thread.turns.length !== state.traces.length) return getChatThread(runtime, sessionId);
  const first = thread.turns[0];
  if (first) first.parentTurnId = state.tracesById.get(first.turnId)?.parentTurnId;
  return { ...thread, historyPending: true };
}

export async function selectChatBranchTurn(
  runtime: ChatMessageRouteRuntimeHost,
  sessionId: string,
  turnId: string,
): Promise<ChatThreadResponse> {
  await runtime.getSession(sessionId);
  const loadOptions: ChatThreadLoadOptions = {};
  const state = await runtime.loadChatTurnSessionState(sessionId, loadOptions);
  const target = state.traces.find((trace) => trace.turnId === turnId && state.messagesById.has(trace.userMessageId));
  if (!target) {
    throw new Error(`Chat turn ${turnId} not found in session ${sessionId}`);
  }
  if (await hasExactSystemHeartbeatRunIdentity(runtime, target)) {
    throw new Error(`Chat turn ${turnId} not found in session ${sessionId}`);
  }
  const newestLeafTurnId = resolveNewestLeafTurnId(
    turnId,
    new Map(
      state.traces.map((trace) => [
        trace.turnId,
        {
          turnId: trace.turnId,
          startedAtMs: Date.parse(trace.startedAt) || 0,
        },
      ]),
    ),
    state.childrenByTurnId,
  );
  await runtime.storage.chatSessionBranchState.setActiveLeaf(sessionId, newestLeafTurnId);
  const nextState = await runtime.loadChatTurnSessionState(sessionId, loadOptions);
  await runtime.publishRealtime(
    "chat_thread_updated",
    "chat",
    {
      type: "chat_thread_branch_selected",
      sessionId,
      turnId,
      activeLeafTurnId: newestLeafTurnId,
    },
    {
      eventClass: "operational_signal",
      eventAuthority: "retained_stream",
      links: {
        sessionId,
        turnId,
      },
    },
  );
  return await buildChatThreadFromState(runtime, sessionId, {
    ...nextState,
    activeLeafTurnId: newestLeafTurnId,
  });
}

export async function getTurnContextManifestForSession(
  runtime: ChatMessageRouteRuntimeHost,
  sessionId: string,
  turnId: string,
): Promise<ContextManifestDetail | undefined> {
  const normalizedSessionId = sessionId.trim();
  const normalizedTurnId = turnId.trim();
  if (!normalizedSessionId) {
    throw new ValidationError({ code: "FIELD_REQUIRED", field: "sessionId" });
  }
  if (!normalizedTurnId) {
    throw new ValidationError({ code: "FIELD_REQUIRED", field: "turnId" });
  }
  const trace = await runtime.storage.chatTurnTraces.get(normalizedTurnId);
  if (trace.sessionId !== normalizedSessionId) {
    throw new Error(`Chat turn ${normalizedTurnId} does not belong to session ${normalizedSessionId}`);
  }
  return await runtime.storage.contextManifests.maybeGetDetailByTurn(normalizedTurnId);
}

export async function answerChatUserInputPrompt(
  runtime: ChatMessageRouteRuntimeHost,
  sessionId: string,
  turnId: string,
  promptId: string,
  response: ChatUserInputPromptResponse,
  responder: ChatUserInputPromptResponder,
): Promise<ChatUserInputPromptAnswerResponse> {
  await runtime.getSession(sessionId);
  const storage = runtime.storage;
  const trace = await storage.chatTurnTraces.get(turnId);
  if (trace.sessionId !== sessionId) {
    throw new Error(`Chat turn ${turnId} does not belong to session ${sessionId}`);
  }
  const durableRunId = trace.durable?.runId;
  if (!durableRunId) {
    throw new ConflictError({
      message: `Chat turn ${turnId} cannot be resumed because it is not linked to a durable run.`,
    });
  }
  const { run: durableRun, payload: durablePayload } = await readDurableChatRun(runtime, durableRunId);
  if (!durablePayload) {
    throw new ConflictError({
      message: `Durable run ${durableRunId} is missing a valid chat turn payload.`,
    });
  }
  if (durablePayload.sessionId !== sessionId || durablePayload.turnId !== turnId) {
    throw new ConflictError({
      message: `Durable run ${durableRunId} belongs to a different Chat turn admission.`,
    });
  }
  const admissionIdentity = {
    admissionId: durablePayload.admissionId,
    sessionIncarnationId: durablePayload.sessionIncarnationId,
    workspaceId: durablePayload.workspaceId,
    sessionId: durablePayload.sessionId,
    turnId: durablePayload.turnId,
    aggregateRevision: durablePayload.admissionAggregateRevision,
    controllerGeneration: durablePayload.admissionControllerGeneration,
    materialSha256: durablePayload.admissionMaterialSha256,
  };

  const optionalPrompt = Array.isArray(durableRun.payload.optionalUserInputPrompts)
    ? durableRun.payload.optionalUserInputPrompts.find(
        (candidate) =>
          candidate && typeof candidate === "object" && (candidate as { promptId?: unknown }).promptId === promptId,
      )
    : undefined;
  if (optionalPrompt) {
    if ((await runtime.chatAsyncClarificationV1Enabled?.()) !== true || response.kind === "secure_configuration") {
      throw new ConflictError({ message: "Optional clarification is disabled or requires an ordinary answer." });
    }
    const outcome = await storage.sessionMutationAdmissions.answerDurableChatOptionalInput({
      admissionIdentity,
      durableRunId,
      expectedWaitingRunVersion: durableRun.version,
      promptId,
      eventKey: "chat.user_input.resolved",
      correlationId: promptId,
      responder,
      response: response.kind === "text" ? { kind: "text", text: response.text.trim() } : response,
    });
    await runtime.publishRealtime(
      "chat_thread_updated",
      "chat",
      {
        type: "chat_thread_optional_input_answered",
        sessionId,
        turnId,
        promptId,
      },
      {
        eventClass: "operational_signal",
        eventAuthority: "retained_stream",
        links: { sessionId, turnId, runId: durableRunId },
      },
    );
    return {
      ok: true,
      sessionId,
      turnId,
      promptId,
      resumed: false,
      ...(outcome.disposition === "replayed" ? { replayed: true } : {}),
    };
  }

  // Preserve specific request feedback while the turn is still waiting. Once a
  // seal exists the trace is intentionally running/terminal and storage owns
  // exact replay validation, so these checks must not reject a legitimate
  // retry before the immutable seal is consulted.
  let durableResponse: Exclude<ChatUserInputPromptResponse, { kind: "secure_configuration" }>;
  let appliedRuntimeConfigurationRequestId: string | undefined;
  let runtimeConfigurationReceipt: DurableChatRuntimeConfigurationReceipt | undefined;
  let secureReservation: ReserveDurableChatSecureConfigurationOutcome | undefined;
  if (trace.status === "waiting_for_user_input") {
    const prompt = trace.pendingUserInput;
    if (!prompt || prompt.promptId !== promptId) {
      throw new ValidationError({ message: `Prompt ${promptId} is not active for chat turn ${turnId}.` });
    }
    const secureConfiguration = prompt.secureConfiguration;
    if (secureConfiguration) {
      if (response.kind !== "secure_configuration") {
        throw new ValidationError({ message: `Prompt ${promptId} expects a secure configuration response.` });
      }
      const admittedResponderId = durablePayload.requestActor.authActorId ?? durablePayload.requestActor.actorId;
      if (
        responder.actorId !== admittedResponderId ||
        (durablePayload.requestActor.authActorSource !== undefined &&
          responder.authActorSource !== durablePayload.requestActor.authActorSource)
      ) {
        throw new ConflictError({
          message: `Secure configuration prompt ${promptId} must be answered by the operator authority that created it.`,
        });
      }
      const securePromptExpiresAt = prompt.expiresAt ? Date.parse(prompt.expiresAt) : Number.NaN;
      if (!Number.isFinite(securePromptExpiresAt) || securePromptExpiresAt <= Date.now()) {
        throw new ValidationError({ message: `Secure configuration prompt ${promptId} has expired.` });
      }
      if (!runtime.configureRuntimeTarget) {
        throw new ConflictError({ message: "Secure runtime configuration is unavailable on this Gateway." });
      }
      const scopeRef = runtime.getRuntimeConfigurationScopeRef?.(secureConfiguration.targetId);
      if (!scopeRef) {
        throw new ConflictError({ message: "Secure runtime configuration scope is unavailable on this Gateway." });
      }
      secureReservation = await storage.sessionMutationAdmissions.reserveDurableChatSecureConfiguration({
        admissionIdentity,
        durableRunId,
        expectedWaitingRunVersion: durableRun.version,
        promptId,
        targetId: secureConfiguration.targetId,
        scopeRef,
        responder,
      });
      if (secureReservation.disposition !== "reserved") {
        throw new ConflictError({
          message: `Secure configuration prompt ${promptId} is already being applied by another request.`,
        });
      }
      try {
        const configurationResult = await runtime.configureRuntimeTarget({
          targetId: secureConfiguration.targetId,
          secret: response.secret,
          requestId: promptId,
          workspaceId: durablePayload.workspaceId,
          sessionId,
          turnId,
          actorId: responder.actorId,
          expiresAt: prompt.expiresAt!,
          operatorId: durablePayload.requestActor.operatorId ?? responder.actorId,
          authActorSource: responder.authActorSource,
          runId: durableRunId,
          ...(durablePayload.request.policyTaskId ? { taskId: durablePayload.request.policyTaskId } : {}),
          ...(durablePayload.request.permissionProfileId
            ? { permissionProfileId: durablePayload.request.permissionProfileId }
            : {}),
          ...(durablePayload.request.localOperatorOverrideId
            ? { localOperatorOverrideId: durablePayload.request.localOperatorOverrideId }
            : {}),
          ...(secureConfiguration.approvedAction ? { approvedAction: secureConfiguration.approvedAction } : {}),
        });
        // The configuration owner returns readiness metadata alongside these
        // fields. Storage seals an exact receipt, so project it explicitly.
        runtimeConfigurationReceipt = {
          targetId: configurationResult.targetId,
          provider: configurationResult.provider,
          revision: configurationResult.revision,
          scopeRef: configurationResult.scopeRef,
        };
      } catch (error) {
        if (isSafeToReleaseSecureReservation(secureReservation, error)) {
          await releaseSecureConfigurationReservation(
            runtime,
            secureReservation,
            admissionIdentity,
            durableRunId,
            promptId,
            responder,
          );
        }
        throw error;
      }
      appliedRuntimeConfigurationRequestId = promptId;
      durableResponse = secureConfigurationCompletedResponse(runtimeConfigurationReceipt);
    } else if (prompt.kind !== response.kind) {
      throw new ValidationError({ message: `Prompt ${promptId} expects a ${prompt.kind} response.` });
    } else if (response.kind === "single_select") {
      const validOptionIds = new Set((prompt.options ?? []).map((option) => option.optionId));
      if (!validOptionIds.has(response.optionId)) {
        throw new ValidationError({ message: `Option ${response.optionId} is not valid for prompt ${promptId}.` });
      }
      durableResponse = response;
    } else if (response.kind === "text" && response.text.trim().length === 0) {
      throw new ValidationError({ message: `Prompt ${promptId} requires non-empty text.` });
    } else if (response.kind === "text") {
      durableResponse = { kind: "text", text: response.text.trim() };
    } else {
      throw new ValidationError({ message: `Prompt ${promptId} does not accept secure configuration.` });
    }
  } else if (response.kind === "secure_configuration") {
    // A response-delivery retry may arrive after the one-time prompt settled.
    // Replay only the exact durable, secret-free receipt. The newly supplied
    // bytes are intentionally ignored and never compared, hashed, persisted,
    // or sent back through the runtime configuration owner.
    const recordedResponse = durablePayload.userInputResponses?.find((candidate) => candidate.promptId === promptId);
    if (recordedResponse?.response.kind !== "text" || !recordedResponse.runtimeConfigurationReceipt) {
      throw new ConflictError({
        message: `Secure configuration prompt ${promptId} was already consumed or is no longer active.`,
      });
    }
    durableResponse = recordedResponse.response;
    runtimeConfigurationReceipt = recordedResponse.runtimeConfigurationReceipt;
  } else {
    durableResponse = response.kind === "text" ? { kind: "text", text: response.text.trim() } : response;
  }

  let outcome;
  try {
    outcome = await storage.sessionMutationAdmissions.resolveDurableChatUserInput({
      admissionIdentity,
      durableRunId,
      expectedWaitingRunVersion: secureReservation?.run.version ?? durableRun.version,
      promptId,
      eventKey: "chat.user_input.resolved",
      correlationId: promptId,
      responder,
      response: durableResponse,
      ...(runtimeConfigurationReceipt ? { runtimeConfigurationReceipt } : {}),
    });
  } catch (error) {
    if (appliedRuntimeConfigurationRequestId) {
      await runtime.rollbackRuntimeConfiguration?.(appliedRuntimeConfigurationRequestId);
      if (secureReservation && isSafeToReleaseSecureReservation(secureReservation)) {
        await releaseSecureConfigurationReservation(
          runtime,
          secureReservation,
          admissionIdentity,
          durableRunId,
          promptId,
          responder,
        );
      }
    }
    throw error;
  }
  if (appliedRuntimeConfigurationRequestId) {
    await runtime.finalizeRuntimeConfiguration?.(appliedRuntimeConfigurationRequestId);
  }
  if (outcome.run.status === "queued") {
    runtime.durableRunService.requestRunProcessing(durableRunId);
  }
  if (outcome.disposition === "resolved") {
    runtime.recordDevDiagnostic({
      level: "info",
      category: "chat",
      event: "chat.user_input_prompt.answered",
      message: "Resolved pending chat user-input prompt",
      sessionId,
      turnId,
      context: {
        promptId,
        responseKind: response.kind,
        runStatus: outcome.run.status,
      },
    });
    await runtime.publishRealtime(
      "chat_thread_updated",
      "chat",
      {
        type: "chat_thread_user_input_answered",
        sessionId,
        turnId,
        promptId,
      },
      {
        eventClass: "operational_signal",
        eventAuthority: "retained_stream",
        links: {
          sessionId,
          turnId,
        },
      },
    );
  }
  return {
    ok: true,
    sessionId,
    turnId,
    promptId,
    resumed: true,
    resumedTurnId: turnId,
    resumedRunId: durableRunId,
    ...(outcome.disposition === "replayed" ? { replayed: true } : {}),
    ...(runtimeConfigurationReceipt ? { runtimeConfigurationReceipt } : {}),
  };
}

function secureConfigurationCompletedResponse(receipt: {
  targetId: string;
  provider: string;
  revision: string;
  scopeRef: string;
}): { kind: "text"; text: string } {
  return {
    kind: "text",
    text:
      "Secure runtime configuration completed and passed its live probe. " +
      `Target ${receipt.targetId} (${receipt.provider}) is active at revision ${receipt.revision} ` +
      `for installation scope ${receipt.scopeRef}. ` +
      "The credential was stored in the OS keychain and excluded from Chat context.",
  };
}

function isSafeToReleaseSecureReservation(
  outcome: ReserveDurableChatSecureConfigurationOutcome,
  error?: unknown,
): boolean {
  if (outcome.disposition !== "reserved" || outcome.reservation.reclaimedAt || outcome.requiresTargetReconciliation) {
    return false;
  }
  if (!error || typeof error !== "object") return true;
  const details = "details" in error && error.details && typeof error.details === "object" ? error.details : undefined;
  return !(details && "manualReconciliationRequired" in details && details.manualReconciliationRequired === true);
}

async function releaseSecureConfigurationReservation(
  runtime: ChatMessageRouteRuntimeHost,
  outcome: ReserveDurableChatSecureConfigurationOutcome,
  admissionIdentity: DurableChatUserInputAdmissionIdentity,
  durableRunId: string,
  promptId: string,
  responder: ChatUserInputPromptResponder,
): Promise<void> {
  await runtime.storage.sessionMutationAdmissions.releaseDurableChatSecureConfiguration({
    reservationId: outcome.reservation.reservationId,
    admissionIdentity,
    durableRunId,
    promptId,
    targetId: outcome.reservation.targetId,
    scopeRef: outcome.reservation.scopeRef,
    expectedReservedRunVersion: outcome.run.version,
    responder,
  });
}

async function readDurableChatRun(runtime: ChatMessageRouteRuntimeHost, runId: string) {
  const run = await runtime.durableRunService.getDurableRun(runId);
  return { run, payload: parseDurableChatTurnPayload(run) };
}

async function readCanonicalChatMessage(runtime: ChatMessageRouteRuntimeHost, messageId: string) {
  const message = await runtime.storage.chatMessages.get(messageId);
  if (message && message.messageId !== messageId) {
    throw new ConflictError({ message: "Canonical Chat message identity mismatch." });
  }
  return message;
}

function matchesActiveAppendRun(trace: ChatTurnTraceRecord, run: DurableRunRecord): boolean {
  const committedWait =
    (trace.status === "waiting_for_tool" ||
      trace.status === "waiting_for_approval" ||
      trace.status === "waiting_for_user_input") &&
    trace.durable?.status === "waiting" &&
    trace.durable.checkpointKind === "run_waiting";
  switch (run.status) {
    case "queued":
      // Initial admission can persist a running trace before the worker claims
      // the queued run. A waking run can still carry its last parked trace.
      return trace.status === "queued" || trace.status === "running" || committedWait;
    case "running":
      return Boolean(run.leaseOwnerId && Date.parse(run.leaseExpiresAt ?? "") > Date.now());
    case "waiting":
      // The waiting finalizer commits the marker and clears the execution lease.
      return committedWait;
    default:
      return false;
  }
}

/** Show an admitted append while the committed leaf still points to its parent. */
async function projectExactLiveAppend(
  runtime: ChatMessageRouteRuntimeHost,
  sessionId: string,
  state: ChatTurnSessionState,
  heartbeatTurnIds: ReadonlySet<string>,
  includeDecisionTrace: boolean,
): Promise<{ trace: ChatTurnTraceRecord; userMessage: ChatMessageRecord } | undefined> {
  const parentTurnId = state.activeLeafTurnId;
  if (!parentTurnId) return undefined;
  const candidates = state.traces.filter(
    (trace) =>
      trace.sessionId === sessionId &&
      trace.turnId !== parentTurnId &&
      trace.parentTurnId === parentTurnId &&
      trace.branchKind === "append" &&
      trace.sourceTurnId === undefined &&
      isChatTurnActiveStatus(trace.status) &&
      trace.durable?.runId &&
      !heartbeatTurnIds.has(trace.turnId),
  );
  const [trace] = candidates;
  const runId = trace?.durable?.runId;
  if (candidates.length !== 1 || !trace || !runId) return undefined;
  const { run, payload } = await readDurableChatRun(runtime, runId);
  if (
    run.runId !== runId ||
    !matchesActiveAppendRun(trace, run) ||
    !payload ||
    payload.sessionId !== sessionId ||
    payload.turnId !== trace.turnId ||
    payload.userMessageId !== trace.userMessageId ||
    payload.assistantMessageId !== trace.assistantMessageId ||
    payload.branchKind !== "append" ||
    payload.parentTurnId !== parentTurnId ||
    payload.sourceTurnId !== undefined ||
    payload.threadEventType !== "chat_thread_turn_appended" ||
    payload.requestActor.actorKind === "system"
  )
    return undefined;
  const session = await runtime.storage.chatSessionMeta.get(sessionId);
  if (session?.sessionId !== sessionId || session.workspaceId !== payload.workspaceId) return undefined;
  const admissions = runtime.storage.sessionMutationAdmissions;
  const admission = await admissions.get(payload.admissionId);
  if (
    !admission ||
    admission.status !== "active" ||
    admission.admissionKind !== "turn_write" ||
    admission.operation !== "chat_turn" ||
    admission.admissionId !== payload.admissionId ||
    admission.workspaceId !== payload.workspaceId ||
    admission.sessionId !== sessionId ||
    admission.sessionIncarnationId !== payload.sessionIncarnationId ||
    admission.turnId !== trace.turnId ||
    admission.aggregateRevision !== payload.admissionAggregateRevision ||
    admission.controllerGeneration !== payload.admissionControllerGeneration ||
    admission.materialSha256 !== payload.admissionMaterialSha256 ||
    admission.actorKind !== payload.requestActor.actorKind ||
    admission.actorId !== payload.requestActor.actorId
  )
    return undefined;
  const binding = await admissions.findDurableRunBinding({
    admissionId: admission.admissionId,
    sessionIncarnationId: admission.sessionIncarnationId,
    workspaceId: admission.workspaceId,
    sessionId,
    turnId: trace.turnId,
  });
  if (!binding || binding.durableRunId !== runId) return undefined;
  const userMessage = await readCanonicalChatMessage(runtime, trace.userMessageId);
  if (userMessage?.sessionId !== sessionId || userMessage.role !== "user") return undefined;
  const projectedUser = projectChatMessageForPublic(userMessage);
  if (!projectedUser) return undefined;
  const [hydratedTrace] = await hydrateChatTurnTraces(runtime, [trace], { includeDecisionTrace });
  return hydratedTrace ? { trace: hydratedTrace, userMessage: projectedUser } : undefined;
}

async function buildChatThreadFromState(
  runtime: ChatMessageRouteRuntimeHost,
  sessionId: string,
  state: ChatTurnSessionState,
  liveAppendOptions?: Pick<ChatThreadLoadOptions, "includeDecisionTrace">,
): Promise<ChatThreadResponse> {
  const heartbeatTurnIds = new Set(
    (
      await Promise.all(
        state.traces.map(async (trace) =>
          (await hasExactSystemHeartbeatRunIdentity(runtime, trace)) ? trace.turnId : undefined,
        ),
      )
    ).filter((turnId): turnId is string => Boolean(turnId)),
  );
  const liveAppend = liveAppendOptions
    ? await projectExactLiveAppend(
        runtime,
        sessionId,
        state,
        heartbeatTurnIds,
        liveAppendOptions.includeDecisionTrace === true,
      ).catch((error: unknown) => {
        if (error instanceof NotFoundError || error instanceof ConflictError) return undefined;
        throw error;
      })
    : undefined;
  const liveTurnId = liveAppend?.trace.turnId;
  const renderableTraces = state.traces.filter(
    (trace) =>
      trace.turnId !== liveTurnId && state.messagesById.has(trace.userMessageId) && !heartbeatTurnIds.has(trace.turnId),
  );
  if (liveAppend) renderableTraces.push(liveAppend.trace);
  const heartbeatNotices = (
    await Promise.all(
      state.traces
        .filter((trace) => heartbeatTurnIds.has(trace.turnId))
        .map(async (trace) => await projectExactSystemHeartbeatNotice(runtime, sessionId, state, trace)),
    )
  ).filter((notice): notice is ChatThreadSystemNoticeRecord => Boolean(notice));
  const timerNotices = (
    await Promise.all(
      (await runtime.storage.chatTimers.listFiredBySession(sessionId)).map(
        async (timer) => await projectChatTimerNotice(runtime, sessionId, timer),
      ),
    )
  ).filter((notice): notice is ChatThreadSystemNoticeRecord => Boolean(notice));
  const systemNotices = [...heartbeatNotices, ...timerNotices, ...projectHelperNotices(sessionId, state)];
  const generatedArtifactsByTurnId = await runtime.storage.chatGeneratedArtifacts.listByTurnIds(
    renderableTraces.map((trace) => trace.turnId),
  );
  const turnAgents = new Map(
    (await runtime.storage.agentActivity.listTurnAgents(sessionId)).map(({ turnId, ...agent }) => [turnId, agent]),
  );
  // A copied message has no run of its own, so the copy says which agent answered the original.
  const turnAgentOf = ({ turnId, routing }: ChatTurnTraceRecord) =>
    turnAgents.get(turnId) ?? (routing.forkImport ? routing.forkImport.agent : null);
  const showsAgents = renderableTraces.some(turnAgentOf);
  const workspaceFileRootDir = runtime.config
    ? path.resolve(runtime.config.rootDir, runtime.config.assistant.workspaceDir)
    : undefined;
  // Redaction and artifact projection are CPU-heavy. Yield between batches so
  // filling in a long conversation doesn't stall unrelated streams.
  const turns: Parameters<typeof buildChatThreadResponse>[0]["turns"] = [];
  const batchSize = 32;
  for (let offset = 0; offset < renderableTraces.length; offset += batchSize) {
    if (offset) await new Promise<void>((resolve) => setImmediate(resolve));
    const batch = renderableTraces.slice(offset, offset + batchSize);
    const projected = await Promise.all(
      batch.map(async (trace) => {
        const assistantMessage = projectChatMessageForPublic(
          trace.assistantMessageId ? state.messagesById.get(trace.assistantMessageId) : undefined,
        );
        const reconciledAssistantMessage = await projectHistoricalGoogleReadApproval(
          runtime.storage,
          assistantMessage,
          trace,
        );
        return {
          trace: projectChatTurnTraceForPublic(trace),
          ...(showsAgents ? { agent: turnAgentOf(trace) } : {}),
          userMessage:
            trace.turnId === liveTurnId ? liveAppend?.userMessage : state.messagesById.get(trace.userMessageId),
          assistantMessage: await projectAssistantWorkspaceFileDownloads(
            reconciledAssistantMessage,
            trace,
            workspaceFileRootDir,
          ),
          generatedArtifacts: (generatedArtifactsByTurnId.get(trace.turnId) ?? []).map(
            chatGeneratedArtifactService.buildGeneratedArtifactReference,
          ),
        };
      }),
    );
    turns.push(...projected);
  }
  return buildChatThreadResponse({
    sessionId,
    activeLeafTurnId: liveTurnId ?? state.activeLeafTurnId,
    systemNotices,
    turns,
  });
}

function projectHelperNotices(
  sessionId: string,
  state: { messagesById: Map<string, ChatMessageRecord> },
): ChatThreadSystemNoticeRecord[] {
  return [...state.messagesById.values()].flatMap((record) => {
    const turnId = record.sessionId === sessionId ? readHelperResultTurnId(record) : undefined;
    const message = turnId ? projectChatMessageForPublic(record) : undefined;
    return turnId && message
      ? [{ kind: "helpers_finished" as const, noticeId: record.messageId, turnId, message }]
      : [];
  });
}

async function projectChatTimerNotice(
  runtime: ChatMessageRouteRuntimeHost,
  sessionId: string,
  timer: ChatTimerRecord,
): Promise<ChatThreadSystemNoticeRecord | undefined> {
  try {
    if (
      timer.sessionId !== sessionId ||
      timer.status !== "fired" ||
      !timer.firedAt ||
      !timer.noticeMessageId ||
      !timer.notificationEventId
    ) {
      return undefined;
    }
    const message = await readCanonicalChatMessage(runtime, timer.noticeMessageId);
    if (
      !message ||
      message.sessionId !== sessionId ||
      message.role !== "assistant" ||
      message.actorType !== "system" ||
      message.actorId !== "chat-timer" ||
      message.content !== timer.message
    ) {
      return undefined;
    }
    const projected = projectChatMessageForPublic(message);
    if (!projected) return undefined;
    return {
      kind: "timer_due",
      noticeId: timer.noticeMessageId,
      turnId: `timer:${timer.timerId}`,
      message: projected,
    };
  } catch {
    return undefined;
  }
}

async function hasExactSystemHeartbeatRunIdentity(
  runtime: ChatMessageRouteRuntimeHost,
  trace: ChatTurnTraceRecord,
): Promise<boolean> {
  try {
    const runId = trace.durable?.runId?.trim();
    if (!runId) return false;
    const { run, payload: parsed } = await readDurableChatRun(runtime, runId);
    const payload = parsed as
      | (NonNullable<ReturnType<typeof parseDurableChatTurnPayload>> & {
          heartbeatOccurrenceId?: unknown;
        })
      | undefined;
    if (
      !payload ||
      typeof payload.heartbeatOccurrenceId !== "string" ||
      !payload.heartbeatOccurrenceId.trim() ||
      payload.requestActor.actorKind !== "system" ||
      payload.requestActor.actorId !== "system-heartbeat"
    ) {
      return false;
    }
    verifyAutonomousChatAdmissionRunMetadata(run, { trace });
    return true;
  } catch {
    return false;
  }
}

/**
 * Projects only the exact, fully committed notifying heartbeat shape. Public
 * thread reads are fail-closed: malformed, partial, silent, or drifted
 * evidence is simply absent instead of being upgraded into a visible message.
 */
async function projectExactSystemHeartbeatNotice(
  runtime: ChatMessageRouteRuntimeHost,
  sessionId: string,
  state: ChatTurnSessionState,
  trace: ChatTurnTraceRecord,
): Promise<ChatThreadSystemNoticeRecord | undefined> {
  try {
    const runId = trace.durable?.runId?.trim();
    const assistantMessageId = trace.assistantMessageId?.trim();
    if (
      !runId ||
      !assistantMessageId ||
      trace.sessionId !== sessionId ||
      trace.status !== "completed" ||
      trace.completion?.status !== "complete" ||
      trace.completion.repaired !== false ||
      Object.keys(trace.completion).sort().join(",") !== "repaired,status" ||
      trace.durable?.status !== "completed" ||
      trace.durable?.checkpointKind !== "run_completed" ||
      state.messagesById.has(trace.userMessageId) ||
      state.activeLeafTurnId === trace.turnId
    ) {
      return undefined;
    }

    const { run, payload } = await readDurableChatRun(runtime, runId);
    if (run.runId !== runId || run.workflowKey !== "chat.turn.execute" || run.status !== "completed") {
      return undefined;
    }
    const heartbeatPayload = payload as
      | (NonNullable<typeof payload> & {
          heartbeatOccurrenceId: string;
          heartbeatClaimSha256: string;
          heartbeatEvaluatedPolicySha256: string;
          heartbeatFrozenObjectiveSha256: string;
        })
      | undefined;
    if (
      !heartbeatPayload ||
      heartbeatPayload.sessionId !== sessionId ||
      heartbeatPayload.turnId !== trace.turnId ||
      heartbeatPayload.userMessageId !== trace.userMessageId ||
      heartbeatPayload.assistantMessageId !== assistantMessageId ||
      heartbeatPayload.requestActor.actorKind !== "system" ||
      heartbeatPayload.requestActor.actorId !== "system-heartbeat" ||
      (await readCanonicalChatMessage(runtime, heartbeatPayload.userMessageId))
    ) {
      return undefined;
    }
    verifyAutonomousChatAdmissionRunMetadata(run, { trace });

    const occurrence = await runtime.storage.heartbeatOccurrences.find(heartbeatPayload.heartbeatOccurrenceId);
    if (
      !occurrence ||
      occurrence.state !== "terminal" ||
      occurrence.terminalStatus !== "completed" ||
      !occurrence.terminalAt ||
      !occurrence.terminalHandoffSha256 ||
      !/^[a-f0-9]{64}$/u.test(occurrence.terminalHandoffSha256) ||
      occurrence.workspaceId !== heartbeatPayload.workspaceId ||
      occurrence.sessionId !== sessionId ||
      occurrence.sessionIncarnationId !== heartbeatPayload.sessionIncarnationId ||
      occurrence.admissionId !== heartbeatPayload.admissionId ||
      occurrence.admissionMaterialSha256 !== heartbeatPayload.admissionMaterialSha256 ||
      occurrence.aggregateRevision !== heartbeatPayload.admissionAggregateRevision ||
      occurrence.controllerGeneration !== heartbeatPayload.admissionControllerGeneration ||
      occurrence.systemActorId !== "system-heartbeat" ||
      occurrence.turnId !== heartbeatPayload.turnId ||
      occurrence.userMessageId !== heartbeatPayload.userMessageId ||
      occurrence.assistantMessageId !== heartbeatPayload.assistantMessageId ||
      occurrence.durableRunId !== runId ||
      occurrence.boundDurableRunId !== runId ||
      occurrence.claimSha256 !== heartbeatPayload.heartbeatClaimSha256 ||
      occurrence.evaluatedPolicySha256 !== heartbeatPayload.heartbeatEvaluatedPolicySha256 ||
      occurrence.frozenObjectiveSha256 !== heartbeatPayload.heartbeatFrozenObjectiveSha256 ||
      occurrence.capabilityProfileId !== heartbeatPayload.capabilityProfileId ||
      occurrence.capabilityProfileHash !== heartbeatPayload.capabilityProfileHash
    ) {
      return undefined;
    }

    const terminalHandoff = await runtime.storage.sessionMutationAdmissions.findVerifiedTerminalTurnWriteHandoff({
      admissionId: heartbeatPayload.admissionId,
      workspaceId: heartbeatPayload.workspaceId,
      sessionId,
      sessionIncarnationId: heartbeatPayload.sessionIncarnationId,
      turnId: heartbeatPayload.turnId,
      durableRunId: runId,
      userMessageId: heartbeatPayload.userMessageId,
      assistantMessageId: heartbeatPayload.assistantMessageId,
    });
    if (
      !terminalHandoff ||
      terminalHandoff.durableRunStatus !== "completed" ||
      terminalHandoff.traceStatus !== "completed" ||
      terminalHandoff.handoffSha256 !== occurrence.terminalHandoffSha256
    ) {
      return undefined;
    }

    const rawOutput = run.metadata?.[HEARTBEAT_DECISION_RAW_OUTPUT_METADATA_KEY];
    const observedReceipt = run.metadata?.[HEARTBEAT_DECISION_RECEIPT_METADATA_KEY];
    if (typeof rawOutput !== "string" || observedReceipt === undefined) {
      return undefined;
    }
    const expectedDecision = buildHeartbeatDecisionReceipt({
      occurrenceId: heartbeatPayload.heartbeatOccurrenceId,
      claimSha256: heartbeatPayload.heartbeatClaimSha256,
      rawOutput,
    });
    if (
      !expectedDecision.decision.notify ||
      canonicalJsonString(observedReceipt) !== canonicalJsonString(expectedDecision.receipt)
    ) {
      return undefined;
    }

    const authority = readChatTurnRuntimeAuthoritySeal(run.metadata?.[CHAT_TURN_RUNTIME_AUTHORITY_METADATA_KEY]);
    const terminalOutput = authority?.material.terminalOutput;
    if (
      !authority ||
      authority.material.runId !== runId ||
      authority.material.turnId !== trace.turnId ||
      authority.material.transitionKind !== "terminal" ||
      authority.material.durableStatus !== "completed" ||
      authority.material.traceStatus !== "completed" ||
      canonicalJsonString(authority.material.heartbeatDecisionReceipt) !==
        canonicalJsonString(expectedDecision.receipt) ||
      !terminalOutput ||
      terminalOutput.assistantMessageId !== assistantMessageId ||
      terminalOutput.outputTextSha256 !==
        hashChatTurnRuntimeAuthorityValue(expectedDecision.decision.normalizedMessage) ||
      terminalOutput.outputSummarySha256 !==
        hashChatTurnRuntimeAuthorityValue(expectedDecision.decision.normalizedMessage) ||
      expectedDecision.receipt.normalizedMessageSha256 !==
        hashHeartbeatDecisionUtf8(expectedDecision.decision.normalizedMessage) ||
      run.metadata?.outputText !== expectedDecision.decision.normalizedMessage ||
      run.metadata?.outputSummary !== expectedDecision.decision.normalizedMessage ||
      run.metadata?.finalOutput !== expectedDecision.decision.normalizedMessage ||
      run.metadata?.finalSummary !== expectedDecision.decision.normalizedMessage ||
      run.metadata?.outputMessageId !== undefined ||
      run.metadata?.outputTraceStatus !== undefined
    ) {
      return undefined;
    }

    const checkpoint = await runtime.storage.durableRuns.getLatestCheckpointByKind(runId, "run_completed");
    if (
      !checkpoint ||
      checkpoint.runId !== runId ||
      checkpoint.checkpointKind !== "run_completed" ||
      canonicalJsonString(checkpoint.state[HEARTBEAT_DECISION_RECEIPT_METADATA_KEY]) !==
        canonicalJsonString(expectedDecision.receipt) ||
      checkpoint.state[HEARTBEAT_DECISION_RAW_OUTPUT_METADATA_KEY] !== rawOutput ||
      checkpoint.state.assistantMessageId !== assistantMessageId ||
      checkpoint.state.outputText !== expectedDecision.decision.normalizedMessage ||
      checkpoint.state.outputSummary !== expectedDecision.decision.normalizedMessage ||
      checkpoint.state.finalOutput !== undefined ||
      checkpoint.state.finalSummary !== undefined
    ) {
      return undefined;
    }
    verifyCheckpointAnchoredChatTurnRuntimeAuthority(run.metadata, checkpoint.state);

    const message = await readCanonicalChatMessage(runtime, assistantMessageId);
    if (
      !message ||
      message.messageId !== assistantMessageId ||
      message.sessionId !== sessionId ||
      message.role !== "assistant" ||
      message.actorType !== "system" ||
      message.actorId !== "system-heartbeat" ||
      message.content !== expectedDecision.decision.normalizedMessage ||
      !Number.isFinite(Date.parse(message.timestamp))
    ) {
      return undefined;
    }

    const projectedMessage = projectChatMessageForPublic(message);
    if (!projectedMessage) return undefined;
    return {
      kind: "system_heartbeat",
      noticeId: assistantMessageId,
      turnId: trace.turnId,
      message: projectedMessage,
    };
  } catch {
    return undefined;
  }
}
