import {
  isObsidianTool,
  redactSecretText,
  SECRET_ENV_KEY_PATTERN,
  SECRET_REDACTION_MARKER,
} from "@goatcitadel/contracts";

/**
 * Plain-language wording for failures an operator reads in Chat and the Inbox.
 * The raw error stays in the durable/technical fields; only presentation text
 * goes through here.
 */

// The profile segment may contain spaces ("Jane Doe") when a path separator, a closing quote or the end of the
// text follows it. Unquoted prose after a spaced name can be over-redacted, which is the safe direction.
const WINDOWS_HOME_PATTERN =
  /[A-Za-z]:[\\/]+Users[\\/]+(?:[^\\/:\s'"`<>|]+(?: [^\\/:\s'"`<>|]+)*(?=[\\/'"`<>|]|$)|[^\\/\s'"`<>|]+)/giu;
const POSIX_HOME_PATTERN =
  /(?<![\w.])(?:\/[a-z])?\/(?:home|Users)\/(?:[^/:\s'"`<>|]+(?: [^/:\s'"`<>|]+)*(?=[/'"`<>|]|$)|[^/\s'"`<>|]+)/gu;

/** Replaces home-directory prefixes (which carry the OS username) with `~`. */
export function redactLocalHomePaths(text: string): string {
  return text.replace(WINDOWS_HOME_PATTERN, "~").replace(POSIX_HOME_PATTERN, "~");
}

const TOOL_DISPLAY_NAMES: Record<string, string> = {
  "chat.tool_batch": "Planned steps",
  "time.now": "Read the time",
  "fs.stat": "Check file",
  "file.read_range": "Read part of a file",
  "code.search": "Search code",
  "code.search_files": "Find code files",
  "shell.exec": "Run command",
  "shell.exec_background": "Background command",
  "shell.background_output": "Background command output",
  "fs.read": "Read file",
  "fs.write": "Write file",
  "fs.patch": "Edit file",
  "fs.list": "Browse files",
  "fs.search": "Search files",
  "git.diff": "Review changes",
  "git.status": "Check working tree",
  "tests.run": "Run tests",
  "lint.run": "Check code",
  "build.run": "Build project",
  "browser.search": "Search the web",
  "browser.navigate": "Open page",
  "memory.search": "Search memory",
  "memory.read": "Read memory",
  "documents.create": "Create document",
  "presentations.create": "Create presentation",
  "artifacts.create": "Create artifact",
  "obsidian.search": "Search notes",
  "obsidian.read": "Read note",
  "obsidian.append": "Add to note",
};

const MAX_ERROR_LENGTH = 400;

/** How the policy engine marks the error a tool gave, unlike its own reasons for stopping one. */
const TOOL_ERROR_PREFIX = "execution error: ";

/** Whether a tool ran and gave this error, rather than being stopped by policy. */
export function isToolExecutionError(reason: string | undefined): boolean {
  return reason?.startsWith(TOOL_ERROR_PREFIX) === true;
}

export function stripToolErrorPrefix(reason: string): string {
  return isToolExecutionError(reason) ? reason.slice(TOOL_ERROR_PREFIX.length) : reason;
}

export function describeToolForOperator(toolName: string): string {
  return TOOL_DISPLAY_NAMES[toolName] ?? toolName;
}

/** A variable that holds the credential itself, unlike GOATCITADEL_AUTH_MODE. Its value is hidden whatever it is. */
const HOLDS_CREDENTIAL = /(?:PASSWORD|PASSPHRASE|SECRET|TOKEN|KEY|CREDENTIALS?|COOKIE)$/iu;
/** Shorter values are found in ordinary words, so they are hidden only where they stand alone. */
const MIN_CREDENTIAL_LENGTH = 4;
/** What the other variables hold when they are only settings. Hiding these words would garble the error. */
const SETTING_WORD = /^(?:true|false|none|null|auto|token|basic|bearer|oauth|enabled|disabled)$/iu;

/** A value that can also be a word the shared rules look for, as in "Authorization: Bearer". */
const PLAIN_WORD = /^[a-z_-]+$/iu;

/** One character, or one marker, which stands for at least one character of what it hides. */
const SHOWN_UNIT = /\[REDACTED[^\]]*\]|[^]/gu;

/** How the tool executor marks the place where it cut long command output. */
const OUTPUT_CUT = "…[shell output truncated:";

/** What variables named as credentials hold, longest first. */
function readCredentialValues(): string[] {
  return Object.entries(process.env)
    .filter(([name]) => SECRET_ENV_KEY_PATTERN.test(name) || HOLDS_CREDENTIAL.test(name))
    .map(([name, value]) => ({ name, value: value?.trim() ?? "" }))
    .filter(
      ({ name, value }) =>
        value !== "" &&
        (HOLDS_CREDENTIAL.test(name) || (value.length >= MIN_CREDENTIAL_LENGTH && !SETTING_WORD.test(value))),
    )
    .map(({ value }) => value)
    .sort((left, right) => right.length - left.length);
}

/**
 * Hides credential values, including the short and spaced ones that the shared rule skips. Any run of spaces or line
 * breaks matches any other, since an error can be shown on one line.
 */
function redactCredentialValues(text: string, values: readonly string[]): string {
  return values.reduce((redacted, value) => {
    const pattern = value
      .split(/\s+/u)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
      .join("\\s+");
    const found = value.length < MIN_CREDENTIAL_LENGTH ? `(?<!\\w)${pattern}(?!\\w)` : pattern;
    return redacted.replace(new RegExp(found, "gu"), SECRET_REDACTION_MARKER);
  }, text);
}

/**
 * Home paths go first: the environment holds them too, and `~` reads better than the name of a variable. Plain words go
 * last: hiding "Bearer" any sooner would keep the shared rules from finding the token after it.
 */
function redactForChat(text: string): string {
  const values = readCredentialValues();
  const distinct = values.filter((value) => !PLAIN_WORD.test(value));
  const words = values.filter((value) => PLAIN_WORD.test(value));
  const shared = redactSecretText(redactCredentialValues(redactLocalHomePaths(text), distinct), { env: process.env });
  return redactCredentialValues(shared.value, words);
}

/**
 * The cut in long command output can fall inside a credential, and half of one matches no rule. So the text stops short
 * of the cut by the length of the longest credential. A marker counts as one character there, since it can be longer
 * than what it hides.
 */
function redactBeforeCut(text: string): string {
  const cut = text.indexOf(OUTPUT_CUT);
  if (cut < 0) return redactForChat(text);
  const longest = readCredentialValues()[0]?.length ?? 0;
  const units = redactForChat(text.slice(0, cut).trimEnd()).match(SHOWN_UNIT) ?? [];
  return `${units.slice(0, Math.max(0, units.length - longest)).join("")}…`;
}

function shorten(text: string): string {
  return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH)}…` : text;
}

/** The error in one line, safe to show in Chat: no secret, and no profile name in a path. */
function describeRawError(message: string): string {
  const flattened = stripToolErrorPrefix(message)
    .replace(/^blocked: /u, "")
    .replace(/\s+/gu, " ")
    .trim();
  return shorten(redactBeforeCut(flattened));
}

/** A short cause an operator can act on, without paths or error codes. */
export function describeFailureCause(message: string): string | undefined {
  if (/\bENOENT\b|no such file or directory/iu.test(message)) return "the file or folder doesn't exist";
  if (/\bEACCES\b|\bEPERM\b|permission denied|operation not permitted/iu.test(message)) {
    return "permission was denied";
  }
  if (/\bETIMEDOUT\b|timed out|timeout/iu.test(message)) return "it timed out";
  if (/\bENOSPC\b|no space left/iu.test(message)) return "the disk is full";
  if (/\bEBUSY\b|resource busy|\bEEXIST\b/iu.test(message)) return "the file or folder is in use or already exists";
  return undefined;
}

export function buildPlainApprovedToolFailureText(
  toolName: string,
  failure: { message: string; kind: string },
): string {
  const subject = `The approved action (${describeToolForOperator(toolName)})`;
  if (failure.kind === "manual_reconciliation") {
    return `${subject} may have partly run and needs manual reconciliation. Check the target system before trying again.`;
  }
  // What the note tools say is written for the person reading it.
  if (isObsidianTool(toolName) && isToolExecutionError(failure.message)) {
    return shorten(redactBeforeCut(stripToolErrorPrefix(failure.message)));
  }
  const cause = describeFailureCause(failure.message);
  const error = describeRawError(failure.message);
  return [`${subject} didn't work${cause ? ` because ${cause}` : ""}.`, error && `The error was: ${error}`]
    .filter(Boolean)
    .join(" ");
}
