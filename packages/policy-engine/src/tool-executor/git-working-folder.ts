import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { redactSecretText, SECRET_ENV_KEY_PATTERN } from "@goatcitadel/contracts";

const execFileAsync = promisify(execFile);
const GIT_LOOKUP_TIMEOUT_MS = 10_000;
const INVALID_FOLDER_LABEL = "Invalid folder; this request will be refused";

export function isGitTool(toolName: string): boolean {
  return toolName.startsWith("git.");
}

/**
 * The absolute folder a git tool runs in: its `cwd`, or this process's folder when none is given. Undefined when `cwd`
 * is blank or not text; the executor refuses that request. The executor, the approval preview and the grant path check all read
 * the folder here, so none of them can name a different one.
 */
export function requestedGitFolder(args: Record<string, unknown> | undefined): string | undefined {
  const cwd = args?.cwd;
  if (cwd === undefined) return process.cwd();
  if (typeof cwd !== "string" || !cwd.trim()) return undefined;
  return path.resolve(cwd.trim());
}

/** The folder as an approval names it. */
export function gitFolderLabel(args: Record<string, unknown>): string {
  return requestedGitFolder(args) ?? INVALID_FOLDER_LABEL;
}

/**
 * A folder for an approval, with secrets hidden. Only secret-named variables count as secrets here: matching every
 * value would hide the folder itself behind the likes of TEMP or PWD, and the operator could not tell which it is.
 */
export function redactFolder(folder: string): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => SECRET_ENV_KEY_PATTERN.test(name)));
  return redactSecretText(folder, { env }).value;
}

/** The operator's review of a git request that changes a repository. Paths and names come from the model's arguments. */
export function gitApprovalPreview(
  toolName: string,
  args: Record<string, unknown>,
  redact: (value: string) => string,
): Record<string, unknown> {
  const folder = requestedGitFolder(args);
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const branch = text(args.branch);
  const message = text(args.message);
  const worktree = text(args.path);
  return {
    target: redactFolder(gitFolderLabel(args)),
    ...(toolName === "git.commit" && message
      ? {
          input: redact(message),
          summary: "Commit the changes currently staged in the repository that contains this folder.",
        }
      : {}),
    ...(["git.branch.create", "git.branch.switch", "git.worktree.create"].includes(toolName) && branch
      ? { branchTarget: redact(branch) }
      : {}),
    ...(toolName.startsWith("git.worktree.") && worktree
      ? { path: redactFolder(folder ? path.resolve(folder, worktree) : worktree) }
      : {}),
  };
}

/**
 * Git searches parent folders for a repository, and a checkout can keep its data elsewhere, so an allowed folder can
 * still belong to a repository outside the allowed roots. Every place the repository lives must pass the same check.
 */
export async function assertGitRepositoryAllowed(
  folder: string,
  env: Record<string, string>,
  assertAllowed: (location: string) => void | Promise<void>,
): Promise<void> {
  if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`cwd is not an existing folder: ${folder}`);
  }
  const { stdout } = await execFileAsync(
    "git",
    ["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"],
    { cwd: folder, env, windowsHide: true, timeout: GIT_LOOKUP_TIMEOUT_MS },
  );
  const locations = stdout.split(/\r?\n/u).filter(Boolean);
  if (locations.length !== 3) {
    throw new Error(`Could not confirm which repository contains ${folder}`);
  }
  for (const location of locations) {
    try {
      await assertAllowed(location);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`The repository that contains ${folder} is outside the allowed folders. ${reason}`, {
        cause: error,
      });
    }
  }
}

/**
 * Keeps git from running commands the repository itself defines: hooks, the file-system monitor, content filters, and
 * the transport it would use to fetch a missing object (GIT_ALLOW_PROTOCOL overrides the repository's own protocol
 * settings, and covers a git too old for GIT_NO_LAZY_FETCH). Tools that run without an approval need them, because the model chooses the folder. Mirrors `gitSafetyArgs`
 * in @goatcitadel/orchestration, which this package does not depend on.
 */
export async function gitCommandGuards(
  folder: string,
  env: Record<string, string>,
): Promise<{ options: string[]; env: Record<string, string> }> {
  const { stdout } = await execFileAsync("git", ["config", "--includes", "--null", "--name-only", "--list"], {
    cwd: folder,
    env,
    windowsHide: true,
    timeout: GIT_LOOKUP_TIMEOUT_MS,
  });
  const filters = new Set(
    stdout.split("\0").flatMap((key) => /^filter\.(.*)\.(?:clean|smudge|process|required)$/isu.exec(key)?.[1] ?? []),
  );
  const settings = ["core.hooksPath=/dev/null", "core.fsmonitor=false"];
  for (const filter of filters) {
    if (!/^[a-zA-Z0-9_.-]+$/u.test(filter)) throw new Error("Unsupported Git filter name");
    settings.push(...["process=", "clean=", "smudge=", "required=false"].map((option) => `filter.${filter}.${option}`));
  }
  return {
    options: settings.flatMap((setting) => ["-c", setting]),
    env: { ...env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "none" },
  };
}
