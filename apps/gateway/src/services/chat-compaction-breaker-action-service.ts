import { createHash, randomUUID } from "node:crypto";
import type {
  ApprovalCreateInput,
  ApprovalRequest,
  ChatCompactionBreakerApprovalCreateRequest,
  ChatCompactionBreakerApprovalCreateResponse,
  ChatCompactionBreakerActionCreateRequest,
  ChatCompactionBreakerActionRecord,
  ChatCompactionBreakerRepairResponse,
  ChatContextCompactionPause,
} from "@goatcitadel/contracts";
import { ConflictError, NotFoundError } from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";

const DEFAULT_ACTION_TTL_SECONDS = 120;
export const CHAT_COMPACTION_BREAKER_MIN_ACTION_TTL_SECONDS = 30;
export const CHAT_COMPACTION_BREAKER_MAX_ACTION_TTL_SECONDS = 300;
const MAX_RECOVERY_REASON_LENGTH = 512;

export const CHAT_COMPACTION_BREAKER_APPROVAL_SCHEMA_VERSION = "chat_compaction_breaker_approval.v1" as const;

const NO_SIGN_IN_ACTOR_ID = "auth:none";

/** The approval in the owner's words; the exact action is the payload beside them. */
const RECOVERY_APPROVAL_WORDS = {
  force: {
    title: "Try shortening this conversation again?",
    summary: "Your next message shortens the older ones first. The model then reads a summary of them.",
    impact: "Allows one try. No message is deleted, and you still see all of them.",
  },
  repair: {
    title: "Set the damaged shortening record aside?",
    summary: "GoatCitadel's record of earlier shortening in this conversation is damaged and can't be used.",
    impact: "The record is kept but no longer used. No message is deleted. Another approval then allows the next try.",
  },
} as const;

/** The operator a recovery is bound to. `noSignIn` marks the single operator of a Gateway without sign-in. */
export interface ChatCompactionRecoveryOperator {
  actorId: string;
  noSignIn?: true;
}

/**
 * Credentialed operators by their own id, or exactly the `none` / `auth:none` pair that the auth plugin mints only
 * while the Gateway's own sign-in mode is none. Either half of that pair on its own is never an operator.
 */
export function resolveCompactionRecoveryOperator(
  source: string | undefined,
  id: string | undefined,
): ChatCompactionRecoveryOperator | undefined {
  const actorId = id?.trim();
  if (source === "none") return actorId === NO_SIGN_IN_ACTOR_ID ? { actorId, noSignIn: true } : undefined;
  const credentialed = source === "token" || source === "basic" || source === "loopback";
  return credentialed && actorId && actorId !== NO_SIGN_IN_ACTOR_ID ? { actorId } : undefined;
}

type ActionRepository = Pick<
  AsyncStorage["chatConversationSummaries"],
  | "getCompactionBreaker"
  | "createCompactionBreakerAction"
  | "getCompactionBreakerAction"
  | "findPendingCompactionBreakerForceAction"
  | "listPendingForceActionDimensions"
  | "consumeCompactionBreakerRepairAction"
>;

export interface ChatCompactionBreakerGovernanceDecision {
  decision: "allow" | "deny" | "require_approval";
  decisionId: string;
  approvalId?: string;
  approvalStatus?: "approved" | "pending" | "denied" | "expired" | "revoked";
  approvalBindingHash?: string;
}

export interface ChatCompactionBreakerGovernancePort {
  authorize(input: {
    actionId: string;
    sessionId: string;
    dimensionHash: string;
    actionKind: "force" | "repair";
    expectedBreakerRevision: number;
    actorHash: string;
    reason: string;
    requestedApprovalId?: string;
    requestEvidenceHash: string;
    expectedApprovalBindingHash: string;
  }): Promise<ChatCompactionBreakerGovernanceDecision>;
}

export interface ChatCompactionBreakerAuditPort {
  append(input: {
    eventKind: "chat.compaction_breaker.action_requested";
    actionId: string;
    sessionId: string;
    dimensionHash: string;
    actionKind: "force" | "repair";
    expectedBreakerRevision: number;
    actorHash: string;
    requestEvidenceHash: string;
    policyDecisionHash: string;
    approvalId?: string;
    actionStatus: "pending" | "rejected";
    rejectionReason?: string;
  }): Promise<{ committed: boolean; receiptId?: string }>;
}

export interface ChatCompactionBreakerApprovalPort {
  create(input: ApprovalCreateInput, authority?: { ttlMs: number }): Promise<ApprovalRequest>;
  /** The recovery approvals of one conversation, newest first. */
  listForSession(sessionId: string): Promise<ApprovalRequest[]>;
}

export interface ChatCompactionBreakerActionServiceDependencies {
  repository: ActionRepository;
  governance: ChatCompactionBreakerGovernancePort;
  audit: ChatCompactionBreakerAuditPort;
  approvals: ChatCompactionBreakerApprovalPort;
  resolveSessionWorkspaceId(sessionId: string): Promise<string>;
  isUseAuthorized(input: { action: ChatCompactionBreakerActionRecord; observedAt: string }): Promise<boolean>;
  now?: () => Date;
  createActionId?: () => string;
}

/**
 * What an approved retry means for the message being sent: the action that is used up by it, or that the action is for
 * another model, other tools or other skills. The operator allowed a try with the next message, so that one is shortened
 * too, but the action stays for the messages it was approved for.
 */
export type ChatCompactionPendingRetry = { actionId: string; actorHash: string } | "for_other_tools";

type RecoveryOfPause = ChatCompactionRecoveryOperator & {
  sessionId: string;
  pause: Pick<ChatContextCompactionPause, "actionKind" | "dimensionHash" | "breakerRevision">;
};

export class ChatCompactionBreakerActionService {
  private readonly now: () => Date;
  private readonly createActionId: () => string;

  public constructor(private readonly dependencies: ChatCompactionBreakerActionServiceDependencies) {
    this.now = dependencies.now ?? (() => new Date());
    this.createActionId = dependencies.createActionId ?? (() => randomUUID());
  }

  public async createAction(
    input: ChatCompactionRecoveryOperator & {
      sessionId: string;
      request: ChatCompactionBreakerActionCreateRequest;
    },
  ): Promise<ChatCompactionBreakerActionRecord> {
    const actorHash = hashActorId(input.actorId, input.noSignIn);
    await this.requireRecoveryBreakerState(input.sessionId, input.request);
    const actionId = this.createActionId();
    const createdAt = this.now().toISOString();
    const expiresAt = await this.resolveActionExpiry(input.sessionId, input.request, createdAt);
    const reason = normalizeRecoveryReason(input.request.reason);
    const binding = {
      version: 1,
      actionId,
      sessionId: input.sessionId,
      dimensionHash: input.request.dimensionHash,
      actionKind: input.request.actionKind,
      expectedBreakerRevision: input.request.expectedBreakerRevision,
      actorHash,
      reason,
      approvalId: input.request.approvalId ?? null,
      createdAt,
      expiresAt,
    } as const;
    const requestEvidenceHash = hashEvidence("request", binding);
    const expectedApprovalBindingHash = hashEvidence("approval-binding", {
      version: 1,
      sessionId: input.sessionId,
      dimensionHash: input.request.dimensionHash,
      actionKind: input.request.actionKind,
      expectedBreakerRevision: input.request.expectedBreakerRevision,
      actorHash,
      reason,
    });
    const decision = await this.dependencies.governance.authorize({
      actionId,
      sessionId: input.sessionId,
      dimensionHash: input.request.dimensionHash,
      actionKind: input.request.actionKind,
      expectedBreakerRevision: input.request.expectedBreakerRevision,
      actorHash,
      reason,
      ...(input.request.approvalId ? { requestedApprovalId: input.request.approvalId } : {}),
      requestEvidenceHash,
      expectedApprovalBindingHash,
    });
    const policyDecisionHash = hashEvidence("policy", {
      version: 1,
      requestEvidenceHash,
      sessionId: input.sessionId,
      dimensionHash: input.request.dimensionHash,
      actionKind: input.request.actionKind,
      expectedBreakerRevision: input.request.expectedBreakerRevision,
      actorHash,
      decision: decision.decision,
      decisionId: decision.decisionId,
      approvalId: decision.approvalId ?? null,
      approvalStatus: decision.approvalStatus ?? null,
      approvalBindingHash: decision.approvalBindingHash ?? null,
    });
    const rejectionReason = resolveGovernanceRejection({
      requestedApprovalId: input.request.approvalId,
      expectedApprovalBindingHash,
      decision,
    });
    const status = rejectionReason ? ("rejected" as const) : ("pending" as const);
    const approvalId = status === "pending" ? decision.approvalId : input.request.approvalId;
    const auditReceipt = await this.dependencies.audit.append({
      eventKind: "chat.compaction_breaker.action_requested",
      actionId,
      sessionId: input.sessionId,
      dimensionHash: input.request.dimensionHash,
      actionKind: input.request.actionKind,
      expectedBreakerRevision: input.request.expectedBreakerRevision,
      actorHash,
      requestEvidenceHash,
      policyDecisionHash,
      ...(approvalId ? { approvalId } : {}),
      actionStatus: status,
      ...(rejectionReason ? { rejectionReason } : {}),
    });
    if (!auditReceipt.committed || !auditReceipt.receiptId?.trim()) {
      throw new ConflictError({
        code: "STATE_CONFLICT",
        message: "Compaction breaker action was not persisted because its audit receipt did not commit",
      });
    }
    const auditEvidenceHash = hashEvidence("audit", {
      version: 1,
      requestEvidenceHash,
      policyDecisionHash,
      actionId,
      sessionId: input.sessionId,
      dimensionHash: input.request.dimensionHash,
      actionKind: input.request.actionKind,
      expectedBreakerRevision: input.request.expectedBreakerRevision,
      actorHash,
      status,
      rejectionReason: rejectionReason ?? null,
      receiptId: auditReceipt.receiptId,
    });
    return await this.dependencies.repository.createCompactionBreakerAction({
      actionId,
      sessionId: input.sessionId,
      dimensionHash: input.request.dimensionHash,
      actionKind: input.request.actionKind,
      expectedBreakerRevision: input.request.expectedBreakerRevision,
      actorHash,
      requestEvidenceHash,
      policyDecisionHash,
      auditEvidenceHash,
      ...(approvalId ? { approvalId } : {}),
      reason,
      status,
      ...(rejectionReason ? { rejectionReason } : {}),
      createdAt,
      expiresAt,
    });
  }

  public async requestApproval(
    input: ChatCompactionRecoveryOperator & {
      sessionId: string;
      request: ChatCompactionBreakerApprovalCreateRequest;
    },
  ): Promise<ChatCompactionBreakerApprovalCreateResponse> {
    const actorHash = hashActorId(input.actorId, input.noSignIn);
    await this.requireRecoveryBreakerState(input.sessionId, input.request);
    const workspaceId = await this.dependencies.resolveSessionWorkspaceId(input.sessionId);
    const reason = normalizeRecoveryReason(input.request.reason);
    const ttlSeconds = normalizeActionTtl(input.request.expiresInSeconds);
    const ttlMs = ttlSeconds * 1_000;
    const approvalBindingHash = buildChatCompactionBreakerApprovalBindingHashFromActorHash({
      sessionId: input.sessionId,
      dimensionHash: input.request.dimensionHash,
      actionKind: input.request.actionKind,
      expectedBreakerRevision: input.request.expectedBreakerRevision,
      actorHash,
      reason,
    });
    const payload = {
      schemaVersion: CHAT_COMPACTION_BREAKER_APPROVAL_SCHEMA_VERSION,
      sessionId: input.sessionId,
      dimensionHash: input.request.dimensionHash,
      actionKind: input.request.actionKind,
      expectedBreakerRevision: input.request.expectedBreakerRevision,
      actorHash,
      reason,
      approvalBindingHash,
    } as const;
    const approval = await this.dependencies.approvals.create(
      {
        kind: "chat_compaction_breaker_recovery",
        riskLevel: "danger",
        payload,
        preview: {
          ...RECOVERY_APPROVAL_WORDS[input.request.actionKind],
          ...payload,
          expiresInSeconds: ttlSeconds,
          rollbackNote: "There is nothing to undo: no message is changed or deleted.",
        },
        linkage: {
          sessionId: input.sessionId,
          workspaceId,
          actionType: `chat_compaction_breaker_${input.request.actionKind}`,
        },
      },
      { ttlMs },
    );
    assertCanonicalRecoveryApproval(approval, {
      payload,
      ttlMs,
      linkage: {
        sessionId: input.sessionId,
        workspaceId,
        actionType: `chat_compaction_breaker_${input.request.actionKind}`,
      },
    });
    return { approval, approvalBindingHash };
  }

  public async inspectAction(
    input: ChatCompactionRecoveryOperator & { sessionId: string; actionId: string },
  ): Promise<ChatCompactionBreakerActionRecord> {
    const action = await this.dependencies.repository.getCompactionBreakerAction(
      input.actionId,
      this.now().toISOString(),
    );
    assertActorBoundAction(action, input.sessionId, hashActorId(input.actorId, input.noSignIn));
    return action;
  }

  public async repair(
    input: ChatCompactionRecoveryOperator & { sessionId: string; actionId: string },
  ): Promise<ChatCompactionBreakerRepairResponse> {
    const action = await this.inspectAction(input);
    if (action.actionKind !== "repair" || action.status !== "pending") {
      throw new ConflictError({ code: "STATE_CONFLICT", message: "A pending repair action is required" });
    }
    const consumedAt = this.now().toISOString();
    if (!(await this.mayUse(action, consumedAt))) {
      throw new ConflictError({
        code: "STATE_CONFLICT",
        message: "The pending repair action is no longer authorized by current policy and approval state",
      });
    }
    return await this.dependencies.repository.consumeCompactionBreakerRepairAction({
      actionId: action.actionId,
      sessionId: action.sessionId,
      dimensionHash: action.dimensionHash,
      actorHash: action.actorHash,
      consumedAt,
    });
  }

  /** The approved retry that still waits for this operator's next message, if policy and the approval still allow it. */
  public async findUsableForceAction(
    input: ChatCompactionRecoveryOperator & { sessionId: string; dimensionHash: string },
  ): Promise<ChatCompactionBreakerActionRecord | undefined> {
    const observedAt = this.now().toISOString();
    const action = await this.dependencies.repository.findPendingCompactionBreakerForceAction({
      sessionId: input.sessionId,
      dimensionHash: input.dimensionHash,
      actorHash: hashActorId(input.actorId, input.noSignIn),
      observedAt,
    });
    return action && (await this.mayUse(action, observedAt)) ? action : undefined;
  }

  /** How far this operator's recovery has come: a retry that waits for the next message, or an approval for one. */
  public async findRecovery(input: RecoveryOfPause): Promise<{ retryUntil?: string; approvalId?: string }> {
    const { pause, ...operator } = input;
    const retry =
      pause.actionKind === "force"
        ? await this.findUsableForceAction({ ...operator, dimensionHash: pause.dimensionHash })
        : undefined;
    if (retry) return { retryUntil: retry.expiresAt };
    const approvalId = await this.findOpenApproval(input);
    return approvalId ? { approvalId } : {};
  }

  /** The approval that was already asked for, pending or given, if it can still start exactly this recovery. */
  private async findOpenApproval({ pause, ...input }: RecoveryOfPause): Promise<string | undefined> {
    const actorHash = hashActorId(input.actorId, input.noSignIn);
    const usableUntil = this.now().getTime() + CHAT_COMPACTION_BREAKER_MIN_ACTION_TTL_SECONDS * 1_000;
    return (await this.listApprovals(input.sessionId)).find(
      ({ status, expiresAt, payload }) =>
        (status === "pending" || status === "approved") &&
        Date.parse(expiresAt ?? "") >= usableUntil &&
        payload.actorHash === actorHash &&
        payload.actionKind === pause.actionKind &&
        payload.dimensionHash === pause.dimensionHash &&
        payload.expectedBreakerRevision === pause.breakerRevision,
    )?.approvalId;
  }

  /**
   * Called by canonical Chat preparation only after capability profile and
   * compaction dimension sealing. The returned reference is server-derived;
   * no client actor hash or force boolean crosses the route boundary.
   */
  public async resolvePendingForceAction(
    input: ChatCompactionRecoveryOperator & { sessionId: string; sealedDimensionHash: string },
  ): Promise<ChatCompactionPendingRetry | undefined> {
    const { sealedDimensionHash, ...operator } = input;
    const waiting = await this.dependencies.repository.listPendingForceActionDimensions(input.sessionId);
    const others = waiting.filter((dimensionHash) => dimensionHash !== sealedDimensionHash);
    if (others.length < waiting.length) {
      const action = await this.findUsableForceAction({ ...operator, dimensionHash: sealedDimensionHash });
      if (action) return { actionId: action.actionId, actorHash: action.actorHash };
    }
    for (const dimensionHash of others) {
      if (await this.findUsableForceAction({ ...operator, dimensionHash })) return "for_other_tools";
    }
    return undefined;
  }

  /** A recovery ends with its approval, which may have been given a while ago. A missing or old one is refused later. */
  private async resolveActionExpiry(
    sessionId: string,
    request: ChatCompactionBreakerActionCreateRequest,
    createdAt: string,
  ): Promise<string> {
    const startedAt = Date.parse(createdAt);
    const asked = startedAt + normalizeActionTtl(request.expiresInSeconds) * 1_000;
    const approvals = await this.listApprovals(sessionId);
    const approval = approvals.find(({ approvalId }) => approvalId === request.approvalId);
    const approvedUntil = Date.parse(approval?.expiresAt ?? "");
    return new Date(approvedUntil > startedAt ? Math.min(asked, approvedUntil) : asked).toISOString();
  }

  private listApprovals(sessionId: string): Promise<ApprovalRequest[]> {
    return this.dependencies.approvals.listForSession(sessionId);
  }

  private mayUse(action: ChatCompactionBreakerActionRecord, observedAt: string): Promise<boolean> {
    return this.dependencies.isUseAuthorized({ action, observedAt });
  }

  private async requireRecoveryBreakerState(
    sessionId: string,
    request: Pick<ChatCompactionBreakerActionCreateRequest, "dimensionHash" | "actionKind" | "expectedBreakerRevision">,
  ): Promise<void> {
    const breaker = await this.dependencies.repository.getCompactionBreaker(sessionId, request.dimensionHash);
    if (!breaker) {
      throw new NotFoundError({
        entity: "Chat compaction breaker",
        id: `${sessionId}/${request.dimensionHash}`,
      });
    }
    if (breaker.revision !== request.expectedBreakerRevision) {
      throw new ConflictError({
        code: "STATE_CONFLICT",
        message: "Chat compaction breaker revision changed; reload durable state before requesting recovery",
      });
    }
    if (request.actionKind === "force" && breaker.status !== "tripped") {
      throw new ConflictError({
        code: "STATE_CONFLICT",
        message: "A force action is recovery-only and requires an exactly tripped compaction breaker",
      });
    }
    if (request.actionKind === "repair" && breaker.status !== "blocked_corrupt") {
      throw new ConflictError({
        code: "STATE_CONFLICT",
        message: "A repair action is recovery-only and requires blocked corrupt compaction state",
      });
    }
  }
}

/** What the recovery routes need of the service. */
export type ChatCompactionRecoveryRoutes = Pick<
  ChatCompactionBreakerActionService,
  "requestApproval" | "createAction" | "inspectAction" | "repair"
>;

export function hashActorId(actorId: string, noSignIn = false): string {
  const normalized = actorId.trim();
  if (!normalized || (normalized === NO_SIGN_IN_ACTOR_ID) !== noSignIn) {
    throw new ConflictError({ code: "STATE_CONFLICT", message: "A specific authenticated operator is required" });
  }
  return `sha256:${createHash("sha256").update(normalized).digest("hex")}`;
}

export function buildChatCompactionBreakerApprovalBindingHash(input: {
  sessionId: string;
  dimensionHash: string;
  actionKind: "force" | "repair";
  expectedBreakerRevision: number;
  actorId: string;
  reason: string;
}): string {
  return buildChatCompactionBreakerApprovalBindingHashFromActorHash({
    ...input,
    actorHash: hashActorId(input.actorId),
  });
}

export function buildChatCompactionBreakerApprovalBindingHashFromActorHash(input: {
  sessionId: string;
  dimensionHash: string;
  actionKind: "force" | "repair";
  expectedBreakerRevision: number;
  actorHash: string;
  reason: string;
}): string {
  return hashEvidence("approval-binding", {
    version: 1,
    sessionId: input.sessionId,
    dimensionHash: input.dimensionHash,
    actionKind: input.actionKind,
    expectedBreakerRevision: input.expectedBreakerRevision,
    actorHash: input.actorHash,
    reason: input.reason.trim(),
  });
}

function assertCanonicalRecoveryApproval(
  approval: ApprovalRequest,
  expected: {
    payload: {
      schemaVersion: typeof CHAT_COMPACTION_BREAKER_APPROVAL_SCHEMA_VERSION;
      sessionId: string;
      dimensionHash: string;
      actionKind: "force" | "repair";
      expectedBreakerRevision: number;
      actorHash: string;
      reason: string;
      approvalBindingHash: string;
    };
    ttlMs: number;
    linkage: {
      sessionId: string;
      workspaceId: string;
      actionType: string;
    };
  },
): void {
  const expectedPayloadKeys = Object.keys(expected.payload).sort();
  const actualPayloadKeys = Object.keys(approval.payload).sort();
  const payloadMatches =
    actualPayloadKeys.length === expectedPayloadKeys.length &&
    actualPayloadKeys.every(
      (key, index) =>
        key === expectedPayloadKeys[index] &&
        approval.payload[key] === (expected.payload as Record<string, unknown>)[key],
    );
  const createdAtMs = Date.parse(approval.createdAt);
  const expiresAtMs = approval.expiresAt ? Date.parse(approval.expiresAt) : Number.NaN;
  const exactDatabaseTtl =
    Number.isFinite(createdAtMs) &&
    Number.isFinite(expiresAtMs) &&
    expiresAtMs - createdAtMs === expected.ttlMs &&
    expected.ttlMs >= CHAT_COMPACTION_BREAKER_MIN_ACTION_TTL_SECONDS * 1_000 &&
    expected.ttlMs <= CHAT_COMPACTION_BREAKER_MAX_ACTION_TTL_SECONDS * 1_000;
  if (
    approval.kind !== "chat_compaction_breaker_recovery" ||
    approval.riskLevel !== "danger" ||
    (approval.status !== "pending" && approval.status !== "rejected") ||
    !exactDatabaseTtl ||
    approval.preview.expiresInSeconds !== expected.ttlMs / 1_000 ||
    approval.preview.expiresAt !== undefined ||
    approval.linkage?.sessionId !== expected.linkage.sessionId ||
    approval.linkage?.workspaceId !== expected.linkage.workspaceId ||
    approval.linkage?.actionType !== expected.linkage.actionType ||
    !payloadMatches
  ) {
    throw new ConflictError({
      code: "STATE_CONFLICT",
      message: "Canonical approval creation changed the governed compaction recovery boundary",
    });
  }
}

function normalizeRecoveryReason(reason: string): string {
  const normalized = reason.trim();
  if (!normalized || normalized.length > MAX_RECOVERY_REASON_LENGTH) {
    throw new RangeError(`reason must be between 1 and ${MAX_RECOVERY_REASON_LENGTH} characters`);
  }
  return normalized;
}

function resolveGovernanceRejection(input: {
  requestedApprovalId?: string;
  expectedApprovalBindingHash: string;
  decision: ChatCompactionBreakerGovernanceDecision;
}): string | undefined {
  if (input.decision.decision === "deny") {
    return "Denied by deny-wins policy";
  }
  if (input.decision.decision === "require_approval") {
    return "An approved operator decision is required";
  }
  if (!input.requestedApprovalId || !input.decision.approvalId) {
    return "Approved evidence is required for this action";
  }
  if (input.requestedApprovalId !== input.decision.approvalId) {
    return "Approval evidence does not match the requested approval";
  }
  if (input.decision.approvalStatus !== "approved") {
    return "Approval evidence is not currently approved";
  }
  if (input.decision.approvalBindingHash !== input.expectedApprovalBindingHash) {
    return "Approval evidence does not match the action boundary";
  }
  return undefined;
}

function assertActorBoundAction(action: ChatCompactionBreakerActionRecord, sessionId: string, actorHash: string): void {
  if (action.sessionId !== sessionId) {
    throw new NotFoundError({ entity: "Chat compaction breaker action", id: action.actionId });
  }
  if (action.actorHash !== actorHash) {
    throw new ConflictError({ code: "STATE_CONFLICT", message: "Action is bound to a different operator" });
  }
}

function normalizeActionTtl(value: number | undefined): number {
  const ttl = value ?? DEFAULT_ACTION_TTL_SECONDS;
  if (
    !Number.isSafeInteger(ttl) ||
    ttl < CHAT_COMPACTION_BREAKER_MIN_ACTION_TTL_SECONDS ||
    ttl > CHAT_COMPACTION_BREAKER_MAX_ACTION_TTL_SECONDS
  ) {
    throw new RangeError(
      `expiresInSeconds must be an integer between ${CHAT_COMPACTION_BREAKER_MIN_ACTION_TTL_SECONDS} and ${CHAT_COMPACTION_BREAKER_MAX_ACTION_TTL_SECONDS}`,
    );
  }
  return ttl;
}

function hashEvidence(namespace: string, value: unknown): string {
  return `sha256:${createHash("sha256")
    .update(`${namespace}:${stableJson(value)}`)
    .digest("hex")}`;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
    .join(",")}}`;
}
