import {
  NotFoundError,
  ValidationError,
  type CapabilityCatalogEntry,
  type SkillActivationDecision,
  type SkillListItem,
  type SkillTestTarget,
} from "@goatcitadel/contracts";
import { logger } from "@goatcitadel/gateway-core";
import type { ChatFeatureAdmissionHost } from "../chat-feature-admission-service.js";
import {
  activateSkillsForRequest,
  skillInstructionBudgetTokens,
  type ActivatedSkills,
} from "../chat-skill-activation.js";
import {
  GuidanceSecurityBlockedError,
  renderGovernedSkillInstructions,
  SkillInstructionBudgetExceededError,
  SkillSecurityBlockedError,
} from "../governed-skill-instruction-service.js";

const log = logger.child("skill-tests");

const OFF = "This skill is off. Switch it on, then run its tests.";
const NOT_USABLE = "The AI can't use this skill yet, so its tests can't run.";
const LEFT_OUT = "This workspace's skill choices leave this skill out, so its tests can't run here.";
const SKILLS_IN_CHAT_OFF = "Skills in Chat is turned off, so tests can't run. Turn it on first.";
const SKILL_INSTRUCTIONS_OFF = "This GoatCitadel was started without skill instructions, so tests can't run.";
const UNSAFE_SKILL =
  "Chat's security check stops the instructions of this skill, so its tests can't run. Read them, and switch the skill off if you don't trust it.";
const TOO_LONG = "The instructions of this skill are too long for Chat, so its tests can't run. Shorten them first.";
const TOO_LONG_FOR_MODEL =
  "The instructions of this skill are too long for this model. Pick a model that reads more at once.";
const FILES_CHANGED =
  "GoatCitadel couldn't read this skill's files the way they were approved. Close the skill, open it again and check what changed.";

/** Chat's own view of the skills, and two reads for one skill. */
export interface SkillTestSkills extends Pick<
  ChatFeatureAdmissionHost,
  "isFeatureEnabled" | "listCallable" | "listLifecycle" | "listLoadedSkills" | "contextDocs"
> {
  /** Every skill the workspace has, whatever its state. */
  listSkills(workspaceId: string): Promise<SkillListItem[]>;
  /** What Chat would use for a message that names this skill and nothing else. */
  selectNamedSkill(skillId: string, workspaceId: string): Promise<SkillActivationDecision>;
}

export interface SkillInstructions {
  text: string;
  /** The version of the skill's files that the text comes from. */
  treeSha256?: string;
}

export interface OpenSkill {
  /** What Chat would give the model for this request and this skill. Refuses, in plain words, what Chat would refuse. */
  instructionsFor(request: string, contextWindow: number | undefined): SkillInstructions;
}

export async function findSkill(
  skills: Pick<SkillTestSkills, "listSkills">,
  { workspaceId, skillId }: SkillTestTarget,
): Promise<SkillListItem> {
  const skill = (await skills.listSkills(workspaceId)).find((item) => item.skillId === skillId);
  if (!skill) throw new NotFoundError({ entity: "Skill", id: skillId });
  return skill;
}

/** Reads the skill as it is now. Refuses one that Chat can't use in this workspace. */
export async function openSkill(skills: SkillTestSkills, target: SkillTestTarget): Promise<OpenSkill> {
  const { workspaceId, skillId } = target;
  const skill = await findSkill(skills, target);
  if (skill.state === "disabled") throw refusal(OFF);
  if (!(await skills.isFeatureEnabled("chatSkillInstructionsV1Enabled"))) throw refusal(SKILLS_IN_CHAT_OFF);
  const [decision, callable, lifecycleRows, loadedSkills] = await Promise.all([
    skills.selectNamedSkill(skillId, workspaceId),
    skills.listCallable(workspaceId),
    skills.listLifecycle(),
    skills.listLoadedSkills(workspaceId),
  ]);
  if (!decision.selected.some((entry) => entry.skillId === skillId)) {
    throw refusal(whyNotUsable(skill, decision, callable));
  }
  const contextDocs = skills.contextDocs?.(workspaceId);
  return {
    instructionsFor: (request, contextWindow) => {
      let activated: ActivatedSkills | undefined;
      try {
        activated = activateSkillsForRequest({ content: request, decision, callable, lifecycleRows, contextDocs });
        const { activatedSkills: receipts, trustedSkills } = activated;
        const maxTokens = skillInstructionBudgetTokens(receipts, contextWindow);
        const text = renderGovernedSkillInstructions({
          receipts,
          trustedSkills,
          loadedSkills,
          lifecycleRows,
          maxTokens,
          contextDocs,
        });
        if (!text) throw refusal(SKILL_INSTRUCTIONS_OFF);
        return { text, treeSha256: receipts.find((receipt) => receipt.skillId === skillId)?.treeSha256 };
      } catch (error) {
        throw error instanceof ValidationError ? error : refusal(whyRefused(error, skillId, activated));
      }
    },
  };
}

function refusal(message: string): ValidationError {
  return new ValidationError({ message });
}

function whyNotUsable(
  skill: SkillListItem,
  { blocked }: SkillActivationDecision,
  callable: CapabilityCatalogEntry[],
): string {
  if (!callable.some((entry) => entry.skillId === skill.skillId)) return skill.callable ? LEFT_OUT : NOT_USABLE;
  const reasons = blocked.filter((entry) => entry.skill === skill.name).map(({ reason }) => reason);
  const missing = reasons.map((reason) => /^missing dependency: (.+)$/u.exec(reason)?.[1]).find(Boolean);
  if (missing) return `This skill needs the skill "${missing}", which the AI can't use here.`;
  return reasons.length > 0 ? "This skill needs another skill that the AI can't use here." : NOT_USABLE;
}

/** Chat's own reasons in plain words. What can't be said that way goes to the log. */
function whyRefused(error: unknown, skillId: string, activated: ActivatedSkills | undefined): string {
  if (error instanceof SkillSecurityBlockedError) return UNSAFE_SKILL;
  if (error instanceof GuidanceSecurityBlockedError) {
    return `Chat's security check stops this workspace's ${String(error.details?.fileName)}, which goes with this skill. Edit it in Settings › Workspaces › Design context.`;
  }
  if (error instanceof SkillInstructionBudgetExceededError) {
    const most = skillInstructionBudgetTokens(activated?.activatedSkills ?? [], Number.MAX_SAFE_INTEGER);
    return Number(error.details?.estimatedTokens) > most ? TOO_LONG : TOO_LONG_FOR_MODEL;
  }
  log.warn("a skill's instructions couldn't be read for its tests", { skillId, error });
  return FILES_CHANGED;
}
