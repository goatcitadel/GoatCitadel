import type { AgentIcon, AgentModel, AgentProfileRecord, AgentTint, LlmRuntimeConfig } from "@goatcitadel/contracts";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { unreadableSections } from "./agent-draft";
import type { StatusPresentation } from "@goatcitadel/mission-control-shared/content/status-vocabulary";

export type AgentFilter = "all" | "custom" | "builtin";
export type AgentSort = "recent" | "name" | "newest";
export interface AgentListView {
  search: string;
  filter: AgentFilter;
  sort: AgentSort;
  layout: "cards" | "list";
  archived: boolean;
}
export const DEFAULT_LIST_VIEW: AgentListView = {
  search: "",
  filter: "all",
  sort: "recent",
  layout: "cards",
  archived: false,
};

const ROLE_LOOKS: Readonly<Record<string, { icon: AgentIcon; tint: AgentTint }>> = {
  architect: { icon: "compass", tint: "indigo" },
  coder: { icon: "code", tint: "blue" },
  qa: { icon: "flask", tint: "violet" },
  researcher: { icon: "telescope", tint: "plum" },
  ops: { icon: "server", tint: "slate" },
  product: { icon: "package", tint: "blue" },
  assistant: { icon: "calendar", tint: "teal" },
  memory_maintainer: { icon: "brain", tint: "violet" },
};

/** The saved icon and color, with a built-in role's own for the parts nobody chose. */
export function agentLook(agent: Pick<AgentProfileRecord, "roleId" | "isBuiltin" | "appearance">) {
  const role = agent.isBuiltin ? ROLE_LOOKS[agent.roleId] : undefined;
  return {
    icon: agent.appearance?.icon ?? role?.icon ?? "bot",
    tint: agent.appearance?.tint ?? role?.tint ?? "slate",
  } as const;
}

export const lastUsed = (agent: AgentProfileRecord) => agent.lastRunAt ?? agent.lastUpdatedAt;

/** Runs are counted from saved records. Work from before those records existed shows as earlier work, not as zero. */
export function describeUse(agent: AgentProfileRecord): string {
  if (agent.runCount) return plural(agent.runCount, "run");
  return agent.sessionCount ? "Used in earlier work" : "Not used yet";
}

export function describeSkills(agent: AgentProfileRecord): string {
  if (unreadableSections(agent).includes("access")) return "Skills can't be read";
  const { mode, ids = [], always = [] } = agent.access?.skills ?? {};
  if (mode === "only") return ids.length ? plural(ids.length, "skill") : "No skills";
  return always.length ? "All your skills, some always loaded" : "All your skills";
}

export function selectAgents(agents: readonly AgentProfileRecord[], view: AgentListView): AgentProfileRecord[] {
  const term = view.search.trim().toLowerCase();
  const time = (value: string | undefined) => (value ? Date.parse(value) || 0 : 0);
  return agents
    .filter(
      (agent) =>
        (agent.lifecycleStatus === "archived") === view.archived &&
        (view.filter === "all" || agent.isBuiltin === (view.filter === "builtin")) &&
        [
          agent.name,
          agent.title,
          agent.roleId,
          agent.summary,
          agent.specialist?.whenToUse,
          ...agent.specialties,
          ...agent.aliases,
        ].some((text) => text?.toLowerCase().includes(term)),
    )
    .sort((a, b) => {
      const order =
        view.sort === "recent"
          ? time(lastUsed(b)) - time(lastUsed(a))
          : view.sort === "newest"
            ? time(b.createdAt) - time(a.createdAt)
            : 0;
      // Agents nobody has used yet tie, so your own come before the built-in ones.
      return (
        order ||
        (view.sort === "recent" ? Number(a.isBuiltin) - Number(b.isBuiltin) : 0) ||
        a.name.localeCompare(b.name)
      );
    });
}

type Provider = LlmRuntimeConfig["providers"][number];

/** Why the agent's own model can't answer now, or nothing. Only what the Gateway reported, never a guess. */
export function modelProblem(
  model: AgentModel | undefined,
  providers: readonly Pick<Provider, "providerId" | "authReadiness">[] | undefined,
): string | undefined {
  if (!model?.providerId || !providers) return undefined;
  const provider = providers.find((entry) => entry.providerId === model.providerId);
  if (!provider) return "Its model's provider isn't set up any more.";
  const status = provider.authReadiness?.status;
  return status === "missing" || status === "invalid" ? "Its model's provider needs a working sign-in." : undefined;
}

/** Why this agent can't be used as it is saved, with the word for its badge. */
export function agentProblem(
  agent: AgentProfileRecord,
  providers: Parameters<typeof modelProblem>[1],
): { label: string; reason: string } | undefined {
  if (unreadableSections(agent).some((key) => key !== "appearance"))
    return { label: "Needs a look", reason: "Some of its saved settings can't be read by this release." };
  const reason = modelProblem(agent.model, providers);
  return reason ? { label: "Model unavailable", reason } : undefined;
}

export function agentStatus(agent: AgentProfileRecord, problem: { label: string } | undefined): StatusPresentation {
  if (agent.lifecycleStatus === "archived") return { label: "Archived", tone: "neutral" };
  if (agent.activeSessions > 0) return { label: "Running", tone: "running" };
  return problem ? { label: problem.label, tone: "waiting" } : { label: "Ready", tone: "done" };
}
