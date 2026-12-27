import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  GIT_REPOSITORY_ENV_KEYS,
  SemanticValidationError,
  buildScrubbedSpawnEnv,
  type ProjectChangesState,
  type ReviewOmissionReason,
} from "@goatcitadel/contracts";
import { gitSafetyArgs } from "@goatcitadel/orchestration";
import {
  assertExistingPathRealpathAllowed,
  isWithinAnyRoot,
  resolvePathViaExistingAncestor,
} from "@goatcitadel/policy-engine";
import { isSensitiveFileName } from "./sensitive-file-names.js";
import { readWorkbenchStatus } from "./workbench-change-review.js";
import { readWorkbenchFileSnapshot } from "./workbench-file-revisions.js";

// A project's folder is not trusted. Nothing here runs a command that its repository defines, follows a link out of the
// folder, or reads a repository that starts above the folders GoatCitadel may use. The person's own Git settings do
// apply, so ignored files, line endings and trusted folders are what `git status` shows them.

const run = promisify(execFile);
const GIT_TIMEOUT_MS = 15_000;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
/** A longer list is installed or generated files that Git should ignore, not work to review. */
const MAX_CHANGED_FILES = 2_000;
const READS_AT_ONCE = 6;

export interface ProjectFolder {
  /** Resolved from the saved project, never from a request. Undefined when the project has none. */
  folder: string | undefined;
  allowedRoots: readonly string[];
}

export interface ChangedProjectFile {
  /** Below the project's folder, with forward slashes. */
  path: string;
  /** Below the repository's own folder, as Git names it. */
  repoPath: string;
  untracked: boolean;
  /** Set when the name or kind alone rules out reading it. */
  omitted?: ReviewOmissionReason;
}

interface ReadableChanges {
  state: "ready";
  headSha: string;
  files: ChangedProjectFile[];
  folder: string;
  repositoryFolder: string;
}

export type ProjectChanges = ReadableChanges | { state: Exclude<ProjectChangesState, "ready"> };

export type ChangeReading =
  | { file: ChangedProjectFile; patch: string; deleted: boolean; omitted?: undefined }
  | { file: ChangedProjectFile; omitted: ReviewOmissionReason };

/** What changed in a project's folder since the last commit. Lists names only; `readChangedFiles` reads the content. */
export async function readProjectChanges({ folder, allowedRoots }: ProjectFolder): Promise<ProjectChanges> {
  const roots = [...allowedRoots];
  if (!folder) return { state: "no_folder" };
  const projectFolder = resolvePathViaExistingAncestor(folder).resolved;
  if (!isWithinAnyRoot(projectFolder, roots)) return { state: "outside" };
  if (!(await statOrUndefined(projectFolder))?.isDirectory()) return { state: "missing" };

  const located = await locateRepository(projectFolder);
  if (!located) return { state: "not_git" };
  const { repositoryFolder, gitFolders } = located;
  // A repository can name another folder as its files (core.worktree) or keep its data elsewhere (a .git file).
  if (!isWithinAnyRoot(projectFolder, [repositoryFolder])) return { state: "outside" };
  if (!isWithinAnyRoot(repositoryFolder, roots)) return { state: "not_git" };
  if (!gitFolders.every((location) => isWithinAnyRoot(location, roots))) return { state: "outside" };

  const prefix = path.relative(repositoryFolder, projectFolder).replaceAll("\\", "/");
  const status = await readStatus(repositoryFolder, prefix);
  if (!status) return { state: "too_many" };
  const headSha = status.records.find((record) => record.startsWith("# branch.oid "))?.slice("# branch.oid ".length);
  if (!headSha || headSha === "(initial)") return { state: "no_commit" };
  if (status.files.length > MAX_CHANGED_FILES) return { state: "too_many" };
  if (status.files.length > 0) {
    // Git lists a file twice when only its index entry was removed. The later, untracked entry is the file as it is now.
    const files = [...new Map(status.files.map((file) => [file.relativePath, file])).values()].map((file) => ({
      path: file.relativePath,
      repoPath: file.repoPath,
      untracked: file.untracked,
      omitted: omissionByName(file),
    }));
    return { state: "ready", headSha, files, folder: projectFolder, repositoryFolder };
  }
  // The repository around it ignores the folder, so an empty list says nothing about the files in it.
  if (prefix && !(await isCommitted(repositoryFolder, `${headSha}:${prefix}`))) return { state: "not_git" };
  return { state: "unchanged" };
}

/** Reads each changed file as the hunks of a Git patch, or says why it can't be read. */
export async function* readChangedFiles(changes: ReadableChanges): AsyncGenerator<ChangeReading> {
  const guards = await gitSafetyArgs(["-C", changes.repositoryFolder], gitEnvironment()).catch((error: unknown) => {
    throw describeGitFailure(error);
  });
  for (let start = 0; start < changes.files.length; start += READS_AT_ONCE) {
    const batch = changes.files.slice(start, start + READS_AT_ONCE);
    yield* await Promise.all(batch.map((file) => readChangedFile(changes, guards, file)));
  }
}

/** Which of these files were saved, deleted or put back after a moment. It compares file times, not content. */
export async function readFilesSavedSince(
  { folder, allowedRoots }: ProjectFolder,
  { files, deletedFiles, since }: { files: readonly string[]; deletedFiles: readonly string[]; since: string },
): Promise<string[]> {
  if (!folder) return [];
  const projectFolder = resolvePathViaExistingAncestor(folder).resolved;
  if (!isWithinAnyRoot(projectFolder, [...allowedRoots])) return [];
  // The files of a folder that is away, as on a drive that is not connected, were not deleted.
  if (!(await statOrUndefined(projectFolder))?.isDirectory()) return [];
  const saved = await Promise.all(
    files.map(async (file) => {
      const stat = await statOrUndefined(path.join(projectFolder, file)).catch(() => "unknown" as const);
      if (stat === "unknown") return false;
      return stat ? deletedFiles.includes(file) || stat.mtimeMs > Date.parse(since) : !deletedFiles.includes(file);
    }),
  );
  return files.filter((_file, index) => saved[index]);
}

async function readChangedFile(
  changes: ReadableChanges,
  guards: string[],
  file: ChangedProjectFile,
): Promise<ChangeReading> {
  if (file.omitted) return { file, omitted: file.omitted };
  try {
    const target = path.join(changes.folder, file.path);
    const stat = await statOrUndefined(target);
    if (stat && !(stat.isFile() && isWithinAnyRoot(await fs.realpath(target), [changes.folder]))) {
      return { file, omitted: "not_a_file" };
    }
    if (file.untracked && stat && stat.size > MAX_FILE_BYTES) return { file, omitted: "too_large" };
    const bytes = file.untracked
      ? await readNewFile(changes.folder, file.path)
      : await readTrackedPatch(changes, guards, file.repoPath);
    if (bytes.includes(0) || !isUtf8(bytes)) return { file, omitted: "binary" };
    // When a file took the place of a folder, its name also selects the folder's files, whatever they are called.
    if (!file.untracked && filesIn(bytes.toString("utf8")) > 1) return { file, omitted: "unreadable" };
    const patch = file.untracked ? patchOfNewFile(bytes.toString("utf8")) : hunksOf(bytes.toString("utf8"));
    return patch === undefined ? { file, omitted: "binary" } : { file, patch, deleted: !stat };
  } catch (error) {
    return { file, omitted: isOutputOverflow(error) ? "too_large" : "unreadable" };
  }
}

async function readNewFile(projectRoot: string, relativePath: string): Promise<Buffer> {
  const { content } = await readWorkbenchFileSnapshot(
    {
      sessionId: "",
      projectId: "",
      projectRoot,
      relativePath,
      assertAllowed: (target) => assertExistingPathRealpathAllowed(target, [projectRoot], []),
    },
    MAX_FILE_BYTES,
  );
  return content;
}

function patchOfNewFile(text: string): string {
  if (!text) return "";
  const lines = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
  return `@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}\n`).join("")}`;
}

async function readTrackedPatch(changes: ReadableChanges, guards: string[], repoPath: string): Promise<Buffer> {
  const { stdout } = await run(
    "git",
    [
      "-C",
      changes.repositoryFolder,
      ...guards,
      "--no-optional-locks",
      "--literal-pathspecs",
      "diff",
      "--patch",
      "--unified=10",
      "--no-renames",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--no-relative",
      "--submodule=short",
      "--ignore-submodules=dirty",
      changes.headSha,
      "--",
      repoPath,
    ],
    { ...gitOptions(), encoding: "buffer", maxBuffer: MAX_FILE_BYTES },
  );
  return stdout;
}

function filesIn(patch: string): number {
  return patch.match(/(?:^|\n)diff --git /gu)?.length ?? 0;
}

/** The patch without Git's file header. Undefined when Git shows no text for the file. */
function hunksOf(patch: string): string | undefined {
  const start = patch.search(/^@@ /mu);
  if (start >= 0) return patch.slice(start);
  return /^Binary files .* differ$/mu.test(patch) ? undefined : "";
}

function omissionByName(file: {
  relativePath: string;
  unmerged: boolean;
  unsupported: boolean;
}): ReviewOmissionReason | undefined {
  if (file.unmerged) return "conflict";
  // Git ends the name of a folder that is a repository of its own with a slash.
  if (file.unsupported || file.relativePath.endsWith("/")) return "not_a_file";
  return isSensitiveFileName(file.relativePath) ? "sensitive" : undefined;
}

async function locateRepository(
  folder: string,
): Promise<{ repositoryFolder: string; gitFolders: string[] } | undefined> {
  const locations = ["--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"];
  const answer = await run("git", ["-C", folder, "rev-parse", ...locations], gitOptions()).catch((error: unknown) => {
    if (/not a git repository|must be run in a work tree/iu.test(errorOutput(error))) return undefined;
    throw describeGitFailure(error);
  });
  if (!answer) return undefined;
  const [repositoryFolder, ...gitFolders] = await Promise.all(
    answer.stdout
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((location) => fs.realpath(location)),
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw describeGitFailure(error);
    // An older Git prints --path-format back as if it were a folder.
    throw new SemanticValidationError(
      "Git named a folder that isn't there. Update Git to 2.31 or later, or check the repository's core.worktree setting, then try again.",
    );
  });
  return repositoryFolder && gitFolders.length === 2 ? { repositoryFolder, gitFolders } : undefined;
}

/** Undefined when the list itself is longer than Git may print here. */
async function readStatus(worktreePath: string, prefix: string) {
  try {
    return await readWorkbenchStatus({
      worktreePath,
      repoScopePath: prefix || ".",
      env: gitEnvironment(),
      relativePath: (repoPath) => (prefix ? repoPath.slice(prefix.length + 1) : repoPath),
      ignoreSubmodules: "dirty",
    });
  } catch (error) {
    const cause = error instanceof Error ? error.cause : undefined;
    if (isOutputOverflow(cause)) return undefined;
    throw cause ? describeGitFailure(cause) : error;
  }
}

async function isCommitted(repositoryFolder: string, object: string): Promise<boolean> {
  return await run("git", ["-C", repositoryFolder, "rev-parse", "--verify", "--quiet", object], gitOptions()).then(
    () => true,
    () => false,
  );
}

/** No `cwd`: Windows looks for git.exe in the folder it starts a program in, and a project's folder can hold one. */
function gitOptions() {
  return { env: gitEnvironment(), windowsHide: true, timeout: GIT_TIMEOUT_MS };
}

function gitEnvironment(): Record<string, string> {
  return buildScrubbedSpawnEnv(process.env, {
    dropKeys: GIT_REPOSITORY_ENV_KEYS,
    // A missing object is never fetched: the repository chooses the transport, and a transport can be a command.
    extraEnv: { GIT_ALLOW_PROTOCOL: "none", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
}

async function statOrUndefined(target: string): Promise<Stats | undefined> {
  return await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
}

function isOutputOverflow(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
}

function errorOutput(error: unknown): string {
  return String((error as { stderr?: unknown } | undefined)?.stderr ?? "");
}

/**
 * Fixed text, because Git's own names absolute paths on the computer that runs GoatCitadel. None is a 5xx error: Mission
 * Control shows its own words for those, and these tell the person what to do.
 */
function describeGitFailure(error: unknown): SemanticValidationError {
  const failure = error as { code?: unknown; killed?: unknown };
  if (failure.code === "ENOENT") {
    return new SemanticValidationError(
      "GoatCitadel couldn't start Git. Install Git on the computer that runs GoatCitadel, then try again.",
    );
  }
  if (failure.killed) return new SemanticValidationError("Git took too long to read this folder. Try again.");
  if (/dubious ownership/iu.test(errorOutput(error))) {
    return new SemanticValidationError(
      "Git won't read this folder because another account owns it. Add it to Git's safe.directory setting, then try again.",
    );
  }
  return new SemanticValidationError("Git couldn't read this folder. Run git status in it to see why.");
}
