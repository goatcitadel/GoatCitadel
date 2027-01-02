import { useQuery } from "@tanstack/react-query";
import {
  AgentAccessSchema,
  TOOLS_EVERY_AGENT_KEEPS,
  type AgentProfileRecord,
  type AgentToolCeilingLayer,
  type CapabilityToolGroupItem,
} from "@goatcitadel/contracts";
import { Button } from "../../ui/Button";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { Section } from "../../ui/Section";
import { agentHref } from "./agents-links";
import { agentListQuery } from "./agents-queries";
import { effectiveGroup, matchesTool } from "./tool-patterns";

/** Saved settings arrive as they were stored, so one agent's damaged settings must not take the panel down. */
const readAccess = (access: AgentProfileRecord["access"]) => AgentAccessSchema.safeParse(access ?? {}).data;
const UNREADABLE = "Its own settings can't be read";

/** What an agent's own settings say about one skill, or nothing when they don't name it. */
export function skillRule({ access }: Pick<AgentProfileRecord, "access">, skillId: string): string | undefined {
  const settings = readAccess(access);
  if (!settings) return UNREADABLE;
  const { mode, ids = [], always = [] } = settings.skills ?? {};
  if (always.includes(skillId)) return "Always loads it";
  return mode === "only" && ids.includes(skillId) ? "Has it on its list" : undefined;
}

/** What an agent's own settings change about one tool group, or nothing when it gets what you allow. */
export function groupRule(
  { access }: Pick<AgentProfileRecord, "access">,
  group: CapabilityToolGroupItem,
): string | undefined {
  const settings = readAccess(access);
  if (!settings) return UNREADABLE;
  const { tools } = settings;
  if (!tools) return undefined;
  const listed = tools.groups.some((groupId) => groupId === group.groupId);
  const limits: AgentToolCeilingLayer = {
    source: "agent",
    ...(tools.mode === "only"
      ? {
          allow: [
            ...TOOLS_EVERY_AGENT_KEEPS,
            ...tools.names,
            ...(listed ? group.tools.map((tool) => tool.toolName) : []),
          ],
        }
      : {}),
    deny: tools.deny,
    alwaysAsk: tools.alwaysAsk,
  };
  const [own, without] = [effectiveGroup(group, limits), effectiveGroup(group, undefined)];
  if (own.note !== without.note) return own.note ?? "All of it";
  // The summary stays "for some" when the agent adds to the tools that already ask.
  const asksMore =
    group.state !== "off" &&
    group.tools.some(
      ({ toolName, blockedBy, asks }) =>
        !blockedBy && asks !== "asks_first" && tools.alwaysAsk.some((pattern) => matchesTool(pattern, toolName)),
    );
  return asksMore ? "Asks you first for more of them" : undefined;
}

/** The agents whose own settings name this skill or limit this group. Shows nothing when it knows that none does. */
export function AgentsNaming({ rule }: { rule: (agent: AgentProfileRecord) => string | undefined }) {
  const agents = useQuery(agentListQuery());
  const named = (agents.data?.items ?? []).flatMap((agent) => {
    const note = agent.lifecycleStatus === "active" ? rule(agent) : undefined;
    return note ? [{ agent, note }] : [];
  });
  if (!named.length && !agents.isError) return null;
  return (
    <Section title="Agents with their own rule" headingLevel={3}>
      {agents.isError ? (
        <div className="flex flex-wrap items-center gap-2 text-sm text-fg-secondary">
          <span>{agents.data ? "This list may be out of date." : "Your agents couldn't be loaded."}</span>
          <Button size="sm" onClick={() => void agents.refetch()}>
            Try again
          </Button>
        </div>
      ) : null}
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
