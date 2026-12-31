import type {
  ChatTurnMemoryMode,
  ChatMode,
  ChatRetrievalMode,
  ChatSpeedMode,
  ChatSubagentPolicy,
  ChatThinkingLevel,
  ChatWebMode,
} from "./chat.js";
import type { ToolGrantConstraints, ToolGrantDecision, ToolGrantScope, ToolGrantType } from "./tool-grants.js";
import type { ToolApprovalMode } from "./policy.js";
import type { CapabilityCategory, SkillLifecycleState } from "./capabilities.js";
import type { McpRequesterResolutionBinding } from "./mcp.js";
import type { McpStaticToolBinding } from "./mcp-static-tool-binding.js";
import type { WorkPassportRecord } from "./work-passport.js";
import type { ChatWorkspaceSnapshotRecord } from "./chat-workspace-snapshot.js";

export const CHAT_TURN_CAPABILITY_PROFILE_VERSION = "chat.turn.capability-profile.v1" as const;

export type ChatTurnCapabilityProfileAvailability = "available" | "legacy_missing" | "invalid";

export interface ChatTurnCapabilityProfileIdentity {
  turnId: string;
  sessionId: string;
  workspaceId: string;
  citadelId: string;
  durableRunId?: string;
  operatorId?: string;
  authActorId?: string;
  authActorSource?: "none" | "token" | "basic" | "loopback" | "sse" | "device" | "companion" | "a2a_peer" | "mesh_node";
}

export interface ChatTurnCapabilityProfileSourceScope {
  channel: string;
  account: string;
  peer?: string;
  room?: string;
  threadId?: string;
  transport?: string;
  connectionId?: string;
  /** Hash of an external binding target; the target itself may contain sensitive channel identifiers. */
  bindingTargetHash?: string;
}

export interface ChatTurnCapabilityProfileCatalog {
  snapshotId: string;
  inspectableHash: string;
  callableHash: string;
  inspectableCount: number;
  callableCount: number;
  /**
   * Hash of enabled workspace-local runtime interposition that can execute
   * before a selected tool (currently `tool.call.before` webhooks).
   */
  runtimeInterpositionHash?: string;
  toolCallBeforeHookCount?: number;
}

export interface ChatTurnCapabilityToolDefinition {
  canonicalName: string;
  modelName: string;
  definitionHash: string;
  /** Exact bounded definition sent to the provider. */
  providerDefinition: Record<string, unknown>;
  /** Frozen planning-time recovery upper bound for this exact tool binding. */
  effectPotential?: import("./tool-effect-truth.js").ToolEffectPotentialRecord;
  /** Immutable runtime owner admitted for this exact tool definition. */
  runtimeOwner?: ChatTurnCapabilityToolRuntimeOwnerBinding;
  /**
   * Secret-free immutable binding for requester-scoped MCP. Static MCP and
   * non-MCP tools omit this field; legacy omission can never imply scoped mode.
   */
  mcpRequesterResolution?: McpRequesterResolutionBinding;
  /** Exact Gateway-owned static target. Mutually exclusive with requester/mesh bindings. */
  mcpStaticBinding?: McpStaticToolBinding;
  /**
   * HX-408 M2: immutable snapshot of the governed mesh activation this tool
   * binds. Present exactly when the tool is a mesh-published callable; the
   * freeze and pre-dispatch drift gates re-verify every field against live
   * publisher state and block the turn/call fail-closed on any drift.
   */
  meshPublication?: ChatTurnCapabilityToolMeshPublicationBinding;
}

/**
 * The packet-mandated capability-profile snapshot for one mesh-published
 * callable: publisher node, generation, manifest digest, entry digest,
 * activation revision, lease fencing token, permission/effect posture, and
 * health generation. Any live-state divergence from these exact values blocks
 * the turn before remote delivery.
 */
export interface ChatTurnCapabilityToolMeshPublicationBinding {
  nodeId: string;
  publisherGeneration: number;
  manifestSha256: string;
  entrySha256: string;
  activationId: string;
  activationRevision: number;
  publicationLeaseFencingToken: number;
  permissionEnvelopeSha256: string;
  effectPosture: import("./mesh-capability-publication.js").MeshCapabilityEffectPosture;
  healthGeneration: number;
}

export interface ChatTurnCapabilityToolRuntimeOwnerBinding {
  /** "plugin": old records only; nothing produces it since Phase 4. */
  kind: "builtin" | "plugin";
  /** Secret-safe digest of the exact runtime owner generation. */
  bindingHash: string;
}

export interface ChatTurnCapabilityModelNameBinding {
  modelName: string;
  canonicalName: string;
}

export interface ChatTurnCapabilityTrustedSkill {
  capabilityId: string;
  skillId: string;
  category: CapabilityCategory;
  lifecycleState: Extract<SkillLifecycleState, "approved" | "trusted">;
  trustLabel: string;
  source: string;
  sourceRef?: string;
  sourceProvider?: string;
  commitSha?: string;
  contentIntegrityManifestVersion?: "goatcitadel.skill-tree.v1";
  treeSha256?: string;
  contentFileCount?: number;
  contentBytes?: number;
}

export interface ChatTurnCapabilityActivatedSkillModule {
  /** Stable logical module name used in operator-visible provenance. */
  name: string;
  /** Skill-root-relative path; absolute host paths are never persisted. */
  relativePath: string;
  sha256: string;
  bytes: number;
}

/**
 * A workspace guidance document (PRODUCT.md or DESIGN.md) appended to a skill's instructions.
 * Only hashes persist; the turn re-reads the file at render time and fails closed on drift.
 */
export interface ChatTurnCapabilityActivatedSkillContextDocument {
  docType: "product" | "design";
  scope: "workspace";
  /** Hash and size of the full stored document, not of the possibly truncated injected text. */
  sha256: string;
  bytes: number;
  truncated: boolean;
}

/**
 * Immutable receipt for runtime skill instructions admitted into one turn.
 * The instruction bytes remain in the prompt only; the profile retains the
 * exact hashes needed to reproduce and fail-closed revalidate that prompt.
 */
export interface ChatTurnCapabilityActivatedSkill {
  capabilityId: string;
  skillId: string;
  confidence: number;
  reasons: string[];
  treeSha256: string;
  instructionSha256: string;
  instructionBytes: number;
  modules: ChatTurnCapabilityActivatedSkillModule[];
  /** Omitted when the turn injected no workspace context, so earlier frozen profiles stay canonical-JSON-equal. */
  contextDocuments?: ChatTurnCapabilityActivatedSkillContextDocument[];
}

export interface ChatTurnCapabilityRouteTarget {
  providerId: string;
  model: string;
}

export interface ChatTurnCapabilityMemoryScope {
  mode: ChatTurnMemoryMode;
  retrievalMode: ChatRetrievalMode;
  workspaceId: string;
  sessionId: string;
  contextManifestRef: string;
  writeApprovalRequired: boolean;
}

export interface ChatTurnCapabilityProfileSelection {
  contentHash: string;
  requestedProviderId?: string;
  requestedModel?: string;
  effectiveProviderId?: string;
  effectiveModel?: string;
  allowedFallbacks: ChatTurnCapabilityRouteTarget[];
  mode: ChatMode;
  webMode: ChatWebMode;
  memory: ChatTurnCapabilityMemoryScope;
  thinkingLevel: ChatThinkingLevel;
  speedMode: ChatSpeedMode;
  subagentPolicy: ChatSubagentPolicy;
  toolAutonomy: "safe_auto" | "manual";
  tools: ChatTurnCapabilityToolDefinition[];
  modelNameAllowMap: ChatTurnCapabilityModelNameBinding[];
  trustedSkills: ChatTurnCapabilityTrustedSkill[];
  /** Exact governed skill instructions selected for this turn. */
  activatedSkills?: ChatTurnCapabilityActivatedSkill[];
  /** Frozen task-boundary and review contract. It never grants capabilities. */
  workPassport?: WorkPassportRecord;
  /** One-turn, content-free workspace/Git context. It never grants path authority. */
  workspaceSnapshot?: ChatWorkspaceSnapshotRecord;
}

export interface ChatTurnCapabilityGrantSnapshot {
  grantId: string;
  toolPattern: string;
  decision: ToolGrantDecision;
  scope: ToolGrantScope;
  scopeRef: string;
  grantType: ToolGrantType;
  constraints?: ToolGrantConstraints;
  expiresAt?: string;
  usesRemaining?: number;
}

export interface ChatTurnCapabilityPolicyDecision {
  toolName: string;
  allowed: boolean;
  requiresApproval: boolean;
  reasonCodes: string[];
  matchedGrantId?: string;
}

export interface ChatTurnCapabilityPermissionSnapshot {
  profileId: string;
  approvalMode: ToolApprovalMode;
  profileHash: string;
  localOperatorOverrideId?: string;
  localOperatorOverrideExpiresAt?: string;
}

export interface ChatTurnCapabilityAuthReadiness {
  kind: "provider" | "tool" | "skill" | "channel" | "mcp";
  ref: string;
  status: "ready" | "missing" | "blocked" | "unknown";
  reasonCodes: string[];
}

export interface ChatTurnCapabilityApprovalPosture {
  mode: ToolApprovalMode;
  selectedToolCount: number;
  toolsRequiringApproval: string[];
  approvalGranted: false;
}

export interface ChatTurnCapabilityProfileGovernance {
  activeGrants: ChatTurnCapabilityGrantSnapshot[];
  permission: ChatTurnCapabilityPermissionSnapshot;
  policyDecisions: ChatTurnCapabilityPolicyDecision[];
  authReadiness: ChatTurnCapabilityAuthReadiness[];
  approval: ChatTurnCapabilityApprovalPosture;
}

export interface ChatTurnCapabilityProfileHashes {
  identityHash: string;
  sourceHash: string;
  catalogHash: string;
  selectionHash: string;
  governanceHash: string;
  profileHash: string;
}

export interface ChatTurnCapabilityProfileRecord {
  profileId: string;
  schemaVersion: typeof CHAT_TURN_CAPABILITY_PROFILE_VERSION;
  identity: ChatTurnCapabilityProfileIdentity;
  source: ChatTurnCapabilityProfileSourceScope;
  catalog: ChatTurnCapabilityProfileCatalog;
  selection: ChatTurnCapabilityProfileSelection;
  governance: ChatTurnCapabilityProfileGovernance;
  hashes: ChatTurnCapabilityProfileHashes;
  /** Stable admission fingerprint shared by preflight and final resolution. */
  preflightFingerprint: string;
  createdAt: string;
}

export type ChatTurnCapabilityProfileDraft = Omit<ChatTurnCapabilityProfileRecord, "hashes">;

export interface ChatTurnCapabilityProfilePreview {
  schemaVersion: typeof CHAT_TURN_CAPABILITY_PROFILE_VERSION;
  fingerprint: string;
  contentHash: string;
  providerId?: string;
  model?: string;
  fallbackCount: number;
  selectedTools: Array<{ canonicalName: string; modelName: string; requiresApproval: boolean }>;
  trustedSkills: Array<{ skillId: string; trustLabel?: string }>;
  memory: ChatTurnCapabilityMemoryScope;
  approval: ChatTurnCapabilityApprovalPosture;
  authReadiness: ChatTurnCapabilityAuthReadiness[];
  blockedReasons: string[];
  workPassport?: WorkPassportRecord;
  workspaceSnapshot?: ChatWorkspaceSnapshotRecord;
  /** Stable provider/model/capability-selection dimension used for history compaction. */
  compactionDimensionHash?: string;
}

export interface ChatTurnCapabilityProfileEnvelope {
  state: ChatTurnCapabilityProfileAvailability;
  profile?: ChatTurnCapabilityProfileRecord;
  /** Sibling immutable context evidence; excluded from capability-profile.v1 hashes. */
  routedContext?: import("./routed-context.js").ChatRoutedContextInspection;
  /** Currently callable snapshot-bound context tools after final entry admission. */
  availableContextTools?: import("./routed-context.js").ChatRoutedContextToolName[];
  error?: string;
}
