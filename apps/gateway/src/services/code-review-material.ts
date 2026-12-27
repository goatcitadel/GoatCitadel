import { createHash } from "node:crypto";
import { SECRET_REDACTION_MARKER, redactSecretText, type ReviewOmittedFile } from "@goatcitadel/contracts";
import { estimateTokensFromText } from "@goatcitadel/memory-core";
import type { ChangeReading } from "./project-changes.js";

const SNIPPET_LINES = 24;
const PRIVATE_KEY_EDGE = /(-----(?:BEGIN|END) [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----)/u;

interface PatchLine {
  mark: string;
  /** The line's place in the file as it is now, or as it was when the file is gone. A replaced line has none. */
  number?: number;
  text: string;
}

export interface ReviewedFile {
  path: string;
  /** The path as the models see it. */
  name: string;
  hunks: PatchLine[][];
  text: string;
  tokens: number;
}

export interface ReviewMaterial {
  files: ReviewedFile[];
  omittedFiles: ReviewOmittedFile[];
  deletedFiles: string[];
  diffHash: string;
}

interface HeldPatch {
  path: string;
  patch: string;
  deleted: boolean;
  tokens: number;
}

/** Turns the changes into the text that models read: numbered, with secrets masked, and no longer than the budget. */
export async function collectReviewMaterial(
  readings: AsyncIterable<ChangeReading>,
  headSha: string,
  tokenBudget: number,
): Promise<ReviewMaterial> {
  const hash = createHash("sha256").update(headSha);
  const omittedFiles: ReviewOmittedFile[] = [];
  const deletedFiles: string[] = [];
  let held: HeldPatch[] = [];
  for await (const reading of readings) {
    const { path } = reading.file;
    hash.update(JSON.stringify([path, reading.omitted ?? null, reading.omitted ? null : reading.patch]));
    if (reading.omitted) {
      omittedFiles.push({ path, reason: reading.omitted });
      continue;
    }
    const { patch, deleted } = reading;
    if (deleted) deletedFiles.push(path);
    // Dropping what can't fit as it arrives keeps a folder full of long files out of memory.
    const fitted = fitWithin([...held, { path, patch, deleted, tokens: estimateTokensFromText(patch) }], tokenBudget);
    held = fitted.kept;
    omittedFiles.push(...fitted.omitted);
  }
  const fitted = fitWithin(held.map(renderFile), tokenBudget);
  return {
    files: fitted.kept.sort(byPath),
    omittedFiles: [...omittedFiles, ...fitted.omitted].sort(byPath),
    deletedFiles: deletedFiles.sort(),
    diffHash: hash.digest("hex"),
  };
}

/** The lines of the changes that a finding names, with the lines they replaced. Undefined when they show none of them. */
export function snippetOf(file: ReviewedFile, startLine: number, endLine: number): string | undefined {
  const isNamed = ({ number }: PatchLine) => number !== undefined && number >= startLine && number <= endLine;
  const hunk = file.hunks.find((lines) => lines.some(isNamed));
  if (!hunk) return undefined;
  let first = hunk.findIndex(isNamed);
  while (hunk[first - 1]?.mark === "-") first -= 1;
  const last = hunk.length - 1 - [...hunk].reverse().findIndex(isNamed);
  let end = last + 1;
  while (hunk[end]?.mark === "-") end += 1;
  // Removed lines that new ones replace belong to those new lines, which the finding doesn't name.
  if (hunk[end]?.mark === "+") end = last + 1;
  const lines = hunk.slice(first, end).map(({ mark, text }) => `${mark}${text}`);
  return (lines.length > SNIPPET_LINES ? [...lines.slice(0, SNIPPET_LINES), "…"] : lines).join("\n");
}

/** Leaves out the longest files until the rest fits, which keeps as many files as possible. */
function fitWithin<T extends { path: string; tokens: number }>(
  files: T[],
  tokenBudget: number,
): { kept: T[]; omitted: ReviewOmittedFile[] } {
  let total = files.reduce((sum, file) => sum + file.tokens, 0);
  const omitted = new Set<T>();
  if (total > tokenBudget) {
    for (const file of [...files].sort((left, right) => right.tokens - left.tokens)) {
      if (total <= tokenBudget) break;
      omitted.add(file);
      total -= file.tokens;
    }
  }
  return {
    kept: files.filter((file) => !omitted.has(file)),
    omitted: [...omitted].map(({ path }) => ({ path, reason: "too_large" })),
  };
}

function renderFile({ path, patch, deleted }: HeldPatch): ReviewedFile {
  const name = spellOutHidden(path);
  const hunks = parseHunks(patch, deleted).map(maskSecrets);
  const text = [
    `File: ${name}${deleted ? " (deleted)" : ""}`,
    ...hunks.flatMap((hunk) => ["@@", ...hunk.map(renderLine)]),
    ...(hunks.length === 0 ? ["No changed lines."] : []),
    "",
  ].join("\n");
  return { path, name, hunks, text, tokens: estimateTokensFromText(text) };
}

function renderLine({ mark, number, text }: PatchLine): string {
  return `${mark}${String(number ?? "").padStart(5)} | ${text}`;
}

function parseHunks(patch: string, deleted: boolean): PatchLine[][] {
  const hunks: PatchLine[][] = [];
  let before = 0;
  let after = 0;
  for (const line of patch.replace(/\n$/u, "").split("\n")) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(line);
    if (header) {
      before = Number(header[1]);
      after = Number(header[2]);
      hunks.push([]);
      continue;
    }
    // Git prints an empty unchanged line without its mark when `diff.suppressBlankEmpty` is on.
    const mark = line[0] ?? " ";
    if (mark === "\\") continue;
    hunks.at(-1)?.push({
      mark,
      number: deleted ? before : mark === "-" ? undefined : after,
      text: spellOutHidden(line.slice(1).replace(/\r$/u, "")),
    });
    if (mark !== "+") before += 1;
    if (mark !== "-") after += 1;
  }
  return hunks;
}

/** Characters that break a line or reverse its order are spelled out, so that no line can pose as another one. */
export function spellOutHidden(text: string): string {
  return text.replace(
    /(?!\t)[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu,
    (character) => `<U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`,
  );
}

function maskSecrets(hunk: PatchLine[]): PatchLine[] {
  const lines = maskPrivateKeys(hunk.map(({ text }) => text).join("\n"));
  const redacted = redactSecretText(lines).value.split("\n");
  // A value that runs over several lines comes back as one line. Then only lines that came through whole are kept.
  const whole = new Set(redacted);
  const masked =
    redacted.length === hunk.length
      ? redacted
      : lines.split("\n").map((line) => (whole.has(line) ? line : SECRET_REDACTION_MARKER));
  return hunk.map((line, index) => ({ ...line, text: masked[index]! }));
}

/** The shared redaction leaves private keys alone. A hunk may start or end inside one, so one edge is enough to mask. */
function maskPrivateKeys(text: string): string {
  const parts = text.split(PRIVATE_KEY_EDGE);
  return parts
    .map((part, index) =>
      index % 2 === 0 && (parts[index - 1]?.startsWith("-----BEGIN") || parts[index + 1]?.startsWith("-----END"))
        ? part.replace(/[^\n]+/gu, SECRET_REDACTION_MARKER)
        : part,
    )
    .join("");
}

function byPath(left: { path: string }, right: { path: string }): number {
  return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
}
