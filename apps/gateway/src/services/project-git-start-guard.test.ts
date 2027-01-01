import { readFileSync, readdirSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { API } from "typescript-7/async";
import type { Node } from "typescript-7/ast";
import {
  isArrayLiteralExpression,
  isCallExpression,
  isConditionalExpression,
  isObjectLiteralExpression,
  isPropertyAssignment,
  isShorthandPropertyAssignment,
  isVariableDeclaration,
} from "typescript-7/ast/is";
import { describe, expect, it } from "vitest";

/**
 * A project's folder is untrusted: its own Git settings can name commands for Git to run, such as a filter, a hook, a
 * diff driver or a remote. So a place that starts Git there takes both its arguments and its environment from
 * `gitSafety` in @goatcitadel/orchestration, or from the policy engine's `gitCommandGuards`. This guard finds every
 * place in the Gateway and the packages that starts Git, and fails on one that does neither and isn't listed below
 * with the reason why it doesn't need to.
 */
const ASKS_WHERE = "Only asks where the repository is, for which Git runs nothing that the settings name.";
const HANDS_ON_ASKS_WHERE = `Its callers pass \`rev-parse\`. ${ASKS_WHERE}`;
const LISTS_NAMES = "Is the protection itself: it lists the names of the settings, for which Git runs nothing.";
const OWN_FOLDER = "Works in GoatCitadel's own folder, not in a project.";
const OWN_SOURCE = "Works in the checkout a person chose as GoatCitadel's own source. Its Git LFS filters have to run.";
const OWN_HARDENING = "Reads a downloaded skill or plugin with the stricter settings of `hardenedGitConfigArgs`.";
const OWN_CATALOG = "Works in the clone that GoatCitadel made of its agent catalog.";
const ASKED_CLONE =
  "Makes the copy a person asked for, which has to fetch. Git ignores commands in the source's settings.";
const NEW_REPOSITORY =
  "Turns an imported folder into a repository: only the settings that `git init` wrote count there.";
const APPROVED_TOOL =
  "Runs only after a person approved it, and then as on a command line: with the repository's hooks and filters.";
const WORKBENCH_COMMAND = "Goes to `executeWorkbenchCommand`, which protects every Git command it starts.";

/** File, then the arguments as they stand in the source, then the reason. */
const REVIEWED_STARTS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "apps/gateway/src/doctor/engine.ts": { 'commandAvailable("git")': "Only asks Git for its version." },
  "apps/gateway/src/services/agency-agent-catalog-service.ts": {
    '["clone", "--depth", "1", "--branch", ref, repoUrl, cloneDir]': OWN_CATALOG,
    '["-C", rootDir, "rev-parse", "HEAD"]': OWN_CATALOG,
  },
  "apps/gateway/src/services/backup-retention-service.ts": { '["-C", rootDir, "rev-parse", "HEAD"]': OWN_FOLDER },
  "apps/gateway/src/services/chat-delegation-git-scope.ts": { '["rev-parse", "--show-toplevel"]': ASKS_WHERE },
  "apps/gateway/src/services/chat-project-service.ts": {
    args: ASKED_CLONE,
    '["clone", "--no-local", sourcePath, targetPath]': ASKED_CLONE,
    '["init", "-b", "main"]': NEW_REPOSITORY,
    '["add", "-A"]': NEW_REPOSITORY,
    '["-c", "user.name=GoatCitadel", "-c", "user.email=goatcitadel@local", "commit", "--allow-empty", "-m", message]':
      NEW_REPOSITORY,
  },
  "apps/gateway/src/services/chat-workbench-service.ts": { 'command = "git"': WORKBENCH_COMMAND },
  "apps/gateway/src/services/code-mode-verification-service.ts": { '["diff", "--check"]': WORKBENCH_COMMAND },
  "apps/gateway/src/services/engineering-learning-service.ts": {
    '["cat-file", "-e", `${commit}^{commit}`]':
      "Looks up one commit, which runs nothing but a fetch. `gitEnvWithoutFetching` stops that.",
  },
  "apps/gateway/src/services/engineering-learning-sources.ts": { '["rev-parse", "--show-toplevel"]': ASKS_WHERE },
  "apps/gateway/src/services/gateway-kanban-wiring.ts": { '["cat-file", "-e", sha]': OWN_FOLDER },
  "apps/gateway/src/services/gateway-service.ts": { '["rev-parse", "HEAD"]': OWN_FOLDER },
  "apps/gateway/src/services/gateway/update-review.ts": {
    '["ls-remote", "--", safeSourceUrl, "HEAD"]':
      "Asks the address an installed skill came from for its newest commit. Works in GoatCitadel's own folder.",
  },
  "apps/gateway/src/services/hardened-git-batch.ts": { "[...command.configArgs, ...args]": OWN_HARDENING },
  "apps/gateway/src/services/hardened-git.ts": {
    args: OWN_HARDENING,
    '[...hardenedGitConfigArgs(), "rev-parse", "HEAD"]': OWN_HARDENING,
  },
  "apps/gateway/src/services/managed-source-install-service.ts": { '["-C", root, ...args]': OWN_SOURCE },
  "apps/gateway/src/services/product-source-update-service.ts": {
    '["-C", worktreePath, "show", `HEAD:${relPath}`]': OWN_SOURCE,
    '["diff", "--check"]': WORKBENCH_COMMAND,
    '["-C", root, ...args]': OWN_SOURCE,
  },
  "apps/gateway/src/services/project-changes.ts": { '["-C", folder, "rev-parse", ...locations]': ASKS_WHERE },
  "apps/gateway/src/services/review-readiness-service.ts": { args: OWN_FOLDER },
  "apps/gateway/src/services/workspace-path-bridge-integration.ts": { "[...args]": HANDS_ON_ASKS_WHERE },
  "apps/gateway/src/services/workspace-path-bridge-posix-service.ts": { "[...args]": HANDS_ON_ASKS_WHERE },
  "apps/gateway/src/services/workspace-path-bridge-service.ts": {
    '["-C", canonicalHostPath, "rev-parse", "--show-toplevel"]': ASKS_WHERE,
    '["-C", canonicalHostPath, "rev-parse", "--git-common-dir"]': ASKS_WHERE,
  },
  "packages/orchestration/src/git-safety.ts": { "[...location, ...LIST_SETTINGS]": LISTS_NAMES },
  "packages/orchestration/src/worktree-manager.ts": { '["rev-parse", "--git-common-dir"]': ASKS_WHERE },
  "packages/policy-engine/scripts/capture-mission-control-screenshots.mjs": {
    '["-C", repoRoot, "ls-files", "-z", "--", "skills", "plugins"]': OWN_FOLDER,
  },
  "packages/policy-engine/src/tool-executor.ts": {
    args: "Gets the arguments and the environment that `gitDiff` built with `gitCommandGuards`.",
    '["add", "--", ...absolutePaths]': APPROVED_TOOL,
    '["commit", "-m", message]': APPROVED_TOOL,
    '["switch", branch]': APPROVED_TOOL,
    '["worktree", "add", "--", absolutePath, branch]': APPROVED_TOOL,
    '["worktree", "remove", "--", absolutePath]': APPROVED_TOOL,
  },
  "packages/policy-engine/src/tool-executor/git-working-folder.ts": {
    '["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"]': ASKS_WHERE,
    '["config", "--includes", "--null", "--name-only", "--list"]': LISTS_NAMES,
  },
};

const PROTECTED_FILES = [
  "apps/gateway/src/services/chat-workbench-service.ts",
  "apps/gateway/src/services/chat-workspace-snapshot-service.ts",
  "apps/gateway/src/services/code-mode-worktree-capture.ts",
  "apps/gateway/src/services/delegated-work-result-service.ts",
  "apps/gateway/src/services/project-changes.ts",
  "apps/gateway/src/services/workbench-change-review.ts",
  "packages/orchestration/src/git-safety.ts",
  "packages/orchestration/src/worktree-manager.ts",
  "packages/policy-engine/src/tool-executor.ts",
];
const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", "build", "coverage", "out", "artifacts", "test"]);

interface SourceFile {
  relativePath: string;
  content: string;
}

interface GitStart {
  file: string;
  args: string;
  isProtected: boolean;
}

describe("project Git start guard", () => {
  const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));

  it("finds every start of Git protected, or listed with the reason why it doesn't need to be", async () => {
    const inventory = ["apps/gateway", "packages"].flatMap((top) =>
      listProductionSources(resolve(repoRoot, top)).map((filePath) => ({
        relativePath: relative(repoRoot, filePath).replaceAll("\\", "/"),
        content: readFileSync(filePath, "utf8"),
      })),
    );
    const starts = await findGitStarts(inventory);

    assertStartsReviewed(starts);
    // The search really reached the places it guards.
    const protectedFiles = starts.filter((start) => start.isProtected).map((start) => start.file);
    expect(protectedFiles).toEqual(expect.arrayContaining(PROTECTED_FILES));
  }, 120_000);

  it.each([
    ["plain", 'execFileSync("git", ["status"], { cwd: project });', '["status"]'],
    ["with a hand-made guard", 'spawn("git.exe", [...own, "diff"], { cwd: project });', '[...own, "diff"]'],
    ["through a shell", "exec(`git log ${range}`, { cwd: project });", "`git log ${range}`"],
    ["as a list", 'run(["git", "log"], { cwd: project });', '["git", "log"]'],
    ["named by platform", 'run(windows ? "git.exe" : "git", ["log"]);', '["log"]'],
    ["for another place to start", 'start({ command: "git", args: ["log"], cwd: project });', '["log"]'],
    [
      "with the protected arguments alone",
      'const safety = await gitSafety(at, env); execFile("git", safety.args(["status"]), { env });',
      'safety.args(["status"])',
    ],
    [
      "with arguments that only look protected",
      'const safety = ownSafety(); execFile("git", safety.args(["status"]), { env: safety.env });',
      'safety.args(["status"])',
    ],
  ])("names a place that starts Git without the protection: %s", async (_name, content, args) => {
    const starts = await findGitStarts([{ relativePath: "apps/gateway/src/services/new-service.ts", content }]);

    expect(() => assertStartsReviewed(starts, {})).toThrow(`apps/gateway/src/services/new-service.ts: ${args}`);
  });

  it("accepts the protection of either owner, and words that only name Git", async () => {
    const content = [
      'const safety = await gitSafety(["-C", project], env);',
      'await execFileAsync("git", safety.args(["status"]), { env: safety.env, windowsHide: true });',
      "const guards = await gitCommandGuards(folder, env);",
      'await execFileAsync("git", [...guards.options, "status"], { cwd: folder, env: guards.env });',
      'z.object({ kind: z.literal("git") });',
      'log.warn("git status failed", { kind: "git" });',
    ].join("\n");

    const starts = await findGitStarts([{ relativePath: "packages/new/src/index.ts", content }]);

    expect(starts.map((start) => start.isProtected)).toEqual([true, true]);
  });

  it("names a listed place that is gone", () => {
    expect(() => assertStartsReviewed([], { "packages/old/src/index.ts": { '["status"]': "Gone." } })).toThrow(
      'packages/old/src/index.ts: ["status"]',
    );
  });
});

function assertStartsReviewed(starts: readonly GitStart[], reviewed = REVIEWED_STARTS): void {
  const found = starts.filter((start) => !start.isProtected).map((start) => `${start.file}: ${start.args}`);
  const known = Object.entries(reviewed).flatMap(([file, reasons]) =>
    Object.keys(reasons).map((args) => `${file}: ${args}`),
  );
  const unprotected = found.filter((start) => !known.includes(start));
  if (unprotected.length > 0) {
    throw new Error(
      `Git starts here without protection from the settings of a project:\n${unprotected.join("\n")}\n` +
        "Take the arguments and the environment from `gitSafety` in @goatcitadel/orchestration, or list the place in " +
        "REVIEWED_STARTS with the reason why it doesn't need them.",
    );
  }
  const gone = known.filter((start) => !found.includes(start));
  if (gone.length > 0) {
    throw new Error(`REVIEWED_STARTS lists a place that is gone, changed or protected now:\n${gone.join("\n")}`);
  }
}

/** Every place in these files that starts Git, or that names it as the program for another place to start. */
async function findGitStarts(inventory: readonly SourceFile[]): Promise<GitStart[]> {
  const starts: GitStart[] = [];
  await using compiler = new API();
  for (const file of inventory) {
    if (!/["'`]git(?:\.exe)?["'`\s]/iu.test(file.content)) continue;
    await using parsed = await compiler.createSourceFile(file.relativePath, file.content);
    const visit = (node: Node): void => {
      const start = readGitStart(node);
      if (start) {
        starts.push({
          file: file.relativePath,
          args: start.args,
          isProtected: isProtected(start, file.content),
        });
      }
      node.forEachChild(visit);
    };
    visit(parsed.sourceFile);
  }
  return starts;
}

function readGitStart(node: Node): { args: string; options: string } | undefined {
  if (isCallExpression(node)) {
    const [program, args, options] = node.arguments;
    const callee = node.expression.getText();
    // These compare a value, and don't start anything.
    if (!program || /(?:^|\.)(?:literal|enum|includes|has|startsWith|endsWith|indexOf)$/u.test(callee)) {
      return undefined;
    }
    if (namesGit(program)) return { args: sourceText(args ?? node), options: options ? sourceText(options) : "" };
    const isShell = /(?:^|\.)(?:exec|execSync|execAsync|spawn|spawnSync)$/u.test(callee);
    const isList = isArrayLiteralExpression(program) && namesGit(program.elements[0]);
    return isList || (isShell && /^["'`]git(?:\.exe)?\s/iu.test(program.getText()))
      ? { args: sourceText(program), options: "" }
      : undefined;
  }
  if (isPropertyAssignment(node) && /^(?:command|executable|file)$/u.test(node.name.getText())) {
    if (!namesGit(node.initializer) || !isObjectLiteralExpression(node.parent)) return undefined;
    const args = node.parent.properties.find(
      (entry) =>
        (isPropertyAssignment(entry) || isShorthandPropertyAssignment(entry)) && entry.name.getText() === "args",
    );
    return { args: args ? sourceText(args).replace(/^args: /u, "") : sourceText(node), options: "" };
  }
  return isVariableDeclaration(node) && namesGit(node.initializer)
    ? { args: sourceText(node), options: "" }
    : undefined;
}

function namesGit(node: Node | undefined): boolean {
  if (!node) return false;
  if (isConditionalExpression(node)) return namesGit(node.whenTrue) || namesGit(node.whenFalse);
  return /^["'`]git(?:\.exe)?["'`]$/iu.test(node.getText());
}

/** The arguments and the environment both come from one protection, and this file got that from its owner. */
function isProtected(start: { args: string; options: string }, content: string): boolean {
  const shared = /^(\w+)\.args\(/u.exec(start.args)?.[1];
  const name = shared ?? /\.\.\.(\w+)\.options\b/u.exec(start.args)?.[1];
  if (!name || !new RegExp(`\\benv: ${name}\\.env\\b`, "u").test(start.options)) return false;
  const owner = shared ? "(?: = (?:await )?gitSafety(?:Sync)?\\(|: GitSafety\\b)" : " = await gitCommandGuards\\(";
  return new RegExp(`\\b${name}${owner}`, "u").test(content);
}

/** The source of a node on one line, however it was laid out. */
function sourceText(node: Node): string {
  return node
    .getText()
    .replace(/\s+/gu, " ")
    .replace(/([[(]) /gu, "$1")
    .replace(/,? ([\])])/gu, "$1");
}

/** Production sources under a directory: no tests, their helpers, declarations, builds or installed packages. */
function listProductionSources(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = resolve(root, entry.name);
    if (entry.isDirectory()) {
      return SKIPPED_DIRECTORIES.has(entry.name) || entry.name.startsWith(".") ? [] : listProductionSources(fullPath);
    }
    return entry.isFile() &&
      /\.[cm]?[jt]sx?$/u.test(entry.name) &&
      !/\.(?:test|spec|vitest|test-support|d)\.[cm]?[jt]sx?$/u.test(entry.name)
      ? [fullPath]
      : [];
  });
}
