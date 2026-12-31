import { createHash } from "node:crypto";
import {
  agentConfigFromProfile,
  canonicalJsonString,
  ConflictError,
  DelegatedSpecialistSchema,
  renderChatAgentInstructions,
  type AgentConfig,
  type AgentProfileRecord,
  type AgentReference,
  type AgentRuntimePreview,
  type DelegatedSpecialist,
  type FrozenChatAgent,
  type UnusedAgentSetting,
} from "@goatcitadel/contracts";
import { checkSpecialistInstructions, findUnsafeAgentText } from "./agent-specialist-service.js";

/**
 * The only code that turns a saved agent into what a model receives. Chat, delegation and the preview all use it, so
 * they can't disagree. It returns guidance and the version it came from. It never returns tools, grants or a model.
 */
export interface AgentProfileReader {
  find(agentId: string): Promise<AgentProfileRecord | undefined>;
}

export interface AgentRoleReader {
  getByRoleId(roleId: string): Promise<AgentProfileRecord | undefined>;
}

export interface DelegatedAgent {
  /** Missing when this release can't read the saved settings, which then have no version either. */
  reference?: AgentReference;
  /** Missing when the profile has no instructions. */
  specialist?: DelegatedSpecialist;
}

/** Trying again gives the same answer until someone changes the agent or the chat's choice. */
export class ChatAgentUnavailableError extends ConflictError {}

/** The name, title and summary have no limit of their own, and the frozen copy shares 64 KiB with the turn's other evidence. */
const MAX_CHAT_AGENT_CHARS = 8_000;

/** Reads the agent as it is now. A turn that can't use the chosen agent stops, so its answer never comes from another one. */
export async function resolveChatAgent(profiles: AgentProfileReader, agentId: string): Promise<FrozenChatAgent> {
  return (await previewAgentRuntime(profiles, agentId)).agent;
}

export async function previewAgentRuntime(profiles: AgentProfileReader, agentId: string): Promise<AgentRuntimePreview> {
  const profile = await profiles.find(agentId);
  if (!profile) {
    throw new ChatAgentUnavailableError({
      message: "The agent chosen for this chat no longer exists. Choose another one, or stop using an agent.",
    });
  }
  const name = JSON.stringify(profile.name.slice(0, 80));
  if (profile.lifecycleStatus !== "active") {
    throw new ChatAgentUnavailableError({
      message: `The agent ${name} is archived. Restore it, choose another one, or stop using an agent in this chat.`,
    });
  }
  const reference = referenceTo(profile);
  if (!reference) {
    throw new ChatAgentUnavailableError({
      message: `The agent ${name} has settings this version of GoatCitadel can't read. Edit and save it, or choose another one.`,
    });
  }
  const agent: FrozenChatAgent = {
    version: 1,
    ...reference,
    name: profile.name,
    title: profile.title,
    summary: profile.summary,
    instructions: profile.specialist ?? null,
  };
  const chatInstructions = renderChatAgentInstructions(agent);
  // The model's text collapses runs of spaces, but the frozen copy keeps them.
  const savedChars = agent.name.length + agent.title.length + agent.summary.length;
  if (Math.max(chatInstructions.length, savedChars) > MAX_CHAT_AGENT_CHARS) {
    throw new ChatAgentUnavailableError({
      message: `The agent ${name} is too long for a chat. Shorten its name, title or summary.`,
    });
  }
  // The checks may have become stricter since it was saved, and saving doesn't check a name for unsafe directions.
  // Without the quote marks, or a phrase split over two lines would pass.
  const problem = findUnsafeAgentText(chatInstructions.replace(/^> /gmu, ""));
  if (problem)
    throw new ChatAgentUnavailableError({ message: `The agent ${name} can't be used in a chat. ${problem}` });
  return { agent, chatInstructions, unused: unusedSettings(profile) };
}

/** Resolve only an exact role ID. Never promote catalog entries, aliases, arbitrary labels or preset prompts. */
export async function resolveDelegatedAgents(
  profiles: AgentRoleReader | undefined,
  roles: readonly string[],
): Promise<Map<string, DelegatedAgent>> {
  const result = new Map<string, DelegatedAgent>();
  if (!profiles) return result;
  for (const roleId of new Set(roles)) {
    const profile = await profiles.getByRoleId(roleId);
    if (!profile) continue; // Free-form labels remain valid unconfigured delegation roles.
    if (profile.roleId === roleId && profile.lifecycleStatus === "archived") {
      throw new ConflictError({
        message: `The ${roleId} agent profile is archived. Restore it or choose an active role.`,
      });
    }
    if (profile.roleId !== roleId || profile.lifecycleStatus !== "active") {
      throw new ConflictError({ message: "This agent profile is unavailable. Restore it or choose an active role." });
    }
    const reference = referenceTo(profile);
    if (!profile.specialist) {
      result.set(roleId, { reference });
      continue;
    }
    checkSpecialistInstructions(profile.specialist);
    result.set(roleId, {
      reference,
      specialist: DelegatedSpecialistSchema.parse({
        version: 1,
        agentId: profile.agentId,
        roleId,
        updatedAt: profile.updatedAt,
        source: profile.specialistSource,
        instructions: profile.specialist,
      }),
    });
  }
  return result;
}

export function specialistsOf(agents: ReadonlyMap<string, DelegatedAgent>): Map<string, DelegatedSpecialist> {
  return new Map(
    [...agents].flatMap(([roleId, { specialist }]) => (specialist ? [[roleId, specialist] as const] : [])),
  );
}

export async function readDelegatedSpecialists(
  profiles: AgentRoleReader | undefined,
  roles: readonly string[],
): Promise<Map<string, DelegatedSpecialist>> {
  return specialistsOf(await resolveDelegatedAgents(profiles, roles));
}

/** The hash is the one the version list shows, taken from the settings read here rather than from a second read. */
function referenceTo(profile: AgentProfileRecord): AgentReference | undefined {
  const config = readConfig(profile);
  return (
    config && {
      agentId: profile.agentId,
      roleId: profile.roleId,
      revision: profile.revision,
      sha256: createHash("sha256").update(canonicalJsonString(config)).digest("hex"),
    }
  );
}

function readConfig(profile: AgentProfileRecord): AgentConfig | undefined {
  try {
    return agentConfigFromProfile(profile);
  } catch {
    // An older profile can hold something the schema refuses. Its worker still runs, as it did before versions existed.
    return undefined;
  }
}

function unusedSettings(profile: AgentProfileRecord): UnusedAgentSetting[] {
  return [
    ...(profile.defaultTools.length
      ? [
          {
            setting: "defaultTools" as const,
            reason: "Suggested tools are a note for people. They don't turn tools on or off.",
          },
        ]
      : []),
    ...(profile.presetDefaults
      ? [
          {
            setting: "presetDefaults" as const,
            reason: "The composer preset applies only when someone picks it in the composer.",
          },
        ]
      : []),
  ];
}
