import { z } from "zod";
import type { WardEffect } from "./citadel-wards.js";
import type { ContextSourceAttribution } from "./ingestion.js";
import type { ToolExecutionTrustLevel } from "./internal-tooling.js";
import type { ToolPolicyActorContext } from "./policy.js";
import type { ToolRiskLevel } from "./tools.js";

// "citadel"/"chamber" let a grant be scoped to a protected Citadel operating
// world or one of its Chambers. They are additive: a request only produces these
// scope candidates when the gateway has resolved an effective citadelId/chamberId,
// so legacy unscoped requests continue to use the older scope chain.
export type ToolGrantScope = "global" | "session" | "workspace" | "agent" | "task" | "citadel" | "chamber";
export type ToolGrantDecision = "allow" | "deny";
export type ToolGrantType = "one_time" | "ttl" | "persistent";

export interface ToolReferenceRootGrant {
  label: string;
  rootPath: string;
  access: "read_only";
}

/** Server-recorded scope for an expiring Google read allowance created from a Chat approval. */
export interface GoogleReadGrantScope {
  workspaceId: string;
  sessionId: string;
  connectionId: string;
  signInId: string;
  calendarId?: string;
}

export interface ToolGrantConstraints {
  googleRead?: GoogleReadGrantScope;
  allowedHosts?: string[];
  allowedPaths?: string[];
  referenceRoots?: ToolReferenceRootGrant[];
  maxWritesPerHour?: number;
  maxCallsPerHour?: number;
  mutationAllowed?: boolean;
  /**
   * Canonical folders outside the write roots this allow grant admits for
   * write-intent targets (never deletes). Only minted from an outside-root write
   * approval or validated operator input; always time-limited.
   */
  writeRoots?: string[];
  /** The approval a folder grant was minted from; each approval mints at most one. */
  writeRootsApprovalId?: string;
}

const grantConstraintText = z.string().min(1);

/** The persisted shape includes server-only constraints that public grant creation cannot accept. */
export const storedToolGrantConstraintsSchema = z.strictObject({
  googleRead: z
    .strictObject({
      workspaceId: grantConstraintText,
      sessionId: grantConstraintText,
      connectionId: grantConstraintText,
      signInId: grantConstraintText,
      calendarId: grantConstraintText.optional(),
    })
    .optional(),
  allowedHosts: z.array(grantConstraintText).optional(),
  allowedPaths: z.array(grantConstraintText).optional(),
  referenceRoots: z
    .array(
      z.strictObject({
        label: grantConstraintText,
        rootPath: grantConstraintText,
        access: z.literal("read_only"),
      }),
    )
    .optional(),
  maxWritesPerHour: z.number().optional(),
  maxCallsPerHour: z.number().optional(),
  mutationAllowed: z.boolean().optional(),
  writeRoots: z.array(grantConstraintText).optional(),
  writeRootsApprovalId: grantConstraintText.optional(),
}) satisfies z.ZodType<ToolGrantConstraints>;

export interface ToolGrantRecord {
  grantId: string;
  toolPattern: string;
  decision: ToolGrantDecision;
  scope: ToolGrantScope;
  scopeRef: string;
  grantType: ToolGrantType;
  constraints?: ToolGrantConstraints;
  createdBy: string;
  createdAt: string;
  expiresAt?: string;
  revokedAt?: string;
  revokedBy?: string;
  usesRemaining?: number;
  /** The Chat approval this grant was made from. Absent for grants made in Settings. */
  sourceApprovalId?: string;
  /** SHA-256 of the only arguments this grant covers, as canonical JSON. */
  argsSha256?: string;
  /** Added when listed: the command a remembered shell grant covers, as its approval showed it. */
  rememberedCommand?: { command: string; cwd?: string };
  lastUsedAt?: string;
  useCount?: number;
}

export interface ToolGrantCreateInput {
  toolPattern: string;
  decision: ToolGrantDecision;
  scope: ToolGrantScope;
  scopeRef?: string;
  grantType?: ToolGrantType;
  constraints?: ToolGrantConstraints;
  createdBy: string;
  expiresAt?: string;
  usesRemaining?: number;
  /** Server-only. Grant routes must never accept these from a client. */
  sourceApprovalId?: string;
  argsSha256?: string;
}

export interface ToolAccessDecision {
  allowed: boolean;
  reasonCodes: string[];
  requiresApproval: boolean;
  matchedGrantId?: string;
  riskLevel: ToolRiskLevel;
}

export interface ToolAccessEvaluateRequest {
  toolName: string;
  agentId: string;
  sessionId: string;
  workspaceId?: string;
  /** Protected parent operating-world scope resolved by the gateway when available. */
  citadelId?: string;
  /** A Chamber within the Citadel when a surface is operating inside one. */
  chamberId?: string;
  taskId?: string;
  runId?: string;
  /** Server-authored active turn. Remembered approvals apply only to a request that has one. */
  turnId?: string;
  /**
   * Server-authored active turn for a policy check that must not see remembered approvals. It proves only whose turn
   * this is.
   */
  admittedTurnId?: string;
  args?: Record<string, unknown>;
  /** Internal. Bound by the Gateway from the currently connected Google sign-in. */
  googleReadSignInId?: string;
  trustLevel?: ToolExecutionTrustLevel;
  sourceAttribution?: ContextSourceAttribution[];
  permissionProfileId?: string;
  localOperatorOverrideId?: string;
  surface?: ToolPolicyActorContext["surface"];
  policyContext?: ToolPolicyActorContext;
}

export interface ToolAccessEvaluateResponse extends ToolAccessDecision {
  toolName: string;
  permissionProfileId?: string;
  localOperatorOverrideId?: string;
  /**
   * The raw Citadel Ward effect that matched this action, when a Ward matched
   * with a non-`allow` effect. Surfaced (not persisted) so downstream execution
   * can enforce the previously-silent effects (`require_dry_run`, `route_local`,
   * `redact`) that neither deny nor require_approval already act on. `undefined`
   * when no Ward matched or the match resolved to `allow`.
   */
  wardEffect?: WardEffect;
}
