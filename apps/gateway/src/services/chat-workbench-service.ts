import { gitSafetyArgs, gitSafetyArgsSync } from "@goatcitadel/orchestration";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
/* eslint-disable max-lines */
import { randomUUID } from "node:crypto";
import {
  ConflictError,
  GIT_REPOSITORY_ENV_KEYS,
  NotFoundError,
  ToolExecutionError,
  ValidationError,
  buildScrubbedSpawnEnv,
  type AgenticCommandRunRecord,
  type ChatSessionWorkbenchCommandRunRequest,
  type ChatSessionWorkbenchCommandRunResponse,
  type ChatSessionWorkbenchDiffResponse,
  type ChatSessionWorkbenchFileDiffResponse,
  type ChatSessionWorkbenchFileOperationKind,
  type ChatSessionWorkbenchFileOperationPreviewRequest,
  type ChatSessionWorkbenchFileOperationPreviewResponse,
  type ChatSessionWorkbenchFileOperationRequest,
  type ChatSessionWorkbenchFileOperationResponse,
  type ChatSessionWorkbenchFileResponse,
  type ChatSessionWorkbenchOutputResponse,
  type ChatSessionWorkbenchPackageManager,
  type ChatSessionWorkbenchPatchApplyRequest,
  type ChatSessionWorkbenchPatchApplyResponse,
  type ChatSessionWorkbenchPatchExportResponse,
  type ChatSessionWorkbenchRecord,
  type ChatSessionWorkbenchReadOptions,
  type ChatSessionWorkbenchRevertFileRequest,
  type ChatSessionWorkbenchRevertRequest,
  type ChatSessionWorkbenchRevertResponse,
  type ChatSessionWorkbenchSaveFileRequest,
  type ChatSessionWorkbenchTreeEntry,
  type ChatSessionWorkbenchTreeResponse,
  type ChatSessionWorkbenchValidationResult,
  type CodeDiagnostic,
  type CodeModeRunRecord,
} from "@goatcitadel/contracts";
import type { AsyncStorage as Storage } from "@goatcitadel/storage";
import { WorktreeManager } from "@goatcitadel/orchestration";
import {
  assertExistingPathRealpathAllowed,
  assertWritePathInJail,
  resolveExecutableCommand,
} from "@goatcitadel/policy-engine";
import type { GatewayRuntimeConfig } from "../config.js";
import { serializePathWithinRoot } from "./security-utils.js";
import {
  CODE_MODE_GIT_CAPTURE_TIMEOUT_MS,
  CODE_MODE_WORKBENCH_PATCH_MAX_BYTES,
  captureCodeModeGitWorktreeState,
} from "./code-mode-worktree-capture.js";
import {
  readWorkbenchFileSnapshot,
  withWorkbenchWriteLock,
  WORKBENCH_WRITE_LOCK,
  writeWorkbenchFileSnapshot,
  type WorkbenchFileSnapshot,
} from "./workbench-file-revisions.js";
import {
  MAX_REVIEW_BYTES,
  readWorkbenchChangeReview,
  readWorkbenchStatus,
  workbenchRevertConflict,
} from "./workbench-change-review.js";
import { readWorkbenchPathRevision, workbenchPathConflict } from "./workbench-path-revisions.js";

const MAX_TREE_ITEMS = 250;
const MAX_FILE_BYTES = 256 * 1024;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const MAX_COMMAND_TIMEOUT_MS = 120_000;
const MAX_COMMAND_ARGS = 64;
const MAX_COMMAND_ARG_BYTES = 4096;
const COMMAND_OUTPUT_CAPTURE_BYTES = 64 * 1024;
const COMMAND_OUTPUT_PREVIEW_CHARS = 12 * 1024;
const PACKAGE_MANAGER_COMMANDS = new Set(["npm", "pnpm", "yarn", "bun"]);
const VALIDATION_SCRIPT_PATTERN =
  /^(test|typecheck|lint|build|check|verify|coverage)(:[a-zA-Z0-9._-]+)*$|^format:check$/;

type ChatWorkbenchStorage = Pick<
  Storage,
  "chatProjects" | "chatSessionProjects" | "chatSessionWorkbench" | "codeModeRuns"
>;

export interface ChatWorkbenchDependencies {
  readonly config: GatewayRuntimeConfig;
  readonly storage: ChatWorkbenchStorage;
  requireChatSession(sessionId: string): Promise<unknown>;
  listCodeModeRuns?(options: { limit?: number; sessionId?: string }): Promise<CodeModeRunRecord[]>;
  publishRealtime(
    channel: string,
    topic: string,
    payload: Record<string, unknown>,
    options?: Pick<import("@goatcitadel/contracts").RealtimeEvent, "eventClass" | "eventAuthority" | "links">,
  ): Promise<unknown>;
}

export async function getChatSessionWorkbench(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  options: ChatSessionWorkbenchReadOptions = {},
): Promise<ChatSessionWorkbenchRecord> {
  await deps.requireChatSession(sessionId);
  return options.preview ? readWorkbenchState(deps, sessionId) : syncWorkbenchState(deps, sessionId);
}

export async function createChatSessionWorkbenchWorktree(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  input: { baseRef?: string } = {},
): Promise<ChatSessionWorkbenchRecord> {
  await deps.requireChatSession(sessionId);
  const context = await resolveProjectContext(deps, sessionId, true);
  const current = await syncWorkbenchState(deps, sessionId);
  const baseRef = input.baseRef?.trim() || current.baseRef || "HEAD";
  const worktreesRoot = path.resolve(deps.config.rootDir, deps.config.assistant.worktreesDir);
  const targetPath = path.resolve(worktreesRoot, sessionId);
  const { writeJailRoots, spawnEnvPassthrough = [] } = deps.config.toolPolicy.sandbox;

  await fs.mkdir(worktreesRoot, { recursive: true });
  assertWritePathInJail(targetPath, writeJailRoots);

  if (fsSync.existsSync(targetPath) && !isWorkbenchPathUsable(targetPath)) {
    throw new ValidationError({
      message:
        "Workbench path already exists but is not a valid git worktree. Clean it up before creating a new worktree for this session.",
    });
  }

  if (!fsSync.existsSync(targetPath)) {
    const manager = new WorktreeManager({ repoRoot: context.repoRoot, worktreesRoot, spawnEnvPassthrough });
    await manager.create(sessionId, baseRef);
  }

  const updated = await deps.storage.chatSessionWorkbench.patch(sessionId, {
    projectId: context.project.projectId,
    baseRef,
    worktreePath: targetPath,
    worktreeStatus: "ready",
  });
  await deps.publishRealtime("chat_workbench_updated", "chat", {
    type: "chat_workbench_worktree_created",
    sessionId,
    projectId: context.project.projectId,
    baseRef,
    worktreePath: serializeWorkbenchPath(deps, targetPath),
  });
  return hydrateWorkbenchRecord(deps, updated, context.project.projectId);
}

export async function getChatSessionWorkbenchTree(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  options: ChatSessionWorkbenchReadOptions = {},
): Promise<ChatSessionWorkbenchTreeResponse> {
  await deps.requireChatSession(sessionId);
  const state = await (options.preview ? readWorkbenchState(deps, sessionId) : syncWorkbenchState(deps, sessionId));
  const context = await resolveWorkbenchContext(deps, sessionId, state, true);
  if (options.preview) assertPreviewProject(state, context.project.projectId);
  const changedFiles = await listChangedFiles(context);
  const entries: ChatSessionWorkbenchTreeEntry[] = [];
  await walkWorkbenchTree(context.projectRoot, context.projectRoot, entries, changedFiles, MAX_TREE_ITEMS);
  return {
    state,
    rootPath: context.project.workspacePath,
    changedFiles,
    items: entries,
  };
}

export async function getChatSessionWorkbenchFile(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  relativePath: string,
  options: ChatSessionWorkbenchReadOptions = {},
): Promise<ChatSessionWorkbenchFileResponse> {
  await deps.requireChatSession(sessionId);
  const state = await (options.preview ? readWorkbenchState(deps, sessionId) : syncWorkbenchState(deps, sessionId));
  const context = await resolveWorkbenchContext(deps, sessionId, state, true);
  if (options.preview) assertPreviewProject(state, context.project.projectId);
  return await buildWorkbenchFileResponse(
    deps,
    sessionId,
    context,
    relativePath,
    undefined,
    options.preview ? state : undefined,
  );
}

export async function saveChatSessionWorkbenchFile(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  input: ChatSessionWorkbenchSaveFileRequest,
): Promise<ChatSessionWorkbenchFileResponse> {
  await deps.requireChatSession(sessionId);
  const state = await syncWorkbenchState(deps, sessionId);
  const context = await resolveWorkbenchContext(deps, sessionId, state, true);
  const normalized = normalizeWorkbenchRelativePath(input.path);
  assertWorkbenchFileOperationPathAllowed(normalized);
  const targetPath = path.resolve(context.projectRoot, normalized);
  assertPathInsideRoot(targetPath, context.projectRoot, "workbench file");
  assertWritePathInJail(targetPath, deps.config.toolPolicy.sandbox.writeJailRoots);
  assertWorkbenchMutationScope(deps, context);
  let writeStarted = false;
  try {
    const snapshot = await withWorkbenchWriteLock(context.projectRoot, async () => {
      const currentState = await syncWorkbenchState(deps, sessionId);
      const currentContext = await resolveWorkbenchContext(deps, sessionId, currentState, true);
      if (
        currentContext.project.projectId !== context.project.projectId ||
        currentContext.projectRoot !== context.projectRoot
      ) {
        throw new ValidationError({ message: "The workbench project changed. Reload the file before saving." });
      }
      return await writeWorkbenchFileSnapshot(
        {
          sessionId,
          projectId: context.project.projectId,
          projectRoot: context.projectRoot,
          relativePath: normalized,
          assertAllowed: (filePath) => {
            assertWorkbenchFileOperationPathAllowed(path.relative(context.projectRoot, filePath).replaceAll("\\", "/"));
            assertExistingWorkbenchRealpathAllowed(deps, context.projectRoot, filePath, "workbench file");
            assertWritePathInJail(filePath, deps.config.toolPolicy.sandbox.writeJailRoots);
          },
        },
        input,
        () => {
          writeStarted = true;
        },
      );
    });
    const changedFiles = await listChangedFiles(context);
    const validation = await runWorkbenchPostWriteValidation(deps, sessionId, context, changedFiles);

    const response = await buildWorkbenchFileResponse(deps, sessionId, context, normalized, snapshot);
    const diagnostics = buildWorkbenchDiagnostics(validation, [normalized]);
    await deps.publishRealtime(
      "chat_workbench_updated",
      "chat",
      {
        type: "chat_workbench_file_saved",
        sessionId,
        projectId: context.project.projectId,
        path: normalized,
        changed: response.changed,
        activeFilePath: response.state.activeFilePath,
        validationStatus: response.state.validationStatus,
        validation,
        diagnostics,
      },
      {
        eventClass: "operational_signal",
        eventAuthority: "retained_stream",
        links: { sessionId },
      },
    );
    return {
      ...response,
      diagnostics: diagnostics.length > 0 ? diagnostics : undefined,
    };
  } catch (cause) {
    if (!writeStarted) throw cause;
    throw Object.assign(
      new Error(
        "The file write started, but confirmation or follow-up failed. Reload the file before retrying; your draft is preserved.",
        { cause },
      ),
      {
        mutationCommitted: true,
      },
    );
  }
}

export async function previewChatSessionWorkbenchFileOperation(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  input: ChatSessionWorkbenchFileOperationPreviewRequest,
): Promise<ChatSessionWorkbenchFileOperationPreviewResponse> {
  const prepared = await prepareWorkbenchFileOperation(deps, sessionId, input);
  return withWorkbenchWriteLock(prepared.context.projectRoot, async () => {
    const current = await prepareWorkbenchFileOperation(deps, sessionId, input);
    assertSameWorkbenchOperationContext(prepared.context, current.context);
    return readWorkbenchPathRevision(workbenchPathScope(deps, sessionId, current.context), current.input);
  });
}

export async function runChatSessionWorkbenchFileOperation(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  input: ChatSessionWorkbenchFileOperationRequest,
): Promise<ChatSessionWorkbenchFileOperationResponse> {
  const prepared = await prepareWorkbenchFileOperation(deps, sessionId, input);
  if (!/^[a-f0-9]{64}$/.test(input.expectedRevision ?? "")) {
    throw new ValidationError({
      message: "Review the file action before applying it. An expected revision is required.",
    });
  }
  const { context } = prepared;
  const { operation, path: normalized, targetPath: normalizedTarget } = prepared.input;
  let writeStarted = false;
  try {
    const { activeFilePath, message } = await withWorkbenchWriteLock(context.projectRoot, async () => {
      const current = await prepareWorkbenchFileOperation(deps, sessionId, input);
      assertSameWorkbenchOperationContext(context, current.context);
      const review = await readWorkbenchPathRevision(workbenchPathScope(deps, sessionId, context), current.input).catch(
        (error: unknown) => {
          if (
            error instanceof ValidationError ||
            error instanceof NotFoundError ||
            ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")
          )
            throw workbenchPathConflict();
          throw error;
        },
      );
      if (review.revision !== input.expectedRevision) throw workbenchPathConflict();
      return applyWorkbenchFileOperation(deps, context, {
        operation,
        normalized,
        normalizedTarget,
        targetPath: path.resolve(context.projectRoot, normalized),
        destinationPath: normalizedTarget ? path.resolve(context.projectRoot, normalizedTarget) : undefined,
        content: current.input.content,
        currentActiveFilePath: current.state.activeFilePath,
        onWriteStarted: () => {
          writeStarted = true;
        },
      });
    });

    const changedFiles = await listChangedFiles(context);
    const validation = await runWorkbenchPostWriteValidation(deps, sessionId, context, changedFiles);
    const updated = await deps.storage.chatSessionWorkbench.patch(sessionId, {
      projectId: context.project.projectId,
      activeFilePath,
    });
    const hydrated = hydrateWorkbenchRecord(deps, updated, context.project.projectId);
    const tree = await getChatSessionWorkbenchTree(deps, sessionId);
    const output = buildWorkbenchOperationOutput(hydrated, message, new Date().toISOString(), validation);
    const diagnostics = output.diagnostics ?? [];

    await deps.publishRealtime(
      "chat_workbench_updated",
      "chat",
      {
        type: "chat_workbench_file_operation_completed",
        sessionId,
        projectId: context.project.projectId,
        operation,
        path: normalized,
        targetPath: normalizedTarget,
        changedFiles,
        activeFilePath: hydrated.activeFilePath,
        validationStatus: hydrated.validationStatus,
        diagnostics,
      },
      {
        eventClass: "operational_signal",
        eventAuthority: "retained_stream",
        links: { sessionId },
      },
    );

    return {
      state: hydrated,
      operation,
      path: normalized,
      targetPath: normalizedTarget,
      changedFiles,
      tree,
      output,
      diagnostics: diagnostics.length > 0 ? diagnostics : undefined,
    };
  } catch (cause) {
    if (!writeStarted) throw cause;
    throw Object.assign(
      new Error(
        "The file action started, but confirmation or follow-up failed. Inspect the source and destination before retrying.",
        { cause },
      ),
      {
        mutationCommitted: true,
      },
    );
  }
}

async function prepareWorkbenchFileOperation(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  input: ChatSessionWorkbenchFileOperationPreviewRequest,
) {
  await deps.requireChatSession(sessionId);
  const state = await syncWorkbenchState(deps, sessionId);
  const context = await resolveWorkbenchContext(deps, sessionId, state, true);
  assertWorkbenchMutationScope(deps, context);
  const operation = input.operation;
  if (!["create_file", "create_folder", "rename", "delete", "duplicate", "move"].includes(operation)) {
    throw new ValidationError({ message: "Unknown Workbench file action." });
  }
  const normalized = normalizeWorkbenchRelativePath(input.path);
  assertWorkbenchFileOperationPathAllowed(normalized);
  const targetPath = path.resolve(context.projectRoot, normalized);
  assertPathInsideRoot(targetPath, context.projectRoot, "workbench file action");
  assertWritePathInJail(targetPath, deps.config.toolPolicy.sandbox.writeJailRoots);
  const needsTarget = operationRequiresTargetPath(operation);
  if (needsTarget && !input.targetPath)
    throw new ValidationError({ message: "This file action requires a target path." });
  if (!needsTarget && input.targetPath !== undefined)
    throw new ValidationError({ message: "This file action does not accept a target path." });
  if (operation !== "create_file" && input.content !== undefined)
    throw new ValidationError({ message: "Only Create file accepts initial content." });
  const normalizedTarget = needsTarget ? normalizeWorkbenchRelativePath(input.targetPath!) : undefined;
  if (normalizedTarget) {
    assertWorkbenchFileOperationPathAllowed(normalizedTarget);
    const destinationPath = path.resolve(context.projectRoot, normalizedTarget);
    assertPathInsideRoot(destinationPath, context.projectRoot, "workbench file action destination");
    assertWritePathInJail(destinationPath, deps.config.toolPolicy.sandbox.writeJailRoots);
    assertWorkbenchDirectoryMoveSafe(targetPath, destinationPath);
  }
  const content = operation === "create_file" ? (input.content ?? "") : undefined;
  if (content !== undefined && Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) {
    throw new ValidationError({ message: "Initial file content exceeds the Workbench editor's 262144-byte limit." });
  }
  return { state, context, input: { operation, path: normalized, targetPath: normalizedTarget, content } };
}

function assertSameWorkbenchOperationContext(
  before: { project: { projectId: string }; projectRoot: string },
  current: { project: { projectId: string }; projectRoot: string },
): void {
  if (before.project.projectId !== current.project.projectId || before.projectRoot !== current.projectRoot)
    throw workbenchPathConflict();
}

function workbenchPathScope(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  context: { project: { projectId: string }; projectRoot: string },
) {
  return {
    sessionId,
    projectId: context.project.projectId,
    projectRoot: context.projectRoot,
    assertAllowed: (targetPath: string) => {
      assertWorkbenchFileOperationPathAllowed(path.relative(context.projectRoot, targetPath).replaceAll("\\", "/"));
      assertExistingWorkbenchRealpathAllowed(deps, context.projectRoot, targetPath, "workbench file action");
      assertWritePathInJail(targetPath, deps.config.toolPolicy.sandbox.writeJailRoots);
    },
  };
}

export async function getChatSessionWorkbenchFileDiff(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  relativePath: string,
): Promise<ChatSessionWorkbenchFileDiffResponse> {
  await deps.requireChatSession(sessionId);
  const state = await syncWorkbenchState(deps, sessionId);
  const context = await resolveWorkbenchContext(deps, sessionId, state, true);
  const file = await buildWorkbenchFileResponse(deps, sessionId, context, relativePath);
  const repoScopedFilePath = toRepoScopedFilePath(context.repoScopePath, file.path);
  const originalContent = file.changed
    ? (readGitFileAtHead(context.worktreePath, repoScopedFilePath) ?? "")
    : file.content;

  return {
    state: file.state,
    path: file.path,
    language: file.language,
    changed: file.changed,
    originalContent,
    modifiedContent: file.content,
  };
}

function workbenchGitScope(context: { worktreePath: string; repoScopePath: string }) {
  return {
    worktreePath: context.worktreePath,
    repoScopePath: context.repoScopePath,
    env: buildWorkbenchChildEnv({ GIT_TERMINAL_PROMPT: "0" }),
    relativePath: (repoPath: string) => fromRepoScopedFilePath(context.repoScopePath, repoPath),
  };
}

function changeReviewScope(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  context: Awaited<ReturnType<typeof resolveWorkbenchContext>>,
) {
  return { ...workbenchPathScope(deps, sessionId, context), ...workbenchGitScope(context) };
}

export async function getChatSessionWorkbenchDiff(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
): Promise<ChatSessionWorkbenchDiffResponse> {
  await deps.requireChatSession(sessionId);
  const state = await syncWorkbenchState(deps, sessionId);
  const context = await resolveWorkbenchContext(deps, sessionId, state, true);
  const { diff } = await readWorkbenchChangeReview(changeReviewScope(deps, sessionId, context));
  const nextState = await deps.storage.chatSessionWorkbench.patch(sessionId, {
    projectId: context.project.projectId,
    diffArtifactId: `workbench-diff:${sessionId}`,
  });
  return {
    state: hydrateWorkbenchRecord(deps, nextState, context.project.projectId),
    scopePath: context.project.workspacePath,
    ...diff,
  };
}

export async function runChatSessionWorkbenchCommand(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  input: ChatSessionWorkbenchCommandRunRequest,
): Promise<ChatSessionWorkbenchCommandRunResponse> {
  await deps.requireChatSession(sessionId);
  const state = await syncWorkbenchState(deps, sessionId);
  const context = await resolveWorkbenchContext(deps, sessionId, state, true);
  assertWorkbenchWritableProjectScope(deps, context.projectRoot);

  const command = normalizeWorkbenchCommand(input.command);
  const args = normalizeWorkbenchCommandArgs(input.args ?? []);
  assertWorkbenchCommandAllowed(command, args);
  const timeoutMs = normalizeWorkbenchCommandTimeout(input.timeoutMs);
  const commandRunId = `workbench-command:${randomUUID()}`;
  const startedAt = new Date().toISOString();
  const startedAtMs = Date.now();

  await deps.storage.chatSessionWorkbench.patch(sessionId, {
    projectId: context.project.projectId,
    outputArtifactId: commandRunId,
    validationStatus: "pending",
  });
  await deps.publishRealtime(
    "chat_workbench_updated",
    "chat",
    {
      type: "chat_workbench_command_started",
      sessionId,
      projectId: context.project.projectId,
      commandRunId,
      command,
      args,
      timeoutMs,
      cwd: serializeWorkbenchPath(deps, context.projectRoot),
      validationStatus: "pending",
    },
    {
      eventClass: "operational_signal",
      eventAuthority: "retained_stream",
      links: { sessionId },
    },
  );

  const result = await withWorkbenchWriteLock(context.projectRoot, () =>
    executeWorkbenchCommand(command, args, {
      cwd: context.projectRoot,
      timeoutMs,
      spawnEnvPassthrough: deps.config.toolPolicy.sandbox.spawnEnvPassthrough ?? [],
    }),
  );
  const completedAt = new Date().toISOString();
  const durationMs = Date.now() - startedAtMs;
  const status = result.timedOut ? "timed_out" : result.exitCode === 0 ? "passed" : "failed";
  const validationStatus = status === "passed" ? "passed" : "failed";
  const finalState = await deps.storage.chatSessionWorkbench.patch(sessionId, {
    projectId: context.project.projectId,
    outputArtifactId: commandRunId,
    validationStatus,
  });
  const stderrPreview = result.spawnError
    ? appendPreviewLine(result.stderrPreview, result.spawnError)
    : result.stderrPreview;
  const run: AgenticCommandRunRecord & {
    cwd: string;
    durationMs: number;
    stdoutBytes: number;
    stderrBytes: number;
    stdoutTruncated: boolean;
    stderrTruncated: boolean;
  } = {
    commandRunId,
    sessionId,
    worktreePath: serializeWorkbenchPath(deps, context.worktreePath),
    command,
    args,
    status,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    startedAt,
    completedAt,
    stdoutPreview: result.stdoutPreview,
    stderrPreview,
    validationStatus,
    cwd: serializeWorkbenchPath(deps, context.projectRoot),
    durationMs,
    stdoutBytes: result.stdoutBytes,
    stderrBytes: result.stderrBytes,
    stdoutTruncated: result.stdoutTruncated,
    stderrTruncated: result.stderrTruncated,
  };
  const diagnostics = buildWorkbenchCommandDiagnostics(run);

  await deps.publishRealtime(
    "chat_workbench_updated",
    "chat",
    {
      type: "chat_workbench_command_completed",
      sessionId,
      projectId: context.project.projectId,
      commandRunId,
      command,
      args,
      status,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      validationStatus,
      stdoutPreview: run.stdoutPreview,
      stderrPreview: run.stderrPreview,
      stdoutTruncated: run.stdoutTruncated,
      stderrTruncated: run.stderrTruncated,
      diagnostics,
    },
    {
      eventClass: "operational_signal",
      eventAuthority: "retained_stream",
      links: { sessionId },
    },
  );

  const hydratedFinalState = hydrateWorkbenchRecord(deps, finalState, context.project.projectId);
  return {
    state: hydratedFinalState,
    run,
    output: buildWorkbenchOperationOutput(
      hydratedFinalState,
      formatCommandOutput(command, args, status, run.stdoutPreview, run.stderrPreview),
      completedAt,
      undefined,
      diagnostics,
    ),
    diagnostics: diagnostics.length > 0 ? diagnostics : undefined,
  };
}

/**
 * Gateway-internal patch input. The expected-worktree keys select the guarded check-then-apply mode used by
 * approved Code Mode promotion; the HTTP body schema strips them, so route callers cannot select it.
 */
export interface ChatSessionWorkbenchPatchApplyInput extends ChatSessionWorkbenchPatchApplyRequest {
  expectedWorktreeHead?: string;
  expectedWorktreeStateHash?: string;
}

export type ChatWorkbenchPatchRefusalReason =
  | "out_of_scope"
  | "head_moved"
  | "state_drift"
  | "check_failed"
  | "precondition_failed";

const GUARDED_REFUSAL_DETAIL_MAX_CHARS = 240;

/** A guarded patch apply refused before touching the worktree. */
export class ChatWorkbenchPatchRefusedError extends ConflictError {
  readonly reason: ChatWorkbenchPatchRefusalReason;

  constructor(reason: ChatWorkbenchPatchRefusalReason, message: string) {
    super({ code: "STATE_CONFLICT", message, details: { reason } });
    this.reason = reason;
  }
}

export async function applyChatSessionWorkbenchPatch(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  input: ChatSessionWorkbenchPatchApplyInput,
): Promise<ChatSessionWorkbenchPatchApplyResponse> {
  const guarded = input.expectedWorktreeHead !== undefined;
  // Guarded mode: every error raised before the patch write is a typed refusal, so a caller can tell "nothing was
  // written" apart from an unknown outcome.
  let writeStarted = false;
  const refuseBeforeWrite = <T>(action: () => Promise<T>) =>
    refuseGuardedPatchBeforeWrite(guarded, () => writeStarted, action);
  const { context, patch } = await refuseBeforeWrite(async () => {
    if (guarded && input.checkOnly) {
      throw new ValidationError({ message: "Guarded workbench patch apply does not support checkOnly." });
    }
    await deps.requireChatSession(sessionId);
    const state = await syncWorkbenchState(deps, sessionId);
    const resolved = await resolveWorkbenchContext(deps, sessionId, state, true);
    return { context: resolved, patch: normalizeWorkbenchPatch(input.patch) };
  });
  refuseGuardedPatchOnError(guarded, "out_of_scope", () => {
    assertWorkbenchMutationScope(deps, context);
    const patchPaths = extractPatchPaths(patch);
    if (guarded) {
      assertGuardedPatchPathsRepoScoped(context.repoScopePath, patchPaths);
    }
    assertPatchPathsInWorkbenchScope(context, patchPaths);
  });
  const checkOnly = Boolean(input.checkOnly);
  const startedAt = new Date().toISOString();
  const artifactId = `workbench-patch:${randomUUID()}`;
  try {
    const applyResult = await refuseBeforeWrite(() =>
      withWorkbenchWriteLock(context.projectRoot, async () => {
        // Refuse a status we cannot read before Git changes any files.
        if (!checkOnly) await readWorkbenchStatus(workbenchGitScope(context));
        if (guarded) {
          assertGuardedWorkbenchPatchApplies(context, patch, input);
        } else if (!checkOnly) {
          const check = applyPatchWithScope(context, patch, true);
          if (check.exitCode !== 0) return check;
        }
        // Even after --check, Git can write earlier paths before a later one fails.
        writeStarted = !checkOnly;
        const result = applyPatchWithScope(context, patch, checkOnly, guarded);
        if (writeStarted && result.exitCode !== 0) {
          await deps.storage.chatSessionWorkbench.patch(sessionId, {
            projectId: context.project.projectId,
            outputArtifactId: artifactId,
            validationStatus: "failed",
          });
          throw new Error("Git could not finish applying the patch.");
        }
        return result;
      }),
    );
    const applied = !checkOnly && applyResult.exitCode === 0;
    const changedFiles = await listChangedFiles(context);
    const validation = applied
      ? await runWorkbenchPostWriteValidation(deps, sessionId, context, changedFiles)
      : undefined;
    const validationStatus =
      applyResult.exitCode !== 0 ? "failed" : validation ? mapWorkbenchValidationState(validation) : "passed";
    const finalState = await deps.storage.chatSessionWorkbench.patch(sessionId, {
      projectId: context.project.projectId,
      diffArtifactId: artifactId,
      validationStatus,
    });
    const hydrated = hydrateWorkbenchRecord(deps, finalState, context.project.projectId);
    const output = buildWorkbenchOperationOutput(
      hydrated,
      formatCommandOutput(
        applied ? "git apply" : "git apply --check",
        [],
        applyResult.exitCode === 0 ? "passed" : "failed",
        applyResult.stdoutPreview,
        applyResult.stderrPreview,
      ),
      startedAt,
      validation,
    );
    const diagnostics = output.diagnostics ?? [];
    await deps.publishRealtime(
      "chat_workbench_updated",
      "chat",
      {
        type: applied ? "chat_workbench_patch_applied" : "chat_workbench_patch_checked",
        sessionId,
        projectId: context.project.projectId,
        patchArtifactId: artifactId,
        applied,
        checkOnly: !applied,
        changedFiles,
        validationStatus,
        validation,
        diagnostics,
      },
      {
        eventClass: "operational_signal",
        eventAuthority: "retained_stream",
        links: { sessionId },
      },
    );
    if (applyResult.exitCode !== 0) {
      throw new ValidationError({
        message: output.output || "Patch could not be applied to the workbench.",
      });
    }
    return {
      state: hydrated,
      applied,
      checkOnly,
      changedFiles,
      output,
      diagnostics: diagnostics.length > 0 ? diagnostics : undefined,
    };
  } catch (cause) {
    if (!writeStarted) throw cause;
    throw unconfirmedWorkbenchWrite("patch", cause);
  }
}

export async function exportChatSessionWorkbenchPatch(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
): Promise<ChatSessionWorkbenchPatchExportResponse> {
  await deps.requireChatSession(sessionId);
  const state = await syncWorkbenchState(deps, sessionId);
  const context = await resolveWorkbenchContext(deps, sessionId, state, true);
  assertWorkbenchMutationScope(deps, context);
  const diff = await getChatSessionWorkbenchDiff(deps, sessionId);
  if (diff.exportBlockedReason) throw new ValidationError({ message: diff.exportBlockedReason });
  const current = await readWorkbenchChangeReview(changeReviewScope(deps, sessionId, context));
  if (!diff.revision || current.diff.revision !== diff.revision) {
    throw new ConflictError({ code: "WRITE_CONFLICT", message: "The worktree changed. Refresh before exporting." });
  }
  return {
    state: diff.state,
    revision: diff.revision,
    patch: diff.diff,
    changedFiles: diff.changedFiles,
    summary: diff.summary,
    generatedAt: new Date().toISOString(),
  };
}

export async function revertChatSessionWorkbenchFile(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  input: ChatSessionWorkbenchRevertFileRequest,
): Promise<ChatSessionWorkbenchRevertResponse> {
  const normalized = normalizeWorkbenchRelativePath(input.path);
  assertWorkbenchFileOperationPathAllowed(normalized);
  return revertReviewedWorkbenchChanges(
    deps,
    sessionId,
    input.expectedRevision,
    normalized,
    input.expectedFileRevision,
  );
}

export async function revertChatSessionWorkbenchChanges(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  input: ChatSessionWorkbenchRevertRequest,
): Promise<ChatSessionWorkbenchRevertResponse> {
  return revertReviewedWorkbenchChanges(deps, sessionId, input.expectedRevision);
}

async function revertReviewedWorkbenchChanges(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  expectedRevision: string,
  selectedPath?: string,
  expectedFileRevision?: string,
): Promise<ChatSessionWorkbenchRevertResponse> {
  await deps.requireChatSession(sessionId);
  if (!/^[a-f0-9]{64}$/.test(expectedRevision ?? "")) {
    throw new ValidationError({ message: "Review the worktree changes before reverting." });
  }
  const state = await syncWorkbenchState(deps, sessionId);
  const context = await resolveWorkbenchContext(deps, sessionId, state, true);
  assertWorkbenchMutationScope(deps, context);
  let writeStarted = false;
  try {
    const revertedFiles = await withWorkbenchWriteLock(context.projectRoot, async () => {
      const current = await resolveWorkbenchContext(deps, sessionId, await syncWorkbenchState(deps, sessionId), true);
      assertSameWorkbenchOperationContext(context, current);
      assertWorkbenchMutationScope(deps, current);
      const scope = changeReviewScope(deps, sessionId, current);
      const review = await readWorkbenchChangeReview(scope);
      if (review.diff.revision !== expectedRevision) throw workbenchRevertConflict();
      const files = selectedPath ? review.files.filter((file) => file.relativePath === selectedPath) : review.files;
      if (!files.length || (expectedFileRevision !== undefined && files[0]?.fileRevision !== expectedFileRevision)) {
        throw workbenchRevertConflict();
      }

      for (const file of files) {
        assertWorkbenchFileOperationPathAllowed(file.relativePath);
        const target = path.resolve(current.projectRoot, file.relativePath);
        assertPathInsideRoot(target, current.projectRoot, "workbench revert");
        assertWritePathInJail(target, deps.config.toolPolicy.sandbox.writeJailRoots);
      }
      // Limit both operations to reviewed literal paths. Never discover new deletion targets after restoring Git.
      const tracked = files.filter((file) => !file.untracked);
      if (tracked.length) {
        writeStarted = true;
        const restored = runGitWithInput(
          current.worktreePath,
          [
            "--literal-pathspecs",
            "restore",
            "--source=HEAD",
            "--staged",
            "--worktree",
            "--pathspec-from-file=-",
            "--pathspec-file-nul",
          ],
          tracked.map((file) => file.repoPath).join("\0") + "\0",
        );
        if (restored.exitCode !== 0) throw new Error("Git could not restore the reviewed files.");
      }
      const reverted = tracked.map((file) => file.relativePath);
      // Restoring tracked rules or removing an untracked override can hide or expose paths.
      // Recheck Git after each depth of .gitignore files. A status read may only narrow the review.
      let remaining = files
        .filter((file) => file.untracked)
        .map((file) => ({
          ...file,
          depth:
            path.basename(file.relativePath).toLowerCase() === ".gitignore"
              ? file.relativePath.split("/").length
              : Number.POSITIVE_INFINITY,
        }));
      while (remaining.length) {
        const stillUntracked = new Set(
          (await readWorkbenchStatus(scope)).files.filter((file) => file.untracked).map((file) => file.repoPath),
        );
        remaining = remaining.filter((file) => stillUntracked.has(file.repoPath));
        if (!remaining.length) {
          if (selectedPath) throw workbenchRevertConflict();
          break;
        }
        const depth = Math.min(...remaining.map((file) => file.depth));
        for (const file of remaining) {
          if (file.depth !== depth) continue;
          const latest = await readWorkbenchFileSnapshot(
            { ...scope, relativePath: file.relativePath },
            MAX_REVIEW_BYTES,
          );
          if (latest.revision !== file.fileRevision) throw workbenchRevertConflict();
          writeStarted = true;
          await fs.unlink(path.resolve(current.projectRoot, file.relativePath));
          reverted.push(file.relativePath);
        }
        remaining = remaining.filter((file) => file.depth !== depth);
      }
      return reverted;
    });
    const changedFiles = await listChangedFiles(context);
    const finalState = await deps.storage.chatSessionWorkbench.patch(sessionId, {
      projectId: context.project.projectId,
      ...(!selectedPath ? { diffArtifactId: undefined } : {}),
      validationStatus: "idle",
    });
    const hydrated = hydrateWorkbenchRecord(deps, finalState, context.project.projectId);
    const output = buildWorkbenchOperationOutput(
      hydrated,
      selectedPath ? `Reverted ${selectedPath}.` : `Reverted ${revertedFiles.length} file change(s).`,
      new Date().toISOString(),
    );
    await publishWorkbenchRevert(deps, sessionId, context.project.projectId, revertedFiles, changedFiles);
    return { state: hydrated, revertedFiles, changedFiles, output };
  } catch (cause) {
    if (!writeStarted) throw cause;
    throw unconfirmedWorkbenchWrite("revert", cause);
  }
}

function unconfirmedWorkbenchWrite(operation: "patch" | "revert", cause: unknown) {
  // The idempotency marker is internal. Only the fixed recovery guidance crosses HTTP.
  return Object.assign(
    new ToolExecutionError({
      message: `The ${operation} started but could not be confirmed. Refresh and inspect the files before retrying.`,
      details: { reason: "WORKBENCH_WRITE_UNCONFIRMED" },
    }),
    { cause, mutationCommitted: true },
  );
}

export async function getChatSessionWorkbenchOutput(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
): Promise<ChatSessionWorkbenchOutputResponse> {
  await deps.requireChatSession(sessionId);
  const codeModeRuns =
    (await deps.listCodeModeRuns?.({ sessionId, limit: 8 })) ??
    (typeof deps.storage.codeModeRuns.listFiltered === "function"
      ? await deps.storage.codeModeRuns.listFiltered({ sessionId, limit: 8 })
      : (await deps.storage.codeModeRuns.list(500)).filter((run) => run.sessionId === sessionId).slice(0, 8));
  const helperRuns = codeModeRuns.slice(0, 8).map((run) => ({
    runId: run.runId,
    turnId: run.turnId,
    status: run.status,
    language: run.language,
    requestedOutputIntent: run.requestedOutputIntent,
    stdoutPreview: run.stdoutPreview,
    stderrPreview: run.stderrPreview,
    createdAt: run.createdAt,
  }));
  const latest = helperRuns[0];
  const state = await syncWorkbenchState(deps, sessionId);
  // Helper history cannot certify a partially written patch. A new Workbench validation can.
  const failedPatch = state.validationStatus === "failed" && state.outputArtifactId?.startsWith("workbench-patch:");
  const validationStatus = latest
    ? latest.status === "completed"
      ? "passed"
      : latest.status === "failed" || latest.status === "expired" || latest.status === "rejected"
        ? "failed"
        : "pending"
    : state.validationStatus;
  const output =
    helperRuns.length === 0
      ? state.validationStatus === "idle"
        ? "No validation output yet."
        : `Latest validation status: ${state.validationStatus}.`
      : helperRuns
          .map((run) => {
            const header = `${run.language} helper · ${run.status}`;
            const body = [run.stdoutPreview, run.stderrPreview].filter(Boolean).join("\n").trim();
            return body ? `${header}\n${body}` : header;
          })
          .join("\n\n");
  const updatedRecord =
    latest && !failedPatch
      ? await deps.storage.chatSessionWorkbench.patch(sessionId, {
          projectId: state.projectId,
          outputArtifactId: `code-mode-run:${latest.runId}`,
          validationStatus,
        })
      : undefined;
  const diagnostics = buildWorkbenchCommandDiagnostics({
    status: latest?.status,
    command: latest?.language ? `${latest.language} helper` : "code helper",
    stdoutPreview: latest?.stdoutPreview,
    stderrPreview: latest?.stderrPreview,
    timedOut: latest?.status === "expired",
  });
  return {
    // syncWorkbenchState already serialized the path. Only a fresh storage record needs hydration.
    state: updatedRecord ? hydrateWorkbenchRecord(deps, updatedRecord, state.projectId) : state,
    helperRuns,
    output,
    diagnostics: diagnostics.length > 0 ? diagnostics : undefined,
    lastUpdatedAt: latest?.createdAt,
  };
}

async function readWorkbenchState(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
): Promise<ChatSessionWorkbenchRecord> {
  const storage = deps.storage;
  const current = await storage.chatSessionWorkbench.get(sessionId);
  if (!current || current.sessionId !== sessionId)
    throw new NotFoundError({ entity: "Existing session workbench", id: sessionId });
  const projectId = (await storage.chatSessionProjects.get(sessionId))?.projectId;
  assertPreviewProject(current, projectId);
  return hydrateWorkbenchRecord(deps, { ...current, worktreeStatus: resolveWorkbenchPathStatus(current.worktreePath) });
}

function assertPreviewProject(state: ChatSessionWorkbenchRecord, projectId: string | undefined): void {
  if (state.projectId !== projectId) {
    throw new ValidationError({
      message:
        "The conversation project changed since this worktree was recorded. Open its workbench to review the current context.",
    });
  }
}

async function syncWorkbenchState(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
): Promise<ChatSessionWorkbenchRecord> {
  const projectId = (await deps.storage.chatSessionProjects.get(sessionId))?.projectId;
  const current = await deps.storage.chatSessionWorkbench.ensure(sessionId);
  const nextStatus = resolveWorkbenchPathStatus(current.worktreePath);
  const detectedPackageManager =
    current.packageManager === undefined ? await detectProjectPackageManager(deps, projectId) : undefined;
  const patched = await deps.storage.chatSessionWorkbench.patch(sessionId, {
    projectId,
    worktreeStatus: nextStatus,
    packageManager: detectedPackageManager,
  });
  return hydrateWorkbenchRecord(deps, patched, projectId);
}

const PACKAGE_MANAGER_LOCKFILES: Array<[string, ChatSessionWorkbenchPackageManager]> = [
  ["pnpm-lock.yaml", "pnpm"],
  ["package-lock.json", "npm"],
  ["yarn.lock", "yarn"],
  ["bun.lockb", "bun"],
];

export function detectPackageManagerFromRoot(root: string): ChatSessionWorkbenchPackageManager | undefined {
  for (const [filename, manager] of PACKAGE_MANAGER_LOCKFILES) {
    try {
      if (fsSync.existsSync(path.join(root, filename))) {
        return manager;
      }
    } catch {
      // ignore unreadable paths; treat as no lockfile
    }
  }
  return undefined;
}

async function detectProjectPackageManager(
  deps: ChatWorkbenchDependencies,
  projectId: string | undefined,
): Promise<ChatSessionWorkbenchPackageManager | undefined> {
  if (!projectId) {
    return undefined;
  }
  let project: { workspacePath: string } | undefined;
  try {
    project = await deps.storage.chatProjects.get(projectId);
  } catch {
    return undefined;
  }
  if (!project) {
    return undefined;
  }
  const workspaceRoot = path.resolve(deps.config.rootDir, deps.config.assistant.workspaceDir);
  const absoluteProjectPath = path.resolve(workspaceRoot, project.workspacePath);
  const projectMatch = detectPackageManagerFromRoot(absoluteProjectPath);
  if (projectMatch) {
    return projectMatch;
  }
  return detectPackageManagerFromRoot(deps.config.rootDir);
}

async function buildWorkbenchFileResponse(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  context: {
    project: { projectId: string; workspacePath: string };
    projectRoot: string;
    worktreePath: string;
    repoScopePath: string;
  },
  relativePath: string,
  savedSnapshot?: WorkbenchFileSnapshot,
  previewState?: ChatSessionWorkbenchRecord,
): Promise<ChatSessionWorkbenchFileResponse> {
  const normalized = normalizeWorkbenchRelativePath(relativePath);
  const targetPath = path.resolve(context.projectRoot, normalized);
  const {
    stat,
    content: contentBuffer,
    revision,
  } = savedSnapshot ?? (await readWorkbenchFilePayload(deps, sessionId, context, relativePath));
  const content = contentBuffer.toString("utf8");
  const changedFiles = new Set(await listChangedFiles(context));
  const nextState =
    previewState ??
    (await deps.storage.chatSessionWorkbench.patch(sessionId, {
      projectId: context.project.projectId,
      activeFilePath: normalized,
    }));
  return {
    state: previewState ?? hydrateWorkbenchRecord(deps, nextState, context.project.projectId),
    path: normalized,
    revision,
    sizeBytes: Number(stat.size),
    modifiedAt: stat.mtime.toISOString(),
    contentType: guessContentType(targetPath),
    language: guessLanguage(targetPath),
    changed: changedFiles.has(normalized),
    content,
  };
}

async function applyWorkbenchFileOperation(
  deps: ChatWorkbenchDependencies,
  context: {
    project: { projectId: string; workspacePath: string };
    projectRoot: string;
    worktreePath: string;
    repoScopePath: string;
  },
  input: {
    operation: ChatSessionWorkbenchFileOperationKind;
    normalized: string;
    targetPath: string;
    normalizedTarget?: string;
    destinationPath?: string;
    content?: string;
    currentActiveFilePath?: string;
    onWriteStarted(): void;
  },
): Promise<{ activeFilePath: string; message: string }> {
  const parentPath = input.destinationPath ? path.dirname(input.destinationPath) : path.dirname(input.targetPath);
  await assertWorkbenchOperationParentAllowed(deps, context.projectRoot, parentPath);

  switch (input.operation) {
    case "create_file": {
      await assertWorkbenchTargetAvailable(input.targetPath, input.normalized);
      const content = input.content ?? "";
      if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) {
        throw new ValidationError({
          message: `File exceeds ${MAX_FILE_BYTES} bytes and is too large for the workbench editor.`,
        });
      }
      const file = await fs.open(input.targetPath, "wx");
      input.onWriteStarted();
      try {
        await file.writeFile(content, "utf8");
      } finally {
        await file.close();
      }
      return {
        activeFilePath: input.normalized,
        message: `Created file ${input.normalized}.`,
      };
    }
    case "create_folder": {
      await assertWorkbenchTargetAvailable(input.targetPath, input.normalized);
      await fs.mkdir(input.targetPath);
      input.onWriteStarted();
      return {
        activeFilePath: input.currentActiveFilePath ?? "",
        message: `Created folder ${input.normalized}.`,
      };
    }
    case "rename":
    case "move": {
      if (!input.normalizedTarget || !input.destinationPath) {
        throw new ValidationError({
          message: `${formatWorkbenchOperationName(input.operation)} requires a target path.`,
        });
      }
      const sourceStat = await assertWorkbenchSourceAvailable(
        deps,
        context.projectRoot,
        input.targetPath,
        input.normalized,
      );
      await assertWorkbenchOperationParentAllowed(deps, context.projectRoot, path.dirname(input.destinationPath));
      await assertWorkbenchTargetAvailable(input.destinationPath, input.normalizedTarget);
      if (sourceStat.isDirectory()) {
        assertWorkbenchDirectoryMoveSafe(input.targetPath, input.destinationPath);
      }
      await fs.rename(input.targetPath, input.destinationPath);
      input.onWriteStarted();
      return {
        activeFilePath: deriveActiveFilePathAfterMove(
          input.currentActiveFilePath,
          input.normalized,
          input.normalizedTarget,
          sourceStat.isDirectory(),
        ),
        message: `${formatWorkbenchOperationName(input.operation)} ${input.normalized} to ${input.normalizedTarget}.`,
      };
    }
    case "duplicate": {
      if (!input.normalizedTarget || !input.destinationPath) {
        throw new ValidationError({ message: "Duplicate requires a target path." });
      }
      const sourceStat = await assertWorkbenchSourceAvailable(
        deps,
        context.projectRoot,
        input.targetPath,
        input.normalized,
      );
      if (sourceStat.isDirectory()) {
        throw new ValidationError({ message: "Duplicate supports files only. Move or create a new folder instead." });
      }
      if (sourceStat.size > MAX_FILE_BYTES) {
        throw new ValidationError({
          message: `File exceeds ${MAX_FILE_BYTES} bytes and is too large for workbench duplication.`,
        });
      }
      await assertWorkbenchOperationParentAllowed(deps, context.projectRoot, path.dirname(input.destinationPath));
      await assertWorkbenchTargetAvailable(input.destinationPath, input.normalizedTarget);
      const content = await fs.readFile(input.targetPath);
      assertWorkbenchFileIsText(content, input.normalized, "editor");
      const file = await fs.open(input.destinationPath, "wx");
      input.onWriteStarted();
      try {
        await file.writeFile(content);
      } finally {
        await file.close();
      }
      return {
        activeFilePath: input.normalizedTarget,
        message: `Duplicated ${input.normalized} to ${input.normalizedTarget}.`,
      };
    }
    case "delete": {
      const sourceStat = await assertWorkbenchSourceAvailable(
        deps,
        context.projectRoot,
        input.targetPath,
        input.normalized,
      );
      input.onWriteStarted();
      await fs.rm(input.targetPath, { recursive: sourceStat.isDirectory(), force: false });
      return {
        activeFilePath: deriveActiveFilePathAfterDelete(input.currentActiveFilePath, input.normalized),
        message: `Deleted ${input.normalized}.`,
      };
    }
    default:
      return assertNeverWorkbenchFileOperation(input.operation);
  }
}

function hydrateWorkbenchRecord(
  deps: ChatWorkbenchDependencies,
  input: ChatSessionWorkbenchRecord,
  fallbackProjectId?: string,
): ChatSessionWorkbenchRecord {
  const effectiveProjectId = input.projectId ?? fallbackProjectId;
  return {
    ...input,
    projectId: effectiveProjectId,
    worktreePath: input.worktreePath ? serializeWorkbenchPath(deps, input.worktreePath) : undefined,
  };
}

function buildWorkbenchOperationOutput(
  state: ChatSessionWorkbenchRecord,
  output: string,
  lastUpdatedAt: string,
  validation?: ChatSessionWorkbenchValidationResult,
  diagnostics: CodeDiagnostic[] = buildWorkbenchDiagnostics(validation),
): ChatSessionWorkbenchOutputResponse {
  return {
    state,
    helperRuns: [],
    output: [output || "Workbench operation completed.", formatWorkbenchValidationOutput(validation)]
      .filter(Boolean)
      .join("\n\n"),
    validation,
    diagnostics: diagnostics.length > 0 ? diagnostics : undefined,
    lastUpdatedAt,
  };
}

function buildWorkbenchDiagnostics(
  validation?: ChatSessionWorkbenchValidationResult,
  fallbackFiles: string[] = [],
): CodeDiagnostic[] {
  if (!validation || validation.status === "passed" || validation.status === "skipped") {
    return [];
  }
  const stderr = validation.stderrPreview?.trim();
  const parsed = stderr ? parseWorkbenchDiagnosticLocation(stderr) : undefined;
  const filePath = parsed?.filePath ?? validation.changedFiles[0] ?? fallbackFiles[0] ?? ".";
  const message =
    parsed?.message || validation.reason || stderr || `${validation.commandLabel ?? "Validation"} failed.`;
  return [
    {
      source: inferWorkbenchDiagnosticSource(validation.commandLabel),
      severity: validation.status === "timed_out" ? "warning" : "error",
      message: trimDiagnosticMessage(message),
      filePath,
      line: parsed?.line,
      column: parsed?.column,
      code: `workbench.validation.${validation.status}`,
    },
  ];
}

function buildWorkbenchCommandDiagnostics(input: {
  status?: string;
  command?: string;
  args?: readonly string[];
  stderrPreview?: string;
  stdoutPreview?: string;
  timedOut?: boolean;
}): CodeDiagnostic[] {
  if (input.status === "passed" || input.status === "completed") {
    return [];
  }
  const commandLabel = [input.command, ...(input.args ?? [])].filter(Boolean).join(" ").trim() || "workbench command";
  const preview = input.stderrPreview?.trim() || input.stdoutPreview?.trim();
  return [
    {
      source: "workbench_command",
      severity: input.timedOut ? "warning" : "error",
      message: trimDiagnosticMessage(preview || `${commandLabel} did not complete successfully.`),
      filePath: ".",
      code: `workbench.command.${input.status ?? "failed"}`,
    },
  ];
}

function parseWorkbenchDiagnosticLocation(value: string):
  | {
      filePath: string;
      message: string;
      line?: number;
      column?: number;
    }
  | undefined {
  const [firstLine] = value.split(/\r?\n/, 1);
  const match = firstLine?.match(/^([^:\n]+):\s*(.*)$/u);
  if (!match) {
    return undefined;
  }
  const filePath = match[1]?.trim();
  const message = match[2]?.trim() ?? "";
  if (!filePath) {
    return undefined;
  }
  const locationMatch = message.match(/\bline\s+(\d+)\s+column\s+(\d+)/iu);
  return {
    filePath,
    message,
    line: locationMatch ? Number.parseInt(locationMatch[1] ?? "", 10) : undefined,
    column: locationMatch ? Number.parseInt(locationMatch[2] ?? "", 10) : undefined,
  };
}

function inferWorkbenchDiagnosticSource(commandLabel?: string): string {
  const normalized = commandLabel?.toLowerCase() ?? "";
  if (normalized.includes("json")) {
    return "json_parse";
  }
  if (normalized.includes("git diff")) {
    return "git_diff_check";
  }
  return "workbench_validation";
}

function trimDiagnosticMessage(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, 1000);
}

function formatWorkbenchValidationOutput(validation?: ChatSessionWorkbenchValidationResult): string | undefined {
  if (!validation) {
    return undefined;
  }
  const label = validation.commandLabel ? `Post-write validation: ${validation.commandLabel}` : "Post-write validation";
  const lines = [
    `${label} · ${validation.status}`,
    validation.reason ? `Reason: ${validation.reason}` : undefined,
    validation.durationMs !== undefined ? `Duration: ${validation.durationMs}ms` : undefined,
    validation.changedFiles.length > 0 ? `Changed files: ${validation.changedFiles.join(", ")}` : undefined,
    validation.stdoutPreview ? `stdout\n${validation.stdoutPreview}` : undefined,
    validation.stderrPreview ? `stderr\n${validation.stderrPreview}` : undefined,
  ];
  return lines.filter((line): line is string => Boolean(line)).join("\n\n");
}

async function runWorkbenchPostWriteValidation(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  context: {
    project: { projectId: string; workspacePath: string };
    projectRoot: string;
    worktreePath: string;
    repoScopePath: string;
  },
  changedFiles: string[],
): Promise<ChatSessionWorkbenchValidationResult> {
  const startedAt = Date.now();
  const distinctChangedFiles = [...new Set(changedFiles)].sort();
  if (distinctChangedFiles.length === 0) {
    const validation = buildSkippedWorkbenchValidation(
      distinctChangedFiles,
      "No changed files were detected after the write.",
      startedAt,
    );
    await persistWorkbenchValidationResult(deps, sessionId, context.project.projectId, validation);
    await publishWorkbenchValidationResult(deps, sessionId, context.project.projectId, validation);
    return validation;
  }

  const jsonValidation = await validateChangedJsonFiles(context.projectRoot, distinctChangedFiles, startedAt);
  if (jsonValidation.status === "failed") {
    await persistWorkbenchValidationResult(deps, sessionId, context.project.projectId, jsonValidation);
    await publishWorkbenchValidationResult(deps, sessionId, context.project.projectId, jsonValidation);
    return jsonValidation;
  }

  if (!fsSync.existsSync(path.join(context.worktreePath, ".git"))) {
    const validation = buildSkippedWorkbenchValidation(
      distinctChangedFiles,
      "No Git metadata is available for the workbench, so git diff --check could not run.",
      startedAt,
    );
    await persistWorkbenchValidationResult(deps, sessionId, context.project.projectId, validation);
    await publishWorkbenchValidationResult(deps, sessionId, context.project.projectId, validation);
    return validation;
  }

  const command = "git";
  const args = ["diff", "--check"];
  assertWorkbenchCommandAllowed(command, args);
  const result = await executeWorkbenchCommand(command, args, {
    cwd: context.projectRoot,
    timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS,
    spawnEnvPassthrough: deps.config.toolPolicy.sandbox.spawnEnvPassthrough ?? [],
  });
  const stderrPreview = result.spawnError
    ? appendPreviewLine(result.stderrPreview, result.spawnError)
    : result.stderrPreview;
  const validation: ChatSessionWorkbenchValidationResult = {
    status: result.timedOut ? "timed_out" : result.exitCode === 0 ? "passed" : "failed",
    commandLabel: "git diff --check",
    durationMs: Date.now() - startedAt,
    changedFiles: distinctChangedFiles,
    stdoutPreview: result.stdoutPreview,
    stderrPreview,
    reason: result.timedOut ? "Validation timed out before completion." : result.spawnError,
  };
  await persistWorkbenchValidationResult(deps, sessionId, context.project.projectId, validation);
  await publishWorkbenchValidationResult(deps, sessionId, context.project.projectId, validation);
  return validation;
}

async function validateChangedJsonFiles(
  projectRoot: string,
  changedFiles: string[],
  startedAt: number,
): Promise<ChatSessionWorkbenchValidationResult> {
  const jsonFiles = changedFiles.filter((file) => /\.json$/i.test(file));
  for (const relativePath of jsonFiles) {
    const targetPath = path.resolve(projectRoot, relativePath);
    assertPathInsideRoot(targetPath, projectRoot, "workbench validation file");
    if (!fsSync.existsSync(targetPath)) {
      continue;
    }
    try {
      JSON.parse(await fs.readFile(targetPath, "utf8"));
    } catch (error) {
      return {
        status: "failed",
        commandLabel: "JSON parse",
        durationMs: Date.now() - startedAt,
        changedFiles,
        stderrPreview: `${relativePath}: ${(error as Error).message}`,
        reason: "Changed JSON failed to parse.",
      };
    }
  }
  return {
    status: "passed",
    commandLabel: "JSON parse",
    durationMs: Date.now() - startedAt,
    changedFiles,
  };
}

function buildSkippedWorkbenchValidation(
  changedFiles: string[],
  reason: string,
  startedAt: number,
): ChatSessionWorkbenchValidationResult {
  return {
    status: "skipped",
    commandLabel: "post-write validation",
    durationMs: Date.now() - startedAt,
    changedFiles,
    reason,
  };
}

async function persistWorkbenchValidationResult(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  projectId: string,
  validation: ChatSessionWorkbenchValidationResult,
): Promise<void> {
  await deps.storage.chatSessionWorkbench.patch(sessionId, {
    projectId,
    validationStatus: mapWorkbenchValidationState(validation),
  });
}

async function publishWorkbenchValidationResult(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  projectId: string,
  validation: ChatSessionWorkbenchValidationResult,
): Promise<void> {
  const diagnostics = buildWorkbenchDiagnostics(validation);
  await deps.publishRealtime(
    "chat_workbench_updated",
    "chat",
    {
      type: "chat_workbench_post_write_validation_completed",
      sessionId,
      projectId,
      validationStatus: mapWorkbenchValidationState(validation),
      validation,
      diagnostics,
    },
    {
      eventClass: "operational_signal",
      eventAuthority: "retained_stream",
      links: { sessionId },
    },
  );
}

function mapWorkbenchValidationState(
  validation: ChatSessionWorkbenchValidationResult,
): ChatSessionWorkbenchRecord["validationStatus"] {
  if (validation.status === "passed") {
    return "passed";
  }
  if (validation.status === "skipped") {
    return "idle";
  }
  return "failed";
}

function formatCommandOutput(
  command: string,
  args: string[],
  status: "passed" | "failed" | "timed_out",
  stdoutPreview?: string,
  stderrPreview?: string,
): string {
  const commandLine = [command, ...args].join(" ");
  const sections = [`${commandLine} · ${status}`];
  if (stdoutPreview) {
    sections.push(`stdout\n${stdoutPreview}`);
  }
  if (stderrPreview) {
    sections.push(`stderr\n${stderrPreview}`);
  }
  return sections.join("\n\n");
}

async function publishWorkbenchRevert(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  projectId: string,
  revertedFiles: string[],
  changedFiles: string[],
): Promise<void> {
  await deps.publishRealtime(
    "chat_workbench_updated",
    "chat",
    {
      type: "chat_workbench_reverted",
      sessionId,
      projectId,
      revertedFiles,
      changedFiles,
      validationStatus: "idle",
    },
    {
      eventClass: "operational_signal",
      eventAuthority: "retained_stream",
      links: { sessionId },
    },
  );
}

async function resolveWorkbenchContext(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  state: ChatSessionWorkbenchRecord,
  requireWorktree: boolean,
): Promise<{
  project: { projectId: string; workspacePath: string };
  projectRoot: string;
  worktreePath: string;
  repoScopePath: string;
}> {
  const projectContext = await resolveProjectContext(deps, sessionId, true);
  const project = projectContext.project;
  const worktreePath = state.worktreePath ? deserializeWorkbenchPath(deps, state.worktreePath) : undefined;
  if (!worktreePath || state.worktreeStatus !== "ready") {
    if (requireWorktree) {
      throw new ValidationError({ message: "This session does not have a ready worktree yet." });
    }
    throw new ValidationError({ message: "Workbench context is not ready." });
  }
  const repoScopePath =
    projectContext.kind === "standalone_repo"
      ? "."
      : toRepoScopedProjectPath(deps.config.assistant.workspaceDir, project.workspacePath);
  return {
    project,
    projectRoot: projectContext.kind === "standalone_repo" ? worktreePath : path.resolve(worktreePath, repoScopePath),
    worktreePath,
    repoScopePath,
  };
}

async function resolveProjectContext(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  required: boolean,
): Promise<{
  project: { projectId: string; workspacePath: string };
  repoRoot: string;
  kind: "workspace_subpath" | "standalone_repo";
}> {
  const projectId = (await deps.storage.chatSessionProjects.get(sessionId))?.projectId;
  if (!projectId) {
    if (required) {
      throw new ValidationError({ message: "Bind a project before using the workbench." });
    }
    throw new ValidationError({ message: "Project context is unavailable." });
  }
  const project = await deps.storage.chatProjects.get(projectId);
  const workspaceRoot = path.resolve(deps.config.rootDir, deps.config.assistant.workspaceDir);
  const absoluteProjectPath = path.resolve(workspaceRoot, project.workspacePath);
  const standaloneRepoRoot = isStandaloneProjectRepoRoot(workspaceRoot, absoluteProjectPath)
    ? absoluteProjectPath
    : undefined;
  return {
    project: {
      projectId: project.projectId,
      workspacePath: project.workspacePath,
    },
    repoRoot: standaloneRepoRoot ?? deps.config.rootDir,
    kind: standaloneRepoRoot ? "standalone_repo" : "workspace_subpath",
  };
}

async function readWorkbenchFilePayload(
  deps: ChatWorkbenchDependencies,
  sessionId: string,
  context: { project: { projectId: string }; projectRoot: string },
  relativePath: string,
): Promise<WorkbenchFileSnapshot> {
  const projectRoot = context.projectRoot;
  const normalized = normalizeWorkbenchRelativePath(relativePath);
  assertWorkbenchFileOperationPathAllowed(normalized);
  const targetPath = path.resolve(projectRoot, normalized);
  assertPathInsideRoot(targetPath, projectRoot, "workbench file");
  try {
    assertExistingWorkbenchRealpathAllowed(deps, projectRoot, targetPath, "workbench file");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new NotFoundError({ entity: "Workbench file", id: normalized });
    }
    throw error;
  }

  const snapshot = await readWorkbenchFileSnapshot({
    sessionId,
    projectId: context.project.projectId,
    projectRoot,
    relativePath: normalized,
    assertAllowed: (filePath) => assertExistingWorkbenchRealpathAllowed(deps, projectRoot, filePath, "workbench file"),
  });
  assertWorkbenchFileIsText(snapshot.content, normalized, "viewer");
  return snapshot;
}

async function walkWorkbenchTree(
  rootDir: string,
  currentDir: string,
  out: ChatSessionWorkbenchTreeEntry[],
  changedFiles: string[],
  maxItems: number,
): Promise<void> {
  if (out.length >= maxItems) {
    return;
  }
  const entries = await fs.readdir(currentDir, { withFileTypes: true });
  entries.sort((left, right) => {
    if (left.isDirectory() !== right.isDirectory()) {
      return left.isDirectory() ? -1 : 1;
    }
    return left.name.localeCompare(right.name);
  });
  const changedSet = new Set(changedFiles);
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules" || isWorkbenchLockPath(entry.name)) {
      continue;
    }
    const fullPath = path.join(currentDir, entry.name);
    const relativePath = path.relative(rootDir, fullPath).replaceAll("\\", "/");
    out.push({
      path: relativePath,
      name: entry.name,
      kind: entry.isDirectory() ? "directory" : "file",
      changed: entry.isDirectory()
        ? changedFiles.some((item) => item.startsWith(`${relativePath}/`))
        : changedSet.has(relativePath),
      depth: relativePath.split("/").length - 1,
    });
    if (out.length >= maxItems) {
      return;
    }
    if (entry.isDirectory()) {
      await walkWorkbenchTree(rootDir, fullPath, out, changedFiles, maxItems);
      if (out.length >= maxItems) {
        return;
      }
    }
  }
}

async function listChangedFiles(context: { worktreePath: string; repoScopePath: string }): Promise<string[]> {
  const { files } = await readWorkbenchStatus(workbenchGitScope(context));
  return files.map((file) => file.relativePath).filter((filePath) => !isWorkbenchLockPath(filePath));
}

/**
 * Workbench children run repository-controlled scripts, hooks and git-configured programs, so they get the
 * gateway environment minus credential-shaped keys. `sandbox.spawnEnvPassthrough` is the operator opt-out,
 * as for model-driven shell.exec. They also drop inherited repository locations, so git resolves the
 * workbench worktree from its working directory.
 */
function buildWorkbenchChildEnv(
  extraEnv: Readonly<Record<string, string>> = {},
  passthroughKeys: readonly string[] = [],
): Record<string, string> {
  return buildScrubbedSpawnEnv(process.env, { extraEnv, passthroughKeys, dropKeys: GIT_REPOSITORY_ENV_KEYS });
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...gitSafetyArgsSync(["-C", cwd], buildWorkbenchChildEnv()), ...args], {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
    env: buildWorkbenchChildEnv(),
  });
}

function runGitWithInput(cwd: string, args: string[], input: string): WorkbenchCommandExecutionResult {
  const stdout = createCappedOutputCapture(COMMAND_OUTPUT_CAPTURE_BYTES);
  const stderr = createCappedOutputCapture(COMMAND_OUTPUT_CAPTURE_BYTES);
  try {
    const output = execFileSync(
      "git",
      ["-C", cwd, ...gitSafetyArgsSync(["-C", cwd], buildWorkbenchChildEnv()), ...args],
      {
        input,
        windowsHide: true,
        maxBuffer: COMMAND_OUTPUT_CAPTURE_BYTES,
        env: buildWorkbenchChildEnv({ GIT_TERMINAL_PROMPT: "0" }),
      },
    );
    stdout.append(output);
    return {
      exitCode: 0,
      timedOut: false,
      stdoutPreview: stdout.preview(),
      stderrPreview: stderr.preview(),
      stdoutBytes: stdout.totalBytes,
      stderrBytes: stderr.totalBytes,
      stdoutTruncated: stdout.truncated,
      stderrTruncated: stderr.truncated,
    };
  } catch (error) {
    const execError = error as NodeJS.ErrnoException & {
      status?: number;
      stdout?: Buffer | string;
      stderr?: Buffer | string;
    };
    if (execError.stdout) {
      stdout.append(execError.stdout);
    }
    if (execError.stderr) {
      stderr.append(execError.stderr);
    }
    return {
      exitCode: typeof execError.status === "number" ? execError.status : 1,
      timedOut: false,
      spawnError: execError.message,
      stdoutPreview: stdout.preview(),
      stderrPreview: appendPreviewLine(stderr.preview(), execError.message),
      stdoutBytes: stdout.totalBytes,
      stderrBytes: stderr.totalBytes,
      stdoutTruncated: stdout.truncated,
      stderrTruncated: stderr.truncated,
    };
  }
}

function refuseGuardedPatchOnError(
  guarded: boolean,
  reason: ChatWorkbenchPatchRefusalReason,
  assertion: () => void,
): void {
  try {
    assertion();
  } catch (error) {
    if (!guarded) {
      throw error;
    }
    throw new ChatWorkbenchPatchRefusedError(reason, `Patch is outside the workbench scope: ${boundedDetail(error)}`);
  }
}

/** Guarded mode only: an error before the write starts (and not already typed) becomes `precondition_failed`. */
async function refuseGuardedPatchBeforeWrite<T>(
  guarded: boolean,
  hasWriteStarted: () => boolean,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (!guarded || hasWriteStarted() || error instanceof ChatWorkbenchPatchRefusedError) {
      throw error;
    }
    throw new ChatWorkbenchPatchRefusedError(
      "precondition_failed",
      `Workbench patch precondition failed before any file was written: ${boundedDetail(error)}`,
    );
  }
}

/**
 * Guarded mode on a sub-scoped project: every patch path must be repository-relative inside the project scope, so
 * the patch applies from the repository root without `--directory` rewriting.
 */
function assertGuardedPatchPathsRepoScoped(repoScopePath: string, patchPaths: string[]): void {
  const normalizedScope = repoScopePath.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "");
  if (normalizedScope === "." || !normalizedScope) {
    return;
  }
  const outside = patchPaths.find((patchPath) => !patchPath.startsWith(`${normalizedScope}/`));
  if (outside !== undefined) {
    throw new ValidationError({
      message: `Patch path ${outside.slice(0, 200)} is not inside the project scope ${normalizedScope}/.`,
    });
  }
}

function boundedDetail(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return detail.length > GUARDED_REFUSAL_DETAIL_MAX_CHARS
    ? `${detail.slice(0, GUARDED_REFUSAL_DETAIL_MAX_CHARS)}...`
    : detail;
}

/**
 * Must run inside the workbench write lock: re-captures HEAD and the worktree state with the same formula the
 * plan-time pin used, then runs `git apply --check`, refusing before any file is written.
 */
function assertGuardedWorkbenchPatchApplies(
  context: { worktreePath: string; repoScopePath: string },
  patch: string,
  expected: Pick<ChatSessionWorkbenchPatchApplyInput, "expectedWorktreeHead" | "expectedWorktreeStateHash">,
): void {
  let current: { headHash: string; stateHash: string };
  try {
    // The write lock this check runs under lives in the project root; leave it out of the status listing.
    const lockPath = path.posix.join(context.repoScopePath.replaceAll("\\", "/"), WORKBENCH_WRITE_LOCK);
    current = captureCodeModeGitWorktreeState(
      fsSync.realpathSync(context.worktreePath),
      CODE_MODE_GIT_CAPTURE_TIMEOUT_MS,
      { statusExcludePaths: [lockPath] },
    );
  } catch (error) {
    throw new ChatWorkbenchPatchRefusedError(
      "state_drift",
      `Workbench state could not be captured: ${boundedDetail(error)}`,
    );
  }
  if (current.headHash !== expected.expectedWorktreeHead) {
    throw new ChatWorkbenchPatchRefusedError("head_moved", "Workbench HEAD moved since the patch was pinned.");
  }
  if (!expected.expectedWorktreeStateHash || current.stateHash !== expected.expectedWorktreeStateHash) {
    throw new ChatWorkbenchPatchRefusedError("state_drift", "Workbench files changed since the patch was pinned.");
  }
  const check = applyPatchWithScope(context, patch, true, true);
  if (check.exitCode !== 0) {
    throw new ChatWorkbenchPatchRefusedError(
      "check_failed",
      boundedDetail(check.stderrPreview?.trim() || "git apply --check refused the patch."),
    );
  }
}

function applyPatchWithScope(
  context: { worktreePath: string; repoScopePath: string },
  patch: string,
  checkOnly: boolean,
  guarded = false,
): WorkbenchCommandExecutionResult {
  // Guarded mode never rewrites paths with --directory: its paths were already checked to be repository-relative.
  const usesRepoScopedPaths = guarded || patchUsesRepoScopedPaths(patch, context.repoScopePath);
  if (context.repoScopePath !== "." && !usesRepoScopedPaths) {
    const scopedArgs = ["apply", "--whitespace=nowarn", `--directory=${context.repoScopePath}`];
    if (checkOnly) {
      scopedArgs.push("--check");
    }
    scopedArgs.push("-");
    return runGitWithInput(context.worktreePath, scopedArgs, patch);
  }
  const args = ["apply", "--whitespace=nowarn"];
  if (checkOnly) {
    args.push("--check");
  }
  args.push("-");
  const direct = runGitWithInput(context.worktreePath, args, patch);
  return direct;
}

function patchUsesRepoScopedPaths(patch: string, repoScopePath: string): boolean {
  const normalizedScope = repoScopePath.replaceAll("\\", "/").replace(/\/$/, "");
  if (normalizedScope === ".") {
    return true;
  }
  return extractPatchPaths(patch).some(
    (patchPath) => patchPath === normalizedScope || patchPath.startsWith(`${normalizedScope}/`),
  );
}

interface WorkbenchCommandExecutionOptions {
  cwd: string;
  timeoutMs: number;
  spawnEnvPassthrough: readonly string[];
}

interface WorkbenchCommandExecutionResult {
  exitCode?: number;
  timedOut: boolean;
  spawnError?: string;
  stdoutPreview?: string;
  stderrPreview?: string;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

async function executeWorkbenchCommand(
  command: string,
  args: string[],
  options: WorkbenchCommandExecutionOptions,
): Promise<WorkbenchCommandExecutionResult> {
  let executable: ReturnType<typeof resolveExecutableCommand>;
  try {
    if (/^git(?:\.exe)?$/i.test(command)) {
      const env = buildWorkbenchChildEnv({ GIT_TERMINAL_PROMPT: "0" }, options.spawnEnvPassthrough);
      args = [...(await gitSafetyArgs(["-C", options.cwd], env)), ...args];
    }
    executable = resolveExecutableCommand(command, args);
  } catch (error) {
    // Arguments the Windows package-manager wrapper refuses (a line break or a
    // double quote) fail the run with the reason, like a spawn error, so the
    // started run is still completed.
    return {
      timedOut: false,
      spawnError: error instanceof Error ? error.message : String(error),
      stdoutBytes: 0,
      stderrBytes: 0,
      stdoutTruncated: false,
      stderrTruncated: false,
    };
  }
  const stdout = createCappedOutputCapture(COMMAND_OUTPUT_CAPTURE_BYTES);
  const stderr = createCappedOutputCapture(COMMAND_OUTPUT_CAPTURE_BYTES);
  return await new Promise<WorkbenchCommandExecutionResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let spawnError: string | undefined;
    let forcedSettleHandle: NodeJS.Timeout | undefined;
    const child = spawn(executable.file, executable.args, {
      cwd: options.cwd,
      env: buildWorkbenchChildEnv({ CI: process.env.CI ?? "1", GIT_TERMINAL_PROMPT: "0" }, options.spawnEnvPassthrough),
      windowsHide: true,
      windowsVerbatimArguments: executable.windowsVerbatimArguments,
      shell: false,
    });

    const settle = (exitCode?: number): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      if (forcedSettleHandle) {
        clearTimeout(forcedSettleHandle);
      }
      resolve({
        exitCode,
        timedOut,
        spawnError,
        stdoutPreview: stdout.preview(),
        stderrPreview: stderr.preview(),
        stdoutBytes: stdout.totalBytes,
        stderrBytes: stderr.totalBytes,
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
      });
    };

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      child.kill();
      forcedSettleHandle = setTimeout(() => settle(undefined), 1_500);
    }, options.timeoutMs);

    child.stdout?.on("data", (chunk: Buffer | string) => stdout.append(chunk));
    child.stderr?.on("data", (chunk: Buffer | string) => stderr.append(chunk));
    child.once("error", (error) => {
      spawnError = error instanceof Error ? error.message : String(error);
      settle(undefined);
    });
    child.once("close", (code) => {
      settle(typeof code === "number" ? code : undefined);
    });
  });
}

function createCappedOutputCapture(maxBytes: number): {
  append(chunk: Buffer | string): void;
  preview(): string | undefined;
  readonly totalBytes: number;
  readonly truncated: boolean;
} {
  const chunks: Buffer[] = [];
  let capturedBytes = 0;
  let totalBytes = 0;
  return {
    append(chunk: Buffer | string): void {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buffer.length;
      const remaining = maxBytes - capturedBytes;
      if (remaining <= 0) {
        return;
      }
      const next = buffer.length > remaining ? buffer.subarray(0, remaining) : buffer;
      chunks.push(next);
      capturedBytes += next.length;
    },
    preview(): string | undefined {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text && totalBytes === 0) {
        return undefined;
      }
      const outputWasTruncated = totalBytes > capturedBytes || text.length > COMMAND_OUTPUT_PREVIEW_CHARS;
      const body = text.length > COMMAND_OUTPUT_PREVIEW_CHARS ? text.slice(0, COMMAND_OUTPUT_PREVIEW_CHARS) : text;
      return outputWasTruncated ? appendPreviewLine(body, "...[truncated]") : body;
    },
    get totalBytes(): number {
      return totalBytes;
    },
    get truncated(): boolean {
      return totalBytes > capturedBytes;
    },
  };
}

function appendPreviewLine(value: string | undefined, line: string): string {
  const trimmed = value?.trimEnd();
  return trimmed ? `${trimmed}\n${line}` : line;
}

function readGitFileAtHead(cwd: string, repoScopedFilePath: string): string | null {
  try {
    return runGit(cwd, ["show", `HEAD:${repoScopedFilePath}`]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("exists on disk, but not in 'HEAD'") || message.includes("does not exist in 'HEAD'")) {
      return null;
    }
    throw error;
  }
}

function serializeWorkbenchPath(deps: ChatWorkbenchDependencies, fullPath: string): string {
  return serializePathWithinRoot(deps.config.rootDir, fullPath);
}

function deserializeWorkbenchPath(deps: ChatWorkbenchDependencies, storedPath: string): string {
  if (storedPath === "[outside-root]") {
    throw new ValidationError({ message: "Workbench path points outside the repository root." });
  }
  const normalized = storedPath.replace(/^\.\//, "");
  return path.resolve(deps.config.rootDir, normalized);
}

function normalizeWorkbenchRelativePath(inputPath: string): string {
  const normalized = path.normalize(inputPath).replaceAll("\\", "/");
  if (
    !normalized ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.endsWith("/..") ||
    normalized.includes("/../")
  ) {
    throw new ValidationError({ message: `Invalid relative path: ${inputPath}` });
  }
  if (path.isAbsolute(normalized)) {
    throw new ValidationError({ message: `Absolute paths are not allowed: ${inputPath}` });
  }
  return normalized;
}

function operationRequiresTargetPath(operation: ChatSessionWorkbenchFileOperationKind): boolean {
  return operation === "rename" || operation === "move" || operation === "duplicate";
}

function assertWorkbenchFileOperationPathAllowed(normalized: string): void {
  const pathSegments = normalized.split("/").map((segment) => segment.toLowerCase().replace(/[. ]+$/, ""));
  if (
    normalized.includes(":") ||
    pathSegments.some((segment) => /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/u.test(segment))
  ) {
    throw new ValidationError({
      message: "Workbench actions cannot use Windows device names or alternate data streams.",
    });
  }
  if (pathSegments.includes(".git")) {
    throw new ValidationError({ message: "Workbench file actions cannot mutate Git metadata." });
  }
  if (pathSegments.includes("node_modules")) {
    throw new ValidationError({ message: "Workbench file actions cannot mutate node_modules." });
  }
  if (isWorkbenchLockPath(normalized)) {
    throw new ValidationError({ message: "Workbench actions cannot access the project write lock." });
  }
}

function isWorkbenchLockPath(filePath: string): boolean {
  return filePath
    .replaceAll("\\", "/")
    .split("/")
    .some((segment) => segment.toLowerCase().replace(/[. ]+$/, "") === WORKBENCH_WRITE_LOCK);
}

async function assertWorkbenchOperationParentAllowed(
  deps: ChatWorkbenchDependencies,
  projectRoot: string,
  parentPath: string,
): Promise<void> {
  assertPathInsideRoot(parentPath, projectRoot, "workbench file action parent");
  assertExistingWorkbenchRealpathAllowed(deps, projectRoot, parentPath, "workbench file action parent");
  assertWritePathInJail(parentPath, deps.config.toolPolicy.sandbox.writeJailRoots);
  const parentStat = await fs.stat(parentPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (!parentStat?.isDirectory()) {
    throw new ValidationError({ message: "Workbench file action parent directory does not exist." });
  }
}

async function assertWorkbenchSourceAvailable(
  deps: ChatWorkbenchDependencies,
  projectRoot: string,
  sourcePath: string,
  normalized: string,
): Promise<fsSync.Stats> {
  assertExistingWorkbenchRealpathAllowed(deps, projectRoot, sourcePath, "workbench file action source");
  const sourceStat = await fs.stat(sourcePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      throw new NotFoundError({ entity: "Workbench file action path", id: normalized });
    }
    throw error;
  });
  return sourceStat;
}

async function assertWorkbenchTargetAvailable(targetPath: string, normalized: string): Promise<void> {
  const existing = await fs.lstat(targetPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (existing) {
    throw new ValidationError({ message: `Workbench file action target already exists: ${normalized}` });
  }
}

function assertExistingWorkbenchRealpathAllowed(
  deps: ChatWorkbenchDependencies,
  projectRoot: string,
  targetPath: string,
  label: string,
): void {
  assertExistingPathRealpathAllowed(
    targetPath,
    deps.config.toolPolicy.sandbox.writeJailRoots,
    deps.config.toolPolicy.sandbox.readOnlyRoots,
  );
  assertPathInsideRoot(fsSync.realpathSync(path.resolve(targetPath)), projectRoot, label);
}

function assertWorkbenchDirectoryMoveSafe(sourcePath: string, destinationPath: string): void {
  const relative = path.relative(sourcePath, destinationPath);
  if (!relative || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
    throw new ValidationError({ message: "Workbench folders cannot be moved into themselves." });
  }
}

function deriveActiveFilePathAfterMove(
  currentActiveFilePath: string | undefined,
  sourcePath: string,
  destinationPath: string,
  sourceIsDirectory: boolean,
): string {
  if (!currentActiveFilePath) {
    return sourceIsDirectory ? "" : destinationPath;
  }
  if (currentActiveFilePath === sourcePath) {
    return destinationPath;
  }
  if (sourceIsDirectory && currentActiveFilePath.startsWith(`${sourcePath}/`)) {
    return `${destinationPath}/${currentActiveFilePath.slice(sourcePath.length + 1)}`;
  }
  return currentActiveFilePath;
}

function deriveActiveFilePathAfterDelete(currentActiveFilePath: string | undefined, deletedPath: string): string {
  if (
    !currentActiveFilePath ||
    currentActiveFilePath === deletedPath ||
    currentActiveFilePath.startsWith(`${deletedPath}/`)
  ) {
    return "";
  }
  return currentActiveFilePath;
}

function formatWorkbenchOperationName(operation: ChatSessionWorkbenchFileOperationKind): string {
  return operation.replace("_", " ");
}

function assertNeverWorkbenchFileOperation(operation: never): never {
  throw new ValidationError({ message: `Unsupported workbench file operation: ${operation}` });
}

function normalizeWorkbenchCommand(inputCommand: string): string {
  const command = inputCommand.trim();
  if (!command) {
    throw new ValidationError({ message: "Workbench command is required." });
  }
  if (command.length > 128) {
    throw new ValidationError({ message: "Workbench command is too long." });
  }
  if (/[\0\r\n]/.test(command)) {
    throw new ValidationError({ message: "Workbench command contains invalid control characters." });
  }
  if (command.includes("/") || command.includes("\\") || command === "." || command === "..") {
    throw new ValidationError({ message: "Workbench command must be an executable name, not a path." });
  }
  return command;
}

function normalizeWorkbenchCommandArgs(inputArgs: string[]): string[] {
  if (inputArgs.length > MAX_COMMAND_ARGS) {
    throw new ValidationError({ message: `Workbench command cannot exceed ${MAX_COMMAND_ARGS} arguments.` });
  }
  return inputArgs.map((arg) => {
    if (typeof arg !== "string") {
      throw new ValidationError({ message: "Workbench command arguments must be strings." });
    }
    if (arg.includes("\0")) {
      throw new ValidationError({ message: "Workbench command argument contains an invalid null byte." });
    }
    if (Buffer.byteLength(arg, "utf8") > MAX_COMMAND_ARG_BYTES) {
      throw new ValidationError({
        message: `Workbench command arguments cannot exceed ${MAX_COMMAND_ARG_BYTES} bytes.`,
      });
    }
    return arg;
  });
}

function assertWorkbenchCommandAllowed(command: string, args: string[]): void {
  const commandName = normalizeExecutableName(command);
  if (PACKAGE_MANAGER_COMMANDS.has(commandName)) {
    const scriptName = extractPackageManagerScript(commandName, args);
    if (scriptName && VALIDATION_SCRIPT_PATTERN.test(scriptName)) {
      return;
    }
  }
  if (commandName === "git" && isAllowedGitValidationCommand(args)) {
    return;
  }
  throw new ValidationError({
    message:
      "Workbench command rejected. Only validation package scripts such as test, typecheck, lint, build, check, verify, coverage, and git diff --check are allowed.",
  });
}

function normalizeExecutableName(command: string): string {
  return command.toLowerCase().replace(/\.(cmd|exe)$/, "");
}

function extractPackageManagerScript(commandName: string, args: string[]): string | undefined {
  const commandArgs = stripPackageManagerFlags(args);
  if (commandArgs.length === 0) {
    return undefined;
  }
  if (commandName === "npm") {
    return commandArgs[0] === "run" || commandArgs[0] === "run-script" ? commandArgs[1] : undefined;
  }
  if (commandName === "bun") {
    return commandArgs[0] === "run" ? commandArgs[1] : undefined;
  }
  if (commandArgs[0] === "run") {
    return commandArgs[1];
  }
  return commandArgs[0]?.startsWith("-") ? undefined : commandArgs[0];
}

function stripPackageManagerFlags(args: string[]): string[] {
  let index = 0;
  while (args[index] === "--silent" || args[index] === "--if-present") {
    index += 1;
  }
  return args.slice(index);
}

function isAllowedGitValidationCommand(args: string[]): boolean {
  return args.length === 2 && args[0] === "diff" && args[1] === "--check";
}

function normalizeWorkbenchCommandTimeout(inputTimeoutMs?: number): number {
  if (inputTimeoutMs === undefined) {
    return DEFAULT_COMMAND_TIMEOUT_MS;
  }
  if (!Number.isFinite(inputTimeoutMs) || inputTimeoutMs <= 0) {
    throw new ValidationError({ message: "Workbench command timeout must be a positive number." });
  }
  return Math.min(Math.floor(inputTimeoutMs), MAX_COMMAND_TIMEOUT_MS);
}

function normalizeWorkbenchPatch(inputPatch: string): string {
  if (typeof inputPatch !== "string" || !inputPatch.trim()) {
    throw new ValidationError({ message: "Patch content is required." });
  }
  if (inputPatch.includes("\0")) {
    throw new ValidationError({ message: "Patch content contains an invalid null byte." });
  }
  if (Buffer.byteLength(inputPatch, "utf8") > CODE_MODE_WORKBENCH_PATCH_MAX_BYTES) {
    throw new ValidationError({ message: "Patch content exceeds the 4 MB workbench limit." });
  }
  return inputPatch;
}

function extractPatchPaths(patch: string): string[] {
  const paths = new Set<string>();
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      const [, rawLeft, rawRight] = /^diff --git\s+a\/(.+?)\s+b\/(.+)$/.exec(line) ?? [];
      addPatchPath(paths, rawLeft);
      addPatchPath(paths, rawRight);
      continue;
    }
    if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      const raw = line.slice(4).trim();
      if (raw !== "/dev/null") {
        addPatchPath(paths, raw.replace(/^[ab]\//, ""));
      }
    }
  }
  if (paths.size === 0) {
    throw new ValidationError({ message: "Patch does not contain any file paths." });
  }
  return [...paths];
}

function addPatchPath(paths: Set<string>, rawPath?: string): void {
  if (!rawPath) {
    return;
  }
  const cleaned = rawPath.trim().replaceAll("\\", "/");
  if (!cleaned || cleaned === "/dev/null") {
    return;
  }
  paths.add(cleaned);
}

function assertPatchPathsInWorkbenchScope(
  context: { projectRoot: string; repoScopePath: string },
  patchPaths: string[],
): void {
  const normalizedScope = context.repoScopePath.replaceAll("\\", "/").replace(/\/$/, "");
  const usesRepoScopedPaths =
    normalizedScope !== "." &&
    patchPaths.some((patchPath) => patchPath === normalizedScope || patchPath.startsWith(`${normalizedScope}/`));
  for (const patchPath of patchPaths) {
    const normalized = normalizeWorkbenchRelativePath(patchPath);
    if (
      usesRepoScopedPaths &&
      normalizedScope !== "." &&
      normalized !== normalizedScope &&
      !normalized.startsWith(`${normalizedScope}/`)
    ) {
      throw new ValidationError({
        message: `Patch mixes project-relative and repository-relative paths outside ${normalizedScope}.`,
      });
    }
    const projectRelativePath =
      normalizedScope === "."
        ? normalized
        : normalized === normalizedScope
          ? "."
          : normalized.startsWith(`${normalizedScope}/`)
            ? normalized.slice(normalizedScope.length + 1)
            : normalized;
    const targetPath = path.resolve(context.projectRoot, projectRelativePath);
    assertWorkbenchFileOperationPathAllowed(projectRelativePath);
    assertPathInsideRoot(targetPath, context.projectRoot, "workbench patch file");
  }
}

function toRepoScopedFilePath(repoScopePath: string, relativePath: string): string {
  const normalizedScope = repoScopePath.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "");
  const normalizedRelativePath = normalizeWorkbenchRelativePath(relativePath);
  return path.posix.join(normalizedScope, normalizedRelativePath);
}

function fromRepoScopedFilePath(repoScopePath: string, repoScopedPath: string): string {
  const normalizedScope = repoScopePath.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "");
  const normalizedPath = repoScopedPath.replaceAll("\\", "/");
  if (normalizedScope === "." || !normalizedScope) {
    return normalizeWorkbenchRelativePath(normalizedPath);
  }
  if (!normalizedPath.startsWith(`${normalizedScope}/`)) {
    throw new ValidationError({ message: `Git path is outside the workbench project scope: ${repoScopedPath}` });
  }
  return normalizeWorkbenchRelativePath(normalizedPath.slice(normalizedScope.length + 1));
}

function assertWorkbenchMutationScope(
  deps: ChatWorkbenchDependencies,
  context: { projectRoot: string; worktreePath: string },
): void {
  assertWorkbenchWritableProjectScope(deps, context.projectRoot);
  assertWritePathInJail(context.worktreePath, deps.config.toolPolicy.sandbox.writeJailRoots);
}

function assertWorkbenchWritableProjectScope(deps: ChatWorkbenchDependencies, projectRoot: string): void {
  const { writeJailRoots, readOnlyRoots } = deps.config.toolPolicy.sandbox;
  assertExistingPathRealpathAllowed(projectRoot, writeJailRoots, readOnlyRoots);
  assertWritePathInJail(projectRoot, writeJailRoots);
}

function assertPathInsideRoot(targetPath: string, rootDir: string, label: string): void {
  if (!isPathInsideAnyRootVariant(targetPath, rootDir)) {
    throw new ValidationError({ message: `${label} is outside the project root.` });
  }
}

function isPathInsideAnyRootVariant(targetPath: string, rootDir: string): boolean {
  const resolvedTarget = path.resolve(targetPath);
  return rootVariantsForComparison(rootDir).some((rootVariant) => {
    const relative = path.relative(rootVariant, resolvedTarget);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  });
}

function rootVariantsForComparison(rootDir: string): string[] {
  const resolvedRoot = path.resolve(rootDir);
  try {
    const realRoot = fsSync.realpathSync(resolvedRoot);
    return realRoot === resolvedRoot ? [resolvedRoot] : [resolvedRoot, realRoot];
  } catch {
    return [resolvedRoot];
  }
}

function toRepoScopedProjectPath(workspaceDir: string, projectWorkspacePath: string): string {
  const normalizedWorkspaceDir = workspaceDir.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "");
  const normalizedProjectPath = projectWorkspacePath.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
  return path.posix.join(normalizedWorkspaceDir, normalizedProjectPath);
}

function isStandaloneProjectRepoRoot(workspaceRoot: string, projectRoot: string): boolean {
  const relative = path.relative(workspaceRoot, projectRoot);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return false;
  }
  return fsSync.existsSync(path.join(projectRoot, ".git"));
}

export function resolveWorkbenchPathStatus(worktreePath?: string): ChatSessionWorkbenchRecord["worktreeStatus"] {
  if (!worktreePath) {
    return "uninitialized";
  }
  if (!fsSync.existsSync(worktreePath)) {
    return "missing";
  }
  return isWorkbenchPathUsable(worktreePath) ? "ready" : "blocked";
}

function isWorkbenchPathUsable(worktreePath: string): boolean {
  const gitPointerPath = path.join(worktreePath, ".git");
  return fsSync.existsSync(gitPointerPath);
}

function guessLanguage(filePath: string): string {
  return path.extname(filePath).replace(/^\./, "") || "text";
}

function guessContentType(filePath: string): string {
  const extension = path.extname(filePath).toLowerCase();
  switch (extension) {
    case ".ts":
    case ".tsx":
      return "text/typescript";
    case ".js":
    case ".jsx":
      return "text/javascript";
    case ".json":
      return "application/json";
    case ".md":
      return "text/markdown";
    case ".css":
      return "text/css";
    case ".html":
      return "text/html";
    default:
      return "text/plain";
  }
}

function assertWorkbenchFileIsText(fileBuffer: Buffer, relativePath: string, surface: "viewer" | "editor"): void {
  const sample = fileBuffer.subarray(0, Math.min(fileBuffer.length, 8192));
  if (sample.includes(0)) {
    throw new ValidationError({
      message: `File is not a text file and cannot be opened in the workbench ${surface}: ${relativePath}`,
    });
  }
}
