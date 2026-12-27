import type { OperatorProfileFact } from "@goatcitadel/contracts";

/** Where "Your work" is kept among the facts about the person using this workspace. */
export const WORK_PASSPORT_SOURCE_PREFIX = "work-passport:";
export const WORK_PASSPORT_ROLE_SOURCE = `${WORK_PASSPORT_SOURCE_PREFIX}role`;
export const WORK_PASSPORT_DOMAIN_SOURCE_PREFIX = `${WORK_PASSPORT_SOURCE_PREFIX}domain:`;

const isField = (fact: OperatorProfileFact) => Boolean(fact.sourceRef?.startsWith(WORK_PASSPORT_DOMAIN_SOURCE_PREFIX));

/** The facts as the model reads them: a bare "sales" or "human_resources" would say nothing on its own. */
export function describeWorkPassportFacts(facts: readonly OperatorProfileFact[]): OperatorProfileFact[] {
  const fields = facts.filter(isField).map((fact) => fact.content.trim().replaceAll("_", " "));
  const others = facts
    .filter((fact) => !isField(fact))
    .map((fact) =>
      fact.sourceRef === WORK_PASSPORT_ROLE_SOURCE
        ? { ...fact, content: `What they do: ${fact.content.trim()}` }
        : fact,
    );
  if (fields.length === 0) return others;
  return [...others, { kind: "fact", content: `Fields they know well: ${fields.join(", ")}`, confidence: 1 }];
}
