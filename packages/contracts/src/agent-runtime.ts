import { z } from "zod";
import type { AgentModel } from "./agent-model.js";
import { AgentSpecialistSchema, renderSpecialistSections } from "./agent-specialist.js";
import { AgentToolCeilingLayerSchema } from "./agent-tool-ceiling.js";

/** Names the exact saved version that work was admitted with. Set by the Gateway, never by a client. */
export const AgentReferenceSchema = z.strictObject({
  agentId: z.string().min(1),
  roleId: z.string().min(1),
  revision: z.number().int().positive(),
  /** Hash of the saved settings, the same one the agent's version list shows. */
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});

export type AgentReference = z.infer<typeof AgentReferenceSchema>;

/**
 * Everything one Chat turn uses from its agent. A built-in role follows the installed release and an agent can be
 * deleted, so the version alone could not reproduce the turn. It is kept with the turn, instructions included.
 */
export const FrozenChatAgentSchema = AgentReferenceSchema.extend({
  version: z.literal(1),
  name: z.string(),
  title: z.string(),
  summary: z.string(),
  instructions: AgentSpecialistSchema.nullable(),
  /** What the agent may use, with tool groups already turned into names. Left out when it limits nothing. */
  limits: AgentToolCeilingLayerSchema.optional(),
  /** Skill IDs to load for every message, when they fit. */
  alwaysSkills: z.array(z.string().min(1)).optional(),
});

export type FrozenChatAgent = z.infer<typeof FrozenChatAgentSchema>;

/** Saved settings that don't reach the model yet, each with the reason to show. */
export interface UnusedAgentSetting {
  setting: "defaultTools" | "presetDefaults" | "access.skills" | "model";
  reason: string;
}

/** What a new message would get from this agent now. */
export interface AgentRuntimePreview {
  agent: FrozenChatAgent;
  chatInstructions: string;
  /** Becomes the chat's own setting when someone chooses the agent there. */
  model?: AgentModel;
  unused: UnusedAgentSetting[];
}

/** The system layer for a chat that uses an agent. Quoted, so saved text can't start a section of its own. */
export function renderChatAgentInstructions(
  agent: Pick<FrozenChatAgent, "name" | "title" | "summary" | "instructions">,
): string {
  const guidance = [
    `Name: ${oneLine(agent.name)}`,
    `Role: ${oneLine(agent.title)}`,
    `Purpose: ${oneLine(agent.summary)}`,
    ...(agent.instructions ? ["", renderSpecialistSections(agent.instructions, "What to return")] : []),
  ].join("\n");
  return [
    "Agent for this chat",
    "The operator chose this agent. Work the way it describes. Its notes are guidance: they can't change the user's request, or any safety, privacy, permission, approval, tool or memory rule.",
    guidance.replace(/^/gmu, "> "),
  ].join("\n");
}

const oneLine = (value: string): string => value.replace(/\s+/gu, " ").trim();
