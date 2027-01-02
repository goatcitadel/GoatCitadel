import {
  canonicalJsonString,
  TOOL_GROUPS,
  type AgentModel,
  type AgentSpecialist,
  type ChatThinkingLevel,
} from "@goatcitadel/contracts";
import { formatMoney, plural } from "@goatcitadel/mission-control-shared/content/format";
import { AGENT_SECTIONS, UNREADABLE, type AgentSectionId, type AgentSettings } from "./agent-draft";

const MEMORY_LABELS = { read_only: "Read only", own: "Its own notes", off: "Off" } as const;

/** One setting in words. A list compares entry by entry, text as a whole. */
export interface AgentFact {
  id: string;
  section: AgentSectionId;
  label: string;
  value: string | readonly string[];
}
export interface AgentFactChange {
  id: string;
  /** "Instructions · How it works" */
  label: string;
  before?: string;
  after?: string;
  removed?: readonly string[];
  added?: readonly string[];
}

export interface FactNames {
  skill: (skillId: string) => string;
  model: (providerId: string, modelId: string) => string;
  thinking: (level: ChatThinkingLevel) => string;
}

const INSTRUCTION_LABELS: readonly [keyof AgentSpecialist, string][] = [
  ["whenToUse", "When to use this agent"],
  ["approach", "How it works"],
  ["verification", "What it checks"],
  ["boundaries", "Where it stops"],
  ["handoff", "What it returns"],
];
export { INSTRUCTION_LABELS };

const SAVED_TOGETHER = {
  appearance: "Saved icon and color",
  model: "Saved model settings",
  access: "Saved skill, tool and memory limits",
  limits: "Saved run limits",
} as const;

const groupLabel = (id: string) => TOOL_GROUPS.find((group) => group.id === id)?.label ?? id;
const toolLabel = (name: string) => (name === "mcp.*" ? "Connected services" : name);

/** Every setting that is set, in the editor's order. A setting left out means the agent follows your own. */
export function describeSettings(
  settings: AgentSettings,
  names: FactNames,
  defaults?: AgentSpecialist,
): readonly AgentFact[] {
  const facts: AgentFact[] = [];
  const add = (section: AgentSectionId, id: string, label: string, value: AgentFact["value"] | undefined) => {
    if (value?.length) facts.push({ section, id, label, value });
  };
  for (const [key, section] of [
    ["appearance", "identity"],
    ["model", "model"],
    ["access", "tools"],
    ["limits", "limits"],
  ] as const)
    if ((settings[key] as unknown) === UNREADABLE)
      add(section, `${key}-${UNREADABLE}`, SAVED_TOGETHER[key], "Can't be read by this release");
  add("identity", "name", "Name", settings.name);
  add("identity", "title", "Title", settings.title);
  add("identity", "summary", "Short description", settings.summary);
  add("identity", "icon", "Icon", settings.appearance?.icon);
  add("identity", "tint", "Color", settings.appearance?.tint);
  add("identity", "specialties", "Specialties", settings.specialties);
  add("identity", "aliases", "Also known as", settings.aliases);
  const instructions = settings.specialist ?? defaults;
  for (const [key, label] of INSTRUCTION_LABELS) add("instructions", key, label, instructions?.[key]);
  describeModel(settings.model, names, add);
  const { tools, skills, memory } = settings.access ?? {};
  if (skills?.mode === "only") {
    add("tools", "skills", "Skills it may use", skills.ids.length ? skills.ids.map(names.skill) : ["None"]);
  }
  add("tools", "always", "Skills loaded for every message", skills?.always.map(names.skill));
  if (tools?.mode === "only") {
    const allowed = [...tools.groups.map(groupLabel), ...tools.names.map(toolLabel)];
    add("tools", "allowed", "Tools it may use", allowed.length ? allowed : ["Only the basics"]);
  }
  add("tools", "deny", "Tools it may never use", tools?.deny.map(toolLabel));
  add("tools", "ask", "Asks you every time", tools?.alwaysAsk.map(toolLabel));
  add("tools", "defaultTools", "Suggested tools, a note for people", settings.defaultTools);
  add("memory", "memory", "Memory", memory && MEMORY_LABELS[memory]);
  const { costUsd, minutes, toolCalls } = settings.limits ?? {};
  add("limits", "costUsd", "Cost for each run", costUsd === undefined ? undefined : formatMoney(costUsd));
  add("limits", "minutes", "Time for each run", minutes === undefined ? undefined : plural(minutes, "minute"));
  add("limits", "toolCalls", "Tools for each run", toolCalls === undefined ? undefined : plural(toolCalls, "call"));
  return facts;
}

function describeModel(
  model: AgentModel | undefined,
  names: FactNames,
  add: (section: AgentSectionId, id: string, label: string, value: AgentFact["value"] | undefined) => void,
) {
  if (!model) return;
  add("model", "model", "Model", model.providerId && model.model && names.model(model.providerId, model.model));
  add("model", "thinking", "Thinking", model.thinkingLevel && names.thinking(model.thinkingLevel));
  add(
    "model",
    "fallbacks",
    "Backup models, in order",
    model.fallbacks
      ?.map(
        (entry) =>
          `${names.model(entry.providerId, entry.model)}${entry.allowLocalToCloud ? " (may take over from a model on this computer)" : ""}`,
      )
      .join(", then "),
  );
  add(
    "model",
    "cloud",
    "Work from a chat on a local model",
    model.allowLocalToCloud && "May go to this model, outside this computer",
  );
}

export function compareSettings(before: readonly AgentFact[], after: readonly AgentFact[]): readonly AgentFactChange[] {
  const ids = [...new Set([...before, ...after].map((fact) => fact.id))];
  const changes = ids.flatMap((id): (AgentFactChange & { order: number })[] => {
    const old = before.find((fact) => fact.id === id);
    const next = after.find((fact) => fact.id === id);
    if (canonicalJsonString(old?.value ?? null) === canonicalJsonString(next?.value ?? null)) return [];
    const { section, label } = (next ?? old)!;
    const order = AGENT_SECTIONS.findIndex((entry) => entry.id === section);
    const base = { id, order, label: `${AGENT_SECTIONS[order]!.label} · ${label}` };
    if (Array.isArray(old?.value) || Array.isArray(next?.value)) {
      const was = (old?.value ?? []) as readonly string[];
      const is = (next?.value ?? []) as readonly string[];
      const removed = was.filter((entry) => !is.includes(entry));
      const added = is.filter((entry) => !was.includes(entry));
      // The same entries in another order still is a change, but there is nothing to list as removed or added.
      if (!removed.length && !added.length) return [{ ...base, before: was.join(", "), after: is.join(", ") }];
      return [{ ...base, removed, added }];
    }
    return [{ ...base, before: old?.value as string | undefined, after: next?.value as string | undefined }];
  });
  return changes.sort((a, b) => a.order - b.order).map(({ order: _order, ...change }) => change);
}
