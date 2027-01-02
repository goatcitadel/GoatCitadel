import { Check, Hand, Minus } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import type { AgentProfileRecord, AgentRuntimePreview, CapabilityToolsResponse } from "@goatcitadel/contracts";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { formatMoney, plural } from "@goatcitadel/mission-control-shared/content/format";
import { skillListQuery } from "../../data/capability-skills-query";
import { toolListQuery } from "../../data/capability-tools-query";
import { useConfiguredProviders, useModelLabel } from "../../data/use-model-label";
import { Button } from "../../ui/Button";
import { presentThinkingLevel } from "../chat/chat-vocabulary";
import { agentEffectiveQuery } from "./agents-queries";
import { unreadableSections } from "./agent-draft";
import { modelProblem } from "./agent-view";
import {
  effectiveGroup,
  effectiveServices,
  effectiveSkills,
  foldWithheld,
  type EffectiveRow,
  type SkillState,
} from "./tool-patterns";

const MEMORY_NOTES = { read_only: "Read only, never saves", own: "Its own notes only", off: "Off" } as const;

/** What the saved agent really gets, as the Gateway resolves it, in this workspace. */
export function AgentInEffect({
  agent,
  workspaceId,
  changed,
}: {
  agent: AgentProfileRecord;
  workspaceId: string;
  changed: boolean;
}) {
  const unusable = unreadableSections(agent).some((key) => key !== "appearance");
  const effective = useQuery(agentEffectiveQuery(agent.agentId, !unusable));
  const tools = useQuery(toolListQuery(workspaceId));
  const skills = useQuery(skillListQuery(workspaceId));
  const providers = useConfiguredProviders();
  const model = effective.data?.model;
  const modelName = useModelLabel(model?.providerId, model?.model, Boolean(model?.model));
  const problem = modelProblem(model, providers);
  const failed = effective.error ?? tools.error ?? skills.error;
  return (
    <aside aria-label="In effect" className="min-w-0 space-y-3 self-start lg:sticky lg:top-6">
      <div>
        <h2 className="font-display text-md font-semibold text-fg">In effect</h2>
        <p className="text-sm text-fg-secondary">
          {changed
            ? "What the saved version gets. Your changes count after you save."
            : "What this agent will really get in this workspace."}
        </p>
      </div>
      {unusable ? (
        <p className="text-sm text-status-waiting">
          Nothing yet. This agent can&apos;t be used until its unreadable settings are saved again.
        </p>
      ) : failed ? (
        <div className="space-y-2 text-sm">
          <p className="text-status-failed">{describeApiError(failed).summary}</p>
          <Button
            size="sm"
            onClick={() => {
              void effective.refetch();
              void tools.refetch();
              void skills.refetch();
            }}
          >
            Check again
          </Button>
        </div>
      ) : effective.data && tools.data && skills.data ? (
        <ul className="grid gap-2 text-sm">
          {rowsFor(effective.data, tools.data, skills.data.items, {
            id: "model",
            label: model?.model ? modelName : "Your default model",
            state: problem ? "no" : "yes",
            note: problem ?? (model?.thinkingLevel && `${presentThinkingLevel(model.thinkingLevel)} thinking`),
          }).map((row) => (
            <Row key={row.id} row={row} />
          ))}
        </ul>
      ) : (
        <p className="text-sm text-fg-muted">Checking…</p>
      )}
      {effective.data?.unused.length ? (
        <div className="border-t border-line-subtle pt-3">
          <h3 className="text-sm font-semibold text-fg">Saved but not used</h3>
          <ul className="mt-1 grid gap-1 text-sm text-fg-secondary">
            {effective.data.unused.map(({ reason }) => (
              <li key={reason} className="wrap-anywhere">
                {reason}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </aside>
  );
}

function rowsFor(
  { agent }: AgentRuntimePreview,
  { groups }: CapabilityToolsResponse,
  installed: readonly SkillState[],
  modelRow: EffectiveRow,
): EffectiveRow[] {
  const { limits, alwaysSkills } = agent;
  const { costUsd, minutes, toolCalls } = limits?.run ?? {};
  const runLimits = [
    costUsd === undefined ? "" : formatMoney(costUsd),
    minutes === undefined ? "" : plural(minutes, "minute"),
    toolCalls === undefined ? "" : plural(toolCalls, "tool call"),
  ].filter(Boolean);
  return [
    modelRow,
    effectiveSkills(limits?.skills, alwaysSkills, installed),
    ...foldWithheld([
      ...groups.filter((group) => group.state !== "always_on").map((group) => effectiveGroup(group, limits)),
      effectiveServices(limits),
    ]),
    {
      id: "saved-memory",
      label: "What you've saved in memory",
      state: limits?.memory === "off" ? "no" : "yes",
      note: limits?.memory ? MEMORY_NOTES[limits.memory] : "Same as Chat",
    },
    { id: "run", label: "Limits for each run", state: "yes", note: runLimits.join(", ") || "None of its own" },
  ];
}

const MARKS = {
  yes: { Icon: Check, className: "text-status-done", word: "Yes" },
  asks: { Icon: Hand, className: "text-status-waiting", word: "Asks first" },
  no: { Icon: Minus, className: "text-fg-muted", word: "No" },
} as const;

function Row({ row }: { row: EffectiveRow }) {
  const { Icon, className, word } = MARKS[row.state];
  return (
    <li className="flex items-start gap-2">
      <Icon aria-hidden="true" className={`mt-0.5 size-4 shrink-0 ${className}`} />
      <span className="min-w-0 wrap-anywhere">
        <span className="sr-only">{word}: </span>
        <span className={row.state === "no" ? "text-fg-secondary" : "text-fg"}>{row.label}</span>
        {row.note ? <span className="block text-xs text-fg-muted">{row.note}</span> : null}
      </span>
    </li>
  );
}
