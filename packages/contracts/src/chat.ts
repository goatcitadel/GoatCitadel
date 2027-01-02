/* eslint-disable max-lines */
import type { DurableRunStatus } from "./durable.js";
import type { ApprovalResolutionOutcome, ApprovalActionOutcome } from "./approvals.js";
import type { ThreadKnowledgeCitationRecord } from "./knowledge.js";
import type { MemoryCitationProvenance } from "./memory.js";
import type { MobileContextEnvelope } from "./mobile.js";
import type { OrchestrationPromptReference } from "./orchestration.js";
import type { RuntimeDecisionTraceRecord } from "./runtime-decision-trace.js";
import type { SkillSourceProvider } from "./skills.js";

export type ChatProjectLifecycleStatus = "active" | "archived";
export type ChatSessionScope = "mission" | "external";
export type ChatSessionLifecycleStatus = "active" | "archived";
export type ChatSessionOrigin = "operator" | "prompt_pack" | "system";
export type ChatBindingTransport = "llm" | "integration";
export type ChatMessageRole = "user" | "assistant" | "system";
export type ChatAttachmentMediaType = "text" | "image" | "audio" | "video" | "binary";
export type ChatMode = "chat" | "cowork" | "code";
export type ChatModeTeamBehavior = "single_lead" | "guided_swarm" | "constrained_squad";
export type ChatWebMode = "auto" | "off" | "quick" | "deep";
export type ChatMemoryMode = "auto" | "on" | "off";
/**
 * What one turn used. `read_only` comes only from an agent's limits: the turn could read memory, and nothing may be
 * saved or learned from it. It is never a chat's saved setting.
 */
export type ChatTurnMemoryMode = ChatMemoryMode | "read_only";

/** Whether anything may be saved or learned from a turn, during it or later. */
export function turnMaySaveMemory(turn: { memoryMode: ChatTurnMemoryMode }): boolean {
  return turn.memoryMode === "auto" || turn.memoryMode === "on";
}
export type ChatThinkingLevel = "off" | "minimal" | "standard" | "extended" | "deep" | "max" | "ultra";
export type ChatSpeedMode = "standard" | "fast";
export type ChatSubagentPolicy = "off" | "ask_when_useful" | "auto_when_useful";
export interface ChatModelCouncilRequest {
  /** Explicit per-turn opt-in. Participant identities remain server-owned. */
  enabled: true;
}
export type ChatNormalizationProfile = "live" | "prompt_pack_harness" | "quick_web";
export type ChatTurnExecutionProfile = "standard" | "quick_web" | "sustained_local_coding";
export interface ChatPromptContextBudgetReceipt {
  executionProfile: ChatTurnExecutionProfile;
  messageCount: number;
  toolSchemaCount: number;
  toolResultCount: number;
  charCounts: {
    system: number;
    history: number;
    toolSchemas: number;
    toolResults: number;
    total: number;
  };
  tokenEstimates: {
    system: number;
    history: number;
    toolSchemas: number;
    toolResults: number;
    total: number;
  };
}
export type ChatProactiveMode = "off" | "suggest" | "auto_safe" | "auto_full";
export type ChatRetrievalMode = "standard" | "layered";
export type ChatReflectionMode = "off" | "on";
export type ChatPlanningMode = "off" | "advisory";
export type ChatOrchestrationIntensity = "minimal" | "balanced" | "deep";
export type ChatOrchestrationVisibility = "hidden" | "summarized" | "expandable" | "explicit";
export type ChatOrchestrationProviderPreference = "speed" | "quality" | "balanced" | "low_cost";
export type ChatOrchestrationReviewDepth = "off" | "standard" | "strict";

/**
 * One reviewer pass over a Chat turn's final answer, run when the session's review depth is on.
 * The reviewer is a single no-tools model call on the turn's own route. `standard` records the verdict;
 * `strict` also appends the issues it found to the answer as a labelled note (the answer is not rewritten).
 * A failed or timed-out review never fails the turn: it is recorded as `unavailable` with a reason.
 */
export interface ChatAnswerReviewRecord {
  depth: Exclude<ChatOrchestrationReviewDepth, "off">;
  /**
   * `running` is only streamed live (a `trace_update` while the reviewer call runs) so Chat can say the answer is
   * being reviewed; a saved trace always holds a finished outcome.
   */
  outcome: "running" | "passed" | "issues_found" | "unavailable";
  /** Short, one-sentence issues; empty unless `outcome` is `issues_found`. */
  issues: string[];
  /** Why the review is unavailable (provider error, timeout, unreadable verdict). */
  reason?: string;
  /** `noted_in_answer` when strict review appended its issues to the answer. */
  action: "recorded" | "noted_in_answer";
  providerId?: string;
  model?: string;
  reviewedAt: string;
}
export type ChatOrchestrationParallelism = "auto" | "sequential" | "parallel";
export type ChatCodeAutoApplyPosture = "manual" | "low_risk_auto" | "aggressive_auto";
export type ChatTurnBranchKind = "append" | "retry" | "edit";
export type ChatDelegationMode = "sequential" | "parallel";
export type ChatDelegationStepStatus = "pending" | "running" | "completed" | "failed" | "skipped" | "cancelled";
export type ChatDelegationRunStatus = "running" | "completed" | "failed" | "partial";

export interface ChatStreamingPreview {
  sessionId: string;
  turnId: string;
  messageId?: string;
  text: string;
  visibleText: string;
  updatedAt: number;
}

export type ChatInputPart =
  | {
      type: "text";
      text: string;
    }
  | {
      type: "image_ref";
      attachmentId: string;
      mimeType?: string;
      detail?: "low" | "high" | "auto";
    }
  | {
      type: "audio_ref";
      attachmentId: string;
      mimeType?: string;
    }
  | {
      type: "video_ref";
      attachmentId: string;
      mimeType?: string;
    }
  | {
      type: "file_ref";
      attachmentId: string;
      mimeType?: string;
    };

export const PROJECT_WORKSPACE_PATH_RULE =
  "Use a folder inside the workspace folder, written relative to it, for example projects/website. Drive letters such as C:/ and paths that start with / or .. aren't accepted.";

/** Returns the plain-words rule when a project folder is refused; empty values are left to the required check. */
export function projectWorkspacePathProblem(value: string): string | undefined {
  const trimmed = value.trim().replaceAll("\\", "/");
  if (!trimmed) {
    return undefined;
  }
  if (
    trimmed.startsWith("/") ||
    /^[A-Za-z]:/.test(trimmed) ||
    trimmed === ".." ||
    trimmed.startsWith("../") ||
    trimmed.includes("/../") ||
    trimmed.endsWith("/..")
  ) {
    return PROJECT_WORKSPACE_PATH_RULE;
  }
  return undefined;
}

export interface ChatProjectRecord {
  projectId: string;
  revision: number;
  workspaceId?: string;
  name: string;
  description?: string;
  workspacePath: string;
  color?: string;
  /** Agents to offer first in this project, in order. One may have been deleted since. They start nothing. */
  preferredAgentIds?: string[];
  lifecycleStatus: ChatProjectLifecycleStatus;
  archivedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export type ChatProjectImportSource = "local_folder" | "github_repo";

export interface ChatProjectImportInput {
  citadelId?: string;
  workspaceId?: string;
  name?: string;
  sourceType: ChatProjectImportSource;
  sourcePath?: string;
  repoUrl?: string;
  ref?: string;
}

export interface ChatProjectImportResult {
  project: ChatProjectRecord;
  sourceType: ChatProjectImportSource;
  materializedPath: string;
  repoReady: boolean;
  imported: boolean;
}

export interface ChatFolderRecord {
  folderId: string;
  workspaceId?: string;
  name: string;
  sessionCount?: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface ChatSessionSearchHitRecord {
  workspaceId: string;
  sessionId: string;
  messageId: string;
  sequence: number;
  turnId?: string;
  excerpt: string;
  score: number;
  matchedText?: string;
  timestamp?: string;
}

export type ChatSurfaceHandoffSource = ChatMode;

export interface ChatSessionHandoffRecord {
  sourceSurface: ChatSurfaceHandoffSource;
  originTurnId?: string;
  originArtifactId?: string;
  createdAt: string;
}

export interface ChatSessionDelegationParentRecord {
  parentSessionId: string;
  runId: string;
  stepId: string;
  role: string;
  label?: string;
  index: number;
}

export interface ChatSideChatRecord {
  sideChatId: string;
  parentSessionId: string;
  childSessionId: string;
  workspaceId: string;
  createdFromSurface: ChatMode;
  sourceTurnId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ChatSideChatContext {
  parentSessionId: string;
  originSurface: ChatMode;
  selectedTurnId?: string;
  recentTurnLimit?: number;
}

export type ChatGeneratedArtifactKind =
  | "markdown"
  | "html"
  | "mermaid"
  | "code"
  | "text"
  | "canvas"
  | "image"
  | "video";
export type ChatGeneratedArtifactMediaFilter = "media" | "image" | "video" | "other";

export interface ChatGeneratedMediaReference {
  attachmentId: string;
  fileName: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "video/mp4";
  sizeBytes: number;
  sha256: string;
  durationSeconds?: number;
}

export function readGeneratedMediaReference(
  artifact: Pick<ChatGeneratedArtifactRecord, "kind" | "content">,
): ChatGeneratedMediaReference | undefined {
  if ((artifact.kind !== "image" && artifact.kind !== "video") || artifact.content.length > 2048) return undefined;
  try {
    const decoded = JSON.parse(artifact.content) as Partial<ChatGeneratedMediaReference> | null;
    if (
      !decoded ||
      typeof decoded.attachmentId !== "string" ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(decoded.attachmentId) ||
      typeof decoded.fileName !== "string" ||
      !decoded.fileName ||
      decoded.fileName.length > 255 ||
      typeof decoded.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/u.test(decoded.sha256) ||
      typeof decoded.sizeBytes !== "number" ||
      !Number.isSafeInteger(decoded.sizeBytes) ||
      decoded.sizeBytes < 1 ||
      !decoded.mimeType ||
      (artifact.kind === "video"
        ? decoded.mimeType !== "video/mp4"
        : !["image/png", "image/jpeg", "image/webp"].includes(decoded.mimeType))
    )
      return undefined;
    const { attachmentId, fileName, mimeType, sizeBytes, sha256, durationSeconds } = decoded;
    return {
      attachmentId,
      fileName,
      mimeType,
      sizeBytes,
      sha256,
      ...(artifact.kind === "video" &&
      typeof durationSeconds === "number" &&
      Number.isInteger(durationSeconds) &&
      durationSeconds > 0 &&
      durationSeconds <= 15
        ? { durationSeconds }
        : {}),
    };
  } catch {
    return undefined;
  }
}

export function matchesGeneratedArtifactMediaFilter(
  kind: ChatGeneratedArtifactKind,
  filter?: ChatGeneratedArtifactMediaFilter,
): boolean {
  const media = kind === "image" || kind === "video";
  return !filter || (filter === "media" ? media : filter === "other" ? !media : kind === filter);
}

export type ChatGeneratedArtifactSourceSurface = "chat" | "cowork" | "code";

export interface ChatGeneratedArtifactReference {
  artifactId: string;
  media?: ChatGeneratedMediaReference;
  kind: ChatGeneratedArtifactKind;
  title: string;
  projectId?: string;
  sourceSurface: ChatGeneratedArtifactSourceSurface;
  version: number;
  supersedesArtifactId?: string;
  turnId?: string;
  language?: string;
  providerId?: string;
  model?: string;
  sourceBlockIndex?: number;
  contentHash?: string;
  createdAt: string;
}

export interface ChatGeneratedArtifactRecord {
  artifactId: string;
  media?: ChatGeneratedMediaReference;
  sessionId: string;
  workspaceId?: string;
  projectId?: string;
  turnId: string;
  title: string;
  kind: ChatGeneratedArtifactKind;
  content: string;
  language?: string;
  sourceSurface: ChatGeneratedArtifactSourceSurface;
  version: number;
  supersedesArtifactId?: string;
  providerId?: string;
  model?: string;
  sourceBlockIndex?: number;
  contentHash?: string;
  publicProjection?: {
    artifactRedacted?: true;
    contentRedacted: boolean;
    redactionCount?: number;
    redactedPaths: string[];
    canonicalContentHashRefersToStoredArtifact: true;
  };
  /** Informational design advisories derived from the content on every read of an `html` artifact; never stored. */
  designAdvisories?: import("./design-advisory.js").DesignAdvisory[];
  createdAt: string;
  updatedAt: string;
}

/** Turn activity returned with a sessions list, in the same shape the session status route uses. */
export interface ChatSessionActivitySummary {
  /** One timestamp per list response. */
  observedAt: string;
  latestTurn: { turnId: string; status: ChatTurnLifecycleStatus; startedAt: string; finishedAt?: string } | null;
  turnCounts: Record<(typeof CHAT_SESSION_ACTIVITY_COUNT_KEYS)[number], number>;
}

export interface ChatSessionRecord {
  sessionId: string;
  revision: number;
  sessionKey: string;
  workspaceId?: string;
  scope: ChatSessionScope;
  mode?: ChatMode;
  origin?: ChatSessionOrigin;
  includeInHistory: boolean;
  title?: string;
  pinned: boolean;
  lifecycleStatus: ChatSessionLifecycleStatus;
  archivedAt?: string;
  folderId?: string;
  folderName?: string;
  tags?: string[];
  projectId?: string;
  projectName?: string;
  /** Secret-redacted visible user/assistant text, at most 160 Unicode characters. */
  lastMessagePreview?: string;
  searchHits?: ChatSessionSearchHitRecord[];
  lastHandoff?: ChatSessionHandoffRecord;
  delegationParent?: ChatSessionDelegationParentRecord;
  generatedArtifacts?: ChatGeneratedArtifactReference[];
  forkRelationships?: import("./chat-fork.js").ChatSessionForkRelationship[];
  channel: string;
  account: string;
  /** The channel connection carrying this session; set when its binding transport is "integration". */
  channelConnectionId?: string;
  updatedAt: string;
  lastActivityAt: string;
  tokenTotal: number;
  costUsdTotal: number;
  pinnedGoal?: string;
  goalTurnBudget?: number;
  goalTurnsUsed?: number;
  goalSetAt?: string;
  /** Present only when the list was requested with includeActivity and session status is enabled. */
  activity?: ChatSessionActivitySummary;
}

export interface ChatSessionCreateInput {
  citadelId?: string;
  workspaceId?: string;
  title?: string;
  folderId?: string;
  folderName?: string;
  tags?: string[];
  projectId?: string;
  mode?: ChatMode;
  origin?: ChatSessionOrigin;
  includeInHistory?: boolean;
}

/** Complete scoped membership for a bounded explicit list; absence is authoritative only when complete. */
export interface ChatSessionListMembership {
  sessionIds: string[];
  complete: boolean;
}

export interface ChatSessionListQuery {
  /** Bounded (1..100) membership read; incompatible with sessionId/cursor. */
  sessionIds?: string[];
  /** Exact record lookup, still constrained by workspace and visibility. */
  sessionId?: string;
  scope?: ChatSessionScope | "all";
  citadelId?: string;
  workspaceId?: string;
  projectId?: string;
  folderId?: string;
  tag?: string;
  q?: string;
  view?: ChatSessionLifecycleStatus | "all";
  mode?: ChatMode;
  limit?: number;
  cursor?: string;
  includeHidden?: boolean;
  /** Return each session's turn activity (`ChatSessionRecord.activity`) when session status is enabled. */
  includeActivity?: boolean;
}

export type ChatSessionSearchMode = "discovery" | "scroll" | "browse";

export interface ChatSessionSearchQuery {
  query: string;
  mode?: ChatSessionSearchMode;
  view?: ChatSessionLifecycleStatus | "all";
  citadelId?: string;
  workspaceId?: string;
  surface?: ChatMode;
  limit?: number;
  cursor?: string;
  includeHidden?: boolean;
  /** Return each result session's turn activity (`ChatSessionRecord.activity`) when session status is enabled. */
  includeActivity?: boolean;
}

export interface ChatSessionSearchResult {
  session: ChatSessionRecord;
  hits: ChatSessionSearchHitRecord[];
  matchedFields: string[];
  score: number;
}

export interface ChatSessionSearchResponse {
  items: ChatSessionSearchResult[];
  nextCursor?: string;
  query: string;
  mode: ChatSessionSearchMode;
  generatedAt: string;
}

export interface ChatSessionBulkArchiveInput {
  workspaceId?: string;
  scope?: ChatSessionScope | "all";
  includeHidden?: boolean;
}

export interface ChatSessionBulkArchiveFailure {
  sessionId: string;
  error: string;
}

export interface ChatSessionBulkArchiveResult {
  workspaceId: string;
  scope: ChatSessionScope | "all";
  attemptedCount: number;
  archivedCount: number;
  skippedCount: number;
  failedCount: number;
  archivedSessionIds: string[];
  failures: ChatSessionBulkArchiveFailure[];
}

/**
 * What kind of conversation a channel binding points at. Stored next to the
 * binding target so a channel conversation can be grouped and named without
 * asking the provider again.
 */
export interface ChatChannelConversation {
  kind: "direct" | "group";
  /** Provider user id of the other person; direct conversations only. */
  counterpartActorId?: string;
  /** The person's name (direct) or the group or channel title. */
  title?: string;
}

export interface ChatSessionBindingRecord {
  sessionId: string;
  transport: ChatBindingTransport;
  connectionId?: string;
  target?: string;
  conversation?: ChatChannelConversation;
  writable: boolean;
  createdAt: string;
  updatedAt: string;
}

export type ChatSessionWorkbenchWorktreeStatus = "uninitialized" | "ready" | "missing" | "blocked";

export type ChatSessionWorkbenchValidationStatus = "idle" | "pending" | "passed" | "failed";

export type ChatSessionWorkbenchPackageManager = "pnpm" | "npm" | "yarn" | "bun";

export interface ChatSessionWorkbenchValidationResult {
  status: "passed" | "failed" | "skipped" | "timed_out";
  commandLabel?: string;
  durationMs?: number;
  changedFiles: string[];
  stdoutPreview?: string;
  stderrPreview?: string;
  reason?: string;
}

export type CodeDiagnosticSeverity = "error" | "warning" | "info";

export interface CodeDiagnostic {
  source: string;
  severity: CodeDiagnosticSeverity;
  message: string;
  filePath: string;
  line?: number;
  column?: number;
  code?: string;
}

export interface ChatSessionWorkbenchReadOptions {
  /** Inspect existing state without initializing, synchronizing, or selecting a file. */
  preview?: boolean;
}

export interface ChatSessionWorkbenchRecord {
  sessionId: string;
  projectId?: string;
  packageManager?: ChatSessionWorkbenchPackageManager;
  baseRef?: string;
  worktreePath?: string;
  worktreeStatus: ChatSessionWorkbenchWorktreeStatus;
  activeFilePath?: string;
  diffArtifactId?: string;
  outputArtifactId?: string;
  validationStatus: ChatSessionWorkbenchValidationStatus;
  createdAt: string;
  updatedAt: string;
}

export interface ChatSessionWorkbenchTreeEntry {
  path: string;
  name: string;
  kind: "file" | "directory";
  changed: boolean;
  depth: number;
}

export interface ChatSessionWorkbenchTreeResponse {
  state: ChatSessionWorkbenchRecord;
  rootPath: string;
  changedFiles: string[];
  items: ChatSessionWorkbenchTreeEntry[];
}

export interface ChatSessionWorkbenchFileResponse {
  state: ChatSessionWorkbenchRecord;
  path: string;
  /** Opaque revision bound to the session, project, physical file identity and bytes. */
  revision: string;
  sizeBytes: number;
  modifiedAt: string;
  contentType: string;
  language: string;
  changed: boolean;
  content: string;
  diagnostics?: CodeDiagnostic[];
}

export interface ChatSessionWorkbenchSaveFileRequest {
  path: string;
  content: string;
  /** The reviewed file revision, or null to create a path that must still be absent. */
  expectedRevision: string | null;
}

export type ChatSessionWorkbenchFileOperationKind =
  | "create_file"
  | "create_folder"
  | "rename"
  | "delete"
  | "duplicate"
  | "move";

export interface ChatSessionWorkbenchFileOperationPreviewRequest {
  operation: ChatSessionWorkbenchFileOperationKind;
  path: string;
  targetPath?: string;
  content?: string;
}

export interface ChatSessionWorkbenchFileOperationPreviewResponse {
  /** Binds the action, session, project, source contents and destination parent. */
  revision: string;
  input: ChatSessionWorkbenchFileOperationPreviewRequest;
  sourceKind: "absent" | "file" | "directory";
  affectedPaths: Array<{ path: string; kind: "file" | "directory"; sizeBytes: number }>;
  totalBytes: number;
}

export interface ChatSessionWorkbenchFileOperationRequest extends ChatSessionWorkbenchFileOperationPreviewRequest {
  /** Required revision returned by an explicit file-action review. */
  expectedRevision: string;
}

export interface ChatSessionWorkbenchFileOperationResponse {
  state: ChatSessionWorkbenchRecord;
  operation: ChatSessionWorkbenchFileOperationKind;
  path: string;
  targetPath?: string;
  changedFiles: string[];
  tree: ChatSessionWorkbenchTreeResponse;
  output: ChatSessionWorkbenchOutputResponse;
  diagnostics?: CodeDiagnostic[];
}

export interface ChatSessionWorkbenchFileDiffResponse {
  state: ChatSessionWorkbenchRecord;
  path: string;
  language: string;
  changed: boolean;
  originalContent: string;
  modifiedContent: string;
}

export interface ChatSessionWorkbenchDiffSummary {
  changedFiles: number;
  additions: number;
  deletions: number;
}

export interface ChatSessionWorkbenchDiffResponse {
  /** Opaque review of the scoped HEAD, index and working files. Absent when a safe review is unavailable. */
  revision?: string;
  revertBlockedReason?: string;
  exportBlockedReason?: string;
  state: ChatSessionWorkbenchRecord;
  scopePath: string;
  changedFiles: string[];
  summary: ChatSessionWorkbenchDiffSummary;
  diff: string;
}

export interface ChatSessionWorkbenchCommandRunRequest {
  command: string;
  args?: string[];
  timeoutMs?: number;
}

export interface ChatSessionWorkbenchCommandRunResponse {
  state: ChatSessionWorkbenchRecord;
  run: import("./agentic-runtime.js").AgenticCommandRunRecord;
  output: ChatSessionWorkbenchOutputResponse;
  diagnostics?: CodeDiagnostic[];
}

export interface ChatSessionWorkbenchPatchApplyRequest {
  patch: string;
  checkOnly?: boolean;
}

export interface ChatSessionWorkbenchPatchApplyResponse {
  state: ChatSessionWorkbenchRecord;
  applied: boolean;
  checkOnly: boolean;
  changedFiles: string[];
  output: ChatSessionWorkbenchOutputResponse;
  diagnostics?: CodeDiagnostic[];
}

export interface ChatSessionWorkbenchPatchExportResponse {
  /** Must match the review on display before a client starts the download. */
  revision: string;
  state: ChatSessionWorkbenchRecord;
  patch: string;
  changedFiles: string[];
  summary: ChatSessionWorkbenchDiffSummary;
  generatedAt: string;
}

export interface ChatSessionWorkbenchRevertRequest {
  /** The exact diff reviewed before confirming the destructive action. */
  expectedRevision: string;
}

export interface ChatSessionWorkbenchRevertFileRequest extends ChatSessionWorkbenchRevertRequest {
  path: string;
  /** When reverting from the editor, also check the selected file's displayed version. */
  expectedFileRevision?: string;
}

export interface ChatSessionWorkbenchRevertResponse {
  state: ChatSessionWorkbenchRecord;
  revertedFiles: string[];
  changedFiles: string[];
  output: ChatSessionWorkbenchOutputResponse;
  diagnostics?: CodeDiagnostic[];
}

export interface ChatSessionWorkbenchOutputRunSummary {
  runId: string;
  turnId?: string;
  status: import("./capabilities.js").CodeModeRunRecord["status"];
  language: import("./capabilities.js").CodeModeRunRecord["language"];
  requestedOutputIntent?: string;
  stdoutPreview?: string;
  stderrPreview?: string;
  createdAt: string;
}

export interface ChatSessionWorkbenchOutputResponse {
  state: ChatSessionWorkbenchRecord;
  helperRuns: ChatSessionWorkbenchOutputRunSummary[];
  output: string;
  validation?: ChatSessionWorkbenchValidationResult;
  diagnostics?: CodeDiagnostic[];
  lastUpdatedAt?: string;
}

export interface ChatAttachmentRecord {
  attachmentId: string;
  sessionId: string;
  workspaceId?: string;
  projectId?: string;
  fileName: string;
  mimeType: string;
  mediaType?: ChatAttachmentMediaType;
  sizeBytes: number;
  sha256: string;
  storageRelPath: string;
  extractStatus: "ready" | "unsupported" | "failed";
  extractPreview?: string;
  thumbnailRelPath?: string;
  ocrText?: string;
  transcriptText?: string;
  /** `skipped` marks evidence uploads (artifact renders) that deliberately bypass media analysis. */
  analysisStatus?: "queued" | "running" | "pending" | "ready" | "failed" | "unsupported" | "skipped";
  createdAt: string;
}

/** How many characters of an attached text file the model is given in the prompt. */
export const CHAT_ATTACHMENT_PROMPT_PREVIEW_CHARS = 1600;

const CHAT_ATTACHMENT_TEXT_EXTENSIONS = [".md", ".txt", ".log", ".json", ".yaml", ".yml"];

/** True when the Gateway reads the attachment as text (the one rule shared by extraction and display). */
export function chatAttachmentIsTextLike(file: { fileName: string; mimeType: string }): boolean {
  const mime = file.mimeType.toLowerCase();
  const name = file.fileName.toLowerCase();
  const dot = name.lastIndexOf(".");
  const extension = dot >= 0 ? name.slice(dot) : "";
  return (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    CHAT_ATTACHMENT_TEXT_EXTENSIONS.includes(extension)
  );
}

/** True when only the start of the attached text file reaches the model (byte count is the rule). */
export function chatAttachmentPromptIsPartial(file: {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
}): boolean {
  return chatAttachmentIsTextLike(file) && file.sizeBytes > CHAT_ATTACHMENT_PROMPT_PREVIEW_CHARS;
}

/** One rendered viewport of an `html` generated artifact, stored as a chat attachment (PNG). */
export interface ChatArtifactRenderRecord {
  artifactId: string;
  contentHash: string;
  viewport: string;
  attachmentId: string;
  sha256: string;
  width: number;
  height: number;
  createdAt: string;
}

export interface ChatArtifactRenderResponse {
  artifactId: string;
  contentHash: string;
  renders: ChatArtifactRenderRecord[];
}

/** A critique turn dispatched into the artifact's session; the report arrives as that turn's reply. */
export interface ChatArtifactCritiqueResponse {
  sessionId: string;
  turnId: string;
  /** False when the effective provider cannot inspect images, so the critique ran text-only. */
  visuallyInspected: boolean;
  renders: ChatArtifactRenderRecord[];
}

/**
 * Server-owned provenance for persisted chat content. This value is resolved at
 * trusted ingress boundaries and must never be accepted from an untrusted event
 * payload.
 */
export type ChatMessageSourceAuthority =
  | "operator"
  | "external_channel"
  | "agent_proposed"
  | "trusted_lifecycle"
  | "unknown";

export interface ChatMessageRecord {
  messageId: string;
  sessionId: string;
  role: ChatMessageRole;
  actorType: "user" | "agent" | "system";
  actorId: string;
  sourceAuthority: ChatMessageSourceAuthority;
  content: string;
  parts?: ChatInputPart[];
  timestamp: string;
  tokenInput?: number;
  tokenOutput?: number;
  costUsd?: number;
  attachments?: Array<{
    attachmentId: string;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
  }>;
  /**
   * Set true when this user message was injected into an active run via /steer.
   * Surfaces on transcript entries so operators can audit which prompts steered.
   */
  steered?: boolean;
  /**
   * Links the message to a parent delegation step. Set on the [Subagent Task]
   * first message of a child session so the lineage is queryable from the message.
   */
  parentDelegationStepId?: string;
}

/** One explicitly selected recovery target; absent means fallback is off. */
export interface ChatProviderFallbackPreference {
  providerId: string;
  model: string;
  allowLocalToCloud: boolean;
}

export const MAX_CHAT_PROVIDER_FALLBACKS = 3;

export function hasDistinctChatProviderFallbackTargets(targets: readonly ChatProviderFallbackPreference[]): boolean {
  return new Set(targets.map(({ providerId, model }) => JSON.stringify([providerId, model]))).size === targets.length;
}

export interface ChatSessionPrefsRecord {
  sessionId: string;
  revision: number;
  mode: ChatMode;
  planningMode: ChatPlanningMode;
  /** The saved agent this chat uses. Applies from the next message. */
  agentId?: string;
  providerId?: string;
  model?: string;
  providerFallback?: ChatProviderFallbackPreference;
  providerFallbacks?: ChatProviderFallbackPreference[];
  imageProviderId?: string;
  imageModel?: string;
  webMode: ChatWebMode;
  memoryMode: ChatMemoryMode;
  thinkingLevel: ChatThinkingLevel;
  speedMode?: ChatSpeedMode;
  subagentPolicy?: ChatSubagentPolicy;
  toolAutonomy: "safe_auto" | "manual";
  visionFallbackModel?: string;
  orchestrationEnabled: boolean;
  orchestrationIntensity: ChatOrchestrationIntensity;
  orchestrationVisibility: ChatOrchestrationVisibility;
  orchestrationProviderPreference: ChatOrchestrationProviderPreference;
  orchestrationReviewDepth: ChatOrchestrationReviewDepth;
  orchestrationParallelism: ChatOrchestrationParallelism;
  codeAutoApply: ChatCodeAutoApplyPosture;
  proactiveMode?: ChatProactiveMode;
  autonomyBudget?: ChatAutonomyBudget;
  retrievalMode?: ChatRetrievalMode;
  reflectionMode?: ChatReflectionMode;
  createdAt: string;
  updatedAt: string;
}

export interface ChatAutonomyBudget {
  maxActionsPerHour: number;
  maxActionsPerTurn: number;
  cooldownSeconds: number;
}

export interface ChatSessionPrefsPatch {
  expectedRevision?: number;
  mode?: ChatMode;
  planningMode?: ChatPlanningMode;
  /** Null stops using an agent. */
  agentId?: string | null;
  providerId?: string;
  model?: string;
  providerFallback?: ChatProviderFallbackPreference | null;
  providerFallbacks?: ChatProviderFallbackPreference[];
  imageProviderId?: string;
  imageModel?: string;
  webMode?: ChatWebMode;
  memoryMode?: ChatMemoryMode;
  thinkingLevel?: ChatThinkingLevel;
  speedMode?: ChatSpeedMode;
  subagentPolicy?: ChatSubagentPolicy;
  toolAutonomy?: "safe_auto" | "manual";
  visionFallbackModel?: string;
  orchestrationEnabled?: boolean;
  orchestrationIntensity?: ChatOrchestrationIntensity;
  orchestrationVisibility?: ChatOrchestrationVisibility;
  orchestrationProviderPreference?: ChatOrchestrationProviderPreference;
  orchestrationReviewDepth?: ChatOrchestrationReviewDepth;
  orchestrationParallelism?: ChatOrchestrationParallelism;
  codeAutoApply?: ChatCodeAutoApplyPosture;
  proactiveMode?: ChatProactiveMode;
  autonomyBudget?: Partial<ChatAutonomyBudget>;
  retrievalMode?: ChatRetrievalMode;
  reflectionMode?: ChatReflectionMode;
}

export interface ChatModePresetRecord {
  mode: ChatMode;
  label: string;
  summary: string;
  teamBehavior: ChatModeTeamBehavior;
  teamBehaviorLabel: string;
  teamBehaviorSummary: string;
  growthPolicyLabel: string;
  growthPolicySummary: string;
  allowsDynamicTeamGrowth: boolean;
  defaultPrefs: Pick<
    ChatSessionPrefsPatch,
    | "planningMode"
    | "webMode"
    | "thinkingLevel"
    | "speedMode"
    | "subagentPolicy"
    | "toolAutonomy"
    | "orchestrationEnabled"
    | "orchestrationIntensity"
    | "orchestrationVisibility"
    | "orchestrationProviderPreference"
    | "orchestrationReviewDepth"
    | "orchestrationParallelism"
    | "codeAutoApply"
    | "proactiveMode"
    | "autonomyBudget"
    | "retrievalMode"
    | "reflectionMode"
  >;
  requiresProjectBindingForExecution?: boolean;
}

export const CHAT_MODE_PRESETS = {
  chat: {
    mode: "chat",
    label: "Chat",
    summary: "Fast conversation with lightweight orchestration and compact trace defaults.",
    teamBehavior: "single_lead",
    teamBehaviorLabel: "Single lead",
    teamBehaviorSummary: "Chat stays single-assistant by default and keeps orchestration low-friction.",
    growthPolicyLabel: "No silent team growth",
    growthPolicySummary:
      "Chat may suggest delegation or escalation, but it does not silently add specialists on its own.",
    allowsDynamicTeamGrowth: false,
    defaultPrefs: {
      planningMode: "off",
      webMode: "auto",
      thinkingLevel: "standard",
      speedMode: "standard",
      subagentPolicy: "ask_when_useful",
      toolAutonomy: "safe_auto",
      orchestrationEnabled: true,
      orchestrationIntensity: "minimal",
      orchestrationVisibility: "summarized",
      orchestrationProviderPreference: "speed",
      orchestrationReviewDepth: "off",
      orchestrationParallelism: "auto",
      codeAutoApply: "manual",
      proactiveMode: "auto_safe",
      autonomyBudget: {
        maxActionsPerHour: 6,
        maxActionsPerTurn: 2,
        cooldownSeconds: 60,
      },
      retrievalMode: "standard",
      reflectionMode: "off",
    },
  },
  cowork: {
    mode: "cowork",
    label: "Cowork",
    summary: "Guided multi-step execution with visible orchestration, checkpoints, and collaboration controls.",
    teamBehavior: "guided_swarm",
    teamBehaviorLabel: "Guided swarm",
    teamBehaviorSummary:
      "Cowork keeps one visible lead agent and adds specialists only through explicit, traceable workflow rules.",
    growthPolicyLabel: "Visible capped growth",
    growthPolicySummary:
      "Specialist expansion is allowed here, but every growth step must stay attributable, capped, and legible in the run trace.",
    allowsDynamicTeamGrowth: true,
    defaultPrefs: {
      planningMode: "off",
      webMode: "auto",
      thinkingLevel: "extended",
      speedMode: "standard",
      subagentPolicy: "ask_when_useful",
      toolAutonomy: "safe_auto",
      orchestrationEnabled: true,
      orchestrationIntensity: "balanced",
      orchestrationVisibility: "expandable",
      orchestrationProviderPreference: "balanced",
      orchestrationReviewDepth: "standard",
      orchestrationParallelism: "parallel",
      codeAutoApply: "manual",
      proactiveMode: "auto_full",
      autonomyBudget: {
        maxActionsPerHour: 12,
        maxActionsPerTurn: 4,
        cooldownSeconds: 30,
      },
      retrievalMode: "layered",
      reflectionMode: "on",
    },
  },
  code: {
    mode: "code",
    label: "Code",
    summary:
      "Project-bound implementation and review with stricter defaults for quality, visibility, and apply posture.",
    teamBehavior: "constrained_squad",
    teamBehaviorLabel: "Constrained squad",
    teamBehaviorSummary:
      "Code stays project-bound and favors tight specialist splits such as implement, review, and test.",
    growthPolicyLabel: "Project-bound specialist growth",
    growthPolicySummary: "Specialist expansion is allowed only inside tighter project and execution rules than Cowork.",
    allowsDynamicTeamGrowth: true,
    defaultPrefs: {
      planningMode: "off",
      webMode: "auto",
      thinkingLevel: "extended",
      speedMode: "standard",
      subagentPolicy: "ask_when_useful",
      toolAutonomy: "safe_auto",
      orchestrationEnabled: true,
      orchestrationIntensity: "balanced",
      orchestrationVisibility: "expandable",
      orchestrationProviderPreference: "quality",
      orchestrationReviewDepth: "strict",
      orchestrationParallelism: "auto",
      codeAutoApply: "manual",
      proactiveMode: "auto_full",
      autonomyBudget: {
        maxActionsPerHour: 12,
        maxActionsPerTurn: 4,
        cooldownSeconds: 30,
      },
      retrievalMode: "layered",
      reflectionMode: "on",
    },
    requiresProjectBindingForExecution: true,
  },
} satisfies Record<ChatMode, ChatModePresetRecord>;

export function getChatModePreset(mode: ChatMode): ChatModePresetRecord {
  return CHAT_MODE_PRESETS[mode];
}

export function buildChatModePrefsPatch(mode: ChatMode): ChatSessionPrefsPatch {
  return {
    mode,
    ...getChatModePreset(mode).defaultPrefs,
  };
}

export function applyChatModePresetToPatch(input: ChatSessionPrefsPatch): ChatSessionPrefsPatch {
  if (!input.mode) {
    return input;
  }
  return {
    ...buildChatModePrefsPatch(input.mode),
    ...input,
  };
}

export function chatModeRequiresProjectBinding(mode: ChatMode): boolean {
  return getChatModePreset(mode).requiresProjectBindingForExecution === true;
}

export interface ChatCitationRecord {
  citationId: string;
  title?: string;
  url: string;
  snippet?: string;
  sourceType?: "web" | "file" | "tool" | "memory";
  /** Verbatim quotes matched against page text fetched by this turn. */
  passages?: Array<{ text: string; toolRunId: string }>;
  knowledge?: ThreadKnowledgeCitationRecord;
  provenance?: MemoryCitationProvenance;
}

export interface ChatToolRunRecord {
  toolRunId: string;
  turnId: string;
  sessionId: string;
  toolName: string;
  status: "started" | "executed" | "blocked" | "approval_required" | "failed";
  approvalId?: string;
  startedAt: string;
  finishedAt?: string;
  args?: Record<string, unknown>;
  result?: Record<string, unknown> & {
    approvalOutcome?: ApprovalResolutionOutcome;
    approvalActionOutcome?: ApprovalActionOutcome;
  };
  reused?: boolean;
  reusedFromToolRunId?: string;
  reuseReason?: string;
  error?: string;
  failureGuidance?: string;
  /** Planning-time upper bound frozen before any dispatch can occur. */
  effectPotential?: import("./tool-effect-truth.js").ToolEffectPotential;
  /** Uncertain recovery posture only; concrete effects use effectOutcomeKind + evidence refs. */
  effectDisposition?: import("./tool-effect-truth.js").ToolEffectDisposition;
  effectOutcomeKind?: import("./tool-effect-truth.js").ToolEffectOutcomeKind;
  effectEvidence?: import("./tool-effect-truth.js").ToolEffectEvidenceRecord;
}

export type ChatTurnLifecycleStatus =
  | "queued"
  | "running"
  | "waiting_for_tool"
  | "waiting_for_approval"
  | "waiting_for_user_input"
  | "completed"
  | "partial"
  | "failed"
  | "cancelled";

export type ChatTurnFailureClass =
  | "provider_timeout"
  | "network_interrupted"
  | "tool_blocked"
  | "tool_failed"
  | "auth_required"
  | "tool_loop_guard"
  | "global_circuit_breaker"
  | "tool_run_budget_exceeded"
  | "turn_budget_exceeded"
  | "budget_exceeded"
  | "approval_required"
  | "interrupted_by_restart"
  | "skill_security_blocked"
  | "guidance_security_blocked"
  | "provider_rate_limited"
  | "context_too_long"
  | "provider_billing"
  | "unknown";

export type ChatTurnCompletionStatus = "complete" | "truncated" | "interrupted" | "backgrounded";

export type ChatTurnRepairKind =
  | "degraded_answer_synthesis"
  | "incomplete_truncated_completion"
  | "deterministic_empty_output_synthesis"
  | "cowork_contract_normalization"
  | "prompt_pack_harness_normalization"
  | "tool_call_repair";

export type ChatTurnRepairSource = "orchestrator" | "prompt_pack_harness" | "stream_layer";

export type ChatTurnRecoveryAction =
  | "retry"
  | "retry_narrower"
  | "continue_from_partial"
  | "reconnect_auth"
  | "approve_pending_step"
  | "switch_to_deep_mode"
  | "review_skill_security"
  | "review_workspace_guidance"
  | "check_gateway_connection"
  | "wait_and_retry"
  | "change_spending_limit"
  | "shorten_conversation"
  | "check_provider_plan";

/** Public, credential-free findings from the Gateway's MCP admission checks in Chat. */
export const CHAT_MCP_ACCESS_MESSAGES = {
  sign_in:
    "Saved MCP tools in Chat require an authenticated operator session. Configure supported Gateway authentication and start a new Chat turn.",
  tool_policy: "The Gateway tool policy denies this MCP tool. Review the MCP rules in your tool policy.",
  permission_profile: "This Chat’s permission profile does not include the selected MCP tool.",
  scoped_grant: "A scoped tool grant blocks this MCP request.",
  citadel_policy: "A Citadel access rule denies this MCP tool.",
  workspace_scope: "The selected MCP server is outside this workspace’s capability scope.",
  server_disabled: "The selected MCP server is disabled.",
  server_quarantined: "The selected MCP server is quarantined.",
  server_sign_in: "The selected MCP server needs to be signed in again.",
  server_disconnected: "The selected MCP server is disconnected.",
  server_tool_policy: "The selected MCP server’s tool rules block this MCP tool.",
  tool_unavailable: "The requested MCP tool is unavailable on the selected server.",
  discovery_failed: "Chat could not read the selected MCP server’s tool catalog.",
  policy_unavailable: "Chat could not verify access to the selected MCP tool.",
} as const;

export type ChatMcpAccessBlocker = keyof typeof CHAT_MCP_ACCESS_MESSAGES;

export interface ChatTurnFailureRecord {
  failureClass: ChatTurnFailureClass;
  message: string;
  retryable?: boolean;
  recommendedAction?: ChatTurnRecoveryAction;
  provider?: ChatProviderFailureRecord;
  /** Hash-only promptware evidence. Raw rejected skill instructions are never persisted here. */
  security?: ChatSkillSecurityFailureRecord;
  /** Set only when a subscription's usage limit stopped the answer, not for an ordinary rate limit. */
  planLimit?: ChatPlanLimitFailureRecord;
  /**
   * Set only when a reply that was still getting somewhere ended early with its results kept, so it can be continued:
   * at a limit the user set for Chat replies or for one agent, or because the model could not read much more.
   */
  replyStop?: "user_limit" | "agent_limit" | "context_full";
}

export interface ChatPlanLimitFailureRecord {
  /** When the provider said the limit resets. Absent when it gave no time. */
  resetsAt?: string;
}

/** The one retry a conversation can have waiting for its plan limit to reset. */
export interface ChatPlanLimitRetryRecord {
  sessionId: string;
  /** The stopped turn the retry answers again. */
  turnId: string;
  retryAt: string;
  createdAt: string;
  /** `failed` when the time passed and the retry could not start. */
  status: "waiting" | "failed";
}

export interface ChatPlanLimitRetryResponse {
  item: ChatPlanLimitRetryRecord | null;
}

export interface ChatSkillSecurityFailureRecord {
  scannerVersion: string;
  skillIds: string[];
  /** Workspace guidance files (PRODUCT.md / DESIGN.md) that failed the scan; present for guidance_security_blocked. */
  guidanceFiles?: string[];
  ruleIds: string[];
  evidenceHashes: string[];
}

export interface ChatTurnRepairRecord {
  applied: boolean;
  kind?: ChatTurnRepairKind;
  source?: ChatTurnRepairSource;
  preRepairContent?: string;
  postRepairContent?: string;
}

/**
 * Honest sidecar for a turn that finished `completed`/`partial` but only after
 * a recovery ladder ran (P0-B). Additive and optional so existing consumers and
 * the `status` union are untouched: a turn that completed cleanly omits it.
 */
export interface ChatTurnDegradedRecord {
  /** Short machine/audit reason the turn ended degraded (e.g. "turn_budget_exceeded"). */
  reason: string;
  /** True when a model pass recovered a real answer rather than a deterministic template. */
  recoveredByModel: boolean;
}

/** A file-mutating tool call that failed and was not superseded by a later success. */
export interface ChatTurnFailedFileMutationRecord {
  toolName: string;
  path?: string;
  error: string;
}

/**
 * Input-token truth for the first provider request that belonged to the turn's
 * effective execution route. This is intentionally separate from aggregate
 * loop/repair usage: later tool-loop, fallback, or repair calls must never be
 * mistaken for the original prompt size used by compaction hysteresis.
 */
export interface ChatTurnFirstProviderRequestUsageRecord {
  /** Provider-reported input tokens, when that exact first request returned them. */
  reportedInputTokens?: number;
  /** Reported value or the deterministic request estimate when reporting was unavailable. */
  effectiveInputTokens: number;
  source: "provider_reported" | "deterministic_estimate";
  availability: "reported" | "unavailable";
  unavailableReason?: "provider_usage_missing" | "request_failed_before_usage";
  providerId?: string;
  model?: string;
  /**
   * Stable provider/model/capability-selection dimension used by compaction.
   * Omitted when the response proves the first request executed on a different
   * effective provider/model than the sealed dimension.
   */
  compactionDimensionHash?: string;
}

export interface ChatTurnCompletionRecord {
  finishReason?: string;
  status: ChatTurnCompletionStatus;
  repaired: boolean;
  repair?: ChatTurnRepairRecord;
  usage?: ChatStreamUsageRecord;
  latencyMs?: number;
  providerCallCount?: number;
  firstProviderRequestUsage?: ChatTurnFirstProviderRequestUsageRecord;
  /** Static checks of an explicitly requested TypeScript function. No source or draft text is retained here. */
  codeVerification?: {
    correction: "unsupported" | "not_needed" | "unavailable" | "rejected" | "unchanged" | "applied";
    /** A bounded static edit can repair an explicit clamp without another model call. */
    staticClamp?: "min" | "max";
    /** Static checks of independent window and exclusive input limits, separate from a user example. */
    inputLimit?: "matched" | "mismatched" | "unsupported";
    initialInputLimit?: "matched" | "mismatched" | "unsupported";
    staticInputLimit?: true;
    diagnostics: number[];
    initialDiagnostics?: number[];
    example?: "unsupported" | "matched" | "mismatched";
    initialExample?: "unsupported" | "matched" | "mismatched";
    unresolved?: number;
  };
  /** Local turn diagnostics, only for a single llama.cpp call without fallback. */
  localInference?: {
    /** Gateway prompt preparation, prior to the agent runner. */
    preparationMs?: number;
    /** Time inside the runner before starting the provider call. */
    beforeProviderMs?: number;
    /** From the model call to the first nonempty visible text delta. Includes prompt evaluation. */
    firstTextMs?: number;
    promptMs?: number;
    promptTokens?: number;
    generationMs?: number;
    tokensPerSecond?: number;
    cachedTokens?: number;
  };
  /**
   * Audit marker set when a recoverable failure was cleared at turn
   * finalization because the assistant content was judged substantive.
   * Preserves what would otherwise be an invisible failure-suppression.
   */
  failureCleared?: {
    failureClass: ChatTurnFailureClass;
    message: string;
  };
  /**
   * Set when the answer-recovery ladder engaged: the turn did not complete
   * cleanly on the first pass. Populated instead of silently relying on
   * `status: "completed"` so consumers can distinguish a clean answer from a
   * recovered/degraded one.
   */
  degraded?: ChatTurnDegradedRecord;
  /**
   * File-mutating tool calls (fs.write/move/delete/copy and artifact/document
   * generators) that failed and were not superseded by a later successful write
   * to the same path. Surfaced so a "completed" turn never hides lost writes.
   */
  failedFileMutations?: ChatTurnFailedFileMutationRecord[];
}

export type ChatUsageCostSource = "provider_reported" | "estimated" | "mixed" | "unknown";

export interface ChatProviderFailureRecord {
  code?: string;
  message?: string;
  status?: string;
  responseId?: string;
  type?: string;
}

export interface ChatTurnDurableRecord {
  runId?: string;
  status?: DurableRunStatus | "backgrounded";
  checkpointKind?: string;
  workerHealth?: import("./durable.js").DurableWorkerHealth;
  recoveryState?: import("./durable.js").DurableRecoveryState;
  recoverySummary?: string;
}

export function getChatTurnRecoveryAction(failureClass: ChatTurnFailureClass): ChatTurnRecoveryAction {
  switch (failureClass) {
    case "provider_timeout":
      return "retry";
    case "network_interrupted":
      return "check_gateway_connection";
    case "tool_blocked":
    case "tool_failed":
    case "tool_loop_guard":
    case "global_circuit_breaker":
    case "tool_run_budget_exceeded":
      return "retry_narrower";
    case "auth_required":
      return "reconnect_auth";
    case "turn_budget_exceeded":
      return "switch_to_deep_mode";
    case "budget_exceeded":
      return "change_spending_limit";
    case "approval_required":
      return "approve_pending_step";
    case "interrupted_by_restart":
      return "retry";
    case "skill_security_blocked":
      return "review_skill_security";
    case "guidance_security_blocked":
      return "review_workspace_guidance";
    case "provider_rate_limited":
      return "wait_and_retry";
    case "context_too_long":
      return "shorten_conversation";
    case "provider_billing":
      return "check_provider_plan";
    default:
      return "retry";
  }
}

export function getChatTurnRecoveryActionLabel(action: ChatTurnRecoveryAction): string {
  switch (action) {
    case "retry":
      return "Retry the turn";
    case "retry_narrower":
      return "Retry with a narrower request";
    case "continue_from_partial":
      return "Continue from the strongest leads";
    case "reconnect_auth":
      return "Reconnect auth";
    case "approve_pending_step":
      return "Approve the pending step";
    case "switch_to_deep_mode":
      return "Switch to Deep mode";
    case "check_gateway_connection":
      return "Check the gateway connection";
    case "review_skill_security":
      return "Review skill security";
    case "review_workspace_guidance":
      return "Review workspace guidance";
    case "wait_and_retry":
      return "Wait a moment, then retry";
    case "change_spending_limit":
      return "Change the daily spending limit";
    case "shorten_conversation":
      return "Start a new conversation";
    case "check_provider_plan":
      return "Check the provider account";
  }
}

export function getChatTurnRecoveryActionSummary(action: ChatTurnRecoveryAction): string {
  switch (action) {
    case "retry":
      return "Run the same turn again once. If it repeats, narrow the request before retrying.";
    case "retry_narrower":
      return "Ask for a smaller slice of the task so the next pass can finish cleanly.";
    case "continue_from_partial":
      return "Ask GoatCitadel to continue from the strongest leads or partial results it already gathered.";
    case "reconnect_auth":
      return "Reconnect the provider or integration auth, then resend the turn.";
    case "approve_pending_step":
      return "Review the pending approval so the turn can continue.";
    case "switch_to_deep_mode":
      return "Switch Web to Deep and resend if you want a slower, more exhaustive pass.";
    case "check_gateway_connection":
      return "Check the gateway or network connection, then retry the turn.";
    case "review_skill_security":
      return "Disable or re-review the named skill, then retry the turn after it passes the current security scan.";
    case "review_workspace_guidance":
      return "Edit the workspace PRODUCT.md or DESIGN.md named in the error under Settings › Workspaces › Design context, then send the message again.";
    case "wait_and_retry":
      return "The provider is limiting how often it takes requests. Wait a minute, then retry, or pick another model.";
    case "change_spending_limit":
      return "Raise or remove your daily spending limit in Settings › Safety, switch to a subscription or local model, or continue after midnight UTC.";
    case "shorten_conversation":
      return "This conversation is now longer than the model can read at once. Start a new conversation, or pick a model that reads more.";
    case "check_provider_plan":
      return "The provider turned the request down for account reasons, such as no credit left or a model the plan does not include. Check the account with the provider, or pick another model.";
  }
}

export const CHAT_TURN_ACTIVE_STATUSES = [
  "queued",
  "running",
  "waiting_for_tool",
  "waiting_for_approval",
  "waiting_for_user_input",
] as const satisfies ChatTurnLifecycleStatus[];

/** The turn statuses a sessions list counts per session; the same buckets as session status `turnCounts`. */
export const CHAT_SESSION_ACTIVITY_COUNT_KEYS = CHAT_TURN_ACTIVE_STATUSES;

export const CHAT_TURN_TERMINAL_STATUSES = [
  "completed",
  "partial",
  "failed",
  "cancelled",
] as const satisfies ChatTurnLifecycleStatus[];

export function isChatTurnActiveStatus(status: ChatTurnLifecycleStatus): boolean {
  return (CHAT_TURN_ACTIVE_STATUSES as readonly string[]).includes(status);
}

export function isChatTurnTerminalStatus(status: ChatTurnLifecycleStatus): boolean {
  return (CHAT_TURN_TERMINAL_STATUSES as readonly string[]).includes(status);
}

export interface ChatCapabilityUpgradeSuggestion {
  kind: "existing_but_disabled" | "skill_import" | "mcp_template" | "code_mode_build";
  title: string;
  summary: string;
  reason: string;
  sourceProvider?: SkillSourceProvider | "mcp_template" | "code_mode";
  sourceRef?: string;
  riskLevel?: "low" | "medium" | "high";
  recommendedAction:
    | "enable_skill"
    | "install_skill_disabled"
    | "install_skill_enable"
    | "add_mcp_template"
    | "review_tool_access"
    /** Historical suggestion; new turns use review_tool_access. */
    | "switch_tool_profile"
    | "connect_mcp"
    | "build_code_mode_skill_candidate";
  candidateId?: string;
  sourceSessionId?: string;
  sourceTurnId?: string;
  intendedBehavior?: string;
  candidateType?: "self_generated_skill";
  requiredPermissions?: string[];
  validationExpectation?: string;
  rollbackPosture?: string;
  requiresUserApproval: true;
}

export interface ChatOrchestrationProviderSelection {
  role: string;
  providerId?: string;
  model?: string;
  modelSelection?: ChatOrchestrationModelSelectionEvidence;
}

export interface ChatOrchestrationModelCandidateEvidence {
  providerId: string;
  model: string;
  score: number;
  selected: boolean;
  reasons: string[];
}

export interface ChatOrchestrationModelSelectionEvidence {
  mode: "report_only";
  role: string;
  providerPreference: ChatOrchestrationProviderPreference;
  selectedProviderId?: string;
  selectedModel?: string;
  reasons: string[];
  inputs: {
    capabilityCount: number;
    usedProviderCount: number;
    explicitProviderPin: boolean;
    explicitModelPin: boolean;
  };
  candidates: ChatOrchestrationModelCandidateEvidence[];
}

export interface ChatOrchestrationSpecialistSelection {
  candidateId: string;
  title: string;
  role: string;
  baseRole: string;
  summary: string;
  matchReason: string;
  routingMode: ChatSpecialistCandidateRoutingMode;
}

export interface ChatOrchestrationRouteDecision {
  modePolicy: ChatMode;
  workflowTemplate: string;
  hidden: boolean;
  visibility: ChatOrchestrationVisibility;
  intensity: ChatOrchestrationIntensity;
  providerPreference: ChatOrchestrationProviderPreference;
  reviewDepth: ChatOrchestrationReviewDepth;
  parallelism: ChatOrchestrationParallelism;
  selectedRoles: string[];
  selectedProviders: ChatOrchestrationProviderSelection[];
  specialistCandidates?: ChatOrchestrationSpecialistSelection[];
  triggerReason: string;
}

export interface ChatOrchestrationStepSummary {
  stepId: string;
  role: string;
  label?: string;
  index: number;
  status: ChatDelegationStepStatus;
  waitStatus?: Extract<ChatTurnLifecycleStatus, "waiting_for_tool" | "waiting_for_approval" | "waiting_for_user_input">;
  specialistCandidateId?: string;
  specialistTitle?: string;
  specialistRole?: string;
  providerId?: string;
  model?: string;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  summary?: string;
  error?: string;
  degradedHandoffStepIds?: string[];
  prompt?: OrchestrationPromptReference;
}

export interface ChatOrchestrationSummary {
  runId: string;
  objective: string;
  workflowTemplate: string;
  status: ChatDelegationRunStatus;
  modePolicy: ChatMode;
  visibility: ChatOrchestrationVisibility;
  finalSummary?: string;
  integritySignals?: string[];
  routeDecision: ChatOrchestrationRouteDecision;
  steps: ChatOrchestrationStepSummary[];
}

export type ChatExecutionPlanStatus =
  | "drafted"
  | "ready"
  | "running"
  | "completed"
  | "partial"
  | "failed"
  | "cancelled";

export type ChatExecutionPlanStepStatus = "pending" | "running" | "completed" | "failed" | "cancelled";

export type ChatExecutionPlanSource = "planner" | "workflow_template" | "planner_with_template_fallback";

export interface ChatExecutionPlanStepRecord {
  stepId: string;
  index: number;
  objective: string;
  successCriteria?: string;
  suggestedTools?: string[];
  expectedOutput?: string;
  parallelizable: boolean;
  dependsOnStepIds?: string[];
  delegatedRole?: string;
  status: ChatExecutionPlanStepStatus;
  summary?: string;
  error?: string;
  startedAt?: string;
  finishedAt?: string;
  childRunId?: string;
  durableRunId?: string;
  childSessionId?: string;
  childTurnId?: string;
}

export interface ChatExecutionPlanRecord {
  planId: string;
  sessionId: string;
  turnId: string;
  mode: ChatMode;
  planningMode: ChatPlanningMode;
  status: ChatExecutionPlanStatus;
  source: ChatExecutionPlanSource;
  advisoryOnly: boolean;
  objective: string;
  summary: string;
  steps: ChatExecutionPlanStepRecord[];
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface ChatConversationSummaryRecord {
  continuityLedger?: import("./chat-continuity.js").ChatContinuityLedgerV1;
  summaryId: string;
  sessionId: string;
  branchHeadTurnId: string;
  startTurnId: string;
  endTurnId: string;
  turnIds: string[];
  sourceHash: string;
  /** Stable identity for an exact ordered turn-id/source-hash summary window. */
  windowKey?: string;
  tokenEstimate: number;
  summary: string;
  createdAt: string;
  updatedAt: string;
}

export interface ChatCompactionStateRecord {
  stateKey: string;
  sessionId: string;
  dimensionHash: string;
  providerId?: string;
  model?: string;
  profileFingerprint?: string;
  boundaryTurnIds: string[];
  boundarySourceHash: string;
  baselineInputTokens: number;
  lastObservedInputTokens: number;
  observedTurnCount: number;
  armed: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Whether "Compact now" can do anything for the selected branch. */
export type ChatContextCompactionAvailability =
  | "available"
  /** No older messages can be shortened. */
  | "nothing_to_compact"
  /** Asked for, and applied with the next message. */
  | "requested"
  /** Shortening is paused until its own recovery action is approved. */
  | "paused";

/** Why shortening is paused, and what the action that ends the pause is bound to. */
export interface ChatContextCompactionPause {
  /** `force` allows one more try. `repair` first sets a damaged saved state aside. */
  actionKind: ChatCompactionBreakerActionKind;
  lastOutcome: ChatCompactionAttemptOutcome;
  dimensionHash: string;
  breakerRevision: number;
  /** An approval this operator already asked for, pending or given, that can still start exactly this recovery. */
  approvalId?: string;
}

/** How much of the model's context window the conversation filled when it was last sent. */
export interface ChatContextUsageResponse {
  sessionId: string;
  /** Null until an answer has recorded its size. */
  usage: {
    usedTokens: number;
    /** Absent when the model's window is unknown. */
    contextWindowTokens?: number;
    /** False when the provider reported no count and the size is GoatCitadel's own estimate. */
    providerReported: boolean;
  } | null;
  compaction: ChatContextCompactionAvailability;
  /** Only while `compaction` is `paused`. */
  pause?: ChatContextCompactionPause;
  /** An approved retry waits for this operator's next message until then; `compaction` is `requested` meanwhile. */
  retryUntil?: string;
}

export type ChatCompactionBreakerStatus = "closed" | "awaiting_evidence" | "tripped" | "blocked_corrupt";

export type ChatCompactionAttemptDisposition = "structured" | "fallback" | "no_progress";

export type ChatCompactionAttemptOutcome = "healthy" | "ineffective" | "fallback" | "no_progress" | "unverified";

export type ChatCompactionBreakerActionKind = "force" | "repair";

export type ChatCompactionBreakerActionStatus = "pending" | "consumed" | "expired" | "rejected";

export interface ChatCompactionBreakerActionRecord {
  actionId: string;
  sessionId: string;
  dimensionHash: string;
  actionKind: ChatCompactionBreakerActionKind;
  expectedBreakerRevision: number;
  actorHash: string;
  requestEvidenceHash: string;
  policyDecisionHash: string;
  auditEvidenceHash: string;
  approvalId?: string;
  reason: string;
  status: ChatCompactionBreakerActionStatus;
  rejectionReason?: string;
  createdAt: string;
  expiresAt: string;
  consumedAt?: string;
  resultingAttemptId?: string;
  resultingBreakerRevision?: number;
  quarantinedStateKey?: string;
  updatedAt: string;
}

export interface ChatCompactionBreakerActionCreateRequest {
  dimensionHash: string;
  actionKind: ChatCompactionBreakerActionKind;
  expectedBreakerRevision: number;
  reason: string;
  /** Short-lived authorization window. The Gateway applies a stricter maximum. */
  expiresInSeconds?: number;
  approvalId?: string;
}

export interface ChatCompactionBreakerActionCreateResponse {
  action: ChatCompactionBreakerActionRecord;
}

export interface ChatCompactionBreakerApprovalCreateRequest {
  dimensionHash: string;
  actionKind: ChatCompactionBreakerActionKind;
  expectedBreakerRevision: number;
  reason: string;
  /** Short-lived approval window. The Gateway applies a strict maximum. */
  expiresInSeconds?: number;
}

export interface ChatCompactionBreakerApprovalCreateResponse {
  approval: import("./approvals.js").ApprovalRequest;
  approvalBindingHash: string;
}

export interface ChatCompactionBreakerRepairResponse {
  action: ChatCompactionBreakerActionRecord;
  breaker: ChatCompactionBreakerRecord;
}

/**
 * Durable, per-provider/model/capability-dimension anti-thrashing truth.
 *
 * Boundary state remains branch-specific. This aggregate deliberately does
 * not: a restart or fork must not erase two proven ineffective/fallback
 * attempts for the same logical session and sealed execution dimension.
 */
export interface ChatCompactionBreakerRecord {
  sessionId: string;
  dimensionHash: string;
  providerId?: string;
  model?: string;
  profileFingerprint?: string;
  status: ChatCompactionBreakerStatus;
  fallbackStreak: number;
  ineffectiveStreak: number;
  pendingAttemptId?: string;
  pendingStateKey?: string;
  pendingBranchHeadTurnId?: string;
  pendingObservedTurnCount?: number;
  pendingDisposition?: ChatCompactionAttemptDisposition;
  pendingStartedAt?: string;
  lastAttemptId?: string;
  lastEvidenceTurnId?: string;
  lastEvidenceInputTokens?: number;
  lastOutcome: ChatCompactionAttemptOutcome;
  revision: number;
  lastRepairedAt?: string;
  lastRepairedActorHash?: string;
  lastRepairReason?: string;
  createdAt: string;
  updatedAt: string;
}

export type ChatToolLoopGuardSeverity = "warning" | "critical" | "global_circuit_breaker";

export interface ChatToolLoopGuardEventRecord {
  eventId: string;
  detector: import("./policy.js").ToolLoopDetectorKind;
  severity: ChatToolLoopGuardSeverity;
  toolName?: string;
  message: string;
  repetitionCount: number;
  historySize: number;
  suppressed: boolean;
  createdAt: string;
}

/**
 * A finished reply compared with the request and with what the tools returned ("Check finished work").
 * It says what recorded results show. It does not prove that the work is correct, and it never changes the status of
 * the reply: something that is not done or not confirmed is said only here.
 */
export interface ChatFinishedWorkRecord {
  phase: "checking" | "continuing" | "finished";
  /**
   * `unavailable`: the model's comparison failed or could not be read, or the person asked for more after it. Only the
   * server's own findings are listed then.
   */
  comparison?: "made" | "unavailable";
  things: ChatFinishedWorkThingRecord[];
  /**
   * The complete answer so far, as it was shown, which nothing later may lose, and how many results there were when it
   * was given. Once the reply is `finished` it is the final text, and it is here only until the message with it is saved.
   */
  earlier?: { answer: string; comparedResults: number };
}

export interface ChatFinishedWorkThingRecord {
  text: string;
  /**
   * `in_reply`: the reply's own text is what was asked for. `not_done`: a recorded result shows that it failed or was
   * stopped. `waiting`: the reply asks the person something first.
   */
  state: "shown" | "in_reply" | "unconfirmed" | "not_done" | "waiting";
  /** The recorded results that show this state. */
  toolRunIds: string[];
  reason?: string;
  /** The person's own words ask for it, and another try is possible and safe: the reply or Continue can go on with it. */
  open?: boolean;
  /** A statement of the reply that no result supports, not something that was asked for. */
  claim?: boolean;
}

export interface ChatTurnTraceRecord {
  turnId: string;
  sessionId: string;
  userMessageId: string;
  parentTurnId?: string;
  branchKind: ChatTurnBranchKind;
  sourceTurnId?: string;
  assistantMessageId?: string;
  status: ChatTurnLifecycleStatus;
  failure?: ChatTurnFailureRecord;
  completion?: ChatTurnCompletionRecord;
  /**
   * The model's streamed reasoning for this turn, saved when `chatThinkingStreamV1Enabled` is on; secret-redacted
   * and capped by `capChatTurnReasoning`. Unreviewed model output, not an explanation of the answer or an
   * authority record. The thread API moves it to the turn's `thinking` and leaves it off the public trace.
   */
  reasoning?: string;
  mode: ChatMode;
  model?: string;
  webMode: ChatWebMode;
  memoryMode: ChatTurnMemoryMode;
  thinkingLevel: ChatThinkingLevel;
  speedMode?: ChatSpeedMode;
  subagentPolicy?: ChatSubagentPolicy;
  /** The web access the message was sent with: false is limited. Absent when nobody chose, which works as full. */
  fullWebAccess?: boolean;
  effectiveToolAutonomy?: "safe_auto" | "manual";
  startedAt: string;
  finishedAt?: string;
  capabilitySnapshotId?: string;
  capabilityProfileId?: string;
  capabilityProfileHash?: string;
  codeModeRunId?: string;
  pendingApprovalSummary?: ChatStreamApprovalRecord;
  pendingUserInput?: ChatUserInputPromptRecord;
  toolRuns: ChatToolRunRecord[];
  citations: ChatCitationRecord[];
  routing: {
    confirmedDelegation?: { runId: string; proposalId: string; waiting: boolean };
    /** Compatibility projection only; admitted turns use durable metadata. */
    turnControl?: {
      artifactRetryIssued?: boolean;
      toolClosure?: {
        outcome: import("./approvals.js").ApprovalResolutionOutcome;
        approvalId?: string;
        actorId: string;
        closedAt: string;
      };
      /** A restart cut the reply off after its tools, so its answer was written from their recorded results. */
      answersFromResults?: { claimedAt: string };
    };
    executionProfile?: ChatTurnExecutionProfile;
    codingRun?: {
      /** The user's own limit, when they set one. Traces from earlier releases carry a built-in one. */
      activeLimitMs?: number;
      activeUsedMs: number;
      /** As for `activeLimitMs`. */
      toolRunLimit?: number;
      toolRunsUsed: number;
      windowIndex: number;
      nextAction: string;
      latestTest?: { passed: boolean; summary?: string; evidenceLabel?: string };
      latestFailure?: string;
      unmetCriteria?: string[];
    };
    /** Absent on replies that were not compared, such as every reply from before the feature. */
    finishedWork?: ChatFinishedWorkRecord;
    promptContextBudget?: ChatPromptContextBudgetReceipt;
    routedContext?: import("./routed-context.js").ChatRoutedContextBindingReceipt;
    usedVisionFallback?: boolean;
    /** Which setting chose the model, copied from the verified route decision. Absent on older or system turns. */
    selectionSource?: RoutingPreflightSelectionSource;
    effectiveProviderId?: string;
    effectiveModel?: string;
    effectiveApiStyle?: import("./llm.js").LlmApiStyle;
    liveDataIntent?: boolean;
    executionBudget?: {
      profile:
        | "quick_web"
        | "quick"
        | "off"
        | "live_data"
        | "deep"
        | "research_list"
        | "cowork_research_list"
        | "research_artifact"
        | "repo_review"
        | "sustained_local_coding"
        | "default";
      promotionReason?: "explicit_research_artifact";
      turnBudgetMs: number;
      completionTimeoutMs: number;
      maxToolLoops: number;
      maxToolRunsPerTurn: number;
      searchMaxResults: number;
      maxTokens?: number;
    };
    primaryProviderId?: string;
    primaryModel?: string;
    primaryApiStyle?: import("./llm.js").LlmApiStyle;
    fallbackProviderId?: string;
    fallbackModel?: string;
    fallbackApiStyle?: import("./llm.js").LlmApiStyle;
    fallbackReason?: string;
    fallbackUsed?: boolean;
    modelRouter?: ChatModelRouterTraceRecord;
    forkImport?: {
      sourceSessionId: string;
      sourceTurnId: string;
      sourceTraceHash: string;
      importedAt: string;
      durableRunId?: string;
      toolRunHashes: string[];
      approvalHashes: string[];
      /** The agent that answered the original message, or null for none. Missing on copies made before this was kept. */
      agent?: ChatTurnAgent | null;
    };
    runVariables?: import("./run-variables.js").RunVariableEvidence;
  };
  retrieval?: {
    l0Used: boolean;
    l1Used: boolean;
    l2Used: boolean;
    confidenceL0?: number;
    confidenceL1?: number;
    confidenceL2?: number;
    escalationReason?: string;
  };
  reflection?: {
    attempted: boolean;
    attemptCount: number;
    reason?: string;
    outcome?: "recovered" | "still_failed" | "not_needed";
    /** The answer review pass, present when the session's review depth was on and the answer was reviewed. */
    answerReview?: ChatAnswerReviewRecord;
  };
  proactive?: {
    runId?: string;
    actionCount?: number;
    mode?: ChatProactiveMode;
    linkedTaskId?: string;
    linkedDurableRunId?: string;
    nextWakeAt?: string;
    stopReason?: import("./proactive.js").ProactiveStopReason;
  };
  durable?: ChatTurnDurableRecord;
  orchestration?: ChatOrchestrationSummary;
  guidance?: {
    workspaceId: string;
    globalFilesUsed: string[];
    workspaceFilesUsed: string[];
    truncated: boolean;
  };
  loopGuard?: {
    enabled: boolean;
    historySize: number;
    events: ChatToolLoopGuardEventRecord[];
  };
  executionPlanId?: string;
  executionPlan?: ChatExecutionPlanRecord;
  decisionTrace?: RuntimeDecisionTraceRecord[];
  capabilityUpgradeSuggestions?: ChatCapabilityUpgradeSuggestion[];
  specialistCandidateSuggestions?: ChatSpecialistCandidateSuggestionRecord[];
}

export interface ChatModelRouterTraceRecord {
  source: "model-router";
  // Free-form provenance label; widened from a string literal so renaming the upstream model-router repo is not a breaking contract change.
  sourceRepository: string;
  selectedEngine:
    | "fast_local"
    | "balanced_local"
    | "reasoning_local"
    | "code_agent"
    | "web_research"
    | "multimodal_vision"
    | "image_generation"
    | "human_confirm";
  route: "simple" | "balanced" | "reasoning" | "coding" | "research" | "vision" | "image_generation" | "confirmation";
  fallbackEngine?: string;
  complexityScore: number;
  riskScore: number;
  confidenceScore: number;
  requiresConfirmation: boolean;
  requiresTools: boolean;
  requiresFreshness: boolean;
  requiresCodeExecution: boolean;
  requiresVision: boolean;
  requiresImageGeneration: boolean;
  hasAttachments?: boolean;
  decisionLatencyMs: number;
  reasons: string[];
  orchestration?: {
    decision: "allowed" | "bypassed";
    reason: string;
  };
}

export interface ChatDelegationStepRecord {
  stepId: string;
  runId: string;
  role: string;
  /** Frozen step instructions used to reject replay drift and restore pending work. */
  instructionSnapshot?: {
    specialist?: import("./agent-specialist.js").DelegatedSpecialist;
    /** The plan's own level, kept when one of its agents has a model or level of its own. */
    thinkingLevel?: ChatThinkingLevel;
    objective?: string;
    label?: string;
    expectedOutput?: string;
    resultSchema?: import("./chat-delegation-result.js").ChatDelegationResultSchema;
  };
  label?: string;
  status: ChatDelegationStepStatus;
  index: number;
  /** Persisted execution-plan truth used to resume dependency-gated delegation after a durable wait. */
  parallelizable?: boolean;
  /** Stable step identifiers that must reach a usable terminal state before this step can run. */
  dependsOnStepIds?: string[];
  providerId?: string;
  model?: string;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  summary?: string;
  output?: string;
  error?: string;
  failureGuidance?: string;
  degradedHandoffStepIds?: string[];
  durableRunId?: string;
  childSessionId?: string;
  childTurnId?: string;
  citations?: ChatCitationRecord[];
  workResult?: import("./agentic-runtime.js").DelegatedWorkResult;
  scopeControl?: import("./agentic-runtime.js").DelegatedFilesystemScopeControl;
}

export interface ChatDelegationRunRecord {
  runId: string;
  parentRunId?: string;
  sessionId: string;
  taskId: string;
  objective: string;
  roles: string[];
  mode: ChatDelegationMode;
  providerId?: string;
  model?: string;
  status: ChatDelegationRunStatus;
  visibility?: ChatOrchestrationVisibility;
  workflowTemplate?: string;
  executionPlanId?: string;
  routeDecision?: ChatOrchestrationRouteDecision;
  finalSummary?: string;
  startedAt: string;
  finishedAt?: string;
  stitchedOutput?: string;
  citations: ChatCitationRecord[];
  trace?: ChatTurnTraceRecord["routing"];
}

export interface ChatDelegateStepRequest {
  stepId?: string;
  index?: number;
  role: string;
  /** Server-owned per-child objective for durable fan-out; regular delegation may omit it. */
  objective?: string;
  /** Compact operator-facing label retained on the canonical delegation step. */
  label?: string;
  expectedOutput?: string;
  resultSchema?: import("./chat-delegation-result.js").ChatDelegationResultSchema;
  parallelizable?: boolean;
  dependsOnStepIds?: string[];
}

export interface ChatDelegateRequest {
  selectedSpecialist?: import("./agent-specialist.js").SpecialistSelection;
  objective: string;
  roles: string[];
  mode?: ChatDelegationMode;
  surfaceMode?: ChatMode;
  providerId?: string;
  model?: string;
  steps?: ChatDelegateStepRequest[];
  operatorId?: string;
  authActorId?: string;
  authActorSource?: "none" | "token" | "basic" | "loopback" | "sse" | "device" | "companion" | "a2a_peer" | "mesh_node";
  permissionProfileId?: string;
  localOperatorOverrideId?: string;
  policyRunId?: string;
  policyTaskId?: string;
  fullWebAccess?: boolean;
  /** Server-enforced posture for the dedicated single-child workspace explorer. */
  executionProfile?: "standard" | "read_only_explorer";
  /**
   * Depth of the parent run in the subagent tree. Children are spawned at
   * `parentSubagentDepth + 1` and are subject to the configured maxDepth
   * budget. Undefined implies a top-level parent (depth 0).
   */
  parentSubagentDepth?: number;
}

export interface ChatWorkspaceExplorerReport {
  profile: "read_only_explorer";
  answer: string;
  evidenceReferences: string[];
  searchedScope: {
    kind: "server_owned_delegated_scope";
    approvedPaths: string[];
    scopeHashes: string[];
  };
  partialResult: boolean;
  gaps: string[];
}

export interface ChatDelegateResponse {
  runId: string;
  taskId: string;
  status: ChatDelegationRunStatus;
  executionPlanId?: string;
  steps: ChatDelegationStepRecord[];
  stitchedOutput: string;
  citations: ChatCitationRecord[];
  trace?: ChatTurnTraceRecord["routing"];
  explorer?: ChatWorkspaceExplorerReport;
}

/** Canonical persisted delegation detail used to recover direct explorer work after reload. */
export interface ChatDelegationRunDetail {
  run: ChatDelegationRunRecord;
  steps: ChatDelegationStepRecord[];
  explorer?: ChatWorkspaceExplorerReport;
}

export interface ChatLatestWorkspaceExplorerResponse {
  item?: ChatDelegationRunDetail;
}

export interface ChatDelegationSuggestionRecord {
  selectedSpecialist?: import("./agent-specialist.js").SpecialistSelection;
  suggestionId: string;
  sessionId: string;
  objective: string;
  roles: string[];
  /** Roles the Gateway left out of this plan because their profiles are archived. */
  archivedRoles?: string[];
  mode: ChatDelegationMode;
  confidence: number;
  reason: string;
  source: "manual" | "heuristic" | "proactive";
  createdAt: string;
}

export type ChatSpecialistCandidateStatus = "suggested" | "drafted" | "disabled" | "approved" | "active" | "retired";

export type ChatSpecialistCandidateRoutingMode = "disabled" | "manual_only" | "strong_match_only";

export type ChatSpecialistCandidateSource = "manual" | "runtime_gap" | "replay" | "catalog";

export type ChatSpecialistCandidateEvidenceKind = "role_gap" | "tool_gap" | "skill_gap" | "successful_workaround";

export interface ChatSpecialistCandidateEvidenceRecord {
  evidenceId: string;
  kind: ChatSpecialistCandidateEvidenceKind;
  summary: string;
  turnId?: string;
  runId?: string;
  toolName?: string;
  skillRef?: string;
  confidence?: number;
}

export interface ChatSpecialistCandidateRoutingHints {
  preferredModes: ChatMode[];
  objectiveKeywords?: string[];
  requiresProjectBinding?: boolean;
  maxInvocationsPerRun?: number;
}

export interface ChatSpecialistCandidateRecord {
  candidateId: string;
  workspaceId?: string;
  sessionId: string;
  leadTurnId?: string;
  leadRunId?: string;
  title: string;
  role: string;
  summary: string;
  reason: string;
  source: ChatSpecialistCandidateSource;
  status: ChatSpecialistCandidateStatus;
  routingMode: ChatSpecialistCandidateRoutingMode;
  confidence: number;
  requiresApproval: boolean;
  suggestedTools?: string[];
  suggestedSkills?: string[];
  routingHints: ChatSpecialistCandidateRoutingHints;
  evidence: ChatSpecialistCandidateEvidenceRecord[];
  createdAt: string;
  updatedAt: string;
  activatedAt?: string;
  retiredAt?: string;
}

export interface ChatSpecialistCandidateSuggestionRecord {
  candidateId: string;
  title: string;
  role: string;
  summary: string;
  reason: string;
  source: ChatSpecialistCandidateSource;
  confidence: number;
  suggestedStatus: Extract<ChatSpecialistCandidateStatus, "suggested" | "drafted" | "disabled">;
  suggestedRoutingMode: ChatSpecialistCandidateRoutingMode;
  requiresApproval: true;
  suggestedTools?: string[];
  suggestedSkills?: string[];
  routingHints: ChatSpecialistCandidateRoutingHints;
  evidence: ChatSpecialistCandidateEvidenceRecord[];
}

export interface ChatSpecialistCandidateCreateInput {
  leadTurnId?: string;
  leadRunId?: string;
  title: string;
  role: string;
  summary: string;
  reason: string;
  source: ChatSpecialistCandidateSource;
  status?: ChatSpecialistCandidateStatus;
  routingMode?: ChatSpecialistCandidateRoutingMode;
  confidence: number;
  requiresApproval?: boolean;
  suggestedTools?: string[];
  suggestedSkills?: string[];
  routingHints: ChatSpecialistCandidateRoutingHints;
  evidence: ChatSpecialistCandidateEvidenceRecord[];
}

export interface ChatSpecialistCandidatePatchInput {
  title?: string;
  summary?: string;
  reason?: string;
  status?: ChatSpecialistCandidateStatus;
  routingMode?: ChatSpecialistCandidateRoutingMode;
  confidence?: number;
  suggestedTools?: string[];
  suggestedSkills?: string[];
  routingHints?: ChatSpecialistCandidateRoutingHints;
  evidence?: ChatSpecialistCandidateEvidenceRecord[];
}

export interface ChatDelegateSuggestRequest {
  selectedSpecialist?: import("./agent-specialist.js").SpecialistSelection;
  objective?: string;
  roles?: string[];
  mode?: ChatDelegationMode;
}

export interface ChatDelegateSuggestResponse {
  suggestion: ChatDelegationSuggestionRecord;
}

export function chatModeAllowsDynamicTeamGrowth(mode: ChatMode): boolean {
  return getChatModePreset(mode).allowsDynamicTeamGrowth;
}

export interface ChatDelegateAcceptRequest {
  selectedSpecialist?: import("./agent-specialist.js").SpecialistSelection;
  suggestionId?: string;
  objective: string;
  roles: string[];
  mode?: ChatDelegationMode;
  surfaceMode?: ChatMode;
  providerId?: string;
  model?: string;
  steps?: ChatDelegateStepRequest[];
  operatorId?: string;
  authActorId?: string;
  authActorSource?: "none" | "token" | "basic" | "loopback" | "sse" | "device" | "companion" | "a2a_peer" | "mesh_node";
  permissionProfileId?: string;
  localOperatorOverrideId?: string;
  policyRunId?: string;
  policyTaskId?: string;
  fullWebAccess?: boolean;
}

export interface ChatSendMessageRequest {
  content: string;
  /** Optional admission precondition from the session's displayed approval mode. */
  expectedChatApprovalModeRevision?: string;
  parts?: ChatInputPart[];
  /** Structured Gateway-resolved refs. Raw file paths, URLs, git refs, and shell expressions are not accepted. */
  contextRefs?: import("./routed-context.js").ChatRoutedContextRef[];
  /** One-shot request for a server-verified, content-free workspace snapshot. */
  workspaceSnapshot?: import("./chat-workspace-snapshot.js").ChatWorkspaceSnapshotRequest;
  templateInvocation?: import("./run-variables.js").RunTemplateInvocation;
  /** Server-stamped after revalidation; clients cannot submit this field. */
  runVariableEvidence?: import("./run-variables.js").RunVariableEvidence;
  mobileContext?: MobileContextEnvelope[];
  providerId?: string;
  model?: string;
  routeDecision?: RoutingDecisionSnapshot;
  signal?: AbortSignal;
  useMemory?: boolean;
  attachments?: string[];
  mode?: ChatMode;
  /** @deprecated Ignored; Chat is the only surface. Kept so stored durable turn payloads stay readable. */
  autoRoute?: boolean;
  webMode?: ChatWebMode;
  memoryMode?: ChatMemoryMode;
  thinkingLevel?: ChatThinkingLevel;
  speedMode?: ChatSpeedMode;
  subagentPolicy?: ChatSubagentPolicy;
  /**
   * Runs this turn through the governed, read-only Assembly model council.
   * Clients cannot name participants or widen the frozen capability profile.
   */
  modelCouncil?: ChatModelCouncilRequest;
  normalizationProfile?: ChatNormalizationProfile;
  commandText?: string;
  prefsOverride?: ChatSessionPrefsPatch;
  operatorId?: string;
  authActorId?: string;
  authActorSource?: "none" | "token" | "basic" | "loopback" | "sse" | "device" | "companion" | "a2a_peer" | "mesh_node";
  permissionProfileId?: string;
  localOperatorOverrideId?: string;
  policyRunId?: string;
  policyTaskId?: string;
  fullWebAccess?: boolean;
  /**
   * When set, the constructed user message will carry parentDelegationStepId so the
   * child transcript links back to the parent's delegation step record. Used by
   * the chat-delegation-service when spawning child sessions.
   */
  parentDelegationStepId?: string;
  /**
   * Request-scoped parent thread context for a hidden side-chat child session.
   * The gateway validates the parent-child relation before adding this context
   * to model input, and it is not written into the visible parent transcript.
   */
  sideChatContext?: ChatSideChatContext;
}

export type RoutingPreflightAction = "send" | "retry" | "edit";
export type RoutingPreflightSelectionSource = "manual" | "session" | "global" | "citadel_ward_route_local";
/**
 * Citadel Ward outcome for Chat model routing (`model.chat.<providerId>`).
 * `citadel_ward_route_local` means a `route_local` ward applied and the route
 * stays local; the other two codes block the turn.
 */
export type RoutingWardReasonCode =
  | "citadel_ward_route_local"
  | "citadel_ward_route_local_unavailable"
  | "citadel_ward_deny";
export type RoutingPreflightFallbackPolicy = "off" | "armed";
export type RoutingPreflightFallbackResult = "not_applicable" | "same_boundary" | "local_to_cloud" | "cloud_to_local";
export type RoutingPreflightRuntimeReachability = "not_checked" | "reachable" | "unreachable" | "models_unavailable";
export type RoutingPreflightRuntimeClass = "local" | "cloud" | "unknown";

export interface RoutingPreflightRequest {
  action: RoutingPreflightAction;
  turnId?: string;
  /** Current draft content used to resolve the exact capability upper bound. */
  content?: string;
  /** Must match the eventual send so preflight and turn freeze share one capture. */
  workspaceSnapshot?: import("./chat-workspace-snapshot.js").ChatWorkspaceSnapshotRequest;
  providerId?: string;
  model?: string;
  providerFallback?: ChatProviderFallbackPreference | null;
  mode?: ChatMode;
  webMode?: ChatWebMode;
  memoryMode?: ChatMemoryMode;
  thinkingLevel?: ChatThinkingLevel;
  speedMode?: ChatSpeedMode;
  subagentPolicy?: ChatSubagentPolicy;
  prefsOverride?: ChatSessionPrefsPatch;
  permissionProfileId?: string;
  localOperatorOverrideId?: string;
  policyRunId?: string;
  policyTaskId?: string;
  fullWebAccess?: boolean;
  /** Server-stamped actor context; client schemas must not accept these fields. */
  operatorId?: string;
  authActorId?: string;
  authActorSource?: "none" | "token" | "basic" | "loopback" | "sse" | "device" | "companion" | "a2a_peer" | "mesh_node";
}

export interface RoutingDecisionSnapshot {
  action: RoutingPreflightAction;
  turnId?: string;
  issuedAt: string;
  expiresAt: string;
  requestedProviderId?: string;
  requestedModel?: string;
  effectiveProviderId?: string;
  effectiveModel?: string;
  selectionSource: RoutingPreflightSelectionSource;
  normalizationReason?: string;
  providerFallback?: ChatProviderFallbackPreference;
  fallbackTargets?: Array<{ providerId: string; model: string }>;
  fallbackPreferenceSha256?: string;
  fallbackPolicy: RoutingPreflightFallbackPolicy;
  fallbackResult: RoutingPreflightFallbackResult;
  runtimeReachability: RoutingPreflightRuntimeReachability;
  runtimeClass: RoutingPreflightRuntimeClass;
  blockedReason?: string;
  degradedReason?: string;
  wardReasonCode?: RoutingWardReasonCode;
  wardCitadelId?: string;
  capabilityFingerprint?: string;
  capabilityContentHash?: string;
  capabilityProfileSchemaVersion?: typeof import("./chat-capability-profile.js").CHAT_TURN_CAPABILITY_PROFILE_VERSION;
  capabilityCompactionDimensionHash?: string;
  fingerprint: string;
}

export interface RoutingPreflightResult {
  requestedProviderId?: string;
  requestedModel?: string;
  effectiveProviderId?: string;
  effectiveModel?: string;
  selectionSource: RoutingPreflightSelectionSource;
  normalizationReason?: string;
  providerFallback?: ChatProviderFallbackPreference;
  fallbackTargets?: Array<{ providerId: string; model: string }>;
  fallbackPreferenceSha256?: string;
  fallbackPolicy: RoutingPreflightFallbackPolicy;
  fallbackResult: RoutingPreflightFallbackResult;
  runtimeReachability: RoutingPreflightRuntimeReachability;
  runtimeClass: RoutingPreflightRuntimeClass;
  blockedReason?: string;
  degradedReason?: string;
  wardReasonCode?: RoutingWardReasonCode;
  wardCitadelId?: string;
  capabilityProfile?: import("./chat-capability-profile.js").ChatTurnCapabilityProfilePreview;
  /** Display-only: the draft asks for a file the effective provider cannot create. Not part of the decision. */
  fileOutputNotice?: RoutingPreflightFileOutputNotice;
  decision: RoutingDecisionSnapshot;
}

export interface RoutingPreflightFileOutputNotice {
  providerLabel: string;
  message: string;
  /** Configured providers with credentials that can call tools, so they can create files. */
  alternatives: Array<{ providerId: string; label: string }>;
}

export interface ChatSendMessageResponse {
  sessionId: string;
  userMessage: ChatMessageRecord;
  assistantMessage?: ChatMessageRecord;
  transport: ChatBindingTransport;
  model?: string;
  turnId?: string;
  trace?: ChatTurnTraceRecord;
  citations?: ChatCitationRecord[];
  routing?: ChatTurnTraceRecord["routing"];
}

export interface ChatCancelTurnResponse {
  sessionId: string;
  turnId: string;
  trace: ChatTurnTraceRecord;
  cancelled: boolean;
}

export interface ChatThreadTurnBranchRecord {
  siblingTurnIds: string[];
  activeSiblingIndex: number;
  siblingCount: number;
  isSelectedPath: boolean;
  newestLeafTurnId: string;
}

export interface ChatThreadTurnRecord {
  turnId: string;
  parentTurnId?: string;
  branchKind: ChatTurnBranchKind;
  sourceTurnId?: string;
  userMessage: ChatMessageRecord;
  assistantMessage?: ChatMessageRecord;
  trace: ChatTurnTraceRecord;
  toolRuns: ChatToolRunRecord[];
  citations: ChatCitationRecord[];
  generatedArtifacts?: ChatGeneratedArtifactReference[];
  branch: ChatThreadTurnBranchRecord;
  /**
   * The model's reasoning/"thinking" text for this turn, present only when the
   * gateway's `chatThinkingStreamV1Enabled` flag was on (on by default). The thread
   * API returns the saved copy; while a turn streams, the reducer accumulates it.
   * Both cap it with `capChatTurnReasoning` (tail kept, head-truncation marker).
   */
  thinking?: string;
  /**
   * The saved agent this message was admitted with, or `null` for none. Absent when the conversation never used one
   * and while a message's record isn't loaded yet.
   */
  agent?: ChatTurnAgent | null;
}

export interface ChatTurnAgent {
  agentId: string;
  /** Its name now. Absent once the agent is deleted. */
  name?: string;
}

/**
 * A retained, system-authored notification that belongs in the chronological
 * thread timeline but is not a conversation turn. In particular, it has no
 * persisted or synthetic user message and never participates in branch state.
 */
export interface ChatThreadSystemNoticeRecord {
  kind: "system_heartbeat" | "timer_due" | "helpers_finished";
  noticeId: string;
  turnId: string;
  message: ChatMessageRecord;
}

/** Canonical core reads for one operator conversation, combined without a second state owner. */
export interface ChatSessionCoreStateResponse {
  sessionId: string;
  thread?: ChatThreadResponse;
  binding: ChatSessionBindingRecord | null;
  prefs: ChatSessionPrefsRecord;
}

export interface ChatThreadResponse {
  /** Only the recent suffix is present. Reconcile with the canonical thread before treating it as complete. */
  historyPending?: boolean;
  sessionId: string;
  activeLeafTurnId?: string;
  selectedTurnId?: string;
  turns: ChatThreadTurnRecord[];
  /** Canvas artifacts exist in the session, possibly on an unselected branch. */
  hasCanvasWidgets?: boolean;
  /** Additive retained-system projection; absent on older cached responses. */
  systemNotices?: ChatThreadSystemNoticeRecord[];
  /** Count omitted before the bounded retained-system projection. */
  systemNoticeHiddenCount?: number;
}

export interface ChatStreamUsageRecord {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  costUsd?: number;
  costSource?: ChatUsageCostSource;
}

export interface ChatStreamApprovalRecord {
  approvalId: string;
  kind?: string;
  toolName?: string;
  description?: string;
  reason?: string;
  riskLevel?: "safe" | "caution" | "danger" | "nuclear";
  affectedResources?: string[];
  taskId?: string;
  codeModeRunId?: string;
  codeHash?: string;
  wrapperManifestHash?: string;
  capabilitySnapshotId?: string;
  inspectPath?: string;
  requestedOutputIntent?: string;
  saveCandidateOnSuccess?: boolean;
  remainingCount?: number;
  expiresAt?: string;
}

export type ChatUserInputPromptKind = "single_select" | "text";

export interface ChatUserInputPromptOptionRecord {
  optionId: string;
  label: string;
  description: string;
  helpText?: string;
}

export interface ChatUserInputPromptRecord {
  promptId: string;
  turnId: string;
  kind: ChatUserInputPromptKind;
  title: string;
  question: string;
  required: boolean;
  /** Explicit opt-in delivery mode; absence preserves the blocking input protocol. */
  delivery?: "background";
  dismissible?: boolean;
  expiresAt?: string;
  options?: ChatUserInputPromptOptionRecord[];
  placeholder?: string;
  submitLabel?: string;
  multiline?: boolean;
  secureConfiguration?: {
    targetId: string;
    targetLabel: string;
    secretFieldLabel: string;
    acquisitionUrl?: string;
    acquisitionLabel?: string;
    storage: "os_keychain";
    scope: "installation";
    verification: "live_probe";
    approvedAction?: {
      approvalId: string;
      toolRunId: string;
      /** Immutable nonce of the first secure prompt issued from this approval. */
      promptId: string;
    };
  };
}

export type ChatUserInputPromptResponse =
  | {
      kind: "single_select";
      optionId: string;
    }
  | {
      kind: "text";
      text: string;
    }
  | {
      kind: "secure_configuration";
      secret: string;
    };

export interface ChatUserInputPromptAnswerRequest {
  response: Exclude<ChatUserInputPromptResponse, { kind: "secure_configuration" }>;
}

/** Canonical ordinary answer kept in the admitted durable run, never an approval or capability grant. */
export interface ChatOptionalUserInputReplyRecord {
  prompt: ChatUserInputPromptRecord;
  response: Exclude<ChatUserInputPromptResponse, { kind: "secure_configuration" }>;
  answeredAt: string;
  responder: { actorId: string; authActorSource: string };
  materialSha256: string;
}

/** Malformed or legacy prompts retain their blocking posture. */
export function isBackgroundChatUserInputPrompt(prompt: ChatUserInputPromptRecord | null | undefined): boolean {
  return prompt?.delivery === "background" && prompt.required === false && prompt.secureConfiguration === undefined;
}

export interface ChatSecureConfigurationSubmitRequest {
  secret: string;
}

export interface ChatUserInputPromptAnswerResponse {
  ok: true;
  sessionId: string;
  turnId: string;
  promptId: string;
  resumed: boolean;
  resumedTurnId?: string;
  resumedRunId?: string;
  replayed?: boolean;
  runtimeConfigurationReceipt?: {
    targetId: string;
    provider: string;
    revision: string;
    scopeRef: string;
  };
}

export interface ChatStreamChunkBase {
  sessionId: string;
  eventId: string;
  sequence: number;
  runId?: string;
}

export interface ChatStreamMessageStartChunk extends ChatStreamChunkBase {
  type: "message_start";
  turnId: string;
  messageId: string;
  parentTurnId?: string;
  branchKind: ChatTurnBranchKind;
  sourceTurnId?: string;
}

export interface ChatStreamDeltaChunk extends ChatStreamChunkBase {
  type: "delta";
  turnId: string;
  messageId?: string;
  delta: string;
}

export interface ChatStreamUsageChunk extends ChatStreamChunkBase {
  type: "usage";
  turnId: string;
  messageId?: string;
  usage: ChatStreamUsageRecord;
  /** Canonical provider-attempt references accumulated for this turn. */
  modelUsageEventIds?: string[];
}

export interface ChatStreamMessageDoneChunk extends ChatStreamChunkBase {
  type: "message_done";
  turnId: string;
  messageId: string;
  content: string;
  repaired?: boolean;
  repair?: ChatTurnRepairRecord;
  /** Present when the turn ended degraded (answer-recovery ladder engaged). */
  degraded?: ChatTurnDegradedRecord;
}

export interface ChatStreamToolStartChunk extends ChatStreamChunkBase {
  type: "tool_start";
  turnId: string;
  toolRun: ChatToolRunRecord;
}

/**
 * Retained liveness evidence emitted while a started tool call is still
 * awaiting settlement. This proves the Gateway wait loop is alive; it does
 * not claim that the tool made progress or reset a provider-stream timeout.
 */
export interface ChatStreamToolActivityChunk extends ChatStreamChunkBase {
  type: "tool_activity";
  turnId: string;
  toolRunId: string;
  toolName: string;
  startedAt: string;
  activityAt: string;
  activitySequence: number;
  elapsedMs: number;
}

export interface ChatStreamToolResultChunk extends ChatStreamChunkBase {
  type: "tool_result";
  turnId: string;
  toolRun: ChatToolRunRecord;
}

export interface ChatStreamApprovalRequiredChunk extends ChatStreamChunkBase {
  type: "approval_required";
  turnId: string;
  approval: ChatStreamApprovalRecord;
}

export interface ChatStreamUserInputRequiredChunk extends ChatStreamChunkBase {
  type: "user_input_required";
  turnId: string;
  prompt: ChatUserInputPromptRecord;
}

export interface ChatStreamTraceUpdateChunk extends ChatStreamChunkBase {
  type: "trace_update";
  turnId: string;
  trace: ChatTurnTraceRecord;
}

export interface ChatStreamCitationChunk extends ChatStreamChunkBase {
  type: "citation";
  turnId: string;
  citation: ChatCitationRecord;
}

export interface ChatStreamCapabilitySuggestionChunk extends ChatStreamChunkBase {
  type: "capability_upgrade_suggestion";
  turnId: string;
  capabilityUpgradeSuggestions: ChatCapabilityUpgradeSuggestion[];
}

export interface ChatStreamErrorChunk extends ChatStreamChunkBase {
  type: "error";
  // Route-level stream failures can end after an error chunk without a matching done chunk.
  turnId?: string;
  error: string;
}

export interface ChatStreamDoneChunk extends ChatStreamChunkBase {
  type: "done";
  turnId: string;
  messageId: string;
}

/**
 * Streamed reasoning/"thinking" text, gated end-to-end behind the default-off
 * `chatThinkingStreamV1Enabled` config flag. Thread-mutating (see
 * `isThreadMutatingStreamChunk`) so it accumulates on `ChatThreadTurnRecord.thinking`
 * via the reducer rather than the ephemeral preview buffer. Never persisted into
 * assistant message content — see the safety invariant at the gateway emission site.
 */
export interface ChatStreamThinkingDeltaChunk extends ChatStreamChunkBase {
  type: "thinking_delta";
  turnId: string;
  delta: string;
}

export type ChatStreamChunk =
  | ChatStreamMessageStartChunk
  | ChatStreamDeltaChunk
  | ChatStreamUsageChunk
  | ChatStreamMessageDoneChunk
  | ChatStreamToolStartChunk
  | ChatStreamToolActivityChunk
  | ChatStreamToolResultChunk
  | ChatStreamApprovalRequiredChunk
  | ChatStreamUserInputRequiredChunk
  | ChatStreamTraceUpdateChunk
  | ChatStreamCitationChunk
  | ChatStreamCapabilitySuggestionChunk
  | ChatStreamErrorChunk
  | ChatStreamDoneChunk
  | ChatStreamThinkingDeltaChunk;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type ChatStreamChunkDraft = DistributiveOmit<ChatStreamChunk, "eventId" | "sequence" | "runId">;

export interface ChatSteerRequest {
  /** Never redirect a delayed instruction to a different turn in the same session. */
  expectedTurnId: string;
  instruction: string;
}

export interface ChatSteerResponse {
  sessionId: string;
  turnId: string;
  accepted: boolean;
  reason?: string;
}

export interface ChatGoalRequest {
  goal: string;
  turnBudget?: number;
  expectedRevision?: number;
}

export interface ChatGoalStatusResponse {
  sessionId: string;
  revision: number;
  goal: string | null;
  turnBudget: number | null;
  turnsUsed: number;
  setAt: string | null;
}

export interface RecentCrossProjectSession {
  sessionId: string;
  projectId: string;
  projectLabel: string;
  title: string | null;
  sessionKey: string;
  mode: ChatMode;
  lastActivityAt: string;
  lifecycleStatus: ChatSessionLifecycleStatus;
  turnCount?: number;
}

export interface CrossProjectRecentsResponse {
  items: RecentCrossProjectSession[];
  workspaceId: string;
  generatedAt: string;
}
