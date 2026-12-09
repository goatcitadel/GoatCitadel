import { createHash } from "node:crypto";

export interface LearnedSkillTextInput {
  title: string;
  correction: string;
  targetKey: string;
}

/** What a `/learn` candidate says in its SKILL.md and its review records. */
export interface LearnedSkillText {
  markdown: string;
  candidateSummary: string;
  proposalSummary: string;
  evaluationRequired: boolean;
}

const LEGACY_NOT_CALLABLE = "- This candidate is not callable in its current lifecycle state.";

export function learnedSkillText({ title, correction, targetKey }: LearnedSkillTextInput): LearnedSkillText {
  return {
    markdown: [
      "---",
      `name: ${learnedSkillName(targetKey)}`,
      `description: ${yamlScalar(`How the operator wants this done: ${title}`)}`,
      "---",
      "",
      `# ${title}`,
      "",
      "## When to use",
      "",
      `Use for requests about this topic: ${title}`,
      "",
      "## Instructions",
      "",
      correction,
      "",
      "## Boundaries",
      "",
      "- The operator's current request comes first when it asks for something different.",
      "- This skill adds no tools or permissions. Normal policy and approval checks apply.",
      "",
    ].join("\n"),
    candidateSummary: "Learned from your corrections in separate chats. It stays off until it is switched on.",
    proposalSummary: "A skill learned from your corrections. It stays off until it is switched on.",
    evaluationRequired: false,
  };
}

/**
 * The text candidates were staged with before they could be switched on. Kept exactly, so a replay still matches the
 * stored files. It tells the model not to use the skill, so such a candidate never loads.
 */
export function legacyLearnedSkillText({ title, correction, targetKey }: LearnedSkillTextInput): LearnedSkillText {
  return {
    markdown: [
      "---",
      `name: learned-${sha256(targetKey).slice(0, 12)}`,
      `description: Governed candidate instructions for ${yamlScalar(title)}; review is required before use.`,
      "---",
      "",
      `# ${title}`,
      "",
      "## When to use",
      "",
      "Use only after this inactive candidate has completed separate evaluation, approval, and promotion.",
      "",
      "## Instructions",
      "",
      correction,
      "",
      "## Boundaries",
      "",
      LEGACY_NOT_CALLABLE,
      "- This candidate does not create or update durable memory.",
      "- Any future activation remains subject to normal policy and approval checks.",
      "",
    ].join("\n"),
    candidateSummary:
      "Governed correction-derived candidate; inactive until separate evaluation, approval, and promotion.",
    proposalSummary: "Inactive learned skill candidate awaiting separate evaluation, approval, and promotion.",
    evaluationRequired: true,
  };
}

export function isLegacyLearnedSkillMarkdown(markdown: string): boolean {
  return markdown.split("\n").includes(LEGACY_NOT_CALLABLE);
}

function learnedSkillName(targetKey: string): string {
  const slug = targetKey
    .replace(/^skill:/u, "")
    .replace(/[^a-z0-9-]/gu, "")
    .slice(0, 48)
    .replace(/-+$/u, "");
  return `learned-${slug || sha256(targetKey).slice(0, 12)}`;
}

function yamlScalar(value: string): string {
  return JSON.stringify(value.replace(/[\r\n]+/gu, " "));
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
