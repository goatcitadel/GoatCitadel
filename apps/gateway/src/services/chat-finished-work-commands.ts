/**
 * What a recorded command says about finished work: which checks it ran, whether its exit code speaks for them, and
 * whether it changed files. Anything not recognised here is "maybe": the reader never guesses in favour of a reply.
 */
import { parseExecFileCommand } from "@goatcitadel/policy-engine";

export type WorkCheckKind = "tests" | "lint" | "types" | "build";
export type WorkChange = "none" | "documents" | "maybe" | "files";

/** A file that is no longer where it was. */
export interface TakenFile {
  readonly from: string;
  /** Its new name or folder. Missing when it was deleted. */
  readonly to?: string;
}

export interface CommandReading {
  readonly checks: readonly WorkCheckKind[];
  /** False when a later part of the script hides whether a check failed. */
  readonly exitCodeCounts: boolean;
  /** Files, places ("in shop") and options that narrow the checks. Empty for the whole project. */
  readonly scope: readonly string[];
  readonly changes: WorkChange;
  /** The script changes files after its last check, so that check does not cover them. */
  readonly changesAfterCheck: boolean;
  /** Without those that a later part of the script names again. */
  readonly takesAway: readonly TakenFile[];
  /** It only reads or checks something. */
  readonly onlyLooks: boolean;
  /** It prints the text of a file, unlike a list or a search. */
  readonly printsFile: boolean;
  /** Exit code 1 is an answer: a search found nothing, two texts differ, an audit found something. */
  readonly oneIsAnAnswer?: OneIsAnAnswer;
}

type OneIsAnAnswer = "always" | "when it prints";
type Shell = "powershell" | "posix" | "cmd";
interface SimpleReading {
  readonly checks?: readonly WorkCheckKind[];
  readonly scope: readonly string[];
  readonly changes: WorkChange;
  readonly takesAway?: readonly TakenFile[];
  readonly onlyLooks: boolean;
  readonly printsFile?: boolean;
  readonly oneIsAnAnswer?: OneIsAnAnswer;
}
interface ScriptPart {
  readonly text: string;
  /** The operator between this part and the next one. */
  readonly next: string;
}

const UNREADABLE: SimpleReading = { scope: [], changes: "maybe", onlyLooks: false };
const NOTHING_KNOWN = {
  checks: [],
  exitCodeCounts: false,
  changesAfterCheck: false,
  takesAway: [],
  printsFile: false,
} satisfies Partial<CommandReading>;
const LOOKS: SimpleReading = { scope: [], changes: "none", onlyLooks: true };
const CHANGES_FILES: SimpleReading = { scope: [], changes: "files", onlyLooks: false };
const CHANGE_ORDER: readonly WorkChange[] = ["none", "documents", "maybe", "files"];
const DOCUMENT_FILE = /\.(?:md|markdown|txt|rst|adoc|log)$/iu;

/** They run the project's own scripts and tasks by name. */
const PACKAGE_MANAGERS: ReadonlySet<string> = new Set(["pnpm", "npm", "yarn", "bun", "composer", "nx", "turbo"]);
const PACKAGE_OPTIONS_WITH_VALUE = /^(?:--filter|-F|--dir|-C|--cwd|--prefix|--workspace)$/u;
const RUN_WRAPPERS: ReadonlySet<string> = new Set(["uv run", "poetry run", "pipenv run", "bundle exec"]);
const INTERPRETERS: ReadonlySet<string> = new Set(["python", "python3", "py", "php", "ruby"]);
const PLAIN_WRAPPERS: ReadonlySet<string> = new Set(["corepack", "cross-env", "env", "time", "sudo", "nohup"]);

const SCRIPT_CHECKS: readonly (readonly [WorkCheckKind, RegExp])[] = [
  ["tests", /(?:^|[:._-])(?:tests?|spec|e2e)(?:$|[:._-])|^(?:t|tst)$/iu],
  ["lint", /(?:^|[:._-])lint(?:$|[:._-])/iu],
  ["types", /(?:^|[:._-])(?:typecheck|type-check|types|tsc)(?:$|[:._-])/iu],
  ["build", /^build(?:$|[:._-])/iu],
];
/** Matched against the program and its first argument that is not an option. */
const PROGRAM_CHECKS: readonly (readonly [WorkCheckKind, RegExp])[] = [
  ["tests", /^(?:vitest|jest|mocha|ava|pytest|phpunit|rspec|tox|nox|ctest|unittest|invoke-pester)(?:\s|$)/u],
  ["tests", /^(?:cargo|go|dotnet|deno|mix|swift|flutter|dart|playwright|mvnw?|gradlew?|make|just|rake) tests?$/u],
  ["tests", /^(?:cargo nextest|cypress run|make check|gradlew? check|mvnw? verify)$/u],
  ["tests", /^(?:manage\.py|artisan|rails) test$/u],
  ["lint", /^(?:eslint|stylelint|oxlint|flake8|pylint|golangci-lint|rubocop|shellcheck)(?:\s|$)/u],
  ["lint", /^(?:ruff check|biome (?:check|lint)|cargo clippy|go vet|deno lint|make lint)$/u],
  ["types", /^(?:tsc|vue-tsc|mypy|pyright|basedpyright|svelte-check)(?:\s|$)/u],
  ["types", /^(?:cargo check|deno check|make (?:types|typecheck))$/u],
  ["build", /^(?:webpack|rollup|tsup|esbuild)(?:\s|$)/u],
  ["build", /^(?:vite|next|nuxt|astro|cargo|go|dotnet|swift|flutter|zig|make) build$/u],
  ["build", /^(?:mvnw? (?:package|compile|install)|gradlew? (?:build|assemble))$/u],
];

const FILE_CHANGING: ReadonlySet<string> = new Set([
  ...words("mv cp rm rmdir touch ln patch truncate unzip tar del erase copy move ren rename xcopy robocopy"),
  ...words("set-content add-content clear-content out-file new-item remove-item move-item copy-item rename-item"),
  ...words("expand-archive black isort rustfmt"),
  ...words("checkout restore reset merge pull rebase apply am cherry-pick revert switch stash clean mv rm").map(
    (name) => `git ${name}`,
  ),
  ...["pip", "pip3", "poetry", "cargo", "bundle", "uv", "go"].flatMap((name) =>
    words("install add remove uninstall update upgrade sync get").map((action) => `${name} ${action}`),
  ),
  "cargo fmt",
  "ruff format",
]);
const DELETES: ReadonlySet<string> = new Set([...words("rm del erase unlink remove-item"), "git rm"]);
const MOVES: ReadonlySet<string> = new Set([...words("mv move ren rename move-item rename-item"), "git mv"]);
/** With any other option, such as `--cached` or `-WhatIf`, the file may stay where it is. */
const TAKES_AWAY_ALL_THE_SAME =
  /^(?:--|-[rfivd]+|--(?:force|recursive|verbose)|-(?:force|recurse|confirm:.*)|\/[a-z])$/iu;
const COPIES = /(?:^|[\s"'`;|&(])(?:cp|copy|xcopy|robocopy|rsync|copy-item)(?:\.exe)?\s/iu;
const PACKAGE_CHANGES: ReadonlySet<string> = new Set(
  words("install i ci add remove uninstall rm update up upgrade dedupe prune link import patch-commit"),
);
const LOOKUPS: ReadonlySet<string> = new Set([
  ...words("ls dir cat type head tail less more rg grep findstr fd which where echo printf pwd cd wc sort uniq cut"),
  ...words(
    "jq tree diff stat file du df ps env printenv whoami hostname date uname sleep true exit test set export sed",
  ),
  ...words("get-content get-childitem get-item get-command get-date get-location get-process test-path"),
  ...words("select-string select-object where-object sort-object measure-object format-table format-list out-string"),
  ...words("out-null write-output write-host convertfrom-json convertto-json set-location push-location pop-location"),
  ...words("resolve-path join-path split-path"),
  ...words("status diff log show remote rev-parse blame ls-files describe grep").map((name) => `git ${name}`),
]);
const PRINTS_A_FILE: ReadonlySet<string> = new Set(words("cat type head tail less more sed get-content"));
/** They do something, but leave the project's files as they are. */
const LEAVES_FILES_ALONE: ReadonlySet<string> = new Set([
  "mkdir",
  ...words("add commit push fetch branch tag").map((name) => `git ${name}`),
]);
const PACKAGE_LOOKUPS: ReadonlySet<string> = new Set(words("ls list view info outdated audit why whoami root bin"));
const SEARCHES_OR_COMPARES = /^(?:rg|grep|findstr|diff|git grep)(?:\s|$)/u;
const WRITES_IN_PLACE = /^--(?:write|fix|apply|in-place)(?:=|$)/u;
const ONLY_ASKS_THE_PROGRAM = /^(?:--version|-v|-V|--help|-h)$/u;
/** Options whose value says how the result is printed, not what is checked. */
const PRINTING_OPTION = /^(?:--reporter|--color|--format|--pool|--output-?file|-o)$/iu;
const TEST_NAME_OPTION = /^(?:-t|-k|-g|-run|--grep|--testNamePattern|--filter|--tests)$/u;
const WHOLE_PROJECT: ReadonlySet<string> = new Set(["run", ".", "./...", "--"]);

export function readCommand(command: string): CommandReading {
  const parsed = splitWords(command);
  if (!parsed) return { ...NOTHING_KNOWN, ...UNREADABLE };
  const script = explicitShellScript(parsed);
  if (script) return readScript(script.text, script.shell);
  const reading = readSimple(parsed);
  return { ...NOTHING_KNOWN, ...reading, exitCodeCounts: Boolean(reading.checks?.length) };
}

const isPlace = (entry: string) => entry.startsWith("in ");
const isFile = (entry: string) => /^(?!-|in ).*[./\\]/u.test(entry);

/** A later check makes up for an earlier one when it looks at every place and file of it, through no other option. */
export function coversEarlierCheck(later: readonly string[], earlier: readonly string[]): boolean {
  // Nothing named is everything.
  const reachesAll = (named: (entry: string) => boolean) => {
    const [now, before] = [later.filter(named), earlier.filter(named)];
    return now.length === 0 || (before.length > 0 && before.every((entry) => now.includes(entry)));
  };
  return (
    reachesAll(isPlace) &&
    reachesAll(isFile) &&
    later.every((entry) => isPlace(entry) || isFile(entry) || earlier.includes(entry))
  );
}

/** Whether a command makes a second one of a file. */
export function copiesFiles(command: string): boolean {
  return COPIES.test(command);
}

export function baseName(file: string): string {
  return file.split(/[\\/]/u).at(-1) ?? file;
}

export function isDocumentFile(name: string): boolean {
  return DOCUMENT_FILE.test(name.trim());
}

function words(list: string): string[] {
  return list.split(" ");
}

function splitWords(command: string): string[] | undefined {
  try {
    const { file, args } = parseExecFileCommand(command);
    return [file, ...args];
  } catch {
    return undefined;
  }
}

function programName(word: string): string {
  return baseName(word)
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat|ps1)$/u, "");
}

function explicitShellScript(command: readonly string[]): { text: string; shell: Shell } | undefined {
  const [file = "", ...args] = command;
  const name = programName(file);
  const from = (option: RegExp) => args.findIndex((arg) => option.test(arg));
  if (name === "pwsh" || name === "powershell") {
    const at = from(/^-(?:c|command)$/iu);
    return at < 0 ? undefined : { text: args.slice(at + 1).join(" "), shell: "powershell" };
  }
  if (["sh", "bash", "zsh", "dash"].includes(name)) {
    const at = from(/^-[a-z]*c$/u);
    return at < 0 ? undefined : { text: args[at + 1] ?? "", shell: "posix" };
  }
  if (name === "cmd") {
    const at = from(/^\/c$/iu);
    return at < 0 ? undefined : { text: args.slice(at + 1).join(" "), shell: "cmd" };
  }
  return undefined;
}

function readScript(text: string, shell: Shell): CommandReading {
  const parts = splitScript(text);
  const readings = parts.map((part) => readScriptPart(part.text));
  const checked = readings.flatMap((reading, index) => (reading.checks ? [index] : []));
  const lastCheck = checked.at(-1) ?? -1;
  const { oneIsAnAnswer } = readings.at(-1) ?? {};
  const onlyTheLastDecides =
    readings.slice(0, -1).every((reading) => reading.onlyLooks) &&
    parts.every(({ next }) => !/^(?:\|\||&)$/u.test(next));
  return {
    checks: [...new Set(checked.flatMap((index) => readings[index]!.checks!))],
    exitCodeCounts: checked.length > 0 && checked.every((index) => exitCodeReachesTheEnd(parts, index, text, shell)),
    scope: [...new Set(checked.flatMap((index) => readings[index]!.scope))],
    changes: largestChange(readings.map((reading) => reading.changes)),
    changesAfterCheck: lastCheck >= 0 && readings.slice(lastCheck + 1).some((reading) => reading.changes === "files"),
    takesAway: readings.flatMap(({ takesAway = [] }, index) =>
      takesAway.filter(({ from }) => {
        const isNamed = ({ text: part }: ScriptPart) => part.includes(baseName(from));
        const mayMakeAgain = ({ changes, checks }: SimpleReading) => changes === "maybe" || checks?.includes("build");
        return !(
          parts.slice(0, index).some((earlier) => isNamed(earlier) && copiesFiles(earlier.text)) ||
          parts.slice(index + 1).some(isNamed) ||
          readings.slice(index + 1).some(mayMakeAgain)
        );
      }),
    ),
    onlyLooks: readings.every((reading) => reading.onlyLooks),
    printsFile: readings.some((reading) => reading.printsFile),
    ...(oneIsAnAnswer && onlyTheLastDecides ? { oneIsAnAnswer } : {}),
  };
}

function largestChange(changes: readonly WorkChange[]): WorkChange {
  return changes.reduce<WorkChange>(
    (largest, change) => (CHANGE_ORDER.indexOf(change) > CHANGE_ORDER.indexOf(largest) ? change : largest),
    "none",
  );
}

function exitCodeReachesTheEnd(parts: readonly ScriptPart[], index: number, text: string, shell: Shell): boolean {
  const stopsOnError = shell === "posix" && /(?:^|[;\n]\s*)set\s+-[a-z]*e/u.test(text);
  // PowerShell reports a failed program although its output goes on to a cmdlet.
  const pipeKeepsFailure = shell === "powershell" || /\bpipefail\b/u.test(text);
  for (let at = index; at < parts.length - 1; at += 1) {
    const { next } = parts[at]!;
    if (next === "&&" || (next === "|" && pipeKeepsFailure) || (next === ";" && stopsOnError)) continue;
    return next === ";" && /^exit\s+\$(?:LASTEXITCODE|\?)/iu.test(parts[at + 1]!.text);
  }
  return true;
}

/** Splits a script at its operators, outside quotes. A line break counts as `;`. */
function splitScript(text: string): ScriptPart[] {
  const parts: ScriptPart[] = [];
  let current = "";
  let quote = "";
  const close = (next: string) => {
    if (current.trim()) parts.push({ text: current.trim(), next });
    current = "";
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quote || char === "'" || char === '"') {
      if (!quote) quote = char;
      else if (char === quote) quote = "";
      current += char;
      continue;
    }
    const pair = text.slice(index, index + 2);
    if (pair === "&&" || pair === "||") {
      close(pair);
      index += 1;
    } else if (char === "|" || char === ";" || char === "\n") {
      close(char === "|" ? "|" : ";");
    } else if (char === "&" && text[index - 1] !== ">" && current.trim()) {
      close("&");
    } else if (char !== "&" || text[index - 1] === ">") {
      current += char;
    }
  }
  close("");
  return parts;
}

function readScriptPart(text: string): SimpleReading {
  const parsed = splitWords(text);
  if (!parsed) return UNREADABLE;
  const { command, written } = takeRedirects(withoutAssignments(parsed));
  if (command.length === 0) return { scope: [], changes: written, onlyLooks: written === "none" };
  const reading = explicitShellScript(command) ? UNREADABLE : readSimple(command);
  return {
    ...reading,
    changes: largestChange([reading.changes, written]),
    onlyLooks: reading.onlyLooks && written === "none",
  };
}

/** Drops `NAME=value` and `$name = ` in front of a command. */
function withoutAssignments(command: readonly string[]): string[] {
  const rest = [...command];
  while (rest[0] && /^(?:[A-Za-z_]\w*=|\$[\w:{}]+=)/u.test(rest[0])) rest.shift();
  if (rest[0]?.startsWith("$") && rest[1] === "=") return rest[0].startsWith("$env:") ? [] : rest.slice(2);
  return rest;
}

function takeRedirects(command: readonly string[]): { command: string[]; written: WorkChange } {
  const kept: string[] = [];
  let written: WorkChange = "none";
  for (let index = 0; index < command.length; index += 1) {
    const redirect = /^(?:\d|\*)?>{1,2}(.*)$/u.exec(command[index]!);
    if (!redirect) {
      kept.push(command[index]!);
      continue;
    }
    const target = redirect[1] || command[(index += 1)] || "";
    if (target.startsWith("&") || /^(?:\/dev\/null|\$null|nul)$/iu.test(target)) continue;
    written = largestChange([written, isDocumentFile(target) ? "documents" : "files"]);
  }
  return { command: kept, written };
}

function readSimple(command: readonly string[]): SimpleReading {
  const [file = "", ...given] = withoutWrappers(command);
  const program = programName(file);
  const args = ["git", "make", "go"].includes(program) ? afterOptions(given, /^-[Cc]$/u) : given;
  if (args.length === 1 && ONLY_ASKS_THE_PROGRAM.test(args[0]!)) return LOOKS;
  if (PACKAGE_MANAGERS.has(program)) return readPackageScript(program, args);
  const action = args.find((arg) => !arg.startsWith("-"))?.toLowerCase();
  const head = action ? `${program} ${action}` : program;
  const check =
    program === "node" && args.includes("--test")
      ? "tests"
      : program === "prettier" && args.some((arg) => arg === "--check" || arg === "-c")
        ? "lint"
        : PROGRAM_CHECKS.find(([, pattern]) => pattern.test(head))?.[0];
  const writes = args.some((arg) => WRITES_IN_PLACE.test(arg)) || writesWithShortOption(program, args);
  if (check) {
    const narrowing = PROGRAM_CHECKS.some(([, pattern]) => pattern.test(program)) ? args : args.slice(1);
    return checkReading([check], readScope(narrowing), writes);
  }
  if (program === "tee" || program === "tee-object")
    return { scope: [], changes: isDocumentFile(args.at(-1) ?? "") ? "documents" : "files", onlyLooks: false };
  if (writes || FILE_CHANGING.has(program) || FILE_CHANGING.has(head)) {
    const takesAway = program === "git" ? readTakenFiles(head, args.slice(1)) : readTakenFiles(program, args);
    return { ...CHANGES_FILES, takesAway };
  }
  if (LOOKUPS.has(program) || LOOKUPS.has(head)) {
    const answers =
      SEARCHES_OR_COMPARES.test(head) ||
      (head === "git diff" && args.some((arg) => arg === "--exit-code" || arg === "--quiet"));
    return {
      ...LOOKS,
      printsFile: printsAFile(program, action, args),
      ...(answers ? { oneIsAnAnswer: "always" as const } : {}),
    };
  }
  return LEAVES_FILES_ALONE.has(program) || LEAVES_FILES_ALONE.has(head) ? { ...LOOKS, onlyLooks: false } : UNREADABLE;
}

/** What a command certainly deletes, moves or renames. */
function readTakenFiles(command: string, args: readonly string[]): TakenFile[] {
  const names: string[] = [];
  let target: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (/^-(?:ea|erroraction)$/iu.test(arg)) index += 1;
    else if (/^-(?:destination|newname)$/iu.test(arg)) target = args[(index += 1)];
    else if (/^-(?:path|literalpath)$/iu.test(arg) || TAKES_AWAY_ALL_THE_SAME.test(arg)) continue;
    else if (arg.startsWith("-")) return [];
    else names.push(arg);
  }
  if (DELETES.has(command)) return names.map((from) => ({ from }));
  if (!MOVES.has(command)) return [];
  const to = target ?? names.pop();
  return to ? names.map((from) => ({ from, to })) : [];
}

function printsAFile(program: string, action: string | undefined, args: readonly string[]): boolean {
  if (program === "git") return action === "show";
  // Without a file they print what another command hands them. The first word after `sed` is its script.
  const names = args.filter((arg) => !arg.startsWith("-") && /\D/u.test(arg));
  return PRINTS_A_FILE.has(program) && names.length > (program === "sed" ? 1 : 0);
}

function checkReading(checks: readonly WorkCheckKind[], scope: readonly string[], writes: boolean): SimpleReading {
  // A build leaves something behind, so it can show that something was built.
  return { checks, scope, changes: writes ? "files" : "none", onlyLooks: !writes && !checks.includes("build") };
}

function writesWithShortOption(program: string, args: readonly string[]): boolean {
  if (program === "sed" || program === "perl") return args.some((arg) => /^-[a-z]*i/u.test(arg));
  return (program === "prettier" || program === "gofmt") && args.includes("-w");
}

/** `pnpm --filter shop run test src/a.test.ts`: the script's name says what it checks. */
function readPackageScript(program: string, args: readonly string[]): SimpleReading {
  const rest = [...args];
  const places: string[] = [];
  while (rest[0]?.startsWith("-")) {
    const option = rest.shift()!;
    if (PACKAGE_OPTIONS_WITH_VALUE.test(option)) places.push(`in ${rest.shift() ?? ""}`);
    else if (/^--(?:filter|dir|cwd|prefix|workspace)=/u.test(option)) places.push(`in ${option.split("=")[1]!}`);
  }
  if (rest[0] === "run" || rest[0] === "run-script") rest.shift();
  const [script, ...scriptArgs] = rest;
  if (!script) return program === "yarn" ? CHANGES_FILES : UNREADABLE;
  if (program === "nx" || program === "turbo") return readTasks(program, script, scriptArgs, places);
  const writes =
    scriptArgs.some((arg) => WRITES_IN_PLACE.test(arg)) ||
    /(?:^|[:._-])(?:fix|format)$/iu.test(script) ||
    (script === "audit" && scriptArgs[0] === "fix");
  const checks = readScriptName(script);
  if (checks.length > 0) return checkReading(checks, [...places, ...readScope(scriptArgs)], writes);
  // `pnpm vitest run` runs the installed program of that name.
  const ran = readSimple(rest);
  if (ran.checks) return { ...ran, scope: [...places, ...ran.scope] };
  if (writes || PACKAGE_CHANGES.has(script)) return CHANGES_FILES;
  if (!PACKAGE_LOOKUPS.has(script)) return UNREADABLE;
  return /^(?:audit|outdated)$/u.test(script) ? { ...LOOKS, oneIsAnAnswer: "when it prints" } : LOOKS;
}

function readScriptName(script: string): WorkCheckKind[] {
  return SCRIPT_CHECKS.flatMap(([kind, pattern]) => (pattern.test(script) ? [kind] : [])).slice(0, 1);
}

/** `nx test shop`, `nx run shop:test` and `turbo run lint test`. */
function readTasks(program: string, task: string, args: readonly string[], places: readonly string[]): SimpleReading {
  const options = args.filter((arg) => arg.startsWith("-"));
  const others = args.filter((arg) => !arg.startsWith("-"));
  const [project, ...target] = task.split(":");
  const tasks = program === "turbo" ? [task, ...others] : [target.length > 0 ? target.join(":") : task];
  const projects = program === "turbo" ? [] : target.length > 0 ? [project!] : others;
  const checks = [...new Set(tasks.flatMap(readScriptName))];
  if (checks.length === 0) return UNREADABLE;
  const scope = [...places, ...projects.map((name) => `in ${name}`), ...readScope(options)];
  return checkReading(
    checks,
    scope,
    options.some((arg) => WRITES_IN_PLACE.test(arg)),
  );
}

function withoutWrappers(command: readonly string[]): string[] {
  let rest = [...command];
  for (;;) {
    const program = programName(rest[0] ?? "");
    const next = rest[1] ?? "";
    if (["npx", "bunx", "pnpx"].includes(program)) rest = afterOptions(rest.slice(1), /^(?:-p|--package)$/u);
    else if (/^(?:python3?|py)$/u.test(program) && rest.includes("-m")) rest = rest.slice(rest.indexOf("-m") + 1);
    else if (INTERPRETERS.has(program) && /^(?:manage\.py|artisan|rails)$/u.test(programName(next)))
      rest = rest.slice(1);
    else if (RUN_WRAPPERS.has(`${program} ${next}`)) rest = afterOptions(rest.slice(2), /^--with$/u);
    else if (PLAIN_WRAPPERS.has(program) && rest.length > 1) rest = withoutAssignments(rest.slice(1));
    else if (PACKAGE_MANAGERS.has(program) && runsAnotherProgram(rest))
      rest = afterOptions(rest.slice(rest.findIndex((word) => /^(?:exec|dlx|x)$/u.test(word)) + 1));
    else return rest;
  }
}

function runsAnotherProgram(command: readonly string[]): boolean {
  const [, ...args] = command;
  const first = afterOptions(args, PACKAGE_OPTIONS_WITH_VALUE)[0] ?? "";
  return /^(?:exec|dlx|x)$/u.test(first);
}

function afterOptions(args: readonly string[], withValue?: RegExp): string[] {
  let at = 0;
  while (args[at]?.startsWith("-")) at += withValue?.test(args[at]!) ? 2 : 1;
  return args.slice(at);
}

function readScope(args: readonly string[]): string[] {
  return args.flatMap((arg, index) => {
    const option = args[index - 1] ?? "";
    if (WHOLE_PROJECT.has(arg) || /^\d+$/u.test(arg) || PRINTING_OPTION.test(option)) return [];
    if (!arg.startsWith("-")) return [TEST_NAME_OPTION.test(option) ? `${option}=${arg}` : arg];
    return /^--(?:filter|testNamePattern|grep|project|package)=/u.test(arg) ? [arg] : [];
  });
}
