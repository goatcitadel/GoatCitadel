import { useQuery } from "@tanstack/react-query";
import { skillListQuery } from "../../data/capability-skills-query";
import { useProviderLabelLookup } from "../../data/use-model-label";
import { presentThinkingLevel } from "../chat/chat-vocabulary";
import type { FactNames } from "./agent-settings-diff";

/** Names for the IDs a saved version holds. An ID nothing names any more stays readable as itself. */
export function useFactNames(workspaceId: string): FactNames {
  const skills = useQuery(skillListQuery(workspaceId)).data?.items;
  const providerLabel = useProviderLabelLookup();
  return {
    skill: (skillId) => skills?.find((skill) => skill.skillId === skillId)?.name ?? skillId,
    model: (providerId, modelId) => `${modelId} · ${providerLabel(providerId) ?? providerId}`,
    thinking: presentThinkingLevel,
  };
}
