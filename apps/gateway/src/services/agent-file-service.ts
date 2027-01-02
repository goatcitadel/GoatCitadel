import { createHash } from "node:crypto";
import {
  AGENT_FILE_FORMAT,
  AGENT_FILE_LEFT_OUT,
  AGENT_FILE_VERSION,
  AgentFileSchema,
  MAX_AGENT_FILE_BYTES,
  agentConfigFromFile,
  agentConfigFromProfile,
  agentFileConfig,
  canonicalJsonString,
  isGoatError,
  redactStructuredSecrets,
  ValidationError,
  type AgentConfig,
  type AgentFile,
  type AgentFileReview,
  type AgentModel,
  type AgentProfileRecord,
  type CapabilityCatalogEntry,
  type MissingAgentPart,
} from "@goatcitadel/contracts";
import { matchesToolPattern } from "@goatcitadel/policy-engine";
import type { z } from "zod";
import { describeAgentModelProblems, withCheckedProviders } from "./agent-model-runtime.js";
import { resolveTestedDraft, type AgentProfileReader, type AgentRoleReader } from "./agent-runtime-resolver.js";
import { checkAgentText, checkSpecialistInstructions, findUnsafeSetting } from "./agent-specialist-service.js";

export interface AgentFileSources {
  profiles: AgentProfileReader & AgentRoleReader;
  llm: Parameters<typeof withCheckedProviders>[0];
  /** Everything this installation has, switched off or not. */
  listCapabilities: () => Promise<Array<Pick<CapabilityCatalogEntry, "toolName" | "skillId" | "callable">>>;
}

/** Keys that could reach an object's prototype. No agent setting has such a name. */
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** One saved agent as a file. It is refused when a setting holds a credential, and nothing is removed silently. */
export function exportAgentFile(profile: AgentProfileRecord): AgentFile {
  const saved = readSaved(profile);
  // A built-in role follows the instructions in this release, so the file gets their text.
  const config: AgentConfig = { ...saved, specialist: profile.specialist ?? null };
  // The preset isn't exported, so it can't stop the export either.
  checkAgentText({ ...config, presetDefaults: null, roleId: profile.roleId });
  checkSpecialistInstructions(config.specialist);
  const content: Omit<AgentFile, "sha256"> = {
    format: AGENT_FILE_FORMAT,
    schemaVersion: AGENT_FILE_VERSION,
    roleId: profile.roleId,
    config: agentFileConfig(config),
    leftOut: [...AGENT_FILE_LEFT_OUT],
  };
  const file = { ...content, sha256: hashOf(content) };
  if (Buffer.byteLength(JSON.stringify(file, null, 2)) > MAX_AGENT_FILE_BYTES)
    throw new ValidationError({ message: "This agent is too large for one file. Shorten its lists, then try again." });
  return file;
}

function readSaved(profile: AgentProfileRecord): AgentConfig {
  try {
    return agentConfigFromProfile(profile);
  } catch {
    throw new ValidationError({
      message: "Part of this agent can't be read, so it can't be exported. A newer GoatCitadel may have saved it.",
    });
  }
}

/** What a file would become here. It reads and checks, and saves nothing. */
export async function reviewAgentFile(content: string, sources: AgentFileSources): Promise<AgentFileReview> {
  const file = readAgentFile(content);
  const config = readConfig(file);
  const unsafe = findUnsafeSetting({ roleId: file.roleId, config });
  if (unsafe) throw new ValidationError({ message: `This file can't be imported. ${unsafe}` });
  await checkUsable(config, sources.profiles);
  const freeRoleId = await findFreeRoleId(sources.profiles, file.roleId);
  return {
    roleId: file.roleId,
    roleIdTaken: freeRoleId !== file.roleId,
    freeRoleId,
    config,
    missing: [...(await missingModels(config.model, sources.llm)), ...(await missingTools(config, sources))],
  };
}

function readAgentFile(content: string): AgentFile {
  if (Buffer.byteLength(content) > MAX_AGENT_FILE_BYTES)
    throw new ValidationError({ message: `An agent file can be at most ${MAX_AGENT_FILE_BYTES / 1024} KB.` });
  const data = parseJson(content);
  if (!isObject(data) || data.format !== AGENT_FILE_FORMAT)
    throw new ValidationError({ message: "This isn't an agent file from GoatCitadel." });
  if (typeof data.schemaVersion === "number" && data.schemaVersion > AGENT_FILE_VERSION)
    throw new ValidationError({
      message: "This file comes from a newer version of GoatCitadel. Update this one, then import it.",
    });
  const parsed = AgentFileSchema.safeParse(data);
  if (!parsed.success) throw new ValidationError({ message: describeIssue(parsed.error) });
  const { sha256, ...rest } = data;
  // Hash what was in the file, not what was made of it, so a change to any part shows.
  if (hashOf(rest) !== sha256)
    throw new ValidationError({
      message: "This file was changed or damaged after it was exported. Export the agent again.",
    });
  return parsed.data;
}

function parseJson(content: string): unknown {
  let prototypeKey = false;
  let data: unknown;
  try {
    data = JSON.parse(content.replace(/^\uFEFF/u, ""), (key, value: unknown) => {
      if (PROTOTYPE_KEYS.has(key)) prototypeKey = true;
      return value;
    });
  } catch {
    // The parser's own message quotes the file.
    throw new ValidationError({ message: "This file isn't valid JSON, so it can't be read." });
  }
  if (prototypeKey) throw new ValidationError({ message: "This file has a setting name that isn't allowed." });
  return data;
}

function readConfig(file: AgentFile): AgentConfig {
  try {
    return agentConfigFromFile(file.config);
  } catch {
    throw new ValidationError({ message: "The model settings in this file don't fit together." });
  }
}

/** Names the setting, never its value. */
function describeIssue(error: z.ZodError): string {
  const issue = error.issues[0]!;
  const unknown = issue.code === "unrecognized_keys" ? issue.keys[0] : undefined;
  const path = [...issue.path, ...(unknown === undefined ? [] : [unknown])].map(String).join(".");
  // An unknown name is the file's own text. It may be very long, or a credential itself.
  const name = JSON.stringify(redactStructuredSecrets(path).value.slice(0, 80));
  return unknown === undefined
    ? `The setting ${name} in this file is missing or isn't valid.`
    : `This file has a setting GoatCitadel doesn't know: ${name}. Nothing was imported.`;
}

/** The checks a chat would make, so an agent that could never answer is refused here. */
async function checkUsable(config: AgentConfig, profiles: AgentProfileReader): Promise<void> {
  try {
    await resolveTestedDraft(profiles, config);
  } catch (error) {
    // A file that can't be used is a mistake in the file, not a change somewhere else.
    throw isGoatError(error) ? new ValidationError({ message: error.message }) : error;
  }
}

async function findFreeRoleId(profiles: AgentRoleReader, roleId: string): Promise<string> {
  let candidate = roleId;
  for (let number = 2; await profiles.getByRoleId(candidate); number++) {
    const ending = `-${number}`;
    candidate = roleId.slice(0, 80 - ending.length) + ending;
  }
  return candidate;
}

async function missingModels(model: AgentModel | undefined, llm: AgentFileSources["llm"]): Promise<MissingAgentPart[]> {
  if (!model) return [];
  const problems = describeAgentModelProblems(await withCheckedProviders(llm, [model]), model);
  return problems.map((reason) => ({ kind: "model", reason }));
}

async function missingTools(
  { access, defaultTools }: AgentConfig,
  { listCapabilities }: AgentFileSources,
): Promise<MissingAgentPart[]> {
  const tools = [...new Set([...defaultTools, ...(access?.tools?.names ?? [])])];
  const skills = [...new Set([...(access?.skills?.ids ?? []), ...(access?.skills?.always ?? [])])];
  if (!tools.length && !skills.length) return [];
  const here = await listCapabilities();
  const matching = (name: string) => here.filter(({ toolName }) => toolName && matchesToolPattern(name, toolName));
  const hasSkill = new Map(here.flatMap(({ skillId, callable }) => (skillId ? [[skillId, callable] as const] : [])));
  return [
    ...tools
      .map((name) => ({ name, found: matching(name) }))
      .filter(({ found }) => !found.some(({ callable }) => callable))
      .map(({ name, found }) => ({
        kind: "tool" as const,
        reason: found.length
          ? `The tool ${quote(name)} is switched off here.`
          : `GoatCitadel has no tool ${quote(name)} here.`,
      })),
    ...skills
      .filter((id) => !hasSkill.get(id))
      .map((id) => ({
        kind: "skill" as const,
        reason: hasSkill.has(id)
          ? `The skill ${quote(id)} is switched off here.`
          : `The skill ${quote(id)} isn't installed here.`,
      })),
  ];
}

const quote = (name: string) => JSON.stringify(name);
const hashOf = (value: object) => createHash("sha256").update(canonicalJsonString(value)).digest("hex");
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
