import type { IntegrationFormSchema } from "./ui-forms.js";
import type { EvidenceEnvelopeSignatureStatus } from "./evidence.js";
import type { GatewayEventInput } from "./session.js";

export type AuthMode = "none" | "token" | "basic";
export type DeploymentProfile = "local_dev" | "trusted_local" | "remote_hardened";

export type GatewayAuthCredentialSource = "none" | "env" | "inline" | "runtime";

export interface GatewayAuthCredentialPlanEntry {
  configured: boolean;
  source: GatewayAuthCredentialSource;
  warning?: string;
}

export interface GatewayAuthCredentialPlan {
  mode: AuthMode;
  warnings: string[];
  token: GatewayAuthCredentialPlanEntry;
  basicUsername: GatewayAuthCredentialPlanEntry;
  basicPassword: GatewayAuthCredentialPlanEntry;
}

export type GatewayInstallTokenSource = "none" | "explicit" | "env" | "inline" | "runtime" | "generated";

export interface GatewayInstallTokenResolution {
  token?: string;
  source: GatewayInstallTokenSource;
  persistedToEnv: boolean;
  envPath?: string;
  warnings: string[];
  unavailableReason?: string;
}

export interface AuthRuntimeSettings {
  mode: AuthMode;
  allowLoopbackBypass: boolean;
  tokenConfigured: boolean;
  basicConfigured: boolean;
  plan: GatewayAuthCredentialPlan;
}

export interface AuthSettingsUpdateInput {
  mode?: AuthMode;
  allowLoopbackBypass?: boolean;
  token?: string;
  basicUsername?: string;
  basicPassword?: string;
}

export type IntegrationKind =
  | "channel"
  | "model_provider"
  | "productivity"
  | "automation"
  | "platform"
  | "external_connector";

export type IntegrationMaturity = "native" | "disabled" | "beta" | "planned";
export type IntegrationRuntimeAvailability = "runnable" | "blocked";
export type IntegrationConnectionStatus = "connected" | "disconnected" | "error" | "paused";

export interface IntegrationCatalogEntry {
  catalogId: string;
  kind: IntegrationKind;
  key: string;
  label: string;
  description: string;
  maturity: IntegrationMaturity;
  runtimeAvailability?: IntegrationRuntimeAvailability;
  authMethods: string[];
  capabilities: string[];
  docsUrl?: string;
  formSchema?: IntegrationFormSchema;
  operatorActions?: IntegrationOperatorAction[];
  externalConnector?: {
    sourceId: string;
    serviceId: string;
    sourceCommit: string;
    actionCount: number;
    activeActionCount: number;
    runtimePosture: "catalog_only";
    callable: false;
  };
}

export interface IntegrationOperatorAction {
  actionId: string;
  label: string;
  description: string;
  capability: string;
  formSchema?: IntegrationFormSchema;
}

export interface IntegrationConnection {
  connectionId: string;
  /** Opaque storage generation; never derived from credential contents. */
  revision: string;
  catalogId: string;
  kind: IntegrationKind;
  key: string;
  label: string;
  enabled: boolean;
  status: IntegrationConnectionStatus;
  /**
   * Optional workspace binding. Governance (Citadel Wards) resolves the
   * connection's citadel through this workspace; unbound connections evaluate
   * against the default personal citadel.
   */
  workspaceId?: string;
  config: Record<string, unknown>;
  /** @deprecated Read from rows written before Phase 4; never written. */
  pluginId?: string;
  /** @deprecated Read from rows written before Phase 4; never written. */
  pluginVersion?: string;
  /** @deprecated Read from rows written before Phase 4; never written. */
  pluginEnabled?: boolean;
  createdAt: string;
  updatedAt: string;
  lastSyncAt?: string;
  lastError?: string;
}

export interface IntegrationConnectionCreateInput {
  catalogId: string;
  label?: string;
  enabled?: boolean;
  status?: IntegrationConnectionStatus;
  workspaceId?: string;
  config?: Record<string, unknown>;
  /** @deprecated Read from rows written before Phase 4; never written. */
  pluginId?: string;
  /** @deprecated Read from rows written before Phase 4; never written. */
  pluginVersion?: string;
  /** @deprecated Read from rows written before Phase 4; never written. */
  pluginEnabled?: boolean;
}

export interface IntegrationConnectionUpdateInput {
  /** Required at the public API; internal patch writers may use their current read. */
  expectedRevision?: string;
  label?: string;
  enabled?: boolean;
  status?: IntegrationConnectionStatus;
  /** `null` clears an existing workspace binding. */
  workspaceId?: string | null;
  config?: Record<string, unknown>;
  /** @deprecated Read from rows written before Phase 4; never written. */
  pluginId?: string;
  /** @deprecated Read from rows written before Phase 4; never written. */
  pluginVersion?: string;
  /** @deprecated Read from rows written before Phase 4; never written. */
  pluginEnabled?: boolean;
  lastSyncAt?: string;
  lastError?: string | null;
}

export interface IntegrationActionInvokeInput {
  input?: Record<string, unknown>;
  idempotencyKey?: string;
}

export type IntegrationActionInvokeStatus = "executed" | "blocked" | "failed" | "approval_required";
export type OperatorActionReversibilityStatus =
  | "reversible"
  | "replay_audit_only"
  | "manual_reconciliation"
  | "irreversible";

export interface OperatorActionReversibility {
  status: OperatorActionReversibilityStatus;
  label: string;
  detail: string;
  inverseOperation?: string;
  evidenceRef?: string;
}

export type IntegrationExternalWritebackEnvelopeStatus = "recorded" | "unavailable" | "failed";
export type IntegrationExternalWritebackReplayPolicy = "audit_only" | "idempotent_external";
export type IntegrationExternalWritebackReplayOutcome =
  | "claimed"
  | "duplicate"
  | "in_progress"
  | "payload_mismatch"
  | "idempotency_unavailable"
  /** A stale holder crossed the dispatch boundary; the outcome is unknown and is never auto-redispatched. */
  | "unknown_after_send";
export type IntegrationExternalWritebackResumeState =
  | "not_resumable"
  | "completed"
  | "manual_retry_after_recorded_failure"
  | "manual_review_unknown_external_outcome"
  | "in_progress"
  | "payload_mismatch"
  | "idempotency_unavailable";
export type ExternalSideEffectRunStatus =
  | "claimed_not_sent"
  | "external_call_started"
  | "completed"
  | "failed_before_boundary"
  | "unknown_external_outcome"
  | "blocked_duplicate"
  | "payload_mismatch"
  | "idempotency_unavailable";

export interface ExternalSideEffectRunRecord {
  runId: string;
  workspaceId: string;
  boundary: string;
  routePath: string;
  catalogId?: string;
  connectionId?: string;
  actionId?: string;
  actorScope: string;
  idempotencyKey: string;
  payloadHash: string;
  status: ExternalSideEffectRunStatus;
  replayPolicy: IntegrationExternalWritebackReplayPolicy;
  replayOutcome?: IntegrationExternalWritebackReplayOutcome;
  replayAttempt?: "new" | "retry_after_failure" | "blocked" | "unavailable";
  resumeState: IntegrationExternalWritebackResumeState;
  requestPayload?: Record<string, unknown>;
  responsePayload?: Record<string, unknown>;
  externalReferenceId?: string;
  envelopeId?: string;
  errorText?: string;
  reversibility?: OperatorActionReversibility;
  attemptCount: number;
  externalCallStartedAt?: string;
  completedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ExternalSideEffectRunListQuery {
  workspaceId?: string;
  connectionId?: string;
  limit?: number;
}

export interface ExternalSideEffectRunHealthSummary {
  generatedAt: string;
  total: number;
  successRate: number;
  failedBeforeBoundaryCount: number;
  unknownOutcomeCount: number;
  staleClaimedNotSentCount: number;
  replayAuditEligibleCount: number;
  lastStatusCheckAt?: string;
  manualReconciliationCount: number;
  posture: {
    readOnly: true;
    operatorTriggeredStatusReads: true;
    hiddenPolling: false;
    managedWorkflowLifecycle: false;
    note: string;
  };
}

export interface ExternalSideEffectRunListResponse {
  items: ExternalSideEffectRunRecord[];
  summary?: ExternalSideEffectRunHealthSummary;
}

export interface IntegrationExternalWritebackEnvelope {
  status: IntegrationExternalWritebackEnvelopeStatus;
  intentId?: string;
  idempotencyKey?: string;
  replayPolicy: IntegrationExternalWritebackReplayPolicy;
  replayOutcome?: IntegrationExternalWritebackReplayOutcome;
  payloadHash?: string;
  resumable: boolean;
  resumeState?: IntegrationExternalWritebackResumeState;
  checkedAt: string;
  envelopeId?: string;
  contentHash?: string;
  signatureStatus?: EvidenceEnvelopeSignatureStatus;
  recordedAt?: string;
  reason?: string;
  reversibility?: OperatorActionReversibility;
}

export interface IntegrationActionInvokeResult {
  connectionId: string;
  catalogId: string;
  actionId: string;
  status: IntegrationActionInvokeStatus;
  message: string;
  blockedReason?: string;
  output?: Record<string, unknown>;
  durableWriteback?: IntegrationExternalWritebackEnvelope;
  reversibility?: OperatorActionReversibility;
  checkedAt: string;
}

export type DiscordRuntimeMode = "bridge" | "gateway";
export type DiscordInboundDmPolicy = "pairing" | "open" | "disabled";
export type DiscordGuildPolicy = "off" | "allowlist";

export interface DiscordGuildAccessRule {
  requireMention: boolean;
  users?: string[];
  roles?: string[];
  channels?: string[];
}

export interface DiscordIntegrationConfig {
  runtimeMode?: DiscordRuntimeMode;
  botToken?: string;
  botTokenEnv?: string;
  webhookUrl?: string;
  defaultChannelId?: string;
  defaultGuildId?: string;
  inboundDmPolicy?: DiscordInboundDmPolicy;
  guildPolicy?: DiscordGuildPolicy;
  guilds?: Record<string, DiscordGuildAccessRule>;
}

export type DiscordPairingStatus = "pending" | "approved" | "revoked";

export interface DiscordPairingRecord {
  pairingId: string;
  connectionId: string;
  userId: string;
  displayName?: string;
  code: string;
  status: DiscordPairingStatus;
  createdAt: string;
  updatedAt: string;
  approvedAt?: string;
  revokedAt?: string;
  lastInboundAt?: string;
}

export interface DiscordRuntimeStatus {
  connectionId: string;
  runtimeMode: DiscordRuntimeMode;
  enabled: boolean;
  ready: boolean;
  connectedBotId?: string;
  connectedBotTag?: string;
  guildIds: string[];
  lastReadyAt?: string;
  lastInboundAt?: string;
  lastReconnectAt?: string;
  lastError?: string;
}

export interface ChannelInboundMessageInput {
  eventId?: string;
  account: string;
  peer?: string;
  room?: string;
  threadId?: string;
  actorId: string;
  actorType?: "user" | "agent" | "system";
  role?: "user" | "assistant";
  content: string;
  /** Files already saved in the message's Chat session. */
  attachments?: GatewayEventInput["message"]["attachments"];
  displayName?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cachedInputTokens?: number;
    costUsd?: number;
    providerId?: string;
    model?: string;
  };
  metadata?: Record<string, unknown>;
}

export type ObsidianIntegrationMode = "read_append" | "read_only";

export interface ObsidianIntegrationConfig {
  enabled: boolean;
  vaultPath: string;
  mode: ObsidianIntegrationMode;
  allowedSubpaths: string[];
}

export interface ObsidianIntegrationStatus extends ObsidianIntegrationConfig {
  vaultReachable: boolean;
  lastOperationAt?: string;
  lastError?: string;
  checkedAt: string;
}
