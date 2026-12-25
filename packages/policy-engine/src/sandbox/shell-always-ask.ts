import { parseExecFileCommand } from "./shell-command-syntax.js";

/** Programs that start another program, so the command line does not show what will really run. */
const LAUNCHERS = new Set([
  ...["sh", "bash", "zsh", "dash", "ksh", "csh", "tcsh", "fish", "busybox", "cmd", "powershell", "pwsh", "wsl"],
  ...["sudo", "doas", "su", "runas", "env", "xargs", "nohup", "setsid", "nice", "ssh", "osascript", "mshta"],
  ...["cscript", "wscript", "rundll32", "regsvr32", "forfiles", "wmic", "conhost", "stdbuf"],
  // Their first argument is a program.
  ...["awk", "gawk", "mawk", "nawk"],
]);
const DELETERS = new Set(["rm", "rmdir", "del", "erase", "rd", "unlink", "shred", "rimraf"]);
/** Only as the program itself: `pnpm format` and `pnpm watch` are common script names. */
const FIRST_WORD_ONLY = new Set([
  ...["format", "mkfs", "dd", "diskpart", "shutdown", "reboot", "halt", "poweroff"],
  ...["time", "timeout", "watch", "parallel", "start"],
]);
/** Short flags that take code from the command line, and flags after which the rest belongs to a named module. */
const INLINE_CODE: ReadonlyArray<{ program: RegExp; short: RegExp; long?: RegExp; ends?: RegExp }> = [
  { program: /^(?:node|nodejs|bun|tsx|ts-node)$/u, short: /[ep]/u, long: /^--(?:eval|print)(?:=|$)/u },
  { program: /^(?:py|python[\d.]*|pypy[\d.]*)$/u, short: /c/u, ends: /^-[A-Za-z]*m/u },
  { program: /^ruby[\d.]*$/u, short: /e/u },
  { program: /^perl[\d.]*$/u, short: /[eE]/u },
  { program: /^php[\d.]*$/u, short: /[rBRE]/u },
];
const PACKAGE_RUNNERS = /^(?:npm|pnpm|npx|pnpx|yarn|bunx)$/u;
const DIRECT_RUNNERS = /^(?:npx|pnpx|bunx)$/u;
const RUNNER_COMMANDS = /^(?:exec|x|dlx)$/u;
/** Longer than anyone reads before approving. It also bounds the word-by-word checks below. */
const MAX_REMEMBERED_COMMAND_LENGTH = 8_192;
/**
 * Git commands that delete, send, or run a program the command line or its settings name. `checkout` is here because
 * `git checkout notes` discards edits when `notes` is a file; `git switch` only takes a branch.
 */
const GIT_ALWAYS_ASKS = new Set([
  ...["push", "send-pack", "clean", "restore", "config", "filter-branch", "foreach", "bisect", "difftool", "mergetool"],
  "checkout",
]);

function programName(token: string): string {
  const base = token.split(/[\\/]/u).at(-1) ?? "";
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|com|ps1)$/u, "");
}

/**
 * Whether the words after an interpreter give it code. Its own flags end at the script it runs, so a word that follows
 * a flag is read as that flag's value and the scan goes on: asking once too often is the safe mistake.
 */
function takesInlineCode(program: string, args: readonly string[]): boolean {
  if (program === "deno") return args.includes("eval");
  if (PACKAGE_RUNNERS.test(program)) {
    const startsProgram = DIRECT_RUNNERS.test(program) || args.some((arg) => RUNNER_COMMANDS.test(arg));
    return args.some((arg) => /^--(?:call|shell-mode)(?:=|$)/u.test(arg) || (startsProgram && /^-[a-z]*c/u.test(arg)));
  }
  const rule = INLINE_CODE.find((candidate) => candidate.program.test(program));
  if (!rule) return false;
  for (const [index, arg] of args.entries()) {
    if (arg === "-" || rule.long?.test(arg)) return true;
    if (!arg.startsWith("-")) {
      if (args[index - 1]?.startsWith("-")) continue;
      return false;
    }
    if (arg.startsWith("--")) continue;
    if (rule.ends?.test(arg)) return false;
    if (rule.short.test(arg.slice(1))) return true;
  }
  return false;
}

function gitAlwaysAsks(args: readonly string[]): boolean {
  const has = (...words: string[]) => args.some((arg) => words.includes(arg));
  return (
    args.some((arg) => GIT_ALWAYS_ASKS.has(arg)) ||
    // `-c` can define an alias that starts a shell, and git accepts shortened long options.
    args.some((arg) => arg === "-c" || /^--(?:config|exec|upload|receive|del)/u.test(arg) || arg.startsWith("ext::")) ||
    (has("reset") && args.some((arg) => arg.startsWith("--h"))) ||
    (has("branch", "tag") && args.some((arg) => /^-[a-z]*d/iu.test(arg))) ||
    (has("stash") && has("drop", "clear")) ||
    (has("switch") && args.some((arg) => /^(?:-f|--f|--disc)/u.test(arg)))
  );
}

/** The program a package runner starts, as in `pnpm exec dd`; `pnpm watch` starts a script, not a program. */
function runnerProgram(program: string, args: readonly string[]): string | undefined {
  if (!PACKAGE_RUNNERS.test(program)) return undefined;
  const start = DIRECT_RUNNERS.test(program) ? 0 : args.findIndex((arg) => RUNNER_COMMANDS.test(arg)) + 1;
  if (start === 0 && !DIRECT_RUNNERS.test(program)) return undefined;
  const started = args.slice(start).find((arg) => !arg.startsWith("-"));
  return started === undefined ? undefined : programName(started);
}

/** Whether these options make a program delete, send, or start something else. */
function optionsAlwaysAsk(program: string, args: readonly string[]): boolean {
  if (program === "git") return gitAlwaysAsks(args);
  if (program === "find") return args.some((arg) => /^-(?:delete|exec|execdir|ok|okdir)$/u.test(arg));
  if (program === "robocopy") return args.some((arg) => /^\/(?:mir|purge|mov|move)$/iu.test(arg));
  if (program === "rsync") return args.some((arg) => /^--(?:del|remove|rsh)|^-[a-z]*e/iu.test(arg));
  return takesInlineCode(program, args);
}

/**
 * Commands that ask every time, whatever was remembered: known ways to delete or `git push`, and anything that starts a shell or
 * another program or runs code given on the command line. This decides only whether an approval may be remembered.
 * It is not a sandbox: a script the command runs can still do any of these.
 */
export function shellCommandAlwaysAsks(command: string): boolean {
  if (command.length > MAX_REMEMBERED_COMMAND_LENGTH) return true;
  let parsed: ReturnType<typeof parseExecFileCommand>;
  try {
    parsed = parseExecFileCommand(command);
  } catch {
    return true;
  }
  const { args } = parsed;
  const names = [parsed.file, ...args].map(programName);
  const program = names[0] ?? "";
  // Any word that names a launcher or a deleter counts, so `npx sh x` and `xargs rm` can't hide behind the first word.
  if (names.some((name) => LAUNCHERS.has(name) || DELETERS.has(name))) return true;
  if (FIRST_WORD_ONLY.has(program) || FIRST_WORD_ONLY.has(runnerProgram(program, args) ?? "")) return true;
  // Code can also arrive as a data: address, as in `node --import data:text/javascript,...`.
  if (args.some((arg) => /(?:^|=)data:/iu.test(arg))) return true;
  // A program counts wherever it is named, so `pnpm exec git push` and `pnpm exec node -e x` ask too.
  return names.some((name, index) => optionsAlwaysAsk(name, args.slice(index)));
}
