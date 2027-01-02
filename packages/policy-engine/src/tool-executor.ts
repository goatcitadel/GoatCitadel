/* eslint-disable max-lines -- This established owner exceeds the line limit; decomposition belongs in a separate behavior-preserving tranche. */
import path from "node:path";
import type { Socket } from "node:net";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type {
  BrowserSessionAccessCheck,
  ChangePlanModelToolResult,
  ChangePlanRequest,
  ChatSessionStatusModelProjection,
  DocumentPatchProposalToolInput,
  NotifyRequest,
  ToolGrantRecord,
  ToolInvokeRequest,
  ToolPolicyActorContext,
  ToolPolicyConfig,
} from "@goatcitadel/contracts";
import {
  CAPABILITY_DISCOVERY_LIMITS,
  OPERATOR_ONLY_FEATURE_FLAGS,
  GIT_REPOSITORY_ENV_KEYS,
  buildScrubbedSpawnEnv,
  coerceRetryAfterMs,
  isChangePlanRequest,
  isNativeGoogleTool,
  isObsidianTool,
  isOpenCodeJsonInvocation,
  parseCapabilityExplanationArgs,
  parseOpenCodeRunOutput,
  redactSecretText,
  splitUtf8HeadTail,
  truncateUtf8Bytes,
} from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import { hasVerifiedApprovalBypass } from "./approval-bypass.js";
import type { GoogleFilePort } from "./tool-executor/google-workspace-common.js";
import type { PreparedGoogleMail } from "./tool-executor/google-mail-compose.js";
import {
  assertReadPathAllowed,
  assertWritePathInJail,
  isWithinAnyRoot,
  resolveReadPathAccess,
} from "./sandbox/path-jail.js";
import { assertToolWritePath, toolReadableWriteRoots, withExecutionWriteAdmission } from "./sandbox/tool-write-gate.js";
import { resolveExecutionWriteAdmission } from "./tool-executor/outside-root-write-admission.js";
import { assertHostAllowed, fetchAllowlistedOnce, redactUrlForError } from "./sandbox/network-guard.js";
import {
  assertSafeRedirectTransition,
  HttpMutationOutcomeUnknownError,
  isHttpRequestSafeToRetry,
} from "./sandbox/http-request-policy.js";
import { executeBrowserTool, isBrowserToolName } from "./browser-tools.js";
import { scanBrowserContentGuard } from "./browser-content-guard.js";
import type { ResolveOfficialSearchCredential } from "./research-search-official-providers.js";
import type { FirecrawlOperatorEndpoint } from "./firecrawl-endpoint.js";
import { readCodeModeRequestArgs } from "./tool-executor/code-mode-request-args.js";
import { collectLeakDetections, sanitizeForModel } from "./tool-security.js";
import { matchesToolPattern } from "./tool-patterns.js";
import { isRememberedGrant } from "./remembered-grant.js";
import { parseCapabilityDescribeArgs, parseCapabilitySearchArgs } from "./capability-search-args.js";
import {
  BROWSER_ERRAND_TOOL_NAME,
  DESKTOP_ERRAND_TOOL_NAME,
  CHANGE_REQUEST_TOOL_NAME,
  CODE_MODE_REQUEST_TOOL_NAME,
  RUNTIME_CONFIGURATION_TARGET_IDS,
  RUNTIME_CONFIGURE_TOOL_NAME,
  type RuntimeConfigurationTargetId,
} from "./tool-registry.js";
import type { AcquireLocalEmbeddingLease, PrepareEmbeddingUsageDispatch } from "./local-embeddings.js";
import { classifyShellRisk } from "./sandbox/shell-risk-gate.js";
import {
  detectShellScriptSyntax,
  formatShellScriptSyntaxError,
  parseExecFileCommand,
} from "./sandbox/shell-command-syntax.js";
import { resolveShellExecTimeout } from "./tool-executor/shell-timeout.js";
import {
  assertGitRepositoryAllowed,
  gitCommandGuards,
  requestedGitFolder,
} from "./tool-executor/git-working-folder.js";
import { captureBackgroundProcessIdentity } from "./tool-executor/background-process-identity.js";
import { ShellOutputCapture, type CapturedShellOutput } from "./tool-executor/shell-output-capture.js";
import {
  BACKGROUND_OUTPUT_FINISHED_LIMIT,
  captureBackgroundOutput,
  readBackgroundOutput,
} from "./tool-executor/background-output.js";
import {
  killBackgroundProcess,
  registerBackgroundProcess,
  forceTerminateShellProcessTree,
  terminateShellProcessTree,
} from "./tool-executor/background-processes.js";
import { executeArtifactTool, isArtifactToolName } from "./tool-executor/artifact-executor.js";
import type { PreparePresentationVisuals } from "./presentation-visual-runtime.js";
import {
  executeCommsTool,
  type ChannelEnvSecretRequest,
  type ChannelEnvSecretResolution,
} from "./tool-executor/comms-executor.js";
import {
  executeRoutedContextTool,
  isRoutedContextToolName,
  listAvailableRoutedContextTools,
} from "./tool-executor/context-executor.js";
import { noteChatWork, type ChatWorkHooks } from "./tool-executor/chat-work-hooks.js";
import { executeFilesystemTool, isFilesystemToolName } from "./tool-executor/filesystem-executor.js";
import { executeKnowledgeTool, isKnowledgeToolName } from "./tool-executor/knowledge-executor.js";
import { executeDocumentHelperTool, isDocumentHelperToolName } from "./tool-executor/document-helpers-executor.js";
import {
  executeScheduleManage,
  executeSubagentFanout,
  executeSubmitWorkResult,
} from "./tool-executor/schedule-agent-executor.js";
export {
  killAllBackgroundProcesses,
  killBackgroundProcess,
  killTurnBackgroundProcesses,
} from "./tool-executor/background-processes.js";
export {
  cleanupRecoveredBackgroundProcess,
  readBackgroundProcessIdentity,
  type BackgroundProcessIdentity,
  type RecoveredProcessCleanupOutcome,
} from "./tool-executor/background-process-identity.js";
export type { ChatWorkHooks, ShareableOfficialSearch } from "./tool-executor/chat-work-hooks.js";
export { parseWecomTarget } from "./tool-executor/wecom-client.js";
export { qqbotPassiveReplyLimit } from "./tool-executor/qqbot-client.js";
export { resolveFixedOutboundHostsForTool } from "./tool-executor/fixed-outbound-hosts.js";
const execFileAsync = promisify(execFile);
/** A commit runs the repository's hooks, which often lint or test, so it gets the longest limit shell.exec allows. */
const GIT_COMMIT_TIMEOUT_MS = 900_000;
/** The package-script tools run without an approval, so a longer run belongs in shell.exec. */
const PACKAGE_SCRIPT_TIMEOUT_MS = 120_000;
const SHELL_EXEC_DEFAULT_TIMEOUT_MS = 20000;
const SHELL_EXEC_MAX_BUFFER_BYTES = 1024 * 1024;
const GIT_DIFF_SNIPPET_BYTES = 12_000;
const GIT_DIFF_ERROR_BYTES = 4_000;
// How long a command that exited or was killed may wait for its stdout/stderr to reach EOF
// before the executor destroys the streams: a background descendant can hold them open.
const SHELL_STDIO_CLOSE_GRACE_MS = 2_000;
const SHELL_HELD_PIPES_NOTE =
  "Output streams were still held by a background process after the command exited; stopped reading.";
let shellExecTimeoutMs = SHELL_EXEC_DEFAULT_TIMEOUT_MS;
let shellStdioCloseGraceMs = SHELL_STDIO_CLOSE_GRACE_MS;

/**
 * Test-only override for the shell.exec hard-kill timeout. Production keeps the
 * 20s default; tests use this to exercise the timeout/tree-kill path quickly.
 * Pass no argument (or the default) to restore the production value.
 */
export function setShellExecTimeoutMsForTesting(ms: number = SHELL_EXEC_DEFAULT_TIMEOUT_MS): void {
  shellExecTimeoutMs = Math.max(1, Math.floor(ms));
}

/**
 * Test-only override for the grace the executor gives a command's output streams
 * to close after the command exits or is killed. Pass no argument to restore the
 * production value.
 */
export function setShellStdioCloseGraceMsForTesting(ms: number = SHELL_STDIO_CLOSE_GRACE_MS): void {
  shellStdioCloseGraceMs = Math.max(1, Math.floor(ms));
}

const MAX_HTTP_REDIRECTS = 5;
const HTTP_REQUEST_TIMEOUT_MS = 20_000;
const HTTP_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_HTTP_RETRIES = 2;
const MAX_HTTP_RETRY_DELAY_MS = 50;
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 502, 503, 504]);
// Post-scrub retention bounds per stream. Large enough that the gateway's
// tool-artifact virtualization (12 KB threshold) engages and preserves the
// full window as an artifact; head+tail because build/test logs put the
// verdict at the end.
const SHELL_OUTPUT_KEEP_HEAD_BYTES = 16 * 1024;
const SHELL_OUTPUT_KEEP_TAIL_BYTES = 32 * 1024;
let shellOutputKeepHeadBytes = SHELL_OUTPUT_KEEP_HEAD_BYTES;
let shellOutputKeepTailBytes = SHELL_OUTPUT_KEEP_TAIL_BYTES;

/**
 * Test-only override for the shell output retention bounds. Production keeps
 * the 16 KiB head + 32 KiB tail defaults; tests shrink them so truncation is
 * exercised with small, fast child-process output (large real output is
 * pathologically slow under the instrumented test runner). Pass no arguments
 * to restore the production values.
 */
export function setShellOutputRetentionBytesForTesting(
  headBytes: number = SHELL_OUTPUT_KEEP_HEAD_BYTES,
  tailBytes: number = SHELL_OUTPUT_KEEP_TAIL_BYTES,
): void {
  shellOutputKeepHeadBytes = Math.max(1, Math.floor(headBytes));
  shellOutputKeepTailBytes = Math.max(1, Math.floor(tailBytes));
}

export type { ChannelEnvSecretRequest, ChannelEnvSecretResolution };

export interface ToolExecutorRuntimeHooks extends ChatWorkHooks {
  /** Provided only for a verified, one-use approval by the policy engine. */
  executeExactChatAutoFileMutation?: () => Promise<Record<string, unknown>>;
  /** A Gateway-verified reader that enforces project containment at every actual open. */
  executeScopedChatAutoRead?: () => Promise<Record<string, unknown>>;
  executeManagedChatFile?: () => Promise<Record<string, unknown>>;
  /** Revalidate after executor preparation and again after the ordinary spawn preconditions. */
  assertExecutionCurrent?: () => Promise<void>;
  /**
   * Gateway-owned, session-scoped read of a chat attachment's stored bytes for the document helpers: the window
   * the call needs, with `totalBytes` set when only that window was read.
   */
  readAttachmentBytes?: (
    request: ToolInvokeRequest,
    attachmentId: string,
    window: { start: number; maxBytes: number },
  ) => Promise<{ fileName: string; mimeType: string; bytes: Buffer; totalBytes?: number }>;
  /**
   * Gateway-owned eligibility for writes outside every write root (an ordinary
   * interactive session, not a delegated child, A2A peer, or mesh node). Absent
   * means ineligible, so outside-root writes stay blocked.
   */
  resolveOutsideRootWriteEligibility?: (
    request: Pick<ToolInvokeRequest, "sessionId" | "workspaceId" | "agentId" | "policyContext">,
  ) => Promise<boolean>;
  /** Read-only, server-scoped callable metadata. Discovery never grants invocation authority. */
  searchCapabilities?: (request: ToolInvokeRequest) => Promise<Record<string, unknown>>;
  /** Read-only schema of one callable, policy-allowed tool. Describing never grants invocation authority. */
  describeCapability?: (request: ToolInvokeRequest) => Promise<Record<string, unknown>>;
  showCanvasWidget?: (request: ToolInvokeRequest) => Promise<Record<string, unknown>>;
  generateChatVideo?: (request: ToolInvokeRequest) => Promise<Record<string, unknown>>;
  generateChatImage?: (
    request: ToolInvokeRequest,
    beforeExternalSideEffect?: () => void | Promise<void>,
  ) => Promise<Record<string, unknown>>;
  /** Read-only scoped capability/setup explanations. Never grants invocation authority. */
  explainCapabilities?: (request: ToolInvokeRequest) => Promise<Record<string, unknown>>;
  /** Read-only exact-byte skill content; Gateway revalidates callable state and tree integrity. */
  readSkill?: (request: ToolInvokeRequest) => Promise<Record<string, unknown>>;
  /** Gateway-owned, session-scoped reads of persisted tool output. */
  readToolArtifact?: (request: ToolInvokeRequest) => Promise<Record<string, unknown>>;
  /**
   * Acquire a request-scoped runtime lease only when the resolved embedding
   * transport is the configured local llama.cpp service.
   */
  acquireLocalEmbeddingLease?: AcquireLocalEmbeddingLease;
  prepareEmbeddingUsageDispatch?: PrepareEmbeddingUsageDispatch;
  searchMemory?: (request: ToolInvokeRequest) => Promise<Record<string, unknown>>;
  prepareMemoryWrite?: (request: ToolInvokeRequest) => Promise<NonNullable<ToolInvokeRequest["memoryWriteBinding"]>>;
  writeMemory?: import("./tool-executor/knowledge-executor.js").KnowledgeExecutorDeps["writeMemory"];
  writeAgentNote?: import("./tool-executor/knowledge-executor.js").KnowledgeExecutorDeps["writeAgentNote"];
  assertBrowserSessionAccess?: (check: BrowserSessionAccessCheck) => void | Promise<void>;
  /** Resolve protected official-search credentials at execution time, before environment fallback. */
  resolveCredential?: ResolveOfficialSearchCredential;
  /** Resolve the keychain-held Firecrawl key at execution time, before environment fallback. */
  resolveFirecrawlCredential?: (baseUrl: string) => Promise<string | undefined>;
  /** The operator's Firecrawl endpoint; when present, tool arguments cannot name another one. */
  resolveFirecrawlEndpoint?: () => FirecrawlOperatorEndpoint;
  /** Resolve a protected approval action bearer only inside the native comms provider adapter. */
  resolveApprovalActionTokenSecret?: (secretRef: string) => string;
  /** Remove a protected approval action bearer after a terminal provider outcome. */
  deleteApprovalActionTokenSecret?: (secretRef: string) => void;
  /** Revalidate authenticated callback ingress immediately before a protected provider send. */
  isApprovalActionConnectorReady?: (connectionId: string) => Promise<boolean>;
  /**
   * Gateway-owned Google sign-in for the Gmail and Calendar tools: checks the connection's
   * capability switch and granted scope, refreshes before expiry, and returns an access token.
   * Absent means no native Google sign-in, so those tools stay unavailable.
   */
  resolveGoogleWorkspaceAccessToken?: (input: {
    connectionId: string;
    toolName: string;
    signInId?: string;
    args?: Record<string, unknown>;
  }) => Promise<string>;
  captureGoogleWorkspaceSource?: (
    request: ToolInvokeRequest,
    source: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  resolveGoogleWorkspacePreparedMail?: (request: ToolInvokeRequest) => Promise<PreparedGoogleMail | undefined>;
  createGoogleWorkspaceFilePort?: (request: ToolInvokeRequest) => GoogleFilePort;
  /**
   * Reads the key a channel connection saved in secure storage, so a real send uses the key and never the
   * reference kept in the connection config. It is told which connection the send is for and reads only a key saved
   * for that connection. Absent means a send that needs a saved key fails before any request.
   */
  resolveChannelConnectionSecret?: (connectionId: string, secretRef: string) => string | undefined;
  /**
   * Reads the variable a channel connection names for a secret, so a real send never reads `process.env` by a name
   * the connection config chose. The Gateway answers with the value only when its name rule allows that name, or with a
   * plain refusal that holds neither the name nor a value. Absent means a send that needs a variable fails as missing.
   */
  resolveChannelEnvSecret?: (input: ChannelEnvSecretRequest) => ChannelEnvSecretResolution;
  /** Called at the concrete provider or irreversible mutation boundary. */
  beforeExternalSideEffect?: () => void | Promise<void>;
  /**
   * Final process-local precondition for the five cwd-bearing builtin process
   * tools. The executor awaits it after command/cwd resolution and immediately
   * before spawn/execFile; it is never serialized into a tool request.
   */
  beforeProcessSpawn?: (boundary: ToolProcessSpawnBoundary) => void | Promise<void>;
  /**
   * Impure `schedule.manage` fulfillment. The cron mutation (create/list/cancel
   * an `agent_turn` job) lives in the gateway, not this pure package, so the
   * executor delegates back through this hook — mirroring how browser session
   * access is delegated via {@link assertBrowserSessionAccess}. The gateway
   * implementation forces `action:"agent_turn"`, persists the creator actor from
   * `policyContext` onto the job, and enforces the anti-recursion bounds
   * (per-creator cap, ≥15min interval floor, depth-1 chain cap). When the hook is
   * absent the tool is unfulfillable and `schedule.manage` raises a clear error.
   */
  scheduleManage?: (
    args: Record<string, unknown>,
    policyContext: ToolPolicyActorContext | undefined,
  ) => Promise<Record<string, unknown>>;
  /**
   * Impure `agent.fanout` fulfillment (R3-8). Spawning delegated child turns
   * lives in the gateway (it needs the active turn's prepared context), so the
   * executor delegates the whole invoke request back through this hook —
   * mirroring {@link scheduleManage}. The gateway implementation resolves the
   * fan-out executor registered for the request's session, enforces the
   * ≤3-subtask cap, floors every child to `subagentPolicy:"off"` and
   * `orchestrationEnabled:false` (no recursion by construction), and returns
   * the aggregated per-subtask results. When the hook is absent the tool is
   * unfulfillable and `agent.fanout` raises a clear error.
   */
  subagentFanout?: (request: ToolInvokeRequest) => Promise<Record<string, unknown>>;
  /**
   * Gateway-owned `browser.errand` run: the Gateway drives its own visible Chrome window, asks through Gateway approvals
   * before risky steps, and returns the errand outcome. Absent means errands are unavailable in this runtime.
   */
  runBrowserErrand?: (request: ToolInvokeRequest) => Promise<Record<string, unknown>>;
  runDesktopErrand?: (request: ToolInvokeRequest) => Promise<Record<string, unknown>>;
  /** Gateway-owned access to the connected Obsidian vault. Absent means its note tools are unavailable in this runtime. */
  runObsidianTool?: (
    request: ToolInvokeRequest,
    beforeExternalSideEffect?: () => void | Promise<void>,
  ) => Promise<Record<string, unknown>>;
  /** Gateway-owned canonical status projection used by the model-safe `session.status` tool. */
  getChatSessionStatus?: (sessionId: string) => Promise<ChatSessionStatusModelProjection>;
  previewChatReminder?: (request: ToolInvokeRequest) => Promise<import("@goatcitadel/contracts").ChatReminderPreview>;
  assertOptionalUserInputAvailable?: () => Promise<void>;
  /** Gateway-owned governed attention request; operator-authored rules select external targets. */
  requestNotification?: (request: ToolInvokeRequest, input: NotifyRequest) => Promise<Record<string, unknown>>;
  /** Gateway-bound assistant proposal. The model cannot supply runtime identity or apply the document mutation. */
  proposeDocumentPatch?: (
    request: ToolInvokeRequest,
    input: DocumentPatchProposalToolInput,
  ) => Promise<Record<string, unknown>>;
  /** Record a delegated worker result or approval-gated filesystem scope request. */
  submitWorkResult?: (request: ToolInvokeRequest) => Promise<Record<string, unknown>>;
  /** Gateway-owned secure configuration flow. Secret material must never be returned through this hook. */
  configureRuntime?: (request: ToolInvokeRequest, targetId: RuntimeConfigurationTargetId) => void | Promise<void>;
  /** Plan creation only. The hook must return a model-safe projection without action nonces. */
  requestChangePlan?: (request: ToolInvokeRequest, intent: ChangePlanRequest) => Promise<ChangePlanModelToolResult>;
  /**
   * Gateway-owned run of an operator-approved `code_mode.request`. The executor calls it only when the policy engine
   * stamped `approvedByApprovalId`; the Gateway re-checks the approval and the approved code before it runs.
   */
  runCodeModeRequest?: (request: ToolInvokeRequest) => Promise<Record<string, unknown>>;
  /** Post-authorization, Gateway-owned presentation image generation hook. */
  preparePresentationVisuals?: PreparePresentationVisuals;
}

export type ToolProcessSpawnName = "shell.exec" | "shell.exec_background" | "tests.run" | "lint.run" | "build.run";

export interface ToolProcessSpawnBoundary {
  toolName: ToolProcessSpawnName;
  cwd?: string;
}

export class ToolBeforeProcessSpawnError extends Error {
  public constructor(
    public readonly boundaryCause: unknown,
    public readonly cancelled: boolean,
  ) {
    super(
      cancelled
        ? "Tool process spawn was cancelled before execution."
        : `Tool process spawn precondition failed: ${errorMessage(boundaryCause)}`,
    );
    this.name = "ToolBeforeProcessSpawnError";
  }
}

const SENSITIVE_PATTERNS: readonly RegExp[] = [
  /sk-[a-zA-Z0-9]{20,}/g,
  /key-[a-zA-Z0-9]{20,}/g,
  /Bearer [a-zA-Z0-9._-]{20,}/g,
  /[A-Z_]+=\S{20,}/g,
  /\/etc\/\S+/g,
  /\/home\/[^/]+\/\.[^\s]+/g,
  /C:\\Users\\[^\\]+\\AppData\S*/gi,
];
function scrubSensitiveOutput(text: string): string {
  let scrubbed = text;
  for (const pattern of SENSITIVE_PATTERNS) {
    scrubbed = scrubbed.replace(pattern, "[REDACTED]");
  }
  return scrubbed;
}

/**
 * Bound one already-scrubbed output stream to head+tail retention. Scrub runs
 * over the FULL captured window before this cut so a secret straddling either
 * boundary is already masked.
 */
function boundShellStream(scrubbedText: string, capture?: CapturedShellOutput): { text: string; truncated: boolean } {
  const headTail = capture?.omittedBytes
    ? boundCapturedShellWindow(capture)
    : splitUtf8HeadTail(scrubbedText, shellOutputKeepHeadBytes, shellOutputKeepTailBytes);
  const { head, tail, omittedBytes } = headTail;
  if (omittedBytes === 0) return { text: scrubbedText, truncated: false };
  return {
    text: `${head}\n…[shell output truncated: ${omittedBytes} bytes omitted]…\n${tail}`,
    truncated: true,
  };
}

function boundCapturedShellWindow(capture: CapturedShellOutput): CapturedShellOutput {
  const head = truncateUtf8Bytes(capture.head, shellOutputKeepHeadBytes, "keepStart");
  const tail = truncateUtf8Bytes(capture.tail, shellOutputKeepTailBytes, "keepEnd");
  const omittedBytes =
    capture.omittedBytes + Buffer.byteLength(capture.head + capture.tail) - Buffer.byteLength(head + tail);
  return { head, tail, omittedBytes };
}

function scrubCapturedShellOutput(output: CapturedShellOutput): CapturedShellOutput {
  // The shared redactor runs again on the finished result, but by then the cut may have halved a token it would know.
  const scrub = (text: string) => redactSecretText(scrubSensitiveOutput(text)).value;
  return { ...output, head: scrub(output.head), tail: scrub(output.tail) };
}

function resolveToolActorId(request: ToolInvokeRequest): string {
  return request.policyContext?.authActorId?.trim() || request.consentContext?.operatorId?.trim() || request.agentId;
}

const executeKnowledgeFamily = (
  request: ToolInvokeRequest,
  config: ToolPolicyConfig,
  storage: AsyncStorage,
  runtimeHooks: ToolExecutorRuntimeHooks,
) =>
  executeKnowledgeTool(request, config, storage, {
    ...(runtimeHooks.searchMemory ? { searchMemory: runtimeHooks.searchMemory } : {}),
    ...(runtimeHooks.writeMemory ? { writeMemory: runtimeHooks.writeMemory } : {}),
    ...(runtimeHooks.writeAgentNote ? { writeAgentNote: runtimeHooks.writeAgentNote } : {}),
    ...(runtimeHooks.acquireLocalEmbeddingLease
      ? { acquireLocalEmbeddingLease: runtimeHooks.acquireLocalEmbeddingLease }
      : {}),
    ...(runtimeHooks.prepareEmbeddingUsageDispatch
      ? { prepareEmbeddingUsageDispatch: runtimeHooks.prepareEmbeddingUsageDispatch }
      : {}),
    ...(runtimeHooks.resolveFirecrawlCredential
      ? { resolveFirecrawlCredential: runtimeHooks.resolveFirecrawlCredential }
      : {}),
    ...(runtimeHooks.resolveFirecrawlEndpoint
      ? { resolveFirecrawlEndpoint: runtimeHooks.resolveFirecrawlEndpoint }
      : {}),
    assertReadPathAllowedForRequest,
    fetchAllowlisted,
    resolveExecutionGrantAllowedHosts,
    resolveNetworkAllowlist,
  });

export async function executeTool(
  request: ToolInvokeRequest,
  config: ToolPolicyConfig,
  storage: AsyncStorage,
  runtimeHooks: ToolExecutorRuntimeHooks = {},
): Promise<Record<string, unknown>> {
  const browserContentGuard = scanBrowserContentGuard(request.args);
  if (browserContentGuard.blocked) {
    throw new Error(
      `Browser content guard blocked tool args: ${browserContentGuard.reason ?? "untrusted_content_canary_leak"}.`,
    );
  }

  const argLeakDetections = collectLeakDetections(request.args);
  if (argLeakDetections.length > 0 && (request.authContext?.secretRefs?.length ?? 0) === 0) {
    throw new Error(
      `Tool args contain secret-like material (${argLeakDetections.join(", ")}); resolve secrets at the tool host boundary instead.`,
    );
  }

  // Writes outside every write root reach the write gate only with an
  // admission re-derived from storage (verified folder grant or approve-once).
  const writeConfig = withExecutionWriteAdmission(
    config,
    await resolveExecutionWriteAdmission(request, config, storage, runtimeHooks.resolveOutsideRootWriteEligibility),
  );
  await runtimeHooks.assertExecutionCurrent?.();
  noteChatWork(request, writeConfig.sandbox, runtimeHooks);

  if (runtimeHooks.executeExactChatAutoFileMutation) {
    if (
      !["fs.write", "fs.delete", "project.files.delete"].includes(request.toolName) ||
      !request.approvedByApprovalId
    ) {
      throw new Error("Exact file mutation requires its own approved filesystem invocation.");
    }
    if (request.toolName === "fs.write") {
      assertToolWritePath(required(request.args.path, "path"), writeConfig.sandbox);
    }
    return finalizeToolResult(await runtimeHooks.executeExactChatAutoFileMutation());
  }

  if (request.toolName.startsWith("project.files.")) {
    if (request.toolName === "project.files.delete" || !runtimeHooks.executeManagedChatFile) {
      throw new Error("Managed file operations require their bound Auto execution.");
    }
    return finalizeToolResult(await runtimeHooks.executeManagedChatFile());
  }

  if (runtimeHooks.executeScopedChatAutoRead) {
    await assertReadPathAllowedForRequest(required(request.args.path, "path"), request, config, storage);
    return finalizeToolResult(await runtimeHooks.executeScopedChatAutoRead());
  }

  // browser.errand is not one of the in-memory browser tools: the Gateway runs it in its own window.
  if (request.toolName === BROWSER_ERRAND_TOOL_NAME) {
    if (!runtimeHooks.runBrowserErrand) {
      throw new Error("Browser errands are not available here.");
    }
    return finalizeToolResult(await runtimeHooks.runBrowserErrand(request));
  }
  if (request.toolName === DESKTOP_ERRAND_TOOL_NAME) {
    if (!runtimeHooks.runDesktopErrand) throw new Error("Desktop errands require the Gateway's native host.");
    return finalizeToolResult(await runtimeHooks.runDesktopErrand(request));
  }
  if (isObsidianTool(request.toolName)) {
    if (!runtimeHooks.runObsidianTool) throw new Error("Obsidian notes are not available here.");
    return finalizeToolResult(await runtimeHooks.runObsidianTool(request, runtimeHooks.beforeExternalSideEffect));
  }
  if (isBrowserToolName(request.toolName)) {
    const { shareOfficialSearch } = runtimeHooks;
    const rawResult = await executeBrowserTool(request.toolName, request.args, writeConfig, {
      sessionId: request.sessionId,
      signal: request.signal,
      matchedGrantAllowedHosts: await resolveExecutionGrantAllowedHosts(request, storage),
      fullWebAccess: hasFullWebAccess(request),
      actorId: resolveToolActorId(request),
      ...(request.runId ? { runId: request.runId } : {}),
      assertBrowserSessionAccess: runtimeHooks.assertBrowserSessionAccess,
      resolveCredential: runtimeHooks.resolveCredential,
      resolveFirecrawlCredential: runtimeHooks.resolveFirecrawlCredential,
      resolveFirecrawlEndpoint: runtimeHooks.resolveFirecrawlEndpoint,
      shareOfficialSearch: shareOfficialSearch && ((search) => shareOfficialSearch({ ...search, request })),
    });
    return finalizeToolResult(rawResult);
  }
  if (isFilesystemToolName(request.toolName)) {
    return finalizeToolResult(
      await executeFilesystemTool(request, writeConfig, storage, {
        assertReadPathAllowedForRequest,
      }),
    );
  }
  if (isDocumentHelperToolName(request.toolName)) {
    return finalizeToolResult(
      await executeDocumentHelperTool(request, config, storage, {
        assertReadPathAllowedForRequest,
        ...(runtimeHooks.readAttachmentBytes ? { readAttachmentBytes: runtimeHooks.readAttachmentBytes } : {}),
      }),
    );
  }
  if (isArtifactToolName(request.toolName)) {
    return finalizeToolResult(
      await executeArtifactTool(request.toolName, request.args, writeConfig, {
        request,
        preparePresentationVisuals: runtimeHooks.preparePresentationVisuals,
      }),
    );
  }
  if (isKnowledgeToolName(request.toolName)) {
    return finalizeToolResult(await executeKnowledgeFamily(request, config, storage, runtimeHooks));
  }
  if (isRoutedContextToolName(request.toolName)) {
    return finalizeToolResult(
      await executeRoutedContextTool(request, storage, {
        ...(runtimeHooks.acquireLocalEmbeddingLease
          ? { acquireLocalEmbeddingLease: runtimeHooks.acquireLocalEmbeddingLease }
          : {}),
        ...(runtimeHooks.prepareEmbeddingUsageDispatch
          ? { prepareEmbeddingUsageDispatch: runtimeHooks.prepareEmbeddingUsageDispatch }
          : {}),
      }),
    );
  }
  switch (request.toolName) {
    case "tool_artifact.read": {
      if (!runtimeHooks.readToolArtifact) {
        throw new Error("Stored tool artifact reads are unavailable in this runtime.");
      }
      return finalizeToolResult(await runtimeHooks.readToolArtifact(request));
    }
    case CHANGE_REQUEST_TOOL_NAME: {
      if (!runtimeHooks.requestChangePlan) {
        throw new Error("Change Plan requests are unavailable in this runtime.");
      }
      const intent = readChangePlanIntent(request.args);
      return finalizeToolResult({ ...(await runtimeHooks.requestChangePlan(request, intent)) });
    }
    case CODE_MODE_REQUEST_TOOL_NAME: {
      if (!request.approvedByApprovalId?.trim()) {
        throw new Error("code_mode.request requires an operator approval before it can run.");
      }
      readCodeModeRequestArgs(request.args);
      if (!runtimeHooks.runCodeModeRequest) {
        throw new Error("Code Mode requests are unavailable in this runtime.");
      }
      return finalizeToolResult({ ...(await runtimeHooks.runCodeModeRequest(request)) });
    }
    case RUNTIME_CONFIGURE_TOOL_NAME: {
      const targetId = readRuntimeConfigurationTarget(request.args);
      if (!runtimeHooks.configureRuntime) {
        throw new Error("Secure runtime configuration is unavailable in this runtime.");
      }
      await runtimeHooks.configureRuntime(request, targetId);
      return finalizeToolResult({
        status: "configuration_required",
        configurationRequired: true,
        targetId,
      });
    }
    case "user_input.request": {
      if (!runtimeHooks.assertOptionalUserInputAvailable) throw new Error("Optional user input is unavailable.");
      await runtimeHooks.assertOptionalUserInputAvailable();
      const { title, question } = request.args;
      if (
        Object.keys(request.args).sort().join(",") !== "question,title" ||
        typeof title !== "string" ||
        !title.trim() ||
        title.length > 100 ||
        typeof question !== "string" ||
        !question.trim() ||
        question.length > 1000
      ) {
        throw new Error("Optional input requires only a bounded title and question.");
      }
      return finalizeToolResult({ status: "optional_input_requested", title: title.trim(), question: question.trim() });
    }
    case "video.generate": {
      if (!runtimeHooks.generateChatVideo) throw new Error("Chat video generation requires operator setup.");
      return finalizeToolResult(await runtimeHooks.generateChatVideo(request));
    }
    case "image.generate": {
      if (!runtimeHooks.generateChatImage) throw new Error("Chat image generation is unavailable in this runtime.");
      return finalizeToolResult(await runtimeHooks.generateChatImage(request, runtimeHooks.beforeExternalSideEffect));
    }
    case "canvas.show": {
      if (!runtimeHooks.showCanvasWidget) throw new Error("Canvas is unavailable in this runtime.");
      return finalizeToolResult(await runtimeHooks.showCanvasWidget(request));
    }
    case "capabilities.search": {
      if (!parseCapabilitySearchArgs(request.args)) {
        throw new Error(
          `Capability discovery requires a bounded query, an optional additionalQueries array of up to ${CAPABILITY_DISCOVERY_LIMITS.queries - 1} bounded queries, and an optional limit from 1 to ${CAPABILITY_DISCOVERY_LIMITS.maxResults}.`,
        );
      }
      if (!runtimeHooks.searchCapabilities) throw new Error("Capability discovery is unavailable in this runtime.");
      return finalizeToolResult(await runtimeHooks.searchCapabilities(request));
    }
    case "capabilities.describe": {
      if (!parseCapabilityDescribeArgs(request.args)) {
        throw new Error("Capability describe requires one bounded tool ID.");
      }
      if (!runtimeHooks.describeCapability) throw new Error("Capability describe is unavailable in this runtime.");
      return finalizeToolResult(await runtimeHooks.describeCapability(request));
    }
    case "capabilities.explain": {
      if (!parseCapabilityExplanationArgs(request.args)) {
        throw new Error(
          "Capability explanation requires a bounded query, up to two additional topics, and a limit from 1 to 5.",
        );
      }
      if (!runtimeHooks.explainCapabilities) throw new Error("Capability explanation is unavailable in this runtime.");
      return finalizeToolResult(await runtimeHooks.explainCapabilities(request));
    }
    case "skills.read": {
      const { skillId, relativePath } = request.args;
      if (
        Object.keys(request.args).some((key) => key !== "skillId" && key !== "relativePath") ||
        typeof skillId !== "string" ||
        !skillId.trim() ||
        skillId.length > 256 ||
        (relativePath !== undefined &&
          (typeof relativePath !== "string" || !relativePath.trim() || relativePath.length > 512))
      ) {
        throw new Error("Skill reading requires a bounded skill ID and optional relative path.");
      }
      if (!runtimeHooks.readSkill) throw new Error("Governed skill reading is unavailable in this runtime.");
      return finalizeToolResult(await runtimeHooks.readSkill(request));
    }
    case "chat.reminder.preview":
      if (!runtimeHooks.previewChatReminder) throw new Error("Chat reminder review is unavailable.");
      return finalizeToolResult({ reminderPreview: await runtimeHooks.previewChatReminder(request) });
    case "session.status":
      return finalizeToolResult(
        runtimeHooks.getChatSessionStatus
          ? { ...(await runtimeHooks.getChatSessionStatus(request.sessionId)) }
          : {
              sessionId: request.sessionId,
              status: "unavailable",
              reason: "Gateway session status service is unavailable.",
              attachedContextTools: listAvailableRoutedContextTools(request, storage),
            },
      );
    case "notify.request": {
      if (!runtimeHooks.requestNotification) {
        throw new Error("Notification routing is unavailable in this runtime.");
      }
      const input = readNotifyRequest(request.args);
      return finalizeToolResult(await runtimeHooks.requestNotification(request, input));
    }
    case "document.propose_patch": {
      if (!runtimeHooks.proposeDocumentPatch) {
        throw new Error("Document patch proposals are unavailable in this runtime.");
      }
      return finalizeToolResult(
        await runtimeHooks.proposeDocumentPatch(request, readDocumentPatchProposal(request.args)),
      );
    }
    case "time.now":
      return finalizeToolResult(timeNow());
    case "http.get":
      return finalizeToolResult(await httpGet(request, config, storage));
    case "http.post":
      return finalizeToolResult(await httpPost(request, config, storage, runtimeHooks));
    case "shell.exec":
      return finalizeToolResult(await shellExec(request, config, storage, runtimeHooks));
    case "shell.exec_background":
      return finalizeToolResult(await shellExecBackground(request, config, storage, runtimeHooks));
    case "shell.background_output":
      return finalizeToolResult(shellBackgroundOutput(request));
    case "git.status":
      return finalizeToolResult(await gitStatus(request, config, storage));
    case "git.diff":
      return finalizeToolResult(await gitDiff(request, config, storage));
    case "git.add":
      return finalizeToolResult(await gitAdd(request, config, storage));
    case "git.commit":
      return finalizeToolResult(await gitCommit(request, config, storage));
    case "git.branch.create":
      return finalizeToolResult(await gitBranchCreate(request, config, storage));
    case "git.branch.switch":
      return finalizeToolResult(await gitBranchSwitch(request, config, storage));
    case "git.worktree.create":
      return finalizeToolResult(await gitWorktreeCreate(request, config, storage));
    case "git.worktree.remove":
      return finalizeToolResult(await gitWorktreeRemove(request, config, storage));
    case "tests.run":
      return finalizeToolResult(await runRestricted("test", request, config, storage, runtimeHooks));
    case "lint.run":
      return finalizeToolResult(await runRestricted("lint", request, config, storage, runtimeHooks));
    case "build.run":
      return finalizeToolResult(await runRestricted("build", request, config, storage, runtimeHooks));
    case "schedule.manage":
      return finalizeToolResult(await executeScheduleManage(request, runtimeHooks));
    case "agent.fanout":
      return finalizeToolResult(await executeSubagentFanout(request, runtimeHooks));
    case "submit_work_result":
      return finalizeToolResult(await executeSubmitWorkResult(request, runtimeHooks));
    case "channel.send":
    case "channel.react":
    case "channel.unsend":
    case "webhook.send":
    case "gmail.read":
    case "gmail.send":
    case "smtp.send":
    case "calendar.list":
    case "calendar.create_event":
    case "calendar.respond_event":
    case "discord.send":
    case "discord.react":
    case "discord.unsend":
    case "google-chat.send":
    case "line.send":
    case "mattermost.send":
    case "mattermost.react":
    case "mattermost.unsend":
    case "nextcloud-talk.send":
    case "nextcloud-talk.react":
    case "slack.send":
    case "slack.react":
    case "slack.unsend":
    case "telegram.unsend":
    case "telegram.react":
    case "telegram.send":
    case "teams.send":
    case "whatsapp.send":
    case "whatsapp.react":
    case "zalo.send":
      return finalizeToolResult(
        await executeCommsTool(
          request,
          config,
          storage,
          await resolveExecutionGrantAllowedHosts(request, storage),
          runtimeHooks,
        ),
      );
    default:
      if (isNativeGoogleTool(request.toolName))
        return finalizeToolResult(
          await executeCommsTool(
            request,
            config,
            storage,
            await resolveExecutionGrantAllowedHosts(request, storage),
            runtimeHooks,
          ),
        );
      throw new Error(`Unsupported tool executor: ${request.toolName}`);
  }
}

function changedFeatureFlags(intent: ChangePlanRequest): string[] {
  if (intent.kind !== "runtime_configuration") return [];
  const { change } = intent;
  if (change.operation === "feature_flag") return [change.flag];
  return change.operation === "feature_flags" ? Object.keys(change.flags) : [];
}

function readChangePlanIntent(args: Record<string, unknown>): ChangePlanRequest {
  if (Object.keys(args).length !== 1 || !Object.hasOwn(args, "intent")) {
    throw new Error("change.request accepts only intent.");
  }
  if (!isChangePlanRequest(args.intent)) {
    throw new Error("change.request intent must be an allowlisted bounded Change Plan request.");
  }
  // Memory search embeddings can send memory text off the machine, so only the operator's Settings save may change them.
  if (
    args.intent.kind === "runtime_configuration" &&
    (args.intent.change.operation === "memory_embeddings_configuration" ||
      (args.intent.change.operation === "feature_flags" && args.intent.change.memorySearch !== undefined))
  ) {
    throw new Error("change.request cannot change memory search embeddings; the operator chooses them in Settings.");
  }
  if (changedFeatureFlags(args.intent).some((flag) => OPERATOR_ONLY_FEATURE_FLAGS.has(flag))) {
    throw new Error("change.request cannot change shell commands in Chat; the operator turns them on in Settings.");
  }
  return args.intent;
}

function readRuntimeConfigurationTarget(args: Record<string, unknown>): RuntimeConfigurationTargetId {
  if (Object.keys(args).length !== 1 || !Object.hasOwn(args, "targetId")) {
    throw new Error("runtime.configure accepts only targetId.");
  }
  const targetId = args.targetId;
  if (typeof targetId !== "string" || !(RUNTIME_CONFIGURATION_TARGET_IDS as readonly string[]).includes(targetId)) {
    throw new Error("runtime.configure targetId must identify a supported secure configuration target.");
  }
  return targetId as RuntimeConfigurationTargetId;
}

function readNotifyRequest(args: Record<string, unknown>): NotifyRequest {
  const eventType = args.eventType;
  const title = args.title;
  const message = args.message;
  if (typeof eventType !== "string" || typeof title !== "string" || typeof message !== "string") {
    throw new Error("notify.request requires eventType, title, and message.");
  }
  return { eventType: eventType as NotifyRequest["eventType"], title, message };
}

function readDocumentPatchProposal(args: Record<string, unknown>): DocumentPatchProposalToolInput {
  const targetKind = args.targetKind;
  const targetId = args.targetId;
  const proposedContent = args.proposedContent;
  if (
    (targetKind !== "personal_note" && targetKind !== "generated_artifact") ||
    typeof targetId !== "string" ||
    !targetId.trim() ||
    typeof proposedContent !== "string"
  ) {
    throw new Error("document.propose_patch requires targetKind, targetId, and proposedContent.");
  }
  const baseRevision = args.baseRevision;
  if (baseRevision !== undefined && (!Number.isInteger(baseRevision) || (baseRevision as number) < 1)) {
    throw new Error("document.propose_patch baseRevision must be a positive integer.");
  }
  const baseContentHash = args.baseContentHash;
  if (
    baseContentHash !== undefined &&
    (typeof baseContentHash !== "string" || !/^[a-f0-9]{64}$/u.test(baseContentHash))
  ) {
    throw new Error("document.propose_patch baseContentHash must be a SHA-256 hash.");
  }
  return {
    targetKind,
    targetId: targetId.trim(),
    proposedContent,
    ...(baseRevision === undefined ? {} : { baseRevision: baseRevision as number }),
    ...(baseContentHash === undefined ? {} : { baseContentHash }),
  };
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

function hasFullWebAccess(request: ToolInvokeRequest): boolean {
  return isFullWebAccessEligibleTool(request.toolName) && request.policyContext?.fullWebAccess !== false;
}

function resolveNetworkAllowlist(request: ToolInvokeRequest, config: ToolPolicyConfig): string[] {
  return hasFullWebAccess(request) ? [...config.sandbox.networkAllowlist, "*"] : config.sandbox.networkAllowlist;
}

function timeNow() {
  const now = new Date();
  return {
    iso: now.toISOString(),
    local: now.toString(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    epochMs: now.getTime(),
  };
}

async function httpGet(request: ToolInvokeRequest, config: ToolPolicyConfig, storage?: AsyncStorage) {
  const args = request.args;
  const url = required(args.url, "url");
  const res = await fetchAllowlisted(
    url,
    { method: "GET" },
    resolveNetworkAllowlist(request, config),
    request.signal,
    await resolveExecutionGrantAllowedHosts(request, storage),
  );
  const text = await res.response.text();
  return {
    url: res.finalUrl,
    status: res.response.status,
    contentType: res.response.headers.get("content-type") ?? undefined,
    byteLength: Buffer.byteLength(text, "utf8"),
    body: text,
    bodySnippet: text.slice(0, 4000),
  };
}

async function httpPost(
  request: ToolInvokeRequest,
  config: ToolPolicyConfig,
  storage: AsyncStorage | undefined,
  runtimeHooks: ToolExecutorRuntimeHooks,
) {
  const args = request.args;
  const url = required(args.url, "url");
  const body = JSON.stringify(args.body ?? {});
  const allowlist = config.sandbox.networkAllowlist;
  const grantAllowlist = await resolveExecutionGrantAllowedHosts(request, storage);
  assertHostAllowed(url, allowlist);
  if (grantAllowlist && grantAllowlist.length > 0) {
    assertHostAllowed(url, grantAllowlist);
  }
  if (request.signal?.aborted) {
    throw request.signal.reason instanceof Error
      ? request.signal.reason
      : new Error("http.post aborted before dispatch");
  }
  // A failed durable marker proves this HTTP transport never started. Keep it
  // outside the post-dispatch uncertainty mapping below.
  await runtimeHooks.beforeExternalSideEffect?.();
  try {
    const res = await fetchAllowlisted(
      url,
      { method: "POST", headers: { "Content-Type": "application/json" }, body },
      allowlist,
      request.signal,
      grantAllowlist,
    );
    const text = await res.response.text();
    const externalOutcomeUnknown = RETRYABLE_HTTP_STATUSES.has(res.response.status) || res.response.status >= 500;
    return {
      url: res.finalUrl,
      status: res.response.status,
      contentType: res.response.headers.get("content-type") ?? undefined,
      byteLength: Buffer.byteLength(text, "utf8"),
      body: text,
      bodySnippet: text.slice(0, 4000),
      ...(externalOutcomeUnknown ? { externalOutcome: "unknown_after_send", manualReconciliationRequired: true } : {}),
    };
  } catch (error) {
    if (error instanceof HttpMutationOutcomeUnknownError) {
      throw error;
    }
    throw new HttpMutationOutcomeUnknownError("http.post", error);
  }
}

async function shellExec(
  request: ToolInvokeRequest,
  config: ToolPolicyConfig,
  storage: AsyncStorage,
  runtimeHooks: ToolExecutorRuntimeHooks,
) {
  const args = request.args;
  const timeoutMs = resolveShellExecTimeout(args.timeoutMs, shellExecTimeoutMs);
  const command = required(args.command, "command");
  assertNoShellScriptSyntax(request.toolName, command);
  const cwd = await resolveOptionalCwd(args.cwd, request, config, storage);
  const shellRisk = classifyShellRisk(command, config.sandbox.riskyShellPatterns);
  const approvalBypass = await hasVerifiedApprovalBypass(request, storage);
  if (shellRisk.risky && config.sandbox.requireApprovalForRiskyShell && !approvalBypass) {
    throw new Error(
      `Risky shell command requires approval (matched pattern: ${shellRisk.matchedPattern ?? "unknown"})`,
    );
  }
  const parsed = parseExecFileCommand(command);
  const executable = resolveExecutableCommand(parsed.file, parsed.args);
  await assertBeforeProcessSpawn(runtimeHooks, request, "shell.exec", cwd);
  const outcome = await runShellExecToCompletion(
    "shell.exec",
    executable,
    cwd,
    request.signal,
    buildModelSpawnEnv(config),
    timeoutMs,
  );
  const redactedStdout = scrubCapturedShellOutput(outcome.stdout);
  const redactedStderr = scrubCapturedShellOutput(outcome.stderr);
  const externalAgent = isOpenCodeJsonInvocation(parsed.file, parsed.args)
    ? parseOpenCodeRunOutput(redactedStdout.head + redactedStdout.tail)
    : undefined;
  const stdout = boundShellStream(redactedStdout.head, redactedStdout);
  const stderr = boundShellStream(redactedStderr.head, redactedStderr);
  return {
    command,
    cwd,
    executable: parsed.file,
    argv: parsed.args,
    timeoutMs,
    ...(externalAgent ? { externalAgent } : {}),
    ...(typeof outcome.pid === "number" ? { pid: outcome.pid } : {}),
    stdout: stdout.text,
    stderr: stderr.text,
    ...(stdout.truncated ? { stdoutTruncated: true } : {}),
    ...(stderr.truncated ? { stderrTruncated: true } : {}),
    exitCode: outcome.exitCode,
    envScrubbed: true,
  };
}

interface ShellExecOutcome {
  /** Set when the tool ended the command, rather than the command ending by itself. */
  stopped?: "timeout" | "abort";
  pid?: number;
  stdout: CapturedShellOutput;
  stderr: CapturedShellOutput;
  exitCode: number;
}

/**
 * Runs a resolved shell command via a manual spawn so the whole process TREE can
 * be killed on timeout or abort. On non-Windows we spawn detached to obtain a
 * killable process group; on Windows the tree is reaped with `taskkill /T`.
 * Capture is capped at {@link SHELL_EXEC_MAX_BUFFER_BYTES} per stream while
 * preserving the end of each stream and continuing to drain the child.
 */
function runShellExecToCompletion(
  toolName: string,
  executable: ResolvedExecutableCommand,
  cwd: string | undefined,
  signal: AbortSignal | undefined,
  env: Record<string, string>,
  timeoutMs: number,
  captureBytes = SHELL_EXEC_MAX_BUFFER_BYTES,
  stopOnOverflow = false,
): Promise<ShellExecOutcome> {
  return new Promise<ShellExecOutcome>((resolve) => {
    const posixProcessGroup = process.platform !== "win32";
    const child = spawn(executable.file, executable.args, {
      cwd,
      env,
      // Foreground tools have no interactive stdin. Deliver EOF to CLIs that
      // otherwise wait for piped input even when their prompt is in argv.
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: posixProcessGroup,
    });

    const stdout = new ShellOutputCapture(captureBytes);
    const stderr = new ShellOutputCapture(captureBytes);
    let settled = false;
    let timedOut = false;
    let aborted = false;

    let overflow: string | undefined;
    let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let forceKilled = false;
    // A background descendant can hold the output pipes after the command exited or
    // was killed, so `close` never fires. Give the streams a short grace to reach EOF,
    // then destroy them and settle with what `close` would have produced.
    const armStdioGrace = (replace: boolean) => {
      if (settled || (graceTimer && !replace)) {
        return;
      }
      if (graceTimer) {
        clearTimeout(graceTimer);
      }
      graceTimer = setTimeout(() => {
        graceTimer = undefined;
        if (!forceKilled && exited === undefined && child.exitCode === null && child.signalCode === null) {
          // The command is still alive (it ignored SIGTERM): force-kill it before reporting the
          // tree killed, so nothing keeps running after the call settles. Its exit settles us;
          // one more grace bounds the wait should the exit never be reported (the kill is tried once).
          forceKilled = true;
          forceTerminateShellProcessTree(child, `${toolName} force kill`, posixProcessGroup, {
            command: executable.file,
            cwd,
          });
          armStdioGrace(true);
          return;
        }
        child.stdout?.destroy();
        child.stderr?.destroy();
        settleFromExit(exited?.code ?? null, exited?.signal ?? null, exited !== undefined);
      }, shellStdioCloseGraceMs);
      graceTimer.unref?.();
    };
    const killTree = (label: string) => {
      terminateShellProcessTree(child, label, posixProcessGroup, { command: executable.file, cwd });
      armStdioGrace(true);
    };
    const collect = (output: ShellOutputCapture, chunk: Buffer, stream: string) => {
      output.append(chunk);
      if (stopOnOverflow && !overflow && output.exceededLimit) {
        overflow = `${stream} maxBuffer length exceeded`;
        killTree("package script output limit");
      }
    };
    child.stdout?.on("data", (chunk: Buffer) => collect(stdout, chunk, "stdout"));
    child.stderr?.on("data", (chunk: Buffer) => collect(stderr, chunk, "stderr"));

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(`${toolName} timeout`);
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      aborted = true;
      killTree(`${toolName} abort`);
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const finish = (exitCode: number, extraStderr?: string, stopped?: ShellExecOutcome["stopped"]) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = undefined;
      }
      signal?.removeEventListener("abort", onAbort);
      const capturedStderr = stderr.finish();
      if (extraStderr) {
        const part = capturedStderr.omittedBytes > 0 ? "tail" : "head";
        capturedStderr[part] += capturedStderr[part] ? `\n${extraStderr}` : extraStderr;
      }
      resolve({
        ...(typeof child.pid === "number" ? { pid: child.pid } : {}),
        stdout: stdout.finish(),
        stderr: capturedStderr,
        exitCode,
        ...(stopped ? { stopped } : {}),
      });
    };

    child.once("error", (error) => {
      finish(-1, error instanceof Error ? error.message : String(error));
    });
    // `heldPipes` marks an exit whose streams never closed: say so, since output may be incomplete.
    const settleFromExit = (code: number | null, exitSignal: NodeJS.Signals | null, heldPipes: boolean) => {
      if (timedOut) {
        finish(-1, `${toolName} timed out after ${timeoutMs}ms; process tree killed.`, "timeout");
        return;
      }
      if (aborted) {
        finish(-1, `${toolName} aborted; process tree killed.`, "abort");
        return;
      }
      if (overflow) {
        finish(-1, overflow);
        return;
      }
      const heldNote = heldPipes ? SHELL_HELD_PIPES_NOTE : undefined;
      if (typeof code === "number") {
        finish(code, heldNote);
        return;
      }
      const signalNote = exitSignal ? `Process terminated by signal ${exitSignal}.` : undefined;
      finish(-1, [signalNote, heldNote].filter(Boolean).join("\n") || undefined);
    };
    child.once("exit", (code, exitSignal) => {
      exited = { code, signal: exitSignal };
      if (forceKilled) {
        child.stdout?.destroy();
        child.stderr?.destroy();
        settleFromExit(code, exitSignal, false);
        return;
      }
      armStdioGrace(false);
    });
    child.once("close", (code, closeSignal) => {
      settleFromExit(code, closeSignal, false);
    });
  });
}

async function shellExecBackground(
  request: ToolInvokeRequest,
  config: ToolPolicyConfig,
  storage: AsyncStorage,
  runtimeHooks: ToolExecutorRuntimeHooks,
) {
  const args = request.args;
  const command = required(args.command, "command");
  assertNoShellScriptSyntax(request.toolName, command);
  const cwd = await resolveOptionalCwd(args.cwd, request, config, storage);
  const shellRisk = classifyShellRisk(command, config.sandbox.riskyShellPatterns);
  const approvalBypass = await hasVerifiedApprovalBypass(request, storage);
  if (shellRisk.risky && config.sandbox.requireApprovalForRiskyShell && !approvalBypass) {
    throw new Error(
      `Risky shell command requires approval (matched pattern: ${shellRisk.matchedPattern ?? "unknown"})`,
    );
  }
  const parsed = parseExecFileCommand(command);
  const executable = resolveExecutableCommand(parsed.file, parsed.args);
  await assertBeforeProcessSpawn(runtimeHooks, request, "shell.exec_background", cwd);
  return await new Promise<Record<string, unknown>>((resolve, reject) => {
    const child = spawn(executable.file, executable.args, {
      cwd,
      env: buildModelSpawnEnv(config),
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.once("error", reject);
    const pid = child.pid;
    const outputId = captureBackgroundOutput(child, { command, sessionId: request.sessionId });
    // Reading its output must not keep the Gateway running, as the child itself does not.
    for (const stream of [child.stdout, child.stderr]) (stream as Socket).unref?.();
    registerBackgroundProcess(child, command, cwd, { sessionId: request.sessionId, turnId: request.turnId });
    const onAbort = () => {
      if (typeof pid === "number") {
        killBackgroundProcess(pid);
      }
    };
    const signal = request.signal;
    if (signal?.aborted) {
      onAbort();
    } else if (signal) {
      const removeAbortListener = () => signal.removeEventListener("abort", onAbort);
      signal.addEventListener("abort", onAbort, { once: true });
      child.once("close", removeAbortListener);
      child.once("error", removeAbortListener);
    }
    child.unref();
    setTimeout(() => {
      void (async () => {
        const processIdentity = await captureBackgroundProcessIdentity(child, {
          sessionId: request.sessionId,
          turnId: request.turnId,
        });
        resolve({
          command,
          cwd,
          executable: parsed.file,
          argv: parsed.args,
          pid: child.pid,
          ...(outputId ? { outputId } : {}),
          detached: true,
          started: true,
          envScrubbed: true,
          ...(processIdentity ? { processIdentity } : {}),
          restartCleanup: processIdentity ? "identity_bound_process_only" : "unavailable",
        });
      })().catch(reject);
    }, 20);
  });
}

function shellBackgroundOutput(request: ToolInvokeRequest) {
  const { outputId, pid } = request.args;
  const byId = typeof outputId === "string" && outputId.trim() ? outputId.trim() : undefined;
  const byPid = typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  const wanted = byId ?? byPid;
  if (wanted === undefined) {
    throw new Error("shell.background_output requires the outputId shell.exec_background returned.");
  }
  const snapshot = readBackgroundOutput(request.sessionId, wanted);
  if (snapshot && "sharedPid" in snapshot) {
    const choices = snapshot.sharedPid.map(
      (entry) => `${entry.outputId} (${scrubSensitiveOutput(entry.command)}, started ${entry.startedAt})`,
    );
    throw new Error(
      `More than one background command of this chat had pid ${wanted}. Pass the outputId instead: ${choices.join("; ")}.`,
    );
  }
  if (!snapshot) {
    throw new Error(
      `No background command with ${byId ? "outputId" : "pid"} ${wanted} is recorded for this chat. Output is kept until GoatCitadel restarts, and only for the ${BACKGROUND_OUTPUT_FINISHED_LIMIT} commands that finished last.`,
    );
  }
  const redactedStdout = scrubCapturedShellOutput(snapshot.stdout);
  const redactedStderr = scrubCapturedShellOutput(snapshot.stderr);
  const stdout = boundShellStream(redactedStdout.head, redactedStdout);
  const stderr = boundShellStream(redactedStderr.head, redactedStderr);
  return {
    ...snapshot,
    command: scrubSensitiveOutput(snapshot.command),
    stdout: stdout.text,
    stderr: stderr.text,
    ...(stdout.truncated ? { stdoutTruncated: true } : {}),
    ...(stderr.truncated ? { stderrTruncated: true } : {}),
  };
}

/**
 * The folder a git tool runs in. A requested `cwd` passes the shell tools' resolver and path jail first; a tool that
 * changes a repository also needs it inside the write jail.
 */
async function resolveGitFolder(
  request: ToolInvokeRequest,
  config: ToolPolicyConfig,
  storage: AsyncStorage,
  access: "read" | "write",
): Promise<string> {
  const folder = requestedGitFolder(request.args);
  if (!folder) {
    throw new Error(`${request.toolName} cwd must be a folder path`);
  }
  if (!(await resolveOptionalCwd(request.args.cwd, request, config, storage))) {
    return folder;
  }
  const assertAllowed = async (location: string) => {
    if (access === "write") {
      assertWritePathInJail(location, config.sandbox.writeJailRoots);
    } else {
      await assertReadPathAllowedForRequest(location, request, config, storage);
    }
  };
  await assertAllowed(folder);
  await assertGitRepositoryAllowed(folder, buildGitSpawnEnv(config), assertAllowed);
  return folder;
}

// Git would look inside a submodule with that submodule's own settings, which the command guards do not reach, so a
// submodule is only ever reported by its commit.
const GIT_SUBMODULE_COMMITS_ONLY = "--ignore-submodules=dirty";

async function gitStatus(request: ToolInvokeRequest, config: ToolPolicyConfig, storage: AsyncStorage) {
  const cwd = await resolveGitFolder(request, config, storage, "read");
  const guards = await gitCommandGuards(cwd, buildGitSpawnEnv(config));
  const { stdout } = await execFileAsync(
    "git",
    [...guards.options, "status", "--porcelain=v1", "--branch", GIT_SUBMODULE_COMMITS_ONLY],
    { cwd, timeout: 15000, windowsHide: true, env: guards.env },
  );
  return { summary: stdout.slice(0, 10000), cwd };
}

async function gitDiff(request: ToolInvokeRequest, config: ToolPolicyConfig, storage: AsyncStorage) {
  const cwd = await resolveGitFolder(request, config, storage, "read");
  const staged = asBoolean(request.args.staged, false);
  const guards = await gitCommandGuards(cwd, buildGitSpawnEnv(config));
  const result = await readGitDiffBounded(
    [
      ...guards.options,
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--submodule=short",
      GIT_SUBMODULE_COMMITS_ONLY,
      ...(staged ? ["--cached"] : []),
    ],
    cwd,
    guards.env,
  );
  return { staged, diffSnippet: result.stdout, truncated: result.truncated, cwd };
}

function readGitDiffBounded(
  args: string[],
  cwd: string,
  env: Record<string, string>,
): Promise<{ stdout: string; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, windowsHide: true, env });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let settled = false;

    const collect = (chunk: Buffer | string, target: "stdout" | "stderr") => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const isStdout = target === "stdout";
      const limit = isStdout ? GIT_DIFF_SNIPPET_BYTES : GIT_DIFF_ERROR_BYTES;
      const currentBytes = isStdout ? stdoutBytes : stderrBytes;
      const remaining = Math.max(0, limit - currentBytes);
      if (remaining > 0) {
        (isStdout ? stdoutChunks : stderrChunks).push(buffer.subarray(0, remaining));
      }
      const acceptedBytes = Math.min(buffer.byteLength, remaining);
      if (isStdout) {
        stdoutBytes += acceptedBytes;
        truncated ||= acceptedBytes < buffer.byteLength;
      } else {
        stderrBytes += acceptedBytes;
      }
    };

    child.stdout?.on("data", (chunk: Buffer | string) => collect(chunk, "stdout"));
    child.stderr?.on("data", (chunk: Buffer | string) => collect(chunk, "stderr"));

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      child.kill();
      reject(new Error("git diff timed out after 15000ms"));
    }, 15_000);
    timer.unref?.();

    child.once("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      if (code === 0) {
        resolve({ stdout, truncated });
        return;
      }
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      reject(
        new Error(
          `git diff failed (${code === null ? `signal ${signal ?? "unknown"}` : `exit ${code}`}): ${stderr || "no stderr"}`,
        ),
      );
    });
  });
}

// SEC: git runs without a shell, but a leading "-" would still be parsed as an option.
function assertGitOperand(value: string, field: string): string {
  if (value.startsWith("-")) {
    throw new Error(`${field} must not start with "-"`);
  }
  return value;
}

export function readGitAddPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => asString(entry)).filter((entry): entry is string => Boolean(entry));
}

async function gitAdd(request: ToolInvokeRequest, config: ToolPolicyConfig, storage: AsyncStorage) {
  const cwd = await resolveGitFolder(request, config, storage, "write");
  const paths = readGitAddPaths(request.args.paths).map((p) => assertGitOperand(p, "paths"));
  // SEC: Always run jail check on every path, including ".". Never allow
  // wildcard staging that bypasses write-jail enforcement.
  const resolvedPaths = paths.length > 0 ? paths : ["."];
  const absolutePaths = resolvedPaths.map((p) => path.resolve(cwd, p));
  for (const p of absolutePaths) {
    assertWritePathInJail(p, config.sandbox.writeJailRoots);
  }
  await execFileAsync("git", ["add", "--", ...absolutePaths], {
    cwd,
    timeout: 15000,
    windowsHide: true,
    env: buildGitSpawnEnv(config),
  });
  return { staged: resolvedPaths, cwd };
}

async function gitCommit(request: ToolInvokeRequest, config: ToolPolicyConfig, storage: AsyncStorage) {
  const message = required(request.args.message, "message");
  const cwd = await resolveGitFolder(request, config, storage, "write");
  const outcome = await runShellExecToCompletion(
    "git.commit",
    { file: "git", args: ["commit", "-m", message] },
    cwd,
    request.signal,
    buildGitSpawnEnv(config),
    GIT_COMMIT_TIMEOUT_MS,
  );
  const stdout = scrubCapturedShellOutput(outcome.stdout);
  if (outcome.exitCode !== 0) {
    const stderr = scrubCapturedShellOutput(outcome.stderr);
    const reason = outcome.stopped
      ? "git.commit was stopped before it finished, so the commit may or may not have been made. Check git status and the latest commit before trying again."
      : `git commit failed with exit code ${outcome.exitCode}`;
    const details = [boundShellStream(stderr.head, stderr).text, boundShellStream(stdout.head, stdout).text];
    throw new Error([reason, ...details.filter(Boolean)].join("\n"));
  }
  return { committed: true, output: stdout.head.slice(0, 4000), cwd };
}

async function gitBranchCreate(request: ToolInvokeRequest, config: ToolPolicyConfig, storage: AsyncStorage) {
  const branch = assertGitOperand(required(request.args.branch, "branch"), "branch");
  const cwd = await resolveGitFolder(request, config, storage, "write");
  const guards = await gitCommandGuards(cwd, buildGitSpawnEnv(config));
  await execFileAsync("git", [...guards.options, "branch", branch], {
    cwd,
    timeout: 10000,
    windowsHide: true,
    env: guards.env,
  });
  return { created: true, branch, cwd };
}

async function gitBranchSwitch(request: ToolInvokeRequest, config: ToolPolicyConfig, storage: AsyncStorage) {
  const branch = assertGitOperand(required(request.args.branch, "branch"), "branch");
  const cwd = await resolveGitFolder(request, config, storage, "write");
  await execFileAsync("git", ["switch", branch], {
    cwd,
    timeout: 15000,
    windowsHide: true,
    env: buildGitSpawnEnv(config),
  });
  return { switched: true, branch, cwd };
}

async function gitWorktreeCreate(request: ToolInvokeRequest, config: ToolPolicyConfig, storage: AsyncStorage) {
  const p = assertGitOperand(required(request.args.path, "path"), "path");
  const branch = assertGitOperand(required(request.args.branch, "branch"), "branch");
  const cwd = await resolveGitFolder(request, config, storage, "write");
  const absolutePath = path.resolve(cwd, p);
  assertWritePathInJail(absolutePath, config.sandbox.writeJailRoots);
  await execFileAsync("git", ["worktree", "add", "--", absolutePath, branch], {
    cwd,
    timeout: 30000,
    windowsHide: true,
    env: buildGitSpawnEnv(config),
  });
  return { created: true, path: absolutePath, branch, cwd };
}

async function gitWorktreeRemove(request: ToolInvokeRequest, config: ToolPolicyConfig, storage: AsyncStorage) {
  const p = assertGitOperand(required(request.args.path, "path"), "path");
  const cwd = await resolveGitFolder(request, config, storage, "write");
  const absolutePath = path.resolve(cwd, p);
  assertWritePathInJail(absolutePath, config.sandbox.writeJailRoots);
  await execFileAsync("git", ["worktree", "remove", "--", absolutePath], {
    cwd,
    timeout: 30000,
    windowsHide: true,
    env: buildGitSpawnEnv(config),
  });
  return { removed: true, path: absolutePath, cwd };
}

async function runRestricted(
  kind: "test" | "lint" | "build",
  request: ToolInvokeRequest,
  config: ToolPolicyConfig,
  storage: AsyncStorage,
  runtimeHooks: ToolExecutorRuntimeHooks,
) {
  const args = request.args;
  const toolName = `${kind === "test" ? "tests" : kind}.run` as ToolProcessSpawnName;
  // A command used to be ignored silently, so `pnpm run <kind>` ran in place of the asked-for script.
  if (args.command !== undefined) {
    throw new Error(
      `${toolName} runs the project's \`${kind}\` package script and takes no command; it cannot run a file or arbitrary script.`,
    );
  }
  const manager = asString(args.manager) ?? "pnpm";
  const filter = asString(args.filter);
  const cwd = await resolveOptionalCwd(args.cwd, request, config, storage);
  if (filter && !/^[a-zA-Z0-9@/_\-.]+$/.test(filter)) {
    throw new Error(`Invalid filter: ${filter}`);
  }
  if (manager !== "pnpm" && manager !== "npm") {
    throw new Error("Only pnpm/npm are allowed");
  }
  if (manager === "npm" && filter) {
    throw new Error("The filter option requires pnpm. Set cwd to run an npm script in a specific package.");
  }
  const cmdArgs = filter ? ["--filter", filter, "run", kind] : ["run", kind];
  const command = resolveRestrictedCommand(manager, cmdArgs);
  await assertBeforeProcessSpawn(runtimeHooks, request, toolName, cwd);
  const outcome = await runShellExecToCompletion(
    toolName,
    command,
    cwd,
    request.signal,
    buildModelSpawnEnv(config),
    PACKAGE_SCRIPT_TIMEOUT_MS,
    8 * 1024 * 1024,
    true,
  );
  const stdout = scrubCapturedShellOutput(outcome.stdout);
  const stderr = scrubCapturedShellOutput(outcome.stderr);
  const boundedStdout = boundShellStream(stdout.head, stdout);
  const boundedStderr = boundShellStream(stderr.head, stderr);
  if (outcome.exitCode !== 0) {
    const diagnostics = [
      ["stderr", boundedStderr],
      ["stdout", boundedStdout],
    ] as const;
    const details = diagnostics
      .filter(([, stream]) => stream.text || stream.truncated)
      .map(([name, stream]) => `${name}${stream.truncated ? " (truncated)" : ""}: ${stream.text}`);
    const advice = outcome.stopped === "timeout" ? ["For a longer run use shell.exec with timeoutMs."] : [];
    throw new Error([`Command failed with exit code ${outcome.exitCode}`, ...advice, ...details].join("\n"));
  }
  return {
    manager,
    kind,
    cwd,
    stdout: boundedStdout.text,
    stderr: boundedStderr.text,
    ...(boundedStdout.truncated ? { stdoutTruncated: true } : {}),
    ...(boundedStderr.truncated ? { stderrTruncated: true } : {}),
  };
}

async function assertBeforeProcessSpawn(
  runtimeHooks: ToolExecutorRuntimeHooks,
  request: ToolInvokeRequest,
  toolName: ToolProcessSpawnName,
  cwd: string | undefined,
): Promise<void> {
  if (request.signal?.aborted) {
    throw new ToolBeforeProcessSpawnError(undefined, true);
  }
  try {
    await runtimeHooks.beforeProcessSpawn?.({ toolName, ...(cwd ? { cwd } : {}) });
    await runtimeHooks.assertExecutionCurrent?.();
  } catch (error) {
    throw new ToolBeforeProcessSpawnError(error, false);
  }
  if (request.signal?.aborted) {
    throw new ToolBeforeProcessSpawnError(undefined, true);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Child env for model-driven spawns: the parent's env minus secret-shaped keys,
 * so harness/operator credentials can never leak into tool output, artifacts,
 * or audit rows. `sandbox.spawnEnvPassthrough` is the operator opt-out.
 */
/** Git finds its repository from the folder it runs in, never from an inherited location such as `GIT_DIR`. */
function buildGitSpawnEnv(config: ToolPolicyConfig): Record<string, string> {
  return buildScrubbedSpawnEnv(process.env, {
    passthroughKeys: config.sandbox.spawnEnvPassthrough ?? [],
    dropKeys: GIT_REPOSITORY_ENV_KEYS,
  });
}

function buildModelSpawnEnv(config?: ToolPolicyConfig): Record<string, string> {
  return buildScrubbedSpawnEnv(process.env, {
    passthroughKeys: config?.sandbox.spawnEnvPassthrough ?? [],
  });
}

interface ResolvedExecutableCommand {
  file: string;
  args: string[];
}

export function resolveRestrictedCommand(
  manager: "pnpm" | "npm",
  cmdArgs: string[],
  platform: NodeJS.Platform = process.platform,
): ResolvedExecutableCommand {
  return resolveExecutableCommand(manager, cmdArgs, platform);
}

export function resolveExecutableCommand(
  file: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): ResolvedExecutableCommand {
  if (platform !== "win32" || (file !== "pnpm" && file !== "npm")) {
    return { file, args };
  }
  // A version-pinned pnpm can relaunch via a second Windows command
  // interpreter. Fail before spawn if it could expand a variable or join
  // two arguments. Never silently change the approved arguments.
  if (file === "pnpm" && args.some((arg) => arg.endsWith("\\\\") || /%[^%]+%/u.test(arg))) {
    throw new Error("Windows pnpm cannot preserve variable expressions or multiple trailing backslashes");
  }
  for (const arg of args) {
    if (/[\r\n\0]/u.test(arg))
      throw new Error("Windows package-manager arguments cannot contain line breaks or null bytes");
    if (arg.includes('"')) throw new Error('Windows package-manager arguments cannot contain double quotes (")');
  }
  // Pass an argv array to the installed CLI. Never let cmd.exe reparse
  // approved arguments or look up a shim in the workspace.
  if (file === "pnpm") {
    const installed = resolveWindowsPnpm(args);
    if (installed) return installed;
  }
  return { file: process.execPath, args: [windowsPackageManagerCli(file), ...args] };
}

/** Only look up fixed entry names in absolute operator toolchain directories. */
function resolveWindowsPnpm(args: string[]): ResolvedExecutableCommand | undefined {
  const home = process.env.PNPM_HOME;
  for (const root of [home, ...(process.env.PATH ?? "").split(";")]) {
    if (!root || !/^[A-Za-z]:[\\/]/.test(root) || root.includes("\0")) continue;
    const directory = path.win32.resolve(root);
    if (path.win32.basename(directory).toLowerCase() === ".bin") continue;
    const entries = root === home ? ["pnpm.exe", "node_modules/pnpm/bin/pnpm.cjs", "bin/pnpm.cjs"] : ["pnpm.exe"];
    for (const entry of entries) {
      const candidate = path.join(directory, entry);
      try {
        if (!lstatSync(candidate, { throwIfNoEntry: false })?.isFile()) continue;
        const resolved = realpathSync.native(candidate);
        if (resolved.toLowerCase() !== candidate.toLowerCase()) continue;
        const relative = path.relative(process.cwd(), resolved);
        if (!path.isAbsolute(relative) && !relative.startsWith(".." + path.sep)) continue;
        return entry === "pnpm.exe" ? { file: resolved, args } : { file: process.execPath, args: [resolved, ...args] };
      } catch {
        // An inaccessible search directory cannot supply an executable.
        continue;
      }
    }
  }
  return undefined;
}

function windowsPackageManagerCli(manager: "npm" | "pnpm"): string {
  const nodeDir = path.dirname(process.execPath);
  const home = userInfo().homedir;
  const entry = manager === "npm" ? "npm/bin/npm-cli.js" : "pnpm/bin/pnpm.cjs";
  const bundled = path.join(nodeDir, "node_modules", entry);
  // The desktop bundle ships node.exe alone. Also check the machine install.
  const systemModules = "C:\\Program Files\\nodejs\\node_modules";
  const globalCli = path.join(home, "AppData", "Roaming", "npm", "node_modules", entry);
  const machineCli = path.join(systemModules, entry);
  const candidates =
    manager === "npm"
      ? [bundled, machineCli, globalCli]
      : [
          globalCli,
          bundled,
          machineCli,
          path.join(home, "AppData", "Local", "pnpm", "node_modules", entry),
          path.join(home, "setup-pnpm", "node_modules", entry),
          path.join(nodeDir, "node_modules", "corepack", "dist", "pnpm.js"),
          path.join(systemModules, "corepack", "dist", "pnpm.js"),
        ];
  // An absent CLI fails as a missing module, never as a shell fallback.
  return candidates.find((candidate) => existsSync(candidate)) ?? bundled;
}

function finalizeToolResult(result: Record<string, unknown>): Record<string, unknown> {
  const leakDetections = collectLeakDetections(result);
  const sanitized = sanitizeForModel(result);
  if (leakDetections.length === 0) {
    return sanitized;
  }
  return {
    ...sanitized,
    security: {
      sanitizedForModel: true,
      leakDetections,
    },
  };
}

async function fetchAllowlisted(
  url: string,
  init: RequestInit,
  allowlist: string[],
  signal?: AbortSignal,
  grantAllowlist?: string[],
): Promise<{ response: Response; finalUrl: string }> {
  let current = url;
  for (let hop = 0; hop <= MAX_HTTP_REDIRECTS; hop += 1) {
    assertHostAllowed(current, allowlist);
    if (grantAllowlist && grantAllowlist.length > 0) {
      assertHostAllowed(current, grantAllowlist);
    }
    let response: Response;
    for (let attempt = 0; ; attempt += 1) {
      signal?.throwIfAborted();
      response = await fetchAllowlistedOnce(current, {
        allowlist,
        timeoutMs: HTTP_REQUEST_TIMEOUT_MS,
        init: {
          ...init,
          redirect: "manual",
          signal: composeAbortSignal(HTTP_REQUEST_TIMEOUT_MS, signal),
        },
      });
      if (
        !isHttpRequestSafeToRetry(init) ||
        !RETRYABLE_HTTP_STATUSES.has(response.status) ||
        attempt >= MAX_HTTP_RETRIES
      ) {
        break;
      }
      const delayMs =
        coerceRetryAfterMs(response.headers.get("retry-after"), { maxMs: MAX_HTTP_RETRY_DELAY_MS + 1 }) ??
        25 * (attempt + 1);
      // Leave the response readable when the server asks for more time than this tool can wait.
      if (delayMs > MAX_HTTP_RETRY_DELAY_MS) break;
      await response.body?.cancel().catch(() => undefined);
      await waitForHttpRetry(delayMs, signal);
    }
    if (!HTTP_REDIRECT_STATUSES.has(response.status)) {
      return { response, finalUrl: current };
    }
    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => undefined);
    if (!location) {
      throw new Error(`Redirect missing location for ${redactUrlForError(current)}`);
    }
    const next = new URL(location, current).toString();
    assertHostAllowed(next, allowlist);
    if (grantAllowlist && grantAllowlist.length > 0) {
      assertHostAllowed(next, grantAllowlist);
    }
    assertSafeRedirectTransition(current, next, init);
    current = next;
  }
  throw new Error(`Too many redirects for ${redactUrlForError(url)}`);
}

async function waitForHttpRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (delayMs <= 0) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("request aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function composeAbortSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

function asString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function required(value: unknown, field: string): string {
  const parsed = asString(value);
  if (!parsed) throw new Error(`${field} is required`);
  return parsed;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (value.toLowerCase() === "true") return true;
    if (value.toLowerCase() === "false") return false;
  }
  return fallback;
}

async function resolveOptionalCwd(
  value: unknown,
  request: ToolInvokeRequest,
  config: ToolPolicyConfig,
  storage: AsyncStorage,
): Promise<string | undefined> {
  const cwd = asString(value);
  if (!cwd) {
    return undefined;
  }
  await assertReadPathAllowedForRequest(cwd, request, config, storage);
  return path.resolve(cwd);
}

function assertNoShellScriptSyntax(toolName: string, command: string): void {
  const finding = detectShellScriptSyntax(command);
  if (finding) {
    throw new Error(formatShellScriptSyntaxError(toolName, finding));
  }
}

async function assertReadPathAllowedForRequest(
  targetPath: string,
  request: ToolInvokeRequest,
  config: ToolPolicyConfig,
  storage?: AsyncStorage,
): Promise<void> {
  if (await canBypassReadPath(targetPath, request, config, storage)) {
    return;
  }
  assertReadPathAllowed(targetPath, toolReadableWriteRoots(config.sandbox), config.sandbox.readOnlyRoots);
}

async function canBypassReadPath(
  targetPath: string,
  request: ToolInvokeRequest,
  config: ToolPolicyConfig,
  storage?: AsyncStorage,
): Promise<boolean> {
  const readAccessMode = getStrictestReadAccessMode(
    config.sandbox.readAccessMode,
    request.policyContext?.permissionProfile?.readAccessMode,
  );
  const matchedExecutionGrant = await resolveMatchedExecutionAllowGrant(request, storage);
  const matchedAllowedPaths = matchedExecutionGrant ? getAllowedGrantReadPaths(matchedExecutionGrant) : [];
  if (matchedAllowedPaths.length > 0) {
    const resolvedPath = resolveReadPathAccess(
      targetPath,
      config.sandbox.writeJailRoots,
      config.sandbox.readOnlyRoots,
    ).resolvedPath;
    return isPathWithinAnyGrantRoot(resolvedPath, matchedAllowedPaths);
  }
  const grants = await resolveMatchingAllowGrants(request, storage);
  const grantsWithPathConstraints = grants
    .map((grant) => ({
      grant,
      allowedPaths: getAllowedGrantReadPaths(grant),
    }))
    .filter((entry) => entry.allowedPaths.length > 0);
  const resolvedPath = resolveReadPathAccess(
    targetPath,
    config.sandbox.writeJailRoots,
    config.sandbox.readOnlyRoots,
  ).resolvedPath;
  if (grantsWithPathConstraints.length > 0) {
    return grantsWithPathConstraints.some((entry) => isPathWithinAnyGrantRoot(resolvedPath, entry.allowedPaths));
  }
  if (readAccessMode === "full_disk") {
    return true;
  }
  if (readAccessMode === "approval_required" && storage && (await hasVerifiedApprovalBypass(request, storage))) {
    return true;
  }
  return false;
}

function getAllowedGrantReadPaths(grant: ToolGrantRecord): string[] {
  return [
    ...(grant.constraints?.allowedPaths ?? []),
    ...(grant.constraints?.referenceRoots ?? []).map((item) => item.rootPath),
  ];
}

async function resolveExecutionGrantAllowedHosts(
  request: ToolInvokeRequest,
  storage?: AsyncStorage,
): Promise<string[] | undefined> {
  const contextHosts = request.policyContext?.matchedGrantAllowedHosts
    ?.map((host) => host.trim())
    .filter((host) => host.length > 0);
  if (contextHosts && contextHosts.length > 0) {
    return contextHosts;
  }
  if (request.policyContext?.matchedGrantId) {
    const matchedGrant = await resolveMatchedExecutionAllowGrant(request, storage);
    const grantHosts = matchedGrant?.constraints?.allowedHosts?.map((host) => host.trim()).filter(Boolean);
    return grantHosts && grantHosts.length > 0 ? grantHosts : undefined;
  }
  // A remembered approval for one site says nothing about a request the operator approved for another.
  const matchingGrant = (await resolveMatchingAllowGrants(request, storage)).find(
    (grant) => !isRememberedGrant(grant) && (grant.constraints?.allowedHosts?.length ?? 0) > 0,
  );
  const grantHosts = matchingGrant?.constraints?.allowedHosts?.map((host) => host.trim()).filter(Boolean);
  return grantHosts && grantHosts.length > 0 ? grantHosts : undefined;
}

async function resolveMatchedExecutionAllowGrant(
  request: ToolInvokeRequest,
  storage?: AsyncStorage,
): Promise<ToolGrantRecord | undefined> {
  const grantId = request.policyContext?.matchedGrantId?.trim();
  const grantRepo = storage?.toolGrants;
  if (!grantId || !grantRepo) {
    return undefined;
  }
  try {
    const grant = await grantRepo.findActive(grantId);
    if (!grant) {
      return undefined;
    }
    if (grant.decision !== "allow" || !matchesGrantToolPattern(grant.toolPattern, request.toolName)) {
      return undefined;
    }
    return grant;
  } catch {
    return undefined;
  }
}

function getStrictestReadAccessMode(
  configMode?: ToolPolicyConfig["sandbox"]["readAccessMode"],
  profileMode?: ToolPolicyConfig["sandbox"]["readAccessMode"],
): ToolPolicyConfig["sandbox"]["readAccessMode"] {
  const rank = { roots_only: 0, approval_required: 1, full_disk: 2 } as const;
  const normalizedConfigMode = configMode ?? "roots_only";
  if (!profileMode) {
    return normalizedConfigMode;
  }
  return rank[profileMode] < rank[normalizedConfigMode] ? profileMode : normalizedConfigMode;
}

async function resolveMatchingAllowGrants(
  request: ToolInvokeRequest,
  storage?: AsyncStorage,
): Promise<ToolGrantRecord[]> {
  const grantRepo = storage?.toolGrants;
  if (!grantRepo?.listActive) {
    return [];
  }
  const grants: ToolGrantRecord[] = [];
  for (const candidate of buildGrantScopeCandidates(request)) {
    const scoped = (await grantRepo.listActive(candidate.scope, candidate.scopeRef))
      .filter((grant) => grant.decision === "allow")
      .filter((grant) => matchesGrantToolPattern(grant.toolPattern, request.toolName));
    grants.push(...scoped);
  }
  return grants;
}

function buildGrantScopeCandidates(
  request: ToolInvokeRequest,
): Array<{ scope: "task" | "agent" | "session" | "workspace" | "global"; scopeRef: string }> {
  const out: Array<{ scope: "task" | "agent" | "session" | "workspace" | "global"; scopeRef: string }> = [];
  if (request.taskId) {
    out.push({ scope: "task", scopeRef: request.taskId });
  }
  out.push({ scope: "agent", scopeRef: request.agentId });
  out.push({ scope: "session", scopeRef: request.sessionId });
  if (request.workspaceId) {
    out.push({ scope: "workspace", scopeRef: request.workspaceId });
  }
  out.push({ scope: "global", scopeRef: "global" });
  return out;
}

function matchesGrantToolPattern(pattern: string, toolName: string): boolean {
  return matchesToolPattern(pattern, toolName);
}

function isPathWithinAnyGrantRoot(candidate: string, roots: string[]): boolean {
  return roots.some((root) => root.trim() === "*") || isWithinAnyRoot(candidate, roots);
}
