import { classifyApprovalRememberability } from "./approval-rememberability.js";
import type { McpElicitationRequest } from "./mcp.js";
import type { RemoteWorkerNativeFileStaging } from "./remote-worker-native-file-staging.js";

export const APPROVAL_EXPIRY_ACTOR_ID = "system:approval-expiry" as const;

export type ApprovalStatus = "pending" | "approved" | "rejected" | "edited";
/** Canonical resolution reason; distinct from execution/delivery success. */
export type ApprovalResolutionOutcome =
  | "approved"
  | "denied"
  | "withdrawn"
  | "expired"
  | "policy_blocked"
  | "delivery_failed"
  | "unknown";
export type ApprovalActionOutcome = "executed" | "policy_blocked" | "delivery_failed" | "unknown";
export type ApprovalExplanationStatus = "not_requested" | "pending" | "completed" | "failed";

export interface ApprovalLinkage {
  sessionId?: string;
  turnId?: string;
  taskId?: string;
  workspaceId?: string;
  runId?: string;
  durableRunId?: string;
  proactiveRunId?: string;
  originSurface?: import("./proactive.js").ProactiveOriginSurface;
  externalReferenceRoots?: import("./proactive.js").ProactiveReferenceRootRecord[];
  correlationId?: string;
  traceId?: string;
  connectorId?: string;
  tokenId?: string;
  toolName?: string;
  actionType?: string;
  operatorId?: string;
  authActorId?: string;
  authActorSource?: "none" | "token" | "basic" | "loopback" | "sse" | "device" | "companion" | "a2a_peer" | "mesh_node";
  permissionProfileId?: string;
  localOperatorOverrideId?: string;
}

export interface ApprovalExplanation {
  summary: string;
  riskExplanation: string;
  saferAlternative?: string;
  generatedAt: string;
  providerId?: string;
  model?: string;
}

export type ApprovalFollowUpStatus = "none" | "queued" | ApprovalEffectStatus;

export interface ApprovalFollowUpState {
  status: ApprovalFollowUpStatus;
  effectId?: string;
  effectKind?: ApprovalEffectKind;
  targetKind?: ApprovalEffectTargetKind;
  targetId?: string;
  reason?: string;
  updatedAt?: string;
  completedAt?: string;
}

export type ShellRiskLevel = "info" | "caution" | "danger";

export interface ShellRiskFinding {
  readonly level: ShellRiskLevel;
  readonly label: string;
  readonly explanation: string;
}

export interface ShellExplanationDetail {
  readonly label: string;
  readonly value: string;
  readonly note?: string;
  readonly noteLevel?: ShellRiskLevel;
}

export interface ShellCommandExplanation {
  readonly command: string;
  readonly parsed: boolean;
  readonly program?: string;
  readonly summary: string;
  readonly details: readonly ShellExplanationDetail[];
  readonly risks: readonly ShellRiskFinding[];
  readonly highestRisk: ShellRiskLevel;
}

/** Companion-only view derived for a pending browser errand approval read. */
export interface ErrandPhoneApprovalView {
  line: string;
  /** The page's origin and path, passed through public secret projection. */
  page?: string;
  /** Authenticated relative URL; fetching revalidates the approval and the exact attachment bytes. */
  screenshot?: { mimeType: "image/png"; sha256: string; url: string };
}

export interface ApprovalRequest {
  /** Derived from canonical resolution events; absence means legacy/unknown. */
  resolutionOutcome?: ApprovalResolutionOutcome;
  /** Execution truth is independent of the operator's approval decision. */
  actionOutcome?: ApprovalActionOutcome;
  approvalId: string;
  kind: string;
  riskLevel: "safe" | "caution" | "danger" | "nuclear";
  status: ApprovalStatus;
  payload: Record<string, unknown>;
  preview: Record<string, unknown>;
  /** Bounded display label from the scoped detail read. Null means there is no safe label. */
  targetLabel?: string | null;
  /** Gateway clock at the time of the scoped detail response. */
  observedAt?: string;
  rollbackNote?: string;
  linkage?: ApprovalLinkage;
  createdAt: string;
  expiresAt?: string;
  resolvedAt?: string;
  resolvedBy?: string;
  resolutionNote?: string;
  explanationStatus: ApprovalExplanationStatus;
  explanation?: ApprovalExplanation;
  explanationError?: string;
  followUp?: ApprovalFollowUpState;
  shellExplanations?: readonly ShellCommandExplanation[];
  /**
   * MCP server-initiated elicitation (clarifying question) surfaced through the
   * approval inbox, so an operator/agent can answer it in-band with other approvals
   * (MCP v2 elicitation). Absent for ordinary tool/action approvals.
   */
  mcpElicitation?: McpElicitationRequest;
}

export interface ApprovalListResponse {
  items: ApprovalRequest[];
  nextCursor?: string;
}

const STANDARD_CHAT_TOOL_GRANT_DURATIONS = ["15m", "1h", "8h"] as const;
export const CHAT_TOOL_GRANT_DURATIONS = [...STANDARD_CHAT_TOOL_GRANT_DURATIONS, "24h", "7d"] as const;
export type ChatToolGrantDuration = (typeof CHAT_TOOL_GRANT_DURATIONS)[number];
export type ChatToolRepeatGrantScope = "session" | "workspace";

export const CHAT_TOOL_GRANT_DURATION_MS: Record<ChatToolGrantDuration, number> = {
  "15m": 15 * 60_000,
  "1h": 60 * 60_000,
  "8h": 8 * 60 * 60_000,
  "24h": 24 * 60 * 60_000,
  "7d": 7 * 24 * 60 * 60_000,
};

export function isGoogleWorkspaceReadTool(toolName: string): toolName is "gmail.read" | "calendar.list" {
  return toolName === "gmail.read" || toolName === "calendar.list";
}

/** Whether this approval can open an allowance in the Chat that raised it. */
export function canOfferChatToolGrant(approval: ApprovalRequest, sessionId: string, workspaceId: string): boolean {
  return (
    approval.status === "pending" &&
    classifyApprovalRememberability(approval) !== "none" &&
    approval.preview.toolName === approval.kind &&
    approval.linkage?.actionType === "tool.invoke" &&
    approval.linkage.toolName === approval.kind &&
    approval.linkage.sessionId === sessionId &&
    approval.linkage.workspaceId === workspaceId &&
    Boolean(approval.linkage.turnId)
  );
}

export function chatToolGrantDurationsFor(toolName: string): readonly ChatToolGrantDuration[] {
  // A command is remembered for this chat or this workspace, never for a few minutes.
  if (toolName === "shell.exec") return [];
  return isGoogleWorkspaceReadTool(toolName) ? CHAT_TOOL_GRANT_DURATIONS : STANDARD_CHAT_TOOL_GRANT_DURATIONS;
}

/** Google read allowances must stay time-limited and bound to a sign-in. */
export function canOfferChatToolRepeatGrant(
  approval: ApprovalRequest,
  sessionId: string,
  workspaceId: string,
): boolean {
  return (
    classifyApprovalRememberability(approval) === "repeat" && canOfferChatToolGrant(approval, sessionId, workspaceId)
  );
}

/** A new device (a phone, say) asking to connect to this install. */
export const DEVICE_ACCESS_APPROVAL_KIND = "auth.device_access";

/** Every kind of approval a Citadel Ward asks for starts with this. */
export const CITADEL_WARD_APPROVAL_KIND_PREFIX = "citadel_ward.";

/**
 * An approval that belongs to the install, not to a workspace, so every workspace's Inbox lists it: one with no
 * linkage (a skill switch change), or a device access request or Citadel Ward request whose linkage names no
 * workspace. The approval lifecycle links each of those to its wait run and request ids, so that linkage says nothing
 * about scope. Any other approval whose linkage names no workspace is not install-wide: the lifecycle saves those in a
 * workspace, so only older ones are left without one.
 */
export function isInstallWideApproval(approval: Pick<ApprovalRequest, "kind" | "linkage">): boolean {
  if (approval.linkage === undefined) return true;
  if (approval.linkage.workspaceId?.trim()) return false;
  return approval.kind === DEVICE_ACCESS_APPROVAL_KIND || approval.kind.startsWith(CITADEL_WARD_APPROVAL_KIND_PREFIX);
}

export interface ApprovalCreateInput {
  kind: string;
  riskLevel: ApprovalRequest["riskLevel"];
  payload: Record<string, unknown>;
  preview: Record<string, unknown>;
  rollbackNote?: string;
  linkage?: ApprovalLinkage;
  expiresAt?: string | null;
}

export type ApprovalEffectKind =
  | "approval_wait_materialize"
  | "approval_wait_wake"
  | "proactive_run_wake"
  | "orchestration_parent_wake"
  | "linked_chat_turn_wake"
  | "pending_action_execute"
  | "approval_inbox_follow_up"
  | "approval_after_hooks"
  | "approval_resolution_signals"
  | "skill_hub_lifecycle_apply"
  | "external_source_knowledge_snapshot_apply"
  | "mesh_capability_activation_apply"
  | "memory_lifecycle_apply"
  | "skill_lifecycle_apply"
  | "capability_lifecycle_apply"
  | "improvement_lifecycle_apply"
  | "delegation_scope_expansion_apply"
  | "delegation_scope_expansion_resume"
  | "engineering_learning_lifecycle_apply"
  | "communications_mail_send_apply"
  | "communications_calendar_create_apply"
  | "citadel_ward_integration_action_apply"
  | "citadel_ward_a2a_outbound_apply"
  | "citadel_ward_a2a_push_apply"
  | "approval_observability";

export type ApprovalObservabilityAuditStream = "tool_invocations" | "policy_blocks" | "approvals" | "hooks";

export type ApprovalObservabilityDelivery =
  | {
      kind: "audit";
      stream: ApprovalObservabilityAuditStream;
      payload: Record<string, unknown>;
    }
  | {
      kind: "realtime";
      eventType: string;
      source: string;
      payload: Record<string, unknown>;
      options?: Pick<
        import("./monitoring.js").RealtimeEvent,
        "eventClass" | "eventAuthority" | "links" | "correlationId"
      >;
    };

export interface ApprovalObservabilityEffectInput {
  operationId: string;
  delivery: ApprovalObservabilityDelivery;
}

export interface ApprovalObservabilityAttribution {
  correlationId?: string;
  traceId?: string;
  originSurface?: string;
  actorId?: string;
  deviceId?: string;
  grantId?: string;
  companionSessionId?: string;
}

export interface ApprovalObservabilityEnvelope {
  schemaVersion: "approval_observability.v1";
  deliveryId: string;
  operationId: string;
  occurredAt: string;
  orderIndex: number;
  predecessorDeliveryId?: string;
  attribution?: ApprovalObservabilityAttribution;
  delivery: ApprovalObservabilityDelivery;
}

export type ApprovalEffectStatus = "pending" | "running" | "completed" | "skipped" | "failed";

export type ApprovalEffectTargetKind =
  | "durable_run"
  | "chat_turn"
  | "pending_action"
  | "remote_token"
  | "approval"
  | "skill_hub_operation"
  | "external_source_import_item"
  | "mesh_capability_activation"
  | "memory_record"
  | "skill_state"
  | "capability_candidate"
  | "improvement_operation"
  | "delegation_step"
  | "engineering_learning"
  | "mail_draft"
  | "calendar_event"
  | "citadel_ward_action";

export interface ApprovalEffectRecord {
  effectId: string;
  approvalId: string;
  effectKind: ApprovalEffectKind;
  targetKind: ApprovalEffectTargetKind;
  targetId: string;
  idempotencyKey: string;
  status: ApprovalEffectStatus;
  attemptCount: number;
  payload: Record<string, unknown>;
  result: Record<string, unknown>;
  lastError?: string;
  claimedBy?: string;
  claimedAt?: string;
  leaseExpiresAt?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface ApprovalResolveInput {
  decision: "approve" | "reject" | "edit";
  editedPayload?: Record<string, unknown>;
  resolutionNote?: string;
  resolvedBy: string;
}

export interface ApprovalBulkResolveInput {
  decision: "approve" | "reject";
  resolutionNote?: string;
  resolvedBy: string;
  status?: "pending";
}

export interface ApprovalBulkResolveItemResult {
  approvalId: string;
  outcome: "resolved" | "skipped" | "failed";
  status?: ApprovalStatus;
  error?: string;
}

export interface ApprovalBulkResolveResult {
  decision: "approve" | "reject";
  statusFilter: "pending";
  attemptedCount: number;
  resolvedCount: number;
  skippedCount: number;
  failedCount: number;
  items: ApprovalBulkResolveItemResult[];
}

export interface ApprovalReplayEvent {
  eventId: string;
  approvalId: string;
  eventType:
    | "created"
    | "resolved"
    | "pending_action_registered"
    | "pending_action_refused"
    | "approved_action_started"
    | "approved_action_executed"
    | "code_mode_execution_claim_lost"
    | "replayed"
    | "explanation_requested"
    | "explanation_generated"
    | "explanation_failed"
    | "cancellation_lineage_skipped"
    | "errand_after_screenshot"
    | "superseded"
    | "errand_desktop_dispatch";
  actorId: string;
  timestamp: string;
  payload: Record<string, unknown>;
}

export interface PendingApprovalAction {
  approvalId: string;
  actionType: "tool.invoke" | "code_mode.run" | "code_mode.aider_promote" | "integration.dry_run_commit";
  request: Record<string, unknown>;
  linkage?: ApprovalLinkage;
  createdAt: string;
  expiresAt?: string;
  resolvedAt?: string;
  resolutionStatus?: "pending" | "executed" | "rejected" | "failed";
  result?: Record<string, unknown>;
}

/** Ephemeral operator review only; never persisted as approval/event payload. */
export interface ApprovalNativeRuntimeReview {
  fileStaging?: RemoteWorkerNativeFileStaging;
  fileDisclosure?: Readonly<{ destination: "gateway_artifacts"; workspaceId: string }>;
  requestSha256: string;
  imagePath: string;
  commandLine: string;
  workingDirectory: string;
  environment: Readonly<Record<string, string>>;
  limits: Readonly<{
    processLimit: number;
    memoryBytes: number;
    cpuMilli: number;
    wallMs: number;
    rawOutputBytes: number;
    diagnosticBytes: number;
    inputBytes: number;
  }>;
}

export interface ApprovalReplaySnapshot {
  approval: ApprovalRequest;
  events: ApprovalReplayEvent[];
  pendingAction?: PendingApprovalAction;
  durableRunId?: string;
  effects: ApprovalEffectRecord[];
  nativeRuntimeReview?: ApprovalNativeRuntimeReview;
}

export type RemoteActionTokenState = "pending" | "consumed" | "expired";
export type RemoteActionType = "approval.resolve" | "connector.mutation";
export type ApprovalInboxItemState = "pending" | "approved" | "rejected" | "edited" | "expired" | "failed";

export interface RemoteActionTokenRecord {
  tokenId: string;
  actionType: RemoteActionType;
  approvalId?: string;
  connectorId: string;
  mutation: Record<string, unknown>;
  createdAt: string;
  expiresAt: string;
  state: RemoteActionTokenState;
  consumedAt?: string;
  consumedBy?: string;
}

export interface ApprovalInboxItemRecord {
  inboxItemId: string;
  approvalId: string;
  connectorId: string;
  receiverKind: "mcp";
  receiverId: string;
  tokenId: string;
  token: string;
  actionType: "approval.resolve";
  state: ApprovalInboxItemState;
  approvalKind: string;
  riskLevel: ApprovalRequest["riskLevel"];
  approvalStatus: ApprovalStatus;
  preview: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
  lastError?: string;
  deliveryCount: number;
  lastDeliveredAt: string;
}
