import { createHash } from "node:crypto";
import {
  canonicalJsonString,
  ConflictError,
  isCronRunTerminalStatus,
  isDurableRunTerminal,
  readDurableChatTurnExecutionPayloadAuthority,
  hasCurrentCronCreatorAuthority,
  isInboundTriggerEventType,
  renderCronRunPrompt,
  renderTriggeredCronPrompt,
  type AgentCommitmentRecord,
  type ApprovalRequest,
  type ChatSendMessageRequest,
  type ChatTurnFeatureReferences,
  type CronAgentTurnConfig,
  type CronRunExecutionToken,
  type ToolPolicyActorContext,
} from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import type { ActiveTurnAdmission } from "./chat-turn-types.js";
import type { ChatTurnAgentRunnerInput } from "./chat-turn-agent-runner.js";
import {
  CRON_CHAT_ADMISSION_IDENTITY_VERSION,
  type CanonicalCronChatAdmissionIdentity,
} from "./chat-durable-runtime-authority.js";
import { normalizeAgentTurnCronActionConfig } from "./gateway/cron-agent-turn-support.js";
import { assertTriggerOccurrenceEvidence } from "./trigger-dispatch-service.js";
import { buildAutonomousTurnContext, SCHEDULED_TURN_PERMISSION_PROFILE_ID } from "./gateway/autonomous-turn-policy.js";
import {
  buildScheduledCreatorIntersectionProfile,
  permissionProfileAppliesToCreator,
} from "./gateway/scheduled-profile-intersection.js";

export type ScheduledOccurrenceReference = NonNullable<ChatTurnFeatureReferences["scheduledOccurrence"]>;
export interface ScheduledChatAuthorityHost {
  storage: Pick<AsyncStorage, "cronJobs" | "cronRuns" | "durableRuns" | "permissionProfiles"> &
    Partial<Pick<AsyncStorage, "agentCommitments" | "triggers">>;
  listToolNames(): string[];
  isFeatureEnabled(flag: string): Promise<boolean>;
}

type ScheduledChatDispatchHost = ScheduledChatAuthorityHost & {
  storage: ScheduledChatAuthorityHost["storage"] & Pick<AsyncStorage, "sessionMutationAdmissions">;
};

export function buildCronChatAdmissionIdentity(token: CronRunExecutionToken): CanonicalCronChatAdmissionIdentity {
  const cronRunId = token.runId.trim(),
    jobId = token.jobId.trim(),
    executionGeneration = token.executionGeneration;
  if (!cronRunId || !jobId || !Number.isSafeInteger(executionGeneration) || executionGeneration < 1) {
    throw new Error(
      "Deterministic cron Chat admission requires a canonical cron run, job and positive execution generation.",
    );
  }
  const digest = createHash("sha256")
    .update(`${CRON_CHAT_ADMISSION_IDENTITY_VERSION}\0${cronRunId}`)
    .digest("hex")
    .slice(0, 40);
  return {
    version: CRON_CHAT_ADMISSION_IDENTITY_VERSION,
    cronRunId,
    jobId,
    executionGeneration,
    userMessageId: `msg_cron_user_${digest}`,
    turnId: `turn_cron_${digest}`,
    assistantMessageId: `msg_cron_assistant_${digest}`,
    durableRunId: `run_cron_chat_${digest}`,
  };
}

export function buildScheduledOccurrenceReference(
  identity: CanonicalCronChatAdmissionIdentity,
): ScheduledOccurrenceReference {
  return {
    ownerId: identity.cronRunId,
    revision: String(identity.executionGeneration),
    sha256: createHash("sha256").update(canonicalJsonString(identity)).digest("hex"),
  };
}

/** Current owner and immutable snapshot checks; this reference itself grants no authority. */
export async function readCurrentScheduledOccurrence(
  host: Pick<ScheduledChatAuthorityHost, "storage">,
  reference: ScheduledOccurrenceReference,
) {
  const run = await host.storage.cronRuns.get(reference.ownerId);
  if (!run || run.action !== "agent_turn" || isCronRunTerminalStatus(run.status))
    fail("Scheduled occurrence is no longer active.");
  const identity = buildCronChatAdmissionIdentity(run);
  if (canonicalJsonString(buildScheduledOccurrenceReference(identity)) !== canonicalJsonString(reference))
    fail("Scheduled occurrence reference differs from its canonical owner.");
  const job = await host.storage.cronJobs.get(run.jobId);
  if (!job || job.activeRunId !== run.runId || job.executionGeneration !== run.executionGeneration)
    fail("Scheduled occurrence lost its current execution generation.");
  if (run.actionSnapshot.action !== "agent_turn") fail("Scheduled occurrence has no immutable agent action.");
  const config = normalizeAgentTurnCronActionConfig(
    run.actionSnapshot.actionConfig as Record<string, unknown>,
  )?.agentTurn;
  if (!config || config.inertInboxFallback) fail("Scheduled occurrence is an inert reminder.");
  await assertTriggerOccurrenceEvidence(host, run);
  return { run, identity, config, job };
}

/** A schedule may open no more websites than the chat that made it. */
export function readScheduleWebAccess(
  config: Pick<CronAgentTurnConfig, "createdBy">,
): Pick<ToolPolicyActorContext, "fullWebAccess"> {
  return config.createdBy?.fullWebAccess === false ? { fullWebAccess: false } : {};
}

/** A check-in may open no more websites than the message it was inferred from. */
export async function readCheckInWebAccess(
  storage: Pick<AsyncStorage, "durableRuns">,
  { creatorReceipt }: AgentCommitmentRecord,
): Promise<Pick<ToolPolicyActorContext, "fullWebAccess">> {
  const source = creatorReceipt && (await storage.durableRuns.getRun(creatorReceipt.durableRunId));
  const message = source?.payload?.request as ChatSendMessageRequest | undefined;
  return message?.fullWebAccess === false ? { fullWebAccess: false } : {};
}

/** Revalidate at admission, durable prep, resume and each provider/tool dispatch. */
export async function assertScheduledOccurrenceCurrent(
  host: ScheduledChatAuthorityHost,
  input: {
    reference: ScheduledOccurrenceReference;
    admission: Pick<ActiveTurnAdmission, "identity" | "requestActor" | "admittedRequest" | "durableClaim">;
    /** The admission was read back from its stored durable run. */
    stored?: boolean;
  },
) {
  if (
    !(await host.isFeatureEnabled("scheduledChatTurnsV1Enabled")) ||
    (await host.isFeatureEnabled("autonomyV1Disabled"))
  )
    fail("Scheduled Chat execution is disabled.");
  const { run, identity, config, job } = await readCurrentScheduledOccurrence(host, input.reference);
  if (
    !config.createdBy ||
    (!config.commitment &&
      !hasCurrentCronCreatorAuthority({
        ...job,
        action: "agent_turn",
        actionConfig: run.actionSnapshot.actionConfig as typeof job.actionConfig,
      }))
  ) {
    fail("Scheduled creator authority is missing or differs from the immutable occurrence.");
  }
  let webAccess = readScheduleWebAccess(config);
  if (config.commitment) {
    const { storage } = host;
    if (!(await host.isFeatureEnabled("commitmentScheduledTurnsV1Enabled")) || !storage.agentCommitments)
      fail("Commitment Chat execution is disabled.");
    const commitment = await storage.agentCommitments.assertScheduledOccurrence(run.runId, config);
    webAccess = await readCheckInWebAccess(storage, commitment);
  }
  const { admission } = input;
  const systemActorId = `system:cron:${run.jobId}`;
  if (
    admission.requestActor.actorKind !== "system" ||
    admission.requestActor.actorId !== systemActorId ||
    admission.identity.turnId !== identity.turnId ||
    (admission.durableClaim && admission.durableClaim.durableRunId !== identity.durableRunId) ||
    (run.childSessionId && run.childSessionId !== admission.identity.sessionId) ||
    (run.childTurnId && run.childTurnId !== identity.turnId) ||
    (run.childDurableRunId && run.childDurableRunId !== identity.durableRunId) ||
    // The second form is the same prompt without the late notice, as versions before the notice stored it. A new
    // admission must match exactly.
    (admission.admittedRequest.content !== renderCronRunPrompt(config.prompt, run) &&
      ((run.status === "admitting" && !input.stored && !admission.durableClaim) ||
        admission.admittedRequest.content !==
          renderTriggeredCronPrompt(config.prompt, run.actionSnapshot.eventSource))) ||
    admission.admittedRequest.permissionProfileId !== SCHEDULED_TURN_PERMISSION_PROFILE_ID ||
    (config.sessionId && config.sessionId !== admission.identity.sessionId)
  )
    fail("Scheduled Chat admission does not match the exact occurrence and actor.");
  const expectedPolicy = buildAutonomousTurnContext({
    kind: "scheduled",
    systemActorId,
    runId: run.runId,
    sessionId: admission.identity.sessionId,
  }).policyContext;
  if (isInboundTriggerEventType(run.actionSnapshot.eventSource?.eventType)) {
    expectedPolicy.sourceTrustLevel = "untrusted_external";
  }
  {
    const creatorId = config.createdBy.permissionProfileId?.trim();
    if (!creatorId) fail("Scheduled creator has no permission profile provenance.");
    const creator = await host.storage.permissionProfiles.getProfile(creatorId);
    if (
      creator.status !== "active" ||
      !permissionProfileAppliesToCreator({
        profile: creator,
        creatorActorId: config.createdBy.operatorId?.trim() || config.createdBy.authActorId?.trim(),
        workspaceId: admission.identity.workspaceId,
      })
    )
      fail("Scheduled creator permission scope is no longer active.");
    const intersection = buildScheduledCreatorIntersectionProfile({
      creatorProfile: creator,
      runId: run.runId,
      knownToolNames: host.listToolNames(),
      now: run.createdAt,
    });
    expectedPolicy.permissionProfile = intersection;
    expectedPolicy.permissionProfileId = intersection.profileId;
    expectedPolicy.workspaceId = admission.identity.workspaceId;
    Object.assign(expectedPolicy, webAccess);
  }
  const request = admission.admittedRequest as typeof admission.admittedRequest & { policyContext?: unknown };
  if (canonicalJsonString(request.policyContext) !== canonicalJsonString(expectedPolicy))
    fail("Scheduled creator or restricted policy changed after admission.");
  return { run, identity, config, policyContext: expectedPolicy };
}

export function assertScheduledConfigMatches(config: CronAgentTurnConfig, admitted: CronAgentTurnConfig): void {
  const normalized = normalizeAgentTurnCronActionConfig({ agentTurn: config })?.agentTurn;
  if (canonicalJsonString(normalized) !== canonicalJsonString(admitted))
    fail("Scheduled invocation differs from its immutable action snapshot.");
}

/** Only the durable owner can supply the actor/request checked at dispatch. */
export async function assertScheduledChatDispatchCurrent(
  host: ScheduledChatDispatchHost,
  input: Pick<
    ChatTurnAgentRunnerInput,
    "featureAdmission" | "policyRunId" | "canonicalWriteFence" | "sessionId" | "turnId" | "workspaceId"
  >,
): Promise<void> {
  const expected = input.featureAdmission;
  if (!expected?.references.scheduledOccurrence) return;
  const runId = input.policyRunId;
  if (!runId || !input.canonicalWriteFence) fail("Scheduled dispatch requires a durable write fence.");
  await input.canonicalWriteFence(async () => {
    await readScheduledChatDispatchAuthority(host, runId, input);
  });
}

/** The approval worker reuses its recorded Chat owner instead of selecting a synthetic profile by ID. */
export async function resolveScheduledApprovalReplayPolicy(
  host: ScheduledChatDispatchHost,
  approval: ApprovalRequest,
  request: Record<string, unknown>,
) {
  const { runId, sessionId, turnId, workspaceId, toolName, permissionProfileId } = approval.linkage ?? {};
  if (
    approval.status !== "approved" ||
    approval.linkage?.actionType !== "tool.invoke" ||
    !runId ||
    !sessionId ||
    !turnId ||
    !workspaceId ||
    !toolName ||
    approval.kind !== toolName ||
    request.toolName !== toolName ||
    request.runId !== runId ||
    request.sessionId !== sessionId ||
    request.turnId !== turnId ||
    request.workspaceId !== workspaceId
  )
    fail("Scheduled tool approval has no matching durable Chat owner.");

  const { policyContext } = await readScheduledChatDispatchAuthority(host, runId, { sessionId, turnId, workspaceId });
  if (permissionProfileId !== policyContext.permissionProfileId) {
    fail("Scheduled tool approval does not match its admitted permission profile.");
  }
  return { ...policyContext, runId, surface: "chat" as const };
}

async function readScheduledChatDispatchAuthority(
  host: ScheduledChatDispatchHost,
  runId: string,
  input: Pick<ChatTurnAgentRunnerInput, "featureAdmission" | "sessionId" | "turnId" | "workspaceId">,
) {
  const expected = input.featureAdmission;
  const run = await host.storage.durableRuns.getRun(runId);
  const payload = readDurableChatTurnExecutionPayloadAuthority({
    workflowKey: run.workflowKey,
    durableRunId: runId,
    payload: run.payload,
  });
  if (
    !payload ||
    isDurableRunTerminal(run.status) ||
    payload.sessionId !== input.sessionId ||
    payload.turnId !== input.turnId ||
    payload.workspaceId !== input.workspaceId ||
    (expected && payload.featureReferenceSha256 !== expected.referenceSha256)
  )
    fail("Scheduled durable payload no longer owns this dispatch.");

  const identity = {
    admissionId: payload.admissionId,
    sessionIncarnationId: payload.sessionIncarnationId,
    workspaceId: payload.workspaceId,
    sessionId: payload.sessionId,
    turnId: payload.turnId,
    aggregateRevision: payload.admissionAggregateRevision,
    controllerGeneration: payload.admissionControllerGeneration,
    materialSha256: payload.admissionMaterialSha256,
  };
  const [binding, admitted, features] = await Promise.all([
    host.storage.sessionMutationAdmissions.findDurableRunBinding(identity),
    host.storage.sessionMutationAdmissions.get(identity.admissionId),
    host.storage.sessionMutationAdmissions.findFeatureReferences(identity),
  ]);
  const reference = features?.references.scheduledOccurrence;
  if (
    binding?.durableRunId !== runId ||
    !admitted ||
    admitted.status === "cancelled" ||
    admitted.actorKind !== "system" ||
    admitted.actorId !== payload.requestActor.actorId ||
    !features ||
    !reference ||
    features.referenceSha256 !== payload.featureReferenceSha256 ||
    (expected && canonicalJsonString(features.references) !== canonicalJsonString(expected.references)) ||
    createHash("sha256").update(canonicalJsonString(features.references)).digest("hex") !==
      payload.featureReferenceSha256
  )
    fail("Scheduled dispatch feature binding is stale.");

  const current = await assertScheduledOccurrenceCurrent(host, {
    reference,
    admission: {
      identity,
      admittedRequest: payload.request as ActiveTurnAdmission["admittedRequest"],
      requestActor: payload.requestActor as ActiveTurnAdmission["requestActor"],
    },
    stored: true,
  });
  if (
    current.identity.durableRunId !== runId ||
    canonicalJsonString(payload.cronAdmission) !== canonicalJsonString(current.identity)
  )
    fail("Scheduled dispatch has conflicting cron authority.");
  return current;
}

function fail(message: string): never {
  throw new ConflictError({ message });
}
