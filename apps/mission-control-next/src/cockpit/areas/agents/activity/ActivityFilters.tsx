import { useId, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { AGENT_RUN_STATUSES, type AgentActivityPage, type AgentRunStatus } from "@goatcitadel/contracts";
import { fetchChatProjects } from "@goatcitadel/mission-control-shared/api/chat";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { useProjectAccess } from "../../../../features/native-routes/projects/use-project-access";
import { cockpitInputClass } from "../../../ui/input-class";
import { Switch } from "../../../ui/Switch";
import { PERIODS, type ActivityView, type Period } from "./activity-filters";
import { runStatus } from "./activity-words";

interface Option {
  value: string;
  label: string;
}

export function ActivityFilters({
  view,
  workspaceId,
  options,
  onChange,
}: {
  view: ActivityView;
  workspaceId: string;
  options: AgentActivityPage["options"];
  onChange: (change: Partial<ActivityView>) => void;
}) {
  const { activeCitadelId: citadelId } = useUiPreferences();
  const access = useProjectAccess(JSON.stringify([citadelId, workspaceId]));
  const projects = useQuery({
    queryKey: ["chat-projects", access.identity],
    queryFn: ({ signal }) => fetchChatProjects("all", 300, workspaceId, citadelId, { signal }),
    staleTime: 30_000,
  });
  const inWorkspace = (projects.data?.items ?? []).filter((project) => project.workspaceId === workspaceId);
  return (
    <div role="search" aria-label="Filter activity" className="flex flex-wrap items-end gap-2">
      <Choice
        label="Agent"
        all="All agents"
        value={view.agent}
        unknown="An agent with no runs yet"
        options={(options?.agents ?? []).map(({ agentId, name }) => ({ value: agentId, label: name }))}
        onChange={(agent) => onChange({ agent })}
      />
      {inWorkspace.length || view.project ? (
        <Choice
          label="Project"
          all="All projects"
          value={view.project}
          unknown="Unknown project"
          options={inWorkspace.map(({ projectId, name }) => ({ value: projectId, label: name }))}
          onChange={(project) => onChange({ project })}
        />
      ) : null}
      <Choice
        label="Status"
        all="Any status"
        value={view.status}
        options={AGENT_RUN_STATUSES.map((status) => ({ value: status, label: runStatus(status).label }))}
        onChange={(status) => onChange({ status: status as AgentRunStatus | undefined })}
      />
      <Choice
        label="Model"
        all="All models"
        value={view.model}
        unknown={view.model}
        options={(options?.models ?? []).map((model) => ({ value: model, label: model }))}
        onChange={(model) => onChange({ model })}
      />
      <Labelled label="When">
        {(id) => (
          <select
            id={id}
            value={view.period}
            onChange={(event) => onChange({ period: event.target.value as Period })}
            className={cockpitInputClass}
          >
            {PERIODS.map((period) => (
              <option key={period.id} value={period.id}>
                {period.label}
              </option>
            ))}
          </select>
        )}
      </Labelled>
      {view.period === "dates"
        ? (["from", "to"] as const).map((end) => (
            <Labelled key={end} label={end === "from" ? "From" : "To"}>
              {(id) => (
                <input
                  id={id}
                  type="date"
                  value={view[end] ?? ""}
                  min={end === "to" ? view.from : undefined}
                  max={end === "from" ? view.to : undefined}
                  onChange={(event) => onChange({ [end]: event.target.value || undefined })}
                  className={cockpitInputClass}
                />
              )}
            </Labelled>
          ))
        : null}
      <span className="flex min-h-11 items-center gap-2 text-sm text-fg-secondary">
        <span aria-hidden="true">Include tests</span>
        <Switch
          label="Include tests"
          onText=""
          offText=""
          checked={view.tests}
          onCheckedChange={(tests) => onChange({ tests })}
        />
      </span>
    </div>
  );
}

function Choice({
  label,
  all,
  value,
  unknown,
  options,
  onChange,
}: {
  label: string;
  all: string;
  value: string | undefined;
  /** What to call a value from the address that isn't in the list. */
  unknown?: string;
  options: readonly Option[];
  onChange: (value: string | undefined) => void;
}) {
  return (
    <Labelled label={label}>
      {(id) => (
        <select
          id={id}
          value={value ?? ""}
          onChange={(event) => onChange(event.target.value || undefined)}
          className={cockpitInputClass}
        >
          <option value="">{all}</option>
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
          {value && !options.some((option) => option.value === value) ? <option value={value}>{unknown}</option> : null}
        </select>
      )}
    </Labelled>
  );
}

function Labelled({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="grid min-w-0 flex-1 basis-32 gap-1 sm:max-w-52">
      <label htmlFor={id} className="text-xs font-medium text-fg-muted">
        {label}
      </label>
      {children(id)}
    </div>
  );
}
