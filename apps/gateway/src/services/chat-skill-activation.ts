import { IMPECCABLE_SKILL_ID } from "@goatcitadel/skills";
import type {
  CapabilityCatalogEntry,
  ChatTurnCapabilityActivatedSkill,
  ChatTurnCapabilityTrustedSkill,
  SkillActivationDecision,
  SkillLifecycleRecord,
} from "@goatcitadel/contracts";
import { detectDocumentArtifactIntent, detectPresentationArtifactIntent } from "./chat-artifact-intent.js";
import { buildTrustedSkillSnapshot } from "./chat-turn-capability-profile-service.js";
import {
  buildGovernedActivatedSkillReceipts,
  estimateGovernedSkillTokensFromBytes,
  type SkillContextDocReader,
} from "./governed-skill-instruction-service.js";

export interface ActivatedSkills {
  trustedSkills: ChatTurnCapabilityTrustedSkill[];
  activatedSkills: ChatTurnCapabilityActivatedSkill[];
}

/** The skills a request uses, with the modules it needs of each. Chat and a skill's own tests both start from this. */
export function activateSkillsForRequest(request: {
  content: string;
  decision: SkillActivationDecision;
  callable: CapabilityCatalogEntry[];
  lifecycleRows: SkillLifecycleRecord[];
  contextDocs?: SkillContextDocReader;
}): ActivatedSkills {
  const { content, decision, callable, lifecycleRows, contextDocs } = request;
  const selectedIds = new Set(
    decision.selected.filter((skill) => !skill.requiresConfirmation).map((skill) => skill.skillId),
  );
  const trustedSkills = buildTrustedSkillSnapshot(
    callable.filter((entry) => entry.skillId && selectedIds.has(entry.skillId)),
    lifecycleRows,
  );
  const activatedSkills = buildGovernedActivatedSkillReceipts({
    content,
    artifactIntent: {
      presentation: detectPresentationArtifactIntent(content),
      document: detectDocumentArtifactIntent(content),
    },
    contextDocs,
    decision,
    trustedSkills,
    lifecycleRows,
  });
  return { trustedSkills, activatedSkills };
}

/** How many tokens of a model's context the instructions of these skills may take. */
export function skillInstructionBudgetTokens(
  skills: readonly { skillId: string; instructionBytes: number }[],
  contextWindow: number | undefined,
): number {
  // The bundled design modules alone exceed 4,096 tokens. Allow only their verified bytes
  // above the ordinary allowance, within the model share and the feature reference ceiling.
  const design = skills.find((skill) => skill.skillId === IMPECCABLE_SKILL_ID);
  const allowance = 4_096 + estimateGovernedSkillTokensFromBytes(design?.instructionBytes ?? 0);
  return Math.max(1, Math.min(allowance, 32_768, Math.floor((contextWindow ?? 8_192) / 8)));
}
