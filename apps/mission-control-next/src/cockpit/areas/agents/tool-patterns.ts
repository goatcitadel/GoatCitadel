import type { AgentToolCeilingLayer, CapabilityToolGroupItem, CapabilityToolItem } from "@goatcitadel/contracts";
import { plural } from "@goatcitadel/mission-control-shared/content/format";

/** Every tool of every connected service, which the Gateway names `mcp.<server>.<tool>`. */
export const CONNECTED_SERVICES = "mcp.*";

/** The tool policy's own rule: `*` stands for any text, everything else is exact. */
export function matchesTool(pattern: string, toolName: string): boolean {
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`, "u").test(toolName);
}

const matchesAny = (patterns: readonly string[] | undefined, toolName: string) =>
  patterns?.some((pattern) => matchesTool(pattern, toolName)) ?? false;

const allowedByAgent = (limits: AgentToolCeilingLayer | undefined, toolName: string) =>
  !limits || ((!limits.allow || matchesAny(limits.allow, toolName)) && !matchesAny(limits.deny, toolName));

const NOT_FOR_AGENT = "Not for this agent";

export interface EffectiveRow {
  id: string;
  label: string;
  state: "yes" | "asks" | "no";
  note?: string;
}

/**
 * What the agent gets of one group: what you allow, minus what the agent's own limits take away. A tool reads as
 * asking only when the agent asks every time or the Gateway said so; an unknown one is never called free.
 */
export function effectiveGroup(
  group: CapabilityToolGroupItem,
  limits: AgentToolCeilingLayer | undefined,
): EffectiveRow {
  const row = { id: group.groupId, label: group.label };
  if (group.state === "off") return { ...row, state: "no", note: "Off in Capabilities" };
  const usable = group.tools.filter((tool) => !tool.blockedBy);
  if (!usable.length) return { ...row, state: "no", note: "Blocked by your rules" };
  const kept = usable.filter((tool) => allowedByAgent(limits, tool.toolName));
  if (!kept.length) return { ...row, state: "no", note: NOT_FOR_AGENT };
  const asks = (tool: CapabilityToolItem) => matchesAny(limits?.alwaysAsk, tool.toolName) || tool.asks === "asks_first";
  const asking = kept.filter(asks).length;
  const notes = [
    kept.length < group.tools.length ? `${kept.length} of ${plural(group.tools.length, "tool")}` : "",
    asking === kept.length ? "Asks you first" : asking ? "Asks you first for some" : "",
  ].filter(Boolean);
  return { ...row, state: asking ? "asks" : "yes", ...(notes.length ? { note: notes.join(" · ") } : {}) };
}

/** Whether a pattern can match some connected-service tool, such as `mcp.github.*`, `*github*` or `*.delete`. */
function touchesServices(pattern: string): boolean {
  const start = pattern.split("*")[0]!;
  return start.startsWith("mcp.") || (pattern.includes("*") && "mcp.".startsWith(start));
}

export function effectiveServices(limits: AgentToolCeilingLayer | undefined): EffectiveRow {
  const row = { id: "services", label: "Connected services" };
  const reach = (patterns: readonly string[] | undefined) =>
    matchesAny(patterns, CONNECTED_SERVICES) ? "all" : patterns?.some(touchesServices) ? "some" : "none";
  const allowed = limits?.allow ? reach(limits.allow) : "all";
  const denied = reach(limits?.deny);
  const asks = reach(limits?.alwaysAsk);
  if (allowed === "none" || denied === "all") return { ...row, state: "no", note: NOT_FOR_AGENT };
  const notes = [
    allowed === "some" ? "Only the tools you listed" : "",
    denied === "some" ? "Some are blocked" : "",
    asks === "all" ? "Asks you every time" : asks === "some" ? "Asks you first for some" : "",
  ].filter(Boolean);
  return {
    ...row,
    state: asks === "none" ? "yes" : "asks",
    note: notes.join(" · ") || "The ones you connected, as you allow",
  };
}

/** Groups the agent's own limits take away become one line, so the list leads with what the agent does get. */
export function foldWithheld(rows: readonly EffectiveRow[]): EffectiveRow[] {
  const withheld = rows.filter((row) => row.note === NOT_FOR_AGENT);
  if (withheld.length < 2) return [...rows];
  return [
    ...rows.filter((row) => row.note !== NOT_FOR_AGENT),
    { id: "withheld", label: NOT_FOR_AGENT, state: "no", note: withheld.map((row) => row.label).join(", ") },
  ];
}

export interface SkillState {
  skillId: string;
  name: string;
  callable: boolean;
  leftOutOfWorkspace?: boolean;
}

/** The chosen skills that really load in this workspace, and the names of the ones that don't. */
export function effectiveSkills(
  chosen: readonly string[] | undefined,
  always: readonly string[] | undefined,
  installed: readonly SkillState[],
): EffectiveRow {
  const find = (id: string) => installed.find((skill) => skill.skillId === id);
  const loads = (id: string) => Boolean(find(id)?.callable && !find(id)?.leftOutOfWorkspace);
  const missing = [...new Set([...(chosen ?? []), ...(always ?? [])])].filter((id) => !loads(id));
  const usable = chosen?.filter(loads);
  const alwaysCount = (always ?? []).filter(loads).length;
  const notes = [
    alwaysCount ? `${plural(alwaysCount, "skill")} always loaded` : "",
    missing.length ? `Won't load here: ${missing.map((id) => find(id)?.name ?? id).join(", ")}` : "",
  ].filter(Boolean);
  return {
    id: "skills",
    label: usable ? (usable.length ? plural(usable.length, "skill") : "No skills") : "Your skills",
    state: usable?.length === 0 ? "no" : "yes",
    ...(notes.length ? { note: notes.join(" · ") } : {}),
  };
}
