export interface BudgetedSkill {
  readonly skillId: string;
  readonly name: string;
  readonly confidence: number;
  readonly reasons: readonly string[];
  readonly requires: readonly string[];
}

/**
 * Keeps the skills the operator named, then adds automatic matches from the most confident down, each with its
 * dependencies, as long as everything still fits. Named skills are kept even when they are too large together, so the
 * caller can report that.
 */
export async function keepSkillsWithinBudget<T extends BudgetedSkill>(
  skills: readonly T[],
  fits: (skills: readonly T[]) => Promise<boolean>,
): Promise<readonly T[]> {
  if (await fits(skills)) return skills;
  let kept = withDependencies(
    skills.filter((skill) => skill.reasons.includes("explicit")),
    skills,
  );
  const automatic = skills
    .filter((skill) => !kept.includes(skill) && !skill.reasons.includes("dependency"))
    .sort((left, right) => right.confidence - left.confidence);
  for (const skill of automatic) {
    const candidate = withDependencies([...kept, skill], skills);
    if (await fits(candidate)) kept = candidate;
  }
  return kept;
}

/** The chosen skills and everything they need, in the original order. */
function withDependencies<T extends BudgetedSkill>(chosen: readonly T[], skills: readonly T[]): readonly T[] {
  const needed = new Set<T>(chosen);
  for (const skill of needed) {
    for (const required of skills) {
      if (skill.requires.includes(required.name) || skill.requires.includes(required.skillId)) needed.add(required);
    }
  }
  return skills.filter((skill) => needed.has(skill));
}
