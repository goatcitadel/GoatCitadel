import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { assertWritePathInJail, isWithinAnyRoot } from "@goatcitadel/policy-engine";

/**
 * Resolves the project folder and the repository a delegated scope is bound to. Returns undefined when a fresh
 * delegation has no repository to bind: the folder is missing, is not in Git, or only sits inside a repository
 * whose root GoatCitadel may not write to, such as a workspace folder within a source checkout. The project folder
 * itself must be inside the write jail in every case.
 */
export function readDelegationProjectRepository(
  configuredProjectPath: string,
  optionalScope: boolean,
  writeJailRoots: string[],
): { projectPath: string; sourceRepoRoot: string } | undefined {
  let projectPath: string;
  try {
    projectPath = realpathSync(configuredProjectPath);
  } catch (error) {
    if (!optionalScope || (error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw error;
    }
    assertWritePathInJail(configuredProjectPath, writeJailRoots);
    return undefined;
  }
  const sourceRepoRoot = readRealGitTopLevel(projectPath, optionalScope);
  if (!sourceRepoRoot || (optionalScope && !isWithinAnyRoot(realpathSync.native(sourceRepoRoot), writeJailRoots))) {
    assertWritePathInJail(projectPath, writeJailRoots);
    return undefined;
  }
  return { projectPath, sourceRepoRoot };
}

/** A fresh delegation can proceed without a Git scope when Git confirms there is no repository. */
function readRealGitTopLevel(cwd: string, allowNonGit: boolean): string | undefined {
  try {
    const topLevel = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return realpathSync(topLevel.trim());
  } catch (error) {
    const gitError = error as { status?: number; stderr?: unknown } | undefined;
    if (
      allowNonGit &&
      gitError?.status === 128 &&
      typeof gitError.stderr === "string" &&
      gitError.stderr.trim() === "fatal: not a git repository (or any of the parent directories): .git"
    ) {
      return undefined;
    }
    throw error;
  }
}
