import { createHash } from "node:crypto";
import {
  agentConfigFromProfile,
  canonicalJsonString,
  ConflictError,
  DelegatedSpecialistSchema,
  agentMemoryAccess,
  BUILTIN_AGENT_PROFILES,
  readAgentToolCeiling,
  renderChatAgentInstructions,
  type AgentConfig,
  type AgentModel,
  type AgentProfileRecord,
  type AgentReference,
  type AgentRuntimePreview,
  type AgentRevisionRecord,
  type AgentSpecialist,
  type AgentToolCeiling,
  type DelegatedSpecialist,
  type FrozenChatAgent,
  type UnusedAgentSetting,
} from "@goatcitadel/contracts";
import { agentLimitsLayer, ceilingOf } from "./agent-access-runtime.js";
import { describeAgentModelProblems, withCheckedProviders } from "./agent-model-runtime.js";
import { checkAgentText, checkSpecialistInstructions, findUnsafeAgentText } from "./agent-specialist-service.js";

/**
 * The only code that turns a saved agent into what a model receives. Chat, delegation and the preview all use it, so
 * they can't disagree. It returns guidance, limits, a preferred model and the version they came from. It never returns
 * grants.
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
  /** The model this agent prefers, when it has one. */
  model?: AgentModel;
}

/** Trying again gives the same answer until someone changes the agent or the chat's choice. */
export class ChatAgentUnavailableError extends ConflictError {}

/** The name, title and summary have no limit of their own, and the frozen copy shares 64 KiB with the turn's other evidence. */
const MAX_CHAT_AGENT_CHARS = 8_000;

/** Reads the agent as it is now. A turn that can't use the chosen agent stops, so its answer never comes from another one. */
export async function resolveChatAgent(profiles: AgentProfileReader, agentId: string): Promise<FrozenChatAgent> {
  return (await previewAgentRuntime(profiles, agentId)).agent;
}

export async function previewAgentRuntime(
  profiles: AgentProfileReader,
  agentId: string,
  sources: { loadableSkillIds?: readonly string[]; llm?: Parameters<typeof describeAgentModelProblems>[0] } = {},
): Promise<AgentRuntimePreview> {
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
  const { agent, chatInstructions } = freezeAgent(profile, reference);
  const { model } = profile;
  const { loadableSkillIds, llm } = sources;
  const modelProblems = model && llm ? describeAgentModelProblems(await withCheckedProviders(llm, [model]), model) : [];
  return {
    agent,
    chatInstructions,
    ...(model ? { model } : {}),
    unused: [
      ...modelProblems.map((reason) => ({ setting: "model" as const, reason })),
      ...unusedSettings(profile, loadableSkillIds),
    ],
  };
}

/** What one turn uses from these settings, whether they are saved, an older version or a draft. */
function freezeAgent(
  settings: Pick<AgentProfileRecord, "name" | "title" | "summary" | "access" | "limits"> & {
    specialist?: AgentSpecialist | null;
  },
  reference: AgentReference,
): Pick<AgentRuntimePreview, "agent" | "chatInstructions"> {
  const name = JSON.stringify(settings.name.slice(0, 80));
  const limits = agentLimitsLayer(settings, reference);
  const agent: FrozenChatAgent = {
    version: 1,
    ...reference,
    name: settings.name,
    title: settings.title,
    summary: settings.summary,
    instructions: settings.specialist ?? null,
    ...(limits ? { limits } : {}),
    ...(settings.access?.skills?.always.length ? { alwaysSkills: settings.access.skills.always } : {}),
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
  return { agent, chatInstructions };
}

export interface TestedAgent {
  agent: FrozenChatAgent;
  model?: AgentModel;
}

/** One saved version for a test, older ones included. An archived agent can still be compared. */
export async function resolveTestedRevision(
  profiles: AgentProfileReader & AgentRevisionReader,
  agentId: string,
  revision: number,
): Promise<TestedAgent> {
  const profile = await profiles.find(agentId);
  if (!profile) throw new ChatAgentUnavailableError({ message: "This agent no longer exists. Choose another one." });
  const { config, sha256 } = await profiles.getRevision(agentId, revision);
  const reference = { agentId, roleId: profile.roleId, revision, sha256 };
  return { agent: freezeAgent(withShippedInstructions(config, agentId), reference).agent, model: config.model };
}

/** Settings that aren't saved, checked as they would be when saved. */
export async function resolveTestedDraft(
  profiles: AgentProfileReader,
  config: AgentConfig,
  agentId?: string,
): Promise<TestedAgent> {
  checkAgentText(config);
  checkSpecialistInstructions(config.specialist);
  const profile = agentId ? await profiles.find(agentId) : undefined;
  const reference = {
    agentId: profile?.agentId ?? "draft",
    roleId: profile?.roleId ?? "draft",
    revision: profile?.revision ?? 1,
    sha256: hashConfig(config),
  };
  return { agent: freezeAgent(withShippedInstructions(config, agentId), reference).agent, model: config.model };
}

/** A built-in role without its own instructions follows the ones in this release. */
function withShippedInstructions(config: AgentConfig, agentId?: string): AgentConfig {
  const shipped = BUILTIN_AGENT_PROFILES.find((seed) => seed.agentId === agentId)?.specialist;
  return { ...config, specialist: config.specialist ?? shipped ?? null };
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
    if (!reference && (profile.access ?? profile.model ?? profile.limits) !== undefined) {
      throw new ConflictError({
        message: `The ${roleId} agent profile has limits or a model this version of GoatCitadel can't read. Edit and save it, or choose another role.`,
      });
    }
    if (!profile.specialist) {
      result.set(roleId, { reference, model: profile.model });
      continue;
    }
    checkSpecialistInstructions(profile.specialist);
    result.set(roleId, {
      reference,
      model: profile.model,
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

/** The limits of the agent a chat uses now, for work no message started. Refuses when that agent can't be used. */
export async function currentChatAgentCeiling(
  storage: {
    chatSessionPrefs: { get(sessionId: string): Promise<{ agentId?: string } | undefined> };
    agentProfiles: AgentProfileReader;
  },
  sessionId: string,
): Promise<AgentToolCeiling | undefined> {
  return chatAgentCeiling(storage.agentProfiles, (await storage.chatSessionPrefs.get(sessionId))?.agentId);
}

/** A preview has no admitted turn yet, so without a limit from the Gateway it shows the chat's agent as it is now. */
export async function previewAgentCeiling(
  storage: Parameters<typeof currentChatAgentCeiling>[0],
  policyContext: { agentCeiling?: AgentToolCeiling } | undefined,
  sessionId: string,
): Promise<AgentToolCeiling | undefined> {
  return policyContext?.agentCeiling ?? (await currentChatAgentCeiling(storage, sessionId));
}

export async function chatAgentCeiling(
  profiles: AgentProfileReader | undefined,
  agentId: string | undefined,
): Promise<AgentToolCeiling | undefined> {
  if (!agentId) return undefined;
  if (!profiles) throw new ConflictError({ message: "This chat's agent limits can't be checked." });
  return ceilingOf((await resolveChatAgent(profiles, agentId)).limits);
}

export interface AgentRevisionReader {
  getRevision(agentId: string, revision: number): Promise<AgentRevisionRecord>;
}

/** What a worker's agent allowed, and the model settings it had, in the version its step was planned with, so a later edit can't widen a running plan. */
export async function readWorkerAccess(
  profiles: AgentRevisionReader | undefined,
  agent: AgentReference | undefined,
): Promise<{ ceiling?: AgentToolCeiling; alwaysSkills: readonly string[]; model?: AgentModel }> {
  if (!agent) return { alwaysSkills: [] };
  if (!profiles) throw new ConflictError({ message: "This worker's agent limits can't be checked." });
  const { config } = await profiles.getRevision(agent.agentId, agent.revision);
  return {
    ceiling: ceilingOf(agentLimitsLayer(config, agent)),
    alwaysSkills: config.access?.skills?.always ?? [],
    model: config.model,
  };
}

/**
 * Whether anything may be learned from an answer that joins these workers' results. One worker that may not save memory
 * is enough to say no, and so is one whose limits can't be read.
 */
export async function workersMaySaveMemory(
  profiles: AgentRevisionReader | undefined,
  agents: ReadonlyArray<AgentReference | undefined>,
): Promise<boolean> {
  try {
    const workers = await Promise.all(agents.map((agent) => readWorkerAccess(profiles, agent)));
    return workers.every(({ ceiling }) => agentMemoryAccess(ceiling).write);
  } catch {
    return false;
  }
}

const stepMark = (stepId: string) => ` step:${stepId}`;

/** Names the step in its own agent's limits, so they can be told from its parent's when only the joined value is left. */
export function stepLimits(ceiling: AgentToolCeiling | undefined, stepId: string): AgentToolCeiling | undefined {
  return (
    ceiling && {
      ...ceiling,
      layers: ceiling.layers.map((layer) => ({ ...layer, source: layer.source + stepMark(stepId) })),
    }
  );
}

/** What a stored worker request got from its parent, for the other steps. A value that can't be read stays as it is. */
export function withoutStepLimits(value: AgentToolCeiling | undefined, stepId: string): AgentToolCeiling | undefined {
  const ceiling = readAgentToolCeiling(value);
  if (!ceiling) return value;
  const layers = ceiling.layers.filter((layer) => !layer.source.endsWith(stepMark(stepId)));
  return layers.length ? { ...ceiling, layers } : undefined;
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
export function referenceTo(profile: AgentProfileRecord): AgentReference | undefined {
  const config = readConfig(profile);
  return (
    config && {
      agentId: profile.agentId,
      roleId: profile.roleId,
      revision: profile.revision,
      sha256: hashConfig(config),
    }
  );
}

function hashConfig(config: AgentConfig): string {
  return createHash("sha256").update(canonicalJsonString(config)).digest("hex");
}

function readConfig(profile: AgentProfileRecord): AgentConfig | undefined {
  try {
    return agentConfigFromProfile(profile);
  } catch {
    // An older profile can hold something the schema refuses. Its worker still runs, as it did before versions existed.
    return undefined;
  }
}

function unusedSettings(profile: AgentProfileRecord, loadableSkillIds?: readonly string[]): UnusedAgentSetting[] {
  const { ids = [], always = [] } = profile.access?.skills ?? {};
  const missing = loadableSkillIds
    ? [...new Set([...ids, ...always])].filter((id) => !loadableSkillIds.includes(id))
    : [];
  return [
    ...missing.map((id) => ({
      setting: "access.skills" as const,
      reason: `The skill ${JSON.stringify(id)} can't load. It isn't installed, or it is switched off.`,
    })),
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
