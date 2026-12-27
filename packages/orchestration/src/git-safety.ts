import { execFile, execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** How to start Git in a project's folder without running a command that the project's own settings name. */
export interface GitSafety {
  /** The arguments for one of the checked commands. Git's own options may stand in front of its name. */
  args(command: readonly string[]): string[];
  env: NodeJS.ProcessEnv;
}

const LIST_SETTINGS = ["config", "--includes", "--null", "--name-only", "--list"];

// To find uncommitted work in a submodule, Git starts there with the submodule's own settings, which the overrides
// below don't reach. A submodule is reported by its commit only; `listSubmodulesWithChanges` finds the rest.
const SUBMODULE_COMMITS_ONLY = "--ignore-submodules=dirty";
/**
 * The commands that were checked, with the options each needs to run nothing from a project's settings. Others can run
 * more, such as a signature program (`log`, `commit`) or a merge driver (`merge`, but `apply --3way` too).
 */
const CHECKED_COMMANDS: ReadonlyMap<string, readonly string[]> = new Map([
  ["status", [SUBMODULE_COMMITS_ONLY]],
  ["diff", ["--no-ext-diff", "--no-textconv", SUBMODULE_COMMITS_ONLY]],
  // A path can lead to a commit too: a project can have a submodule entry for a commit of its own.
  ["show", ["--no-ext-diff", "--no-textconv", "--no-show-signature", "--format=medium"]],
  // After switching to a branch it would look into the submodules to list what isn't committed.
  ["checkout", ["--quiet"]],
  ["add", []],
  ["apply", []],
  ["cat-file", []],
  ["config", []],
  ["init", []],
  ["ls-files", []],
  ["ls-tree", []],
  ["reset", []],
  ["restore", []],
  ["rev-list", []],
  ["rev-parse", []],
  ["symbolic-ref", []],
  ["worktree", []],
]);
const GIT_OPTIONS_WITH_VALUE = new Set([
  "-c",
  "-C",
  "--attr-source",
  "--config-env",
  "--git-dir",
  "--namespace",
  "--work-tree",
]);

/** `git status` becomes `git status --ignore-submodules=dirty`, wherever the command's name stands. */
function withCommandOptions(command: readonly string[]): string[] {
  const index = command.findIndex(
    (argument, position) => !argument.startsWith("-") && !GIT_OPTIONS_WITH_VALUE.has(command[position - 1] ?? ""),
  );
  const name = command[index] ?? "";
  const options = CHECKED_COMMANDS.get(name);
  if (!options) throw new Error(`gitSafety wasn't checked for \`git ${name}\`. See CHECKED_COMMANDS.`);
  return [...command.slice(0, index + 1), ...options, ...command.slice(index + 1)];
}

// Discover driver names without running a checkout, diff or filter. A filter
// can have any subsection name, so disabling just LFS is insufficient.
function readFilterNames(settingNames: string): string[] {
  const names = settingNames.split("\0").flatMap((name) => {
    const filter = /^filter\.(.*)\.(?:clean|smudge|process|required)$/is.exec(name)?.[1];
    return filter === undefined ? [] : [filter];
  });
  if (names.some((name) => !/^[a-zA-Z0-9_.-]+$/.test(name))) throw new Error("Unsupported Git filter name");
  return [...new Set(names)];
}

function buildGitSafety(location: readonly string[], env: NodeJS.ProcessEnv, settingNames: string): GitSafety {
  const settings = [
    "core.hooksPath=/dev/null",
    "core.fsmonitor=false",
    // Both of these start Git in a submodule, with the submodule's own settings.
    "diff.submodule=short",
    "submodule.recurse=false",
    ...readFilterNames(settingNames).flatMap((name) =>
      ["process=", "clean=", "smudge=", "required=false"].map((setting) => `filter.${name}.${setting}`),
    ),
  ].flatMap((setting) => ["-c", setting]);
  return { args: (command) => [...location, ...settings, ...withCommandOptions(command)], env };
}

/**
 * Git fetches an object that a partial clone lacks when it needs one, and the project's settings can name a command as
 * the place to fetch from. GIT_ALLOW_PROTOCOL covers a Git too old for GIT_NO_LAZY_FETCH.
 */
export function gitEnvWithoutFetching(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "none" };
}

/**
 * For reading and local commands in a project's folder. A clone, fetch or push can't work with it, and `git add` looks
 * into submodules whatever the options say, so there must be none where that runs.
 *
 * `location` is where Git will work: `-C <folder>`, or `--git-dir` and `--work-tree`. The settings that count can
 * differ from one folder to the next, so they are read there and the arguments start with it.
 */
export async function gitSafety(location: readonly string[], env: NodeJS.ProcessEnv): Promise<GitSafety> {
  const safeEnv = gitEnvWithoutFetching(env);
  const { stdout } = await execFileAsync("git", [...location, ...LIST_SETTINGS], {
    env: safeEnv,
    windowsHide: true,
    timeout: 10_000,
  });
  return buildGitSafety(location, safeEnv, stdout);
}

export function gitSafetySync(location: readonly string[], env: NodeJS.ProcessEnv): GitSafety {
  const safeEnv = gitEnvWithoutFetching(env);
  const settingNames = execFileSync("git", [...location, ...LIST_SETTINGS], {
    env: safeEnv,
    windowsHide: true,
    timeout: 10_000,
    encoding: "utf8",
  });
  return buildGitSafety(location, safeEnv, settingNames);
}

/**
 * The submodules that hold uncommitted work, named as `git status --porcelain` names them. `status` and `diff` leave
 * that work out, so a caller that would lose it or has to notice it asks here: each submodule is read on its own, with
 * its own settings made safe.
 */
export async function listSubmodulesWithChanges(safety: GitSafety): Promise<string[]> {
  const entries = await readGit(safety, ["ls-files", "--stage", "-z", "--full-name", "--", ":/"]);
  const submodules = parseSubmodulePaths(entries);
  if (submodules.length === 0) return [];
  const top = (await readGit(safety, ["rev-parse", "--show-toplevel"])).replace(/\n$/, "");
  const changed: string[] = [];
  for (const submodule of submodules) {
    if (isCheckedOut(top, submodule) && (await holdsUncommittedWork(path.join(top, submodule), safety.env))) {
      changed.push(submodule);
    }
  }
  return changed;
}

async function holdsUncommittedWork(folder: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    const own = await gitSafety(["--git-dir", submoduleGitDir(folder), "--work-tree", folder], env);
    const status = await readGit(own, ["status", "--porcelain", "--untracked-files=all"]);
    return status !== "" || (await listSubmodulesWithChanges(own)).length > 0;
  } catch {
    // It can't be read, so nobody can say that it holds nothing.
    return true;
  }
}

/** Git doesn't follow a link in the place of a submodule either, and a link can lead in circles. */
function isCheckedOut(top: string, submodule: string): boolean {
  const folder = path.join(top, submodule);
  return (
    existsSync(submoduleGitDir(folder)) &&
    path.relative(realpathSync(top), realpathSync(folder)) === path.normalize(submodule)
  );
}

/** Git resolves what a submodule's `.git` file names from the last forward slash in this path. */
function submoduleGitDir(folder: string): string {
  return `${folder.split(path.sep).join("/")}/.git`;
}

async function readGit(safety: GitSafety, command: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", safety.args(command), {
    env: safety.env,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

/** `git ls-files --stage -z` names a file as `<mode> <object> <stage>\t<path>`; a submodule has the mode 160000. */
function parseSubmodulePaths(stdout: string): string[] {
  const paths = stdout
    .split("\0")
    .filter((record) => record.startsWith("160000 "))
    .map((record) => record.slice(record.indexOf("\t") + 1));
  return [...new Set(paths)];
}
