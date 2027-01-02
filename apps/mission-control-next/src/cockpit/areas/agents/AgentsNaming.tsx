import { useQuery } from "@tanstack/react-query";
import type { AgentProfileRecord, AgentToolCeilingLayer, CapabilityToolGroupItem } from "@goatcitadel/contracts";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { Section } from "../../ui/Section";
import { agentHref } from "./agents-links";
import { agentListQuery } from "./agents-queries";
import { effectiveGroup } from "./tool-patterns";

/** What an agent's own settings say about one skill, or nothing when they don't name it. */
export function skillRule({ access }: Pick<AgentProfileRecord, "access">, skillId: string): string | undefined {
  const { mode, ids = [], always = [] } = access?.skills ?? {};
  if (always.includes(skillId)) return "Always loads it";
  return mode === "only" && ids.includes(skillId) ? "Has it on its list" : undefined;
}

/** What an agent's own settings change about one tool group, or nothing when it gets what you allow. */
export function groupRule(
  { access }: Pick<AgentProfileRecord, "access">,
  group: CapabilityToolGroupItem,
): string | undefined {
  const tools = access?.tools;
  if (!tools) return undefined;
  const listed = tools.groups.some((groupId) => groupId === group.groupId);
  const limits: AgentToolCeilingLayer = {
    source: "agent",
    ...(tools.mode === "only"
      ? { allow: [...tools.names, ...(listed ? group.tools.map((tool) => tool.toolName) : [])] }
      : {}),
    deny: tools.deny,
    alwaysAsk: tools.alwaysAsk,
  };
  const [own, without] = [effectiveGroup(group, limits), effectiveGroup(group, undefined)];
  return own.note === without.note ? undefined : (own.note ?? "All of it");
}

/** The agents whose own settings name this skill or limit this group. Shows nothing when none does. */
export function AgentsNaming({ rule }: { rule: (agent: AgentProfileRecord) => string | undefined }) {
  const agents = useQuery(agentListQuery());
  const named = (agents.data?.items ?? []).flatMap((agent) => {
    const note = agent.lifecycleStatus === "active" ? rule(agent) : undefined;
    return note ? [{ agent, note }] : [];
  });
  if (!named.length) return null;
  return (
    <Section title="Agents with their own rule" headingLevel={3}>
      <ul className="space-y-1">
        {named.map(({ agent, note }) => (
          <li key={agent.agentId} className="flex min-h-6 flex-wrap items-center gap-x-2 text-sm">
            <NativeOwnerLink scope={agent.agentId} href={agentHref(agent.agentId)}>
              {agent.name}
            </NativeOwnerLink>
            <span className="text-fg-secondary">{note}</span>
          </li>
        ))}
      </ul>
    </Section>
  );
}
