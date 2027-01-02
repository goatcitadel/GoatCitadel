import {
  AGENT_TEMPLATES,
  BUILTIN_AGENT_PROFILES,
  type AgentDraftSuggestion,
  type AgentFileReview,
  type AgentIcon,
  type AgentProfileRecord,
  type AgentTint,
} from "@goatcitadel/contracts";
import { draftFromAgent, draftFromRole, EMPTY_DRAFT, type AgentDraft } from "../agent-draft";
import { agentLook } from "../agent-view";

export interface StartingTemplate {
  id: string;
  name: string;
  summary: string;
  look: { icon: AgentIcon; tint: AgentTint };
  draft: AgentDraft;
}

/** What a person would use each built-in role for. */
const BUILTIN_USES: Readonly<Record<string, string>> = {
  architect: "Compare designs and plan a migration with a way back.",
  coder: "Make a scoped fix with checks.",
  qa: "Reproduce a failure and give a verdict.",
  ops: "Check health and plan a safe rollout.",
  researcher: "Trace claims to primary sources.",
  product: "Cut a goal down to a testable first release.",
  assistant: "Prepare drafts, briefings and schedules.",
  memory_maintainer: "Reconcile saved memories.",
};

/** The built-in roles. Their own name stays theirs, so the new agent needs one. */
export const BUILTIN_TEMPLATES: readonly StartingTemplate[] = BUILTIN_AGENT_PROFILES.map((seed) => {
  const look = agentLook({ roleId: seed.roleId, isBuiltin: true });
  return {
    id: seed.roleId,
    name: seed.name.replace(/ Goat$/u, ""),
    summary: BUILTIN_USES[seed.roleId] ?? seed.summary,
    look,
    draft: { ...draftFromRole(seed.roleId), ...look },
  };
});

export const MORE_TEMPLATES: readonly StartingTemplate[] = AGENT_TEMPLATES.map(
  ({ id, name, title, summary, specialties, appearance, specialist }) => ({
    id,
    name,
    summary,
    look: appearance,
    draft: { ...EMPTY_DRAFT, ...appearance, name, title, summary, specialties: specialties.join(", "), specialist },
  }),
);

/** The settings as the Gateway read them from a file, under an ID nobody uses here. */
export const draftFromFile = ({ config, freeRoleId }: AgentFileReview): AgentDraft => ({
  ...draftFromAgent({ ...config, roleId: freeRoleId } as unknown as AgentProfileRecord),
  imported: true,
});

export const draftFromSuggestion = ({
  name,
  title,
  summary,
  specialties,
  appearance,
  specialist,
}: AgentDraftSuggestion): AgentDraft => ({
  ...EMPTY_DRAFT,
  ...appearance,
  name,
  title,
  summary,
  specialties: specialties.join(", "),
  specialist,
});
