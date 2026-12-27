import { gitSafetyArgs } from "@goatcitadel/orchestration";
import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { ConflictError, ValidationError } from "@goatcitadel/contracts";
import { CODE_MODE_GIT_CAPTURE_TIMEOUT_MS, CODE_MODE_WORKBENCH_PATCH_MAX_BYTES } from "./code-mode-worktree-capture.js";
import { readWorkbenchFileSnapshot, WORKBENCH_WRITE_LOCK } from "./workbench-file-revisions.js";
import type { WorkbenchPathScope } from "./workbench-path-revisions.js";

const run = promisify(execFile);
export const MAX_REVIEW_BYTES = 32 * 1024 * 1024;
const MAX_REVIEW_FILES = 500;

interface ReviewScope extends WorkbenchPathScope {
  worktreePath: string;
  repoScopePath: string;
  env: NodeJS.ProcessEnv;
  relativePath(repoPath: string): string;
}

interface GitScope extends Pick<ReviewScope, "worktreePath" | "repoScopePath" | "env" | "relativePath"> {
  /** "dirty" keeps Git from starting itself inside each submodule, where that repository's own settings apply. */
  ignoreSubmodules?: "dirty";
}

interface ChangedFile {
  repoPath: string;
  relativePath: string;
  untracked: boolean;
  deleted: boolean;
  staged: boolean;
  unmerged: boolean;
  unsupported: boolean;
  fileRevision?: string;
}

export function workbenchRevertConflict(): ConflictError {
  return new ConflictError({
    code: "WRITE_CONFLICT",
    message: "The worktree changed. Refresh and review the changes before reverting.",
    details: { reason: "WORKBENCH_REVERT_REVISION_CONFLICT" },
  });
}

async function readGit(scope: GitScope, args: string[]) {
  try {
    const { stdout } = await run(
      "git",
      [
        ...(await gitSafetyArgs(["-C", scope.worktreePath], scope.env)),
        "--no-optional-locks",
        "--literal-pathspecs",
        "-c",
        "core.fsmonitor=false",
        ...args,
        "--",
        scope.repoScopePath,
      ],
      {
        cwd: scope.worktreePath,
        encoding: "buffer",
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        timeout: CODE_MODE_GIT_CAPTURE_TIMEOUT_MS,
        env: scope.env,
      },
    );
    return stdout;
  } catch (cause) {
    throw Object.assign(
      new ValidationError({
        message: "Git couldn't read the full worktree changes. Check the project and refresh.",
      }),
      { cause },
    );
  }
}

// Porcelain v2 includes HEAD and the index blob IDs. No rename pairs, quoting or directory collapsing.
export async function readWorkbenchStatus(scope: GitScope) {
  const rawStatus = await readGit(scope, [
    "status",
    "--porcelain=v2",
    "-z",
    "--branch",
    "--no-ahead-behind",
    "--no-renames",
    "--untracked-files=all",
    `--ignore-submodules=${scope.ignoreSubmodules ?? "none"}`,
  ]);
  if (!isUtf8(rawStatus))
    throw new ValidationError({ message: "A changed path can't be read as UTF-8. Review it in Git." });
  const status = rawStatus.toString("utf8");
  const files: ChangedFile[] = [];
  const records: string[] = [];
  for (const entry of status.split("\0")) {
    if (!entry) continue;
    if (entry.startsWith("# ")) {
      if (entry.startsWith("# branch.oid ")) records.push(entry);
      continue;
    }
    const untracked = entry.startsWith("? ");
    const unmerged = entry.startsWith("u ");
    const fields = entry.split(" ");
    const repoPath = untracked ? entry.slice(2) : fields.slice(unmerged ? 10 : 8).join(" ");
    if ((!untracked && !unmerged && fields[0] !== "1") || !repoPath || repoPath.includes("\\")) {
      throw new ValidationError({ message: "Git returned a change that can't be reviewed safely." });
    }
    const relativePath = scope.relativePath(repoPath);
    if (untracked && (relativePath === WORKBENCH_WRITE_LOCK || relativePath.startsWith(WORKBENCH_WRITE_LOCK + "/")))
      continue;
    const xy = fields[1] ?? "";
    records.push(entry);
    files.push({
      repoPath,
      relativePath,
      untracked,
      staged: !untracked && xy[0] !== ".",
      deleted: !untracked && xy.includes("D"),
      unmerged,
      // Even a deleted link has no ordinary file to inspect on disk. Check the Git modes as well.
      unsupported:
        !untracked &&
        (unmerged ||
          fields[2] !== "N..." ||
          xy.includes("T") ||
          fields.slice(3, 6).some((mode) => !["000000", "100644", "100755"].includes(mode))),
    });
  }
  return { files, records };
}

async function reviewFiles(scope: ReviewScope, files: ChangedFile[]) {
  if (
    files.length > MAX_REVIEW_FILES ||
    files.some((file) => file.unsupported) ||
    new Set(files.map((file) => file.relativePath)).size !== files.length
  ) {
    return "This set of changes can't be reverted safely here. Review it in Git.";
  }
  let remaining = MAX_REVIEW_BYTES;
  for (const file of files) {
    const target = path.resolve(scope.projectRoot, file.relativePath);
    const stat = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (file.deleted && !stat) continue;
    if (file.deleted || !stat?.isFile() || stat.nlink !== 1 || stat.size > remaining) {
      return "A file is missing, replaced, oversized, linked or non-regular. Review these changes in Git.";
    }
    const snapshot = await readWorkbenchFileSnapshot({ ...scope, relativePath: file.relativePath }, remaining);
    file.fileRevision = snapshot.revision;
    remaining -= snapshot.content.length;
  }
  return undefined;
}

/** The diff, its exact paths and its line counts come from one Git invocation. Never export a subset. */
export async function readWorkbenchChangeReview(scope: ReviewScope) {
  const { files, records } = await readWorkbenchStatus(scope);
  const raw = await readGit(scope, [
    "diff",
    "--numstat",
    "-z",
    "--patch",
    "--full-index",
    "--no-renames",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-relative",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--ignore-submodules=none",
  ]);
  const boundary = raw.indexOf("\0\0");
  const stats = boundary < 0 ? [] : raw.subarray(0, boundary).toString("utf8").split("\0");
  const patch = boundary < 0 ? Buffer.alloc(0) : raw.subarray(boundary + 2);
  const diff = patch.toString("utf8");
  const covered = new Set<string>();
  let additions = 0;
  let deletions = 0;
  let binary = !isUtf8(patch) || patch.includes(0);
  for (const record of stats) {
    const [added, removed, ...name] = record.split("\t");
    covered.add(name.join("\t"));
    if (added === "-" || removed === "-") binary = true;
    additions += Number(added) || 0;
    deletions += Number(removed) || 0;
  }

  const revertBlockedReason = await reviewFiles(scope, files).catch((error: unknown) => {
    if (error instanceof ConflictError) throw error;
    return "One or more changed files couldn't be checked safely. Refresh or review the changes in Git.";
  });
  const revision = revertBlockedReason
    ? undefined
    : createHash("sha256")
        .update(
          JSON.stringify([
            "workbench-revert-v1",
            scope.sessionId,
            scope.projectId,
            await fs.realpath(scope.projectRoot),
            records,
            files.map((file) => file.fileRevision),
          ]),
        )
        .update(raw)
        .digest("hex");

  let exportBlockedReason: string | undefined;
  if (files.some((file) => file.untracked || file.staged)) {
    exportBlockedReason = "A patch would leave out staged or untracked changes. Save a separate copy before reverting.";
  } else if (binary) {
    exportBlockedReason = "A text patch can't preserve these binary changes. Save them separately.";
  } else if (patch.length > CODE_MODE_WORKBENCH_PATCH_MAX_BYTES) {
    exportBlockedReason = "The patch exceeds the 4 MB limit. Save these changes separately.";
  } else if (!files.length || !diff.trim()) {
    exportBlockedReason = "There are no changes to export as a patch.";
  } else if (
    revertBlockedReason ||
    covered.size !== files.length ||
    files.some((file) => !covered.has(file.repoPath)) ||
    diff.match(/^diff --git /gm)?.length !== files.length
  ) {
    exportBlockedReason = "The patch can't preserve every changed file. Review the changes in Git.";
  }

  return {
    files,
    diff: {
      revision,
      revertBlockedReason,
      exportBlockedReason,
      changedFiles: files.map((file) => file.relativePath),
      summary: { changedFiles: files.length, additions, deletions },
      diff,
    },
  };
}
