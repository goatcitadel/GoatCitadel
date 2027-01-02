/* eslint-disable max-lines -- policy evaluation rules remain co-located to keep branching behavior reviewable. */
import fs from "node:fs";
import { chatMediaApprovalPreview } from "./chat-media-approval-preview.js";
import { fileAndWebApprovalPreview } from "./file-and-web-approval-preview.js";
import { changeRequestApprovalPreview } from "./change-request-approval-preview.js";
import { knowledgeApprovalPreview } from "./knowledge-approval-preview.js";
import { browserApprovalPreview } from "./browser-approval-preview.js";
import {
  CHAT_TOOL_BATCH,
  chatToolBatchPreview,
  readChatToolBatch,
  selectAmazonSearchListing,
  amazonToolBatchRelevanceQuery,
} from "./chat-tool-batch.js";
import { reviewDefaultChannelSend } from "./default-channel-send-approval.js";
import { admitNativeRuntimeWithPolicy, type NativeRuntimePolicyAdmissionInput } from "./native-runtime-admission.js";
import { NATIVE_INSTALLATION_POLICY, snapshotNativeInstallationPolicyRequest } from "./native-installation-policy.js";
import { isDeepStrictEqual } from "node:util";
import type {
  ApprovalCreateInput,
  ApprovalObservabilityEffectInput,
  FilesystemReadAccessMode,
  ApprovalLinkage,
  ApprovalRequest,
  EffectiveToolPolicy,
  IntegrationConnection,
  ToolGrantConstraints,
  ToolAccessEvaluateRequest,
  ToolAccessEvaluateResponse,
  ToolApprovalMode,
  ToolGrantCreateInput,
  ToolGrantRecord,
  ToolGrantScope,
  ToolInvokeRequest,
  ToolInvokeResult,
  ToolPolicyConfig,
  ToolRiskLevel,
} from "@goatcitadel/contracts";
import {
  canonicalJsonString,
  evaluateWardsForActions,
  remoteWorkerAssignmentCanonicalSha256,
  HEARTBEAT_PERMISSION_PROFILE_ID,
  HEARTBEAT_RESTRICTED_PROFILE,
  CHAT_TOOL_GRANT_DURATION_MS,
  SCHEDULED_TURN_PERMISSION_PROFILE_ID,
  OUTSIDE_ROOT_WRITE_GRANT_DURATIONS,
  OUTSIDE_ROOT_WRITE_GRANT_MINT_WINDOW_MS,
  isOutsideRootWriteGrantDuration,
  isOutsideRootWriteTool,
  isManagedProjectFileTool,
  isGoogleWorkspaceReadTool,
  isObsidianTool,
  nativeGoogleAction,
  projectToolArgsForEvidence,
  projectToolResultForEvidence,
  redactStructuredSecrets,
  redactSecretText,
  resolveWebSearchEngineCandidates,
  splitUtf8HeadTail,
  SWITCHABLE_TOOL_GROUP_IDS,
  toolGroupForTool,
  toolNamesSwitchedOff,
  type OutsideRootWriteApprovalDetails,
  type OutsideRootWriteGrantDuration,
} from "@goatcitadel/contracts";
import type { CitadelWardRecord, WardEffect } from "@goatcitadel/contracts";
import type {
  AsyncStorage,
  NativePolicyReservationLookup,
  RemoteWorkerRuntimeAdmissionResult,
} from "@goatcitadel/storage";
import {
  channelDeliveryPartRequestHash,
  isChannelDeliveryPartId,
  snapshotRemoteWorkerCellCapacityAuthority,
} from "@goatcitadel/storage";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { ApprovalGate, type ApprovalCreateAuthority, type ApprovalCreateCommitPort } from "./approval-gate.js";
import { assertNoRawRemoteApprovalBearer } from "./approval-action-secrets.js";
import { AGENT_CEILING_ASK_REASON, AGENT_CEILING_NO_APPROVALS_REASON, evaluateAgentCeiling } from "./agent-ceiling.js";
import { getVerifiedApprovalBypassId, hasVerifiedApprovalBypass } from "./approval-bypass.js";
import {
  parseIngestionBackend,
  parseIngestionSourceType,
  type IngestionBackendName,
  type IngestionSourceType,
} from "./ingestion-source-type.js";
import { resolveEffectivePolicy, withHeldToolGroups } from "./policy-resolver.js";
import { parseBrowserInteractionSteps, readBrowserStorageOrigin } from "./browser-tools.js";
import { pinFirecrawlEndpoint, type FirecrawlOperatorEndpoint } from "./firecrawl-endpoint.js";
import {
  isOfficialResearchSearchInvocation,
  resolveOfficialSearchProviders,
} from "./research-search-official-providers.js";
import {
  BROWSER_ERRAND_TOOL_NAME,
  CODE_MODE_REQUEST_TOOL_NAME,
  createDefaultToolRegistry,
  type ToolDefinition,
  type ToolRegistry,
} from "./tool-registry.js";
import { matchesAnyToolPattern, matchesToolPattern } from "./tool-patterns.js";
import {
  buildApprovalRememberFacts,
  isRememberedGrant,
  rememberedCommandFact,
  rememberedGrantApplies,
} from "./remembered-grant.js";
import {
  readMcpToolPolicyBinding,
  readMcpPolicyTargetFromWrapper,
  type McpToolPolicyBinding,
} from "./mcp-tool-policy-binding.js";
import { readMcpApprovalRelief, type McpApprovalRelief } from "./mcp-approval-relief.js";
import {
  isOwnDeliveryMarker,
  mintOwnDeliveryFromRegistration,
  ownDeliveryRegistrationFact,
  type OwnDeliveryMarker,
} from "./own-delivery.js";
import { goalCheckCovers, type GoalCheckMarker } from "./goal-check.js";
import {
  readMeshToolPolicyBinding,
  MESH_TOOL_POLICY_DEFINITION,
  type MeshToolPolicyBinding,
} from "./mesh-tool-policy-binding.js";
import { resolveReadPathAccess } from "./sandbox/path-jail.js";
import {
  assertNotHardForbiddenWritePath,
  assertToolWritePath,
  toolReadableWriteRoots,
} from "./sandbox/tool-write-gate.js";
import { describeExistingArtifactFile, isArtifactToolName } from "./tool-executor/artifact-executor.js";
import { extractWritePathCandidates } from "./write-path-candidates.js";
import {
  evaluateOutsideRootWrites,
  readRegisteredOutsideRootWrite,
  type OutsideRootWriteEvaluation,
} from "./outside-root-write-policy.js";
import {
  grantWriteRootsAdmit,
  isOutsideRootWriteEnabled,
  outsideRootWriteSafetyContext,
  validateWriteRootsGrantInput,
} from "./sandbox/outside-root-write.js";
import {
  assertHostAllowed,
  assertNotPrivateOrReservedHost,
  evaluateDangerousHostBypass,
  redactUrlForError,
} from "./sandbox/network-guard.js";
import { classifyShellRisk } from "./sandbox/shell-risk-gate.js";
import { classifyArgumentRisk } from "./sandbox/argument-risk-gate.js";
import { HttpMutationOutcomeUnknownError } from "./sandbox/http-request-policy.js";
import {
  executeTool,
  readGitAddPaths,
  resolveFixedOutboundHostsForTool,
  ToolBeforeProcessSpawnError,
  type ToolExecutorRuntimeHooks,
  type ToolProcessSpawnBoundary,
} from "./tool-executor.js";
import { gitApprovalPreview, isGitTool, requestedGitFolder } from "./tool-executor/git-working-folder.js";
import {
  buildInternalToolCall,
  buildInternalToolResult,
  buildToolAuditRecord,
  deriveToolCapabilityPolicy,
  isUntrustedToolEscalation,
  isUntrustedToolSource,
  resolveToolTrustLevel,
  sanitizeForModel,
} from "./tool-security.js";

/** Catalog lookups that read only the tool catalog; the approval-mode ask is skipped for them (see evaluateAccess). */
const CATALOG_LOOKUP_TOOL_NAMES: ReadonlySet<string> = new Set(["capabilities.search", "capabilities.describe"]);

interface AccessEvaluation {
  allowed: boolean;
  reasonCodes: string[];
  requiresApproval: boolean;
  matchedGrantId?: string;
  riskLevel: ToolRiskLevel;
  policyReason: string;
  grantToConsume?: string;
  permissionProfileId?: string;
  localOperatorOverrideId?: string;
  approvalMode?: ToolApprovalMode;
  matchedGrantAllowedHosts?: string[];
  /**
   * Raw matched Citadel Ward effect (collapsed to `undefined` on no-match/`allow`).
   * Surfaced to callers so downstream execution can enforce the effects the engine
   * does not itself gate (`require_dry_run`, `route_local`, `redact`). Set on every
   * post-ward return path; never set on the two pre-ward early returns.
   */
  wardEffect?: WardEffect;
  /**
   * Engine-authored outside-root write record when this request needs an
   * approval to write outside every write root. Copied into the approval's
   * registration event (authoritative) and preview (display only).
   */
  outsideRootWrite?: OutsideRootWriteApprovalDetails;
  /** An official search under a permission that no call uses up, so it can be checked again after a wait. */
  standingSearchPermission?: boolean;
}

type NativeExecutionReservation = Awaited<
  ReturnType<AsyncStorage["remoteWorkerNativePolicyReservations"]["readForAssignment"]>
>;
type ExecutionGrantReservation = Pick<NativeExecutionReservation, "decision" | "grant">;

function toToolAccessEvaluateResponse(toolName: string, evaluation: AccessEvaluation): ToolAccessEvaluateResponse {
  return {
    toolName,
    allowed: evaluation.allowed,
    reasonCodes: evaluation.reasonCodes,
    requiresApproval: evaluation.requiresApproval,
    matchedGrantId: evaluation.matchedGrantId,
    riskLevel: evaluation.riskLevel,
    permissionProfileId: evaluation.permissionProfileId,
    localOperatorOverrideId: evaluation.localOperatorOverrideId,
    wardEffect: evaluation.wardEffect,
  };
}

function assertHostAllowedForConfig(hostOrUrl: string, config: ToolPolicyConfig): void {
  assertHostAllowed(hostOrUrl, config.sandbox.networkAllowlist);
}

function isFullWebAccessEligibleTool(toolName: string): boolean {
  return (
    toolName === "browser.search" ||
    toolName === "browser.navigate" ||
    toolName === "browser.extract" ||
    toolName === "browser.screenshot" ||
    toolName === "http.get" ||
    toolName === "docs.ingest"
  );
}

function hasFullWebAccess(request: Pick<ToolAccessEvaluateRequest, "toolName" | "policyContext">): boolean {
  return isFullWebAccessEligibleTool(request.toolName) && request.policyContext?.fullWebAccess !== false;
}

function isExactBuiltInHeartbeatProfile(request: Pick<ToolAccessEvaluateRequest, "policyContext">): boolean {
  const context = request.policyContext;
  return (
    context?.permissionProfileId === HEARTBEAT_PERMISSION_PROFILE_ID &&
    isDeepStrictEqual(context.permissionProfile, HEARTBEAT_RESTRICTED_PROFILE)
  );
}

function assertHostAllowedForRequest(
  hostOrUrl: string,
  request: ToolAccessEvaluateRequest,
  config: ToolPolicyConfig,
): void {
  if (hasFullWebAccess(request)) {
    assertHostAllowed(hostOrUrl, [...config.sandbox.networkAllowlist, "*"]);
    return;
  }
  assertHostAllowedForConfig(hostOrUrl, config);
}

function assertFirecrawlBaseUrlAllowedForConfig(hostOrUrl: string, config: ToolPolicyConfig): void {
  const parsed = parseHttpUrlForPolicy(hostOrUrl, "firecrawlBaseUrl");
  if (isCanonicalLocalFirecrawlBaseUrl(parsed)) {
    return;
  }
  assertHostAllowedForConfig(parsed.toString(), config);
  assertNotPrivateOrReservedHost(parsed.toString(), config.sandbox.networkAllowlist);
}

function parseHttpUrlForPolicy(value: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${label} is not a valid URL (${redactUrlForError(value)})`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} must use http or https (${redactUrlForError(value)})`);
  }
  return parsed;
}

function isCanonicalLocalFirecrawlBaseUrl(parsed: URL): boolean {
  return (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") && parsed.port === "3002";
}

/** The Firecrawl URL a request reaches: the operator endpoint whenever the host supplies one. */
function readFirecrawlBaseUrl(args: Record<string, unknown> | undefined, operator?: FirecrawlOperatorEndpoint): string {
  return (
    operator?.baseUrl.trim() ??
    String(args?.firecrawlBaseUrl ?? process.env.FIRECRAWL_BASE_URL ?? "http://127.0.0.1:3002")
  );
}

/** Matches the browser executor, which trims and lowercases `backend` before choosing Firecrawl. */
function isFirecrawlBrowserBackend(args: Record<string, unknown> | undefined): boolean {
  return typeof args?.backend === "string" && args.backend.trim().toLowerCase() === "firecrawl";
}

const BROWSER_SEARCH_ENGINE_URLS = {
  duckduckgo: "https://lite.duckduckgo.com/lite/",
  bing: "https://www.bing.com/search",
  google: "https://www.google.com/search",
} as const;
const OFFICIAL_SEARCH_PROVIDER_URLS = {
  brave: "https://api.search.brave.com/res/v1/web/search",
  parallel: "https://api.parallel.ai/v1/search",
} as const;

type BrowserSearchEngine = keyof typeof BROWSER_SEARCH_ENGINE_URLS;

function validateBrowserSearchHosts(request: ToolAccessEvaluateRequest, config: ToolPolicyConfig): void {
  const backend = typeof request.args?.backend === "string" ? request.args.backend.toLowerCase() : undefined;
  if (isOfficialResearchSearchInvocation(request.args ?? {})) {
    const providers = resolveOfficialSearchProviders(request.args ?? {});
    if (providers.length === 0) {
      throw new Error("browser.search official backend requires at least one supported provider (brave or parallel).");
    }
    if (hasFullWebAccess(request)) {
      return;
    }
    for (const provider of providers) {
      const target = OFFICIAL_SEARCH_PROVIDER_URLS[provider];
      assertHostAllowedForConfig(target, config);
    }
    return;
  }
  if (hasFullWebAccess(request)) {
    return;
  }
  if (backend === "firecrawl" && request.args?.firecrawlFallbackToNative === false) {
    return;
  }
  const candidates: BrowserSearchEngine[] = resolveWebSearchEngineCandidates(
    request.args?.engine,
    request.args?.searchEngineOrder,
  );
  const errors: string[] = [];
  for (const candidate of candidates) {
    try {
      assertHostAllowedForConfig(BROWSER_SEARCH_ENGINE_URLS[candidate], config);
      return;
    } catch (error) {
      errors.push((error as Error).message);
    }
  }
  throw new Error(
    `browser.search requires at least one native search host in the network allowlist (${candidates.join(", ")}): ${
      errors[0] ?? "no hosts checked"
    }`,
  );
}

function isOfficialSearchRequest(request: Pick<ToolAccessEvaluateRequest, "toolName" | "args">): boolean {
  return request.toolName === "browser.search" && isOfficialResearchSearchInvocation(request.args ?? {});
}

function officialSearchHosts(request: Pick<ToolAccessEvaluateRequest, "args">): string[] {
  return [
    ...new Set(
      resolveOfficialSearchProviders(request.args ?? {}).map((provider) =>
        new URL(OFFICIAL_SEARCH_PROVIDER_URLS[provider]).hostname.toLowerCase(),
      ),
    ),
  ].sort();
}

interface GrantDecision {
  decision: "allow" | "deny";
  grant: ToolGrantRecord;
  allowGrants?: ToolGrantRecord[];
  constraintsError?: string;
}

const HOST_CONSTRAINED_BROWSER_SEARCH_GRANT_INAPPLICABLE =
  "host-constrained browser.search grant requires an official or explicit outbound target";
/** Newest-first grant scan bound for the one-grant-per-approval check. */
const MINT_DUPLICATE_SCAN_LIMIT = 100_000;
/** A folder (writeRoots) grant that does not admit this request is skipped, never a hard block. */
const WRITE_ROOT_GRANT_INAPPLICABLE = "write-root grant does not apply to this request";
const GOOGLE_READ_GRANT_INAPPLICABLE = "Google read grant does not apply to this request";

export interface ToolPolicyEngineRuntimeHooks extends ToolExecutorRuntimeHooks {
  /** True on the `remote_hardened` profile, where approvals are never remembered. */
  isRemoteHardened?: () => boolean;
  /** An operator-configured, expiring replacement for the blanket MCP deny in one fixture Chat. */
  matchesLocalMcpFixture?: (request: ToolAccessEvaluateRequest, serverId: string) => Promise<boolean>;
  /**
   * True only for the owner's own live Chat turn while they have shell commands in Chat switched on. It replaces the
   * exact `shell.exec` and `shell.exec_background` deny entries for that one request; every other rule still applies.
   */
  allowsOwnerChatShell?: (request: ToolAccessEvaluateRequest) => Promise<boolean>;
  /** Additional Gateway restrictions, evaluated on both fresh and approved execution paths. */
  resolveExecutionRestriction?: (
    request: ToolInvokeRequest,
    stage: "proposal" | "dispatch" | "replay",
    approvalId?: string,
  ) => Promise<ToolExecutionRestriction | undefined>;
  /**
   * Canonical approval creation boundary owned by the Gateway runtime. When
   * present, policy-gated tool requests must use it instead of writing approval
   * storage directly, so wait-run, event, and observability truth commit as one
   * lifecycle operation.
   */
  createApproval?: (
    input: ApprovalCreateInput,
    onCreated?: ApprovalCreateCommitPort,
    authority?: ApprovalCreateAuthority,
  ) => Promise<ApprovalRequest>;
}

export type ToolExecutionRestriction =
  | { kind: "block" | "already_claimed"; reason: string }
  | { kind: "recovered_managed_delete"; reason: string; result: Record<string, unknown> }
  | {
      kind: "review";
      reason: string;
      registration?: Readonly<{ chatAutoDelete: string } | { chatAutoOverwrite: string }>;
      preview?: Readonly<Record<string, unknown>>;
    }
  | { kind: "read_scoped"; reason: string; execute: () => Promise<Record<string, unknown>> }
  | {
      kind: "execute_managed_file";
      reason: string;
      execute: (reserve: () => Promise<boolean>) => Promise<Record<string, unknown>>;
    }
  | {
      kind: "execute_exact_file_mutation";
      reason: string;
      execute: (policy: {
        reserve(): Promise<boolean>;
        revalidate(): Promise<boolean>;
      }) => Promise<Record<string, unknown>>;
    };

/**
 * Internal runtime boundary supplied by a durable caller. The callback is
 * intentionally not part of ToolInvokeRequest: it is process-local execution
 * authority and must never be serialized into an approval or accepted over a
 * wire API.
 */
export interface ToolPolicyEvaluateOptions {
  /** Trusted runtime mapping, never read from ToolInvokeRequest or policyContext. */
  mcpToolBinding?: McpToolPolicyBinding;
  meshToolBinding?: MeshToolPolicyBinding;
  /**
   * Gateway-authored from the MCP server's saved approval setting and the tool's stored labels, never
   * read from ToolInvokeRequest or policyContext. It must name this call's exact MCP target.
   */
  mcpApprovalRelief?: McpApprovalRelief;
  /**
   * Gateway-minted for GoatCitadel's own deliveries (channel replies, the operator's own sends, Library actions),
   * never read from ToolInvokeRequest or policyContext. A genuine marker skips only the switched-off tool group check.
   */
  ownDelivery?: OwnDeliveryMarker;
  /**
   * Gateway-minted for the check command the operator typed when starting a goal, never read from ToolInvokeRequest
   * or policyContext. It covers that one command in that one folder and chat.
   */
  goalCheck?: GoalCheckMarker;
}

export interface ToolPolicyInvokeOptions extends ToolPolicyEvaluateOptions {
  /** Internal only. The engine verifies membership in the stored approval before execution. */
  chatToolBatchApprovalId?: string;
  chatToolBatchSearchResult?: Record<string, unknown>;
  /** Display-only annotation supplied by the MCP runtime owner for approval review. */
  mcpReadOnlyHint?: true;
  beforeExecute?: (boundary?: ToolProcessSpawnBoundary) => void | Promise<void>;
  externalSideEffect?: {
    markStarted(): void | Promise<void>;
    markNotRequired(): void;
  };
}

/**
 * A switchable tool group an installed plugin keeps off. It is a hold of its own, apart from the operator's switch:
 * it denies the group's tools in every chat like that switch does, and releasing it never switches on a group the
 * operator switched off.
 */
export interface PluginToolGroupHold {
  readonly groupId: string;
  readonly pluginId: string;
  readonly pluginName: string;
}

/** Explicit fail-closed result from a process-local execution precondition. */
export class ToolExecutionPreconditionError extends Error {
  public constructor(
    message: string,
    public readonly result?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ToolExecutionPreconditionError";
  }
}

/** A concurrent replay may not settle an approval already owned by another attempt. */
export class ToolExecutionAlreadyClaimedError extends Error {}

/**
 * How long a tool request waits for a decision. Approving it starts a far shorter window in which the action must
 * begin (see the Gateway's approval resolution), so a long wait never leaves an approved action open for long.
 */
const APPROVAL_DECISION_TTL_MS = 24 * 60 * 60_000;
/** Age limit for a pending action stored without its own expiry. */
const DEFAULT_APPROVAL_TTL_MS = 15 * 60_000;

const LIMITED_WEB_ACCESS_ERRAND_REASON =
  "A browser errand can open any website, and this message has limited web access. Send it again with full web access to run the errand.";

/**
 * The reason code added next to `tool_group_off` when only a plugin's hold keeps the tool's group off, not the
 * operator's own switch: the remedy is uninstalling that plugin, never the Tools switch.
 */
export const PLUGIN_TOOL_GROUP_HOLD_REASON_CODE = "plugin_tool_group_hold";

/**
 * The reason code added next to `tool_group_off` while the engine can't know which groups plugins hold off, because
 * the plugin records couldn't be read: every tool in a group a plugin could hold is kept off until they can be.
 */
export const PLUGIN_TOOL_GROUP_HOLDS_UNAVAILABLE_REASON_CODE = "plugin_tool_group_holds_unavailable";

/** How the policy reason ends in that state, so a reader that keeps only the reason can tell it apart. */
export const PLUGIN_TOOL_GROUP_HOLDS_UNAVAILABLE_REASON =
  "GoatCitadel can't read which tool groups plugins keep off, so it keeps those tools off until it can";

export class ToolPolicyEngine {
  private readonly approvals: ApprovalGate;
  private readonly registry: ToolRegistry;
  private pluginToolGroupHolds: readonly PluginToolGroupHold[] = [];
  /** Set while the plugin records can't be read: deny-wins fails closed on every group a plugin could hold. */
  private holdsUnavailable = false;

  public constructor(
    private readonly config: ToolPolicyConfig,
    private readonly storage: AsyncStorage,
    registry?: ToolRegistry,
    private readonly runtimeHooks: ToolPolicyEngineRuntimeHooks = {},
  ) {
    this.registry = registry ?? createDefaultToolRegistry();
    this.approvals = new ApprovalGate(storage, runtimeHooks.createApproval);
  }

  public listCatalog() {
    return this.registry.toCatalog();
  }

  /**
   * Names of built-in tools in a group the operator switched off or a plugin holds off. Read from the live config on
   * every call, so a Settings save shows on the next call. Never lists Core, MCP or mesh tools.
   */
  public listSwitchedOffToolNames(): ReadonlySet<string> {
    return new Set(toolNamesSwitchedOff(this.policyConfig().tools.disabledGroups).keys());
  }

  /**
   * Replaces the groups installed plugins hold off, as the plugin store lists them now, and ends the unavailable state
   * below. The operator's own `tools.disabledGroups` and its file are never written; Core and unknown ids are ignored.
   */
  public setPluginToolGroupHolds(holds: readonly PluginToolGroupHold[]): void {
    this.pluginToolGroupHolds = Object.freeze(holds.map((hold) => Object.freeze({ ...hold })));
    this.holdsUnavailable = false;
  }

  /**
   * The plugin records can't be read, so which groups plugins hold off isn't known: until `setPluginToolGroupHolds`
   * sets the holds read next, every tool in a switchable group is denied, as if each group were held. Core, MCP and
   * mesh tools, which no plugin can hold, are untouched. The engine starts with no holds and this state off; the
   * Gateway reads the holds before any chat runs and sets this only when that read fails.
   */
  public setPluginToolGroupHoldsUnavailable(): void {
    this.holdsUnavailable = true;
  }

  /** Whether the holds can't be read now, so a list can say that every switchable group's tools are kept off. */
  public pluginToolGroupHoldsUnavailable(): boolean {
    return this.holdsUnavailable;
  }

  /** The holds last set, so a reader can say which plugin keeps a group off. */
  public listPluginToolGroupHolds(): readonly PluginToolGroupHold[] {
    return this.pluginToolGroupHolds;
  }

  /**
   * "the plugin <name>" for the first plugin, in hold order, that holds this tool's group off, its name on one line;
   * "a plugin" when the name is empty.
   */
  private pluginHoldingTool(toolName: string): string {
    const groupId = toolGroupForTool(toolName)?.id;
    const holder = this.pluginToolGroupHolds.find((hold) => hold.groupId === groupId);
    const pluginName = holder?.pluginName.replace(/[\p{Cc}\s]+/gu, " ").trim();
    return pluginName ? `the plugin ${pluginName}` : "a plugin";
  }

  /**
   * The live config with every held group added to the operator's switch, as the policy resolver reads it; every
   * switchable group while the holds can't be read.
   */
  private policyConfig(): ToolPolicyConfig {
    return withHeldToolGroups(
      this.config,
      this.holdsUnavailable ? SWITCHABLE_TOOL_GROUP_IDS : this.pluginToolGroupHolds.map((hold) => hold.groupId),
    );
  }

  /**
   * The denial for a tool in a group that is off: the operator's switch, else a plugin's hold the engine can't read
   * (it may be none), else the hold of the first plugin that keeps it off. Each but the operator's adds its own code.
   */
  private switchedOffDenial(name: string, toolName: string, riskLevel: ToolRiskLevel): AccessEvaluation {
    const label = toolGroupForTool(name)?.label;
    const group = label ? ` (${label})` : "";
    if (toolNamesSwitchedOff(this.config.tools.disabledGroups).has(name)) {
      return deny(
        riskLevel,
        "tool_group_off",
        `tool ${toolName} is in a tool group switched off by the operator${group}`,
      );
    }
    if (this.holdsUnavailable) {
      const reason = `tool ${toolName} is in a tool group kept off${group}: ${PLUGIN_TOOL_GROUP_HOLDS_UNAVAILABLE_REASON}`;
      return withReasonCode(deny(riskLevel, "tool_group_off", reason), PLUGIN_TOOL_GROUP_HOLDS_UNAVAILABLE_REASON_CODE);
    }
    const reason = `tool ${toolName} is in a tool group switched off by ${this.pluginHoldingTool(name)}${group}`;
    return withReasonCode(deny(riskLevel, "tool_group_off", reason), PLUGIN_TOOL_GROUP_HOLD_REASON_CODE);
  }

  public listGrants(scope?: ToolGrantScope, scopeRef?: string, limit = 200): Promise<ToolGrantRecord[]> {
    return this.storage.toolGrants.list(scope, scopeRef, limit);
  }

  /** Every active grant in the scope, held for the caller's transaction so a replacement misses none. */
  public lockActiveGrantsForReplacement(scope: ToolGrantScope, scopeRef: string): Promise<ToolGrantRecord[]> {
    return this.storage.toolGrants.lockActiveForReplacement(scope, scopeRef);
  }

  public createGrant(input: ToolGrantCreateInput, ttlMs?: number): Promise<ToolGrantRecord> {
    let validated: ToolGrantCreateInput;
    try {
      const googleRead = input.constraints?.googleRead;
      if (
        googleRead !== undefined &&
        (!googleRead ||
          input.scope !== "session" ||
          input.scopeRef !== googleRead.sessionId ||
          input.decision !== "allow" ||
          !isGoogleWorkspaceReadTool(input.toolPattern) ||
          ttlMs === undefined ||
          !Object.values(CHAT_TOOL_GRANT_DURATION_MS).includes(ttlMs) ||
          !googleRead.workspaceId ||
          !googleRead.sessionId ||
          !googleRead.connectionId ||
          !googleRead.signInId ||
          (input.toolPattern === "calendar.list" && !googleRead.calendarId))
      ) {
        throw new Error("Google read allowances need an exact Chat, sign-in and expiry.");
      }
      validated = validateWriteRootsGrantInput(input, this.config.sandbox);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    return ttlMs === undefined
      ? this.storage.toolGrants.create(validated)
      : this.storage.toolGrants.createTtlForDuration(validated, ttlMs);
  }

  /** The engine-authored outside-root write record of an approval, if it has one. */
  public async describeOutsideRootWriteApproval(
    approvalId: string,
  ): Promise<OutsideRootWriteApprovalDetails | undefined> {
    return readRegisteredOutsideRootWrite(await this.storage.approvalEvents.listByApprovalId(approvalId));
  }

  /**
   * Mint an expiring folder grant for an approved outside-root write. The
   * folder is chosen by the server-issued rootId from the approval's
   * registration event, re-canonicalized, and limited to the approved tool and
   * to the approved request's own session or workspace. Each approval mints at
   * most one grant, and only shortly after it was approved, so an old approval
   * can never renew filesystem authority.
   */
  public async mintOutsideRootWriteGrant(input: {
    approvalId: string;
    rootId: string;
    duration: OutsideRootWriteGrantDuration;
    scope: "session" | "workspace";
    scopeRef: string;
    createdBy: string;
  }): Promise<ToolGrantRecord> {
    const sandbox = this.config.sandbox;
    const ctx = outsideRootWriteSafetyContext(sandbox);
    if (!ctx || !isOutsideRootWriteEnabled(sandbox)) {
      throw new Error("Outside-root write approvals are disabled.");
    }
    if (!isOutsideRootWriteGrantDuration(input.duration)) {
      throw new Error("Unsupported folder-grant duration.");
    }
    const approval = await this.storage.approvals.get(input.approvalId);
    if (approval?.status !== "approved") {
      throw new Error("A folder grant needs an approved outside-root write approval.");
    }
    const resolvedAtMs = approval.resolvedAt ? Date.parse(approval.resolvedAt) : Number.NaN;
    if (!Number.isFinite(resolvedAtMs) || Date.now() - resolvedAtMs > OUTSIDE_ROOT_WRITE_GRANT_MINT_WINDOW_MS) {
      throw new Error("The approval is too old to open a folder; approve a new request instead.");
    }
    const pending = await this.storage.pendingApprovalActions.find(input.approvalId);
    const approvedRequest = pending?.actionType === "tool.invoke" ? asToolInvokeRequest(pending.request) : undefined;
    if (!approvedRequest || !isOutsideRootWriteTool(approvedRequest.toolName)) {
      throw new Error("The approval is not an outside-root write.");
    }
    const approvedScopeRef = input.scope === "session" ? approvedRequest.sessionId : approvedRequest.workspaceId;
    if (!approvedScopeRef || input.scopeRef !== approvedScopeRef) {
      throw new Error(`A folder grant must be scoped to the approved request's own ${input.scope}.`);
    }
    const details = await this.describeOutsideRootWriteApproval(input.approvalId);
    const candidate = details?.candidates.find((entry) => entry.rootId === input.rootId);
    const roots = candidate && details ? grantWriteRootsAdmit([candidate.path], details.targets, ctx) : undefined;
    if (!roots) {
      throw new Error("The chosen folder is not available for this approval.");
    }
    const ttlMs = OUTSIDE_ROOT_WRITE_GRANT_DURATIONS[input.duration];
    const validated = validateWriteRootsGrantInput(
      {
        toolPattern: approvedRequest.toolName,
        decision: "allow",
        scope: input.scope,
        scopeRef: approvedScopeRef,
        grantType: "ttl",
        expiresAt: new Date(Date.now() + ttlMs).toISOString(),
        createdBy: input.createdBy,
        constraints: { writeRoots: roots, writeRootsApprovalId: input.approvalId },
      },
      sandbox,
    );
    return this.storage.runImmediateTransaction(async () => {
      // One grant per approval across both scopes it may target. Lists are
      // newest-first and every grant from this approval is newer than its
      // approval, so the generous limit cannot hide one.
      const scopes: Array<[ToolGrantScope, string | undefined]> = [
        ["session", approvedRequest.sessionId],
        ["workspace", approvedRequest.workspaceId],
      ];
      const existing = (
        await Promise.all(
          scopes
            .filter((entry): entry is [ToolGrantScope, string] => Boolean(entry[1]))
            .map(([scope, scopeRef]) => this.storage.toolGrants.list(scope, scopeRef, MINT_DUPLICATE_SCAN_LIMIT)),
        )
      ).flat();
      if (existing.some((grant) => grant.constraints?.writeRootsApprovalId === input.approvalId)) {
        throw new Error("This approval already opened a folder; approve a new request to open another.");
      }
      return await this.storage.toolGrants.createTtlForDuration(
        {
          toolPattern: validated.toolPattern,
          decision: validated.decision,
          scope: validated.scope,
          scopeRef: validated.scopeRef,
          createdBy: validated.createdBy,
          constraints: validated.constraints,
        },
        ttlMs,
      );
    });
  }

  public revokeGrant(grantId: string, revokedBy: string): Promise<boolean> {
    if (!revokedBy.trim()) {
      throw new Error("revokedBy is required to revoke a tool grant");
    }
    return this.storage.toolGrants.revoke(grantId, undefined, revokedBy);
  }

  public async evaluateAccess(
    input: ToolAccessEvaluateRequest,
    options: ToolPolicyEvaluateOptions = {},
  ): Promise<ToolAccessEvaluateResponse> {
    const identity = this.resolveInvocationPolicy(input, options);
    const evaluation = await this.evaluateAccessInternal(input, options);
    await this.storage.toolAccessDecisions.record({
      toolName: identity.accountingToolName,
      policyToolName: identity.mappedTarget?.policyToolName,
      agentId: input.agentId,
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
      taskId: input.taskId,
      runId: input.runId,
      allowed: evaluation.allowed,
      reasonCodes: evaluation.reasonCodes,
      matchedGrantId: evaluation.matchedGrantId,
      requiresApproval: evaluation.requiresApproval,
      riskLevel: evaluation.riskLevel,
      permissionProfileId: evaluation.permissionProfileId,
      localOperatorOverrideId: evaluation.localOperatorOverrideId,
      countsTowardLimits: false,
    });

    return toToolAccessEvaluateResponse(input.toolName, evaluation);
  }

  /**
   * Resolves current deny-wins policy without materializing an advisory access
   * row. Capability-profile and pre-dispatch inspection use this path; the
   * canonical invocation still re-evaluates and records the limit-counting
   * decision before execution.
   */
  public async inspectAccess(
    input: ToolAccessEvaluateRequest,
    options: ToolPolicyEvaluateOptions = {},
  ): Promise<ToolAccessEvaluateResponse> {
    const evaluation = await this.evaluateAccessInternal(input, options);
    return toToolAccessEvaluateResponse(input.toolName, evaluation);
  }

  /**
   * One advisory prompt build only. Share repository reads, never verdicts.
   * A rejected read stays rejected for the pass. Dispatch, approval replay and
   * ordinary inspection have no access to this snapshot.
   */
  public createPromptCatalogInspector(): ToolPolicyEngine["inspectAccess"] {
    const reads = new Map<string, Promise<ToolGrantRecord[]>>();
    return async (input, options) => {
      const evaluation = await this.evaluateAccessInternal(input, options, undefined, false, false, reads);
      return toToolAccessEvaluateResponse(input.toolName, evaluation);
    };
  }

  /** Advisory probe called after Gateway confirms a bound Auto session. */
  public async inspectManagedProjectFileAccess(input: ToolAccessEvaluateRequest): Promise<ToolAccessEvaluateResponse> {
    const allowsRoutineAuto = ["project.files.list", "project.files.read", "project.files.save"].includes(
      input.toolName,
    );
    const evaluation = await this.evaluateAccessInternal(input, {}, undefined, false, allowsRoutineAuto);
    const result = toToolAccessEvaluateResponse(input.toolName, evaluation);
    return input.toolName === "project.files.delete" && result.allowed ? { ...result, requiresApproval: true } : result;
  }

  public async admitNativeRuntime(
    request: ToolAccessEvaluateRequest,
    input: NativeRuntimePolicyAdmissionInput,
  ): Promise<RemoteWorkerRuntimeAdmissionResult> {
    return admitNativeRuntimeWithPolicy(this.storage, (value) => this.inspectAccess(value), request, input);
  }

  /** Read-only infrastructure inspection. Ordinary tool APIs cannot select this
   * policy template. Tool grants never authorize privileged package installation;
   * it requires explicit effective policy and its separate exact native review. */
  public async inspectNativeInstallation(input: ToolAccessEvaluateRequest): Promise<ToolAccessEvaluateResponse> {
    const request = snapshotNativeInstallationPolicyRequest(input);
    const evaluation = await this.evaluateAccessInternal(request, {}, undefined, true);
    return { ...toToolAccessEvaluateResponse(request.toolName, evaluation), requiresApproval: true };
  }

  public async inspectNativeRuntime(input: ToolAccessEvaluateRequest, authority: NativePolicyReservationLookup) {
    const request = structuredClone(input),
      key = {
        ...snapshotRemoteWorkerCellCapacityAuthority(authority),
        nonce: authority.nonce,
        requestSha256: authority.requestSha256,
      };
    return this.storage.runImmediateTransaction(async () => {
      const reservation = await this.storage.remoteWorkerNativePolicyReservations.readForAssignment(key);
      if (remoteWorkerAssignmentCanonicalSha256(request) !== reservation.policyRequestSha256)
        throw new ToolExecutionPreconditionError("Native policy request differs from its retained reservation");
      const evaluation = await this.evaluateAccessInternal(request, {}, reservation);
      const current = await this.storage.remoteWorkerNativePolicyReservations.readForAssignment(key);
      if (remoteWorkerAssignmentCanonicalSha256(current) !== remoteWorkerAssignmentCanonicalSha256(reservation))
        throw new ToolExecutionPreconditionError("Native policy reservation changed during authorization");
      return toToolAccessEvaluateResponse(request.toolName, evaluation);
    });
  }

  private async evaluateInvocationAccess(
    request: ToolInvokeRequest,
    options: ToolPolicyEvaluateOptions = {},
    approved = false,
    additionalReview?: string,
    reserveExecution = true,
    managedFile = false,
  ) {
    const identity = this.resolveInvocationPolicy(request, options);
    return this.storage.runImmediateTransaction(async () => {
      const current = await this.evaluateAccessInternal(request, options, undefined, false, managedFile);
      const evaluation =
        current.allowed && additionalReview
          ? {
              ...current,
              requiresApproval: true,
              policyReason: `${current.policyReason}; ${additionalReview}`,
              reasonCodes: [...current.reasonCodes, "chat_auto_explicit_review"],
            }
          : current;
      await this.recordInvocationAccess(
        request,
        identity,
        evaluation,
        approved,
        reserveExecution &&
          evaluation.allowed &&
          (approved || (!evaluation.requiresApproval && request.dryRun !== true)),
      );
      return evaluation;
    });
  }

  private async recordInvocationAccess(
    request: ToolInvokeRequest,
    identity: ReturnType<ToolPolicyEngine["resolveInvocationPolicy"]>,
    evaluation: AccessEvaluation,
    approved: boolean,
    countsTowardLimits: boolean,
  ) {
    return this.storage.toolAccessDecisions.record({
      toolName: identity.accountingToolName,
      policyToolName: identity.mappedTarget?.policyToolName,
      agentId: request.agentId,
      sessionId: request.sessionId,
      workspaceId: request.workspaceId,
      taskId: request.taskId,
      runId: request.runId,
      allowed: evaluation.allowed,
      reasonCodes: evaluation.reasonCodes,
      matchedGrantId: evaluation.matchedGrantId,
      requiresApproval: approved ? false : evaluation.requiresApproval,
      riskLevel: evaluation.riskLevel,
      permissionProfileId: evaluation.permissionProfileId,
      localOperatorOverrideId: evaluation.localOperatorOverrideId,
      countsTowardLimits,
    });
  }

  public async invoke(
    callerRequest: ToolInvokeRequest,
    options: ToolPolicyInvokeOptions = {},
  ): Promise<ToolInvokeResult> {
    // approvedByApprovalId is engine-owned: only executeApprovedAction sets it, never a caller.
    const { memoryWriteBinding: _callerMemoryBinding, ...request } = withoutEngineOwnedApproval(callerRequest);
    if (
      (request.toolName === "memory.write" || request.toolName === "memory.upsert") &&
      this.runtimeHooks.prepareMemoryWrite
    ) {
      (request as ToolInvokeRequest).memoryWriteBinding = await this.runtimeHooks.prepareMemoryWrite(request);
    }
    if (request.toolName === "browser.storage.get" && !readBrowserStorageOrigin(request.args.origin)) {
      return this.blockRestrictedExecution(request, "browser.storage.get requires one explicit HTTP or HTTPS origin.");
    }
    if (isGoogleWorkspaceReadTool(request.toolName) && !readNonEmptyString(request.args.connectionId)) {
      return this.blockRestrictedExecution(request, "A saved Google connection is required for this read.");
    }
    const identity = this.resolveInvocationPolicy(request, options);
    if (identity.binding && request.externalRuntime !== true) {
      throw new ToolExecutionPreconditionError("Mapped remote tools require the external runtime owner");
    }
    const pendingActionRequest = toPendingApprovalRequestRecord(request);
    assertNoRawRemoteApprovalBearer(pendingActionRequest);
    const restriction = await this.runtimeHooks.resolveExecutionRestriction?.(request, "proposal");
    if (restriction?.kind === "block") return this.blockRestrictedExecution(request, restriction.reason);
    const batchApprovalId = options.chatToolBatchApprovalId;
    if (
      batchApprovalId &&
      (restriction ||
        !(await this.matchesApprovedChatToolBatch(request, batchApprovalId, options.chatToolBatchSearchResult)))
    ) {
      return this.blockRestrictedExecution(request, "The action no longer matches the approved Chat tool plan.");
    }
    // A code_mode.request never rides a re-sent approval reference; it runs only from the operator's decision.
    const directApprovalBypassId =
      request.toolName === CODE_MODE_REQUEST_TOOL_NAME ||
      restriction?.kind === "review" ||
      isManagedProjectFileTool(request.toolName)
        ? undefined
        : await getVerifiedApprovalBypassId(request, this.storage);
    if (directApprovalBypassId) {
      const result = await this.executeApprovedAction(directApprovalBypassId, request.signal, {
        ...(request.externalRuntime === true ? { deferResolution: true } : {}),
        beforeExecute: options.beforeExecute,
        externalSideEffect: options.externalSideEffect,
        mcpToolBinding: options.mcpToolBinding,
        meshToolBinding: options.meshToolBinding,
        ownDelivery: options.ownDelivery,
      });
      if (result) {
        return result;
      }
    }

    const auditEventId = randomUUID();
    const startedAt = new Date().toISOString();
    const { capabilityPolicy } = identity;
    const internalCall = buildInternalToolCall(request, capabilityPolicy, startedAt);
    const evaluation = await this.evaluateInvocationAccess(
      request,
      options,
      Boolean(batchApprovalId),
      restriction?.kind === "review" ? restriction.reason : undefined,
      restriction?.kind !== "execute_managed_file",
      restriction?.kind === "execute_managed_file",
    );
    if (isManagedProjectFileTool(request.toolName) && evaluation.allowed) {
      if (evaluation.wardEffect === "redact") {
        return this.blockRestrictedExecution(request, "A redaction Ward prevents this managed file operation.");
      }
      if (evaluation.requiresApproval && request.toolName !== "project.files.delete") {
        return this.blockRestrictedExecution(
          request,
          "Managed file access requiring a separate approval is unavailable.",
        );
      }
    }

    if (!evaluation.allowed) {
      const reason = `blocked: ${evaluation.policyReason}`;
      await this.recordBlocked(auditEventId, request, reason, {
        reasonCodes: evaluation.reasonCodes,
        riskLevel: evaluation.riskLevel,
        matchedGrantId: evaluation.matchedGrantId,
        permissionProfileId: evaluation.permissionProfileId,
        localOperatorOverrideId: evaluation.localOperatorOverrideId,
        approvalMode: evaluation.approvalMode,
      });
      const completedAt = new Date().toISOString();
      const internalResult = buildInternalToolResult({
        toolName: request.toolName,
        outcome: "blocked",
        errorKind: "policy_block",
        completedAt,
      });
      const audit = buildToolAuditRecord({
        auditEventId,
        request,
        outcome: "blocked",
        policyReason: reason,
        startedAt,
        completedAt,
        matchedGrantId: evaluation.matchedGrantId,
        reasonCodes: evaluation.reasonCodes,
        permissionProfileId: evaluation.permissionProfileId,
        localOperatorOverrideId: evaluation.localOperatorOverrideId,
        approvalMode: evaluation.approvalMode,
        errorKind: "policy_block",
      });
      return {
        outcome: "blocked",
        policyReason: reason,
        auditEventId,
        internalCall,
        internalResult,
        audit,
      };
    }

    await this.recordDangerProfileNetworkBypassIfNeeded(auditEventId, request, evaluation);

    // SECURITY (codex finding #16): If a request would require approval,
    // a dry-run must surface that as `approval_required` (with dryRun
    // metadata), not as `executed`. Previously the dry-run short-circuit
    // fired BEFORE the requiresApproval branch, so callers that built
    // their own pre-checks (e.g. `ToolInvocationCoordinatorService.evaluateMcpPolicy`)
    // saw `outcome: "executed"` for tools the policy actually wanted to
    // gate, and then went on to invoke the real tool. We now route
    // `requiresApproval` first so the approval boundary is the same
    // regardless of dryRun.

    if (batchApprovalId && !isBatchReviewableAccess(evaluation)) {
      return this.blockRestrictedExecution(request, "This action now requires a separate review.");
    }
    if (evaluation.requiresApproval && !batchApprovalId) {
      const existingFile = await this.blockExistingArtifactFile(request, evaluation);
      if (existingFile) return existingFile;
      const channelSend = await reviewDefaultChannelSend(request, this.storage.integrationConnections);
      const boundPreview = restriction?.kind === "review" ? restriction.preview : undefined;
      let invocationAuditPayload: Record<string, unknown> | undefined;
      let invocationOutcome: "approval_required" | "blocked" = "approval_required";
      let invocationPolicyReason = evaluation.policyReason;
      const rememberFacts = await this.describeRememberFacts(request, evaluation);
      const approval = await this.approvals.create(
        {
          kind: request.toolName,
          riskLevel: evaluation.riskLevel,
          payload: request.args,
          preview: {
            ...(channelSend?.preview ?? this.buildApprovalPreview(request, identity, options.mcpReadOnlyHint)),
            ...boundPreview,
            ...(evaluation.outsideRootWrite ? { outsideRootWrite: evaluation.outsideRootWrite } : {}),
            // Display only: tells the operator this read leaves every trusted root, so it is not mistaken
            // for an ordinary workspace read.
            ...(evaluation.reasonCodes.includes("outside_roots_read_requires_approval")
              ? { outsideRootRead: true }
              : {}),
            // Display only, like the line above: the Gateway mints from the registration event below.
            ...(rememberFacts ? { rememberFacts } : {}),
          },
          linkage:
            boundPreview && request.turnId
              ? { ...buildToolApprovalLinkage(request, evaluation), turnId: request.turnId }
              : buildToolApprovalLinkage(request, evaluation),
        },
        async (createdApproval) => {
          if (!isDeepStrictEqual(createdApproval.payload, request.args)) {
            throw new Error(
              "approval.create.before cannot mutate executable tool arguments; reject and submit a new tool request instead.",
            );
          }
          if (!createdApproval.expiresAt) {
            throw new Error("Database-owned approval creation did not return an expiry timestamp.");
          }
          if (
            channelSend &&
            Object.entries(channelSend.preview).some(([key, value]) => createdApproval.preview[key] !== value)
          ) {
            throw new Error("The approved channel send preview must match its bound destination and message.");
          }
          if (
            boundPreview &&
            Object.entries(boundPreview).some(([key, value]) => !isDeepStrictEqual(createdApproval.preview[key], value))
          ) {
            throw new Error("The approval preview must match the bound executable request.");
          }
          await this.storage.pendingApprovalActions.upsertPending({
            approvalId: createdApproval.approvalId,
            actionType: "tool.invoke",
            request: channelSend
              ? { ...pendingActionRequest, defaultChannelConnectionRevision: channelSend.connectionRevision }
              : pendingActionRequest,
            expiresAt: createdApproval.expiresAt,
          });

          if (isChannelDeliveryPartId(request.toolRunId)) {
            await this.storage.channelDeliveryParts.bindApproval(
              request.toolRunId,
              channelDeliveryPartRequestHash(request),
              createdApproval.approvalId,
            );
          }

          await this.storage.approvalEvents.append({
            approvalId: createdApproval.approvalId,
            eventType: "pending_action_registered",
            actorId: request.agentId,
            payload: {
              actionType: "tool.invoke",
              toolName: request.toolName,
              sessionId: request.sessionId,
              taskId: request.taskId,
              matchedGrantId: evaluation.matchedGrantId,
              reasonCodes: evaluation.reasonCodes,
              wardEffect: evaluation.wardEffect,
              ...(rememberFacts ? { rememberFacts, ...rememberedCommandFact(request) } : {}),
              ...(evaluation.outsideRootWrite ? { outsideRootWrite: evaluation.outsideRootWrite } : {}),
              // Only from a minted marker; executeApprovedAction re-mints from it (P2-R4a).
              ...ownDeliveryRegistrationFact(options.ownDelivery),
              ...(restriction?.kind === "review" ? restriction.registration : {}),
            },
          });

          return {
            finalize: async (finalApproval): Promise<readonly ApprovalObservabilityEffectInput[]> => {
              invocationOutcome = finalApproval.status === "rejected" ? "blocked" : "approval_required";
              invocationPolicyReason =
                finalApproval.status === "rejected"
                  ? `approval auto-rejected: ${finalApproval.resolutionNote ?? "approval policy rejected the request"}`
                  : evaluation.policyReason;
              invocationAuditPayload = await this.recordInvocationRow(
                auditEventId,
                request,
                invocationOutcome,
                invocationPolicyReason,
                undefined,
                finalApproval.approvalId,
                evaluation,
              );
              return [
                {
                  operationId: `tool.invoke.${invocationOutcome}.audit:${auditEventId}`,
                  delivery: {
                    kind: "audit",
                    stream: "tool_invocations",
                    payload: invocationAuditPayload,
                  },
                },
              ];
            },
          };
        },
        { ttlMs: APPROVAL_DECISION_TTL_MS },
      );
      const approvalExpiresAt = approval.expiresAt;
      if (!approvalExpiresAt) {
        throw new Error("Database-owned approval creation did not return an expiry timestamp.");
      }

      if (!this.runtimeHooks.createApproval && invocationAuditPayload) {
        try {
          await this.storage.audit.append("tool_invocations", invocationAuditPayload);
        } catch (error) {
          void error;
          // Compatibility consumers have no Gateway observability worker. The
          // relational invocation row and approval registration already
          // committed, so audit delivery failure cannot revive the mutation.
        }
      }
      const completedAt = new Date().toISOString();

      if (approval.status === "rejected") {
        return {
          outcome: "blocked",
          approvalId: approval.approvalId,
          expiresAt: approvalExpiresAt,
          policyReason: invocationPolicyReason,
          auditEventId,
          internalCall,
          internalResult: buildInternalToolResult({
            toolName: request.toolName,
            outcome: "blocked",
            errorKind: "policy_block",
            completedAt,
          }),
          audit: buildToolAuditRecord({
            auditEventId,
            request,
            outcome: "blocked",
            policyReason: invocationPolicyReason,
            startedAt,
            completedAt,
            approvalId: approval.approvalId,
            matchedGrantId: evaluation.matchedGrantId,
            reasonCodes: evaluation.reasonCodes,
            permissionProfileId: evaluation.permissionProfileId,
            localOperatorOverrideId: evaluation.localOperatorOverrideId,
            approvalMode: evaluation.approvalMode,
            errorKind: "policy_block",
          }),
        };
      }

      return {
        outcome: "approval_required",
        approvalId: approval.approvalId,
        expiresAt: approvalExpiresAt,
        policyReason: evaluation.policyReason,
        auditEventId,
        internalCall,
        internalResult: buildInternalToolResult({
          toolName: request.toolName,
          outcome: "approval_required",
          errorKind: "approval_required",
          completedAt,
        }),
        audit: buildToolAuditRecord({
          auditEventId,
          request,
          outcome: "approval_required",
          policyReason: evaluation.policyReason,
          startedAt,
          completedAt,
          approvalId: approval.approvalId,
          matchedGrantId: evaluation.matchedGrantId,
          reasonCodes: evaluation.reasonCodes,
          permissionProfileId: evaluation.permissionProfileId,
          localOperatorOverrideId: evaluation.localOperatorOverrideId,
          approvalMode: evaluation.approvalMode,
          errorKind: "approval_required",
        }),
      };
    }

    // SECURITY (codex finding #16): Dry-run preview for requests that do
    // NOT require approval. We deliberately reach this branch only after
    // the requiresApproval branch above has had a chance to surface as
    // `approval_required` — otherwise dry-run becomes an approval bypass
    // for any caller (MCP coordinator, etc.) that pre-checks with
    // `{ dryRun: true }` and then proceeds when the outcome is "executed".
    if (request.dryRun) {
      const result = {
        dryRun: true,
        toolName: request.toolName,
        policy: {
          allowed: evaluation.allowed,
          requiresApproval: evaluation.requiresApproval,
          riskLevel: evaluation.riskLevel,
          reasonCodes: evaluation.reasonCodes,
        },
      };
      await this.recordInvocation(
        auditEventId,
        request,
        "executed",
        `${evaluation.policyReason}; dry-run`,
        result,
        undefined,
        evaluation,
      );
      const completedAt = new Date().toISOString();
      return {
        outcome: "executed",
        policyReason: `${evaluation.policyReason}; dry-run`,
        auditEventId,
        result,
        wardEffect: evaluation.wardEffect,
        internalCall,
        internalResult: buildInternalToolResult({
          toolName: request.toolName,
          outcome: "executed",
          result,
          completedAt,
        }),
        audit: buildToolAuditRecord({
          auditEventId,
          request,
          outcome: "executed",
          policyReason: `${evaluation.policyReason}; dry-run`,
          startedAt,
          completedAt,
          matchedGrantId: evaluation.matchedGrantId,
          reasonCodes: evaluation.reasonCodes,
          permissionProfileId: evaluation.permissionProfileId,
          localOperatorOverrideId: evaluation.localOperatorOverrideId,
          approvalMode: evaluation.approvalMode,
        }),
      };
    }

    const executionRequest = withExecutionGrantContext(request, evaluation);
    if (request.externalRuntime) {
      return this.executeAllowedRequest(
        executionRequest,
        auditEventId,
        `${evaluation.policyReason}; external runtime`,
        evaluation.grantToConsume,
        startedAt,
        evaluation.matchedGrantId,
        undefined,
        evaluation,
        internalCall,
        options,
      );
    }

    return this.executeAllowedRequest(
      executionRequest,
      auditEventId,
      restriction?.kind === "read_scoped"
        ? `${evaluation.policyReason}; ${restriction.reason}`
        : evaluation.policyReason,
      restriction?.kind === "execute_managed_file" ? undefined : evaluation.grantToConsume,
      startedAt,
      evaluation.matchedGrantId,
      batchApprovalId,
      evaluation,
      internalCall,
      batchApprovalId
        ? {
            ...options,
            beforeExecute: async (boundary) => {
              if (
                !(await this.matchesApprovedChatToolBatch(request, batchApprovalId, options.chatToolBatchSearchResult))
              ) {
                throw new ToolExecutionPreconditionError("The Chat tool plan expired before execution.");
              }
              await options.beforeExecute?.(boundary);
            },
          }
        : options,
    );
  }

  public async requestChatToolBatchApproval(request: ToolInvokeRequest): Promise<ApprovalRequest | undefined> {
    const steps = readChatToolBatch(request.args.steps);
    if (
      !steps ||
      request.toolName !== CHAT_TOOL_BATCH ||
      request.surface !== "chat" ||
      !request.turnId ||
      !request.toolRunId ||
      !request.runId ||
      !request.workspaceId ||
      // Where nobody can answer, each step is decided on its own and refused if it needs an approval.
      evaluateAgentCeiling(request.policyContext?.agentCeiling, []).refusesApprovals
    )
      return;
    const reviews = await Promise.all(
      steps.map(async (step) => {
        const member = { ...request, ...step };
        const restriction = await this.runtimeHooks.resolveExecutionRestriction?.(member, "proposal");
        if (restriction) return;
        return this.evaluateAccessInternal(member, {});
      }),
    );
    if (
      reviews.some((review) => !review?.allowed || !isBatchReviewableAccess(review)) ||
      (!reviews.some((review) => review?.requiresApproval) && !steps.some(({ args }) => args.fromAmazonSearch === true))
    )
      return;
    const riskLevel = reviews.some((review) => review?.riskLevel === "caution") ? "caution" : "safe";
    const payload = { steps };
    const preview = chatToolBatchPreview(steps);
    const linkage = {
      ...buildToolApprovalLinkage(request, reviews.find((review) => review !== undefined)!),
      turnId: request.turnId,
    };
    return this.approvals.create(
      { kind: CHAT_TOOL_BATCH, riskLevel, payload, preview, linkage },
      async (approval) => {
        if (
          !approval.expiresAt ||
          !isDeepStrictEqual(approval.payload, payload) ||
          !isDeepStrictEqual(approval.preview, preview) ||
          Object.entries(linkage).some(([key, value]) => Reflect.get(approval.linkage ?? {}, key) !== value)
        ) {
          throw new Error("The combined review must match the written Chat tool plan.");
        }
        await this.storage.pendingApprovalActions.upsertPending({
          approvalId: approval.approvalId,
          actionType: "tool.invoke",
          request: toPendingApprovalRequestRecord({ ...request, args: payload }),
          expiresAt: approval.expiresAt,
        });
      },
      { ttlMs: APPROVAL_DECISION_TTL_MS },
    );
  }

  private async matchesApprovedChatToolBatch(
    request: ToolInvokeRequest,
    approvalId: string,
    searchResult?: Record<string, unknown>,
  ): Promise<boolean> {
    const pending = await this.storage.pendingApprovalActions.findFreshPending(approvalId, DEFAULT_APPROVAL_TTL_MS);
    if (pending?.actionType !== "tool.invoke" || pending.resolutionStatus !== "pending") return false;
    const parent = asToolInvokeRequest(pending.request);
    const approval = await this.storage.approvals.get(approvalId);
    const steps = readChatToolBatch(parent.args.steps);
    if (
      approval.kind !== CHAT_TOOL_BATCH ||
      approval.status !== "approved" ||
      parent.toolName !== CHAT_TOOL_BATCH ||
      !steps ||
      !isDeepStrictEqual(approval.payload.steps, steps) ||
      approval.linkage?.turnId !== request.turnId ||
      approval.linkage?.runId !== request.runId ||
      approval.linkage?.workspaceId !== request.workspaceId ||
      approval.linkage?.sessionId !== request.sessionId ||
      parent.turnId !== request.turnId ||
      parent.runId !== request.runId ||
      parent.taskId !== request.taskId ||
      parent.surface !== "chat" ||
      request.surface !== "chat" ||
      request.externalRuntime ||
      request.dryRun ||
      parent.workspaceId !== request.workspaceId ||
      parent.sessionId !== request.sessionId ||
      parent.policyContext?.authActorId !== request.policyContext?.authActorId ||
      parent.policyContext?.authActorSource !== request.policyContext?.authActorSource ||
      parent.permissionProfileId !== request.permissionProfileId ||
      parent.agentId !== request.agentId ||
      parent.localOperatorOverrideId !== request.localOperatorOverrideId ||
      !isDeepStrictEqual(parent.sourceAttribution ?? [], request.sourceAttribution ?? []) ||
      !isDeepStrictEqual(parent.authContext ?? {}, request.authContext ?? {}) ||
      parent.citadelId !== request.citadelId
    )
      return false;
    return steps.some((step, index) => {
      if (request.toolRunId !== `${parent.toolRunId}:step:${index}` || request.toolName !== step.toolName) return false;
      if (step.args.fromAmazonSearch !== true)
        return canonicalJsonString(request.args) === canonicalJsonString(step.args);
      const selected = selectAmazonSearchListing(searchResult, amazonToolBatchRelevanceQuery(steps));
      const { fromAmazonSearch: _marker, ...approvedArgs } = step.args;
      return Boolean(
        selected && canonicalJsonString(request.args) === canonicalJsonString({ ...approvedArgs, url: selected }),
      );
    });
  }

  public async executeApprovedAction(
    approvalId: string,
    signal?: AbortSignal,
    options?: {
      deferResolution?: boolean;
      externalRuntimeReplay?: boolean;
      beforeExecute?: ToolPolicyInvokeOptions["beforeExecute"];
      externalSideEffect?: ToolPolicyInvokeOptions["externalSideEffect"];
      mcpToolBinding?: McpToolPolicyBinding;
      meshToolBinding?: MeshToolPolicyBinding;
      ownDelivery?: OwnDeliveryMarker;
    },
  ): Promise<ToolInvokeResult | undefined> {
    const pending = await this.storage.pendingApprovalActions.find(approvalId);
    if (!pending || pending.resolutionStatus !== "pending") {
      return undefined;
    }

    if (pending.actionType !== "tool.invoke") {
      if (options?.deferResolution !== true) {
        await this.storage.pendingApprovalActions.markResolved(approvalId, "failed", {
          error: `unsupported pending action type ${pending.actionType}`,
        });
      }
      return undefined;
    }

    assertNoRawRemoteApprovalBearer(pending.request);
    const request = asToolInvokeRequest(pending.request);
    const approvedRequest: ToolInvokeRequest = {
      ...request,
      signal,
      consentContext: {
        ...(request.consentContext ?? {}),
        source: request.consentContext?.source ?? "ui",
        reason: `approval:${approvalId}`,
      },
    };
    if (request.toolName === "project.files.delete" && options?.externalRuntimeReplay !== true) {
      const recovered = await this.runtimeHooks.resolveExecutionRestriction?.(approvedRequest, "replay", approvalId);
      if (recovered?.kind === "recovered_managed_delete") {
        return this.finishRecoveredManagedDeletion(approvalId, recovered, options?.deferResolution);
      }
    }
    if (isManagedProjectFileTool(request.toolName) && request.toolName !== "project.files.delete") {
      return this.blockRestrictedExecution(
        request,
        "Managed file access requiring a separate approval is unavailable.",
      );
    }
    if (!(await hasVerifiedApprovalBypass(approvedRequest, this.storage))) {
      const reason = "pending approval action is expired, resolved, or no longer matches the stored request";
      if (options?.deferResolution !== true) {
        await this.storage.runImmediateTransaction(async () => {
          await this.storage.pendingApprovalActions.markResolved(approvalId, "failed", { reason });
          await this.storage.approvalEvents.append({
            approvalId,
            eventType: "approved_action_executed",
            actorId: "system",
            payload: { outcome: "blocked", reason },
          });
        });
      }
      return undefined;
    }
    const executionRequest: ToolInvokeRequest =
      options?.externalRuntimeReplay === true
        ? {
            ...approvedRequest,
            dryRun: undefined,
            externalRuntime: true,
          }
        : approvedRequest;
    const auditEventId = randomUUID();
    const startedAt = new Date().toISOString();
    const identity = this.resolveInvocationPolicy(executionRequest, options);
    if (identity.binding && executionRequest.externalRuntime !== true) {
      throw new ToolExecutionPreconditionError("Mapped remote tools require the external runtime owner");
    }
    const approvedCapabilityPolicy = identity.capabilityPolicy;
    const internalCall = buildInternalToolCall(executionRequest, approvedCapabilityPolicy, startedAt);
    const restriction = await this.runtimeHooks.resolveExecutionRestriction?.(executionRequest, "replay", approvalId);
    if (restriction?.kind === "already_claimed") return undefined;
    if (restriction?.kind === "recovered_managed_delete") {
      return this.finishRecoveredManagedDeletion(approvalId, restriction, options?.deferResolution);
    }
    const evaluation = await this.evaluateInvocationAccess(
      executionRequest,
      { ...options, ownDelivery: await this.resolveApprovedOwnDelivery(approvalId, request.toolName, options) },
      true,
      undefined,
      restriction?.kind !== "execute_exact_file_mutation" &&
        restriction?.kind !== "execute_managed_file" &&
        restriction?.kind !== "block",
    );

    if (!evaluation.allowed || restriction?.kind === "block") {
      const reason = `blocked: ${evaluation.allowed ? restriction?.reason : evaluation.policyReason}`;
      await this.recordBlocked(
        auditEventId,
        executionRequest,
        reason,
        {
          reasonCodes: evaluation.reasonCodes,
          riskLevel: evaluation.riskLevel,
          matchedGrantId: evaluation.matchedGrantId,
          permissionProfileId: evaluation.permissionProfileId,
          localOperatorOverrideId: evaluation.localOperatorOverrideId,
          approvalMode: evaluation.approvalMode,
          approvalId,
        },
        {
          ...(options?.deferResolution !== true
            ? {
                commitAlongsideBlock: async () => {
                  await this.storage.pendingApprovalActions.markResolved(approvalId, "failed", { reason });
                  await this.storage.approvalEvents.append({
                    approvalId,
                    eventType: "approved_action_executed",
                    actorId: "system",
                    payload: { outcome: "blocked", reason, auditEventId },
                  });
                },
              }
            : {}),
          tolerateAuditDeliveryFailure: true,
        },
      );
      const completedAt = new Date().toISOString();
      return {
        outcome: "blocked",
        policyReason: reason,
        auditEventId,
        internalCall,
        internalResult: buildInternalToolResult({
          toolName: executionRequest.toolName,
          outcome: "blocked",
          errorKind: "policy_block",
          completedAt,
        }),
        audit: buildToolAuditRecord({
          auditEventId,
          request: executionRequest,
          outcome: "blocked",
          policyReason: reason,
          startedAt,
          completedAt,
          approvalId,
          matchedGrantId: evaluation.matchedGrantId,
          reasonCodes: evaluation.reasonCodes,
          permissionProfileId: evaluation.permissionProfileId,
          localOperatorOverrideId: evaluation.localOperatorOverrideId,
          approvalMode: evaluation.approvalMode,
          errorKind: "policy_block",
        }),
      };
    }

    // A reclaimed effect cannot distinguish a crash before dispatch from a lost response.
    // Managed mutations have their own recovery protocol and must keep using it.
    if (
      !executionRequest.dryRun &&
      !isManagedProjectFileTool(request.toolName) &&
      restriction?.kind !== "execute_exact_file_mutation" &&
      restriction?.kind !== "execute_managed_file"
    ) {
      const claimed = await this.storage.runImmediateTransaction(async () => {
        await this.storage.approvals.lockApprovedForUpdate(approvalId);
        const current = await this.storage.pendingApprovalActions.find(approvalId);
        if (current?.resolutionStatus !== "pending") return false;
        const events = await this.storage.approvalEvents.listByApprovalId(approvalId);
        if (events.some((event) => event.eventType === "approved_action_started")) return false;
        await this.storage.approvalEvents.append({
          approvalId,
          eventType: "approved_action_started",
          actorId: "system",
          payload: { auditEventId, toolName: request.toolName },
        });
        return true;
      });
      if (!claimed) {
        return this.blockRestrictedExecution(
          request,
          "This approval may already have run. Check the result before requesting another action.",
        );
      }
    }

    let result: ToolInvokeResult;
    try {
      result = await this.executeAllowedRequest(
        executionRequest,
        auditEventId,
        restriction?.kind === "execute_exact_file_mutation"
          ? `allowed_via_approval:${approvalId}; ${restriction.reason}`
          : `allowed_via_approval:${approvalId}`,
        restriction?.kind === "execute_exact_file_mutation" || restriction?.kind === "execute_managed_file"
          ? undefined
          : evaluation.grantToConsume,
        startedAt,
        evaluation.matchedGrantId,
        approvalId,
        evaluation,
        internalCall,
        { beforeExecute: options?.beforeExecute, externalSideEffect: options?.externalSideEffect },
      );
    } catch (error) {
      if (error instanceof ToolExecutionAlreadyClaimedError) return undefined;
      throw error;
    }

    if (options?.deferResolution !== true) {
      await this.storage.pendingApprovalActions.markResolved(
        approvalId,
        result.outcome === "executed" ? "executed" : "failed",
        {
          outcome: result.outcome,
          policyReason: result.policyReason,
          auditEventId,
          result: result.result,
        },
      );

      await this.storage.approvalEvents.append({
        approvalId,
        eventType: "approved_action_executed",
        actorId: "system",
        payload: {
          toolName: approvedRequest.toolName,
          outcome: result.outcome,
          policyReason: result.policyReason,
          auditEventId,
        },
      });
    }

    return result;
  }

  /**
   * A create tool never replaces a file, so approving one would only end the turn. Saying so first lets the model use
   * another name. A target outside the trusted folders still asks: the answer would reveal what exists there.
   */
  private async blockExistingArtifactFile(
    request: ToolInvokeRequest,
    evaluation: Pick<AccessEvaluation, "outsideRootWrite">,
  ): Promise<ToolInvokeResult | undefined> {
    if (evaluation.outsideRootWrite || !isArtifactToolName(request.toolName)) return undefined;
    const target = extractWritePathCandidates(request)[0]?.path;
    // An unreadable path is left to the executor, which reports it.
    const existing = target
      ? await describeExistingArtifactFile(request.toolName, target).catch(() => undefined)
      : undefined;
    if (!existing) return undefined;
    const auditEventId = randomUUID();
    const policyReason = `execution error: ${existing}`;
    await this.recordBlocked(auditEventId, request, policyReason, { error: existing });
    return { outcome: "blocked", policyReason, auditEventId };
  }

  public async blockRestrictedExecution(request: ToolInvokeRequest, reason: string): Promise<ToolInvokeResult> {
    const auditEventId = randomUUID();
    const policyReason = `blocked: ${reason}`;
    await this.recordBlocked(auditEventId, withoutEngineOwnedApproval(request), policyReason, {
      reasonCodes: ["chat_auto_execution_boundary"],
    });
    return { outcome: "blocked", policyReason, auditEventId };
  }

  private async finishRecoveredManagedDeletion(
    approvalId: string,
    recovered: Extract<ToolExecutionRestriction, { kind: "recovered_managed_delete" }>,
    deferResolution?: boolean,
  ): Promise<ToolInvokeResult> {
    const result = {
      outcome: "executed" as const,
      policyReason: recovered.reason,
      auditEventId: randomUUID(),
      result: recovered.result,
    };
    if (deferResolution !== true) {
      await this.storage.pendingApprovalActions.markResolved(approvalId, "executed", result);
    }
    return result;
  }

  /**
   * The approval runtime runs an approved action knowing only its id. A caller's own marker still counts; otherwise
   * the marker is re-minted only from the own fact this engine recorded when it registered the approval. Read only
   * while a group is off, the one check a marker skips.
   */
  private async resolveApprovedOwnDelivery(
    approvalId: string,
    toolName: string,
    options: { ownDelivery?: OwnDeliveryMarker } | undefined,
  ): Promise<OwnDeliveryMarker | undefined> {
    if (isOwnDeliveryMarker(options?.ownDelivery)) {
      return options.ownDelivery;
    }
    if (this.listSwitchedOffToolNames().size === 0) {
      return undefined;
    }
    return mintOwnDeliveryFromRegistration(await this.storage.approvalEvents.listByApprovalId(approvalId), toolName);
  }

  private resolveInvocationPolicy(request: ToolAccessEvaluateRequest, options: ToolPolicyEvaluateOptions = {}) {
    if (options.mcpToolBinding && options.meshToolBinding) {
      throw new ToolExecutionPreconditionError("Remote policy mappings are mutually exclusive");
    }
    const mcpBinding = readMcpToolPolicyBinding(options.mcpToolBinding, request.toolName);
    const meshBinding = readMeshToolPolicyBinding(options.meshToolBinding, request.toolName);
    const binding = mcpBinding ?? meshBinding;
    const mappedTarget = binding ?? readMcpPolicyTargetFromWrapper(request);
    if (mappedTarget && this.registry.get(mappedTarget.canonicalName)) {
      throw new ToolExecutionPreconditionError("Remote policy mapping collides with a registered tool");
    }
    if (meshBinding && this.registry.get(meshBinding.policyToolName)) {
      throw new ToolExecutionPreconditionError("Mesh policy template collides with a registered tool");
    }
    // Relief applies only to the exact MCP target it was minted for, named or through the wrapper.
    const mcpApprovalRelief = readMcpApprovalRelief(
      options.mcpApprovalRelief,
      meshBinding ? undefined : mappedTarget?.canonicalName,
    );
    const policyToolName = mappedTarget?.policyToolName ?? request.toolName;
    const toolDef = meshBinding ? MESH_TOOL_POLICY_DEFINITION : this.registry.get(policyToolName);
    const accountingToolName = mappedTarget?.canonicalName ?? request.toolName;
    const rawMcpArguments = request.args?.arguments;
    const mcpArguments =
      rawMcpArguments && typeof rawMcpArguments === "object" && !Array.isArray(rawMcpArguments)
        ? (rawMcpArguments as Record<string, unknown>)
        : {};
    const evaluationRequest: ToolAccessEvaluateRequest = mappedTarget
      ? {
          ...request,
          toolName: accountingToolName,
          args: request.toolName === "mcp.invoke" ? mcpArguments : request.args,
        }
      : request;
    return {
      binding,
      mappedTarget,
      toolDef,
      accountingToolName,
      evaluationRequest,
      mcpApprovalRelief,
      capabilityPolicy: deriveToolCapabilityPolicy(policyToolName, toolDef),
    };
  }

  private async evaluateAccessInternal(
    input: ToolAccessEvaluateRequest,
    options: ToolPolicyEvaluateOptions = {},
    reservation?: ExecutionGrantReservation,
    nativeInstallation = false,
    managedFile = false,
    promptGrantReads?: Map<string, Promise<ToolGrantRecord[]>>,
  ): Promise<AccessEvaluation> {
    const {
      mappedTarget,
      binding,
      toolDef,
      capabilityPolicy,
      evaluationRequest: request,
      mcpApprovalRelief,
    } = nativeInstallation
      ? {
          mappedTarget: undefined,
          binding: undefined,
          toolDef: NATIVE_INSTALLATION_POLICY,
          capabilityPolicy: deriveToolCapabilityPolicy(NATIVE_INSTALLATION_POLICY.name, NATIVE_INSTALLATION_POLICY),
          evaluationRequest: input,
          mcpApprovalRelief: false,
        }
      : this.resolveInvocationPolicy(input, options);
    const toolNames = mappedTarget ? [request.toolName, mappedTarget.policyToolName] : [request.toolName];
    const riskLevel = toolDef?.riskLevel ?? "caution";
    const shellRisk = this.evaluateShellRisk(request);
    const argumentRisk = this.evaluateArgumentRisk(request);
    const config = this.policyConfig();
    const fixtureAllowed =
      binding?.policyToolName === "mcp.invoke" &&
      mappedTarget?.policyToolName === "mcp.invoke" &&
      config.tools.deny.includes("mcp.invoke") &&
      (await this.runtimeHooks.matchesLocalMcpFixture?.(request, mappedTarget.serverId)) === true;
    const ownerShellAllowed =
      !mappedTarget &&
      isShellCommandTool(request.toolName) &&
      config.tools.deny.includes(request.toolName) &&
      (await this.runtimeHooks.allowsOwnerChatShell?.(request)) === true;
    const ownerOutputReader =
      !mappedTarget &&
      request.toolName === BACKGROUND_OUTPUT_TOOL_NAME &&
      (await this.runtimeHooks.allowsOwnerChatShell?.(request)) === true;
    const goalCheckAllowed = !mappedTarget && goalCheckCovers(options.goalCheck, request);
    const liftedDeny = fixtureAllowed
      ? "mcp.invoke"
      : ownerShellAllowed || goalCheckAllowed
        ? request.toolName
        : undefined;
    // The temporary rule replaces only the global blanket rule for this
    // bound request. Normal deny matching still applies to every other rule.
    const policy = resolveEffectivePolicy(
      liftedDeny
        ? { ...config, tools: { ...config.tools, deny: config.tools.deny.filter((name) => name !== liftedDeny) } }
        : config,
      request.agentId,
      request.policyContext?.permissionProfile,
      request.policyContext?.localOperatorOverride,
    );
    const localOperatorOverrideAuditId = policy.localOperatorOverrideId;
    const withPolicy = (evaluation: AccessEvaluation): AccessEvaluation => ({
      ...evaluation,
      permissionProfileId: policy.permissionProfileId,
      localOperatorOverrideId: localOperatorOverrideAuditId,
      approvalMode: policy.approvalMode,
    });
    if (toolNames.some((name) => matchesAnyToolPattern(policy.denySet, name))) {
      return withPolicy(deny(riskLevel, "policy_deny", "tool denied by policy"));
    }

    // A switched-off group is deny-wins like tools.deny: tools.allow, allow grants and a local operator
    // override cannot lift it. It sits after the deny gate so a tool that is also denied reports policy_deny,
    // the remedy switching the group on would not fix. Core, MCP and mesh names are never in the map.
    // The switch stops the AI only: a Gateway-minted own-delivery marker skips this one check and nothing else.
    // The reason can reach the operator (a failed channel delivery, a Chat tool run), so it names the group's label.
    // A group only a plugin holds off names that plugin, so the operator isn't told it was their own switch, and adds
    // `plugin_tool_group_hold`, so a reader that keeps only the codes can say so too. While the holds can't be read,
    // every switchable group is off (fail closed) with `plugin_tool_group_holds_unavailable`.
    for (const name of isOwnDeliveryMarker(options.ownDelivery) ? [] : toolNames) {
      if (policy.switchedOffTools?.has(name)) {
        return withPolicy(this.switchedOffDenial(name, request.toolName, riskLevel));
      }
    }

    if (!toolDef) {
      return withPolicy(deny(riskLevel, "unknown_tool", `unknown tool ${request.toolName}`));
    }

    // An active permission profile is a capability ceiling, not another
    // additive allow source. Global/agent/profile allows, scoped grants, and a
    // local operator override may change posture only for tools already inside
    // this surface; none may widen it. Global deny remains the earlier,
    // absolute deny-wins gate. Requests without a permission profile rely on
    // explicit global/agent allows rather than retired named presets.
    const requestedPermissionProfile = request.policyContext?.permissionProfile;
    if (requestedPermissionProfile && requestedPermissionProfile.status !== "active") {
      // A non-active (archived) profile is neither a ceiling nor a source of
      // posture; fail closed instead of silently dropping the ceiling.
      return withPolicy(deny(riskLevel, "permission_profile_upper_bound", "permission profile is not active"));
    }
    const activePermissionProfile = requestedPermissionProfile;
    if (
      activePermissionProfile &&
      !toolNames.some((name) => matchesAnyToolPattern(new Set(activePermissionProfile.toolPatterns), name))
    ) {
      return withPolicy(deny(riskLevel, "permission_profile_upper_bound", "tool not available in resolved policy"));
    }

    // The agent's own limits sit under the profile ceiling and work the same way: they remove tools or force a
    // question, and no allow, grant, override or approved run below can lift them.
    const agentCeiling = evaluateAgentCeiling(
      request.policyContext?.agentCeiling,
      toolNames,
      request.policyContext?.memoryOwnerAgentId,
    );
    if (agentCeiling.denied) {
      return withPolicy(deny(riskLevel, agentCeiling.denied.code, agentCeiling.denied.reason));
    }

    // Effective Citadel scope. Gateway runtime paths resolve the parent Citadel
    // from the workspace and pass it on the request, so Wards always enforce on
    // the correct scope. Requests without a citadelId are unscoped (global) and
    // simply skip Ward evaluation.
    const effectiveCitadelId = request.citadelId;

    // Citadel Wards (deny-wins) gate the request before grants.
    const rawWardEffect = effectiveCitadelId
      ? await this.evaluateCitadelWards(effectiveCitadelId, toolNames)
      : undefined;
    // The matched effect surfaced to callers: `evaluateWards` returns "allow" on
    // no-match, so collapse both "allow" and absence to `undefined`. Set ONLY when
    // a Ward actually matched with a non-allow effect. Threaded onto every post-ward
    // return via `withWard` so downstream execution can enforce the effects the
    // engine does not itself gate (require_dry_run / route_local / redact).
    const matchedWardEffect: WardEffect | undefined =
      rawWardEffect && rawWardEffect !== "allow" ? rawWardEffect : undefined;
    const withWard = (evaluation: AccessEvaluation): AccessEvaluation => ({
      ...evaluation,
      wardEffect: matchedWardEffect,
    });
    if (rawWardEffect === "deny") {
      return withWard(
        withPolicy(deny(riskLevel, "citadel_ward_deny", `tool ${request.toolName} denied by a Citadel Ward`)),
      );
    }
    const wardRequiresApproval = rawWardEffect === "require_approval";

    const selectedGrant = await this.resolveGrantDecision(
      request,
      toolDef,
      mappedTarget?.policyToolName,
      reservation,
      promptGrantReads,
    );
    // Installation is infrastructure provisioning: ordinary allow grants cannot
    // widen its effective policy. Scoped deny grants remain authoritative.
    const grantDecision = nativeInstallation && selectedGrant?.decision === "allow" ? undefined : selectedGrant;
    if (grantDecision?.decision === "deny") {
      return withWard({
        allowed: false,
        reasonCodes: ["grant_deny"],
        requiresApproval: false,
        matchedGrantId: grantDecision.grant.grantId,
        riskLevel,
        policyReason: "tool denied by scoped grant",
        permissionProfileId: policy.permissionProfileId,
        localOperatorOverrideId: localOperatorOverrideAuditId,
        approvalMode: policy.approvalMode,
      });
    }

    const officialSearchRequest = isOfficialSearchRequest(request);
    const allowGrants =
      grantDecision?.decision === "allow" && (!officialSearchRequest || !grantDecision.constraintsError)
        ? (grantDecision.allowGrants ?? [grantDecision.grant])
        : undefined;

    const outsideRootWrite = await this.evaluateOutsideRootWritesFor(request, allowGrants);
    const structuralError = await this.validateStructuralSafety(request, policy, allowGrants, outsideRootWrite);
    if (structuralError) {
      return withWard(withPolicy(deny(riskLevel, "structural_safety_block", structuralError)));
    }

    if (isUntrustedToolEscalation(resolveToolTrustLevel(request), capabilityPolicy)) {
      return withWard(
        withPolicy(
          deny(
            riskLevel,
            "untrusted_source_privileged_tool_block",
            `tool ${request.toolName} is blocked because untrusted external content cannot escalate into privileged execution`,
          ),
        ),
      );
    }

    if (grantDecision?.decision === "allow" && grantDecision.constraintsError && !officialSearchRequest) {
      return withWard({
        allowed: false,
        reasonCodes: ["grant_constraints_block"],
        requiresApproval: false,
        matchedGrantId: grantDecision.grant.grantId,
        riskLevel,
        policyReason: grantDecision.constraintsError,
        permissionProfileId: policy.permissionProfileId,
        localOperatorOverrideId: localOperatorOverrideAuditId,
        approvalMode: policy.approvalMode,
      });
    }

    const inProfile = toolNames.some((name) => matchesAnyToolPattern(policy.effectiveTools, name));
    const hasAllowGrant = grantDecision?.decision === "allow" && !grantDecision.constraintsError;
    if (
      !inProfile &&
      (!hasAllowGrant || grantDecision?.grant.constraints?.googleRead) &&
      !liftedDeny &&
      !ownerOutputReader
    ) {
      return withWard(withPolicy(deny(riskLevel, "policy_disallow", "tool not available in resolved policy")));
    }

    // A remote A2A peer (lowest-trust inbound actor) never rides the local
    // operator's blanket bypass mode or a connector's approval setting.
    const isRemoteA2APeer = request.policyContext?.authActorSource === "a2a_peer";
    // The Gateway's relief is the connector's own setting for this one call: it
    // replaces the approval-mode asks (approve_all, the tool-level ask, and the
    // approve_risky danger-tier ask). Wards, deny rules, the profile ceiling,
    // risky shell/arguments, outside-root access, nuclear risk, official-search
    // consent and the first-mutation check below all still apply.
    const mcpApprovalReliefApplied = mcpApprovalRelief && !isRemoteA2APeer;
    // Looking up which tools exist reads only GoatCitadel's own tool catalog: no user data, no side effects, and it
    // grants nothing (the tool found still asks when called). With deferred tool loading the model must look tools up
    // first, so under approve_all every task would open with approvals for reading the menu. Only the approval-mode
    // ask is skipped; wards, deny rules and the profile ceiling still apply, and a remote A2A peer still asks.
    const catalogLookupApplied = CATALOG_LOOKUP_TOOL_NAMES.has(request.toolName) && !isRemoteA2APeer;
    let requiresApproval =
      wardRequiresApproval ||
      (!hasAllowGrant &&
        !mcpApprovalReliefApplied &&
        !catalogLookupApplied &&
        !managedFile &&
        (policy.approvalMode === "approve_all" || Boolean(toolDef?.requiresApproval)));
    const outsideRootsReadRequiresApproval = await this.requiresApprovalForOutsideRootsRead(
      request,
      policy,
      allowGrants,
    );

    // Only the exact command the operator chose to remember may run without asking.
    const rememberedShellGrant = isShellCommandTool(request.toolName)
      ? allowGrants?.find(isRememberedGrant)
      : undefined;
    if (
      riskLevel === "danger" &&
      grantDecision?.decision === "allow" &&
      !rememberedShellGrant &&
      isMutationTool(toolDef) &&
      (await this.isFirstMutationInScope(
        request,
        (await this.resolveEffectiveAllowGrant(request, policy, grantDecision.grant, allowGrants)) ??
          grantDecision.grant,
        mappedTarget?.policyToolName,
      ))
    ) {
      requiresApproval = true;
    }

    if (riskLevel === "nuclear") {
      requiresApproval = true;
    }
    if (shellRisk?.risky) {
      requiresApproval = true;
    }
    if (argumentRisk?.risky) {
      requiresApproval = true;
    }
    if (outsideRootsReadRequiresApproval) {
      requiresApproval = true;
    }
    // Writing outside every write root needs the operator; neither bypass mode,
    // a pre-approved Code Mode run, nor an unconstrained allow grant clears it.
    const outsideRootWriteRequiresApproval = outsideRootWrite.status === "requires_approval";
    if (outsideRootWriteRequiresApproval) {
      requiresApproval = true;
    }
    if (
      policy.approvalMode === "approve_risky" &&
      riskLevel !== "safe" &&
      !managedFile &&
      !hasAllowGrant &&
      !mcpApprovalReliefApplied
    ) {
      requiresApproval = true;
    }
    const codeModeRunPreapproved = Boolean(request.policyContext?.approvedCodeModeRunId);
    if (
      (codeModeRunPreapproved || goalCheckAllowed) &&
      !wardRequiresApproval &&
      riskLevel !== "nuclear" &&
      !shellRisk?.risky &&
      !argumentRisk?.risky &&
      !outsideRootsReadRequiresApproval &&
      !outsideRootWriteRequiresApproval
    ) {
      requiresApproval = false;
    }
    // A remote A2A peer must not ride the local operator's blanket bypass mode
    // to auto-execute risky/danger tools. Approval (or an explicit scoped
    // allow-grant, handled above) is still required.
    if (
      policy.approvalMode === "bypass" &&
      !wardRequiresApproval &&
      !isRemoteA2APeer &&
      riskLevel !== "nuclear" &&
      !shellRisk?.risky &&
      !argumentRisk?.risky &&
      !outsideRootsReadRequiresApproval &&
      !outsideRootWriteRequiresApproval
    ) {
      requiresApproval = false;
    }

    const officialSearchConsentGrant = officialSearchRequest
      ? this.resolveOfficialSearchConsentGrant(request, allowGrants)
      : undefined;
    const officialSearchConsentRequired = officialSearchRequest && !officialSearchConsentGrant;
    if (officialSearchConsentRequired) {
      requiresApproval = true;
    }
    // Code Mode always needs an explicit operator decision: no grant, MCP relief, profile or bypass mode clears it.
    const codeModeRequestRequiresApproval = request.toolName === CODE_MODE_REQUEST_TOOL_NAME;
    const nativeGoogleReviewRequired =
      Boolean(nativeGoogleAction(request.toolName)) ||
      ["gmail.send", "calendar.create_event", "calendar.respond_event"].includes(request.toolName);
    // Bypass mode, an ordinary allow grant or an approved Code Mode run never clears the ask for these commands.
    const ownerShellRequiresApproval =
      ownerShellAllowed && isShellCommandTool(request.toolName) && !rememberedShellGrant;
    // Notes are private, and a note can carry instructions into later chats. So another agent asks for every use, and
    // adding asks each time once this chat has read text from elsewhere, whatever mode or grant is on.
    const obsidianReviewReason = !isObsidianTool(request.toolName)
      ? undefined
      : isRemoteA2APeer
        ? {
            code: "obsidian_remote_agent_requires_approval",
            text: "another agent needs your approval to use your notes",
          }
        : request.toolName === "obsidian.append" && isUntrustedToolSource(resolveToolTrustLevel(request))
          ? {
              code: "obsidian_append_requires_approval",
              text: "adding to a note needs your approval after reading text from elsewhere",
            }
          : undefined;
    if (
      codeModeRequestRequiresApproval ||
      fixtureAllowed ||
      nativeGoogleReviewRequired ||
      ownerShellRequiresApproval ||
      obsidianReviewReason ||
      agentCeiling.asks
    ) {
      requiresApproval = true;
    }
    const scheduledGoogleRead =
      isGoogleWorkspaceReadTool(request.toolName) &&
      (policy.permissionProfileId === SCHEDULED_TURN_PERMISSION_PROFILE_ID ||
        policy.permissionProfileId?.startsWith("scheduled-intersection:") === true);
    const monitoringGrant = scheduledGoogleRead
      ? allowGrants?.find((grant) => grant.constraints?.googleRead)
      : undefined;
    if (scheduledGoogleRead && !monitoringGrant) requiresApproval = true;

    const accessReason = this.buildAccessReason({
      policy,
      localOperatorOverrideAuditId,
      codeModeRunPreapproved,
      wardRequiresApproval,
      matchedWardEffect,
      riskLevel,
      hasAllowGrant,
      requiresApproval,
      shellRisk,
      argumentRisk,
      outsideRootsReadRequiresApproval,
      mcpApprovalReliefApplied,
      catalogLookupApplied,
    });
    if (officialSearchConsentRequired) {
      accessReason.reasonCodes.push("official_search_provider_consent_required");
      accessReason.policyReason = "official search provider consent is required";
    }
    if (codeModeRequestRequiresApproval) {
      accessReason.reasonCodes.push("code_mode_request_requires_approval");
      accessReason.policyReason = "running code needs the operator's approval";
    }
    if (ownerShellRequiresApproval) {
      accessReason.reasonCodes.push("owner_chat_shell_requires_approval");
      accessReason.policyReason = "running a shell command needs the operator's approval";
    }
    if (obsidianReviewReason) {
      accessReason.reasonCodes.push(obsidianReviewReason.code);
      accessReason.policyReason = obsidianReviewReason.text;
    }
    if (agentCeiling.asks) {
      accessReason.reasonCodes.push(AGENT_CEILING_ASK_REASON);
      accessReason.policyReason = "this agent always asks before using this tool";
    }
    if (goalCheckAllowed) {
      accessReason.reasonCodes.push("goal_check_command");
      if (!requiresApproval) accessReason.policyReason = "allowed when the operator started this goal";
    }
    if (scheduledGoogleRead && !monitoringGrant) {
      accessReason.reasonCodes.push("scheduled_google_read_requires_approval");
      accessReason.policyReason = "Scheduled Google reads need an approval or an active allowance for this Chat.";
    }
    if (outsideRootWriteRequiresApproval) {
      accessReason.reasonCodes.push("outside_root_write_requires_approval");
      accessReason.policyReason = "writing outside the write roots requires approval";
    } else if (outsideRootWrite.status === "admitted") {
      accessReason.reasonCodes.push(
        outsideRootWrite.source === "grant" ? "outside_root_write_grant" : "outside_root_write_approved_once",
      );
    }

    // A silent heartbeat has no operator waiting on an approval lifecycle. If
    // policy drift (for example a new Ward), argument classification, risk, or
    // filesystem posture would ordinarily escalate one of its exact read-only
    // tools, fail closed instead of creating an approval that can park forever.
    // Match the complete built-in record as well as its resolved id so a custom
    // profile that merely reuses the id cannot inherit this special posture.
    if (requiresApproval && isExactBuiltInHeartbeatProfile(request)) {
      return withWard({
        allowed: false,
        reasonCodes: [...new Set([...accessReason.reasonCodes, "heartbeat_interactive_approval_forbidden"])],
        requiresApproval: false,
        riskLevel,
        policyReason: "silent heartbeat tool escalation is blocked because interactive approval is unavailable",
        permissionProfileId: policy.permissionProfileId,
        localOperatorOverrideId: localOperatorOverrideAuditId,
        approvalMode: policy.approvalMode,
      });
    }

    if (requiresApproval && agentCeiling.refusesApprovals) {
      return withWard({
        allowed: false,
        reasonCodes: [...new Set([...accessReason.reasonCodes, AGENT_CEILING_NO_APPROVALS_REASON])],
        requiresApproval: false,
        riskLevel,
        policyReason: "this needs an approval, and this run refuses anything that does",
        permissionProfileId: policy.permissionProfileId,
        localOperatorOverrideId: localOperatorOverrideAuditId,
        approvalMode: policy.approvalMode,
      });
    }

    const effectiveAllowGrant =
      monitoringGrant ??
      rememberedShellGrant ??
      (officialSearchRequest
        ? officialSearchConsentGrant
        : outsideRootWrite.status === "admitted" && outsideRootWrite.grant
          ? outsideRootWrite.grant
          : grantDecision?.decision === "allow"
            ? ((await this.resolveEffectiveAllowGrant(request, policy, grantDecision.grant, allowGrants)) ??
              grantDecision.grant)
            : undefined);

    return withWard({
      allowed: true,
      reasonCodes: accessReason.reasonCodes,
      requiresApproval,
      matchedGrantId: effectiveAllowGrant?.grantId,
      matchedGrantAllowedHosts: effectiveAllowGrant ? getAllowedGrantHosts(effectiveAllowGrant.constraints) : undefined,
      riskLevel,
      policyReason: accessReason.policyReason,
      grantToConsume: effectiveAllowGrant?.grantId,
      permissionProfileId: policy.permissionProfileId,
      localOperatorOverrideId: localOperatorOverrideAuditId,
      approvalMode: policy.approvalMode,
      ...(outsideRootWrite.status === "requires_approval" ? { outsideRootWrite: outsideRootWrite.details } : {}),
      standingSearchPermission:
        !requiresApproval &&
        officialSearchConsentGrant !== undefined &&
        officialSearchConsentGrant.grantType !== "one_time" &&
        officialSearchConsentGrant.usesRemaining === undefined &&
        officialSearchConsentGrant.constraints?.maxCallsPerHour === undefined,
    });
  }

  /**
   * Assemble the approval-escalation reason codes + human narrative from the already-computed
   * decision state. Pure projection (no decision logic) extracted from evaluateAccessInternal so
   * the "why" of the escalation axis is a named, auditable unit. Behavior-preserving.
   */
  private buildAccessReason(input: {
    policy: { permissionProfileId?: string; approvalMode: string };
    localOperatorOverrideAuditId: string | undefined;
    codeModeRunPreapproved: boolean;
    wardRequiresApproval: boolean;
    matchedWardEffect: WardEffect | undefined;
    riskLevel: AccessEvaluation["riskLevel"];
    hasAllowGrant: boolean;
    requiresApproval: boolean;
    shellRisk: { risky: true; matchedPattern: string } | undefined;
    argumentRisk: { risky: true; matchedPattern: string } | undefined;
    outsideRootsReadRequiresApproval: boolean;
    mcpApprovalReliefApplied: boolean;
    catalogLookupApplied: boolean;
  }): { reasonCodes: string[]; policyReason: string } {
    const {
      policy,
      localOperatorOverrideAuditId,
      codeModeRunPreapproved,
      wardRequiresApproval,
      matchedWardEffect,
      riskLevel,
      hasAllowGrant,
      requiresApproval,
      shellRisk,
      argumentRisk,
      outsideRootsReadRequiresApproval,
      mcpApprovalReliefApplied,
      catalogLookupApplied,
    } = input;
    const reasonCodes = ["allowed"];
    if (policy.permissionProfileId) {
      reasonCodes.push("permission_profile");
    }
    if (localOperatorOverrideAuditId) {
      reasonCodes.push("local_operator_override");
    }
    if (codeModeRunPreapproved) {
      reasonCodes.push("approved_code_mode_run");
    }
    if (wardRequiresApproval) {
      reasonCodes.push("citadel_ward_requires_approval");
    }
    // Audit the previously-silent Ward effects (require_dry_run / route_local /
    // redact) so a matched-but-dropped Ward leaves evidence in reason_codes. deny
    // and require_approval already emit their own codes upstream, so they are the
    // only WardEffects excluded here.
    if (
      matchedWardEffect === "require_dry_run" ||
      matchedWardEffect === "route_local" ||
      matchedWardEffect === "redact"
    ) {
      reasonCodes.push(`citadel_ward_${matchedWardEffect}`);
    }
    if (policy.approvalMode === "bypass") {
      reasonCodes.push("approval_bypass_mode");
      if (riskLevel === "nuclear") {
        reasonCodes.push("nuclear_risk_requires_approval");
      }
    } else if (mcpApprovalReliefApplied && !hasAllowGrant) {
      // The connector's setting replaced the approval mode's ask. Name it only when the call
      // ends up not asking, so an audit never credits relief for a call something else gated.
      if (!requiresApproval) {
        reasonCodes.push("mcp_approval_relief");
      }
    } else if (catalogLookupApplied && !hasAllowGrant) {
      if (!requiresApproval) reasonCodes.push("catalog_lookup_no_ask");
    } else if (policy.approvalMode === "approve_all" && !hasAllowGrant) {
      reasonCodes.push("approval_mode_all");
    } else if (riskLevel !== "safe" && !hasAllowGrant) {
      reasonCodes.push("approval_mode_risky");
    }
    let policyReason = "allowed";
    if (wardRequiresApproval) {
      policyReason = "approval required by Citadel Ward";
    } else if (policy.approvalMode === "bypass" && riskLevel === "nuclear") {
      policyReason = "nuclear-risk tools require approval even when normal approvals are bypassed";
    } else if (codeModeRunPreapproved && !requiresApproval) {
      policyReason = "allowed by approved Code Mode run";
    } else if (policy.approvalMode === "bypass") {
      policyReason = "allowed by bypass approval mode";
    } else if (requiresApproval) {
      policyReason = "approval required by approval mode";
    } else if (reasonCodes.includes("mcp_approval_relief")) {
      policyReason = "allowed by the MCP server's approval setting";
    }
    if (shellRisk?.risky) {
      reasonCodes.push("shell_risky_requires_approval");
      policyReason = `risky shell command matched policy pattern "${shellRisk.matchedPattern}"`;
    }
    if (argumentRisk?.risky) {
      reasonCodes.push("argument_risky_requires_approval");
      policyReason = `risky tool argument matched policy pattern "${argumentRisk.matchedPattern}"`;
    }
    if (outsideRootsReadRequiresApproval) {
      reasonCodes.push("outside_roots_read_requires_approval");
      policyReason = "file access outside trusted roots requires approval";
    }
    return { reasonCodes, policyReason };
  }

  private evaluateShellRisk(request: ToolAccessEvaluateRequest): { risky: true; matchedPattern: string } | undefined {
    // shell.exec_background spawns the same command as shell.exec, so it must
    // raise the same approval request instead of failing only at execution time.
    if (!isShellCommandTool(request.toolName)) {
      return undefined;
    }
    const command = typeof request.args?.command === "string" ? request.args.command : "";
    if (!command.trim()) {
      return undefined;
    }
    const risk = classifyShellRisk(command, this.config.sandbox.riskyShellPatterns);
    if (!risk.risky || !this.config.sandbox.requireApprovalForRiskyShell) {
      return undefined;
    }
    return {
      risky: true,
      matchedPattern: risk.matchedPattern ?? "unknown",
    };
  }

  private evaluateArgumentRisk(
    request: ToolAccessEvaluateRequest,
  ): { risky: true; matchedPattern: string; toolNamePattern?: string } | undefined {
    const patterns = this.config.sandbox.riskyArgumentPatterns;
    if (!patterns || patterns.length === 0) {
      return undefined;
    }
    const risk = classifyArgumentRisk(request.toolName, request.args, patterns);
    if (!risk.risky) {
      return undefined;
    }
    return {
      risky: true,
      matchedPattern: risk.matchedPattern ?? "unknown",
      toolNamePattern: risk.toolNamePattern,
    };
  }

  /**
   * Consult the Citadel's Wards (deny-wins) for an action. Returns undefined when the
   * citadel repo is unavailable (e.g. a minimal storage stub) so callers fall through
   * to the normal grant path. Architecture decision: the engine consults the
   * `citadel_wards` table directly (preserving the rich WardEffects) rather than
   * mirroring Wards into tool-grants (which would be lossy to allow/deny).
   */
  private async evaluateCitadelWards(citadelId: string, actions: readonly string[]): Promise<WardEffect | undefined> {
    const citadelRepo = this.storage.citadels as unknown as
      | { listWards?: (id: string) => Promise<CitadelWardRecord[]> }
      | undefined;
    if (!citadelRepo?.listWards) {
      return undefined;
    }
    return evaluateWardsForActions(await citadelRepo.listWards(citadelId), actions);
  }

  /** A command is remembered, and a remembered one used, only in the owner's own Chat turns with the setting on. */
  private async mayRememberShellCommand(request: ToolAccessEvaluateRequest): Promise<boolean> {
    return !isShellCommandTool(request.toolName) || (await this.runtimeHooks.allowsOwnerChatShell?.(request)) === true;
  }

  private async describeRememberFacts(request: ToolInvokeRequest, evaluation: AccessEvaluation) {
    if (!(await this.mayRememberShellCommand(request))) return undefined;
    const hosts = isOfficialSearchRequest(request)
      ? officialSearchHosts(request)
      : request.toolName === "browser.search"
        ? []
        : (await extractGrantHostCandidates(request, this.storage, this.runtimeHooks.resolveFirecrawlEndpoint?.()))
            .hosts;
    return buildApprovalRememberFacts(request, evaluation, {
      remoteHardened: this.runtimeHooks.isRemoteHardened?.() === true,
      readsOutsideRoots: this.readsOutsideRoots(request),
      hosts,
    });
  }

  /** True whatever the read access mode is: full-disk reads can run, but are never remembered. */
  private readsOutsideRoots(request: ToolAccessEvaluateRequest): boolean {
    const { sandbox } = this.config;
    return extractReadPathCandidates(request).some(
      (target) => !resolveReadPathAccess(target, toolReadableWriteRoots(sandbox), sandbox.readOnlyRoots).withinRoots,
    );
  }

  private async resolveGrantDecision(
    request: ToolAccessEvaluateRequest,
    toolDef?: ToolDefinition,
    policyToolName?: string,
    reservation?: ExecutionGrantReservation,
    promptGrantReads?: Map<string, Promise<ToolGrantRecord[]>>,
  ): Promise<GrantDecision | undefined> {
    const scoped = buildScopeCandidates(request);
    // Scope reads are independent. Resolve them concurrently, then flatten in the
    // original specific-to-broad order so allow-constraint precedence is unchanged.
    // Deny-wins remains order-independent and is applied only after every scope has
    // contributed its active grants.
    const grantsByScope = await Promise.all(
      scoped.map(async (candidate) => {
        const key = candidate.scope + ":" + candidate.scopeRef;
        let read = promptGrantReads?.get(key);
        if (!read) {
          read = this.storage.toolGrants.listActive(candidate.scope, candidate.scopeRef);
          promptGrantReads?.set(key, read);
        }
        return (await read).filter(
          (grant) =>
            grant.scope === candidate.scope &&
            grant.scopeRef === candidate.scopeRef &&
            (matchesToolPattern(grant.toolPattern, request.toolName) ||
              (policyToolName !== undefined && matchesToolPattern(grant.toolPattern, policyToolName))),
        );
      }),
    );
    const reservedGrant = reservation?.grant;
    if (reservedGrant) {
      const index = scoped.findIndex(
        (candidate) => candidate.scope === reservedGrant.scope && candidate.scopeRef === reservedGrant.scopeRef,
      );
      if (
        index >= 0 &&
        matchesToolPattern(reservedGrant.toolPattern, request.toolName) &&
        !grantsByScope[index]!.some((grant) => grant.grantId === reservedGrant.grantId)
      )
        grantsByScope[index]!.push(reservedGrant);
    }
    const matchingGrants = grantsByScope.flat();

    const denyGrant = matchingGrants.find((grant) => grant.decision === "deny");
    if (denyGrant) {
      return { decision: "deny", grant: denyGrant };
    }

    const allowedGrants: ToolGrantRecord[] = [];
    let firstConstrainedAllow:
      | {
          grant: ToolGrantRecord;
          constraintsError: string;
        }
      | undefined;
    for (const grant of matchingGrants) {
      if (grant.decision !== "allow") {
        continue;
      }
      const remembered = isRememberedGrant(grant);
      if (remembered && !(await this.mayRememberShellCommand(request))) continue;
      if (
        remembered &&
        !rememberedGrantApplies(grant, request, {
          remoteHardened: this.runtimeHooks.isRemoteHardened?.() === true,
          readsOutsideRoots: this.readsOutsideRoots(request),
        })
      ) {
        continue;
      }
      const constraintsError = await this.applyGrantConstraints(request, grant, toolDef, policyToolName, reservation);
      if (!constraintsError) {
        allowedGrants.push(grant);
        continue;
      }
      // A remembered approval that does not fit asks again. Only a grant the operator wrote can refuse.
      if (
        remembered ||
        constraintsError === HOST_CONSTRAINED_BROWSER_SEARCH_GRANT_INAPPLICABLE ||
        constraintsError === WRITE_ROOT_GRANT_INAPPLICABLE ||
        constraintsError === GOOGLE_READ_GRANT_INAPPLICABLE
      ) {
        continue;
      }
      firstConstrainedAllow ??= { grant, constraintsError };
    }

    if (allowedGrants.length > 0) {
      const firstAllowedGrant = allowedGrants[0];
      if (firstAllowedGrant) {
        return { decision: "allow", grant: firstAllowedGrant, allowGrants: allowedGrants };
      }
    }

    if (firstConstrainedAllow) {
      return {
        decision: "allow",
        grant: firstConstrainedAllow.grant,
        constraintsError: firstConstrainedAllow.constraintsError,
      };
    }

    return undefined;
  }

  private async applyGrantConstraints(
    request: ToolAccessEvaluateRequest,
    grant: ToolGrantRecord,
    toolDef?: ToolDefinition,
    policyToolName?: string,
    reservation?: ExecutionGrantReservation,
  ): Promise<string | undefined> {
    const constraints = grant.constraints;
    if (!constraints) {
      return undefined;
    }
    if (constraints.googleRead !== undefined) {
      const scope = constraints.googleRead;
      if (
        !scope ||
        !isGoogleWorkspaceReadTool(request.toolName) ||
        request.toolName !== grant.toolPattern ||
        grant.grantType !== "ttl" ||
        grant.scope !== "session" ||
        grant.scopeRef !== request.sessionId ||
        scope.sessionId !== request.sessionId ||
        scope.workspaceId !== request.workspaceId ||
        !scope.connectionId ||
        scope.connectionId !== request.args?.connectionId ||
        !scope.signInId ||
        scope.signInId !== request.googleReadSignInId ||
        (request.toolName === "calendar.list" &&
          scope.calendarId !== (readNonEmptyString(request.args?.calendarId) ?? "primary"))
      ) {
        return GOOGLE_READ_GRANT_INAPPLICABLE;
      }
    }
    if (
      isManagedProjectFileTool(request.toolName) &&
      ((constraints.allowedPaths?.length ?? 0) > 0 || getReferenceRootPaths(constraints).length > 0)
    ) {
      return "Host path constraints cannot authorize managed project file operations.";
    }

    // A folder grant only ever admits writes outside the write roots that land
    // in its folders; for anything else it is skipped, so it can never make
    // writes inside the jail approval-free or block an unrelated request.
    if (constraints.writeRoots !== undefined) {
      const admission = await this.evaluateOutsideRootWritesFor(request, [grant], { ignoreApproval: true });
      if (admission.status !== "admitted" || admission.grant !== grant) {
        return WRITE_ROOT_GRANT_INAPPLICABLE;
      }
    }

    if (constraints.mutationAllowed === false && isMutationTool(toolDef)) {
      return "grant disallows mutation actions";
    }

    if (typeof constraints.maxCallsPerHour === "number") {
      const count = await this.storage.toolAccessDecisions.countToolCallsInLastHourInScope({
        ...(reservation ? { excludeDecisionId: reservation.decision.decisionId } : {}),
        toolName:
          policyToolName && matchesToolPattern(grant.toolPattern, policyToolName) ? policyToolName : request.toolName,
        scope: grant.scope,
        agentId: request.agentId,
        sessionId: request.sessionId,
        workspaceId: request.workspaceId,
        taskId: request.taskId,
      });
      if (count >= constraints.maxCallsPerHour) {
        return `grant maxCallsPerHour exceeded (${constraints.maxCallsPerHour})`;
      }
    }

    if (typeof constraints.maxWritesPerHour === "number" && isMutationTool(toolDef)) {
      const count = await this.storage.toolAccessDecisions.countWritesInLastHourInScope({
        ...(reservation ? { excludeDecisionId: reservation.decision.decisionId } : {}),
        scope: grant.scope,
        agentId: request.agentId,
        sessionId: request.sessionId,
        workspaceId: request.workspaceId,
        taskId: request.taskId,
      });
      if (count >= constraints.maxWritesPerHour) {
        return `grant maxWritesPerHour exceeded (${constraints.maxWritesPerHour})`;
      }
    }

    const docsIngestSourceType =
      request.toolName === "docs.ingest" ? readDocsIngestSourceTypeIfValid(request) : undefined;

    if (constraints.allowedHosts && constraints.allowedHosts.length > 0) {
      if (request.toolName === "docs.ingest" && docsIngestSourceType !== "url") {
        return "grant host constraints require a URL docs.ingest source";
      }
      const { hosts: candidates, blockedReason } = await extractGrantHostCandidates(
        request,
        this.storage,
        this.runtimeHooks.resolveFirecrawlEndpoint?.(),
      );
      if (blockedReason) return blockedReason;
      if (candidates.length === 0 && request.toolName === "browser.search") {
        return HOST_CONSTRAINED_BROWSER_SEARCH_GRANT_INAPPLICABLE;
      }
      if (candidates.length === 0 && request.toolName === "docs.ingest") {
        return "grant host constraints require a URL docs.ingest source";
      }
      if (candidates.length > 0) {
        const blocked = candidates.some((host) => !matchesHostAllowlist(host, constraints.allowedHosts as string[]));
        if (blocked) {
          return "grant host constraints blocked this action";
        }
      }
    }

    if (constraints.allowedPaths && constraints.allowedPaths.length > 0) {
      if (request.toolName === "docs.ingest" && docsIngestSourceType !== "file") {
        return "grant path constraints require a file docs.ingest source";
      }
      const candidates = extractGrantPathCandidates(request).map((candidate) =>
        this.resolvePathForGrantConstraint(candidate),
      );
      if (
        candidates.length === 0 &&
        (requiresExplicitPathForGrantConstraints(request.toolName) ||
          request.toolName === "docs.ingest" ||
          hasRequiredPathArgument(toolDef))
      ) {
        return "grant path constraints require an explicit output path";
      }
      if (candidates.length > 0) {
        const blocked = candidates.some(
          (candidate) => !isPathWithinAnyRoot(candidate, constraints.allowedPaths as string[]),
        );
        if (blocked) {
          return "grant path constraints blocked this action";
        }
      }
    }

    const referenceRoots = getReferenceRootPaths(constraints);
    if (referenceRoots.length > 0) {
      const candidates = extractGrantPathCandidates(request).map((candidate) =>
        this.resolvePathForGrantConstraint(candidate),
      );
      if (candidates.length === 0 && requiresExplicitPathForGrantConstraints(request.toolName)) {
        return "grant path constraints require an explicit output path";
      }
      if (isMutationTool(toolDef) && candidates.some((candidate) => isPathWithinAnyRoot(candidate, referenceRoots))) {
        return "reference roots are read-only";
      }
    }

    return undefined;
  }

  private async isFirstMutationInScope(
    request: ToolAccessEvaluateRequest,
    grant: ToolGrantRecord,
    policyToolName?: string,
  ): Promise<boolean> {
    return (
      (await this.storage.toolAccessDecisions.countToolCallsInLastHourInScope({
        toolName:
          policyToolName && matchesToolPattern(grant.toolPattern, policyToolName) ? policyToolName : request.toolName,
        scope: grant.scope,
        agentId: request.agentId,
        sessionId: request.sessionId,
        workspaceId: request.workspaceId,
        taskId: request.taskId,
      })) === 0
    );
  }

  private async validateStructuralSafety(
    request: ToolAccessEvaluateRequest,
    policy?: EffectiveToolPolicy,
    allowGrants?: ToolGrantRecord[],
    outsideRootWrite: OutsideRootWriteEvaluation = { status: "none" },
  ): Promise<string | undefined> {
    try {
      const readPathError = await this.validateReadPaths(
        request,
        policy ?? resolveEffectivePolicy(this.policyConfig(), request.agentId),
        allowGrants,
      );
      if (readPathError) {
        return readPathError;
      }

      const writePathCandidates = extractWritePathCandidates(request);
      if (requiresExplicitWritePath(request.toolName) && writePathCandidates.length === 0) {
        return `${request.toolName} requires a target path.`;
      }
      for (const candidate of writePathCandidates) {
        const referenceRoots = getReferenceRootPaths(allowGrants?.[0]?.constraints);
        const targetsReferenceRoot = referenceRoots.length > 0 && isPathWithinAnyRoot(candidate.path, referenceRoots);
        const outsideRoot = outsideRootWrite.status !== "none" && outsideRootWrite.outsidePaths.has(candidate.path);
        if (targetsReferenceRoot) {
          assertNotHardForbiddenWritePath(path.resolve(candidate.path), this.config.sandbox);
        } else if (outsideRoot && outsideRootWrite.status === "admitted") {
          assertToolWritePath(candidate.path, this.config.sandbox, candidate.intent, { roots: outsideRootWrite.roots });
        } else if (outsideRoot) {
          // Pending approval: the target already resolved and passed the
          // hard-forbidden check; execution re-checks it after approval.
          assertNotHardForbiddenWritePath(path.resolve(candidate.path), this.config.sandbox);
        } else {
          assertToolWritePath(candidate.path, this.config.sandbox, candidate.intent);
        }
      }

      if (request.toolName.startsWith("http.") || request.toolName === "webhook.send") {
        const target = String(request.args?.url ?? request.args?.host ?? "");
        if (!target) {
          // Fail closed: a network tool with no resolvable target must not slip
          // past the host allowlist by simply omitting `url`/`host`. Every
          // http.*/webhook.send tool requires an explicit destination.
          return `${request.toolName} requires a url or host target.`;
        }
        assertHostAllowedForRequest(target, request, this.config);
      }

      const docsIngestSourceType = readDocsIngestSourceType(request);
      const docsIngestBackend = docsIngestSourceType ? readDocsIngestBackend(request) : undefined;
      if (docsIngestSourceType === "url") {
        const source = String(request.args?.source ?? "");
        if (source) {
          assertHostAllowedForRequest(source, request, this.config);
        }
        if (docsIngestBackend === "firecrawl") {
          this.assertFirecrawlEndpointAllowed(request.args);
        }
      }

      if (request.toolName.startsWith("browser.")) {
        const target = String(request.args?.url ?? "");
        if (target) {
          assertHostAllowedForRequest(target, request, this.config);
        }
        if (isFirecrawlBrowserBackend(request.args)) {
          this.assertFirecrawlEndpointAllowed(request.args);
        }
        if (request.toolName === "browser.search") {
          validateBrowserSearchHosts(request, this.config);
        }
        if (request.toolName === "browser.interact") {
          parseBrowserInteractionSteps(request.args ?? {});
        }
        // An errand names no site up front, so a message's limit cannot be checked against the allowlist.
        if (request.toolName === BROWSER_ERRAND_TOOL_NAME && request.policyContext?.fullWebAccess === false) {
          return LIMITED_WEB_ACCESS_ERRAND_REASON;
        }
      }
    } catch (error) {
      return (error as Error).message;
    }

    return undefined;
  }

  /** Refuses a Firecrawl endpoint or key variable other than the operator's, then checks the endpoint's host. */
  private assertFirecrawlEndpointAllowed(args: Record<string, unknown> | undefined): void {
    const pinned = pinFirecrawlEndpoint(args, this.runtimeHooks.resolveFirecrawlEndpoint?.());
    assertFirecrawlBaseUrlAllowedForConfig(pinned?.baseUrl ?? readFirecrawlBaseUrl(args), this.config);
  }

  private async validateReadPaths(
    request: ToolAccessEvaluateRequest,
    policy: EffectiveToolPolicy,
    allowGrants?: ToolGrantRecord[],
  ): Promise<string | undefined> {
    const readAccessMode = this.getReadAccessMode(policy);
    for (const target of extractReadPathCandidates(request)) {
      const access = resolveReadPathAccess(
        target,
        toolReadableWriteRoots(this.config.sandbox),
        this.config.sandbox.readOnlyRoots,
      );
      if (access.withinRoots) {
        continue;
      }
      if (readAccessMode === "full_disk") {
        continue;
      }
      if (readAccessMode === "approval_required" && (await this.hasApprovalBypass(request))) {
        continue;
      }
      if (this.anyGrantAllowsReadPath(allowGrants, access.resolvedPath)) {
        continue;
      }
      if (readAccessMode === "approval_required") {
        continue;
      }
      return `Path is outside read allowlist: ${access.resolvedPath}`;
    }
    return undefined;
  }

  private evaluateOutsideRootWritesFor(
    request: ToolAccessEvaluateRequest,
    allowGrants: readonly ToolGrantRecord[] | undefined,
    options: { ignoreApproval?: boolean } = {},
  ): Promise<OutsideRootWriteEvaluation> {
    return evaluateOutsideRootWrites(request, extractWritePathCandidates(request), allowGrants, {
      sandbox: this.config.sandbox,
      isEligible: async () => (await this.runtimeHooks.resolveOutsideRootWriteEligibility?.(request)) === true,
      verifiedApprovalId: async () =>
        options.ignoreApproval ? undefined : await getVerifiedApprovalBypassId(request, this.storage),
      registeredDetails: (approvalId) => this.describeOutsideRootWriteApproval(approvalId),
    });
  }

  private async requiresApprovalForOutsideRootsRead(
    request: ToolAccessEvaluateRequest,
    policy: EffectiveToolPolicy,
    allowGrants?: ToolGrantRecord[],
  ): Promise<boolean> {
    if (this.getReadAccessMode(policy) !== "approval_required") {
      return false;
    }
    if (await this.hasApprovalBypass(request)) {
      return false;
    }
    for (const target of extractReadPathCandidates(request)) {
      const access = resolveReadPathAccess(
        target,
        toolReadableWriteRoots(this.config.sandbox),
        this.config.sandbox.readOnlyRoots,
      );
      if (!access.withinRoots && !this.anyGrantAllowsReadPath(allowGrants, access.resolvedPath)) {
        return true;
      }
    }
    return false;
  }

  private hasApprovalBypass(request: ToolAccessEvaluateRequest): Promise<boolean> {
    return hasVerifiedApprovalBypass(request, this.storage);
  }

  private grantAllowsReadPath(grant: ToolGrantRecord | undefined, resolvedPath: string): boolean {
    const allowedPaths = getAllowedReadPaths(grant?.constraints);
    if (allowedPaths.length === 0) {
      return false;
    }
    return isPathWithinAnyRoot(resolvedPath, allowedPaths);
  }

  private anyGrantAllowsReadPath(grants: ToolGrantRecord[] | undefined, resolvedPath: string): boolean {
    return grants?.some((grant) => this.grantAllowsReadPath(grant, resolvedPath)) ?? false;
  }

  private async resolveEffectiveAllowGrant(
    request: ToolAccessEvaluateRequest,
    policy: EffectiveToolPolicy,
    fallback: ToolGrantRecord | undefined,
    allowGrants?: ToolGrantRecord[],
  ): Promise<ToolGrantRecord | undefined> {
    return (await this.resolveGrantForOutsideRootsRead(request, policy, allowGrants)) ?? fallback;
  }

  private resolveOfficialSearchConsentGrant(
    request: ToolAccessEvaluateRequest,
    allowGrants: ToolGrantRecord[] | undefined,
  ): ToolGrantRecord | undefined {
    const requiredHosts = officialSearchHosts(request);
    if (requiredHosts.length === 0) {
      return undefined;
    }
    return allowGrants?.find((grant) => {
      if (grant.decision !== "allow" || grant.toolPattern !== "browser.search") {
        return false;
      }
      const allowedHosts = new Set(
        (grant.constraints?.allowedHosts ?? []).map((host) => host.trim().toLowerCase()).filter(Boolean),
      );
      return allowedHosts.size === requiredHosts.length && requiredHosts.every((host) => allowedHosts.has(host));
    });
  }

  private async resolveGrantForOutsideRootsRead(
    request: ToolAccessEvaluateRequest,
    policy: EffectiveToolPolicy,
    allowGrants?: ToolGrantRecord[],
  ): Promise<ToolGrantRecord | undefined> {
    if (!allowGrants?.length || this.getReadAccessMode(policy) === "full_disk") {
      return undefined;
    }
    if (this.getReadAccessMode(policy) === "approval_required" && (await this.hasApprovalBypass(request))) {
      return undefined;
    }
    for (const target of extractReadPathCandidates(request)) {
      const access = resolveReadPathAccess(
        target,
        toolReadableWriteRoots(this.config.sandbox),
        this.config.sandbox.readOnlyRoots,
      );
      if (access.withinRoots) {
        continue;
      }
      const matchingGrant = allowGrants.find((grant) => this.grantAllowsReadPath(grant, access.resolvedPath));
      if (matchingGrant) {
        return matchingGrant;
      }
    }
    return undefined;
  }

  private resolvePathForGrantConstraint(pathValue: string): string {
    try {
      return resolveReadPathAccess(pathValue, this.config.sandbox.writeJailRoots, this.config.sandbox.readOnlyRoots)
        .resolvedPath;
    } catch {
      return path.resolve(pathValue);
    }
  }

  private getReadAccessMode(policy?: EffectiveToolPolicy): FilesystemReadAccessMode {
    return policy?.readAccessMode ?? this.config.sandbox.readAccessMode ?? "roots_only";
  }

  private buildApprovalPreview(
    request: ToolInvokeRequest,
    identity: ReturnType<ToolPolicyEngine["resolveInvocationPolicy"]>,
    mcpReadOnlyHint?: true,
  ): Record<string, unknown> {
    const knowledge = knowledgeApprovalPreview(request);
    if (knowledge) {
      return isGoogleWorkspaceReadTool(request.toolName) && request.googleReadSignInId
        ? { ...knowledge, googleReadSignInBound: true }
        : knowledge;
    }
    const changeRequest = changeRequestApprovalPreview(request);
    if (changeRequest) return changeRequest;
    const preview: Record<string, unknown> = {
      toolName: request.toolName,
      sessionId: request.sessionId,
      taskId: request.taskId,
    };
    const redact = (value: string) => redactSecretText(value, { env: process.env }).value;
    const browser = browserApprovalPreview(request.toolName, request.args);
    if (browser) return { ...preview, ...browser };
    const media = chatMediaApprovalPreview(request.toolName, request.args, redact);
    if (media) return { ...preview, ...media };
    const content = fileAndWebApprovalPreview(request.toolName, request.args, redact);
    if (content) return { ...preview, ...content };

    const mcp = identity.mappedTarget;
    if (mcp && "serverId" in mcp) {
      const args = identity.evaluationRequest.args ?? {};
      const projected = redactStructuredSecrets(args, { env: process.env }).value;
      const argumentPreview = JSON.stringify(projected, null, 2);
      if (Buffer.byteLength(argumentPreview, "utf8") > 16_384) return preview;
      return {
        ...preview,
        target: `Server ${mcp.serverId} · tool ${mcp.nativeToolName}`,
        reviewKind: "mcp.operation",
        ...(mcpReadOnlyHint ? { mcpReadOnlyHint } : {}),
        requestArguments: argumentPreview === "{}" ? "No arguments" : argumentPreview,
        summary: "Send these arguments to the selected MCP server. Credential fields are hidden.",
      };
    }

    if (isGitTool(request.toolName)) {
      const paths = readGitAddPaths(request.args.paths);
      return {
        ...preview,
        ...gitApprovalPreview(request.toolName, request.args, redact),
        ...(request.toolName === "git.add" ? { paths: (paths.length ? paths : ["."]).map(redact) } : {}),
      };
    }
    if (request.toolName === "schedule.manage") return { ...preview, ...scheduleApprovalPreview(request.args, redact) };
    if (request.toolName === "notify.request") {
      const { eventType, title, message } = request.args;
      if (typeof eventType === "string" && typeof title === "string" && typeof message === "string") {
        preview.title = redact(title);
        preview.input = redact(message);
        preview.summary = `Notification event: ${redact(eventType)}. Active notification rules may deliver it externally.`;
      }
      return preview;
    }

    if (request.toolName === "tool_artifact.read") {
      preview.target = `Stored tool artifact ${String(request.args.artifactId)}; character offset ${String(request.args.offset ?? 0)}; up to ${String(request.args.maxChars ?? 8000)} characters`;
      preview.offset = request.args.offset ?? 0;
      preview.maxChars = request.args.maxChars ?? 8000;
      return preview;
    }

    const pathValue = request.args.path ?? request.args.to ?? request.args.from;
    if (pathValue) {
      preview.path = String(pathValue);
    }

    const target = request.args.url ?? request.args.target ?? request.args.host;
    if (target) {
      preview.target = String(target);
    }

    if (isShellCommandTool(request.toolName) && request.args.command) {
      preview.command = String(request.args.command);
      if (request.args.cwd) preview.workingPath = String(request.args.cwd);
    }

    return preview;
  }

  private exactFileMutationPolicy(
    request: ToolInvokeRequest,
    options: ToolPolicyInvokeOptions,
    initial: AccessEvaluation | undefined,
    approved = true,
    managedFile = false,
  ): { reserve(): Promise<boolean>; revalidate(): Promise<boolean> } {
    let reservation: ExecutionGrantReservation | undefined;
    const scopedWrite = isManagedProjectFileTool(request.toolName) || request.toolName === "fs.write";
    return {
      reserve: async () => {
        if (reservation || !initial) return false;
        if (scopedWrite && request.citadelId) {
          // Serialize scoped writes against Ward changes through the Citadel access owner.
          await this.storage.citadels.getAccessSnapshot(request.citadelId);
        }
        const grantId = initial.matchedGrantId;
        const grant = grantId ? await this.storage.toolGrants.lockUnrevokedGrantForReservedUse(grantId) : undefined;
        if (grantId && !grant) return false;
        const current = await this.evaluateAccessInternal(request, options, undefined, false, managedFile);
        if (!current.allowed || (!approved && current.requiresApproval) || current.matchedGrantId !== grantId)
          return false;
        if (scopedWrite && (current.wardEffect === "require_dry_run" || current.wardEffect === "redact")) {
          return false;
        }
        if (grant && !(await this.storage.toolGrants.consumeOne(grant.grantId))) return false;
        const decision = await this.recordInvocationAccess(
          request,
          this.resolveInvocationPolicy(request, options),
          current,
          approved,
          true,
        );
        reservation = { decision, grant: grant ? await this.storage.toolGrants.get(grant.grantId) : undefined };
        return true;
      },
      revalidate: async () => {
        if (!reservation) return false;
        if (scopedWrite && request.citadelId) await this.storage.citadels.getAccessSnapshot(request.citadelId);
        const reservedGrant = reservation.grant;
        if (reservedGrant) {
          const grant = await this.storage.toolGrants.lockUnrevokedGrantForReservedUse(reservedGrant.grantId);
          if (!grant || !isDeepStrictEqual(withoutUseCounters(grant), withoutUseCounters(reservedGrant))) return false;
        }
        const current = await this.evaluateAccessInternal(request, options, reservation, false, managedFile);
        return (
          current.allowed &&
          (approved || !current.requiresApproval) &&
          current.matchedGrantId === reservedGrant?.grantId &&
          (!scopedWrite || (current.wardEffect !== "require_dry_run" && current.wardEffect !== "redact"))
        );
      },
    };
  }

  private async executeAllowedRequest(
    request: ToolInvokeRequest,
    auditEventId: string,
    policyReason: string,
    grantIdToConsume?: string,
    startedAt?: string,
    matchedGrantId?: string,
    approvalId?: string,
    evaluation?: AccessEvaluation,
    internalCall?: ReturnType<typeof buildInternalToolCall>,
    options: ToolPolicyInvokeOptions = {},
  ): Promise<ToolInvokeResult> {
    // The executor sees an approval id only when this execution runs under that operator approval.
    const executionRequest: ToolInvokeRequest = {
      ...withExecutionGrantContext(withoutEngineOwnedApproval(request), evaluation),
      ...(approvalId ? { approvedByApprovalId: approvalId } : {}),
    };
    if (grantIdToConsume && !(await this.storage.toolGrants.consumeOne(grantIdToConsume))) {
      const reason = "blocked: one-time tool grant is no longer available";
      await this.recordBlocked(auditEventId, request, reason, {
        matchedGrantId: matchedGrantId ?? grantIdToConsume,
        permissionProfileId: evaluation?.permissionProfileId,
        localOperatorOverrideId: evaluation?.localOperatorOverrideId,
        approvalMode: evaluation?.approvalMode,
        reasonCodes: evaluation?.reasonCodes,
      });
      const completedAt = new Date().toISOString();
      return {
        outcome: "blocked",
        policyReason: reason,
        auditEventId,
        internalCall,
        internalResult: buildInternalToolResult({
          toolName: request.toolName,
          outcome: "blocked",
          errorKind: "policy_block",
          completedAt,
        }),
        audit: buildToolAuditRecord({
          auditEventId,
          request,
          outcome: "blocked",
          policyReason: reason,
          startedAt: startedAt ?? completedAt,
          completedAt,
          approvalId,
          matchedGrantId: matchedGrantId ?? grantIdToConsume,
          reasonCodes: evaluation?.reasonCodes,
          permissionProfileId: evaluation?.permissionProfileId,
          localOperatorOverrideId: evaluation?.localOperatorOverrideId,
          approvalMode: evaluation?.approvalMode,
          errorKind: "policy_block",
        }),
      };
    }
    if (request.externalRuntime) {
      const result = {
        externalRuntime: true,
        toolName: request.toolName,
        policyContext: executionRequest.policyContext,
      };
      await this.recordInvocation(auditEventId, request, "executed", policyReason, result, approvalId, evaluation);
      const completedAt = new Date().toISOString();
      return {
        outcome: "executed",
        policyReason,
        auditEventId,
        result,
        wardEffect: evaluation?.wardEffect,
        internalCall,
        internalResult: buildInternalToolResult({
          toolName: request.toolName,
          outcome: "executed",
          result,
          completedAt,
        }),
        audit: buildToolAuditRecord({
          auditEventId,
          request,
          outcome: "executed",
          policyReason,
          startedAt: startedAt ?? completedAt,
          completedAt,
          approvalId,
          matchedGrantId,
          reasonCodes: evaluation?.reasonCodes,
          permissionProfileId: evaluation?.permissionProfileId,
          localOperatorOverrideId: evaluation?.localOperatorOverrideId,
          approvalMode: evaluation?.approvalMode,
        }),
      };
    }
    const hasDeepProcessBoundary = isDeepProcessBoundaryTool(executionRequest.toolName);
    if (!hasDeepProcessBoundary) {
      // Non-process tools retain the historical boundary and propagation
      // semantics. Process tools invoke the same callback inside the executor,
      // after cwd/command resolution and immediately before spawn.
      await options.beforeExecute?.();
    }
    const restriction = await this.runtimeHooks.resolveExecutionRestriction?.(
      request,
      approvalId ? "replay" : "dispatch",
      approvalId,
    );
    if (restriction?.kind === "already_claimed") throw new ToolExecutionAlreadyClaimedError(restriction.reason);
    if (restriction?.kind === "recovered_managed_delete" && approvalId) {
      return this.finishRecoveredManagedDeletion(approvalId, restriction, true);
    }
    if (restriction?.kind === "block" || (restriction?.kind === "review" && !approvalId)) {
      return this.blockRestrictedExecution(request, restriction.reason);
    }
    let externalSideEffectStarted = false;
    let externalSideEffectStart: Promise<void> | undefined;
    const markExternalSideEffectStarted = async () => {
      if (externalSideEffectStarted) {
        return;
      }
      externalSideEffectStart ??= (async () => {
        await options.externalSideEffect?.markStarted();
        externalSideEffectStarted = true;
      })();
      await externalSideEffectStart;
    };
    const resolveExecutionRestriction = this.runtimeHooks.resolveExecutionRestriction;
    const assertExecutionCurrent = resolveExecutionRestriction
      ? async () => {
          const latest = await resolveExecutionRestriction(request, approvalId ? "replay" : "dispatch", approvalId);
          if (latest?.kind === "already_claimed") throw new ToolExecutionAlreadyClaimedError(latest.reason);
          if (latest?.kind === "block" || (latest?.kind === "review" && !approvalId)) {
            throw new ToolExecutionPreconditionError(latest.reason);
          }
        }
      : undefined;
    let executorRuntimeHooks: ToolExecutorRuntimeHooks =
      options.externalSideEffect || assertExecutionCurrent
        ? {
            ...this.runtimeHooks,
            ...(assertExecutionCurrent ? { assertExecutionCurrent } : {}),
            beforeExternalSideEffect: async () => {
              await this.runtimeHooks.beforeExternalSideEffect?.();
              await assertExecutionCurrent?.();
              await markExternalSideEffectStarted();
            },
          }
        : this.runtimeHooks;
    const { shareOfficialSearch } = executorRuntimeHooks;
    if (shareOfficialSearch) {
      executorRuntimeHooks = {
        ...executorRuntimeHooks,
        shareOfficialSearch:
          evaluation?.standingSearchPermission && !approvalId
            ? (search) =>
                shareOfficialSearch({
                  ...search,
                  assertStillAllowed: async () => {
                    const current = await this.evaluateAccessInternal(request, options);
                    if (!current.standingSearchPermission) {
                      throw new ToolExecutionPreconditionError(current.policyReason);
                    }
                    await assertExecutionCurrent?.();
                    await search.assertStillAllowed();
                  },
                })
            : undefined,
      };
    }
    if (restriction?.kind === "execute_exact_file_mutation") {
      executorRuntimeHooks = {
        ...executorRuntimeHooks,
        executeExactChatAutoFileMutation: () =>
          restriction.execute(this.exactFileMutationPolicy(request, options, evaluation)),
      };
    }
    if (restriction?.kind === "read_scoped") {
      executorRuntimeHooks = { ...executorRuntimeHooks, executeScopedChatAutoRead: restriction.execute };
    }
    if (restriction?.kind === "execute_managed_file") {
      const policy = this.exactFileMutationPolicy(request, options, evaluation, Boolean(approvalId), true);
      executorRuntimeHooks = {
        ...executorRuntimeHooks,
        executeManagedChatFile: () => restriction.execute(policy.reserve),
      };
    }
    const marksConservativeBoundary =
      Boolean(options.externalSideEffect) &&
      isMutationTool(this.registry.get(executionRequest.toolName)) &&
      !executorReportsConcreteExternalSideEffectBoundary(executionRequest.toolName);
    if (hasDeepProcessBoundary && (options.beforeExecute || marksConservativeBoundary)) {
      const baseRuntimeHooks = executorRuntimeHooks;
      executorRuntimeHooks = {
        ...baseRuntimeHooks,
        beforeProcessSpawn: async (boundary) => {
          await baseRuntimeHooks.beforeProcessSpawn?.(boundary);
          await options.beforeExecute?.(boundary);
          // A process tool crosses its boundary only here, just before spawn:
          // a command its executor refuses (script syntax, a Windows
          // package-manager argument holding a double quote) started nothing.
          if (marksConservativeBoundary) await markExternalSideEffectStarted();
        },
      };
    }
    if (marksConservativeBoundary && !hasDeepProcessBoundary) {
      // Executors without a deeper provider adapter remain conservative. This
      // preserves non-replayability for local mutations while comms/http can
      // report their exact dispatch boundary after validation.
      await markExternalSideEffectStarted();
    }
    try {
      const result = await executeTool(executionRequest, this.config, this.storage, executorRuntimeHooks);
      if (options.externalSideEffect && !externalSideEffectStarted) {
        options.externalSideEffect.markNotRequired();
      }
      await this.recordInvocation(auditEventId, request, "executed", policyReason, result, approvalId, evaluation);
      const completedAt = new Date().toISOString();
      return {
        outcome: "executed",
        policyReason,
        auditEventId,
        result,
        wardEffect: evaluation?.wardEffect,
        internalCall,
        internalResult: buildInternalToolResult({
          toolName: request.toolName,
          outcome: "executed",
          result,
          completedAt,
        }),
        audit: buildToolAuditRecord({
          auditEventId,
          request,
          outcome: "executed",
          policyReason,
          startedAt: startedAt ?? completedAt,
          completedAt,
          approvalId,
          matchedGrantId,
          reasonCodes: evaluation?.reasonCodes,
          permissionProfileId: evaluation?.permissionProfileId,
          localOperatorOverrideId: evaluation?.localOperatorOverrideId,
          approvalMode: evaluation?.approvalMode,
        }),
      };
    } catch (caughtError) {
      if (options.externalSideEffect && !externalSideEffectStarted) {
        options.externalSideEffect.markNotRequired();
      }
      let error: unknown = caughtError;
      if (error instanceof ToolExecutionAlreadyClaimedError) throw error;
      if (error instanceof ToolBeforeProcessSpawnError) {
        if (error.cancelled) {
          error = new ToolExecutionPreconditionError("tool invocation was cancelled before process spawn");
        } else if (error.boundaryCause instanceof ToolExecutionPreconditionError) {
          error = error.boundaryCause;
        } else {
          // Preserve the old beforeExecute contract: lease/fence failures
          // interrupt the caller and are never normalized into an ordinary tool
          // result merely because this tool has a deeper spawn boundary.
          throw error.boundaryCause;
        }
      }
      if (error instanceof HttpMutationOutcomeUnknownError) {
        const reason = `execution outcome unknown: ${error.message}`;
        const result = {
          status: "failed",
          deliveryStatus: "manual_reconciliation_required",
          externalOutcome: error.externalOutcome,
          manualReconciliationRequired: error.manualReconciliationRequired,
          error: error.message,
          fallbackReason: error.message,
        };
        await this.recordInvocation(auditEventId, request, "executed", reason, result, approvalId, evaluation);
        const completedAt = new Date().toISOString();
        return {
          outcome: "executed",
          policyReason: reason,
          auditEventId,
          result,
          wardEffect: evaluation?.wardEffect,
          internalCall,
          internalResult: buildInternalToolResult({
            toolName: request.toolName,
            outcome: "executed",
            result,
            completedAt,
          }),
          audit: buildToolAuditRecord({
            auditEventId,
            request,
            outcome: "executed",
            policyReason: reason,
            startedAt: startedAt ?? completedAt,
            completedAt,
            approvalId,
            matchedGrantId,
            reasonCodes: evaluation?.reasonCodes,
            permissionProfileId: evaluation?.permissionProfileId,
            localOperatorOverrideId: evaluation?.localOperatorOverrideId,
            approvalMode: evaluation?.approvalMode,
          }),
        };
      }
      const preconditionError = error instanceof ToolExecutionPreconditionError ? error : undefined;
      const reason = preconditionError
        ? `blocked: ${preconditionError.message}`
        : `execution error: ${(error as Error).message}`;
      await this.recordBlocked(auditEventId, request, reason, {
        error: (error as Error).message,
        matchedGrantId,
        permissionProfileId: evaluation?.permissionProfileId,
        localOperatorOverrideId: evaluation?.localOperatorOverrideId,
        approvalMode: evaluation?.approvalMode,
        reasonCodes: evaluation?.reasonCodes,
      });
      const completedAt = new Date().toISOString();
      return {
        outcome: "blocked",
        policyReason: reason,
        auditEventId,
        ...(preconditionError?.result ? { result: preconditionError.result } : {}),
        internalCall,
        internalResult: buildInternalToolResult({
          toolName: request.toolName,
          outcome: "blocked",
          errorKind: preconditionError ? "policy_block" : "execution_error",
          completedAt,
        }),
        audit: buildToolAuditRecord({
          auditEventId,
          request,
          outcome: "blocked",
          policyReason: reason,
          startedAt: startedAt ?? completedAt,
          completedAt,
          approvalId,
          matchedGrantId,
          reasonCodes: evaluation?.reasonCodes,
          permissionProfileId: evaluation?.permissionProfileId,
          localOperatorOverrideId: evaluation?.localOperatorOverrideId,
          approvalMode: evaluation?.approvalMode,
          errorKind: preconditionError ? "policy_block" : "execution_error",
        }),
      };
    }
  }

  private async recordBlocked(
    auditEventId: string,
    request: ToolInvokeRequest,
    reason: string,
    details: Record<string, unknown>,
    options?: {
      commitAlongsideBlock?: () => void | Promise<void>;
      tolerateAuditDeliveryFailure?: boolean;
    },
  ): Promise<void> {
    const now = new Date().toISOString();
    const matchedGrantId = readNonEmptyString(details.matchedGrantId);
    const permissionProfileId = readNonEmptyString(details.permissionProfileId);
    const localOperatorOverrideId = readNonEmptyString(details.localOperatorOverrideId);
    const approvalMode = readApprovalMode(details.approvalMode);
    const reasonCodes = readReasonCodes(details.reasonCodes);
    const insertBlock = async () => {
      await this.storage.db
        .prepare(
          `
      INSERT INTO policy_blocks (
        audit_event_id, timestamp, agent_id, session_id, task_id, run_id, tool_name, reason, details_json,
        matched_grant_id, permission_profile_id, local_operator_override_id, approval_mode, reason_codes_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
        )
        .run(
          auditEventId,
          now,
          request.agentId,
          request.sessionId,
          request.taskId ?? null,
          request.runId ?? null,
          request.toolName,
          reason,
          JSON.stringify(details),
          matchedGrantId ?? null,
          permissionProfileId ?? null,
          localOperatorOverrideId ?? null,
          approvalMode ?? null,
          reasonCodes ? JSON.stringify(reasonCodes) : null,
        );
    };
    if (options?.commitAlongsideBlock) {
      await this.storage.runImmediateTransaction(async () => {
        await insertBlock();
        await options.commitAlongsideBlock?.();
      });
    } else {
      await insertBlock();
    }

    try {
      await this.storage.audit.append("policy_blocks", {
        auditEventId,
        agentId: request.agentId,
        sessionId: request.sessionId,
        taskId: request.taskId,
        runId: request.runId,
        toolName: request.toolName,
        reason,
        details,
        matchedGrantId,
        permissionProfileId,
        localOperatorOverrideId,
        approvalMode,
        reasonCodes,
      });
    } catch (error) {
      if (!options?.tolerateAuditDeliveryFailure) {
        throw error;
      }
      // The relational block row and approval terminal truth are authoritative.
      // A retry must not repeat the approved action merely to redeliver JSONL audit.
    }
  }

  private async recordInvocation(
    auditEventId: string,
    request: ToolInvokeRequest,
    outcome: "executed" | "approval_required" | "blocked",
    policyReason: string,
    result?: Record<string, unknown>,
    approvalId?: string,
    evaluation?: AccessEvaluation,
  ): Promise<void> {
    const auditPayload = await this.recordInvocationRow(
      auditEventId,
      request,
      outcome,
      policyReason,
      result,
      approvalId,
      evaluation,
    );
    await this.storage.audit.append("tool_invocations", auditPayload);
  }

  private async recordInvocationRow(
    auditEventId: string,
    request: ToolInvokeRequest,
    outcome: "executed" | "approval_required" | "blocked",
    policyReason: string,
    result?: Record<string, unknown>,
    approvalId?: string,
    evaluation?: AccessEvaluation,
  ): Promise<Record<string, unknown>> {
    const now = new Date().toISOString();
    const sanitizedArgs = sanitizeForModel(projectToolArgsForEvidence(request.toolName, request.args));
    const sanitizedResult = result
      ? boundAuditResultStrings(sanitizeForModel(projectToolResultForEvidence(request.toolName, result)))
      : undefined;
    await this.storage.db
      .prepare(
        `
      INSERT INTO tool_invocations (
        audit_event_id, timestamp, agent_id, session_id, task_id, run_id, tool_name,
        outcome, policy_reason, args_json, result_json, approval_id, matched_grant_id,
        permission_profile_id, local_operator_override_id, approval_mode, reason_codes_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        auditEventId,
        now,
        request.agentId,
        request.sessionId,
        request.taskId ?? null,
        request.runId ?? null,
        request.toolName,
        outcome,
        policyReason,
        JSON.stringify(sanitizedArgs),
        sanitizedResult ? JSON.stringify(sanitizedResult) : null,
        approvalId ?? null,
        evaluation?.matchedGrantId ?? null,
        evaluation?.permissionProfileId ?? null,
        evaluation?.localOperatorOverrideId ?? null,
        evaluation?.approvalMode ?? null,
        evaluation?.reasonCodes ? JSON.stringify(evaluation.reasonCodes) : null,
      );

    return {
      auditEventId,
      agentId: request.agentId,
      sessionId: request.sessionId,
      taskId: request.taskId,
      runId: request.runId,
      toolName: request.toolName,
      outcome,
      policyReason,
      approvalId,
      matchedGrantId: evaluation?.matchedGrantId,
      permissionProfileId: evaluation?.permissionProfileId,
      localOperatorOverrideId: evaluation?.localOperatorOverrideId,
      approvalMode: evaluation?.approvalMode,
      reasonCodes: evaluation?.reasonCodes,
      args: sanitizedArgs,
      result: sanitizedResult,
    };
  }

  private async recordDangerProfileNetworkBypassIfNeeded(
    auditEventId: string,
    request: ToolInvokeRequest,
    evaluation?: AccessEvaluation,
  ): Promise<void> {
    const accessEvaluation = evaluation ?? (await this.evaluateAccessInternal(request));
    if (hasFullWebAccess(request)) {
      await this.recordFullWebAccessNetworkUseIfNeeded(auditEventId, request, accessEvaluation);
      return;
    }
    if (request.dryRun === true || accessEvaluation.approvalMode !== "bypass" || accessEvaluation.requiresApproval) {
      return;
    }
    const bypassedTargets = extractOutboundHostCandidates(
      request,
      this.runtimeHooks.resolveFirecrawlEndpoint?.(),
    ).flatMap((target) => {
      const decision = evaluateDangerousHostBypass(target, this.config.sandbox.networkAllowlist);
      return decision.shouldAudit
        ? [
            {
              target: redactUrlForError(target),
              hostname: decision.hostname,
              reason: decision.reason,
            },
          ]
        : [];
    });
    if (bypassedTargets.length === 0) {
      return;
    }
    await this.storage.audit.append("tool_invocations", {
      auditEventId,
      event: "approval_bypass_mode_network_target",
      agentId: request.agentId,
      sessionId: request.sessionId,
      taskId: request.taskId,
      toolName: request.toolName,
      permissionProfileId: accessEvaluation.permissionProfileId,
      localOperatorOverrideId: accessEvaluation.localOperatorOverrideId,
      targets: bypassedTargets,
    });
  }

  private async recordFullWebAccessNetworkUseIfNeeded(
    auditEventId: string,
    request: ToolInvokeRequest,
    accessEvaluation: AccessEvaluation,
  ): Promise<void> {
    if (request.dryRun === true || !accessEvaluation.allowed || accessEvaluation.requiresApproval) {
      return;
    }
    const publicTargets = extractOutboundHostCandidates(
      request,
      this.runtimeHooks.resolveFirecrawlEndpoint?.(),
    ).flatMap((target) => {
      const decision = evaluateDangerousHostBypass(target, this.config.sandbox.networkAllowlist);
      return decision.shouldAudit
        ? [
            {
              target: redactUrlForError(target),
              hostname: decision.hostname,
              reason: `Full-web public access allowed network target outside the configured allowlist: ${redactUrlForError(target)}`,
            },
          ]
        : [];
    });
    if (publicTargets.length === 0) {
      return;
    }
    await this.storage.audit.append("tool_invocations", {
      auditEventId,
      event: "full_web_access_public_network_target",
      agentId: request.agentId,
      sessionId: request.sessionId,
      taskId: request.taskId,
      runId: request.runId,
      toolName: request.toolName,
      permissionProfileId: accessEvaluation.permissionProfileId,
      localOperatorOverrideId: accessEvaluation.localOperatorOverrideId,
      targets: publicTargets,
    });
  }
}

const BACKGROUND_OUTPUT_TOOL_NAME = "shell.background_output";

function isShellCommandTool(toolName: string): boolean {
  return toolName === "shell.exec" || toolName === "shell.exec_background";
}

function isDeepProcessBoundaryTool(toolName: string): boolean {
  return (
    toolName === "shell.exec" ||
    toolName === "shell.exec_background" ||
    toolName === "tests.run" ||
    toolName === "lint.run" ||
    toolName === "build.run"
  );
}

type ScopeCandidate = {
  scope: "task" | "agent" | "session" | "chamber" | "citadel" | "workspace" | "global";
  scopeRef: string;
};

function buildScopeCandidates(request: ToolAccessEvaluateRequest): ScopeCandidate[] {
  const out: ScopeCandidate[] = [];
  if (request.taskId) {
    out.push({ scope: "task", scopeRef: request.taskId });
  }
  out.push({ scope: "agent", scopeRef: request.agentId });
  out.push({ scope: "session", scopeRef: request.sessionId });
  // Citadel/Chamber scope appears only when the gateway has resolved those ids.
  // Ordered specific→broad so a Chamber grant's constraints win over a Citadel-wide one;
  // deny-wins is order-independent, so a deny at any of these scopes still blocks.
  if (request.chamberId) {
    out.push({ scope: "chamber", scopeRef: request.chamberId });
  }
  if (request.citadelId) {
    out.push({ scope: "citadel", scopeRef: request.citadelId });
  }
  if (request.workspaceId) {
    out.push({ scope: "workspace", scopeRef: request.workspaceId });
  }
  out.push({ scope: "global", scopeRef: "global" });
  return out;
}

/** Another request using the same grant moves its counters without changing what it allows. */
function withoutUseCounters(grant: ToolGrantRecord): ToolGrantRecord {
  const { lastUsedAt: _lastUsedAt, useCount: _useCount, ...authority } = grant;
  return authority;
}

function isBatchReviewableAccess(access: AccessEvaluation): boolean {
  return (
    (access.riskLevel === "safe" || access.riskLevel === "caution") &&
    !access.reasonCodes.includes("outside_roots_read_requires_approval") &&
    !access.reasonCodes.includes(AGENT_CEILING_ASK_REASON) &&
    (!access.wardEffect || access.wardEffect === "allow")
  );
}

function buildToolApprovalLinkage(
  request: ToolInvokeRequest,
  evaluation: AccessEvaluation,
): ApprovalLinkage | undefined {
  const surface = readApprovalOriginSurface(request.surface ?? request.policyContext?.surface);
  const linkage = stripUndefined({
    workspaceId: readNonEmptyString(request.workspaceId ?? request.policyContext?.workspaceId),
    sessionId: readNonEmptyString(request.sessionId ?? request.policyContext?.sessionId),
    taskId: readNonEmptyString(request.taskId ?? request.policyContext?.taskId),
    runId: readNonEmptyString(request.runId ?? request.policyContext?.runId),
    originSurface: surface,
    toolName: readNonEmptyString(request.toolName),
    actionType: "tool.invoke",
    operatorId: readNonEmptyString(request.policyContext?.operatorId ?? request.consentContext?.operatorId),
    authActorId: readNonEmptyString(request.policyContext?.authActorId),
    authActorSource: request.policyContext?.authActorSource,
    permissionProfileId: readNonEmptyString(
      evaluation.permissionProfileId ?? request.permissionProfileId ?? request.policyContext?.permissionProfileId,
    ),
    localOperatorOverrideId: readNonEmptyString(evaluation.localOperatorOverrideId),
  });
  return Object.keys(linkage).length > 0 ? linkage : undefined;
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function scheduleApprovalPreview(
  args: Record<string, unknown>,
  redact: (value: string) => string,
): Record<string, unknown> | undefined {
  const op = readNonEmptyString(args.op);
  if (op === "list") return { target: "Scheduled jobs owned by this caller", summary: "List these scheduled jobs." };
  if (op === "cancel") {
    const jobId = readNonEmptyString(args.jobId);
    return jobId ? { target: `Schedule ${redact(jobId)}`, summary: "Cancel this scheduled job." } : undefined;
  }
  const schedule = readNonEmptyString(args.schedule);
  const prompt = readNonEmptyString(args.prompt);
  if (op !== "create" || !schedule || !prompt) return undefined;
  const name = readNonEmptyString(args.name);
  const endAt = readNonEmptyString(args.endAt);
  const value = args.deliveryChannel;
  const delivery =
    value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  const channelKey = readNonEmptyString(delivery?.channelKey);
  const target = readNonEmptyString(delivery?.target);
  return {
    summary: "Create a recurring assistant turn.",
    scheduleSummary: redact(schedule),
    input: redact(prompt),
    ...(name ? { title: redact(name) } : {}),
    ...(endAt ? { endTimeSummary: redact(endAt) } : {}),
    ...(channelKey
      ? { deliverySummary: redact(channelKey), ...(target ? { deliveryTarget: redact(target) } : {}) }
      : {}),
  };
}

function readApprovalMode(value: unknown): ToolApprovalMode | undefined {
  return value === "approve_all" || value === "approve_risky" || value === "bypass" ? value : undefined;
}

function readReasonCodes(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const reasonCodes = value.map((entry) => (typeof entry === "string" ? entry.trim() : "")).filter(Boolean);
  return reasonCodes.length > 0 ? reasonCodes : undefined;
}

function readApprovalOriginSurface(value: unknown): ApprovalLinkage["originSurface"] | undefined {
  return value === "chat" || value === "cowork" || value === "code" ? value : undefined;
}

function stripUndefined<T extends Record<string, unknown>>(input: T): T {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) as T;
}

/** Drops the engine-owned approval stamp so only an approved execution can carry one. */
function withoutEngineOwnedApproval(request: ToolInvokeRequest): ToolInvokeRequest {
  if (!("approvedByApprovalId" in request)) return request;
  const { approvedByApprovalId: _callerSupplied, ...rest } = request;
  return rest;
}

function withExecutionGrantContext(request: ToolInvokeRequest, evaluation?: AccessEvaluation): ToolInvokeRequest {
  const allowedHosts = evaluation?.matchedGrantAllowedHosts?.filter((entry) => entry.trim().length > 0);
  const hasEvaluatedHostConstraint = evaluation?.matchedGrantAllowedHosts !== undefined;
  if (!evaluation?.matchedGrantId && !hasEvaluatedHostConstraint) {
    return request;
  }
  return {
    ...request,
    policyContext: {
      ...(request.policyContext ?? {}),
      matchedGrantId: evaluation?.matchedGrantId ?? request.policyContext?.matchedGrantId,
      matchedGrantAllowedHosts: hasEvaluatedHostConstraint
        ? (allowedHosts ?? [])
        : request.policyContext?.matchedGrantAllowedHosts,
    },
  };
}

function extractOutboundHostCandidates(
  request: Pick<ToolAccessEvaluateRequest, "toolName" | "args">,
  firecrawl?: FirecrawlOperatorEndpoint,
): string[] {
  if (request.toolName.startsWith("http.") || request.toolName === "webhook.send") {
    return stringTargets(request.args?.url, request.args?.host);
  }
  if (readDocsIngestSourceTypeIfValid(request) === "url") {
    const targets = stringTargets(request.args?.source);
    if (readDocsIngestBackendIfValid(request) === "firecrawl") {
      targets.push(readFirecrawlBaseUrl(request.args, firecrawl));
    }
    return targets;
  }
  if (request.toolName.startsWith("browser.")) {
    const targets = stringTargets(request.args?.url);
    if (request.toolName === "browser.search" && isOfficialResearchSearchInvocation(request.args ?? {})) {
      targets.push(
        ...resolveOfficialSearchProviders(request.args ?? {}).map(
          (provider) => OFFICIAL_SEARCH_PROVIDER_URLS[provider],
        ),
      );
    }
    if (isFirecrawlBrowserBackend(request.args)) {
      targets.push(readFirecrawlBaseUrl(request.args, firecrawl));
    }
    return targets;
  }
  return [];
}

function stringTargets(...values: unknown[]): string[] {
  return values
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.trim())
    .filter(Boolean);
}

function getAllowedGrantHosts(constraints: ToolGrantConstraints | undefined): string[] | undefined {
  const allowedHosts = constraints?.allowedHosts?.map((host) => host.trim()).filter(Boolean);
  return allowedHosts && allowedHosts.length > 0 ? allowedHosts : undefined;
}

function isMutationTool(toolDef?: ToolDefinition): boolean {
  if (!toolDef) {
    return false;
  }
  return toolDef.riskLevel === "danger" || toolDef.riskLevel === "nuclear" || isKnownMutatingToolName(toolDef.name);
}

function isKnownMutatingToolName(toolName: string): boolean {
  return (
    toolName === "project.files.save" ||
    CAUTION_MUTATING_TOOL_NAMES.has(toolName) ||
    nativeGoogleAction(toolName)?.readOnly === false ||
    /\.(send|react|unsend)$/u.test(toolName) ||
    toolName === "webhook.send" ||
    toolName === "calendar.create_event" ||
    toolName === "calendar.respond_event"
  );
}

function executorReportsConcreteExternalSideEffectBoundary(toolName: string): boolean {
  return (
    nativeGoogleAction(toolName)?.readOnly === false ||
    toolName === "http.post" ||
    toolName === "webhook.send" ||
    toolName === "calendar.create_event" ||
    toolName === "calendar.respond_event" ||
    toolName === "obsidian.append" ||
    /\.(send|react|unsend)$/u.test(toolName)
  );
}

const CAUTION_MUTATING_TOOL_NAMES = new Set([
  "fs.copy",
  "git.branch.create",
  "memory.write",
  "memory.upsert",
  "docs.ingest",
  "embeddings.index",
  "artifacts.create",
  "documents.create",
  "presentations.create",
  "obsidian.append",
]);

const BARE_HOST_PORT_PATTERN = /^(?:[^\s/?#:@[\]]+|\[[0-9a-f:.]+\]):\d+(?:[/?#]|$)/iu;

function tryParseHostname(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

function extractHostCandidates(args?: Record<string, unknown>): string[] {
  if (!args) {
    return [];
  }
  const values: string[] = [];
  const pushIfString = (value: unknown): void => {
    if (typeof value === "string" && value.trim()) {
      values.push(value.trim());
    }
  };

  pushIfString(args.url);
  pushIfString(args.host);
  pushIfString(args.target);
  pushIfString(args.origin);
  pushIfString(args.domain);

  // SECURITY (codex finding #22): Matrix/Mattermost (and other channel)
  // delivery paths accept attachments whose `url` is fetched gateway-side
  // before the upload to the chat provider. The per-grant `allowedHosts`
  // constraint must apply to those URLs too, otherwise a `channel.send`
  // grant becomes a hidden network-read primitive that exfiltrates internal
  // response bodies via the chat upload. We also visit `files[].url` for the
  // same reason.
  for (const collectionKey of ["attachments", "files", "cookies"] as const) {
    const collection = args[collectionKey];
    if (Array.isArray(collection)) {
      for (const item of collection) {
        if (item && typeof item === "object") {
          const record = item as Record<string, unknown>;
          pushIfString(record.url);
          pushIfString(record.href);
          pushIfString(record.downloadUrl);
          pushIfString(record.origin);
          pushIfString(record.domain);
          pushIfString(record.host);
        }
      }
    }
  }

  const hosts = new Set<string>();
  for (const value of values) {
    // A bare `host:port` ("localhost:3000") parses as a URL whose *scheme* is
    // the host and whose hostname is empty. Read it as an authority instead so
    // the real host is what allowedHosts is checked against.
    const authority = BARE_HOST_PORT_PATTERN.test(value) ? tryParseHostname(`http://${value}`) : undefined;
    if (authority) {
      hosts.add(authority);
      continue;
    }
    try {
      hosts.add(new URL(value).hostname.toLowerCase());
    } catch {
      hosts.add(value.replace(/^\./u, "").toLowerCase());
    }
  }
  return [...hosts];
}

// Test-only export so the codex #22 regression suite can exercise the
// attachment-walking behaviour without standing up an engine instance.
export const extractHostCandidatesForTests = extractHostCandidates;

async function extractGrantHostCandidates(
  request: Pick<ToolAccessEvaluateRequest, "toolName" | "args" | "workspaceId">,
  storage?: AsyncStorage,
  firecrawl?: FirecrawlOperatorEndpoint,
): Promise<{ hosts: string[]; blockedReason?: string }> {
  const connection = await resolveGrantIntegrationConnection(request, storage);
  const args = request.args;
  if (request.toolName === "channel.send" && !connection) {
    return { hosts: [], blockedReason: "grant host constraints require a canonical channel connection" };
  }
  const ntfySend = request.toolName === "channel.send" && connection?.key === "ntfy";
  const matrixAction =
    (request.toolName === "channel.send" ||
      request.toolName === "channel.react" ||
      request.toolName === "channel.unsend") &&
    connection?.key === "matrix";
  if (
    (ntfySend || matrixAction) &&
    (connection.kind !== "channel" ||
      (connection.workspaceId !== undefined && connection.workspaceId !== request.workspaceId))
  ) {
    return {
      hosts: [],
      blockedReason: `grant host constraints rejected the ${ntfySend ? "ntfy" : "matrix"} connection scope`,
    };
  }
  // ntfy encodes target as a topic path; it never selects the network origin.
  // Use the same canonical base URL/default as the executor, retaining every
  // attachment and other URL constraint. Execution rechecks the grant as well.
  // Matrix room ids (!room:server) never select the network origin; the configured
  // homeserver is the only outbound host for send, react and redact.
  const candidates = extractHostCandidates(ntfySend || matrixAction ? { ...args, target: undefined } : args);
  if (matrixAction) {
    const configured = connection.config.homeserverUrl;
    let homeserver: URL;
    try {
      homeserver = new URL(typeof configured === "string" ? configured.trim() : "");
    } catch {
      return { hosts: [], blockedReason: "grant host constraints require a valid Matrix homeserver URL" };
    }
    if (!["http:", "https:"].includes(homeserver.protocol) || !homeserver.hostname) {
      return { hosts: [], blockedReason: "grant host constraints require an HTTP Matrix homeserver URL" };
    }
    candidates.push(homeserver.hostname.toLowerCase());
  }
  if (ntfySend) {
    const configured = connection.config.baseUrl;
    const baseUrl = typeof configured === "string" && configured.trim() ? configured.trim() : "https://ntfy.sh";
    let endpoint: URL;
    try {
      endpoint = new URL(baseUrl);
    } catch {
      return { hosts: [], blockedReason: "grant host constraints require a valid ntfy endpoint" };
    }
    if (!["http:", "https:"].includes(endpoint.protocol) || !endpoint.hostname) {
      return { hosts: [], blockedReason: "grant host constraints require an HTTP ntfy endpoint" };
    }
    candidates.push(endpoint.hostname.toLowerCase());
  }
  if (request.toolName === "browser.search") {
    candidates.push(
      ...extractOutboundHostCandidates(request, firecrawl).flatMap((target) => extractHostCandidates({ url: target })),
    );
  }
  if (readDocsIngestSourceTypeIfValid(request) === "url" && typeof args?.source === "string") {
    candidates.push(...extractHostCandidates({ url: args.source }));
  }
  candidates.push(...resolveFixedOutboundHostsForTool(request.toolName, connection?.key));
  return { hosts: [...new Set(candidates)] };
}

async function resolveGrantIntegrationConnection(
  request: Pick<ToolAccessEvaluateRequest, "args">,
  storage?: AsyncStorage,
): Promise<IntegrationConnection | undefined> {
  const connectionId = request.args?.connectionId;
  if (typeof connectionId !== "string" || !connectionId.trim()) {
    return undefined;
  }
  try {
    return await storage?.integrationConnections?.get(connectionId.trim());
  } catch {
    return undefined;
  }
}

function extractPathCandidates(args?: Record<string, unknown>): string[] {
  if (!args) {
    return [];
  }
  const listed = Array.isArray(args.paths) ? args.paths : [];
  return [args.path, args.from, args.to, args.relativePath, args.outputPath, args.cwd, ...listed]
    .map((value) => (typeof value === "string" ? value.trim() : ""))
    .filter(Boolean);
}

function extractGrantPathCandidates(request: Pick<ToolAccessEvaluateRequest, "toolName" | "args">): string[] {
  const args = request.args;
  // A scoped staging grant requires explicit operands. Generic aliases cannot
  // authorize the executor's whole-directory fallback.
  const gitFolder = isGitTool(request.toolName) ? requestedGitFolder(args) : undefined;
  if (request.toolName === "git.add") {
    return gitFolder ? readGitAddPaths(args?.paths).map((entry) => path.resolve(gitFolder, entry)) : [];
  }
  // Every other git tool acts on the repository around its folder, so a default folder counts as well.
  const candidates = gitFolder
    ? [gitFolder, ...extractPathCandidates({ ...args, cwd: undefined }).map((entry) => path.resolve(gitFolder, entry))]
    : extractPathCandidates(args);
  if (readDocsIngestSourceTypeIfValid(request) === "file" && typeof args?.source === "string" && args.source.trim()) {
    candidates.push(args.source.trim());
  }
  return [...new Set(candidates)];
}

function extractReadPathCandidates(request: ToolAccessEvaluateRequest): string[] {
  const args = request.args;
  if (!args) {
    return [];
  }
  if (
    request.toolName === "fs.read" ||
    request.toolName === "file.read_range" ||
    request.toolName === "file.find" ||
    request.toolName === "code.search" ||
    request.toolName === "code.search_files" ||
    request.toolName === "fs.list" ||
    request.toolName === "fs.stat"
  ) {
    return typeof args.path === "string" ? [args.path] : [];
  }
  if (request.toolName === "fs.copy") {
    return typeof args.from === "string" ? [args.from] : [];
  }
  if (readDocsIngestSourceType(request) === "file") {
    return typeof args.source === "string" ? [args.source] : [];
  }
  return [];
}

function readDocsIngestSourceType(
  request: Pick<ToolAccessEvaluateRequest, "toolName" | "args">,
): IngestionSourceType | undefined {
  if (request.toolName !== "docs.ingest") {
    return undefined;
  }
  return parseIngestionSourceType(request.args?.sourceType);
}

function readDocsIngestSourceTypeIfValid(
  request: Pick<ToolAccessEvaluateRequest, "toolName" | "args">,
): IngestionSourceType | undefined {
  try {
    return readDocsIngestSourceType(request);
  } catch {
    return undefined;
  }
}

function readDocsIngestBackend(request: Pick<ToolAccessEvaluateRequest, "toolName" | "args">): IngestionBackendName {
  if (request.toolName !== "docs.ingest") {
    return "native";
  }
  return parseIngestionBackend(request.args?.backend);
}

function readDocsIngestBackendIfValid(
  request: Pick<ToolAccessEvaluateRequest, "toolName" | "args">,
): IngestionBackendName | undefined {
  try {
    return readDocsIngestBackend(request);
  } catch {
    return undefined;
  }
}

function requiresExplicitWritePath(toolName: string): boolean {
  return toolName === "fs.delete";
}

const PATH_ARGUMENT_NAMES = ["path", "from", "to", "relativePath", "outputPath", "cwd"] as const;

/**
 * True when the tool's own schema marks a filesystem path argument as required.
 * With an allowedPaths grant, such a call that yields no path candidate must be
 * refused rather than skipping the constraint (fail closed).
 */
function hasRequiredPathArgument(toolDef?: ToolDefinition): boolean {
  const required = toolDef?.argSchema?.required;
  return Array.isArray(required) && required.some((name) => PATH_ARGUMENT_NAMES.some((arg) => arg === name));
}

function requiresExplicitPathForGrantConstraints(toolName: string): boolean {
  return toolName === "browser.screenshot" || toolName === "git.add";
}

function matchesHostAllowlist(host: string, patterns: string[]): boolean {
  const normalizedHost = host.toLowerCase();
  return patterns.some((pattern) => {
    const normalized = pattern.toLowerCase().trim();
    if (!normalized) {
      return false;
    }
    if (normalized === "*") {
      return true;
    }
    if (normalized.startsWith("*.")) {
      const suffix = normalized.slice(1);
      return normalizedHost.endsWith(suffix);
    }
    return normalizedHost === normalized;
  });
}

function getAllowedReadPaths(constraints?: ToolGrantConstraints): string[] {
  if (!constraints) {
    return [];
  }
  return [...(constraints.allowedPaths ?? []), ...getReferenceRootPaths(constraints)];
}

function getReferenceRootPaths(constraints?: ToolGrantConstraints): string[] {
  return (constraints?.referenceRoots ?? []).map((item) => item.rootPath);
}

function isPathWithinAnyRoot(candidate: string, roots: string[]): boolean {
  try {
    const resolvedCandidate = normalizePathForMatch(candidate);
    for (const root of roots) {
      if (root.trim() === "*") {
        return true;
      }
      // Compare with a separator boundary ("/data2" is not inside "/data"), folding case for
      // Windows paths like the write jail does. String-based so it behaves the same on every host.
      if (
        normalizePathVariantsForMatch(root).some(
          (resolvedRoot) => resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(`${resolvedRoot}/`),
        )
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function normalizePathForMatch(value: string): string {
  return foldWindowsPathCase(path.normalize(path.resolve(value)).replaceAll("\\", "/").replace(/\/+$/, ""));
}

/** Windows paths are case-insensitive: fold on a win32 host or for a drive-letter path. */
function foldWindowsPathCase(value: string): string {
  return process.platform === "win32" || /^[A-Za-z]:\//.test(value) ? value.toLowerCase() : value;
}

function normalizePathVariantsForMatch(value: string): string[] {
  const resolvedValue = normalizePathForMatch(value);
  try {
    const realValue = foldWindowsPathCase(
      fs.realpathSync.native(path.resolve(value)).replaceAll("\\", "/").replace(/\/+$/, ""),
    );
    return realValue === resolvedValue ? [resolvedValue] : [resolvedValue, realValue];
  } catch {
    return [resolvedValue];
  }
}

function deny(riskLevel: ToolRiskLevel, code: string, reason: string): AccessEvaluation {
  return {
    allowed: false,
    reasonCodes: [code],
    requiresApproval: false,
    riskLevel,
    policyReason: reason,
  };
}

function withReasonCode(evaluation: AccessEvaluation, code: string): AccessEvaluation {
  return { ...evaluation, reasonCodes: [...evaluation.reasonCodes, code] };
}

function asToolInvokeRequest(value: Record<string, unknown>): ToolInvokeRequest {
  const toolName = String(value.toolName ?? "");
  const agentId = String(value.agentId ?? "");
  const sessionId = String(value.sessionId ?? "");
  const args = (value.args ?? {}) as Record<string, unknown>;
  const workspaceId = value.workspaceId ? String(value.workspaceId) : undefined;
  const taskId = value.taskId ? String(value.taskId) : undefined;
  const runId = value.runId ? String(value.runId) : undefined;
  const trustLevel =
    value.trustLevel === "trusted_operator" ||
    value.trustLevel === "trusted_workspace" ||
    value.trustLevel === "mixed_untrusted" ||
    value.trustLevel === "untrusted_external"
      ? value.trustLevel
      : undefined;
  const sourceAttribution = Array.isArray(value.sourceAttribution)
    ? (value.sourceAttribution as ToolInvokeRequest["sourceAttribution"])
    : undefined;
  const authContext =
    value.authContext && typeof value.authContext === "object" && !Array.isArray(value.authContext)
      ? (value.authContext as ToolInvokeRequest["authContext"])
      : undefined;
  const consentContext =
    value.consentContext && typeof value.consentContext === "object"
      ? {
          operatorId:
            typeof (value.consentContext as Record<string, unknown>).operatorId === "string"
              ? String((value.consentContext as Record<string, unknown>).operatorId)
              : undefined,
          source: (value.consentContext as Record<string, unknown>).source as "ui" | "tui" | "agent" | undefined,
          reason:
            typeof (value.consentContext as Record<string, unknown>).reason === "string"
              ? String((value.consentContext as Record<string, unknown>).reason)
              : undefined,
        }
      : undefined;
  const dryRun = typeof value.dryRun === "boolean" ? value.dryRun : undefined;
  const externalRuntime = typeof value.externalRuntime === "boolean" ? value.externalRuntime : undefined;
  const runtimeSkillApplications = parseRuntimeSkillApplications(value.runtimeSkillApplications);
  const writePathRepair = parseWritePathRepair(value.writePathRepair);
  const presentationGrounding = parsePresentationGrounding(value.presentationGrounding);

  if (!toolName || !agentId || !sessionId) {
    throw new Error("Invalid pending action request payload");
  }

  return {
    toolName,
    args,
    googleReadSignInId: readNonEmptyString(value.googleReadSignInId),
    agentId,
    sessionId,
    turnId: typeof value.turnId === "string" && value.turnId.trim() ? value.turnId : undefined,
    toolRunId: typeof value.toolRunId === "string" && value.toolRunId.trim() ? value.toolRunId : undefined,
    memoryWriteBinding: parseMemoryWriteBinding(value.memoryWriteBinding),
    citadelId: typeof value.citadelId === "string" && value.citadelId.trim() ? value.citadelId : undefined,
    workspaceId,
    taskId,
    runId,
    trustLevel,
    sourceAttribution,
    authContext,
    consentContext,
    permissionProfileId: value.permissionProfileId ? String(value.permissionProfileId) : undefined,
    localOperatorOverrideId: value.localOperatorOverrideId ? String(value.localOperatorOverrideId) : undefined,
    surface:
      value.surface === "chat" ||
      value.surface === "cowork" ||
      value.surface === "code" ||
      value.surface === "tools" ||
      value.surface === "mcp" ||
      value.surface === "all"
        ? value.surface
        : undefined,
    policyContext:
      value.policyContext && typeof value.policyContext === "object"
        ? (value.policyContext as ToolInvokeRequest["policyContext"])
        : undefined,
    dryRun,
    externalRuntime,
    runtimeSkillApplications,
    writePathRepair,
    presentationGrounding,
  };
}

function parseMemoryWriteBinding(value: unknown): ToolInvokeRequest["memoryWriteBinding"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>,
    identifier = (field: string) =>
      typeof row[field] === "string" && Boolean((row[field] as string).trim()) && (row[field] as string).length <= 300;
  if (
    !identifier("workspaceId") ||
    !identifier("sessionId") ||
    !/^[a-f0-9]{64}$/.test(String(row.sessionIncarnation)) ||
    !/^[a-f0-9]{64}$/.test(String(row.upsertKey)) ||
    !["workspace", "session"].includes(String(row.visibility)) ||
    !["trusted_operator", "trusted_workspace", "mixed_untrusted", "untrusted_external"].includes(
      String(row.trustLevel),
    ) ||
    ((row.expectedItemId !== undefined || row.expectedSourceHash !== undefined) &&
      (!identifier("expectedItemId") || !/^[a-f0-9]{64}$/.test(String(row.expectedSourceHash))))
  )
    return undefined;
  const agentNote = parseAgentNoteTarget(row.agentNote);
  // A damaged owner must not turn a private note into a shared memory.
  if (row.agentNote !== undefined && !agentNote) return undefined;
  return {
    workspaceId: String(row.workspaceId),
    sessionId: String(row.sessionId),
    sessionIncarnation: String(row.sessionIncarnation),
    visibility: row.visibility as "workspace" | "session",
    trustLevel: row.trustLevel as NonNullable<ToolInvokeRequest["trustLevel"]>,
    upsertKey: String(row.upsertKey),
    ...(row.expectedItemId
      ? { expectedItemId: String(row.expectedItemId), expectedSourceHash: String(row.expectedSourceHash) }
      : {}),
    ...(agentNote ? { agentNote } : {}),
  };
}

function parseAgentNoteTarget(value: unknown): NonNullable<ToolInvokeRequest["memoryWriteBinding"]>["agentNote"] {
  if (!value || typeof value !== "object") return undefined;
  const { agentId, projectId } = value as Record<string, unknown>;
  return typeof agentId === "string" && agentId.trim() && typeof projectId === "string"
    ? { agentId, projectId }
    : undefined;
}

function parseRuntimeSkillApplications(value: unknown): ToolInvokeRequest["runtimeSkillApplications"] {
  if (!Array.isArray(value)) return undefined;
  const parsed = value
    .map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
      const record = item as Record<string, unknown>;
      if (
        typeof record.skillId !== "string" ||
        typeof record.treeSha256 !== "string" ||
        typeof record.instructionSha256 !== "string" ||
        !Array.isArray(record.modules) ||
        !record.modules.every((module) => typeof module === "string")
      ) {
        return undefined;
      }
      return {
        skillId: record.skillId,
        treeSha256: record.treeSha256,
        instructionSha256: record.instructionSha256,
        modules: [...record.modules] as string[],
      };
    })
    .filter((item): item is NonNullable<typeof item> => Boolean(item));
  return parsed.length > 0 ? parsed : undefined;
}

function parseWritePathRepair(value: unknown): ToolInvokeRequest["writePathRepair"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.originalPath !== "string" ||
    typeof record.repairedPath !== "string" ||
    !Array.isArray(record.originalReasonCodes) ||
    !record.originalReasonCodes.every((code) => typeof code === "string") ||
    !Array.isArray(record.repairedReasonCodes) ||
    !record.repairedReasonCodes.every((code) => typeof code === "string")
  ) {
    return undefined;
  }
  return {
    originalPath: record.originalPath,
    repairedPath: record.repairedPath,
    originalReasonCodes: [...record.originalReasonCodes] as string[],
    repairedReasonCodes: [...record.repairedReasonCodes] as string[],
  };
}

function parsePresentationGrounding(value: unknown): ToolInvokeRequest["presentationGrounding"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.sourceTermCount !== "number" ||
    !Number.isSafeInteger(record.sourceTermCount) ||
    record.sourceTermCount < 0 ||
    typeof record.matchedSourceTermCount !== "number" ||
    !Number.isSafeInteger(record.matchedSourceTermCount) ||
    record.matchedSourceTermCount < 0 ||
    record.matchedSourceTermCount > record.sourceTermCount
  ) {
    return undefined;
  }
  const sourceUrlCount = parseOptionalNonNegativeInteger(record.sourceUrlCount);
  const matchedSourceUrlCount = parseOptionalNonNegativeInteger(record.matchedSourceUrlCount);
  if (
    (record.sourceUrlCount !== undefined && sourceUrlCount === undefined) ||
    (record.matchedSourceUrlCount !== undefined && matchedSourceUrlCount === undefined) ||
    (sourceUrlCount === undefined) !== (matchedSourceUrlCount === undefined) ||
    (sourceUrlCount !== undefined && matchedSourceUrlCount !== undefined && matchedSourceUrlCount > sourceUrlCount)
  ) {
    return undefined;
  }
  return {
    sourceTermCount: record.sourceTermCount,
    matchedSourceTermCount: record.matchedSourceTermCount,
    ...(sourceUrlCount !== undefined ? { sourceUrlCount, matchedSourceUrlCount } : {}),
  };
}

function parseOptionalNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function toPendingApprovalRequestRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const {
    signal: _signal,
    defaultChannelConnectionRevision: _untrustedRevision,
    ...persistable
  } = value as Record<string, unknown>;
  return persistable;
}

// Audit rows persist forever; the live tool result the model sees is bounded
// separately (shell head+tail retention). This projection caps every string
// field — including strings nested in objects and arrays — so tool_invocations
// growth stays bounded regardless of stream retention limits upstream. Depth
// is capped defensively; anything deeper is replaced with a marker rather
// than persisted unbounded.
const AUDIT_RESULT_STRING_LIMIT_BYTES = 8 * 1024;
const AUDIT_RESULT_KEEP_BYTES = 4 * 1024;
const AUDIT_RESULT_MAX_DEPTH = 8;

export function boundAuditResultStrings(result: Record<string, unknown>): Record<string, unknown> {
  return boundAuditValue(result, 0) as Record<string, unknown>;
}

function boundAuditValue(value: unknown, depth: number): unknown {
  if (typeof value === "string") {
    if (Buffer.byteLength(value, "utf8") <= AUDIT_RESULT_STRING_LIMIT_BYTES) {
      return value;
    }
    const split = splitUtf8HeadTail(value, AUDIT_RESULT_KEEP_BYTES, AUDIT_RESULT_KEEP_BYTES);
    return `${split.head}\n…[audit projection truncated: ${split.omittedBytes} bytes omitted]…\n${split.tail}`;
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (depth >= AUDIT_RESULT_MAX_DEPTH) {
    return "[audit projection truncated: max depth exceeded]";
  }
  if (Array.isArray(value)) {
    let changed = false;
    const bounded = value.map((entry) => {
      const next = boundAuditValue(entry, depth + 1);
      changed ||= next !== entry;
      return next;
    });
    return changed ? bounded : value;
  }
  let changed = false;
  const bounded: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const next = boundAuditValue(entry, depth + 1);
    changed ||= next !== entry;
    bounded[key] = next;
  }
  return changed ? bounded : value;
}
