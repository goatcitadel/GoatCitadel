import { canonicalJsonString, ConflictError, type ChatLearnedSkillSectionChange } from "@goatcitadel/contracts";
import { parseSkillMarkdown } from "@goatcitadel/skills";
import { validateWorkflowSkillDraft, WORKFLOW_SKILL_SECTIONS } from "./workflow-skill-draft-validation.js";

/** A learned skill in use, as a background review may read it. */
export interface ImprovableSkill {
  candidateId: string;
  versionId: string;
  markdown: string;
}

export interface SkillTextEdit {
  find: string;
  replace: string;
}

export const MAX_SKILL_EDITS = 5;
/** The same limit a new draft has. */
export const MAX_IMPROVED_SKILL_CHARS = 8_000;

/** Undefined unless every edit names text that is there exactly once, so a guess can never land in the wrong place. */
export function applySkillEdits(markdown: string, edits: readonly SkillTextEdit[]): string | undefined {
  if (edits.length === 0 || edits.length > MAX_SKILL_EDITS) return undefined;
  let next = markdown;
  for (const { find, replace } of edits) {
    if (!find.trim() || find === replace) return undefined;
    const at = next.indexOf(find);
    if (at < 0 || next.indexOf(find, at + 1) >= 0) return undefined;
    next = next.slice(0, at) + replace + next.slice(at + find.length);
  }
  return next;
}

/** An improvement changes what a skill says, never its name or what it may use. Throws when it does more or nothing. */
export function assertSkillImprovement(base: string, next: string) {
  if (next.length > MAX_IMPROVED_SKILL_CHARS) throw new ConflictError({ message: "The improved skill is too long." });
  const required = WORKFLOW_SKILL_SECTIONS.filter((section) => hasSection(base, section));
  const validation = validateWorkflowSkillDraft(next, required);
  if (fixedSettings(base) !== fixedSettings(next))
    throw new ConflictError({ message: "An improvement can't change a skill's name, tools or settings." });
  if (describeSkillChanges(base, next).length === 0)
    throw new ConflictError({ message: "This improvement changes nothing." });
  return validation;
}

interface SkillLine {
  section: string;
  text: string;
  /** What makes two lines the same: everything but a step's number. */
  key: string;
}

/**
 * Every line removed or added, headings included, under the section it is in. Only a step's new number is left out: the
 * operator decides on this, so nothing else the model would read may be missing.
 */
export function describeSkillChanges(base: string, next: string): ChatLearnedSkillSectionChange[] {
  const { removed, added } = diffLines(readLines(base), readLines(next));
  const textsIn = (lines: readonly SkillLine[], section: string) =>
    lines.filter((line) => line.section === section).map(({ text }) => text);
  return [...new Set([...removed, ...added].map(({ section }) => section))].map((section) => ({
    section,
    removed: textsIn(removed, section),
    added: textsIn(added, section),
  }));
}

function hasSection(markdown: string, section: string): boolean {
  return new RegExp(`^## ${section}\\s*$`, "imu").test(markdown);
}

function fixedSettings(markdown: string): string {
  const { description: _description, ...rest } = parseSkillMarkdown(markdown).frontmatter;
  return canonicalJsonString(rest);
}

function readLines(markdown: string): SkillLine[] {
  const { frontmatter, body } = parseSkillMarkdown(markdown);
  const { description } = frontmatter;
  let section = "Introduction";
  const lines = body.split(/\r?\n/u).flatMap((line): SkillLine[] => {
    const heading = /^## +(.+?)\s*$/u.exec(line)?.[1];
    if (heading) section = heading;
    const text = heading ? `Heading “${heading}”` : plainLine(line);
    return text ? [{ section, text, key: line.trimEnd().replace(/^(\s*)\d+[.)]\s+/u, "$11. ") }] : [];
  });
  return [{ section: "Description", text: description, key: `description: ${description}` }, ...lines];
}

/** Without the step number, bullet or heading marks. */
const plainLine = (line: string) => line.trim().replace(/^(?:\d+[.)]|[-*+]|#+)\s+/u, "");

function diffLines(before: readonly SkillLine[], after: readonly SkillLine[]) {
  const same = (i: number, j: number) => before[i]!.key === after[j]!.key;
  // common[i][j]: the most lines before[i..] and after[j..] share, in order. Both texts have at most 8,000 characters.
  const common = Array.from({ length: before.length + 1 }, () => new Uint16Array(after.length + 1));
  for (let i = before.length - 1; i >= 0; i--)
    for (let j = after.length - 1; j >= 0; j--)
      common[i]![j] = same(i, j) ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
  const removed: SkillLine[] = [];
  const added: SkillLine[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && same(i, j)) {
      i++;
      j++;
    } else if (j >= after.length || (i < before.length && common[i + 1]![j]! >= common[i]![j + 1]!)) {
      removed.push(before[i++]!);
    } else {
      added.push(after[j++]!);
    }
  }
  return { removed, added };
}
